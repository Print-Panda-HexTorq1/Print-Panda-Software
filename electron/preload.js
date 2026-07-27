const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("pandaDesktop", {
  downloadJob: (jobId) => ipcRenderer.invoke("download-job", jobId),
  listPrinters: () => ipcRenderer.invoke("list-printers"),
  getPrinterLiveStatus: () => ipcRenderer.invoke("get-printer-live-status"),
  getLocalAnalytics: (range) => ipcRenderer.invoke("get-local-analytics", range),
  getPrinterConfig: () => ipcRenderer.invoke("get-printer-config"),
  savePrinterConfig: (payload) => ipcRenderer.invoke("save-printer-config", payload),
  retryFailedJob: (jobId) => ipcRenderer.invoke("retry-failed-job", jobId),
  forcePrintJob: (jobId) => ipcRenderer.invoke("force-print-job", jobId),
  cancelJob: (jobId) => ipcRenderer.invoke("cancel-job", jobId),
  cancelCurrentPrintJob: (jobId) => ipcRenderer.invoke("cancel-current-print-job", jobId),
  openJobFile: (jobId) => ipcRenderer.invoke("open-job-file", jobId),
  getJobPreviewInfo: (jobId) => ipcRenderer.invoke("get-job-preview-info", jobId),
  getJobPreviewContent: (jobId) => ipcRenderer.invoke("get-job-preview-content", jobId),
  apiRequest: (payload) => ipcRenderer.invoke("api-request", payload),
  selectAlarmSound: () => ipcRenderer.invoke("select-alarm-sound"),
  resumeAutoPrintAfterAlarm: () => ipcRenderer.invoke("resume-auto-print-after-alarm"),
  authLogin: (username, password) => ipcRenderer.invoke("auth-login", { username, password }),
  authLogout: () => ipcRenderer.invoke("auth-logout"),
  authGetState: () => ipcRenderer.invoke("auth-get-state"),
  shopGetDetails: (options) => ipcRenderer.invoke("shop-get-details", options)
});
