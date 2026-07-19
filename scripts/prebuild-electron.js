const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const OUTPUT_DIR = path.resolve(__dirname, '..', 'release');
const WIN_UNPACKED_DIR = path.join(OUTPUT_DIR, 'win-unpacked');

function run(command, args) {
  return spawnSync(command, args, {
    stdio: 'inherit',
    windowsHide: true,
  });
}

function sleep(ms) {
  const sab = new SharedArrayBuffer(4);
  const int32 = new Int32Array(sab);
  Atomics.wait(int32, 0, 0, ms);
}

function stopLockedProcesses() {
  if (process.platform !== 'win32') {
    return;
  }

  const escapedPath = WIN_UNPACKED_DIR.replace(/\\/g, '\\\\');
  const psScript = [
    "$ErrorActionPreference = 'SilentlyContinue'",
    `$target = '${escapedPath}\\\\*'`,
    "Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -like $target } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }",
  ].join('\n');

  const result = run('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', psScript]);
  if (result.status !== 0) {
    console.warn('Warning: could not stop all running win-unpacked processes. Continuing build cleanup.');
  }
}

function clearOutputWithRetry(maxAttempts = 6) {
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      fs.rmSync(WIN_UNPACKED_DIR, { recursive: true, force: true });
      return;
    } catch (error) {
      if (attempt === maxAttempts) {
        throw error;
      }
      const retriable = error && (error.code === 'EPERM' || error.code === 'EBUSY');
      if (!retriable) {
        throw error;
      }
      sleep(500 * attempt);
    }
  }
}

stopLockedProcesses();
clearOutputWithRetry();
console.log('Prebuild cleanup finished.');