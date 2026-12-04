import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { desktopRetryEnabled, desktopTakeoverAllowed, desktopRetryCooldownSeconds, watcherHeartbeatTimeoutMs, watcherStalled, parseDesktopRetryLine, applyDesktopRetryEvent, desktopRetryState, setDesktopRetryNotifier } from '../desktop-retry.mjs';
const widget = fs.readFileSync(new URL('../Quota Widget WPF.ps1', import.meta.url), 'utf8');
const watcherScript = fs.readFileSync(new URL('../Desktop Retry Watcher.ps1', import.meta.url), 'utf8');

test('desktop retry stays off unless explicitly enabled on Windows', () => {
  assert.equal(desktopRetryEnabled({}), false);
  assert.equal(desktopRetryEnabled({ desktopRetryAutoClick: false }), false);
  assert.equal(desktopRetryEnabled({ desktopRetryAutoClick: 'yes' }), false);
  // On non-Windows the watcher can never run, whatever the config says.
  const expected = process.platform === 'win32';
  assert.equal(desktopRetryEnabled({ desktopRetryAutoClick: true }), expected);
});

test('auto takeover cannot run while the click-through watcher is on', () => {
  assert.equal(desktopTakeoverAllowed({}), true);
  assert.equal(desktopTakeoverAllowed({ autoTakeoverDesktopTransient: false }), false);
  if (process.platform === 'win32') {
    assert.equal(desktopTakeoverAllowed({ desktopRetryAutoClick: true }), false);
  }
});

test('cooldown is clamped to a sane range', () => {
  assert.equal(desktopRetryCooldownSeconds({}), 8);
  assert.equal(desktopRetryCooldownSeconds({ desktopRetryCooldownSeconds: 1 }), 3);
  assert.equal(desktopRetryCooldownSeconds({ desktopRetryCooldownSeconds: 999 }), 120);
  assert.equal(desktopRetryCooldownSeconds({ desktopRetryCooldownSeconds: 20 }), 20);
});

test('a hung watcher is detected, but an older watcher without heartbeat is never killed', () => {
  assert.equal(watcherHeartbeatTimeoutMs({}), 53000);
  assert.equal(watcherHeartbeatTimeoutMs({ desktopRetryCooldownSeconds: 120 }), 165000);
  assert.equal(watcherHeartbeatTimeoutMs({ desktopRetryCooldownSeconds: 1 }), 48000);
  const now = Date.now();
  assert.equal(watcherStalled({ running: true, lastHeartbeatAt: 0 }, now, 5000), false, 'legacy watcher must survive an in-place update');
  assert.equal(watcherStalled({ running: false, lastHeartbeatAt: 1 }, now, 5), false);
  assert.equal(watcherStalled({ running: true, lastHeartbeatAt: now }, now, 5), false);
  assert.equal(watcherStalled({ running: true, lastHeartbeatAt: now - 6 }, now, 5), true);
});

test('heartbeats and unreadable windows never look like click failures', () => {
  const before = desktopRetryState();
  applyDesktopRetryEvent({ type: 'heartbeat' });
  const afterBeat = desktopRetryState();
  assert.ok(afterBeat.lastHeartbeatAt >= before.lastHeartbeatAt);
  assert.equal(afterBeat.hits, before.hits);
  applyDesktopRetryEvent({ type: 'warning', message: 'window scan failed: Could not open the process token', window: 'svchost' });
  const after = desktopRetryState();
  assert.equal(after.windowSkips, before.windowSkips + 1);
  assert.equal(after.lastError, before.lastError, 'a foreign window is not a watcher failure');
  assert.match(after.lastWarning, /管理员窗口/);
  assert.equal(after.hits, before.hits);
});

test('watcher output lines are parsed defensively', () => {
  const hit = parseDesktopRetryLine('{"type":"hit","at":"2026-10-30T03:37:34.000Z","window":"Codex","proc":"Codex"}');
  assert.equal(hit?.type, 'hit');
  assert.equal(hit?.proc, 'Codex');
  assert.equal(parseDesktopRetryLine('not json'), null);
  assert.equal(parseDesktopRetryLine(''), null);
  assert.equal(parseDesktopRetryLine('{"noType":1}'), null);
});

test('the watcher reports how it clicked, so a mouse fallback is never silent', () => {
  const before = desktopRetryState();
  applyDesktopRetryEvent({ type: 'hit', window: 'Codex', method: 'mouse' });
  assert.equal(desktopRetryState().lastMethod, 'mouse');
  applyDesktopRetryEvent({ type: 'hit', window: 'Codex', method: 'invoke' });
  assert.equal(desktopRetryState().lastMethod, 'invoke');
  assert.equal(desktopRetryState().hits, before.hits + 2);
});

test('skipped clicks (user is using the mouse) are counted, not treated as hits', () => {
  const before = desktopRetryState();
  applyDesktopRetryEvent({ type: 'skipped', reason: 'mouse-in-use' });
  const after = desktopRetryState();
  assert.equal(after.skipped, before.skipped + 1);
  assert.equal(after.hits, before.hits);
  assert.equal(after.lastError, before.lastError);
});

test('recent hit rates show the real workload, not just the cumulative count', () => {
  const before = desktopRetryState();
  for (let i = 0; i < 3; i++) applyDesktopRetryEvent({ type: 'hit', window: 'ChatGPT', method: 'invoke' });
  const after = desktopRetryState();
  assert.ok(after.hits >= before.hits + 3);
  assert.ok(after.hitsLast10Minutes >= 3, `expected at least 3 recent hits, got ${after.hitsLast10Minutes}`);
  assert.ok(after.hitsLast10Minutes <= after.hitsLast60Minutes);
  assert.ok(after.hitsLast60Minutes <= after.hits);
});

