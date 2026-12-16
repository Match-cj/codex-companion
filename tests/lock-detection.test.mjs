import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { applyDesktopRetryEvent, desktopRetryState } from '../desktop-retry.mjs';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const watcherSource = readFileSync(path.join(root, 'Desktop Retry Watcher.ps1'), 'utf8');

test('lock detection is enabled even when caretaker -EnsureVisible is off', () => {
  const lockCheck = watcherSource.indexOf('$lockedNow = Test-SessionLocked');
  const ensureBlock = watcherSource.indexOf('if ($EnsureVisible) {');
  const awakeCall = watcherSource.indexOf('SetThreadExecutionState($ExecutionAwake)');
  assert.ok(lockCheck > 0, 'watcher must check the locked session');
  assert.ok(lockCheck < awakeCall, 'lock check must run before / outside the caretaker-only awake block');
  assert.ok(ensureBlock > lockCheck, 'lock check must not be nested under -EnsureVisible');
  const tail = watcherSource.slice(lockCheck, watcherSource.indexOf('$windows = $null', lockCheck));
  assert.match(tail, /type = 'session'[\s\S]*locked = \$lockedNow/, 'lock transitions must be reported to the parent');
});

test('a LogonUI in another session must not be reported as a local lock', () => {
  const start = watcherSource.indexOf('function Test-SessionLocked');
  const end = watcherSource.indexOf('function Get-WindowHandle', start);
  const fn = watcherSource.slice(start, end);
  assert.match(fn, /\(Get-Process -Id \$PID\)\.SessionId/, 'current session must come from the watcher process');
  assert.match(fn, /Where-Object \{ \$_\.SessionId -eq \$currentSessionId \}/, 'LogonUI must be filtered to this session');
  assert.doesNotMatch(fn, /Get-Process -Name LogonUI[^\n]*\)\s*\{\s*return \$true\s*\}/, 'global LogonUI presence is the false-positive root cause');
});

test('a lock event increments the counter that drives the instant Feishu notice', () => {
  const before = desktopRetryState();
  applyDesktopRetryEvent({ type: 'session', locked: true });
  const during = desktopRetryState();
  assert.equal(during.sessionLocked, true);
  assert.equal(during.lockEvents, before.lockEvents + 1);
  applyDesktopRetryEvent({ type: 'session', locked: false });
  const after = desktopRetryState();
  assert.equal(after.sessionLocked, false);
  assert.equal(after.lockEvents, during.lockEvents, 'unlock must not double count');
});
