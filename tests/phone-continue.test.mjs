import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  PHONE_FOREGROUND_PROMPT, isPhoneContinueSignal, phoneForegroundDecision,
  migratePhoneContinueForeground, PHONE_FOREGROUND_DEFAULT_VERSION,
} from '../phone-continue.mjs';

test('plain continue phrases are foreground signals', () => {
  for (const text of ['继续', 'ok', 'OK', '好的', '嗯', 'go', '继续往下推进', '继续。', ' ok ']) {
    assert.equal(isPhoneContinueSignal([{ type: 'text', text }]), true, `text=${text}`);
  }
});

test('real instructions are NOT continue signals', () => {
  for (const text of ['把第三段改成红色', '继续做，但先修 bug', '看看这个截图', '为什么会失败？']) {
    assert.equal(isPhoneContinueSignal([{ type: 'text', text }]), false, `text=${text}`);
  }
});

test('image / non-text content is never a continue signal', () => {
  assert.equal(isPhoneContinueSignal([{ type: 'localImage', path: 'x.png' }]), false);
  assert.equal(isPhoneContinueSignal([{ type: 'text', text: '继续' }, { type: 'localImage', path: 'x.png' }]), false);
  assert.equal(isPhoneContinueSignal([]), false);
});

test('foreground decision respects the switch and content type', () => {
  assert.deepEqual(phoneForegroundDecision({ enabled: true, isContinueSignal: true }), { foreground: true, reason: 'ok' });
  assert.deepEqual(phoneForegroundDecision({ enabled: false, isContinueSignal: true }), { foreground: false, reason: 'disabled' });
  assert.deepEqual(phoneForegroundDecision({ enabled: true, isContinueSignal: false }), { foreground: false, reason: 'has-real-content' });
});

test('foreground prompt is a closed advance instruction', () => {
  assert.match(PHONE_FOREGROUND_PROMPT, /继续往下推进/);
  assert.doesNotMatch(PHONE_FOREGROUND_PROMPT, /接下来做什么\？$/m);
});

test('migration turns the default on for old configs but respects an explicit off', () => {
  const fresh = migratePhoneContinueForeground({});
  assert.equal(fresh.phoneContinueForegroundEnabled, true);
  assert.equal(fresh.phoneContinueForegroundDefaultVersion, PHONE_FOREGROUND_DEFAULT_VERSION);
  // An explicit off is a user choice, never overridden by the default migration.
  const off = migratePhoneContinueForeground({ phoneContinueForegroundEnabled: false });
  assert.equal(off.phoneContinueForegroundEnabled, false);
  // Already-migrated configs are left alone so manual toggles persist.
  assert.deepEqual(migratePhoneContinueForeground({
    phoneContinueForegroundDefaultVersion: PHONE_FOREGROUND_DEFAULT_VERSION,
    phoneContinueForegroundEnabled: false,
  }), {});
});

test('server wires phone-continue into both feishu entry points', () => {
  const server = fs.readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');
  assert.match(server, /import \{ isPhoneContinueSignal, phoneForegroundDecision, PHONE_FOREGROUND_PROMPT, migratePhoneContinueForeground \} from '\.\/phone-continue\.mjs'/);
  assert.match(server, /phoneContinueForegroundEnabled: true/);
  assert.match(server, /phoneContinueForegroundDefaultVersion: 0/);
  assert.match(server, /migratePhoneContinueForeground\(storedConfig\)/);
  assert.match(server, /async function continueFromPhone/);
  // Both the OK-reaction path and the plain-text path call the helper before the backend chain.
  assert.match(server, /const phoneTask = await continueFromPhone/);
  assert.match(server, /phoneTask \|\| await continueThreadFromFeishu/);
});

test('Desktop Advance.ps1 locates the send button relative to the composer, not fixed Y', () => {
  const ps = fs.readFileSync(new URL('../Desktop Advance.ps1', import.meta.url), 'utf8');
  assert.doesNotMatch(ps, /\$r\.Y -ge 560 -and \$r\.Y -le 640/);
  assert.match(ps, /\$edit\.Current\.BoundingRectangle/);
  assert.match(ps, /\$isSend = \(\$bn -eq \$sendName -or \$bn -eq 'Send'\)/);
  // An explicit TargetTitle that cannot be found must fail instead of sending to the wrong window.
  assert.match(ps, /target window not open: \$TargetTitle/);
});
