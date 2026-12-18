// Update restart guard.
//
// A managed company PC once ended up with "new files, dead service" after an
// update: scheduleRestart() spawned a bare `powershell.exe` name with
// stdio:'ignore' and no 'error' listener. CreateProcess could not resolve the
// executable, the watchdog never ran, and nothing recorded the failure. The
// server then exited and no process was left to bring it back.
//
// These pure helpers make the restart plan fully absolute and let tests pin
// down the watchdog heartbeat check without launching any Windows process.
import path from 'node:path';

export function buildWatchdogLaunch({
  winDir = 'C:\\Windows',
  stageDir = '',
  installDir = '',
  targetVersion = '',
  port = 17841,
} = {}) {
  const system32 = path.win32.join(winDir || 'C:\\Windows', 'System32');
  const conhost = path.win32.join(system32, 'conhost.exe');
  const powershell = path.win32.join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = path.win32.join(stageDir, 'Update Watchdog.ps1');
  const launcher = path.win32.join(installDir, 'Start Codex Companion.ps1');
  const version = String(targetVersion || '').trim();
  const launchArgs = '-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + launcher + '" -NoBrowser';
  return {
    file: conhost,
    args: [
      '--headless',
      '"' + powershell + '"',
      '-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + script + '"',
      '-InstallDir "' + installDir + '"',
      '-TargetVersion ' + version,
      '-Port ' + String(port),
    ],
    conhost,
    powershell,
    script,
    launcher,
    targetVersion: version,
  };
}

// True only when the watchdog wrote a fresh "watchdog start" line for THIS
// update. Old lines from a previous update must not count as a heartbeat.
export function watchdogStarted(logTextBefore, logTextAfter, targetVersion) {
  const before = String(logTextBefore || '');
  const after = String(logTextAfter || '');
  if (after.length <= before.length) return false;
  if (!after.startsWith(before)) return false; // log rotated or replaced: treat as not confirmed
  const fresh = after.slice(before.length);
  return fresh.includes(`=== watchdog start target=${String(targetVersion || '').trim()}`);
}
