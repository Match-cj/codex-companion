// Desktop retry watcher: presses the Codex client's own retry button when the
// upstream model reports "at capacity". The watcher only ever touches a button
// named Retry inside the Codex/ChatGPT desktop window, so the conversation,
// model and context stay exactly where the user left them.
//
// Pure helpers live here so the behaviour can be tested without Windows UI
// automation; only start/stop spawns the PowerShell watcher.
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const sourceDir = path.dirname(fileURLToPath(import.meta.url));
const watcherScriptPath = path.join(sourceDir, 'Desktop Retry Watcher.ps1');
const WATCHED_PROCESS_PATTERN = 'codex|chatgpt|openai';
const RESTART_DELAY_MS = 10000;

const state = {
  supported: process.platform === 'win32',
  enabled: false,
  running: false,
  startedAt: 0,
  hits: 0,
  lastHitAt: 0,
  lastWindow: '',
  lastMethod: '',
  lastWindowState: '',
  skipped: 0,
  ignored: 0,
  lastIgnoredAt: 0,
  lastIgnoredWindow: '',
  lastIgnoredText: '',
  lastError: '',
  lastHeartbeatAt: 0,
  restarts: 0,
  lastRestartAt: 0,
  watchdogKills: 0,
  windowSkips: 0,
  lastWarning: '',
};

// Timestamps of recent clicks so the dashboard can show the real workload
// ("how many retries happened in the last 10 minutes") instead of only a
// cumulative number since process start.
const hitTimes = [];
let stallNotifier = null;
let lastIgnoredNotifiedAt = 0;

export function setDesktopRetryNotifier(fn) {
  stallNotifier = typeof fn === 'function' ? fn : null;
}

function recordHit() {
  const now = Date.now();
  hitTimes.push(now);
  if (hitTimes.length > 1000) hitTimes.splice(0, hitTimes.length - 1000);
}

function recentHits(withinMs) {
  const now = Date.now();
  let count = 0;
  for (let i = hitTimes.length - 1; i >= 0; i--) {
    if (now - hitTimes[i] > withinMs) break;
    count++;
  }
  return count;
}

let child = null;
let restartTimer = null;
let watchdogTimer = null;
let currentConfig = {};

export function desktopRetrySupported() {
  return process.platform === 'win32';
}

export function desktopRetryEnabled(config = {}) {
  return desktopRetrySupported() && config.desktopRetryAutoClick === true;
}

// Auto takeover closes the desktop client and resumes the thread in the
// background. It must never run at the same time as the click-through watcher:
// the watcher exists precisely to keep the turn inside the desktop client.
export function desktopTakeoverAllowed(config = {}) {
  if (config.autoTakeoverDesktopTransient === false) return false;
  return !desktopRetryEnabled(config);
}

export function desktopRetryCooldownSeconds(config = {}) {
  const value = Number(config.desktopRetryCooldownSeconds);
  if (!Number.isFinite(value)) return 8;
  return Math.min(120, Math.max(3, Math.round(value)));
}

// A poll can sleep for the full cooldown after a click, so the heartbeat
// deadline must include it plus a generous margin for slow UI Automation.
export function watcherHeartbeatTimeoutMs(config = {}) {
  return Math.max(45000, desktopRetryCooldownSeconds(config) * 1000 + 45000);
}

export function watcherStalled(snapshot = {}, now = Date.now(), timeoutMs = 60000) {
  if (!snapshot.running) return false;
  const last = Number(snapshot.lastHeartbeatAt || 0);
  // A watcher from an older build sends no heartbeat. Never kill it just
  // because the upgraded parent expects one: that would start a restart loop
  // on every in-place update, before the new watcher is even running.
  if (!(last > 0)) return false;
  return now - last > timeoutMs;
}

export function parseDesktopRetryLine(line) {
  const text = String(line || '').trim();
  if (!text.startsWith('{')) return null;
  let payload;
  try { payload = JSON.parse(text); } catch { return null; }
  if (!payload || typeof payload.type !== 'string') return null;
  return payload;
}

export function desktopRetryState() {
  return {
    ...state,
    hitsLast10Minutes: recentHits(600000),
    hitsLast60Minutes: recentHits(3600000),
  };
}

