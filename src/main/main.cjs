const { app, BrowserWindow, ipcMain, shell } = require("electron");
const http = require("node:http");
const https = require("node:https");
const path = require("node:path");
const fs = require("node:fs");
const { execFile } = require("node:child_process");
const { URL } = require("node:url");
const { promisify } = require("node:util");
const Store = require("electron-store");
const libre = require("libreoffice-convert");
const { PDFDocument, StandardFonts, rgb } = require("pdf-lib");
const pdfToPrinter = require("pdf-to-printer");
const sharp = require("sharp");

const convertWithLibre = promisify(libre.convert);
const execFileAsync = promisify(execFile);
const { getPrinters, print } = pdfToPrinter;

let logFilePath = "";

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

const API_BASE = process.env.API_BASE || "https://git-pipeline.metatronhost.in/print-panda";
const DEFAULT_WEB_BASE_URL = process.env.WEB_BASE_URL || "https://print-panda.me";
let isProcessing = false;
let activeApiBase = API_BASE;
let lastAutoProcessorErrorKey = "";
let lastAutoProcessorErrorAt = 0;
let lastIgnoredLibreCleanupAt = 0;

const PDF_EXTENSIONS = new Set([".pdf"]);
const IMAGE_EXTENSIONS = new Set([".jpg", ".jpeg", ".png", ".webp", ".gif", ".bmp", ".tif", ".tiff"]);
const TEXT_EXTENSIONS = new Set([".txt", ".md", ".csv", ".json", ".xml", ".log"]);
const LIBREOFFICE_EXTENSIONS = new Set([
  ".doc", ".docx", ".rtf", ".odt",
  ".xls", ".xlsx", ".ods",
  ".ppt", ".pptx", ".odp"
]);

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

const configStore = new Store({
  name: "panda-print-config",
  defaults: {
    bwPrinter: "",
    colorPrinter: "",
    autoProcess: true,
    pollIntervalMs: 3000,
    downloadedJobPaths: {},
    authToken: "",
    authUser: null,
    authClient: null,
    webBaseUrl: DEFAULT_WEB_BASE_URL
  }
});

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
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
  // API_BASE is resolved from environment with a hosted default fallback.
  return [API_BASE];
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

async function request(pathname, method = "GET") {
  const response = await fetchWithApiBaseCandidates(pathname, { method });
  if (!response.ok) {
    const text = await readErrorBody(response);
    throw new Error(text || `Request failed: ${pathname}`);
  }
  return response.json();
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
  return trimmed && trimmed !== "all" ? pageSelection : undefined;
}

