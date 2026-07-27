const { app, BrowserWindow, ipcMain, shell, dialog } = require("electron");
const http = require("node:http");
const https = require("node:https");
const path = require("node:path");
const fs = require("node:fs");
const { execFile } = require("node:child_process");
const { URL } = require("node:url");
const { promisify } = require("node:util");
const dotenv = require("dotenv");
const libre = require("libreoffice-convert");
const { PDFDocument, StandardFonts, rgb } = require("pdf-lib");
const pdfToPrinter = require("pdf-to-printer");

dotenv.config({ path: path.join(__dirname, "..", ".env") });

const convertWithLibre = promisify(libre.convert);
const execFileAsync = promisify(execFile);
const { getPrinters, print } = pdfToPrinter;
const FLOW_DEBUG_ENABLED = String(process.env.PRINT_DEBUG || "1") !== "0";

let logFilePath = "";
let sharpModule = null;

function getSharpOrThrow() {
	if (sharpModule) {
		return sharpModule;
	}

	try {
		sharpModule = require("sharp");
		return sharpModule;
	} catch (error) {
		throw new Error(
			`Image conversion dependency failed to load (sharp). Install a compatible sharp build for Electron ${process.versions.electron}. Original error: ${error?.message || error}`
		);
	}
}

function safeSerialize(value) {
	if (value instanceof Error) {
		return value.stack || value.message;
	}
	if (typeof value === "string") {
		return value;
	}
	try {
		return JSON.stringify(value);
	} catch {
		return String(value);
	}
}

function appendToLogFile(level, args) {
	if (!logFilePath) {
		return;
	}

	const timestamp = new Date().toISOString();
	const message = args.map((arg) => safeSerialize(arg)).join(" ");
	const line = `[${timestamp}] [${level}] ${message}\n`;

	try {
		fs.appendFileSync(logFilePath, line);
	} catch {
		// Ignore file logging failures to avoid app crash loops.
	}
}

function setupPersistentLogging() {
	try {
		const appDataRoot = process.env.APPDATA || app.getPath("appData");
		const forcedLogRoot = path.join(appDataRoot, "Print Panda", "logs");
		if (typeof app.setAppLogsPath === "function") {
			app.setAppLogsPath(forcedLogRoot);
		}

		const appLogRoot = app.getPath("logs");
		fs.mkdirSync(appLogRoot, { recursive: true });
		logFilePath = path.join(appLogRoot, "main.log");
		appendToLogFile("INFO", ["Main process logging started", { pid: process.pid, platform: process.platform }]);
	} catch (error) {
		console.error("Failed to initialize persistent logging", error);
	}

	const rawConsole = {
		log: console.log.bind(console),
		info: console.info.bind(console),
		warn: console.warn.bind(console),
		error: console.error.bind(console)
	};

	console.log = (...args) => {
		appendToLogFile("LOG", args);
		rawConsole.log(...args);
	};
	console.info = (...args) => {
		appendToLogFile("INFO", args);
		rawConsole.info(...args);
	};
	console.warn = (...args) => {
		appendToLogFile("WARN", args);
		rawConsole.warn(...args);
	};
	console.error = (...args) => {
		appendToLogFile("ERROR", args);
		rawConsole.error(...args);
	};
}

setupPersistentLogging();

function flowLog(stage, details = {}) {
	if (!FLOW_DEBUG_ENABLED) {
		return;
	}
	console.info(`[FLOW] ${stage}`, details);
}

function flowError(stage, errorLike, details = {}) {
	const message = String(errorLike?.message || errorLike || "Unknown error");
	console.error(`[FLOW] ${stage} FAILED`, { ...details, message });
}

const API_BASE = process.env.API_BASE || process.env.VITE_API_BASE || "https://git-pipeline.metatronhost.in/print-panda";
const DEFAULT_WEB_BASE_URL = process.env.WEB_BASE_URL || process.env.VITE_WEB_BASE_URL || "https://print-panda.me";
let isProcessing = false;
let activeApiBase = API_BASE;
let lastAutoProcessorErrorKey = "";
let lastAutoProcessorErrorAt = 0;
let lastIgnoredLibreCleanupAt = 0;
let currentPrintJobId = null;
let isSyncingQueuedFiles = false;
let autoProcessorWakeRequested = false;
const activeAutoJobIds = new Set();
const printerAssignments = new Map();
const printerAssignmentDetails = new Map();
const printerLastUsedAt = new Map();
const printerLastError = new Map();
const cancelRequestedJobIds = new Set();
const LOCAL_JOB_HISTORY_MAX_ITEMS = 5000;
const LOCAL_FILE_RETENTION_MINUTES = Math.max(
	1,
	Number(process.env.LOCAL_FILE_RETENTION_MINUTES || process.env.RETENTION_MINUTES || 5)
);
const PRINT_DONE_NEXT_ACTIONS = new Set(["continue", "manual", "timer"]);

const PDF_EXTENSIONS = new Set([".pdf"]);
const IMAGE_EXTENSIONS = new Set([".jpg", ".jpeg", ".png", ".webp", ".gif", ".bmp", ".tif", ".tiff"]);
const DIRECT_PDF_IMAGE_EXTENSIONS = new Set([".jpg", ".jpeg", ".png"]);
const TEXT_EXTENSIONS = new Set([".txt", ".md", ".csv", ".json", ".xml", ".log"]);
const INLINE_PREVIEW_MAX_BYTES = 8 * 1024 * 1024;
const INLINE_PREVIEW_TEXT_MAX_CHARS = 6000;
const LIBREOFFICE_EXTENSIONS = new Set([
	".doc", ".docx", ".rtf", ".odt",
	".xls", ".xlsx", ".ods",
	".ppt", ".pptx", ".odp"
]);

const PREVIEW_MIME_MAP = {
	".pdf": "application/pdf",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".png": "image/png",
	".webp": "image/webp",
	".gif": "image/gif",
	".bmp": "image/bmp",
	".tif": "image/tiff",
	".tiff": "image/tiff"
};

function hasHeader(headers, name) {
	const target = String(name || "").toLowerCase();
	return Object.keys(headers || {}).some((key) => String(key).toLowerCase() === target);
}

function getHeaderValue(headers, name) {
	const target = String(name || "").toLowerCase();
	for (const [key, value] of Object.entries(headers || {})) {
		if (String(key).toLowerCase() === target) {
			return value;
		}
	}
	return undefined;
}

async function fetchWithNode(url, init = {}) {
	return new Promise((resolve, reject) => {
		const targetUrl = new URL(url);
		const transport = targetUrl.protocol === "https:" ? https : http;
		const headers = { ...(init.headers || {}) };
		const method = init.method || "GET";
		let body = init.body;

		if (body instanceof URLSearchParams) {
			body = body.toString();
			if (!hasHeader(headers, "content-type")) {
				headers["Content-Type"] = "application/x-www-form-urlencoded;charset=UTF-8";
			}
		}

		if (typeof body === "string") {
			body = Buffer.from(body);
		} else if (body instanceof Uint8Array && !Buffer.isBuffer(body)) {
			body = Buffer.from(body);
		}

		if (body && !hasHeader(headers, "content-length")) {
			headers["Content-Length"] = String(body.length);
		}

		const request = transport.request(targetUrl, { method, headers }, (response) => {
			const chunks = [];

			response.on("data", (chunk) => {
				chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
			});

			response.on("end", () => {
				const buffer = Buffer.concat(chunks);
				const responseHeaders = response.headers || {};
				const arrayBuffer = buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);

				resolve({
					ok: Number(response.statusCode || 0) >= 200 && Number(response.statusCode || 0) < 300,
					status: Number(response.statusCode || 0),
					headers: {
						get(name) {
							const value = getHeaderValue(responseHeaders, name);
							if (Array.isArray(value)) {
								return value.join(", ");
							}
							return value == null ? null : String(value);
						}
					},
					async text() {
						return buffer.toString("utf8");
					},
					async json() {
						const text = buffer.toString("utf8");
						return JSON.parse(text || "null");
					},
					async arrayBuffer() {
						return arrayBuffer;
					}
				});
			});
		});

		request.on("error", reject);

		if (init.signal) {
			const abortHandler = () => {
				request.destroy(Object.assign(new Error("The operation was aborted."), { name: "AbortError" }));
			};

			if (init.signal.aborted) {
				abortHandler();
				return;
			}

			init.signal.addEventListener("abort", abortHandler, { once: true });
			request.on("close", () => {
				init.signal?.removeEventListener?.("abort", abortHandler);
			});
		}

		if (body) {
			request.write(body);
		}

		request.end();
	});
}

const runtimeFetch = typeof globalThis.fetch === "function"
	? globalThis.fetch.bind(globalThis)
	: fetchWithNode;

let configStore;

function getValueByPath(source, keyPath) {
	if (!keyPath) {
		return source;
	}
	return String(keyPath).split(".").reduce((current, part) => {
		if (current == null || typeof current !== "object") {
			return undefined;
		}
		return current[part];
	}, source);
}

function setValueByPath(target, keyPath, value) {
	const parts = String(keyPath || "").split(".").filter(Boolean);
	if (!parts.length) {
		return;
	}

	let cursor = target;
	for (let index = 0; index < parts.length - 1; index += 1) {
		const part = parts[index];
		if (!cursor[part] || typeof cursor[part] !== "object") {
			cursor[part] = {};
		}
		cursor = cursor[part];
	}

	cursor[parts[parts.length - 1]] = value;
}

function createJsonStore(filePath, defaults) {
	let state = { ...(defaults || {}) };

	try {
		if (fs.existsSync(filePath)) {
			const raw = fs.readFileSync(filePath, "utf8");
			const parsed = JSON.parse(raw || "{}");
			state = { ...state, ...(parsed || {}) };
		}
	} catch (error) {
		console.warn("Failed to read config store file. Using defaults.", error?.message || error);
	}

	const persist = () => {
		try {
			fs.mkdirSync(path.dirname(filePath), { recursive: true });
			fs.writeFileSync(filePath, JSON.stringify(state, null, 2), "utf8");
		} catch (error) {
			console.error("Failed to persist config store", error);
		}
	};

	return {
		get store() {
			return state;
		},
		get(key) {
			return key ? getValueByPath(state, key) : state;
		},
		set(keyOrObject, value) {
			if (typeof keyOrObject === "string") {
				setValueByPath(state, keyOrObject, value);
			} else if (keyOrObject && typeof keyOrObject === "object") {
				state = { ...state, ...keyOrObject };
			}
			persist();
		}
	};
}