export function applyDesktopRetryEvent(payload) {
  if (!payload) return desktopRetryState();
  if (payload.type === 'heartbeat') {
    state.lastHeartbeatAt = Date.now();
    return desktopRetryState();
  }
  // An unreadable foreign/elevated window is expected on Windows. It is a
  // warning, not a failure: count it, but never overwrite the real lastError.
  if (payload.type === 'warning') {
    const raw = String(payload.message || '');
    state.windowSkips += 1;
    state.lastWarning = /process token/i.test(raw)
      ? '无法读取某个系统或管理员窗口，已跳过（不影响其它窗口）'
      : raw.slice(0, 200);
    return desktopRetryState();
  }
  if (payload.type === 'hit') {
    state.hits += 1;
    state.lastHitAt = Date.now();
    state.lastWindow = String(payload.window || '').slice(0, 80);
    state.lastMethod = String(payload.method || '').slice(0, 20);
    state.lastWindowState = String(payload.windowState || '').slice(0, 20);
    recordHit();
    return;
  }
  // "ignored" means a retry button was found but its error is not a capacity
  // problem (a retired model, a broken request...), so pressing it cannot
  // help. The watcher left it alone and tells the user once in a while.
  if (payload.type === 'ignored') {
    state.ignored += 1;
    state.lastIgnoredAt = Date.now();
    state.lastIgnoredWindow = String(payload.window || '').slice(0, 80);
    state.lastIgnoredText = String(payload.text || '').slice(0, 160);
    const now = Date.now();
    if (stallNotifier && now - lastIgnoredNotifiedAt > 600000) {
      lastIgnoredNotifiedAt = now;
      try { stallNotifier({ window: state.lastIgnoredWindow, text: state.lastIgnoredText }); } catch { }
    }
    return;
  }
  // "mouse" means the button refused UI Automation, so the pointer had to be
  // used (and restored). Worth showing: it is the only case that can disturb
  // the user, and it tells us the client changed its UI.
  if (payload.type === 'skipped') {
    state.skipped += 1;
    return;
  }
  if (payload.type === 'error') state.lastError = String(payload.message || '').slice(0, 200);
  return desktopRetryState();
}

// A single unref'd timer watches the child for us. It deliberately never
// changes the user's switch: it only recycles a watcher that stopped reporting.
function ensureWatchdog() {
  if (watchdogTimer) return;
  watchdogTimer = setInterval(() => {
    if (!child || !state.enabled) return;
    if (!watcherStalled(desktopRetryState(), Date.now(), watcherHeartbeatTimeoutMs(currentConfig))) return;
    state.watchdogKills += 1;
    try { child.kill(); } catch { }
  }, 5000);
  watchdogTimer.unref?.();
}

export function startDesktopRetryWatcher(config = {}) {
  if (!desktopRetryEnabled(config)) return desktopRetryState();
  if (child) return desktopRetryState();
  state.enabled = true;
  state.lastError = '';
  state.lastHeartbeatAt = 0;
  currentConfig = config;
  try {
    const parentStartTime = new Date(Date.now() - Math.round(process.uptime() * 1000)).toISOString();
    child = spawn('powershell.exe', [
      '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', watcherScriptPath,
      '-ParentPid', String(process.pid),
      '-ParentStartTime', parentStartTime,
      '-CooldownSeconds', String(desktopRetryCooldownSeconds(config)),
      '-ProcessPattern', WATCHED_PROCESS_PATTERN,
    ], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  } catch (error) {
    state.lastError = String(error?.message || error).slice(0, 200);
    child = null;
    return desktopRetryState();
  }
  state.running = true;
  state.startedAt = Date.now();
  ensureWatchdog();
  let buffer = '';
  child.stdout.on('data', chunk => {
    buffer += chunk.toString('utf8');
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() || '';
    for (const line of lines) applyDesktopRetryEvent(parseDesktopRetryLine(line));
  });
  child.stderr.on('data', chunk => {
    const text = String(chunk).trim();
    if (text) state.lastError = text.slice(0, 200);
  });
  child.on('exit', () => {
    child = null;
    state.running = false;
    state.lastHeartbeatAt = 0;
    if (!state.enabled) return;
    state.restarts += 1;
    state.lastRestartAt = Date.now();
    clearTimeout(restartTimer);
    restartTimer = setTimeout(() => {
      restartTimer = null;
      if (state.enabled && !child) startDesktopRetryWatcher(config);
    }, RESTART_DELAY_MS);
    restartTimer.unref?.();
  });
  child.on('error', error => { state.lastError = String(error?.message || error).slice(0, 200); });
  return desktopRetryState();
}

export function stopDesktopRetryWatcher() {
  state.enabled = false;
  clearTimeout(restartTimer);
  restartTimer = null;
  if (!child) { state.running = false; return desktopRetryState(); }
  try { child.kill(); } catch {}
  child = null;
  state.running = false;
  return desktopRetryState();
}

// Called whenever the config changes: start, stop or restart the watcher so it
// always matches what the user selected.
export function syncDesktopRetryWatcher(config = {}) {
  const wanted = desktopRetryEnabled(config);
  state.enabled = wanted;
  if (!wanted) { stopDesktopRetryWatcher(); return desktopRetryState(); }
  const cooldown = desktopRetryCooldownSeconds(config);
  // The cooldown is passed on start, so a change needs a fresh watcher.
  if (child && state.lastCooldown !== cooldown) stopDesktopRetryWatcher();
  state.lastCooldown = cooldown;
  return startDesktopRetryWatcher(config);
}