test('a non-capacity retry is skipped and reported, never clicked blindly', () => {
  const seen = [];
  setDesktopRetryNotifier(event => seen.push(event));
  const before = desktopRetryState();
  applyDesktopRetryEvent({ type: 'ignored', window: 'ChatGPT', text: '所选模型已不可用，请选择其他模型' });
  const after = desktopRetryState();
  assert.equal(after.ignored, before.ignored + 1);
  assert.equal(after.lastIgnoredWindow, 'ChatGPT');
  assert.match(after.lastIgnoredText, /模型已不可用/);
  assert.ok(after.lastIgnoredAt > 0);
  assert.equal(after.hits, before.hits, 'an ignored button must not count as a retry');
  assert.equal(seen.length, 1);
  assert.match(seen[0].text, /模型已不可用/);
  setDesktopRetryNotifier(null);
  applyDesktopRetryEvent({ type: 'ignored', window: 'ChatGPT', text: 'x' });
  assert.equal(seen.length, 1, 'notifier must not fire after being removed');
});

test('the watcher decides by the error text, and keeps clicking capacity errors without a cap', () => {
  assert.match(watcherScript, /capacityPattern/, 'capacity whitelist missing');
  assert.match(watcherScript, /at capacity/);
  assert.match(watcherScript, /type = 'ignored'/);
  assert.match(watcherScript, /Get-ButtonContext/);
  // Chinese error text must reach the Node parent intact: the watcher has to
  // switch its console to UTF-8 or the parent shows mojibake.
  assert.match(watcherScript, /\[Console\]::OutputEncoding = \[System\.Text\.Encoding\]::UTF8/);
  // The 5-click cap is gone: a genuine capacity retry may be pressed forever.
  assert.doesNotMatch(watcherScript, /stallMaxClicks/);
  assert.doesNotMatch(watcherScript, /stallWindowMs/);
  assert.doesNotMatch(watcherScript, /type = 'stalled'/);
  // The text check must run before any click is performed.
  assert.ok(watcherScript.indexOf('capacityPattern') < watcherScript.indexOf('InvokePattern'));
});

test('one unreadable window cannot abort the whole desktop scan', () => {
  assert.match(watcherScript, /type = 'heartbeat'/, 'no liveness signal for the parent');
  assert.match(watcherScript, /function Emit-Throttled/, 'warnings would flood the parent');
  assert.match(watcherScript, /window scan failed/, 'per-window failure is not reported');
  const loop = watcherScript.slice(watcherScript.indexOf('while (ParentAlive)'));
  const windowLoop = loop.indexOf('foreach ($window in $windows)');
  const perWindowTry = loop.indexOf('try {', windowLoop);
  const buttonScan = loop.indexOf('$window.FindAll', windowLoop);
  assert.ok(windowLoop > -1 && perWindowTry > windowLoop && perWindowTry < buttonScan,
    'window-level try/catch must wrap the button scan');
  assert.ok(!loop.includes("Emit @{ type = 'error'; message = $_.Exception.Message }"),
    'a skipped window must not be emitted as a fatal watcher error');
  assert.match(watcherScript, /try \{ \$name = \$button\.Current\.Name \} catch \{ continue \}/,
    'one bad button must not abort the remaining buttons');
});

test('floating window exposes the retry switch through the same config field', () => {
  const block = widgetRetryBlock();
  assert.match(block, /desktopRetryAutoClick/);
  assert.match(block, /api\/config/);
  assert.match(block, /IsCheckable=\$true/);
  assert.match(block, /Menu\.Items\.Insert/);
  assert.match(block, /Update-RetryMenuItem/);
});

function widgetRetryBlock() {
  const start = widget.indexOf('$script:RetryItem=$null');
  assert.notEqual(start, -1, 'retry menu item missing from the widget');
  const insertAt = widget.indexOf('$Menu.Items.Insert(2,$script:RetryItem)');
  assert.notEqual(insertAt, -1, 'retry item is not inserted into the widget menu');
  const end = widget.indexOf('\n', insertAt);
  return widget.slice(start, end === -1 ? widget.length : end);
}

test('retry menu item reflects the backend state without firing a toggle', { skip: process.platform !== 'win32' }, () => {
  const script = `$ErrorActionPreference='Stop'
Add-Type -AssemblyName PresentationFramework,PresentationCore,WindowsBase
$script:Port=17841
$Menu=New-Object Windows.Controls.ContextMenu
function Get-Status{return [pscustomobject]@{desktopRetry=[pscustomobject]@{enabled=$true}}}
${widgetRetryBlock()}
if(-not $script:RetryItem.IsChecked){throw 'Menu item not checked while enabled'}
if($script:RetryItem.Header -notlike '*已开启*'){throw "Header wrong: $($script:RetryItem.Header)"}
function Get-Status{return [pscustomobject]@{desktopRetry=[pscustomobject]@{enabled=$false}}}
Update-RetryMenuItem
if($script:RetryItem.IsChecked){throw 'Menu item still checked while disabled'}
if($script:RetryItem.Header -notlike '*已关闭*'){throw "Header wrong: $($script:RetryItem.Header)"}
function Get-Status{throw 'backend unreachable'}
Update-RetryMenuItem
if($script:RetryItem.Header -notlike '*已关闭*'){throw 'Header lost state on backend error'}
'PASS'`;
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Sta', '-Command', script], { encoding: 'utf8', windowsHide: true, timeout: 20000 });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  assert.match(result.stdout, /PASS/);
});