async function initializeConfigStore() {
	console.info("Initializing config store...");
	const defaults = {
		bwPrinter: "",
		colorPrinter: "",
		bwPrinters: [],
		colorPrinters: [],
		developerRoutingEnabled: false,
		pageRoutingRules: {
			bw: {},
			color: {}
		},
		autoProcess: true,
		printDoneAlarmEnabled: true,
		printDoneAlarmSoundPath: "",
		printDoneNextAction: "continue",
		printDoneCooldownSeconds: 10,
		autoPrintHold: null,
		pollIntervalMs: 3000,
		downloadedJobPaths: {},
		localJobHistory: {},
		authToken: "",
		authUser: null,
		authClient: null,
		apiBase: API_BASE,
		webBaseUrl: DEFAULT_WEB_BASE_URL
	};
	const storePath = path.join(app.getPath("userData"), "panda-print-config.json");
	configStore = createJsonStore(storePath, defaults);
	const configuredEnvApiBase = String(process.env.API_BASE || process.env.VITE_API_BASE || "").trim();
	if (configuredEnvApiBase) {
		const normalizedEnvApiBase = normalizeApiBaseUrl(configuredEnvApiBase);
		const normalizedStoredApiBase = normalizeApiBaseUrl(configStore.get("apiBase"));
		if (normalizedStoredApiBase !== normalizedEnvApiBase) {
			configStore.set("apiBase", normalizedEnvApiBase);
		}
	}
	const configuredEnvWebBaseUrl = String(process.env.WEB_BASE_URL || process.env.VITE_WEB_BASE_URL || "").trim();
	if (configuredEnvWebBaseUrl) {
		const normalizedEnvWebBaseUrl = normalizeWebBaseUrl(configuredEnvWebBaseUrl);
		const normalizedStoredWebBaseUrl = normalizeWebBaseUrl(configStore.get("webBaseUrl"));
		if (normalizedStoredWebBaseUrl !== normalizedEnvWebBaseUrl) {
			configStore.set("webBaseUrl", normalizedEnvWebBaseUrl);
		}
	}
	activeApiBase = normalizeApiBaseUrl(configStore.get("apiBase") || API_BASE);
	console.info("Resolved config store", { storePath });
	console.info("Config store initialized.");
}

