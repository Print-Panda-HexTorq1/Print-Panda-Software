import React from "react";
import { AnimatePresence, motion } from "framer-motion";
import { useEffect, useMemo, useRef, useState } from "react";
import { QRCodeSVG } from "qrcode.react";

const API_BASE = (import.meta.env.VITE_API_BASE || "https://git-pipeline.metatronhost.in/print-panda").replace(/\/+$/, "");
const WS_URL = import.meta.env.VITE_WS_URL || "wss://git-pipeline.metatronhost.in/print-panda-ws/";
const DEFAULT_WEB_BASE_URL = (import.meta.env.VITE_WEB_BASE_URL || "https://print-panda.me").replace(/\/+$/, "");

const EMPTY_QUEUES = {
  paymentQueue: [],
  verificationQueue: [],
  approvalQueue: [],
  printQueue: [],
  printedQueue: [],
  failedQueue: []
};

const DEFAULT_SECTION_EXPANDED = {
  printQueue: false,
  approvalQueue: false,
  verificationQueue: false,
  paymentQueue: false,
  printedQueue: false,
  failedQueue: false
};

const DEFAULT_HISTORY_EXPANDED = {
  printedQueue: false,
  failedQueue: false
};

const DEFAULT_PANEL_EXPANDED = {
  search: true,
  printerMapping: false,
  liveHealth: false,
  stats: true,
  queueList: true
};

const PRINT_DONE_NEXT_ACTIONS = new Set(["continue", "manual", "timer"]);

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

function formatQueueTokenDisplay(queueToken, jobId) {
  const raw = String(queueToken || "").trim();
  if (!raw) {
    return `PP-${jobId}`;
  }
  return raw.replace(/^([A-Za-z]+-?)0+(\d+)$/, "$1$2");
}

function normalizeSearchValue(value) {
  return String(value || "").trim().toLowerCase();
}

function jobMatchesQuery(job, query) {
  if (!query) {
    return true;
  }

  const token = normalizeSearchValue(formatQueueTokenDisplay(job.queue_token, job.id));
  const jobId = normalizeSearchValue(job.id);
  const customerName = normalizeSearchValue(job.customer_name);
  const fileName = normalizeSearchValue(job.original_name);

  return [token, jobId, customerName, fileName].some((value) => value.includes(query));
}