function isVirtualPrinterName(name) {
  const normalized = String(name || "").trim().toLowerCase();
  return normalized.includes("xps document writer")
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

function sanitizeConfiguredPrinters(config) {
  const next = { ...config };
  let changed = false;

  if (next.bwPrinter && isVirtualPrinterName(next.bwPrinter)) {
    next.bwPrinter = "";
    changed = true;
  }
  if (next.colorPrinter && isVirtualPrinterName(next.colorPrinter)) {
    next.colorPrinter = "";
    changed = true;
  }

  if (changed) {
    configStore.set(next);
  }

  return next;
}

function pickPrinterForJob(job, printers, config) {
  const printablePrinters = getPhysicalPrinters(printers);

  const preferred = job.color_mode === "color" ? config.colorPrinter : config.bwPrinter;
  if (preferred && !isVirtualPrinterName(preferred)) {
    return preferred;
  }

  const defaultPrinter = printablePrinters.find((p) => p.isDefault);
  return defaultPrinter?.name || printablePrinters[0]?.name;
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
  const win = new BrowserWindow({
    width: 1280,
    height: 840,
    minWidth: 960,
    minHeight: 700,
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  const devServerUrl = process.env.VITE_DEV_SERVER_URL || (process.env.NODE_ENV === "development" ? "http://localhost:5174" : "");
  if (devServerUrl) {
    win.loadURL(devServerUrl);
  } else {
    win.loadFile(path.resolve(__dirname, "../../dist/index.html"));
  }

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

async function syncQueuedFiles(queues) {
  const allKnownJobs = [
    ...queues.paymentQueue,
    ...queues.verificationQueue,
    ...queues.approvalQueue,
    ...queues.printQueue,
    ...queues.printedQueue,
    ...queues.failedQueue
  ];

  for (const job of allKnownJobs) {
    const savedPaths = configStore.get("downloadedJobPaths") || {};
    const localPath = savedPaths[String(job.id)];
    if (localPath && fs.existsSync(localPath)) {
      continue;
    }

    try {
      await downloadJobFile(job.id);
    } catch (error) {
      console.error(`Predownload failed for job ${job.id}`, error);
    }
  }
}

async function processOneApprovedJob() {
  const queues = await request("/api/queues");
  await syncQueuedFiles(queues);

  const config = configStore.store;
  if (!config.autoProcess) {
    return;
  }

  const nextJob = queues.approvalQueue[0];
  if (!nextJob) {
    return;
  }

  await processJobById(nextJob.id);
}

async function processJobById(jobId) {
  const queues = await request("/api/queues");
  const nextJob = queues.approvalQueue.find((job) => Number(job.id) === Number(jobId));
  if (!nextJob) {
    throw new Error("Job is not in Ready for Print queue.");
  }

  const downloadResult = await downloadJobFile(nextJob.id);
  let startedPrint = false;

  try {
    // Move to printing first so any preflight failure can always transition to print_failed.
    await request(`/api/jobs/${nextJob.id}/start-print`, "POST");
    startedPrint = true;

    const sourcePath = downloadResult.savedPath;
    const extension = getExtension(sourcePath);
    let filePath;

    try {
      filePath = await ensurePrintablePdf(sourcePath);
    } catch (conversionError) {
      if (LIBREOFFICE_EXTENSIONS.has(extension) && isLibreOfficeUnavailableError(conversionError)) {
        await tryPrintViaWindowsAssociation(sourcePath);
        await request(`/api/jobs/${nextJob.id}/complete-print`, "POST");
        return;
      }
      throw conversionError;
    }

    const printers = await getPrinters();
    if (!printers.length) {
      throw new Error("No Windows printer found. Add printer in system settings first.");
    }

    const config = sanitizeConfiguredPrinters(configStore.store);
    const printerName = pickPrinterForJob(nextJob, printers, config);
    if (!printerName) {
      throw new Error("No supported printer available. XPS / Fax / OneNote are blocked for auto print.");
    }

    const selectedPrinter = printers.find((p) => String(p.name) === String(printerName));
    if (isPrinterUnavailable(selectedPrinter)) {
      throw new Error(`Selected printer is offline/unavailable: ${printerName}`);
    }

    try {
      await print(filePath, buildPrintOptions(nextJob, printerName));
    } catch (firstError) {
      const fallbackPrinter = getPhysicalPrinters(printers).find((p) => p.name !== printerName && !isPrinterUnavailable(p))?.name;
      if (!fallbackPrinter) {
        throw firstError;
      }

      console.warn(`Primary printer failed (${printerName}). Retrying job ${nextJob.id} on ${fallbackPrinter}.`);
      await print(filePath, buildPrintOptions(nextJob, fallbackPrinter));
    }

    await request(`/api/jobs/${nextJob.id}/complete-print`, "POST");
  } catch (error) {
    try {
      if (startedPrint) {
        await request(`/api/jobs/${nextJob.id}/print-failed`, "POST");
      }
    } catch {
      // Ignore status update failure and throw the original error.
    }
    throw error;
  }
}

async function startAutoProcessor() {
  while (true) {
    if (!isProcessing) {
      isProcessing = true;
      try {
        await processOneApprovedJob();
      } catch (error) {
        logAutoProcessorError(error);
      } finally {
        isProcessing = false;
      }
    }
    await sleep(Number(configStore.get("pollIntervalMs")) || 3000);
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

ipcMain.handle("get-printer-config", () => {
  return sanitizeConfiguredPrinters(configStore.store);
});

ipcMain.handle("save-printer-config", (_, nextConfig) => {
  const safeInput = sanitizeConfiguredPrinters(nextConfig || {});
  const merged = {
    ...sanitizeConfiguredPrinters(configStore.store),
    ...safeInput,
    pollIntervalMs: Number(safeInput?.pollIntervalMs || configStore.get("pollIntervalMs") || 3000)
  };
  configStore.set(merged);
  return sanitizeConfiguredPrinters(configStore.store);
});

ipcMain.handle("retry-failed-job", async (_, jobId) => {
  return request(`/api/jobs/${jobId}/requeue`, "POST");
});

ipcMain.handle("force-print-job", async (_, jobId) => {
  await processJobById(jobId);
  return { ok: true };
});

ipcMain.handle("cancel-job", async (_, jobId) => {
  const savedPaths = configStore.get("downloadedJobPaths") || {};
  const localPath = savedPaths[String(jobId)];

  const result = await request(`/api/jobs/${jobId}`, "DELETE");

  if (localPath && fs.existsSync(localPath)) {
    fs.unlinkSync(localPath);
  }

  delete savedPaths[String(jobId)];
  configStore.set("downloadedJobPaths", savedPaths);
  return result;
});

ipcMain.handle("open-job-file", async (_, jobId) => {
  const savedPaths = configStore.get("downloadedJobPaths") || {};
  const filePath = savedPaths[String(jobId)];
  if (!filePath || !fs.existsSync(filePath)) {
    throw new Error("Local file not found for this job yet.");
  }
  return shell.openPath(filePath);
});

ipcMain.handle("get-job-preview-info", async (_, jobId) => {
  const savedPaths = configStore.get("downloadedJobPaths") || {};
  const filePath = savedPaths[String(jobId)];
  if (!filePath || !fs.existsSync(filePath)) {
    return { exists: false };
  }

  const extension = getExtension(filePath);
  return {
    exists: true,
    localPath: filePath,
    extension,
    isImage: IMAGE_EXTENSIONS.has(extension),
    isPdf: PDF_EXTENSIONS.has(extension),
    previewUrl: IMAGE_EXTENSIONS.has(extension) ? getPreviewUrlFromPath(filePath) : null
  };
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
      // Save auth state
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
      activeApiBase = base;
      return { token: body.token, user: body.user, client: body.client };
    } catch (error) {
      if (isNetworkConnectionError(error)) { lastError = error; continue; }
      throw error;
    }
  }
  throw lastError || new Error("Backend unreachable");
});

ipcMain.handle("auth-logout", () => {
  configStore.set("authToken", "");
  configStore.set("authUser", null);
  configStore.set("authClient", null);
  configStore.set("shopDetailsCache", null);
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

app.whenReady().then(() => {
  createWindow();
  startAutoProcessor();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});