function sleep(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizePrintDoneNextAction(value) {
	const action = String(value || "continue").trim().toLowerCase();
	return PRINT_DONE_NEXT_ACTIONS.has(action) ? action : "continue";
}

function normalizePrintDoneCooldownSeconds(value) {
	const seconds = Number(value);
	if (!Number.isFinite(seconds)) {
		return 10;
	}
	return Math.min(3600, Math.max(1, Math.floor(seconds)));
}

function getActiveAutoPrintHold() {
	const hold = configStore?.get("autoPrintHold");
	if (!hold || typeof hold !== "object" || !hold.active) {
		return null;
	}

	const action = normalizePrintDoneNextAction(hold.action);
	if (action === "timer") {
		const resumeAtMs = new Date(hold.resumeAt || "").getTime();
		if (Number.isFinite(resumeAtMs) && resumeAtMs <= Date.now()) {
			configStore.set("autoPrintHold", null);
			autoProcessorWakeRequested = true;
			return null;
		}
	}

	return {
		...hold,
		action
	};
}

function setPrintDoneAutoHold(job) {
	const config = configStore.store || {};
	const action = normalizePrintDoneNextAction(config.printDoneNextAction);
	if (action === "continue") {
		configStore.set("autoPrintHold", null);
		return null;
	}

	const cooldownSeconds = normalizePrintDoneCooldownSeconds(config.printDoneCooldownSeconds);
	const now = new Date();
	const hold = {
		active: true,
		action,
		jobId: Number(job?.id) || null,
		queueToken: job?.queue_token || null,
		fileName: job?.original_name || "",
		createdAt: now.toISOString(),
		resumeAt: action === "timer" ? new Date(now.getTime() + cooldownSeconds * 1000).toISOString() : null,
		cooldownSeconds
	};
	configStore.set("autoPrintHold", hold);
	return hold;
}

function resumeAutoPrintAfterAlarm() {
	configStore.set("autoPrintHold", null);
	autoProcessorWakeRequested = true;
	return { ok: true };
}

async function waitForNextAutoCycle(intervalMs) {
	const maxWait = Math.max(250, Number(intervalMs) || 3000);
	const sliceMs = 250;
	let waited = 0;

	while (waited < maxWait) {
		if (autoProcessorWakeRequested) {
			autoProcessorWakeRequested = false;
			return;
		}
		const remaining = maxWait - waited;
		const delay = Math.min(sliceMs, remaining);
		await sleep(delay);
		waited += delay;
	}
}

function isIgnorableLibreTempCleanupError(errorLike) {
	const message = String(errorLike?.message || errorLike || "").toLowerCase();
	return message.includes("enotempty") && message.includes("libreofficeconvert_") && message.includes("rmdir");
}

function logIgnoredLibreCleanupError() {
	const now = Date.now();
	if ((now - lastIgnoredLibreCleanupAt) < 10000) {
		return;
	}

	console.warn("Ignored non-fatal LibreOffice temp cleanup race (ENOTEMPTY). Print flow continues.");
	lastIgnoredLibreCleanupAt = now;
}

function buildApiBaseCandidates() {
	const fromStore = normalizeApiBaseUrl(configStore?.get?.("apiBase") || "");
	const fromEnv = normalizeApiBaseUrl(API_BASE);
	return Array.from(new Set([fromStore, fromEnv].filter(Boolean)));
}

function isNetworkConnectionError(error) {
	const code = String(error?.cause?.code || error?.code || "").toUpperCase();
	return ["ECONNREFUSED", "ENOTFOUND", "EHOSTUNREACH", "ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT"].includes(code);
}

function readErrorBody(response) {
	return response.text().catch(() => "");
}

function getTodayKey() {
	const now = new Date();
	const y = now.getFullYear();
	const m = String(now.getMonth() + 1).padStart(2, "0");
	const d = String(now.getDate()).padStart(2, "0");
	return `${y}-${m}-${d}`;
}

function getRangeStartIso(range = "all") {
	const now = new Date();
	if (range === "today") {
		const start = new Date(now);
		start.setHours(0, 0, 0, 0);
		return start.toISOString();
	}
	if (range === "7d") {
		return new Date(now.getTime() - (7 * 24 * 60 * 60 * 1000)).toISOString();
	}
	if (range === "30d") {
		return new Date(now.getTime() - (30 * 24 * 60 * 60 * 1000)).toISOString();
	}
	return null;
}

function buildHistoryEntryFromJob(job) {
	if (!job?.id) {
		return null;
	}

	return {
		id: Number(job.id),
		clientId: job.client_id == null ? null : Number(job.client_id),
		clientUid: job.client_uid || "",
		shopName: job.shop_name || "",
		queueToken: job.queue_token || "",
		originalName: job.original_name || "",
		customerName: job.customer_name || "",
		status: String(job.status || ""),
		paymentProvider: job.payment_provider || "upi",
		paymentVerifiedAt: job.payment_verified_at || null,
		paymentVerificationMode: job.payment_verification_mode || "",
		paymentVerifiedByUsername: job.payment_verified_by_username || "",
		totalPrice: Number(job.total_price || 0),
		unitPrice: Number(job.unit_price || 0),
		pageCount: Number(job.page_count || 0),
		copies: Number(job.copies || 1),
		colorMode: job.color_mode || "bw",
		pageSelection: job.page_selection || "all",
		paperSize: job.paper_size || "A4",
		orientation: job.orientation || "portrait",
		duplex: Number(job.duplex || 0),
		printedByUserId: job.printed_by_user_id == null ? null : Number(job.printed_by_user_id),
		printedByUsername: job.printed_by_username || "",
		printedAt: job.printed_at || null,
		updatedAt: job.updated_at || new Date().toISOString()
	};
}

function trimLocalJobHistory(historyMap) {
	const entries = Object.values(historyMap || {});
	entries.sort((a, b) => Date.parse(b?.updatedAt || 0) - Date.parse(a?.updatedAt || 0));
	const limited = entries.slice(0, LOCAL_JOB_HISTORY_MAX_ITEMS);
	const next = {};
	for (const entry of limited) {
		next[String(entry.id)] = entry;
	}
	return next;
}

function upsertLocalJobHistoryEntries(jobs = []) {
	if (!Array.isArray(jobs) || jobs.length === 0) {
		return;
	}

	const current = { ...(configStore.get("localJobHistory") || {}) };
	let changed = false;

	for (const job of jobs) {
		const nextEntry = buildHistoryEntryFromJob(job);
		if (!nextEntry) {
			continue;
		}
		const key = String(nextEntry.id);
		const prevEntry = current[key] || null;
		if (JSON.stringify(prevEntry) !== JSON.stringify(nextEntry)) {
			current[key] = nextEntry;
			changed = true;
		}
	}

	if (!changed) {
		return;
	}

	configStore.set("localJobHistory", trimLocalJobHistory(current));
}

function syncLocalHistoryFromQueues(queues) {
	const allKnownJobs = [
		...(queues?.paymentQueue || []),
		...(queues?.verificationQueue || []),
		...(queues?.approvalQueue || []),
		...(queues?.printQueue || []),
		...(queues?.printedQueue || []),
		...(queues?.failedQueue || [])
	];
	upsertLocalJobHistoryEntries(allKnownJobs);
}

function buildLocalAnalytics(range = "all") {
	const historyMap = configStore.get("localJobHistory") || {};
	const entries = Object.values(historyMap);
	const authClientId = Number(configStore.get("authClient")?.id || 0) || null;
	const rangeStartIso = getRangeStartIso(range);

	const filtered = entries.filter((entry) => {
		const sameClient = authClientId ? Number(entry.clientId) === authClientId : true;
		if (!sameClient) {
			return false;
		}
		if (!rangeStartIso) {
			return true;
		}
		return Date.parse(entry.updatedAt || 0) >= Date.parse(rangeStartIso);
	});

	const totals = filtered.reduce((acc, entry) => {
		const selectedPagesPerCopy = countSelectedPages(entry.pageSelection, Number(entry.pageCount || 1));
		const effectivePages = Math.max(1, selectedPagesPerCopy * Math.max(1, Number(entry.copies || 1)));
		acc.totalJobs += 1;
		if (entry.status === "printed") {
			acc.printedJobs += 1;
			acc.revenuePrinted += Number(entry.totalPrice || 0);
		}
		if (entry.status === "print_failed") {
			acc.failedJobs += 1;
		}
		if (["payment_pending", "paid", "approved", "printing"].includes(entry.status)) {
			acc.pendingJobs += 1;
		}
		acc.totalPages += effectivePages;
		if (entry.colorMode === "color") {
			acc.colorJobs += 1;
		}
		if (entry.colorMode === "bw") {
			acc.bwJobs += 1;
		}
		return acc;
	}, {
		totalJobs: 0,
		printedJobs: 0,
		failedJobs: 0,
		pendingJobs: 0,
		totalPages: 0,
		revenuePrinted: 0,
		colorJobs: 0,
		bwJobs: 0
	});

	const recentLogs = [...filtered]
		.sort((a, b) => Date.parse(b?.updatedAt || 0) - Date.parse(a?.updatedAt || 0))
		.slice(0, 25)
		.map((entry) => {
			const selectedPagesPerCopy = countSelectedPages(entry.pageSelection, Number(entry.pageCount || 1));
			const safeCopies = Math.max(1, Number(entry.copies || 1));
			const effectivePages = Math.max(1, selectedPagesPerCopy * safeCopies);
			const safeUnitPrice = Number(entry.unitPrice || 0);
			return {
				id: entry.id,
				queue_token: entry.queueToken,
				original_name: entry.originalName,
				status: entry.status,
				payment_provider: entry.paymentProvider || "upi",
				payment_verified_at: entry.paymentVerifiedAt || null,
				payment_verification_mode: entry.paymentVerificationMode || "",
				payment_verified_by_username: entry.paymentVerifiedByUsername || "",
				total_price: entry.totalPrice,
				unit_price: safeUnitPrice,
				page_count: Number(entry.pageCount || 0),
				page_selection: entry.pageSelection || "all",
				selected_pages_per_copy: selectedPagesPerCopy,
				effective_pages: effectivePages,
				copies: safeCopies,
				color_mode: entry.colorMode || "bw",
				updated_at: entry.updatedAt,
				printed_at: entry.printedAt,
				client_uid: entry.clientUid || "",
				shop_name: entry.shopName || "",
				printed_by_user_id: entry.printedByUserId,
				printed_by_username: entry.printedByUsername || ""
			};
		});

	return {
		range,
		...totals,
		recentLogs
	};
}

function mapClientToShopDetails(client) {
	if (!client) return null;
	return {
		clientId: client.id,
		clientUid: client.client_uid,
		shopName: client.shop_name,
		upiId: client.upi_id || "",
		upiName: client.upi_name || "",
		bwPrice: Number(client.bw_price ?? 0),
		colorPrice: Number(client.color_price ?? 0)
	};
}

async function fetchWithApiBaseCandidates(pathname, init = {}) {
	const token = configStore.get("authToken") || "";
	const headers = {
		...(init.headers || {}),
		...(token ? { Authorization: `Bearer ${token}` } : {})
	};
	const bases = [activeApiBase, ...buildApiBaseCandidates().filter((base) => base !== activeApiBase)];
	let lastConnectionError;

	for (const base of bases) {
		try {
			const response = await runtimeFetch(`${base}${pathname}`, { ...init, headers });
			activeApiBase = base;
			return response;
		} catch (error) {
			if (isNetworkConnectionError(error)) {
				lastConnectionError = error;
				continue;
			}
			throw error;
		}
	}

	if (lastConnectionError) {
		throw new Error("Backend is unreachable. Start backend server or set API_BASE to the correct URL.");
	}

	throw new Error("Request failed.");
}

async function request(pathname, method = "GET", body = undefined) {
	const headers = body ? { "Content-Type": "application/json" } : undefined;
	const response = await fetchWithApiBaseCandidates(pathname, {
		method,
		headers,
		body: body ? JSON.stringify(body) : undefined
	});
	if (!response.ok) {
		const text = await readErrorBody(response);
		handleExpiredAuthResponse(response, text);
		throw new Error(text || `Request failed: ${pathname}`);
	}
	return response.json();
}

function isExpiredAuthError(text) {
	const lower = String(text || "").toLowerCase();
	return lower.includes("invalid or expired token") || lower.includes("jwt expired") || lower.includes("invalid token");
}

function handleExpiredAuthResponse(response, text) {
	if ((response?.status === 401 || response?.status === 403) && isExpiredAuthError(text)) {
		clearUserScopedRuntimeState();
		flowLog("auth.session.cleared", { reason: "expired-token" });
	}
}

async function reportPrintProgress(jobId, pagesPrinted, totalPages = null) {
	const payload = {
		pagesPrinted: Number.isFinite(Number(pagesPrinted)) ? Math.floor(Number(pagesPrinted)) : 0
	};
	if (Number.isFinite(Number(totalPages)) && Number(totalPages) > 0) {
		payload.totalPages = Math.floor(Number(totalPages));
	}

	try {
		await request(`/api/jobs/${jobId}/print-progress`, "POST", payload);
	} catch {
		// Progress update failures must not interrupt print flow.
	}
}

function logAutoProcessorError(error) {
	if (isIgnorableLibreTempCleanupError(error)) {
		logIgnoredLibreCleanupError();
		return;
	}

	const message = String(error?.message || error || "Unknown auto processor error");
	const key = message.toLowerCase();
	const now = Date.now();
	const shouldLog = key !== lastAutoProcessorErrorKey || (now - lastAutoProcessorErrorAt) > 10000;

	if (!shouldLog) {
		return;
	}

	if (message.toLowerCase().includes("backend is unreachable")) {
		console.warn("Auto print waiting for backend connection. Check backend process and API_BASE.");
	} else {
		console.error("Auto print cycle failed", error);
	}

	lastAutoProcessorErrorKey = key;
	lastAutoProcessorErrorAt = now;
}

function toJobKey(jobId) {
	return String(jobId);
}

function isPrintCancelError(errorLike) {
	return String(errorLike?.code || "").toUpperCase() === "PRINT_CANCELLED";
}

function assertPrintNotCancelled(jobId) {
	if (cancelRequestedJobIds.has(toJobKey(jobId))) {
		const error = new Error(`Print cancelled for job ${jobId}`);
		error.code = "PRINT_CANCELLED";
		throw error;
	}
}

process.on("unhandledRejection", (reason) => {
	if (isIgnorableLibreTempCleanupError(reason)) {
		logIgnoredLibreCleanupError();
		return;
	}

	console.error("Unhandled promise rejection", reason);
});

process.on("uncaughtException", (error) => {
	if (isIgnorableLibreTempCleanupError(error)) {
		logIgnoredLibreCleanupError();
		return;
	}

	console.error("Uncaught exception", error);
});

function normalizePageSelection(pageSelection) {
	const trimmed = String(pageSelection || "").trim().toLowerCase();
	if (!trimmed || trimmed === "all") {
		return undefined;
	}

	const isValidPart = (part) => {
		const value = String(part || "").trim();
		if (!value) {
			return false;
		}
		if (/^\d+$/.test(value)) {
			return Number.parseInt(value, 10) > 0;
		}
		const rangeMatch = value.match(/^(\d+)-(\d+)$/);
		if (!rangeMatch) {
			return false;
		}
		const from = Number.parseInt(rangeMatch[1], 10);
		const to = Number.parseInt(rangeMatch[2], 10);
		return from > 0 && to > 0 && from <= to;
	};

	const parts = trimmed.split(",").map((part) => part.trim()).filter(Boolean);
	if (!parts.length || !parts.every(isValidPart)) {
		return undefined;
	}
	return parts.join(",");
}

function isVirtualPrinterName(name) {
	const normalized = String(name || "").trim().toLowerCase();
	return normalized.includes("xps document writer")
		|| normalized.includes("microsoft print to pdf")
		|| normalized.includes("print to pdf")
		|| normalized.includes("onenote")
		|| normalized.includes("fax");
}

function getPhysicalPrinters(printers) {
	return (printers || []).filter((p) => !isVirtualPrinterName(p.name));
}

function isPrinterUnavailable(printer) {
	if (!printer) {
		return true;
	}

	const statusText = String(
		printer.status
		?? printer.printerStatus
		?? printer.state
		?? ""
	).toLowerCase();

	if (["offline", "not available", "unavailable", "error", "door open", "paper out"].some((token) => statusText.includes(token))) {
		return true;
	}

	if (typeof printer.workOffline === "boolean" && printer.workOffline) {
		return true;
	}

	return false;
}

function normalizeWebBaseUrl(value) {
	const raw = String(value || "").trim();
	const fallback = String(DEFAULT_WEB_BASE_URL || "").trim() || "https://print-panda.me";

	if (!raw) {
		return fallback.replace(/\/+$/, "");
	}

	try {
		const parsed = new URL(raw);
		return `${parsed.protocol}//${parsed.host}${parsed.pathname}`.replace(/\/+$/, "");
	} catch {
		return fallback.replace(/\/+$/, "");
	}
}

function normalizeApiBaseUrl(value) {
	const raw = String(value || "").trim();
	const fallback = String(API_BASE || "").trim() || "https://git-pipeline.metatronhost.in/print-panda";
	const fallbackNormalized = fallback.replace(/\/+$/, "");

	if (!raw) {
		return fallbackNormalized;
	}

	try {
		const parsed = new URL(raw);
		return `${parsed.protocol}//${parsed.host}${parsed.pathname}`.replace(/\/+$/, "");
	} catch {
		return fallbackNormalized;
	}
}

function sanitizeConfiguredPrinters(config) {
	const next = { ...config };
	let changed = false;

	const sanitizeNameList = (input) => {
		const rawList = Array.isArray(input) ? input : [];
		const deduped = [];
		for (const value of rawList) {
			const name = String(value || "").trim();
			if (!name || isVirtualPrinterName(name) || deduped.includes(name)) {
				continue;
			}
			deduped.push(name);
		}
		return deduped;
	};
	const sanitizeModeRoutingRules = (rulesInput, selectedNames) => {
		const rules = (rulesInput && typeof rulesInput === "object") ? rulesInput : {};
		const nextRules = {};
		for (const printerName of selectedNames) {
			const rawRule = rules[printerName];
			const rawMax = Number(rawRule?.maxPages);
			nextRules[printerName] = {
				maxPages: Number.isFinite(rawMax) && rawMax > 0 ? Math.floor(rawMax) : null
			};
		}
		return nextRules;
	};

	if (next.bwPrinter && isVirtualPrinterName(next.bwPrinter)) {
		next.bwPrinter = "";
		changed = true;
	}
	if (next.colorPrinter && isVirtualPrinterName(next.colorPrinter)) {
		next.colorPrinter = "";
		changed = true;
	}
	const sanitizedBwPrinters = sanitizeNameList(next.bwPrinters);
	if (JSON.stringify(sanitizedBwPrinters) !== JSON.stringify(next.bwPrinters || [])) {
		next.bwPrinters = sanitizedBwPrinters;
		changed = true;
	}
	const sanitizedColorPrinters = sanitizeNameList(next.colorPrinters);
	if (JSON.stringify(sanitizedColorPrinters) !== JSON.stringify(next.colorPrinters || [])) {
		next.colorPrinters = sanitizedColorPrinters;
		changed = true;
	}

	if (!Array.isArray(next.bwPrinters)) {
		next.bwPrinters = [];
		changed = true;
	}
	if (!Array.isArray(next.colorPrinters)) {
		next.colorPrinters = [];
		changed = true;
	}
	if (typeof next.developerRoutingEnabled !== "boolean") {
		next.developerRoutingEnabled = Boolean(next.developerRoutingEnabled);
		changed = true;
	}
	const rawPageRules = (next.pageRoutingRules && typeof next.pageRoutingRules === "object") ? next.pageRoutingRules : {};
	const sanitizedPageRules = {
		bw: sanitizeModeRoutingRules(rawPageRules.bw, next.bwPrinters || []),
		color: sanitizeModeRoutingRules(rawPageRules.color, next.colorPrinters || [])
	};
	if (JSON.stringify(sanitizedPageRules) !== JSON.stringify(rawPageRules)) {
		next.pageRoutingRules = sanitizedPageRules;
		changed = true;
	}
	const rawWebBaseUrl = String(next.webBaseUrl || "").trim();
	const normalizedWebBaseUrl = normalizeWebBaseUrl(rawWebBaseUrl);
	if (rawWebBaseUrl !== normalizedWebBaseUrl) {
		next.webBaseUrl = normalizedWebBaseUrl;
		changed = true;
	}
	const rawApiBase = String(next.apiBase || "").trim();
	const normalizedApiBase = normalizeApiBaseUrl(rawApiBase);
	if (rawApiBase !== normalizedApiBase) {
		next.apiBase = normalizedApiBase;
		changed = true;
	}
	const normalizedPrintDoneAction = normalizePrintDoneNextAction(next.printDoneNextAction);
	if (next.printDoneNextAction !== normalizedPrintDoneAction) {
		next.printDoneNextAction = normalizedPrintDoneAction;
		changed = true;
	}
	const normalizedCooldownSeconds = normalizePrintDoneCooldownSeconds(next.printDoneCooldownSeconds);
	if (next.printDoneCooldownSeconds !== normalizedCooldownSeconds) {
		next.printDoneCooldownSeconds = normalizedCooldownSeconds;
		changed = true;
	}
	if (typeof next.printDoneAlarmEnabled !== "boolean") {
		next.printDoneAlarmEnabled = next.printDoneAlarmEnabled !== false;
		changed = true;
	}
	if (typeof next.printDoneAlarmSoundPath !== "string") {
		next.printDoneAlarmSoundPath = String(next.printDoneAlarmSoundPath || "");
		changed = true;
	}

	if (changed) {
		configStore.set(next);
	}

	return next;
}

function getConfiguredPrinterNames(config, mode) {
	const listKey = mode === "color" ? "colorPrinters" : "bwPrinters";
	const legacyKey = mode === "color" ? "colorPrinter" : "bwPrinter";
	const list = Array.isArray(config?.[listKey]) ? config[listKey] : [];
	const normalized = [];

	for (const value of list) {
		const name = String(value || "").trim();
		if (!name || normalized.includes(name) || isVirtualPrinterName(name)) {
			continue;
		}
		normalized.push(name);
	}

	const legacy = String(config?.[legacyKey] || "").trim();
	if (legacy && !normalized.includes(legacy) && !isVirtualPrinterName(legacy)) {
		normalized.push(legacy);
	}

	return normalized;
}

function setPrinterLastError(printerName, errorLike) {
	const name = String(printerName || "").trim();
	if (!name) {
		return;
	}

	printerLastError.set(name, {
		at: new Date().toISOString(),
		message: String(errorLike?.message || errorLike || "Unknown printer error")
	});
}

function clearPrinterLastError(printerName) {
	const name = String(printerName || "").trim();
	if (!name) {
		return;
	}
	printerLastError.delete(name);
}

function parsePrinterIssues(statusText) {
	const text = String(statusText || "").toLowerCase();
	const issues = [];
	if (!text) {
		return issues;
	}
	if (text.includes("paper out")) issues.push("paper-out");
	if (text.includes("paper jam") || text.includes("jam")) issues.push("paper-jam");
	if (text.includes("door open")) issues.push("door-open");
	if (text.includes("offline")) issues.push("offline");
	if (text.includes("error")) issues.push("error");
	if (text.includes("toner low") || text.includes("low toner")) issues.push("low-toner");
	if (text.includes("out of toner")) issues.push("out-of-toner");
	if (text.includes("low ink")) issues.push("low-ink");
	if (text.includes("out of ink")) issues.push("out-of-ink");
	return issues;
}

function getPrinterStatusText(printer) {
	return String(
		printer?.status
		?? printer?.printerStatus
		?? printer?.state
		?? ""
	).trim();
}

async function getWindowsSpoolerTopJob(printerName) {
	if (process.platform !== "win32") {
		return null;
	}

	const escapedName = String(printerName || "").replace(/'/g, "''");
	const script = [
		"$ErrorActionPreference = 'SilentlyContinue'",
		`$printer = '${escapedName}'`,
		"$job = Get-PrintJob -PrinterName $printer | Sort-Object SubmittedTime | Select-Object -First 1 DocumentName,ID,JobStatus,TotalPages,PagesPrinted,SubmittedTime",
		"if ($null -eq $job) { Write-Output 'null' } else { $job | ConvertTo-Json -Compress -Depth 3 }"
	].join("; ");

	try {
		const { stdout } = await execFileAsync(
			"powershell.exe",
			["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
			{ windowsHide: true, timeout: 2500 }
		);
		const raw = String(stdout || "").trim();
		if (!raw || raw === "null") {
			return null;
		}
		const parsed = JSON.parse(raw);
		return {
			id: parsed?.ID ?? null,
			documentName: parsed?.DocumentName || "",
			jobStatus: parsed?.JobStatus || "",
			totalPages: Number(parsed?.TotalPages) || null,
			pagesPrinted: Number(parsed?.PagesPrinted) || null,
			submittedTime: parsed?.SubmittedTime || null
		};
	} catch {
		return null;
	}
}

function getPrinterHealthState({ unavailable, assignedJob, spoolerJob, lastError }) {
	if (assignedJob) {
		return "printing";
	}
	if (unavailable) {
		return "unavailable";
	}
	if (lastError) {
		return "error";
	}
	if (spoolerJob) {
		return "spooler-busy";
	}
	return "available";
}

async function getPrinterLiveStatusSnapshot() {
	const config = sanitizeConfiguredPrinters(configStore.store);
	const printers = await getPrinters();
	const physicalPrinters = getPhysicalPrinters(printers);
	const bwConfigured = getConfiguredPrinterNames(config, "bw");
	const colorConfigured = getConfiguredPrinterNames(config, "color");
	const selectedNameSet = new Set([...bwConfigured, ...colorConfigured]);
	const targetPrinters = selectedNameSet.size
		? physicalPrinters.filter((printer) => selectedNameSet.has(printer.name))
		: physicalPrinters;

	const snapshot = [];
	for (const printer of targetPrinters) {
		const statusText = getPrinterStatusText(printer);
		const assignmentJobKey = printerAssignments.get(printer.name) || null;
		const assignmentDetails = assignmentJobKey ? printerAssignmentDetails.get(printer.name) || null : null;
		const queueJob = await getWindowsSpoolerTopJob(printer.name);
		const lastError = printerLastError.get(printer.name) || null;
		const unavailable = isPrinterUnavailable(printer);
		const issues = parsePrinterIssues(statusText);

		snapshot.push({
			name: printer.name,
			isDefault: Boolean(printer.isDefault),
			modes: [
				...(bwConfigured.includes(printer.name) ? ["bw"] : []),
				...(colorConfigured.includes(printer.name) ? ["color"] : [])
			],
			state: getPrinterHealthState({
				unavailable,
				assignedJob: assignmentDetails,
				spoolerJob: queueJob,
				lastError
			}),
			statusText: statusText || "Unknown",
			issues,
			assignedJob: assignmentDetails,
			spoolerJob: queueJob,
			lastError
		});
	}

	return {
		generatedAt: new Date().toISOString(),
		printers: snapshot,
		notes: [
			"Live page progress comes from Windows spooler when available."
		]
	};
}

function countSelectedPages(pageSelection, totalPageCount) {
	const total = Number(totalPageCount) > 0 ? Number(totalPageCount) : 1;
	const selection = String(pageSelection || "").trim().toLowerCase();
	if (!selection || selection === "all") {
		return total;
	}

	const pageSet = new Set();
	for (const part of selection.split(",")) {
		const trimmed = String(part || "").trim();
		const rangeMatch = trimmed.match(/^(\d+)-(\d+)$/);
		if (rangeMatch) {
			const from = Math.max(1, Number.parseInt(rangeMatch[1], 10));
			const to = Math.min(total, Number.parseInt(rangeMatch[2], 10));
			for (let page = from; page <= to; page += 1) {
				pageSet.add(page);
			}
		} else if (/^\d+$/.test(trimmed)) {
			const page = Number.parseInt(trimmed, 10);
			if (page >= 1 && page <= total) {
				pageSet.add(page);
			}
		}
	}

	return pageSet.size > 0 ? pageSet.size : total;
}

function getEffectiveJobPageCount(job) {
	const totalPagesInDocument = Number(job?.page_count) > 0 ? Number(job.page_count) : 1;
	const copies = Number(job?.copies) > 0 ? Number(job.copies) : 1;
	const selectedPagesPerCopy = countSelectedPages(job?.page_selection, totalPagesInDocument);
	return Math.max(1, selectedPagesPerCopy * copies);
}

function getPrinterRoutingRule(config, mode, printerName) {
	const rulesRoot = (config?.pageRoutingRules && typeof config.pageRoutingRules === "object")
		? config.pageRoutingRules
		: {};
	const modeRules = (rulesRoot[mode] && typeof rulesRoot[mode] === "object") ? rulesRoot[mode] : {};
	return modeRules[printerName] || {};
}

function filterCandidatesByPageRules(job, candidateNames, config, mode) {
	if (!config?.developerRoutingEnabled) {
		return candidateNames;
	}

	const hasAtLeastOneThreshold = candidateNames.some((printerName) => {
		const maxPages = Number(getPrinterRoutingRule(config, mode, printerName)?.maxPages);
		return Number.isFinite(maxPages) && maxPages > 0;
	});

	if (!hasAtLeastOneThreshold) {
		return candidateNames;
	}

	const effectivePages = getEffectiveJobPageCount(job);
	const eligible = candidateNames.filter((printerName) => {
		const maxPages = Number(getPrinterRoutingRule(config, mode, printerName)?.maxPages);
		if (Number.isFinite(maxPages) && maxPages > 0) {
			return effectivePages <= maxPages;
		}
		return true;
	});

	return eligible.length ? eligible : candidateNames;
}

function getAvailablePhysicalPrinters(printers) {
	return getPhysicalPrinters(printers).filter((printer) => !isPrinterUnavailable(printer));
}

function pickPrinterForJob(job, printers, config) {
	const mode = job.color_mode === "color" ? "color" : "bw";
	const availablePrinters = getAvailablePhysicalPrinters(printers);
	const availableNames = new Set(availablePrinters.map((printer) => printer.name));
	const preferredNames = getConfiguredPrinterNames(config, mode).filter((name) => availableNames.has(name));
	if (preferredNames.length > 0) {
		return preferredNames[0];
	}

	const defaultPrinter = availablePrinters.find((p) => p.isDefault);
	return defaultPrinter?.name || availablePrinters[0]?.name;
}

function pickAutoAssignedPrinter(job, printers, config) {
	const mode = job.color_mode === "color" ? "color" : "bw";
	const availablePrinters = getAvailablePhysicalPrinters(printers);
	const availableNames = new Set(availablePrinters.map((printer) => printer.name));
	const configured = getConfiguredPrinterNames(config, mode).filter((name) => availableNames.has(name));
	const fallback = availablePrinters.map((printer) => printer.name);
	const candidateNames = configured.length ? configured : fallback;
	const freeCandidates = candidateNames.filter((name) => !printerAssignments.has(name));
	const routedFreeCandidates = filterCandidatesByPageRules(job, freeCandidates, config, mode);

	if (!routedFreeCandidates.length) {
		return null;
	}

	routedFreeCandidates.sort((a, b) => (printerLastUsedAt.get(a) || 0) - (printerLastUsedAt.get(b) || 0));
	return routedFreeCandidates[0];
}

function buildPrintOptions(job, printerName) {
	if (isVirtualPrinterName(printerName)) {
		throw new Error("Virtual printers are blocked for auto printing. Select a physical printer.");
	}

	return {
		printer: printerName,
		copies: Number(job.copies) || 1,
		pages: normalizePageSelection(job.page_selection),
		monochrome: job.color_mode !== "color",
		side: Number(job.duplex) ? "duplexlong" : "simplex",
		paperSize: job.paper_size || "A4",
		orientation: job.orientation === "landscape" ? "landscape" : "portrait",
		silent: true
	};
}

function getExtension(filePath) {
	return path.extname(filePath || "").toLowerCase();
}

function getConvertedPath(filePath) {
	const parsed = path.parse(filePath);
	return path.join(parsed.dir, `${parsed.name}.print.pdf`);
}

function getPreviewMimeType(extension) {
	return PREVIEW_MIME_MAP[String(extension || "").toLowerCase()] || "application/octet-stream";
}

function buildDataUrl(mimeType, fileBuffer) {
	return `data:${mimeType};base64,${Buffer.from(fileBuffer).toString("base64")}`;
}

function loadInlinePreviewContent(filePath, extension) {
	const stats = fs.statSync(filePath);
	if (stats.size > INLINE_PREVIEW_MAX_BYTES) {
		return {
			exists: true,
			kind: "unsupported",
			reason: `File too large for inline preview (${Math.ceil(stats.size / (1024 * 1024))} MB).`
		};
	}

	if (TEXT_EXTENSIONS.has(extension)) {
		const text = fs.readFileSync(filePath, "utf8").slice(0, INLINE_PREVIEW_TEXT_MAX_CHARS);
		return {
			exists: true,
			kind: "text",
			text,
			truncated: text.length >= INLINE_PREVIEW_TEXT_MAX_CHARS
		};
	}

	if (PDF_EXTENSIONS.has(extension) || IMAGE_EXTENSIONS.has(extension)) {
		const mimeType = getPreviewMimeType(extension);
		const buffer = fs.readFileSync(filePath);
		return {
			exists: true,
			kind: PDF_EXTENSIONS.has(extension) ? "pdf" : "image",
			dataUrl: buildDataUrl(mimeType, buffer)
		};
	}

	return {
		exists: true,
		kind: "unsupported",
		reason: "Inline preview is not available for this file type."
	};
}

function isLibreOfficeUnavailableError(errorLike) {
	const message = String(errorLike?.message || errorLike || "").toLowerCase();
	return message.includes("libreoffice conversion failed") || message.includes("could not find soffice binary") || message.includes("spawn soffice") || message.includes("enoent");
}

async function tryPrintViaWindowsAssociation(filePath) {
	const escapedPath = String(filePath || "").replace(/'/g, "''");
	const script = `Start-Process -FilePath '${escapedPath}' -Verb Print -ErrorAction Stop`;

	await execFileAsync(
		"powershell.exe",
		["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
		{ windowsHide: true, timeout: 15000 }
	);
}

function getPreviewUrlFromPath(filePath) {
	const normalized = String(filePath || "").replace(/\\/g, "/");
	return encodeURI(`file:///${normalized}`);
}

async function ensurePdfForImage(sourcePath) {
	const outputPath = getConvertedPath(sourcePath);
	if (fs.existsSync(outputPath)) {
		return outputPath;
	}

	const extension = getExtension(sourcePath);
	if (DIRECT_PDF_IMAGE_EXTENSIONS.has(extension)) {
		const imageBytes = fs.readFileSync(sourcePath);
		const pdfDoc = await PDFDocument.create();
		const embedded = extension === ".png"
			? await pdfDoc.embedPng(imageBytes)
			: await pdfDoc.embedJpg(imageBytes);
		const page = pdfDoc.addPage([embedded.width, embedded.height]);
		page.drawImage(embedded, {
			x: 0,
			y: 0,
			width: embedded.width,
			height: embedded.height
		});

		fs.writeFileSync(outputPath, await pdfDoc.save());
		return outputPath;
	}

	const sharp = getSharpOrThrow();
	const image = sharp(sourcePath, { pages: 1, animated: false });
	const metadata = await image.metadata();
	const pngBytes = await image.png().toBuffer();

	const pdfDoc = await PDFDocument.create();
	const pageWidth = metadata.width || 595;
	const pageHeight = metadata.height || 842;
	const page = pdfDoc.addPage([pageWidth, pageHeight]);
	const embedded = await pdfDoc.embedPng(pngBytes);
	page.drawImage(embedded, {
		x: 0,
		y: 0,
		width: pageWidth,
		height: pageHeight
	});

	fs.writeFileSync(outputPath, await pdfDoc.save());
	return outputPath;
}

function splitLinesIntoPages(text, maxLineLength = 95, linesPerPage = 42) {
	const allLines = [];
	for (const originalLine of text.replace(/\r\n/g, "\n").split("\n")) {
		const line = originalLine || " ";
		if (line.length <= maxLineLength) {
			allLines.push(line);
			continue;
		}
		for (let index = 0; index < line.length; index += maxLineLength) {
			allLines.push(line.slice(index, index + maxLineLength));
		}
	}

	const pages = [];
	for (let index = 0; index < allLines.length; index += linesPerPage) {
		pages.push(allLines.slice(index, index + linesPerPage));
	}
	return pages.length ? pages : [[" "]];
}

async function ensurePdfForText(sourcePath) {
	const outputPath = getConvertedPath(sourcePath);
	if (fs.existsSync(outputPath)) {
		return outputPath;
	}

	const content = fs.readFileSync(sourcePath, "utf8");
	const pdfDoc = await PDFDocument.create();
	const font = await pdfDoc.embedFont(StandardFonts.Courier);
	const pages = splitLinesIntoPages(content);

	for (const lines of pages) {
		const page = pdfDoc.addPage([595.28, 841.89]);
		let y = 800;
		for (const line of lines) {
			page.drawText(line, {
				x: 40,
				y,
				size: 10,
				font,
				color: rgb(0.1, 0.1, 0.1)
			});
			y -= 18;
		}
	}

	fs.writeFileSync(outputPath, await pdfDoc.save());
	return outputPath;
}

async function ensurePdfForOfficeDocument(sourcePath) {
	const outputPath = getConvertedPath(sourcePath);
	if (fs.existsSync(outputPath)) {
		return outputPath;
	}

	const inputBuffer = fs.readFileSync(sourcePath);
	try {
		const pdfBuffer = await convertWithLibre(inputBuffer, ".pdf", undefined);
		fs.writeFileSync(outputPath, pdfBuffer);
		return outputPath;
	} catch (error) {
		throw new Error(
			`LibreOffice conversion failed for ${path.basename(sourcePath)}. Install LibreOffice on the shop PC to print Office documents.`
		);
	}
}

async function ensurePrintablePdf(sourcePath) {
	const extension = getExtension(sourcePath);
	if (PDF_EXTENSIONS.has(extension)) {
		return sourcePath;
	}
	if (IMAGE_EXTENSIONS.has(extension)) {
		return ensurePdfForImage(sourcePath);
	}
	if (TEXT_EXTENSIONS.has(extension)) {
		return ensurePdfForText(sourcePath);
	}
	if (LIBREOFFICE_EXTENSIONS.has(extension)) {
		return ensurePdfForOfficeDocument(sourcePath);
	}

	throw new Error(
		`Unsupported file type ${extension || "(no extension)"}. Supported groups: PDF, images, text files, and Office documents via LibreOffice.`
	);
}

function createWindow() {
	console.info("Creating main window...");
	const win = new BrowserWindow({
		width: 1280,
		height: 840,
		minWidth: 960,
		minHeight: 700,
		webPreferences: {
			preload: path.join(__dirname, "preload.js"),
			contextIsolation: true,
			nodeIntegration: false
		}
	});

	const devServerUrl = process.env.VITE_DEV_SERVER_URL || (process.env.NODE_ENV === "development" ? "http://localhost:5174" : "");
	if (devServerUrl) {
		console.info("Loading renderer from dev server", { devServerUrl });
		win.loadURL(devServerUrl);
	} else {
		const prodIndexPath = path.resolve(__dirname, "../dist/index.html");
		console.info("Loading renderer from file", { prodIndexPath });
		win.loadFile(path.resolve(__dirname, "../dist/index.html"));
	}

	win.webContents.on("did-finish-load", () => {
		console.info("Renderer did-finish-load");
	});

	win.webContents.on("console-message", (_event, level, message, line, sourceId) => {
		console.info("Renderer console", { level, message, line, sourceId });
	});

	win.webContents.on("did-fail-load", (_event, errorCode, errorDescription, validatedURL) => {
		console.error("Renderer failed to load", { errorCode, errorDescription, validatedURL });
	});

	win.webContents.on("render-process-gone", (_event, details) => {
		console.error("Renderer process terminated", details);
	});

	win.on("unresponsive", () => {
		console.warn("Main window became unresponsive");
	});
}

async function downloadJobFile(jobId) {
	const savedPaths = configStore.get("downloadedJobPaths") || {};
	const existingPath = savedPaths[String(jobId)];
	if (existingPath && fs.existsSync(existingPath)) {
		return { savedPath: existingPath, skipped: true, reason: "already_downloaded" };
	}

	const response = await fetchWithApiBaseCandidates(`/api/jobs/${jobId}/file`);
	if (!response.ok) {
		throw new Error(`Download failed for job ${jobId}`);
	}

	const disposition = response.headers.get("content-disposition") || "";
	const fileNameMatch = disposition.match(/filename="?([^\"]+)"?/i);
	const originalName = fileNameMatch?.[1] || `job_${jobId}.pdf`;

	const arrayBuffer = await response.arrayBuffer();
	const buffer = Buffer.from(arrayBuffer);

	const dir = path.join(app.getPath("downloads"), "PandaPrint");
	fs.mkdirSync(dir, { recursive: true });
	const finalPath = path.join(dir, `${jobId}_${originalName}`);
	fs.writeFileSync(finalPath, buffer);

	configStore.set(`downloadedJobPaths.${jobId}`, finalPath);
	return { savedPath: finalPath };
}

async function ensureLocalJobFile(jobId) {
	const jobKey = String(jobId);
	const savedPaths = configStore.get("downloadedJobPaths") || {};
	const knownPath = savedPaths[jobKey];

	if (knownPath && fs.existsSync(knownPath)) {
		return knownPath;
	}

	if (knownPath && !fs.existsSync(knownPath)) {
		delete savedPaths[jobKey];
		configStore.set("downloadedJobPaths", savedPaths);
	}

	const result = await downloadJobFile(jobId);
	if (!result?.savedPath || !fs.existsSync(result.savedPath)) {
		throw new Error(`Local file not found for job ${jobId}`);
	}

	return result.savedPath;
}

function getJobAgeMs(job, nowMs = Date.now()) {
	const primaryTime = job?.status === "printed"
		? (job?.printed_at || job?.updated_at || job?.created_at)
		: (job?.updated_at || job?.created_at || job?.printed_at);
	const timestamp = Date.parse(primaryTime || "");
	if (!Number.isFinite(timestamp)) {
		return 0;
	}
	return Math.max(0, nowMs - timestamp);
}

function shouldKeepLocalCopy(job, nowMs = Date.now()) {
	if (!job) {
		return false;
	}
	if (String(job.status || "").toLowerCase() !== "printed") {
		return true;
	}
	const retentionMs = LOCAL_FILE_RETENTION_MINUTES * 60 * 1000;
	return getJobAgeMs(job, nowMs) <= retentionMs;
}

function deleteLocalFileIfExists(filePath) {
	if (!filePath || !fs.existsSync(filePath)) {
		return;
	}
	try {
		fs.unlinkSync(filePath);
	} catch (error) {
		console.warn("Failed to delete local downloaded file", { filePath, message: error?.message || error });
	}
}

function deleteLocalJobFileArtifacts(filePath) {
	if (!filePath) {
		return;
	}

	deleteLocalFileIfExists(filePath);
	const convertedPath = getConvertedPath(filePath);
	if (convertedPath && convertedPath !== filePath) {
		deleteLocalFileIfExists(convertedPath);
	}
}

function clearUserScopedRuntimeState() {
	const savedPaths = configStore?.get?.("downloadedJobPaths") || {};
	for (const localPath of Object.values(savedPaths)) {
		deleteLocalJobFileArtifacts(localPath);
	}

	configStore.set({
		downloadedJobPaths: {},
		localJobHistory: {},
		authToken: "",
		authUser: null,
		authClient: null,
		shopDetailsCache: null
	});

	currentPrintJobId = null;
	activeAutoJobIds.clear();
	printerAssignments.clear();
	printerAssignmentDetails.clear();
	printerLastError.clear();
	cancelRequestedJobIds.clear();
	lastAutoProcessorErrorKey = "";
	lastAutoProcessorErrorAt = 0;
	isSyncingQueuedFiles = false;
}

async function syncQueuedFiles(queues) {
	const allKnownJobs = [
		...queues.paymentQueue,
		...queues.verificationQueue,
		...queues.approvalQueue,
		...queues.printQueue,
		...queues.printedQueue,
		...queues.failedQueue
	];
	const nowMs = Date.now();
	const jobsById = new Map(allKnownJobs.map((job) => [String(job.id), job]));
	const savedPaths = { ...(configStore.get("downloadedJobPaths") || {}) };
	let savedPathsChanged = false;

	for (const [jobId, localPath] of Object.entries(savedPaths)) {
		const job = jobsById.get(String(jobId));
		if (!shouldKeepLocalCopy(job, nowMs)) {
			deleteLocalFileIfExists(localPath);
			delete savedPaths[jobId];
			savedPathsChanged = true;
		}
	}

	if (savedPathsChanged) {
		configStore.set("downloadedJobPaths", savedPaths);
	}

	for (const job of allKnownJobs) {
		if (!shouldKeepLocalCopy(job, nowMs)) {
			continue;
		}

		const localPath = savedPaths[String(job.id)];
		if (localPath && fs.existsSync(localPath)) {
			continue;
		}

		if (localPath && !fs.existsSync(localPath)) {
			delete savedPaths[String(job.id)];
			configStore.set("downloadedJobPaths", savedPaths);
		}

		try {
			await downloadJobFile(job.id);
		} catch (error) {
			console.error(`Predownload failed for job ${job.id}`, error);
		}
	}
}

function syncQueuedFilesInBackground(queues) {
	if (isSyncingQueuedFiles) {
		return;
	}

	isSyncingQueuedFiles = true;
	syncQueuedFiles(queues)
		.catch((error) => {
			console.error("Background queue predownload failed", error);
		})
		.finally(() => {
			isSyncingQueuedFiles = false;
		});
}

async function processOneApprovedJob() {
	const token = configStore.get("authToken") || "";
	const authClient = configStore.get("authClient") || null;
	flowLog("auto.cycle.start", {
		hasToken: Boolean(token),
		clientId: authClient?.id || null,
		activeAutoJobs: activeAutoJobIds.size,
		activeAssignments: printerAssignments.size
	});
	if (!token || !authClient?.id) {
		flowLog("auto.cycle.skip.no-auth");
		return;
	}

	const queues = await request("/api/queues");
	syncLocalHistoryFromQueues(queues);
	flowLog("auto.queues.loaded", {
		approval: queues?.approvalQueue?.length || 0,
		printing: queues?.printQueue?.length || 0,
		failed: queues?.failedQueue?.length || 0
	});
	syncQueuedFilesInBackground(queues);

	const config = configStore.store;
	if (!config.autoProcess) {
		flowLog("auto.cycle.skip.disabled");
		return;
	}

	const activeHold = getActiveAutoPrintHold();
	if (activeHold) {
		flowLog("auto.cycle.skip.print-done-hold", {
			action: activeHold.action,
			jobId: activeHold.jobId || null,
			resumeAt: activeHold.resumeAt || null
		});
		return;
	}

	const approvalQueue = queues.approvalQueue || [];
	if (!approvalQueue.length) {
		flowLog("auto.cycle.skip.no-ready-jobs");
		return;
	}

	const printers = await getPrinters();
	const usablePrinters = getAvailablePhysicalPrinters(printers);
	if (!usablePrinters.length) {
		flowLog("auto.cycle.skip.no-available-printers");
		throw new Error("No available physical printer found.");
	}

	const sanitizedConfig = sanitizeConfiguredPrinters(configStore.store);
	for (const job of approvalQueue) {
		if (getActiveAutoPrintHold()) {
			flowLog("auto.job.skip.print-done-hold", { jobId: job.id });
			break;
		}
		const jobKey = toJobKey(job.id);
		if (activeAutoJobIds.has(jobKey) || cancelRequestedJobIds.has(jobKey)) {
			flowLog("auto.job.skip.already-active-or-cancelled", { jobId: job.id });
			continue;
		}

		const assignedPrinter = pickAutoAssignedPrinter(job, printers, sanitizedConfig);
		if (!assignedPrinter) {
			flowLog("auto.job.skip.no-free-matching-printer", { jobId: job.id });
			continue;
		}

		flowLog("auto.job.assigned", { jobId: job.id, printer: assignedPrinter });
		activeAutoJobIds.add(jobKey);
		printerAssignments.set(assignedPrinter, jobKey);
		printerAssignmentDetails.set(assignedPrinter, {
			jobId: Number(job.id),
			queueToken: job.queue_token || null,
			fileName: job.original_name || null,
			effectivePages: getEffectiveJobPageCount(job),
			copies: Number(job.copies) || 1,
			colorMode: job.color_mode || "bw",
			startedAt: new Date().toISOString()
		});
		printerLastUsedAt.set(assignedPrinter, Date.now());

		void processJobById(job.id, { preferredPrinterName: assignedPrinter })
			.catch((error) => {
				flowError("auto.job.process", error, { jobId: job.id, printer: assignedPrinter });
				logAutoProcessorError(error);
			})
			.finally(() => {
				activeAutoJobIds.delete(jobKey);
				if (printerAssignments.get(assignedPrinter) === jobKey) {
					printerAssignments.delete(assignedPrinter);
				}
				if (printerAssignmentDetails.get(assignedPrinter)?.jobId === Number(job.id)) {
					printerAssignmentDetails.delete(assignedPrinter);
				}
				flowLog("auto.job.released", { jobId: job.id, printer: assignedPrinter });
				autoProcessorWakeRequested = true;
			});
	}
}

async function processJobById(jobId, options = {}) {
	const jobKey = toJobKey(jobId);
	let primaryPrinterName = "";
	let lastTriedPrinterName = "";
	let progressTimer = null;
	flowLog("job.process.start", { jobId, preferredPrinter: options?.preferredPrinterName || null });
	currentPrintJobId = jobKey;
	const queues = await request("/api/queues");
	syncLocalHistoryFromQueues(queues);
	const nextJob = queues.approvalQueue.find((job) => Number(job.id) === Number(jobId));
	if (!nextJob) {
		if (currentPrintJobId === jobKey) {
			currentPrintJobId = null;
		}
		throw new Error("Job is not in Ready for Print queue.");
	}
	flowLog("job.process.ready-found", {
		jobId: nextJob.id,
		queueToken: nextJob.queue_token || null,
		colorMode: nextJob.color_mode,
		copies: nextJob.copies,
		pageCount: nextJob.page_count,
		duplex: nextJob.duplex
	});

	const downloadResult = await downloadJobFile(nextJob.id);
	flowLog("job.file.downloaded", { jobId: nextJob.id, path: downloadResult?.savedPath || null });
	let startedPrint = false;

	try {
		assertPrintNotCancelled(nextJob.id);
		const started = await request(`/api/jobs/${nextJob.id}/start-print`, "POST");
		startedPrint = true;
		upsertLocalJobHistoryEntries([started?.job].filter(Boolean));
		flowLog("job.state.start-print.sent", { jobId: nextJob.id });

		const sourcePath = downloadResult.savedPath;
		const extension = getExtension(sourcePath);
		let filePath;

		try {
			assertPrintNotCancelled(nextJob.id);
			filePath = await ensurePrintablePdf(sourcePath);
			flowLog("job.file.converted", { jobId: nextJob.id, sourcePath, printablePath: filePath });
		} catch (conversionError) {
			flowError("job.file.convert", conversionError, { jobId: nextJob.id, sourcePath });
			if (LIBREOFFICE_EXTENSIONS.has(extension) && isLibreOfficeUnavailableError(conversionError)) {
				assertPrintNotCancelled(nextJob.id);
				await tryPrintViaWindowsAssociation(sourcePath);
				flowLog("job.print.windows-association", { jobId: nextJob.id, sourcePath });
				assertPrintNotCancelled(nextJob.id);
				const completedViaAssociation = await request(`/api/jobs/${nextJob.id}/complete-print`, "POST");
				upsertLocalJobHistoryEntries([completedViaAssociation?.job].filter(Boolean));
				setPrintDoneAutoHold(completedViaAssociation?.job || nextJob);
				flowLog("job.state.complete-print.sent", { jobId: nextJob.id, via: "windows-association" });
				return;
			}
			throw conversionError;
		}

		const printers = await getPrinters();
		if (!printers.length) {
			throw new Error("No Windows printer found. Add printer in system settings first.");
		}

		const config = sanitizeConfiguredPrinters(configStore.store);
		const preferredPrinterName = String(options?.preferredPrinterName || "").trim();
		const printerName = preferredPrinterName || pickPrinterForJob(nextJob, printers, config);
		if (!printerName) {
			throw new Error("No supported printer available. XPS / Fax / OneNote are blocked for auto print.");
		}
		primaryPrinterName = printerName;
		lastTriedPrinterName = printerName;
		flowLog("job.printer.selected", {
			jobId: nextJob.id,
			selected: printerName,
			preferred: preferredPrinterName || null
		});

		const selectedPrinter = printers.find((p) => String(p.name) === String(printerName));
		if (isPrinterUnavailable(selectedPrinter)) {
			throw new Error(`Selected printer is offline/unavailable: ${printerName}`);
		}

		try {
			assertPrintNotCancelled(nextJob.id);
			const expectedTotalPages = getEffectiveJobPageCount(nextJob);
			await reportPrintProgress(nextJob.id, 0, expectedTotalPages);
			let lastReportedPrinted = -1;
			let lastReportedTotal = -1;
			const startProgressMonitor = (activePrinterName) => {
				if (progressTimer) {
					clearInterval(progressTimer);
				}
				progressTimer = setInterval(async () => {
					try {
						const spoolerTopJob = await getWindowsSpoolerTopJob(activePrinterName);
						const spoolerPrinted = Number(spoolerTopJob?.pagesPrinted);
						const spoolerTotal = Number(spoolerTopJob?.totalPages);
						const nextPrinted = Number.isFinite(spoolerPrinted) ? Math.max(0, Math.floor(spoolerPrinted)) : 0;
						const nextTotal = Number.isFinite(spoolerTotal) && spoolerTotal > 0
							? Math.floor(spoolerTotal)
							: expectedTotalPages;
						if (nextPrinted === lastReportedPrinted && nextTotal === lastReportedTotal) {
							return;
						}
						lastReportedPrinted = nextPrinted;
						lastReportedTotal = nextTotal;
						await reportPrintProgress(nextJob.id, nextPrinted, nextTotal);
					} catch {
						// Ignore spooler polling errors to keep print flow resilient.
					}
				}, 1200);
			};

			startProgressMonitor(printerName);
			flowLog("job.print.attempt", { jobId: nextJob.id, printer: printerName, options: buildPrintOptions(nextJob, printerName) });
			await print(filePath, buildPrintOptions(nextJob, printerName));
			clearPrinterLastError(printerName);
			flowLog("job.print.success", { jobId: nextJob.id, printer: printerName });
		} catch (firstError) {
			setPrinterLastError(printerName, firstError);
			flowError("job.print.primary", firstError, { jobId: nextJob.id, printer: printerName });
			const fallbackPrinter = getAvailablePhysicalPrinters(printers)
				.find((p) => p.name !== printerName && (!printerAssignments.has(p.name) || printerAssignments.get(p.name) === jobKey))
				?.name;
			if (!fallbackPrinter) {
				throw firstError;
			}

			console.warn(`Primary printer failed (${printerName}). Retrying job ${nextJob.id} on ${fallbackPrinter}.`);
			assertPrintNotCancelled(nextJob.id);
			lastTriedPrinterName = fallbackPrinter;
			if (progressTimer) {
				clearInterval(progressTimer);
			}
			flowLog("job.print.retry", { jobId: nextJob.id, printer: fallbackPrinter });
			progressTimer = setInterval(async () => {
				try {
					const spoolerTopJob = await getWindowsSpoolerTopJob(fallbackPrinter);
					const spoolerPrinted = Number(spoolerTopJob?.pagesPrinted);
					const spoolerTotal = Number(spoolerTopJob?.totalPages);
					const nextPrinted = Number.isFinite(spoolerPrinted) ? Math.max(0, Math.floor(spoolerPrinted)) : 0;
					const nextTotal = Number.isFinite(spoolerTotal) && spoolerTotal > 0
						? Math.floor(spoolerTotal)
						: getEffectiveJobPageCount(nextJob);
					await reportPrintProgress(nextJob.id, nextPrinted, nextTotal);
				} catch {
					// Ignore spooler polling errors to keep print flow resilient.
				}
			}, 1200);
			await print(filePath, buildPrintOptions(nextJob, fallbackPrinter));
			clearPrinterLastError(fallbackPrinter);
			flowLog("job.print.success", { jobId: nextJob.id, printer: fallbackPrinter, retried: true });
		}

		if (progressTimer) {
			clearInterval(progressTimer);
			progressTimer = null;
		}
		await reportPrintProgress(nextJob.id, getEffectiveJobPageCount(nextJob), getEffectiveJobPageCount(nextJob));
		assertPrintNotCancelled(nextJob.id);
		const completed = await request(`/api/jobs/${nextJob.id}/complete-print`, "POST");
		upsertLocalJobHistoryEntries([completed?.job].filter(Boolean));
		setPrintDoneAutoHold(completed?.job || nextJob);
		flowLog("job.state.complete-print.sent", { jobId: nextJob.id });
	} catch (error) {
		const cancelled = isPrintCancelError(error) || cancelRequestedJobIds.has(toJobKey(nextJob.id));
		try {
			if (startedPrint) {
				const failed = await request(`/api/jobs/${nextJob.id}/print-failed`, "POST");
				upsertLocalJobHistoryEntries([failed?.job].filter(Boolean));
			}
		} catch {
			// Ignore status update failure and throw the original error.
		}
		if (cancelled) {
			console.info(`Print cancelled for job ${nextJob.id}`);
			flowLog("job.process.cancelled", { jobId: nextJob.id });
			return;
		}
		setPrinterLastError(lastTriedPrinterName || primaryPrinterName, error);
		flowError("job.process", error, {
			jobId: nextJob.id,
			primaryPrinter: primaryPrinterName || null,
			lastTriedPrinter: lastTriedPrinterName || null
		});
		throw error;
	} finally {
		if (progressTimer) {
			clearInterval(progressTimer);
		}
		if (currentPrintJobId === jobKey) {
			currentPrintJobId = null;
		}
		cancelRequestedJobIds.delete(jobKey);
		flowLog("job.process.end", { jobId, clearedCurrent: true });
	}
}

async function startAutoProcessor() {
	while (true) {
		if (!isProcessing) {
			isProcessing = true;
			try {
				await processOneApprovedJob();
			} catch (error) {
				flowError("auto.cycle", error);
				logAutoProcessorError(error);
			} finally {
				isProcessing = false;
			}
		}
		await waitForNextAutoCycle(Number(configStore.get("pollIntervalMs")) || 3000);
	}
}

ipcMain.handle("download-job", async (_, jobId) => {
	return downloadJobFile(jobId);
});

ipcMain.handle("list-printers", async () => {
	const printers = await getPrinters();
	return getPhysicalPrinters(printers)
		.map((p) => ({ name: p.name, isDefault: Boolean(p.isDefault) }));
});

ipcMain.handle("get-printer-live-status", async () => {
	try {
		const snapshot = await getPrinterLiveStatusSnapshot();
		flowLog("printer.live-status.snapshot", { printers: snapshot?.printers?.length || 0 });
		return snapshot;
	} catch (error) {
		flowError("printer.live-status.snapshot", error);
		return {
			generatedAt: new Date().toISOString(),
			printers: [],
			error: String(error?.message || error || "Failed to fetch printer live status"),
			notes: [
				"Live page progress comes from Windows spooler when available."
			]
		};
	}
});

ipcMain.handle("get-printer-config", () => {
	return sanitizeConfiguredPrinters(configStore.store);
});

ipcMain.handle("get-local-analytics", async (_, range = "all") => {
	try {
		const snapshot = buildLocalAnalytics(String(range || "all"));
		flowLog("analytics.local.snapshot", {
			range: snapshot.range,
			totalJobs: snapshot.totalJobs,
			printedJobs: snapshot.printedJobs,
			failedJobs: snapshot.failedJobs
		});
		return snapshot;
	} catch (error) {
		flowError("analytics.local.snapshot", error, { range });
		return {
			range: String(range || "all"),
			totalJobs: 0,
			printedJobs: 0,
			failedJobs: 0,
			pendingJobs: 0,
			totalPages: 0,
			revenuePrinted: 0,
			colorJobs: 0,
			bwJobs: 0,
			recentLogs: []
		};
	}
});

ipcMain.handle("save-printer-config", (_, nextConfig) => {
	const safeInput = sanitizeConfiguredPrinters(nextConfig || {});
	const nextBwPrinters = getConfiguredPrinterNames(safeInput, "bw");
	const nextColorPrinters = getConfiguredPrinterNames(safeInput, "color");
	const merged = {
		...sanitizeConfiguredPrinters(configStore.store),
		...safeInput,
		bwPrinters: nextBwPrinters,
		colorPrinters: nextColorPrinters,
		bwPrinter: nextBwPrinters[0] || "",
		colorPrinter: nextColorPrinters[0] || "",
		developerRoutingEnabled: Boolean(safeInput?.developerRoutingEnabled),
		pageRoutingRules: safeInput?.pageRoutingRules || { bw: {}, color: {} },
		printDoneAlarmEnabled: safeInput?.printDoneAlarmEnabled !== false,
		printDoneAlarmSoundPath: String(safeInput?.printDoneAlarmSoundPath || ""),
		printDoneNextAction: normalizePrintDoneNextAction(safeInput?.printDoneNextAction),
		printDoneCooldownSeconds: normalizePrintDoneCooldownSeconds(safeInput?.printDoneCooldownSeconds),
		autoPrintHold: normalizePrintDoneNextAction(safeInput?.printDoneNextAction) === "continue"
			? null
			: (configStore.get("autoPrintHold") || null),
		pollIntervalMs: Number(safeInput?.pollIntervalMs || configStore.get("pollIntervalMs") || 3000)
	};
	configStore.set(merged);
	activeApiBase = normalizeApiBaseUrl(merged.apiBase || API_BASE);
	flowLog("config.saved", {
		bwPrinters: merged.bwPrinters || [],
		colorPrinters: merged.colorPrinters || [],
		developerRoutingEnabled: Boolean(merged.developerRoutingEnabled),
		printDoneNextAction: merged.printDoneNextAction,
		printDoneCooldownSeconds: merged.printDoneCooldownSeconds,
		pollIntervalMs: merged.pollIntervalMs
	});
	return sanitizeConfiguredPrinters(configStore.store);
});

ipcMain.handle("resume-auto-print-after-alarm", () => {
	flowLog("auto.print-done-hold.resume");
	return resumeAutoPrintAfterAlarm();
});

ipcMain.handle("api-request", async (_, payload = {}) => {
	const pathname = String(payload?.path || "").trim();
	if (!pathname.startsWith("/")) {
		throw new Error("Invalid API path");
	}

	const method = String(payload?.method || "GET").toUpperCase();
	const tokenFromPayload = String(payload?.token || "").trim();
	const tokenFromStore = String(configStore?.get("authToken") || "").trim();
	const token = tokenFromPayload || tokenFromStore;
	const headers = {
		...(payload?.body !== undefined ? { "Content-Type": "application/json" } : {}),
		...(token ? { Authorization: `Bearer ${token}` } : {})
	};

	const response = await fetchWithApiBaseCandidates(pathname, {
		method,
		headers,
		body: payload?.body !== undefined ? JSON.stringify(payload.body) : undefined
	});

	const text = await readErrorBody(response);
	let parsed = null;
	if (text) {
		try {
			parsed = JSON.parse(text);
		} catch {
			parsed = null;
		}
	}

	if (!response.ok) {
		handleExpiredAuthResponse(response, text);
		throw new Error(parsed?.error || text || `Request failed: ${pathname}`);
	}

	return parsed ?? { ok: true };
});

ipcMain.handle("select-alarm-sound", async () => {
	const result = await dialog.showOpenDialog({
		title: "Select print completion alarm",
		properties: ["openFile"],
		filters: [
			{ name: "Audio Files", extensions: ["mp3", "wav", "m4a", "aac", "ogg"] }
		]
	});
	if (result.canceled || !result.filePaths?.length) {
		return { canceled: true, filePath: "" };
	}
	return { canceled: false, filePath: result.filePaths[0] };
});

ipcMain.handle("retry-failed-job", async (_, jobId) => {
	return request(`/api/jobs/${jobId}/requeue`, "POST");
});

ipcMain.handle("force-print-job", async (_, jobId) => {
	flowLog("manual.force-print.requested", { jobId });
	await processJobById(jobId);
	flowLog("manual.force-print.completed", { jobId });
	return { ok: true };
});

function removeLocalJobArtifacts(jobId) {
	const savedPaths = configStore.get("downloadedJobPaths") || {};
	const localPath = savedPaths[String(jobId)];

	if (localPath && fs.existsSync(localPath)) {
		fs.unlinkSync(localPath);
	}

	delete savedPaths[String(jobId)];
	configStore.set("downloadedJobPaths", savedPaths);
}

ipcMain.handle("cancel-job", async (_, jobId) => {
	flowLog("manual.cancel-job.requested", { jobId });
	const result = await request(`/api/jobs/${jobId}`, "DELETE");
	removeLocalJobArtifacts(jobId);
	flowLog("manual.cancel-job.completed", { jobId });
	return result;
});

ipcMain.handle("cancel-current-print-job", async (_, jobId) => {
	const jobKey = toJobKey(jobId);
	cancelRequestedJobIds.add(jobKey);
	flowLog("manual.cancel-current-print.requested", { jobId });

	try {
		await request(`/api/jobs/${jobId}/print-failed`, "POST");
	} catch {
		// Ignore transition errors here. We still attempt deletion.
	}

	const result = await request(`/api/jobs/${jobId}`, "DELETE");
	removeLocalJobArtifacts(jobId);
	flowLog("manual.cancel-current-print.completed", { jobId });
	return {
		ok: true,
		removed: result?.removed || null
	};
});

ipcMain.handle("open-job-file", async (_, jobId) => {
	let filePath;
	try {
		filePath = await ensureLocalJobFile(jobId);
	} catch (error) {
		throw new Error(`Local file not found for this job. Auto-download failed: ${error?.message || error}`);
	}
	return shell.openPath(filePath);
});

ipcMain.handle("get-job-preview-info", async (_, jobId) => {
	let filePath;
	try {
		filePath = await ensureLocalJobFile(jobId);
	} catch {
		return { exists: false };
	}

	const extension = getExtension(filePath);
	return {
		exists: true,
		localPath: filePath,
		extension,
		isImage: IMAGE_EXTENSIONS.has(extension),
		isPdf: PDF_EXTENSIONS.has(extension),
		// Renderer is served over http:// in development and cannot load local file:// URLs.
		previewUrl: null
	};
});

ipcMain.handle("get-job-preview-content", async (_, jobId) => {
	let filePath;
	try {
		filePath = await ensureLocalJobFile(jobId);
	} catch {
		return { exists: false };
	}

	const extension = getExtension(filePath);
	try {
		return {
			localPath: filePath,
			extension,
			...loadInlinePreviewContent(filePath, extension)
		};
	} catch (error) {
		return {
			exists: true,
			localPath: filePath,
			extension,
			kind: "unsupported",
			reason: `Inline preview failed: ${error?.message || error}`
		};
	}
});

ipcMain.handle("auth-login", async (_, { username, password }) => {
	const bases = buildApiBaseCandidates();
	let lastError;
	for (const base of bases) {
		try {
			const response = await runtimeFetch(`${base}/api/auth/login`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ username, password })
			});
			const body = await response.json();
			if (!response.ok) throw new Error(body.error || "Login failed");
			const previousUserId = Number(configStore.get("authUser")?.id || 0);
			const previousClientId = Number(configStore.get("authClient")?.id || 0);
			const nextUserId = Number(body?.user?.id || 0);
			const nextClientId = Number(body?.client?.id || 0);
			if (
				(previousUserId && previousUserId !== nextUserId)
				|| (previousClientId && previousClientId !== nextClientId)
			) {
				clearUserScopedRuntimeState();
			}
			configStore.set("authToken", body.token);
			configStore.set("authUser", body.user);
			configStore.set("authClient", body.client);
			const details = mapClientToShopDetails(body.client);
			if (details) {
				configStore.set("shopDetailsCache", {
					date: getTodayKey(),
					clientId: details.clientId,
					fetchedAt: new Date().toISOString(),
					details
				});
			}
			const configuredWebBaseUrl = String(process.env.WEB_BASE_URL || process.env.VITE_WEB_BASE_URL || "").trim();
			if (configuredWebBaseUrl) {
				configStore.set("webBaseUrl", normalizeWebBaseUrl(configuredWebBaseUrl));
			}
			activeApiBase = base;
			return { token: body.token, user: body.user, client: body.client };
		} catch (error) {
			if (isNetworkConnectionError(error)) {
				lastError = error;
				continue;
			}
			throw error;
		}
	}
	throw lastError || new Error("Backend unreachable");
});

ipcMain.handle("auth-logout", () => {
	clearUserScopedRuntimeState();
	const configuredWebBaseUrl = String(process.env.WEB_BASE_URL || process.env.VITE_WEB_BASE_URL || "").trim();
	if (configuredWebBaseUrl) {
		configStore.set("webBaseUrl", normalizeWebBaseUrl(configuredWebBaseUrl));
	}
	return { ok: true };
});

ipcMain.handle("auth-get-state", () => {
	return {
		token: configStore.get("authToken") || "",
		user: configStore.get("authUser") || null,
		client: configStore.get("authClient") || null
	};
});

ipcMain.handle("shop-get-details", async (_, options = {}) => {
	const token = configStore.get("authToken") || "";
	const authClient = configStore.get("authClient") || null;
	if (!token || !authClient?.id) {
		return { ok: false, details: null, source: "no-auth" };
	}

	const forceRefresh = Boolean(options?.forceRefresh);
	const today = getTodayKey();
	const cache = configStore.get("shopDetailsCache") || null;

	const isCacheValid = Boolean(
		!forceRefresh
		&& cache
		&& cache.date === today
		&& Number(cache.clientId) === Number(authClient.id)
		&& cache.details
	);

	if (isCacheValid) {
		return { ok: true, details: cache.details, source: "cache" };
	}

	try {
		const response = await fetchWithApiBaseCandidates("/api/auth/me", { method: "GET" });
		if (!response.ok) {
			const text = await readErrorBody(response);
			throw new Error(text || "Failed to load shop details");
		}
		const body = await response.json();
		const details = mapClientToShopDetails(body?.client);
		if (!details) {
			throw new Error("Shop details not found");
		}

		configStore.set("authClient", body.client);
		configStore.set("shopDetailsCache", {
			date: today,
			clientId: details.clientId,
			fetchedAt: new Date().toISOString(),
			details
		});
		return { ok: true, details, source: "network" };
	} catch (error) {
		if (cache?.details && Number(cache.clientId) === Number(authClient.id)) {
			return { ok: true, details: cache.details, source: "cache-fallback", warning: String(error?.message || error) };
		}
		throw error;
	}
});

app.on("render-process-gone", (_event, webContents, details) => {
	console.error("App-level render-process-gone", {
		id: webContents?.id,
		reason: details?.reason,
		exitCode: details?.exitCode
	});
});

app.on("child-process-gone", (_event, details) => {
	console.error("Child process terminated", details);
});

app.whenReady().then(async () => {
	try {
		console.info("App is ready. Starting bootstrap...");
		await initializeConfigStore();
		createWindow();
		startAutoProcessor();
		console.info("Bootstrap completed.");
	} catch (error) {
		console.error("Bootstrap failed", error);
		app.quit();
		return;
	}

	app.on("activate", () => {
		console.info("App activate event.");
		if (BrowserWindow.getAllWindows().length === 0) {
			createWindow();
		}
	});
});

app.on("window-all-closed", () => {
	console.info("All windows closed.");
	if (process.platform !== "darwin") {
		app.quit();
	}
});