function makeSettingsDraft(job) {
  return {
    copies: Number(job.copies) || 1,
    colorMode: job.color_mode || "bw",
    pageSelection: job.page_selection || "all",
    orientation: job.orientation || "portrait",
    paperSize: job.paper_size || "A4",
    duplex: Boolean(Number(job.duplex))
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

function getEffectivePagesForJob(job) {
  const totalPages = Number(job?.page_count) > 0 ? Number(job.page_count) : 1;
  const copies = Math.max(1, Number(job?.copies || 1));
  const selectedPagesPerCopy = countSelectedPages(job?.page_selection, totalPages);
  return Math.max(1, selectedPagesPerCopy * copies);
}

async function request(path, method = "GET", body, token = "") {
  if (window.pandaDesktop?.apiRequest) {
    return window.pandaDesktop.apiRequest({
      path,
      method,
      body,
      token
    });
  }

  const response = await fetch(`${API_BASE}${path}`, {
    method,
    headers: {
      ...(body ? { "Content-Type": "application/json" } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {})
    },
    body: body ? JSON.stringify(body) : undefined
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(text || "Request failed");
  }

  return response.json();
}

function normalizePrinterList(value) {
  if (!Array.isArray(value)) {
    return [];
  }
  const seen = new Set();
  const normalized = [];
  value.forEach((item) => {
    const name = String(item || "").trim();
    if (!name || seen.has(name)) {
      return;
    }
    seen.add(name);
    normalized.push(name);
  });
  return normalized;
}

function normalizePrinterConfigShape(rawConfig) {
  const source = rawConfig || {};
  const bwFromList = normalizePrinterList(source.bwPrinters);
  const colorFromList = normalizePrinterList(source.colorPrinters);
  const bwLegacy = String(source.bwPrinter || "").trim();
  const colorLegacy = String(source.colorPrinter || "").trim();

  const bwPrinters = bwLegacy && !bwFromList.includes(bwLegacy)
    ? [...bwFromList, bwLegacy]
    : bwFromList;
  const colorPrinters = colorLegacy && !colorFromList.includes(colorLegacy)
    ? [...colorFromList, colorLegacy]
    : colorFromList;
  const normalizeModeRules = (input, selectedPrinters) => {
    const sourceRules = (input && typeof input === "object") ? input : {};
    const nextRules = {};
    selectedPrinters.forEach((printerName) => {
      const rawMaxPages = Number(sourceRules?.[printerName]?.maxPages);
      nextRules[printerName] = {
        maxPages: Number.isFinite(rawMaxPages) && rawMaxPages > 0 ? Math.floor(rawMaxPages) : null
      };
    });
    return nextRules;
  };
  const pageRoutingRules = {
    bw: normalizeModeRules(source?.pageRoutingRules?.bw, bwPrinters),
    color: normalizeModeRules(source?.pageRoutingRules?.color, colorPrinters)
  };

  return {
    ...source,
    bwPrinters,
    colorPrinters,
    bwPrinter: bwPrinters[0] || "",
    colorPrinter: colorPrinters[0] || "",
    developerRoutingEnabled: Boolean(source.developerRoutingEnabled),
    pageRoutingRules,
    autoProcess: source.autoProcess !== false,
    printDoneAlarmEnabled: source.printDoneAlarmEnabled !== false,
    printDoneAlarmSoundPath: String(source.printDoneAlarmSoundPath || ""),
    printDoneNextAction: normalizePrintDoneNextAction(source.printDoneNextAction),
    printDoneCooldownSeconds: normalizePrintDoneCooldownSeconds(source.printDoneCooldownSeconds),
    pollIntervalMs: Number(source.pollIntervalMs || 3000)
  };
}

function getJobPaymentMessage(job) {
  const provider = String(job?.payment_provider || "upi");
  const autoEnabled = Boolean(Number(job?.auto_payment_enabled ?? 1));
  if (String(job?.status) === "payment_pending" && provider === "pay_panda" && autoEnabled) {
    return "Auto verification on. No operator action needed after customer payment.";
  }
  if (String(job?.status) === "payment_pending" && provider === "pay_panda") {
    return "Auto verification off. The shop will approve after payment is received.";
  }
  if (String(job?.status) === "paid") {
    return "Payment received. Approve this job to continue.";
  }
  if (String(job?.status) === "approved" && provider === "pay_panda" && job?.payment_verified_at) {
    return "Payment auto-verified. Ready for print.";
  }
  return "";
}

function formatDateTime(value) {
  if (!value) {
    return "-";
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return "-";
  }
  return date.toLocaleString();
}

function getPaymentVerificationDetails(job) {
  const mode = String(job?.payment_verification_mode || "").toLowerCase();
  const provider = String(job?.payment_provider || "upi");
  const verifiedAt = job?.payment_verified_at || "";
  const verifier = String(job?.payment_verified_by_username || "").trim();
  const hasPaymentSignal = Boolean(verifiedAt || mode || String(job?.status || "") !== "payment_pending");
  if (!hasPaymentSignal) {
    return null;
  }
  const label = mode === "auto"
    ? "Auto verified"
    : mode === "manual"
    ? "Manual verified"
    : provider === "pay_panda" && verifiedAt
    ? "Auto verified"
    : "Manual verification pending";
  return {
    label,
    provider: provider === "pay_panda" ? "Pay-Panda" : "UPI",
    verifiedAt,
    verifier: verifier || (mode === "auto" ? "Pay-Panda" : "-")
  };
}

function localFilePathToAudioUrl(filePath) {
  const normalized = String(filePath || "").trim().replace(/\\/g, "/");
  return normalized ? `file:///${encodeURI(normalized)}` : "";
}

function togglePrinterInList(list, printerName, checked) {
  const base = normalizePrinterList(list);
  if (!checked) {
    return base.filter((name) => name !== printerName);
  }
  if (base.includes(printerName)) {
    return base;
  }
  return [...base, printerName];
}

function formatLiveStateLabel(state) {
  switch (String(state || "")) {
    case "printing":
      return "Printing";
    case "spooler-busy":
      return "Spooler Busy";
    case "unavailable":
      return "Unavailable";
    case "error":
      return "Error";
    default:
      return "Available";
  }
}

function liveStateClassName(state) {
  switch (String(state || "")) {
    case "printing":
      return "bg-lime/40 text-slate";
    case "spooler-busy":
      return "bg-amber text-slate";
    case "unavailable":
    case "error":
      return "bg-red-600 text-white";
    default:
      return "bg-mist text-slate";
  }
}

function SettingsEditor({ job, draft, onChange, onSave, isSaving }) {
  const selectedPagesPerCopy = countSelectedPages(draft.pageSelection, job.page_count);
  const effectivePages = selectedPagesPerCopy * Math.max(1, Number(draft.copies || 1));
  const estimatedTotal = Number(job.unit_price || 0) * effectivePages;
  return (
    <div className="mt-4 rounded-2xl bg-slate/5 p-4">
      <div className="grid gap-3 md:grid-cols-3">
        <label className="text-sm font-medium text-slate">
          Copies
          <input
            className="mt-1 w-full rounded-lg border border-slate/20 px-3 py-2"
            type="number"
            min="1"
            value={draft.copies}
            onChange={(event) => onChange(job.id, { copies: Number(event.target.value || 1) })}
          />
        </label>
        <label className="text-sm font-medium text-slate">
          Color Mode
          <select
            className="mt-1 w-full rounded-lg border border-slate/20 px-3 py-2"
            value={draft.colorMode}
            onChange={(event) => onChange(job.id, { colorMode: event.target.value })}
          >
            <option value="bw">B/W</option>
            <option value="color">Color</option>
          </select>
        </label>
        <label className="text-sm font-medium text-slate">
          Page Selection
          <input
            className="mt-1 w-full rounded-lg border border-slate/20 px-3 py-2"
            value={draft.pageSelection}
            onChange={(event) => onChange(job.id, { pageSelection: event.target.value })}
            placeholder="all or 1-3"
          />
        </label>
        <label className="text-sm font-medium text-slate">
          Orientation
          <select
            className="mt-1 w-full rounded-lg border border-slate/20 px-3 py-2"
            value={draft.orientation}
            onChange={(event) => onChange(job.id, { orientation: event.target.value })}
          >
            <option value="portrait">Portrait</option>
            <option value="landscape">Landscape</option>
          </select>
        </label>
        <label className="text-sm font-medium text-slate">
          Paper Size
          <select
            className="mt-1 w-full rounded-lg border border-slate/20 px-3 py-2"
            value={draft.paperSize}
            onChange={(event) => onChange(job.id, { paperSize: event.target.value })}
          >
            <option value="A4">A4</option>
            <option value="Letter">Letter</option>
          </select>
        </label>
        <label className="flex items-center gap-2 text-sm font-medium text-slate md:self-end">
          <input
            type="checkbox"
            checked={Boolean(draft.duplex)}
            onChange={(event) => onChange(job.id, { duplex: event.target.checked })}
          />
          Duplex printing
        </label>
      </div>

      <div className="mt-3 flex flex-wrap items-center gap-3">
        <div className="rounded-lg bg-white px-3 py-2 text-sm text-slate/80">Detected Pages: {job.page_count}</div>
        <div className="rounded-lg bg-white px-3 py-2 text-sm text-slate/80">
          Estimated Price: Rs {job.unit_price} x {selectedPagesPerCopy} x {Math.max(1, Number(draft.copies || 1))} = Rs {estimatedTotal}
        </div>
        <button
          className="rounded-lg bg-slate px-4 py-2 text-sm font-semibold text-white disabled:opacity-50"
          onClick={() => onSave(job.id)}
          disabled={isSaving}
          type="button"
        >
          {isSaving ? "Saving..." : "Save Settings"}
        </button>
      </div>
    </div>
  );
}

function JobCard({ job, connectedPrinterName, preview, previewContent, previewLoading, onLoadPreviewContent, expanded, draft, onDraftChange, onSaveSettings, isSavingSettings, onOpenPreview, actionLabel, onAction, showActionCollapsed, allowRetry, onRetry, onDelete, actionBusy, retryBusy, deleteBusy, openBusy }) {
  const token = formatQueueTokenDisplay(job.queue_token, job.id);
  const isLocked = ["printing", "printed"].includes(job.status);
  const collapsedActionLabel = actionLabel;
  const paymentMessage = getJobPaymentMessage(job);
  const paymentDetails = getPaymentVerificationDetails(job);

  useEffect(() => {
    if (!expanded || !preview?.exists || previewContent || previewLoading || !onLoadPreviewContent) {
      return;
    }
    onLoadPreviewContent(job.id);
  }, [expanded, preview?.exists, previewContent, previewLoading, onLoadPreviewContent, job.id]);

  return (
    <article className="rounded-2xl border border-slate/10 bg-white/90 p-3 shadow">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <span className="rounded-full bg-slate px-2 py-1 font-mono text-xs font-semibold text-white">{token}</span>
            <span className="rounded-full bg-mist px-2 py-1 text-xs font-semibold text-slate">#{job.id}</span>
            <span className="rounded-full bg-lime/40 px-2 py-1 text-xs font-semibold text-slate">{job.status.replace(/_/g, " ")}</span>
            <span className="rounded-full bg-amber px-2 py-1 text-xs font-semibold text-slate">Rs {job.total_price}</span>
            {String(job.payment_provider || "upi") === "pay_panda" && (
              <span className="rounded-full bg-slate/10 px-2 py-1 text-xs font-semibold text-slate">Pay-Panda</span>
            )}
          </div>
          <h3 className="mt-2 break-words font-display text-lg text-slate" title={job.original_name}>{job.original_name}</h3>
          <p className="break-words text-xs text-slate/65">{job.customer_name || "Guest"}</p>
          {paymentMessage && (
            <p className="mt-2 rounded-lg bg-mist px-3 py-2 text-xs font-semibold text-slate">{paymentMessage}</p>
          )}
          {paymentDetails && (
            <p className="mt-2 rounded-lg bg-white px-3 py-2 text-xs font-semibold text-slate ring-1 ring-slate/10">
              {paymentDetails.label} • {paymentDetails.provider} • {formatDateTime(paymentDetails.verifiedAt)}
            </p>
          )}
        </div>

        {showActionCollapsed && collapsedActionLabel && onAction && (
          <button
            className="shrink-0 rounded-lg bg-slate px-3 py-1.5 text-xs font-bold text-white disabled:opacity-50"
            onClick={() => onAction(job)}
            disabled={Boolean(actionBusy)}
            type="button"
          >
            {actionBusy ? "Processing..." : collapsedActionLabel}
          </button>
        )}

      </div>

      {expanded && (
        <div className="mt-3 border-t border-slate/10 pt-3">
          <div className="min-h-40 w-full overflow-hidden rounded-2xl border border-slate/10 bg-slate/5">
            {previewLoading ? (
              <div className="flex h-44 w-full items-center justify-center text-sm text-slate/65">Loading preview...</div>
            ) : previewContent?.kind === "image" && previewContent?.dataUrl ? (
              <img src={previewContent.dataUrl} alt={job.original_name} className="h-44 w-full object-cover" />
            ) : previewContent?.kind === "pdf" && previewContent?.dataUrl ? (
              <iframe title={`preview-${job.id}`} src={previewContent.dataUrl} className="h-56 w-full border-0" />
            ) : previewContent?.kind === "text" ? (
              <pre className="h-56 w-full overflow-auto whitespace-pre-wrap p-3 text-xs text-slate/80">{previewContent.text || "(empty text file)"}</pre>
            ) : (
              <div className="flex h-44 w-full flex-col items-center justify-center gap-2 p-4 text-center">
                <div className="rounded-full bg-slate px-3 py-1 text-[10px] font-semibold uppercase tracking-[0.18em] text-white">
                  {preview?.extension?.replace(".", "") || "file"}
                </div>
                <p className="font-display text-lg text-slate">Document Preview</p>
                <p className="text-xs text-slate/60">{previewContent?.reason || "Inline preview not available."}</p>
              </div>
            )}
          </div>

          <div className="mt-3 flex flex-wrap gap-2">
            <button
              className="rounded-lg bg-mist px-3 py-1.5 text-xs font-semibold text-slate disabled:opacity-50"
              onClick={() => onOpenPreview(job)}
              disabled={Boolean(openBusy)}
              type="button"
            >
              {openBusy ? "Opening..." : "Open File"}
            </button>
            {actionLabel && onAction && !showActionCollapsed && (
              <button
                className="rounded-lg bg-slate px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-50"
                onClick={() => onAction(job)}
                disabled={Boolean(actionBusy)}
                type="button"
              >
                {actionBusy ? "Processing..." : actionLabel}
              </button>
            )}
            {allowRetry && onRetry && (
              <button
                className="rounded-lg bg-amber px-3 py-1.5 text-xs font-semibold text-slate disabled:opacity-50"
                onClick={() => onRetry(job)}
                disabled={Boolean(retryBusy)}
                type="button"
              >
                {retryBusy ? "Retrying..." : "Retry Print"}
              </button>
            )}
            {onDelete && (
              <button
                className="rounded-lg bg-red-600 px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-50"
                onClick={() => onDelete(job)}
                disabled={Boolean(deleteBusy)}
                type="button"
              >
                {deleteBusy ? "Deleting..." : "Delete"}
              </button>
            )}
          </div>

          <div className="mt-3 grid gap-2 sm:grid-cols-2">
            <div className="rounded-xl bg-slate/5 px-3 py-2 text-xs text-slate/80">Pages: {job.page_count}</div>
            <div className="rounded-xl bg-slate/5 px-3 py-2 text-xs text-slate/80">Copies: {job.copies}</div>
            <div className="rounded-xl bg-slate/5 px-3 py-2 text-xs text-slate/80">{job.color_mode} • {job.orientation}</div>
            <div className="rounded-xl bg-slate/5 px-3 py-2 text-xs font-semibold text-slate">Rs {job.total_price}</div>
          </div>

          {paymentDetails && (
            <div className="mt-2 grid gap-2 sm:grid-cols-3">
              <div className="rounded-xl bg-lime/20 px-3 py-2 text-xs font-semibold text-slate">
                Verification: {paymentDetails.label}
              </div>
              <div className="rounded-xl bg-slate/5 px-3 py-2 text-xs text-slate/75">
                Payment Time: {formatDateTime(paymentDetails.verifiedAt)}
              </div>
              <div className="rounded-xl bg-slate/5 px-3 py-2 text-xs text-slate/75">
                Verified By: {paymentDetails.verifier}
              </div>
            </div>
          )}

          <div className="mt-2 rounded-xl bg-slate/5 px-3 py-2 text-xs text-slate/75">
            Pages to print: {job.page_selection} • Paper: {job.paper_size} • Duplex: {Number(job.duplex) ? "Yes" : "No"}
          </div>
          {!!connectedPrinterName && (
            <div className="mt-2 rounded-xl bg-lime/25 px-3 py-2 text-xs font-semibold text-slate">
              Connected Printer: {connectedPrinterName}
            </div>
          )}

          {!isLocked && draft && (
            <SettingsEditor
              job={job}
              draft={draft}
              onChange={onDraftChange}
              onSave={onSaveSettings}
              isSaving={isSavingSettings}
            />
          )}
        </div>
      )}
    </article>
  );
}

function DesktopAnalyticsPage({ analytics, range, onRangeChange }) {
  const logs = analytics?.recentLogs || [];
  const getLogPages = (log) => {
    const copies = Math.max(1, Number(log.copies || 1));
    const selectedPagesPerCopy = Number(log.selected_pages_per_copy || 0) || countSelectedPages(log.page_selection || "all", Number(log.page_count || 1));
    const effectivePages = Number(log.effective_pages || 0) || Math.max(1, selectedPagesPerCopy * copies);
    return { copies, selectedPagesPerCopy, effectivePages };
  };
  return (
    <div className="min-h-screen bg-mist p-6">
      <div className="mx-auto max-w-6xl space-y-4">
        <div className="flex items-center justify-between gap-3">
          <h2 className="font-display text-2xl font-bold text-slate">Shop Analytics</h2>
          <select
            value={range}
            onChange={(e) => onRangeChange(e.target.value)}
            className="rounded-lg border border-slate/20 bg-white px-3 py-2 text-sm text-slate"
          >
            <option value="today">Today</option>
            <option value="7d">Last 7 days</option>
            <option value="30d">Last 30 days</option>
            <option value="all">All time</option>
          </select>
        </div>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <div className="rounded-2xl border border-slate/15 bg-white p-4">
            <p className="text-xs text-slate/60">Total Jobs</p>
            <p className="mt-1 text-2xl font-bold text-slate">{analytics?.totalJobs || 0}</p>
          </div>
          <div className="rounded-2xl border border-slate/15 bg-white p-4">
            <p className="text-xs text-slate/60">Printed</p>
            <p className="mt-1 text-2xl font-bold text-slate">{analytics?.printedJobs || 0}</p>
          </div>
          <div className="rounded-2xl border border-slate/15 bg-white p-4">
            <p className="text-xs text-slate/60">Failed</p>
            <p className="mt-1 text-2xl font-bold text-slate">{analytics?.failedJobs || 0}</p>
          </div>
          <div className="rounded-2xl border border-slate/15 bg-white p-4">
            <p className="text-xs text-slate/60">Revenue (Printed)</p>
            <p className="mt-1 text-2xl font-bold text-slate">Rs {analytics?.revenuePrinted || 0}</p>
          </div>
        </div>

        <div className="rounded-2xl border border-slate/15 bg-white p-4">
          <h3 className="font-display text-lg font-semibold text-slate">Recent Print Logs</h3>
          <p className="mt-1 text-xs text-slate/55">Shop name with operator user ID, client ID, and operator credential are captured for audit.</p>
          <div className="mt-3 overflow-auto">
            <table className="min-w-full text-left text-xs">
              <thead>
                <tr className="border-b border-slate/10 text-slate/60">
                  <th className="px-2 py-2">Token</th>
                  <th className="px-2 py-2">Shop (User ID)</th>
                  <th className="px-2 py-2">Client ID</th>
                  <th className="px-2 py-2">Credential</th>
                  <th className="px-2 py-2">Mode</th>
                  <th className="px-2 py-2">Pages</th>
                  <th className="px-2 py-2">Copies</th>
                  <th className="px-2 py-2">Unit Price</th>
                  <th className="px-2 py-2">Cost Formula</th>
                  <th className="px-2 py-2">Revenue</th>
                  <th className="px-2 py-2">Payment</th>
                  <th className="px-2 py-2">Payment Time</th>
                  <th className="px-2 py-2">Status</th>
                  <th className="px-2 py-2">Time</th>
                </tr>
              </thead>
              <tbody>
                {logs.map((log) => {
                  const { copies, selectedPagesPerCopy, effectivePages } = getLogPages(log);
                  const unitPrice = Number(log.unit_price || 0);
                  return (
                    <tr key={log.id} className="border-b border-slate/5">
                      <td className="px-2 py-2 font-mono">{formatQueueTokenDisplay(log.queue_token, log.id)}</td>
                      <td className="px-2 py-2">{`${log.shop_name || "-"} (${log.printed_by_user_id ? `#${log.printed_by_user_id}` : "-"})`}</td>
                      <td className="px-2 py-2 font-mono">{log.client_uid || "-"}</td>
                      <td className="px-2 py-2 font-mono">{log.printed_by_username || "-"}</td>
                      <td className="px-2 py-2">{String(log.color_mode || "bw").toUpperCase()}</td>
                      <td className="px-2 py-2">
                        <div className="font-mono">{effectivePages}</div>
                        <div className="text-[10px] text-slate/55">
                          {selectedPagesPerCopy} x {copies}
                          {` (${String(log.page_selection || "all")})`}
                        </div>
                      </td>
                      <td className="px-2 py-2">{copies}</td>
                      <td className="px-2 py-2 font-mono">Rs {unitPrice}</td>
                      <td className="px-2 py-2 text-[11px] text-slate/70">
                        Rs {unitPrice} x {selectedPagesPerCopy} x {copies}
                      </td>
                      <td className="px-2 py-2 font-semibold">Rs {Number(log.total_price || 0)}</td>
                      <td className="px-2 py-2">
                        {String(log.payment_verification_mode || "").toLowerCase() === "auto"
                          ? "Auto verified"
                          : String(log.payment_verification_mode || "").toLowerCase() === "manual"
                          ? "Manual verified"
                          : "-"}
                        {log.payment_verified_by_username ? ` (${log.payment_verified_by_username})` : ""}
                      </td>
                      <td className="px-2 py-2">{formatDateTime(log.payment_verified_at)}</td>
                      <td className="px-2 py-2">{String(log.status || "").replace(/_/g, " ")}</td>
                      <td className="px-2 py-2">{log.updated_at ? new Date(log.updated_at).toLocaleString() : "-"}</td>
                    </tr>
                  );
                })}
                {!logs.length && (
                  <tr>
                    <td className="px-2 py-3 text-slate/45" colSpan={14}>No log records yet.</td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
  );
}

function QueueSection({ title, sectionKey, expanded, onToggleSection, items, visibleItems = items, showOlderToggle, olderExpanded, onToggleOlder, olderCount = 0, connectedPrinterByJobId = {}, previewMap, previewContentMap, previewLoadingMap, onLoadPreviewContent, draftMap, savingMap, onDraftChange, onSaveSettings, onOpenPreview, actionLabel, onAction, showActionCollapsed, allowRetry, onRetry, onDeleteJob, getJobActionBusy }) {
  return (
    <section className="space-y-4">
      <div className="flex items-center justify-between">
        <h2 className="font-display text-2xl text-slate">{title}</h2>
        <div className="flex items-center gap-2">
          {showOlderToggle && (
            <button
              className="flex h-8 min-w-8 items-center justify-center rounded-lg bg-white px-2 text-xs font-semibold text-slate ring-1 ring-slate/15"
              onClick={() => onToggleOlder?.(sectionKey)}
              title={olderExpanded ? "Hide older jobs" : `Show older jobs (${olderCount})`}
              type="button"
            >
              {olderExpanded ? "▴" : `▾ ${olderCount}`}
            </button>
          )}
          <button
            className="flex h-8 w-8 items-center justify-center rounded-lg bg-white text-sm font-semibold text-slate ring-1 ring-slate/15"
            onClick={() => onToggleSection(sectionKey)}
            title={expanded ? "Collapse jobs" : "Expand jobs"}
            type="button"
          >
            {expanded ? "▴" : "▾"}
          </button>
          <span className="rounded-full bg-white px-3 py-1 text-sm font-semibold text-slate ring-1 ring-slate/10">{items.length}</span>
        </div>
      </div>

      {!items.length && <div className="rounded-2xl bg-white/80 px-4 py-5 text-sm text-slate/60 shadow">No jobs</div>}

      {!!visibleItems.length && (
        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
          {visibleItems.map((job) => (
            <JobCard
              key={job.id}
              job={job}
              connectedPrinterName={connectedPrinterByJobId[String(job.id)] || ""}
              preview={previewMap[job.id]}
              previewContent={previewContentMap[job.id]}
              previewLoading={Boolean(previewLoadingMap[job.id])}
              onLoadPreviewContent={onLoadPreviewContent}
              expanded={expanded}
              draft={draftMap[job.id] || makeSettingsDraft(job)}
              onDraftChange={onDraftChange}
              onSaveSettings={onSaveSettings}
              isSavingSettings={Boolean(savingMap[job.id])}
              onOpenPreview={onOpenPreview}
              actionLabel={actionLabel}
              onAction={onAction}
              showActionCollapsed={Boolean(showActionCollapsed)}
              allowRetry={allowRetry}
              onRetry={onRetry}
              onDelete={onDeleteJob}
              actionBusy={Boolean(getJobActionBusy?.(job.id, "primary"))}
              retryBusy={Boolean(getJobActionBusy?.(job.id, "retry"))}
              deleteBusy={Boolean(getJobActionBusy?.(job.id, "delete"))}
              openBusy={Boolean(getJobActionBusy?.(job.id, "open"))}
            />
          ))}
        </div>
      )}
    </section>
  );
}

// ── Login Screen ──────────────────────────────────────────────────────────────
function LoginScreen({ onLoginSuccess }) {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  const onSubmit = async (e) => {
    e.preventDefault();
    setError("");
    if (!username.trim() || !password) {
      setError("Username and password are required.");
      return;
    }
    try {
      setLoading(true);
      const result = await window.pandaDesktop?.authLogin?.(username.trim(), password);
      if (!result?.token) throw new Error("Login failed");
      onLoginSuccess(result);
    } catch (err) {
      setError(err.message || "Login failed");
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="flex min-h-screen items-center justify-center bg-mist px-4">
      <motion.div
        initial={{ opacity: 0, y: 24 }}
        animate={{ opacity: 1, y: 0 }}
        className="w-full max-w-sm rounded-3xl border border-slate/10 bg-white p-8 shadow-2xl"
      >
        <h1 className="font-display text-3xl font-bold text-slate">Print Panda Desktop</h1>
        <p className="mt-1 text-sm text-slate/60">Login with your operator account</p>
        <form onSubmit={onSubmit} className="mt-6 space-y-4">
          <label className="block text-sm font-medium text-slate">
            Username
            <input
              className="mt-1 w-full rounded-xl border border-slate/20 px-3 py-2 text-sm outline-none focus:border-slate/60"
              type="text"
              autoComplete="username"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
            />
          </label>
          <label className="block text-sm font-medium text-slate">
            Password
            <input
              className="mt-1 w-full rounded-xl border border-slate/20 px-3 py-2 text-sm outline-none focus:border-slate/60"
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </label>
          {error && <p className="rounded-xl bg-red-50 px-3 py-2 text-sm text-red-600">{error}</p>}
          <button
            type="submit"
            disabled={loading}
            className="w-full rounded-xl bg-slate py-2.5 font-semibold text-white disabled:opacity-50"
          >
            {loading ? "Logging in..." : "Login"}
          </button>
        </form>
      </motion.div>
    </div>
  );
}

// ── Shop QR Print Page ────────────────────────────────────────────────────────
function ShopQrPage({ client, user, webBaseUrl }) {
  const userUid = String(user?.user_uid || "").trim();
  const uploadUrl = userUid ? `${webBaseUrl.replace(/\/$/, "")}/u/${userUid}` : "";

  return (
    <div className="min-h-screen bg-mist p-6">
      <div className="mx-auto max-w-lg">
        <h2 className="font-display text-2xl font-bold text-slate mb-4">User Queue QR Link</h2>
        <p className="text-sm text-slate/60 mb-6">Customers who scan this QR submit jobs directly into your personal operator queue.</p>

        {/* Printable area */}
        <div
          id="qr-print-area"
          className="rounded-3xl border border-slate/15 bg-white p-8 shadow-xl text-center"
          style={{ fontFamily: "system-ui" }}
        >
          <p className="text-xs font-semibold uppercase tracking-[0.2em] text-slate/50 mb-2">Self Service Print</p>
          <h1 className="font-display text-3xl font-bold text-slate mb-6">{client.shop_name}</h1>
          <p className="text-xs text-slate/60 mb-3">Operator: {user?.username || "Unknown"}</p>
          <div className="flex justify-center mb-6">
            <div className="rounded-2xl border border-slate/10 p-4 inline-block bg-white">
              <QRCodeSVG value={uploadUrl || "invalid"} size={200} />
            </div>
          </div>
          <p className="text-slate font-semibold text-lg mb-1">Scan to upload your document</p>
          <p className="text-slate/60 text-sm mb-4">This URL is unique to this user login.</p>
          <div className="rounded-xl bg-slate/5 px-4 py-2 text-xs text-slate/50 break-all">{uploadUrl || "User UID missing. Logout and login again."}</div>
        </div>

        <div className="mt-4 flex gap-3">
          <button
            onClick={() => window.print()}
            className="flex-1 rounded-xl bg-slate py-2.5 font-semibold text-white"
          >
            Print / Save as PDF
          </button>
          <button
            onClick={() => navigator.clipboard?.writeText(uploadUrl)}
            className="rounded-xl border border-slate/20 px-4 py-2.5 text-sm font-medium text-slate hover:bg-slate/5"
          >
            Copy URL
          </button>
        </div>
      </div>

      {/* Print styles */}
      <style>{`
        @media print {
          body * { visibility: hidden; }
          #qr-print-area, #qr-print-area * { visibility: visible; }
          #qr-print-area { position: absolute; left: 0; top: 0; width: 100%; border: none !important; box-shadow: none !important; }
        }
      `}</style>
    </div>
  );
}
function Toaster({ toasts }) {
  return (
    <div className="pointer-events-none fixed bottom-5 right-5 z-50 flex flex-col-reverse gap-2">
      <AnimatePresence>
        {toasts.map((toast) => (
          <motion.div
            key={toast.id}
            initial={{ opacity: 0, x: 40 }}
            animate={{ opacity: 1, x: 0 }}
            exit={{ opacity: 0, x: 40 }}
            transition={{ duration: 0.2 }}
            className={`pointer-events-auto rounded-xl px-4 py-3 text-sm font-semibold shadow-xl ${toast.type === "error" ? "bg-red-600 text-white" : "bg-slate text-white"
              }`}
          >
            {toast.type === "error" ? "✕  " : "✓  "}{toast.message}
          </motion.div>
        ))}
      </AnimatePresence>
    </div>
  );
}
export default function App() {
  const [authState, setAuthState] = useState(null); // null = loading, false = not logged in, object = logged in
  const [activeTab, setActiveTab] = useState("queue"); // "queue" | "qr"
  const [webBaseUrl, setWebBaseUrl] = useState(DEFAULT_WEB_BASE_URL);
  const [shopDetails, setShopDetails] = useState(null);
  const [shopDetailsSource, setShopDetailsSource] = useState("");
  const [shopRefreshing, setShopRefreshing] = useState(false);
  const [analytics, setAnalytics] = useState(null);
  const [analyticsRange, setAnalyticsRange] = useState("7d");
  const [queues, setQueues] = useState(EMPTY_QUEUES);
  const [printers, setPrinters] = useState([]);
  const [config, setConfig] = useState({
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
    pollIntervalMs: 3000
  });
  const [shopPaymentSettings, setShopPaymentSettings] = useState({
    autoPaymentEnabled: true,
    payPandaConfigured: false,
    payPandaAppId: "",
    payPandaApiBase: "",
    hasPayPandaSecret: false,
    shopEmail: "",
    userEmail: "",
    bwPrice: 0,
    colorPrice: 0,
    loading: false
  });
  const [priceDraft, setPriceDraft] = useState({ bwPrice: "", colorPrice: "" });
  const [payPandaDraft, setPayPandaDraft] = useState({ appId: "", appSecret: "", apiBase: "" });
  const [emailReportDraft, setEmailReportDraft] = useState({ shopEmail: "", userEmail: "" });
  const [livePrinterStatus, setLivePrinterStatus] = useState({
    generatedAt: "",
    printers: [],
    notes: []
  });
  const [jobActionLoadingMap, setJobActionLoadingMap] = useState({});
  const [configOverlay, setConfigOverlay] = useState({ active: false, message: "" });
  const [printDonePrompt, setPrintDonePrompt] = useState(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [toasts, setToasts] = useState([]);
  const [previewMap, setPreviewMap] = useState({});
  const [previewContentMap, setPreviewContentMap] = useState({});
  const [previewLoadingMap, setPreviewLoadingMap] = useState({});
  const [sectionExpanded, setSectionExpanded] = useState(DEFAULT_SECTION_EXPANDED);
  const [historyExpanded, setHistoryExpanded] = useState(DEFAULT_HISTORY_EXPANDED);
  const [panelExpanded, setPanelExpanded] = useState(DEFAULT_PANEL_EXPANDED);
  const [draftMap, setDraftMap] = useState({});
  const [savingMap, setSavingMap] = useState({});
  const searchInputRef = useRef(null);
  const authTokenRef = useRef("");
  const queueSnapshotReadyRef = useRef(false);
  const notifiedPaymentJobIdsRef = useRef(new Set());
  const alarmPrintedJobIdsRef = useRef(new Set());
  const authToken = authState && authState !== false ? authState.token : "";

  const addToast = (message, type = "success") => {
    const id = Date.now() + Math.random();
    setToasts((prev) => [...prev, { id, message, type }]);
    setTimeout(() => setToasts((prev) => prev.filter((t) => t.id !== id)), 3500);
  };

  const resetSessionUiState = () => {
    setActiveTab("queue");
    setShopDetails(null);
    setShopDetailsSource("");
    setShopRefreshing(false);
    setAnalytics(null);
    setQueues(EMPTY_QUEUES);
    setSearchQuery("");
    setPreviewMap({});
    setPreviewContentMap({});
    setPreviewLoadingMap({});
    setSectionExpanded(DEFAULT_SECTION_EXPANDED);
    setHistoryExpanded(DEFAULT_HISTORY_EXPANDED);
    setPanelExpanded(DEFAULT_PANEL_EXPANDED);
    setDraftMap({});
    setSavingMap({});
    setJobActionLoadingMap({});
    setShopPaymentSettings({ autoPaymentEnabled: true, payPandaConfigured: false, payPandaAppId: "", payPandaApiBase: "", hasPayPandaSecret: false, shopEmail: "", userEmail: "", bwPrice: 0, colorPrice: 0, loading: false });
    setPriceDraft({ bwPrice: "", colorPrice: "" });
    setPayPandaDraft({ appId: "", appSecret: "", apiBase: "" });
    setEmailReportDraft({ shopEmail: "", userEmail: "" });
    queueSnapshotReadyRef.current = false;
    notifiedPaymentJobIdsRef.current = new Set();
    alarmPrintedJobIdsRef.current = new Set();
  };

  const refresh = async (tokenOverride) => {
    const token = tokenOverride || authTokenRef.current || "";
    if (!token) {
      setQueues(EMPTY_QUEUES);
      return;
    }

    try {
      const data = await request("/api/queues", "GET", undefined, token);
      setQueues(data);
    } catch (err) {
      addToast(err.message || "Failed to refresh queue", "error");
    }
  };

  const refreshAnalytics = async () => {
    try {
      const query = analyticsRange ? `?range=${encodeURIComponent(analyticsRange)}` : "";
      const data = await request(`/api/analytics${query}`, "GET", undefined, authToken);
      setAnalytics(data);
    } catch (err) {
      try {
        const localData = await window.pandaDesktop?.getLocalAnalytics?.(analyticsRange);
        if (localData) {
          setAnalytics(localData);
          addToast("Showing local analytics because backend analytics is unavailable", "error");
          return;
        }
      } catch {
        // Keep the original backend error visible.
      }
      addToast(err.message || "Failed to load analytics", "error");
    }
  };

  const refreshShopDetails = async (forceRefresh = false) => {
    try {
      setShopRefreshing(Boolean(forceRefresh));
      const result = await window.pandaDesktop?.shopGetDetails?.({ forceRefresh });
      if (result?.ok && result?.details) {
        setShopDetails(result.details);
        setShopDetailsSource(result.source || "");
        if (forceRefresh) addToast("Shop details refreshed", "success");
      }
    } catch (err) {
      addToast(err.message || "Failed to refresh shop details", "error");
    } finally {
      setShopRefreshing(false);
    }
  };

  const refreshConfig = async (showToast = false) => {
    try {
      const [printerList, saved] = await Promise.all([
        window.pandaDesktop?.listPrinters?.() || [],
        window.pandaDesktop?.getPrinterConfig?.()
      ]);
      setPrinters(printerList || []);
      if (saved) {
        setConfig(normalizePrinterConfigShape(saved));
      }
      if (showToast) addToast(`${(printerList || []).length} printer(s) found`, "success");
    } catch (err) {
      addToast(err.message || "Failed to refresh printers", "error");
    }
  };

  const setJobActionLoading = (jobId, key, loading) => {
    const mapKey = `${key}:${jobId}`;
    setJobActionLoadingMap((current) => {
      if (loading) {
        return { ...current, [mapKey]: true };
      }
      const next = { ...current };
      delete next[mapKey];
      return next;
    });
  };

  const isJobActionBusy = (jobId, key) => Boolean(jobActionLoadingMap[`${key}:${jobId}`]);

  const runWithConfigOverlay = async (message, task) => {
    setConfigOverlay({ active: true, message: String(message || "Processing...") });
    try {
      return await task();
    } finally {
      setConfigOverlay({ active: false, message: "" });
    }
  };

  const refreshShopPaymentSettings = async () => {
    if (!authTokenRef.current) {
      return;
    }
    try {
      setShopPaymentSettings((current) => ({ ...current, loading: true }));
      const settings = await request("/api/shop/settings", "GET", undefined, authTokenRef.current);
      const nextBwPrice = Number(settings?.bwPrice ?? 0);
      const nextColorPrice = Number(settings?.colorPrice ?? 0);
      setShopPaymentSettings({
        autoPaymentEnabled: Boolean(settings?.autoPaymentEnabled),
        payPandaConfigured: Boolean(settings?.payPandaConfigured),
        payPandaAppId: String(settings?.payPandaAppId || ""),
        payPandaApiBase: String(settings?.payPandaApiBase || ""),
        hasPayPandaSecret: Boolean(settings?.hasPayPandaSecret),
        shopEmail: String(settings?.shopEmail || ""),
        userEmail: String(settings?.userEmail || ""),
        bwPrice: Number.isFinite(nextBwPrice) ? nextBwPrice : 0,
        colorPrice: Number.isFinite(nextColorPrice) ? nextColorPrice : 0,
        loading: false
      });
      setPriceDraft({
        bwPrice: Number.isFinite(nextBwPrice) ? String(nextBwPrice) : "",
        colorPrice: Number.isFinite(nextColorPrice) ? String(nextColorPrice) : ""
      });
      setPayPandaDraft({
        appId: String(settings?.payPandaAppId || ""),
        appSecret: "",
        apiBase: String(settings?.payPandaApiBase || "")
      });
      setEmailReportDraft({
        shopEmail: String(settings?.shopEmail || ""),
        userEmail: String(settings?.userEmail || "")
      });
    } catch (err) {
      setShopPaymentSettings((current) => ({ ...current, loading: false }));
      addToast(err.message || "Failed to load payment settings", "error");
    }
  };

  const saveAutoPaymentSetting = async (enabled) => {
    try {
      setShopPaymentSettings((current) => ({ ...current, loading: true }));
      const settings = await request("/api/shop/settings", "PATCH", { autoPaymentEnabled: enabled }, authTokenRef.current);
      setShopPaymentSettings({
        autoPaymentEnabled: Boolean(settings?.autoPaymentEnabled),
        payPandaConfigured: Boolean(settings?.payPandaConfigured),
        payPandaAppId: String(settings?.payPandaAppId || ""),
        payPandaApiBase: String(settings?.payPandaApiBase || ""),
        hasPayPandaSecret: Boolean(settings?.hasPayPandaSecret),
        shopEmail: String(settings?.shopEmail || ""),
        userEmail: String(settings?.userEmail || ""),
        bwPrice: Number(settings?.bwPrice ?? 0),
        colorPrice: Number(settings?.colorPrice ?? 0),
        loading: false
      });
      setPriceDraft({
        bwPrice: String(Number(settings?.bwPrice ?? 0)),
        colorPrice: String(Number(settings?.colorPrice ?? 0))
      });
      setPayPandaDraft({
        appId: String(settings?.payPandaAppId || ""),
        appSecret: "",
        apiBase: String(settings?.payPandaApiBase || "")
      });
      setEmailReportDraft({
        shopEmail: String(settings?.shopEmail || ""),
        userEmail: String(settings?.userEmail || "")
      });
      await refresh();
      addToast(Boolean(settings?.autoPaymentEnabled) ? "Auto payment verification enabled" : "Manual payment approval enabled", "success");
    } catch (err) {
      setShopPaymentSettings((current) => ({ ...current, loading: false }));
      addToast(err.message || "Failed to save payment setting", "error");
    }
  };

  const saveShopPricing = async () => {
    const bwPrice = Number(priceDraft.bwPrice);
    const colorPrice = Number(priceDraft.colorPrice);
    if (!Number.isFinite(bwPrice) || bwPrice < 0 || !Number.isFinite(colorPrice) || colorPrice < 0) {
      addToast("Enter valid B/W and color prices", "error");
      return;
    }

    try {
      setShopPaymentSettings((current) => ({ ...current, loading: true }));
      const settings = await request("/api/shop/settings", "PATCH", {
        bwPrice,
        colorPrice,
        autoPaymentEnabled: shopPaymentSettings.autoPaymentEnabled
      }, authTokenRef.current);
      const nextBwPrice = Number(settings?.bwPrice ?? bwPrice);
      const nextColorPrice = Number(settings?.colorPrice ?? colorPrice);
      setShopPaymentSettings({
        autoPaymentEnabled: Boolean(settings?.autoPaymentEnabled),
        payPandaConfigured: Boolean(settings?.payPandaConfigured),
        payPandaAppId: String(settings?.payPandaAppId || ""),
        payPandaApiBase: String(settings?.payPandaApiBase || ""),
        hasPayPandaSecret: Boolean(settings?.hasPayPandaSecret),
        shopEmail: String(settings?.shopEmail || ""),
        userEmail: String(settings?.userEmail || ""),
        bwPrice: nextBwPrice,
        colorPrice: nextColorPrice,
        loading: false
      });
      setPriceDraft({ bwPrice: String(nextBwPrice), colorPrice: String(nextColorPrice) });
      setShopDetails((current) => ({
        ...(current || {}),
        bwPrice: nextBwPrice,
        colorPrice: nextColorPrice
      }));
      setAuthState((current) => {
        if (!current || current === false) {
          return current;
        }
        return {
          ...current,
          client: {
            ...(current.client || {}),
            bw_price: nextBwPrice,
            color_price: nextColorPrice
          }
        };
      });
      addToast("Shop print pricing saved", "success");
    } catch (err) {
      setShopPaymentSettings((current) => ({ ...current, loading: false }));
      addToast(err.message || "Failed to save pricing", "error");
    }
  };

  const savePayPandaSettings = async () => {
    try {
      setShopPaymentSettings((current) => ({ ...current, loading: true }));
      const payload = {
        payPandaAppId: payPandaDraft.appId,
        payPandaApiBase: payPandaDraft.apiBase,
        autoPaymentEnabled: shopPaymentSettings.autoPaymentEnabled,
        bwPrice: shopPaymentSettings.bwPrice,
        colorPrice: shopPaymentSettings.colorPrice,
        ...(payPandaDraft.appSecret.trim() ? { payPandaAppSecret: payPandaDraft.appSecret } : {})
      };
      const settings = await request("/api/shop/settings", "PATCH", payload, authTokenRef.current);
      setShopPaymentSettings((current) => ({
        ...current,
        autoPaymentEnabled: Boolean(settings?.autoPaymentEnabled),
        payPandaConfigured: Boolean(settings?.payPandaConfigured),
        payPandaAppId: String(settings?.payPandaAppId || ""),
        payPandaApiBase: String(settings?.payPandaApiBase || ""),
        hasPayPandaSecret: Boolean(settings?.hasPayPandaSecret),
        shopEmail: String(settings?.shopEmail || current.shopEmail || ""),
        userEmail: String(settings?.userEmail || current.userEmail || ""),
        bwPrice: Number(settings?.bwPrice ?? current.bwPrice ?? 0),
        colorPrice: Number(settings?.colorPrice ?? current.colorPrice ?? 0),
        loading: false
      }));
      setPayPandaDraft({
        appId: String(settings?.payPandaAppId || ""),
        appSecret: "",
        apiBase: String(settings?.payPandaApiBase || "")
      });
      addToast(Boolean(settings?.payPandaConfigured) ? "Pay-Panda settings saved" : "Pay-Panda settings saved, but credentials are incomplete", "success");
    } catch (err) {
      setShopPaymentSettings((current) => ({ ...current, loading: false }));
      addToast(err.message || "Failed to save Pay-Panda settings", "error");
    }
  };

  const saveEmailReportSettings = async () => {
    try {
      setShopPaymentSettings((current) => ({ ...current, loading: true }));
      const settings = await request("/api/shop/settings", "PATCH", {
        shopEmail: emailReportDraft.shopEmail,
        userEmail: emailReportDraft.userEmail,
        autoPaymentEnabled: shopPaymentSettings.autoPaymentEnabled,
        bwPrice: shopPaymentSettings.bwPrice,
        colorPrice: shopPaymentSettings.colorPrice
      }, authTokenRef.current);
      setShopPaymentSettings((current) => ({
        ...current,
        shopEmail: String(settings?.shopEmail || ""),
        userEmail: String(settings?.userEmail || ""),
        autoPaymentEnabled: Boolean(settings?.autoPaymentEnabled),
        payPandaConfigured: Boolean(settings?.payPandaConfigured),
        payPandaAppId: String(settings?.payPandaAppId || current.payPandaAppId || ""),
        payPandaApiBase: String(settings?.payPandaApiBase || current.payPandaApiBase || ""),
        hasPayPandaSecret: Boolean(settings?.hasPayPandaSecret),
        bwPrice: Number(settings?.bwPrice ?? current.bwPrice ?? 0),
        colorPrice: Number(settings?.colorPrice ?? current.colorPrice ?? 0),
        loading: false
      }));
      setEmailReportDraft({
        shopEmail: String(settings?.shopEmail || ""),
        userEmail: String(settings?.userEmail || "")
      });
      addToast("Email report settings saved", "success");
    } catch (err) {
      setShopPaymentSettings((current) => ({ ...current, loading: false }));
      addToast(err.message || "Failed to save email report settings", "error");
    }
  };

  const syncWebBaseUrlFromConfig = async () => {
    try {
      const cfg = await window.pandaDesktop?.getPrinterConfig?.();
      const nextWebBaseUrl = String(cfg?.webBaseUrl || DEFAULT_WEB_BASE_URL).trim().replace(/\/+$/, "");
      setWebBaseUrl(nextWebBaseUrl || DEFAULT_WEB_BASE_URL);
    } catch {
      setWebBaseUrl(DEFAULT_WEB_BASE_URL);
    }
  };

  const refreshLivePrinterStatus = async () => {
    try {
      const snapshot = await window.pandaDesktop?.getPrinterLiveStatus?.();
      if (snapshot) {
        setLivePrinterStatus({
          generatedAt: snapshot.generatedAt || "",
          printers: Array.isArray(snapshot.printers) ? snapshot.printers : [],
          notes: Array.isArray(snapshot.notes) ? snapshot.notes : []
        });
      }
    } catch {
      // Keep UI resilient even if live status endpoint fails intermittently.
    }
  };

  useEffect(() => {
    authTokenRef.current = authToken || "";
  }, [authToken]);

  useEffect(() => {
    // Load auth state first
    window.pandaDesktop?.authGetState?.().then((state) => {
      if (state?.token) {
        setAuthState(state);
      } else {
        setAuthState(false);
      }
    }).catch(() => setAuthState(false));

    syncWebBaseUrlFromConfig();

    refreshConfig();
    refreshLivePrinterStatus();
    const ws = new WebSocket(WS_URL);
    ws.onmessage = (event) => {
      try {
        const data = JSON.parse(event.data);
        if (data.type === "queue_update" && authTokenRef.current) {
          refresh(authTokenRef.current);
        }
      } catch {
        // Ignore malformed packet.
      }
    };

    return () => ws.close();
  }, []);

  useEffect(() => {
    if (authToken) {
      refresh(authToken);
      refreshAnalytics();
      refreshShopDetails(false);
      refreshShopPaymentSettings();
    } else {
      setQueues(EMPTY_QUEUES);
      setAnalytics(null);
    }
  }, [authToken, analyticsRange]);

  useEffect(() => {
    const intervalMs = Math.max(1000, Number(config.pollIntervalMs) || 3000);
    const timer = setInterval(() => {
      refresh();
      refreshLivePrinterStatus();
    }, intervalMs);

    return () => clearInterval(timer);
  }, [config.pollIntervalMs]);

  useEffect(() => {
    searchInputRef.current?.focus();
  }, []);

  const allJobs = useMemo(
    () => [
      ...queues.printQueue,
      ...queues.approvalQueue,
      ...queues.verificationQueue,
      ...queues.paymentQueue,
      ...queues.printedQueue,
      ...queues.failedQueue
    ],
    [queues]
  );

  useEffect(() => {
    allJobs.forEach((job) => {
      if (previewMap[job.id]) {
        return;
      }
      window.pandaDesktop?.getJobPreviewInfo?.(job.id).then((info) => {
        setPreviewMap((current) => ({ ...current, [job.id]: info }));
      }).catch(() => {
        setPreviewMap((current) => ({ ...current, [job.id]: { exists: false } }));
      });
    });
  }, [allJobs, previewMap]);

  const filteredQueues = useMemo(() => {
    const query = normalizeSearchValue(searchQuery);
    return {
      paymentQueue: queues.paymentQueue.filter((job) => jobMatchesQuery(job, query)),
      verificationQueue: queues.verificationQueue.filter((job) => jobMatchesQuery(job, query)),
      approvalQueue: queues.approvalQueue.filter((job) => jobMatchesQuery(job, query)),
      printQueue: queues.printQueue.filter((job) => jobMatchesQuery(job, query)),
      printedQueue: queues.printedQueue.filter((job) => jobMatchesQuery(job, query)),
      failedQueue: queues.failedQueue.filter((job) => jobMatchesQuery(job, query))
    };
  }, [queues, searchQuery]);

  const stats = useMemo(
    () => [
      { label: "Printing Queue", value: filteredQueues.printQueue.length },
      { label: "Ready for Print", value: filteredQueues.approvalQueue.length },
      { label: "Payment Verify", value: filteredQueues.verificationQueue.length },
      { label: "Not Paid", value: filteredQueues.paymentQueue.length },
      { label: "Printed", value: filteredQueues.printedQueue.length },
      { label: "Failed", value: filteredQueues.failedQueue.length }
    ],
    [filteredQueues]
  );

  const selectedPrinterNames = useMemo(
    () => normalizePrinterList([...(config.bwPrinters || []), ...(config.colorPrinters || [])]),
    [config.bwPrinters, config.colorPrinters]
  );

  const liveStatusByPrinter = useMemo(() => {
    const map = new Map();
    (livePrinterStatus.printers || []).forEach((item) => {
      map.set(item.name, item);
    });
    return map;
  }, [livePrinterStatus.printers]);

  const connectedPrinterByJobId = useMemo(() => {
    const map = {};
    (livePrinterStatus.printers || []).forEach((printer) => {
      const jobId = Number(printer?.assignedJob?.jobId || 0);
      if (Number.isFinite(jobId) && jobId > 0) {
        map[String(jobId)] = printer.name;
      }
    });
    return map;
  }, [livePrinterStatus.printers]);

  const printerPoolJobsByName = useMemo(() => {
    const next = {};
    const activeJobs = [
      ...(queues.printQueue || []),
      ...(queues.approvalQueue || [])
    ];
    const normalizedBwPrinters = normalizePrinterList(config.bwPrinters);
    const normalizedColorPrinters = normalizePrinterList(config.colorPrinters);
    const uniquePrinterNames = normalizePrinterList([...normalizedBwPrinters, ...normalizedColorPrinters]);

    const applyModeRoutingFilter = (jobs, mode, printerName) => {
      if (!config.developerRoutingEnabled) {
        return jobs;
      }
      const rawMaxPages = Number(config?.pageRoutingRules?.[mode]?.[printerName]?.maxPages);
      if (!Number.isFinite(rawMaxPages) || rawMaxPages <= 0) {
        return jobs;
      }
      return jobs.filter((job) => getEffectivePagesForJob(job) <= Math.floor(rawMaxPages));
    };

    uniquePrinterNames.forEach((printerName) => {
      const bwJobs = normalizedBwPrinters.includes(printerName)
        ? applyModeRoutingFilter(
          activeJobs.filter((job) => String(job?.color_mode || "bw") !== "color"),
          "bw",
          printerName
        )
        : [];
      const colorJobs = normalizedColorPrinters.includes(printerName)
        ? applyModeRoutingFilter(
          activeJobs.filter((job) => String(job?.color_mode || "bw") === "color"),
          "color",
          printerName
        )
        : [];

      next[printerName] = {
        bw: bwJobs.map((job) => ({
          id: Number(job.id),
          token: formatQueueTokenDisplay(job.queue_token, job.id),
          status: String(job.status || ""),
          effectivePages: getEffectivePagesForJob(job)
        })),
        color: colorJobs.map((job) => ({
          id: Number(job.id),
          token: formatQueueTokenDisplay(job.queue_token, job.id),
          status: String(job.status || ""),
          effectivePages: getEffectivePagesForJob(job)
        }))
      };
    });

    return next;
  }, [queues.printQueue, queues.approvalQueue, config]);

  const playDefaultPrintDoneAlarm = async () => {
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextClass) {
      return;
    }
    const audioContext = new AudioContextClass();
    const oscillator = audioContext.createOscillator();
    const gain = audioContext.createGain();
    oscillator.type = "sine";
    oscillator.frequency.setValueAtTime(880, audioContext.currentTime);
    gain.gain.setValueAtTime(0.001, audioContext.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.25, audioContext.currentTime + 0.03);
    gain.gain.exponentialRampToValueAtTime(0.001, audioContext.currentTime + 0.75);
    oscillator.connect(gain);
    gain.connect(audioContext.destination);
    oscillator.start();
    oscillator.stop(audioContext.currentTime + 0.8);
    setTimeout(() => audioContext.close().catch(() => {}), 1000);
  };

  const playPrintDoneAlarm = async () => {
    if (config.printDoneAlarmEnabled === false) {
      return;
    }
    const customPath = String(config.printDoneAlarmSoundPath || "").trim();
    if (customPath) {
      const audio = new Audio(localFilePathToAudioUrl(customPath));
      audio.volume = 1;
      await audio.play();
      return;
    }
    await playDefaultPrintDoneAlarm();
  };

  const resumeAutoPrintAfterAlarm = async (source = "manual") => {
    try {
      await window.pandaDesktop?.resumeAutoPrintAfterAlarm?.();
      setPrintDonePrompt(null);
      addToast(source === "timer" ? "Cooldown finished. Auto-print resumed." : "Auto-print resumed.", "success");
    } catch (err) {
      addToast(err.message || "Failed to resume auto-print", "error");
    }
  };

  useEffect(() => {
    const paidJobs = [
      ...(queues.verificationQueue || []),
      ...(queues.approvalQueue || [])
    ];
    const printedJobs = queues.printedQueue || [];

    if (!queueSnapshotReadyRef.current) {
      paidJobs.forEach((job) => notifiedPaymentJobIdsRef.current.add(String(job.id)));
      printedJobs.forEach((job) => alarmPrintedJobIdsRef.current.add(String(job.id)));
      queueSnapshotReadyRef.current = true;
      return;
    }

    paidJobs.forEach((job) => {
      const id = String(job.id);
      if (notifiedPaymentJobIdsRef.current.has(id)) {
        return;
      }
      notifiedPaymentJobIdsRef.current.add(id);
      const token = formatQueueTokenDisplay(job.queue_token, job.id);
      addToast(`Payment received for ${token}`, "success");
    });

    printedJobs.forEach((job) => {
      const id = String(job.id);
      if (alarmPrintedJobIdsRef.current.has(id)) {
        return;
      }
      alarmPrintedJobIdsRef.current.add(id);
      const token = formatQueueTokenDisplay(job.queue_token, job.id);
      addToast(`Print finished for ${token}`, "success");
      playPrintDoneAlarm().catch((err) => addToast(err.message || "Alarm sound failed", "error"));
      const nextAction = normalizePrintDoneNextAction(config.printDoneNextAction);
      if (nextAction !== "continue") {
        const cooldownSeconds = normalizePrintDoneCooldownSeconds(config.printDoneCooldownSeconds);
        setPrintDonePrompt({
          jobId: job.id,
          token,
          fileName: job.original_name || job.file_name || "Printed document",
          action: nextAction,
          cooldownSeconds,
          remainingSeconds: cooldownSeconds,
          startedAt: Date.now()
        });
      }
    });
  }, [queues.verificationQueue, queues.approvalQueue, queues.printedQueue, config.printDoneAlarmEnabled, config.printDoneAlarmSoundPath, config.printDoneNextAction, config.printDoneCooldownSeconds]);

  useEffect(() => {
    if (!printDonePrompt || printDonePrompt.action !== "timer") {
      return undefined;
    }

    const timer = setInterval(() => {
      const elapsedSeconds = Math.floor((Date.now() - printDonePrompt.startedAt) / 1000);
      const remainingSeconds = Math.max(0, printDonePrompt.cooldownSeconds - elapsedSeconds);
      if (remainingSeconds <= 0) {
        clearInterval(timer);
        resumeAutoPrintAfterAlarm("timer");
        return;
      }
      setPrintDonePrompt((current) => {
        if (!current || current.action !== "timer") {
          return current;
        }
        return { ...current, remainingSeconds };
      });
    }, 250);

    return () => clearInterval(timer);
  }, [printDonePrompt]);

  const saveConfig = async () => {
    await runWithConfigOverlay("Saving printer configuration...", async () => {
      try {
        const payload = normalizePrinterConfigShape(config);
        const saved = await window.pandaDesktop?.savePrinterConfig?.(payload);
        if (saved) {
          setConfig(normalizePrinterConfigShape(saved));
        }
        await refreshLivePrinterStatus();
        addToast("Printer config saved", "success");
      } catch (err) {
        addToast(err.message || "Failed to save config", "error");
      }
    });
  };

  const selectAlarmSound = async () => {
    try {
      const result = await window.pandaDesktop?.selectAlarmSound?.();
      if (result?.canceled) {
        return;
      }
      setConfig((current) => ({ ...current, printDoneAlarmSoundPath: result?.filePath || "" }));
    } catch (err) {
      addToast(err.message || "Failed to select alarm sound", "error");
    }
  };

  const refreshPrintersAndConfig = async () => {
    await runWithConfigOverlay("Refreshing printers and config...", async () => {
      await refreshConfig(true);
      await refreshLivePrinterStatus();
    });
  };

  const retryFailed = async (job) => {
    setJobActionLoading(job.id, "retry", true);
    try {
      await window.pandaDesktop?.retryFailedJob?.(job.id);
      await refresh();
      await refreshAnalytics();
      addToast("Job requeued for retry", "success");
    } catch (err) {
      addToast(err.message || "Retry failed", "error");
    } finally {
      setJobActionLoading(job.id, "retry", false);
    }
  };

  const forcePrint = async (job) => {
    setJobActionLoading(job.id, "primary", true);
    try {
      await window.pandaDesktop?.forcePrintJob?.(job.id);
      await refresh();
      await refreshAnalytics();
      addToast("Print job sent", "success");
    } catch (err) {
      addToast(err.message || "Force print failed", "error");
    } finally {
      setJobActionLoading(job.id, "primary", false);
    }
  };

  const reprintJob = async (job) => {
    setJobActionLoading(job.id, "primary", true);
    try {
      await request(`/api/jobs/${job.id}/requeue`, "POST", undefined, authToken);
      await refresh();
      await refreshAnalytics();
      addToast("Reprint queued", "success");
    } catch (err) {
      addToast(err.message || "Reprint failed", "error");
    } finally {
      setJobActionLoading(job.id, "primary", false);
    }
  };

  const deleteJob = async (job) => {
    setJobActionLoading(job.id, "delete", true);
    try {
      const isPrinting = String(job?.status) === "printing";
      const prompt = isPrinting
        ? `Cancel current print and delete job ${formatQueueTokenDisplay(job.queue_token, job.id)}?`
        : `Delete job ${formatQueueTokenDisplay(job.queue_token, job.id)} and remove files?`;
      const ok = window.confirm(prompt);
      if (!ok) {
        return;
      }
      if (isPrinting) {
        await window.pandaDesktop?.cancelCurrentPrintJob?.(job.id);
      } else {
        await window.pandaDesktop?.cancelJob?.(job.id);
      }
      setPreviewMap((current) => {
        const next = { ...current };
        delete next[job.id];
        return next;
      });
      await refresh();
      await refreshAnalytics();
      addToast(isPrinting ? "Print cancelled and job deleted" : "Job deleted", "success");
    } catch (err) {
      addToast(err.message || "Delete failed", "error");
    } finally {
      setJobActionLoading(job.id, "delete", false);
    }
  };

  const approvePayment = async (job) => {
    setJobActionLoading(job.id, "primary", true);
    try {
      await request(`/api/jobs/${job.id}/approve-payment`, "POST", undefined, authToken);
      await refresh();
      await refreshAnalytics();
      addToast("Payment approved", "success");
    } catch (err) {
      addToast(err.message || "Approval failed", "error");
    } finally {
      setJobActionLoading(job.id, "primary", false);
    }
  };

  const toggleSectionExpanded = (sectionKey) => {
    setSectionExpanded((current) => ({ ...current, [sectionKey]: !current[sectionKey] }));
  };

  const togglePanelExpanded = (panelKey) => {
    setPanelExpanded((current) => ({ ...current, [panelKey]: !current[panelKey] }));
  };

  const setAllPanelsExpanded = (expanded) => {
    setPanelExpanded({
      search: expanded,
      printerMapping: expanded,
      liveHealth: expanded,
      stats: expanded,
      queueList: expanded
    });
  };

  const setAllQueueCardsExpanded = (expanded) => {
    setSectionExpanded({
      paymentQueue: expanded,
      verificationQueue: expanded,
      approvalQueue: expanded,
      printQueue: expanded,
      printedQueue: expanded,
      failedQueue: expanded
    });
  };

  const toggleOlderHistory = (sectionKey) => {
    setHistoryExpanded((current) => ({ ...current, [sectionKey]: !current[sectionKey] }));
  };

  const visiblePrintedQueue = useMemo(() => {
    if (historyExpanded.printedQueue) return filteredQueues.printedQueue;
    return filteredQueues.printedQueue.slice(0, 1);
  }, [filteredQueues.printedQueue, historyExpanded.printedQueue]);

  const visibleFailedQueue = useMemo(() => {
    if (historyExpanded.failedQueue) return filteredQueues.failedQueue;
    return filteredQueues.failedQueue.slice(0, 1);
  }, [filteredQueues.failedQueue, historyExpanded.failedQueue]);

  const updateDraft = (jobId, patch) => {
    const targetJob = allJobs.find((job) => job.id === jobId);
    setDraftMap((current) => ({
      ...current,
      [jobId]: {
        ...(current[jobId] || makeSettingsDraft(targetJob || {})),
        ...patch
      }
    }));
  };

  const saveJobSettings = async (jobId) => {
    try {
      setSavingMap((current) => ({ ...current, [jobId]: true }));
      const draft = draftMap[jobId] || makeSettingsDraft(allJobs.find((job) => job.id === jobId) || {});
      await request(`/api/jobs/${jobId}/settings`, "PATCH", {
        copies: draft.copies,
        colorMode: draft.colorMode,
        pageSelection: draft.pageSelection,
        orientation: draft.orientation,
        paperSize: draft.paperSize,
        duplex: draft.duplex
      }, authToken);
      await refresh();
      await refreshAnalytics();
      addToast("Job settings saved", "success");
    } catch (err) {
      addToast(err.message || "Failed to save settings", "error");
    } finally {
      setSavingMap((current) => ({ ...current, [jobId]: false }));
    }
  };

  const openPreview = async (job) => {
    setJobActionLoading(job.id, "open", true);
    try {
      const result = await window.pandaDesktop?.openJobFile?.(job.id);
      if (typeof result === "string" && result.trim()) {
        addToast(result, "error");
      }
    } catch (err) {
      addToast(err.message || "Could not open file", "error");
    } finally {
      setJobActionLoading(job.id, "open", false);
    }
  };

  const loadPreviewContent = async (jobId) => {
    if (previewContentMap[jobId] || previewLoadingMap[jobId]) {
      return;
    }

    try {
      setPreviewLoadingMap((current) => ({ ...current, [jobId]: true }));
      const result = await window.pandaDesktop?.getJobPreviewContent?.(jobId);
      setPreviewContentMap((current) => ({
        ...current,
        [jobId]: result || { exists: false, kind: "unsupported", reason: "Preview unavailable." }
      }));
    } catch (error) {
      setPreviewContentMap((current) => ({
        ...current,
        [jobId]: { exists: true, kind: "unsupported", reason: error?.message || "Preview unavailable." }
      }));
    } finally {
      setPreviewLoadingMap((current) => ({ ...current, [jobId]: false }));
    }
  };

  const logout = async () => {
    await window.pandaDesktop?.authLogout?.();
    await syncWebBaseUrlFromConfig();
    authTokenRef.current = "";
    resetSessionUiState();
    setAuthState(false);
  };

  // ── Auth gate ──────────────────────────────────────────────────────────────
  if (authState === null) {
    return <div className="flex min-h-screen items-center justify-center text-slate/50">Loading...</div>;
  }
  if (authState === false) {
    return <LoginScreen onLoginSuccess={(result) => { resetSessionUiState(); setAuthState(result); setActiveTab("queue"); syncWebBaseUrlFromConfig(); }} />;
  }

  const client = authState.client;
  const displayShop = shopDetails?.shopName || client?.shop_name;
  const displayUpi = shopDetails?.upiId || client?.upi_id || "";
  const displayBw = Number.isFinite(Number(shopDetails?.bwPrice)) ? Number(shopDetails?.bwPrice) : Number(client?.bw_price || 0);
  const displayColor = Number.isFinite(Number(shopDetails?.colorPrice)) ? Number(shopDetails?.colorPrice) : Number(client?.color_price || 0);

  if (activeTab === "analytics") {
    return (
      <div>
        <Toaster toasts={toasts} />
        <div className="sticky top-0 z-10 flex items-center justify-between bg-slate px-5 py-3">
          <div className="flex items-center gap-3">
            <button
              onClick={() => setActiveTab("queue")}
              className="rounded-lg border border-white/20 px-3 py-1.5 text-xs font-semibold text-white"
            >
              ← Back to Queue
            </button>
            <span className="text-sm font-semibold text-white">{client?.shop_name} · {authState?.user?.username || "User"}</span>
          </div>
          <button onClick={logout} className="rounded-lg bg-white/10 px-3 py-1.5 text-xs font-semibold text-white">
            Logout
          </button>
        </div>
        <DesktopAnalyticsPage analytics={analytics} range={analyticsRange} onRangeChange={setAnalyticsRange} />
      </div>
    );
  }

  // ── QR Page tab ────────────────────────────────────────────────────────────
  if (activeTab === "qr") {
    return (
      <div>
        <Toaster toasts={toasts} />
        <div className="sticky top-0 z-10 flex items-center justify-between bg-slate px-5 py-3">
          <div className="flex items-center gap-3">
            <button
              onClick={() => setActiveTab("queue")}
              className="rounded-lg border border-white/20 px-3 py-1.5 text-xs font-semibold text-white"
            >
              ← Back to Queue
            </button>
            <span className="text-sm font-semibold text-white">{client?.shop_name}</span>
          </div>
          <button onClick={logout} className="rounded-lg bg-white/10 px-3 py-1.5 text-xs font-semibold text-white">
            Logout
          </button>
        </div>
        <ShopQrPage client={client} user={authState?.user} webBaseUrl={webBaseUrl} />
      </div>
    );
  }

  return (
    <main className="mx-auto max-w-7xl px-5 py-6">
      <Toaster toasts={toasts} />
      <motion.header
        initial={{ opacity: 0, y: 20 }}
        animate={{ opacity: 1, y: 0 }}
        className="mb-6 rounded-2xl bg-slate p-5 text-mist"
      >
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h1 className="font-display text-3xl">Print Panda Operator Console</h1>
            {displayShop && <p className="mt-1 text-sm text-mist/80 font-semibold">{displayShop}</p>}
            <p className="mt-1 text-xs text-mist/60">Queue filtered to your login. Open any document, review its settings.</p>
            <p className="mt-1 text-xs text-mist/70">
              UPI: {displayUpi || "-"} | B/W Rs {displayBw || 0} | Color Rs {displayColor || 0} {shopDetailsSource ? `(${shopDetailsSource})` : ""}
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              onClick={() => setAllPanelsExpanded(true)}
              className="flex h-9 w-9 items-center justify-center rounded-xl bg-white/10 text-sm font-semibold text-white hover:bg-white/20"
              title="Expand all panels"
              type="button"
            >
              ▾▾
            </button>
            <button
              onClick={() => setAllPanelsExpanded(false)}
              className="flex h-9 w-9 items-center justify-center rounded-xl bg-white/10 text-sm font-semibold text-white hover:bg-white/20"
              title="Collapse all panels"
              type="button"
            >
              ▴▴
            </button>
            <button
              onClick={() => { setActiveTab("analytics"); refreshAnalytics(); }}
              className="rounded-xl bg-white/10 px-3 py-2 text-sm font-semibold text-white hover:bg-white/20"
            >
              Analytics
            </button>
            <button
              onClick={() => refreshShopDetails(true)}
              disabled={shopRefreshing}
              className="rounded-xl bg-white/10 px-3 py-2 text-sm font-semibold text-white hover:bg-white/20 disabled:opacity-50"
            >
              {shopRefreshing ? "Refreshing..." : "Force Refresh"}
            </button>
            <button
              onClick={() => setActiveTab("qr")}
              className="rounded-xl bg-white/10 px-3 py-2 text-sm font-semibold text-white hover:bg-white/20"
            >
              My Queue QR Code
            </button>
            <button
              onClick={logout}
              className="rounded-xl border border-white/20 px-3 py-2 text-sm font-semibold text-white hover:bg-white/10"
            >
              Logout
            </button>
          </div>
        </div>
      </motion.header>

      <section className="mb-5 rounded-2xl border border-slate/10 bg-white/80 p-4 shadow-lg">
        <div className="flex items-center justify-between gap-3">
          <h3 className="font-display text-xl">Search</h3>
          <button
            className="flex h-8 w-8 items-center justify-center rounded-lg bg-white text-sm font-semibold text-slate ring-1 ring-slate/15"
            onClick={() => togglePanelExpanded("search")}
            title={panelExpanded.search ? "Collapse search" : "Expand search"}
            type="button"
          >
            {panelExpanded.search ? "▴" : "▾"}
          </button>
        </div>
        {panelExpanded.search && (
          <div className="mt-3 flex flex-col gap-3 md:flex-row md:items-end md:justify-between">
            <label className="block flex-1 text-sm font-medium text-slate">
              Search Queue Token / Job / Customer / File
              <input
                ref={searchInputRef}
                className="mt-1 w-full rounded-lg border border-slate/20 px-3 py-2"
                value={searchQuery}
                onChange={(event) => setSearchQuery(event.target.value)}
                placeholder="Type token like PP-000123"
              />
            </label>
            <button className="rounded-lg bg-mist px-4 py-2 text-sm font-semibold text-slate" onClick={() => setSearchQuery("")} disabled={!searchQuery} type="button">
              Clear Search
            </button>
          </div>
        )}
      </section>

      <section className="mb-5 rounded-2xl border border-slate/10 bg-white/80 p-4 shadow-lg">
        <div className="flex items-center justify-between gap-3">
          <div>
            <h3 className="font-display text-xl">Printer Mapping</h3>
            <p className="mt-1 text-sm text-slate/70">Payment, pricing, alarm, and printer routing settings.</p>
          </div>
          <button
            className="flex h-8 w-8 items-center justify-center rounded-lg bg-white text-sm font-semibold text-slate ring-1 ring-slate/15"
            onClick={() => togglePanelExpanded("printerMapping")}
            title={panelExpanded.printerMapping ? "Collapse printer mapping" : "Expand printer mapping"}
            type="button"
          >
            {panelExpanded.printerMapping ? "▴" : "▾"}
          </button>
        </div>
        {panelExpanded.printerMapping && (
          <>
        <p className="mt-3 text-sm text-slate/70">Select multiple printers for B/W and Color pools. Auto-print will distribute ready jobs across available printers.</p>
        <div className="mt-3 grid grid-flow-dense auto-rows-min items-start gap-3 md:grid-cols-2 xl:grid-cols-3">
          <div className="rounded-xl border border-slate/15 bg-white p-3 xl:col-span-1">
            <div className="flex items-start justify-between gap-3">
              <div>
                <p className="text-sm font-medium text-slate">Auto Payment Verification</p>
                <p className="mt-1 text-xs text-slate/60">
                  {shopPaymentSettings.payPandaConfigured
                    ? "When enabled, successful Pay-Panda payments move directly to Ready for Print."
                    : "Pay-Panda keys are not configured for this shop."}
                </p>
              </div>
              <label className="inline-flex cursor-pointer items-center gap-2 text-xs font-semibold text-slate">
                <input
                  type="checkbox"
                  checked={Boolean(shopPaymentSettings.autoPaymentEnabled)}
                  disabled={shopPaymentSettings.loading}
                  onChange={(event) => saveAutoPaymentSetting(event.target.checked)}
                />
                {shopPaymentSettings.autoPaymentEnabled ? "On" : "Off"}
              </label>
            </div>
          </div>
          <div className="rounded-xl border border-slate/15 bg-white p-3 xl:col-span-1">
            <p className="text-sm font-medium text-slate">Pay-Panda Credentials</p>
            <p className="mt-1 text-xs text-slate/60">
              Payments for this shop use this shop's own Pay-Panda app.
            </p>
            <div className="mt-3 space-y-3">
              <label className="text-xs font-semibold text-slate">
                App ID
                <input
                  className="mt-1 w-full rounded-lg border border-slate/20 px-3 py-2 text-sm"
                  value={payPandaDraft.appId}
                  onChange={(event) => setPayPandaDraft((current) => ({ ...current, appId: event.target.value }))}
                  placeholder="app_xxxxx"
                />
              </label>
              <label className="text-xs font-semibold text-slate">
                App Secret
                <input
                  className="mt-1 w-full rounded-lg border border-slate/20 px-3 py-2 text-sm"
                  type="password"
                  value={payPandaDraft.appSecret}
                  onChange={(event) => setPayPandaDraft((current) => ({ ...current, appSecret: event.target.value }))}
                  placeholder={shopPaymentSettings.hasPayPandaSecret ? "Saved - leave blank to keep" : "secret_xxxxx"}
                />
              </label>
              <label className="text-xs font-semibold text-slate">
                API Base
                <input
                  className="mt-1 w-full rounded-lg border border-slate/20 px-3 py-2 text-sm"
                  value={payPandaDraft.apiBase}
                  onChange={(event) => setPayPandaDraft((current) => ({ ...current, apiBase: event.target.value }))}
                  placeholder="https://git-pipeline.metatronhost.in/pay-panda/api"
                />
              </label>
            </div>
            <div className="mt-3 flex items-center justify-between gap-3">
              <span className={`rounded-full px-2 py-1 text-[11px] font-semibold ${shopPaymentSettings.payPandaConfigured ? "bg-emerald-100 text-emerald-800" : "bg-red-50 text-red-700"}`}>
                {shopPaymentSettings.payPandaConfigured ? "Configured" : "Not configured"}
              </span>
              <button
                className="rounded-lg bg-slate px-4 py-2 text-sm font-semibold text-white disabled:opacity-60"
                onClick={savePayPandaSettings}
                disabled={shopPaymentSettings.loading}
                type="button"
              >
                {shopPaymentSettings.loading ? "Saving..." : "Save Pay-Panda"}
              </button>
            </div>
          </div>
          <div className="rounded-xl border border-slate/15 bg-white p-3 xl:col-span-1">
            <p className="text-sm font-medium text-slate">Daily Email Reports</p>
            <p className="mt-1 text-xs text-slate/60">
              Operator reports go to the user email. Shop summaries go to the shop admin email.
            </p>
            <div className="mt-3 space-y-3">
              <label className="text-xs font-semibold text-slate">
                Shop admin email
                <input
                  className="mt-1 w-full rounded-lg border border-slate/20 px-3 py-2 text-sm"
                  type="email"
                  value={emailReportDraft.shopEmail}
                  onChange={(event) => setEmailReportDraft((current) => ({ ...current, shopEmail: event.target.value }))}
                  placeholder="shop@example.com"
                />
              </label>
              <label className="text-xs font-semibold text-slate">
                This operator email
                <input
                  className="mt-1 w-full rounded-lg border border-slate/20 px-3 py-2 text-sm"
                  type="email"
                  value={emailReportDraft.userEmail}
                  onChange={(event) => setEmailReportDraft((current) => ({ ...current, userEmail: event.target.value }))}
                  placeholder="operator@example.com"
                />
              </label>
            </div>
            <button
              className="mt-3 rounded-lg bg-slate px-4 py-2 text-sm font-semibold text-white disabled:opacity-60"
              onClick={saveEmailReportSettings}
              disabled={shopPaymentSettings.loading}
              type="button"
            >
              {shopPaymentSettings.loading ? "Saving..." : "Save Emails"}
            </button>
          </div>
          <div className="rounded-xl border border-slate/15 bg-white p-3 xl:col-span-1">
            <p className="text-sm font-medium text-slate">Shop Print Pricing</p>
            <p className="mt-1 text-xs text-slate/60">These prices apply to new customer uploads for this shop.</p>
            <div className="mt-3 grid gap-3 sm:grid-cols-2">
              <label className="text-xs font-semibold text-slate">
                B/W price per page
                <input
                  className="mt-1 w-full rounded-lg border border-slate/20 px-3 py-2 text-sm"
                  type="number"
                  min="0"
                  step="1"
                  value={priceDraft.bwPrice}
                  onChange={(event) => setPriceDraft((current) => ({ ...current, bwPrice: event.target.value }))}
                />
              </label>
              <label className="text-xs font-semibold text-slate">
                Color price per page
                <input
                  className="mt-1 w-full rounded-lg border border-slate/20 px-3 py-2 text-sm"
                  type="number"
                  min="0"
                  step="1"
                  value={priceDraft.colorPrice}
                  onChange={(event) => setPriceDraft((current) => ({ ...current, colorPrice: event.target.value }))}
                />
              </label>
            </div>
            <button
              className="mt-3 rounded-lg bg-slate px-4 py-2 text-sm font-semibold text-white disabled:opacity-60"
              onClick={saveShopPricing}
              disabled={shopPaymentSettings.loading}
              type="button"
            >
              {shopPaymentSettings.loading ? "Saving..." : "Save Pricing"}
            </button>
          </div>
          <div className="rounded-xl border border-slate/15 bg-white p-3 xl:col-span-1">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <p className="text-sm font-medium text-slate">Print Done Alarm</p>
                <p className="mt-1 truncate text-xs text-slate/60">
                  {config.printDoneAlarmSoundPath ? config.printDoneAlarmSoundPath : "Default alarm sound"}
                </p>
              </div>
              <label className="inline-flex cursor-pointer items-center gap-2 text-xs font-semibold text-slate">
                <input
                  type="checkbox"
                  checked={Boolean(config.printDoneAlarmEnabled)}
                  onChange={(event) => setConfig((current) => ({ ...current, printDoneAlarmEnabled: event.target.checked }))}
                />
                {config.printDoneAlarmEnabled ? "On" : "Off"}
              </label>
            </div>
            <div className="mt-3 flex flex-wrap gap-2">
              <button
                className="rounded-lg bg-mist px-3 py-1.5 text-xs font-semibold text-slate"
                onClick={selectAlarmSound}
                type="button"
              >
                Choose Audio
              </button>
              <button
                className="rounded-lg bg-white px-3 py-1.5 text-xs font-semibold text-slate ring-1 ring-slate/15"
                onClick={() => setConfig((current) => ({ ...current, printDoneAlarmSoundPath: "" }))}
                type="button"
              >
                Use Default
              </button>
            </div>
            <div className="mt-4 space-y-2">
              <p className="text-xs font-semibold text-slate">After alarm</p>
              {[
                { value: "continue", label: "Play sound and continue auto-print" },
                { value: "manual", label: "Play sound and wait for operator" },
                { value: "timer", label: "Play sound, wait timer, then continue" }
              ].map((option) => (
                <label key={option.value} className="flex items-center gap-2 text-xs text-slate">
                  <input
                    type="radio"
                    name="printDoneNextAction"
                    checked={normalizePrintDoneNextAction(config.printDoneNextAction) === option.value}
                    onChange={() => setConfig((current) => ({ ...current, printDoneNextAction: option.value }))}
                  />
                  {option.label}
                </label>
              ))}
              {normalizePrintDoneNextAction(config.printDoneNextAction) === "timer" && (
                <label className="block text-xs font-semibold text-slate">
                  Cooldown seconds
                  <input
                    className="mt-1 w-full rounded-lg border border-slate/20 px-3 py-2 text-sm"
                    type="number"
                    min="1"
                    max="3600"
                    step="1"
                    value={config.printDoneCooldownSeconds || 10}
                    onChange={(event) => setConfig((current) => ({ ...current, printDoneCooldownSeconds: normalizePrintDoneCooldownSeconds(event.target.value) }))}
                  />
                </label>
              )}
            </div>
          </div>
          <div className="rounded-xl border border-slate/15 bg-white p-3 md:row-span-2">
            <p className="text-sm font-medium text-slate">B/W Printers</p>
            <p className="mt-1 text-xs text-slate/60">First selected printer is used as preferred primary.</p>
            <div className="mt-2 max-h-44 space-y-2 overflow-auto pr-1">
              {printers.map((printer) => (
                <label key={`bw-${printer.name}`} className="flex items-center gap-2 text-sm text-slate">
                  <input
                    type="checkbox"
                    checked={normalizePrinterList(config.bwPrinters).includes(printer.name)}
                    onChange={(event) => {
                      const nextList = togglePrinterInList(config.bwPrinters, printer.name, event.target.checked);
                      setConfig((current) => ({
                        ...current,
                        bwPrinters: nextList,
                        bwPrinter: nextList[0] || "",
                        pageRoutingRules: {
                          ...(current.pageRoutingRules || {}),
                          bw: Object.fromEntries(
                            nextList.map((name) => [
                              name,
                              { maxPages: current?.pageRoutingRules?.bw?.[name]?.maxPages ?? null }
                            ])
                          ),
                          color: current?.pageRoutingRules?.color || {}
                        }
                      }));
                    }}
                  />
                  {normalizePrinterList(config.bwPrinters).includes(printer.name) && (
                    <span className="flex h-5 min-w-5 items-center justify-center rounded-full bg-slate px-1.5 text-[10px] font-bold text-white">
                      {normalizePrinterList(config.bwPrinters).indexOf(printer.name) + 1}
                    </span>
                  )}
                  <span>{printer.name}{printer.isDefault ? " (Default)" : ""}</span>
                </label>
              ))}
              {!printers.length && <p className="text-xs text-slate/50">No printers found.</p>}
            </div>
          </div>
          <div className="rounded-xl border border-slate/15 bg-white p-3 md:row-span-2">
            <p className="text-sm font-medium text-slate">Color Printers</p>
            <p className="mt-1 text-xs text-slate/60">Use this pool for color jobs. Leave empty to allow fallback routing.</p>
            <div className="mt-2 max-h-44 space-y-2 overflow-auto pr-1">
              {printers.map((printer) => (
                <label key={`color-${printer.name}`} className="flex items-center gap-2 text-sm text-slate">
                  <input
                    type="checkbox"
                    checked={normalizePrinterList(config.colorPrinters).includes(printer.name)}
                    onChange={(event) => {
                      const nextList = togglePrinterInList(config.colorPrinters, printer.name, event.target.checked);
                      setConfig((current) => ({
                        ...current,
                        colorPrinters: nextList,
                        colorPrinter: nextList[0] || "",
                        pageRoutingRules: {
                          ...(current.pageRoutingRules || {}),
                          color: Object.fromEntries(
                            nextList.map((name) => [
                              name,
                              { maxPages: current?.pageRoutingRules?.color?.[name]?.maxPages ?? null }
                            ])
                          ),
                          bw: current?.pageRoutingRules?.bw || {}
                        }
                      }));
                    }}
                  />
                  {normalizePrinterList(config.colorPrinters).includes(printer.name) && (
                    <span className="flex h-5 min-w-5 items-center justify-center rounded-full bg-slate px-1.5 text-[10px] font-bold text-white">
                      {normalizePrinterList(config.colorPrinters).indexOf(printer.name) + 1}
                    </span>
                  )}
                  <span>{printer.name}{printer.isDefault ? " (Default)" : ""}</span>
                </label>
              ))}
              {!printers.length && <p className="text-xs text-slate/50">No printers found.</p>}
            </div>
          </div>
          <div className="rounded-xl border border-slate/15 bg-white p-3 md:col-span-2 xl:col-span-2">
            <label className="flex items-center gap-2 text-sm font-semibold text-slate">
              <input
                type="checkbox"
                checked={Boolean(config.developerRoutingEnabled)}
                onChange={(event) => setConfig((current) => ({ ...current, developerRoutingEnabled: event.target.checked }))}
              />
              Developer Option: Page-based printer routing
            </label>
            <p className="mt-1 text-xs text-slate/60">When enabled, you can set per-printer max pages based on total pages to print (selected pages x copies). Example: Printer A max 10, larger print jobs go to other free printers.</p>

            {Boolean(config.developerRoutingEnabled) && (
              <div className="mt-3 grid gap-3 md:grid-cols-2">
                <div className="rounded-lg border border-slate/10 bg-slate/5 p-3">
                  <p className="text-xs font-semibold uppercase tracking-wide text-slate/70">B/W Routing Rules</p>
                  <div className="mt-2 space-y-2">
                    {normalizePrinterList(config.bwPrinters).map((printerName) => (
                      <label key={`bw-rule-${printerName}`} className="flex items-center justify-between gap-3 text-sm text-slate">
                        <span className="truncate">{printerName}</span>
                        <input
                          className="w-32 rounded-lg border border-slate/20 px-2 py-1 text-right"
                          type="number"
                          min="1"
                          placeholder="No limit"
                          value={config?.pageRoutingRules?.bw?.[printerName]?.maxPages ?? ""}
                          onChange={(event) => {
                            const raw = String(event.target.value || "").trim();
                            const nextMax = raw ? Math.max(1, Number(raw)) : null;
                            setConfig((current) => ({
                              ...current,
                              pageRoutingRules: {
                                ...(current.pageRoutingRules || {}),
                                bw: {
                                  ...(current?.pageRoutingRules?.bw || {}),
                                  [printerName]: { maxPages: Number.isFinite(nextMax) ? nextMax : null }
                                },
                                color: current?.pageRoutingRules?.color || {}
                              }
                            }));
                          }}
                        />
                      </label>
                    ))}
                    {!normalizePrinterList(config.bwPrinters).length && <p className="text-xs text-slate/50">Select B/W printers to add rules.</p>}
                  </div>
                </div>
                <div className="rounded-lg border border-slate/10 bg-slate/5 p-3">
                  <p className="text-xs font-semibold uppercase tracking-wide text-slate/70">Color Routing Rules</p>
                  <div className="mt-2 space-y-2">
                    {normalizePrinterList(config.colorPrinters).map((printerName) => (
                      <label key={`color-rule-${printerName}`} className="flex items-center justify-between gap-3 text-sm text-slate">
                        <span className="truncate">{printerName}</span>
                        <input
                          className="w-32 rounded-lg border border-slate/20 px-2 py-1 text-right"
                          type="number"
                          min="1"
                          placeholder="No limit"
                          value={config?.pageRoutingRules?.color?.[printerName]?.maxPages ?? ""}
                          onChange={(event) => {
                            const raw = String(event.target.value || "").trim();
                            const nextMax = raw ? Math.max(1, Number(raw)) : null;
                            setConfig((current) => ({
                              ...current,
                              pageRoutingRules: {
                                ...(current.pageRoutingRules || {}),
                                color: {
                                  ...(current?.pageRoutingRules?.color || {}),
                                  [printerName]: { maxPages: Number.isFinite(nextMax) ? nextMax : null }
                                },
                                bw: current?.pageRoutingRules?.bw || {}
                              }
                            }));
                          }}
                        />
                      </label>
                    ))}
                    {!normalizePrinterList(config.colorPrinters).length && <p className="text-xs text-slate/50">Select Color printers to add rules.</p>}
                  </div>
                </div>
              </div>
            )}
          </div>
          <label className="flex items-center gap-2 text-sm font-medium">
            <input type="checkbox" checked={Boolean(config.autoProcess)} onChange={(event) => setConfig((current) => ({ ...current, autoProcess: event.target.checked }))} />
            Enable auto-print worker
          </label>
          <label className="text-sm font-medium">
            Poll Interval (ms)
            <input className="mt-1 w-full rounded-lg border border-slate/20 px-3 py-2" type="number" min="1000" step="500" value={config.pollIntervalMs || 3000} onChange={(event) => setConfig((current) => ({ ...current, pollIntervalMs: Number(event.target.value || 3000) }))} />
          </label>
        </div>
        <div className="mt-3 flex gap-2">
          <button
            className="rounded-lg bg-slate px-4 py-2 text-sm font-semibold text-white disabled:opacity-60"
            onClick={saveConfig}
            disabled={configOverlay.active}
            type="button"
          >
            {configOverlay.active ? "Working..." : "Save Printer Config"}
          </button>
          <button
            className="rounded-lg bg-mist px-4 py-2 text-sm font-semibold text-slate disabled:opacity-60"
            onClick={refreshPrintersAndConfig}
            disabled={configOverlay.active}
            type="button"
          >
            {configOverlay.active ? "Working..." : "Refresh Printers"}
          </button>
        </div>
          </>
        )}
      </section>

      <section className="mb-5 rounded-2xl border border-slate/10 bg-white/80 p-4 shadow-lg">
        <div className="flex items-center justify-between gap-2">
          <div>
            <h3 className="font-display text-xl">Live Allocation & Printer Health</h3>
            <div className="mt-1 text-xs text-slate/60">
              Updated: {livePrinterStatus.generatedAt ? new Date(livePrinterStatus.generatedAt).toLocaleTimeString() : "-"}
            </div>
          </div>
          <button
            className="flex h-8 w-8 items-center justify-center rounded-lg bg-white text-sm font-semibold text-slate ring-1 ring-slate/15"
            onClick={() => togglePanelExpanded("liveHealth")}
            title={panelExpanded.liveHealth ? "Collapse live health" : "Expand live health"}
            type="button"
          >
            {panelExpanded.liveHealth ? "▴" : "▾"}
          </button>
        </div>
        {panelExpanded.liveHealth && (
          <>
        <p className="mt-3 text-sm text-slate/70">Shows real-time assignment, spooler progress, printer availability, and latest errors for selected printers.</p>

        {!selectedPrinterNames.length && (
          <div className="mt-3 rounded-xl bg-slate/5 px-3 py-2 text-xs text-slate/65">
            Select at least one printer in B/W or Color pool to see live status cards.
          </div>
        )}

        {!!selectedPrinterNames.length && (
          <div className="mt-3 grid gap-3 md:grid-cols-2 xl:grid-cols-3">
            {selectedPrinterNames.map((printerName) => {
              const live = liveStatusByPrinter.get(printerName) || null;
              const inBwPool = normalizePrinterList(config.bwPrinters).includes(printerName);
              const inColorPool = normalizePrinterList(config.colorPrinters).includes(printerName);
              const poolRows = printerPoolJobsByName[printerName] || { bw: [], color: [] };
              const compactBwRows = (poolRows.bw || []).slice(0, 3);
              const compactColorRows = (poolRows.color || []).slice(0, 3);
              const hiddenBwCount = Math.max(0, (poolRows.bw || []).length - compactBwRows.length);
              const hiddenColorCount = Math.max(0, (poolRows.color || []).length - compactColorRows.length);
              return (
                <article key={`live-${printerName}`} className="rounded-xl border border-slate/15 bg-white p-3">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="truncate text-sm font-semibold text-slate">{printerName}</p>
                      <div className="mt-1 flex flex-wrap gap-1">
                        {inBwPool && <span className="rounded-full bg-mist px-2 py-0.5 text-[10px] font-semibold text-slate">B/W</span>}
                        {inColorPool && <span className="rounded-full bg-amber px-2 py-0.5 text-[10px] font-semibold text-slate">Color</span>}
                        {live?.isDefault && <span className="rounded-full bg-slate px-2 py-0.5 text-[10px] font-semibold text-white">Default</span>}
                      </div>
                    </div>
                    <span className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${liveStateClassName(live?.state)}`}>
                      {formatLiveStateLabel(live?.state)}
                    </span>
                  </div>

                  <div className="mt-3 space-y-1 text-xs text-slate/75">
                    <p>Status: {live?.statusText || "Unknown"}</p>
                    <p>
                      Assigned Job: {live?.assignedJob?.queueToken || (live?.assignedJob?.jobId ? `#${live.assignedJob.jobId}` : "-")}
                      {live?.assignedJob?.effectivePages ? ` (${live.assignedJob.effectivePages} pages)` : ""}
                    </p>
                    <p>
                      Spooler: {live?.spoolerJob?.documentName || "-"}
                      {(live?.spoolerJob?.pagesPrinted != null || live?.spoolerJob?.totalPages != null)
                        ? ` (${live?.spoolerJob?.pagesPrinted ?? "?"}/${live?.spoolerJob?.totalPages ?? "?"} pages)`
                        : ""}
                    </p>
                    <p>Last Error: {live?.lastError?.message || "-"}</p>
                    <p>Issues: {(live?.issues || []).length ? live.issues.join(", ") : "None detected"}</p>
                    {live?.inkLevels?.supported && (
                      <p>Ink/Toner: Available</p>
                    )}
                  </div>

                  <div className="mt-3 rounded-lg border border-slate/10 bg-slate/5 p-2">
                    <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-slate/65">Pool Jobs</p>

                    {inBwPool && (
                      <div className="mt-2">
                        <p className="text-[11px] font-semibold text-slate/70">B/W ({poolRows.bw.length})</p>
                        {!compactBwRows.length && <p className="text-[11px] text-slate/55">No active jobs</p>}
                        {!!compactBwRows.length && compactBwRows.map((row) => (
                          <div key={`pool-bw-${printerName}-${row.id}`} className="mt-1 flex items-center justify-between gap-2 text-[11px] text-slate/80">
                            <span className="font-mono">{row.token}</span>
                            <span>{row.effectivePages}p</span>
                            <span>{row.status.replace(/_/g, " ")}</span>
                          </div>
                        ))}
                        {hiddenBwCount > 0 && <p className="mt-1 text-[11px] text-slate/55">+{hiddenBwCount} more</p>}
                      </div>
                    )}

                    {inColorPool && (
                      <div className="mt-2">
                        <p className="text-[11px] font-semibold text-slate/70">Color ({poolRows.color.length})</p>
                        {!compactColorRows.length && <p className="text-[11px] text-slate/55">No active jobs</p>}
                        {!!compactColorRows.length && compactColorRows.map((row) => (
                          <div key={`pool-color-${printerName}-${row.id}`} className="mt-1 flex items-center justify-between gap-2 text-[11px] text-slate/80">
                            <span className="font-mono">{row.token}</span>
                            <span>{row.effectivePages}p</span>
                            <span>{row.status.replace(/_/g, " ")}</span>
                          </div>
                        ))}
                        {hiddenColorCount > 0 && <p className="mt-1 text-[11px] text-slate/55">+{hiddenColorCount} more</p>}
                      </div>
                    )}
                  </div>
                </article>
              );
            })}
          </div>
        )}

        {!!(livePrinterStatus.notes || []).length && (
          <div className="mt-3 rounded-xl bg-slate/5 px-3 py-2 text-xs text-slate/60">
            {livePrinterStatus.notes.join(" ")}
          </div>
        )}
          </>
        )}
      </section>

      <section className="mb-5 rounded-2xl border border-slate/10 bg-white/80 p-4 shadow-lg">
        <div className="flex items-center justify-between gap-3">
          <h3 className="font-display text-xl">Queue Summary</h3>
          <button
            className="flex h-8 w-8 items-center justify-center rounded-lg bg-white text-sm font-semibold text-slate ring-1 ring-slate/15"
            onClick={() => togglePanelExpanded("stats")}
            title={panelExpanded.stats ? "Collapse summary" : "Expand summary"}
            type="button"
          >
            {panelExpanded.stats ? "▴" : "▾"}
          </button>
        </div>
        {panelExpanded.stats && (
          <div className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-6">
            {stats.map((stat) => (
              <div key={stat.label} className="rounded-xl border border-slate/15 bg-white/75 p-3">
                <p className="text-xs text-slate/70">{stat.label}</p>
                <p className="text-2xl font-bold">{stat.value}</p>
              </div>
            ))}
          </div>
        )}
      </section>

      <section className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-slate/10 bg-white/80 p-4 shadow-lg">
          <h3 className="font-display text-xl">Queue Sections</h3>
          <div className="flex flex-wrap gap-2">
            <button
              className="flex h-8 w-8 items-center justify-center rounded-lg bg-white text-sm font-semibold text-slate ring-1 ring-slate/15"
              onClick={() => setAllQueueCardsExpanded(true)}
              title="Expand all job cards"
              type="button"
            >
              ▾▾
            </button>
            <button
              className="flex h-8 w-8 items-center justify-center rounded-lg bg-white text-sm font-semibold text-slate ring-1 ring-slate/15"
              onClick={() => setAllQueueCardsExpanded(false)}
              title="Collapse all job cards"
              type="button"
            >
              ▴▴
            </button>
            <button
              className="flex h-8 w-8 items-center justify-center rounded-lg bg-white text-sm font-semibold text-slate ring-1 ring-slate/15"
              onClick={() => togglePanelExpanded("queueList")}
              title={panelExpanded.queueList ? "Collapse queue sections" : "Expand queue sections"}
              type="button"
            >
              {panelExpanded.queueList ? "▴" : "▾"}
            </button>
          </div>
        </div>

        {panelExpanded.queueList && (
      <div className="space-y-8">
        <QueueSection title="Printing Queue" sectionKey="printQueue" expanded={Boolean(sectionExpanded.printQueue)} onToggleSection={toggleSectionExpanded} items={filteredQueues.printQueue} connectedPrinterByJobId={connectedPrinterByJobId} previewMap={previewMap} previewContentMap={previewContentMap} previewLoadingMap={previewLoadingMap} onLoadPreviewContent={loadPreviewContent} draftMap={draftMap} savingMap={savingMap} onDraftChange={updateDraft} onSaveSettings={saveJobSettings} onOpenPreview={openPreview} actionLabel="Cancel Print" onAction={deleteJob} showActionCollapsed onDeleteJob={deleteJob} getJobActionBusy={isJobActionBusy} />
        <QueueSection title="Ready for Print" sectionKey="approvalQueue" expanded={Boolean(sectionExpanded.approvalQueue)} onToggleSection={toggleSectionExpanded} items={filteredQueues.approvalQueue} connectedPrinterByJobId={connectedPrinterByJobId} previewMap={previewMap} previewContentMap={previewContentMap} previewLoadingMap={previewLoadingMap} onLoadPreviewContent={loadPreviewContent} draftMap={draftMap} savingMap={savingMap} onDraftChange={updateDraft} onSaveSettings={saveJobSettings} onOpenPreview={openPreview} actionLabel="Force Print" onAction={forcePrint} onDeleteJob={deleteJob} getJobActionBusy={isJobActionBusy} />
        <QueueSection title="Payment Verify Queue" sectionKey="verificationQueue" expanded={Boolean(sectionExpanded.verificationQueue)} onToggleSection={toggleSectionExpanded} items={filteredQueues.verificationQueue} connectedPrinterByJobId={connectedPrinterByJobId} previewMap={previewMap} previewContentMap={previewContentMap} previewLoadingMap={previewLoadingMap} onLoadPreviewContent={loadPreviewContent} draftMap={draftMap} savingMap={savingMap} onDraftChange={updateDraft} onSaveSettings={saveJobSettings} onOpenPreview={openPreview} actionLabel="Approve Payment" onAction={approvePayment} showActionCollapsed onDeleteJob={deleteJob} getJobActionBusy={isJobActionBusy} />
        <QueueSection title="Not Paid" sectionKey="paymentQueue" expanded={Boolean(sectionExpanded.paymentQueue)} onToggleSection={toggleSectionExpanded} items={filteredQueues.paymentQueue} connectedPrinterByJobId={connectedPrinterByJobId} previewMap={previewMap} previewContentMap={previewContentMap} previewLoadingMap={previewLoadingMap} onLoadPreviewContent={loadPreviewContent} draftMap={draftMap} savingMap={savingMap} onDraftChange={updateDraft} onSaveSettings={saveJobSettings} onOpenPreview={openPreview} onDeleteJob={deleteJob} getJobActionBusy={isJobActionBusy} />
        <QueueSection title="Printed Queue" sectionKey="printedQueue" expanded={Boolean(sectionExpanded.printedQueue)} onToggleSection={toggleSectionExpanded} items={filteredQueues.printedQueue} visibleItems={visiblePrintedQueue} showOlderToggle={filteredQueues.printedQueue.length > 1} olderExpanded={Boolean(historyExpanded.printedQueue)} onToggleOlder={toggleOlderHistory} olderCount={Math.max(0, filteredQueues.printedQueue.length - 1)} connectedPrinterByJobId={connectedPrinterByJobId} previewMap={previewMap} previewContentMap={previewContentMap} previewLoadingMap={previewLoadingMap} onLoadPreviewContent={loadPreviewContent} draftMap={draftMap} savingMap={savingMap} onDraftChange={updateDraft} onSaveSettings={saveJobSettings} onOpenPreview={openPreview} actionLabel="Reprint" onAction={reprintJob} onDeleteJob={deleteJob} getJobActionBusy={isJobActionBusy} />
        <QueueSection title="Failed Queue" sectionKey="failedQueue" expanded={Boolean(sectionExpanded.failedQueue)} onToggleSection={toggleSectionExpanded} items={filteredQueues.failedQueue} visibleItems={visibleFailedQueue} showOlderToggle={filteredQueues.failedQueue.length > 1} olderExpanded={Boolean(historyExpanded.failedQueue)} onToggleOlder={toggleOlderHistory} olderCount={Math.max(0, filteredQueues.failedQueue.length - 1)} connectedPrinterByJobId={connectedPrinterByJobId} previewMap={previewMap} previewContentMap={previewContentMap} previewLoadingMap={previewLoadingMap} onLoadPreviewContent={loadPreviewContent} draftMap={draftMap} savingMap={savingMap} onDraftChange={updateDraft} onSaveSettings={saveJobSettings} onOpenPreview={openPreview} allowRetry onRetry={retryFailed} onDeleteJob={deleteJob} getJobActionBusy={isJobActionBusy} />
      </div>
        )}
      </section>

      {printDonePrompt && (
        <div className="fixed inset-0 z-[85] flex items-center justify-center bg-slate/55 px-4 backdrop-blur-sm">
          <div className="w-full max-w-md rounded-2xl border border-slate/15 bg-white p-5 shadow-2xl">
            <div className="flex items-start justify-between gap-4">
              <div className="min-w-0">
                <p className="text-xs font-bold uppercase tracking-wide text-slate/50">Print completed</p>
                <h2 className="mt-1 text-xl font-bold text-slate">{printDonePrompt.token}</h2>
                <p className="mt-1 truncate text-sm text-slate/70">{printDonePrompt.fileName}</p>
              </div>
              <span className="rounded-full bg-green-100 px-3 py-1 text-xs font-bold text-green-700">Done</span>
            </div>

            {printDonePrompt.action === "timer" ? (
              <div className="mt-5 rounded-xl bg-mist p-4 text-center">
                <p className="text-xs font-semibold uppercase tracking-wide text-slate/50">Next print starts in</p>
                <p className="mt-1 font-display text-5xl font-bold text-slate">{printDonePrompt.remainingSeconds}s</p>
                <p className="mt-2 text-xs text-slate/60">Remove the paper now. Auto-print will continue when the timer ends.</p>
              </div>
            ) : (
              <div className="mt-5 rounded-xl bg-mist p-4">
                <p className="text-sm font-semibold text-slate">Auto-print is paused.</p>
                <p className="mt-1 text-xs text-slate/60">Remove the paper, then allow the next automatic print.</p>
              </div>
            )}

            <div className="mt-5 flex flex-wrap justify-end gap-2">
              {printDonePrompt.action === "timer" && (
                <button
                  className="rounded-lg bg-white px-4 py-2 text-sm font-semibold text-slate ring-1 ring-slate/15"
                  onClick={() => setPrintDonePrompt(null)}
                  type="button"
                >
                  Hide Popup
                </button>
              )}
              <button
                className="rounded-lg bg-slate px-4 py-2 text-sm font-semibold text-white"
                onClick={() => resumeAutoPrintAfterAlarm("manual")}
                type="button"
              >
                Print Next Now
              </button>
            </div>
          </div>
        </div>
      )}

      {configOverlay.active && (
        <div className="fixed inset-0 z-[90] flex items-center justify-center bg-slate/40 backdrop-blur-[1px]">
          <div className="w-full max-w-sm rounded-2xl border border-slate/20 bg-white px-6 py-5 shadow-2xl">
            <div className="flex items-center gap-3">
              <div className="h-5 w-5 animate-spin rounded-full border-2 border-slate/20 border-t-slate" />
              <div>
                <p className="text-sm font-semibold text-slate">{configOverlay.message}</p>
                <p className="text-xs text-slate/60">Please wait while printer data is updating.</p>
              </div>
            </div>
          </div>
        </div>
      )}
    </main>
  );
}
