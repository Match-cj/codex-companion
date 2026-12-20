import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const mod = await import('../desktop-advance.mjs');

const {
  shouldForegroundAdvance, advanceDue, markAdvanced, resetAdvanceState,
  parseAdvanceEvent, advanceSucceeded, advanceFailureReason,
} = mod;

test('foreground advance needs an open desktop and a non-empty prompt', () => {
  assert.equal(shouldForegroundAdvance({ desktopOpen: false, prompt: 'go' }).should, false);
  assert.equal(shouldForegroundAdvance({ desktopOpen: false, prompt: 'go' }).reason, 'desktop-closed');
  assert.equal(shouldForegroundAdvance({ desktopOpen: true, prompt: '  ' }).should, false);
  assert.equal(shouldForegroundAdvance({ desktopOpen: true, prompt: 'go' }).reason, 'ok');
});

test('foreground advance respects explicit disable', () => {
  const r = shouldForegroundAdvance({ config: { desktopAdvanceEnabled: false }, desktopOpen: true, prompt: 'go' });
  assert.equal(r.should, false);
  assert.equal(r.reason, 'disabled');
});

test('cooldown suppresses duplicate advances on the same thread', () => {
  resetAdvanceState();
  const now = 1_000_000;
  assert.equal(advanceDue('thread-A', now), true);
  markAdvanced('thread-A', now);
  assert.equal(advanceDue('thread-A', now + 1000), false);
  assert.equal(advanceDue('thread-A', now + 91_000), true);
  // Different thread is independent.
  assert.equal(advanceDue('thread-B', now + 1000), true);
});

test('parseAdvanceEvent tolerates garbage and non-JSON lines', () => {
  assert.equal(parseAdvanceEvent(''), null);
  assert.equal(parseAdvanceEvent('not json'), null);
  assert.deepEqual(parseAdvanceEvent('{"type":"ready"}'), { type: 'ready' });
});

test('advanceSucceeded requires a result with cleared/sent verification', () => {
  assert.equal(advanceSucceeded({ type: 'result', success: true, verified: 'sent' }), true);
  assert.equal(advanceSucceeded({ type: 'result', success: true, verified: 'cleared' }), true);
  assert.equal(advanceSucceeded({ type: 'result', success: true, verified: 'unknown' }), false);
  assert.equal(advanceSucceeded({ type: 'result', success: false }), false);
  assert.equal(advanceSucceeded({ type: 'error', message: 'x' }), false);
  assert.equal(advanceSucceeded(null), false);
});

test('advanceFailureReason surfaces script errors', () => {
  assert.equal(advanceFailureReason({ type: 'error', message: 'empty prompt' }), 'empty prompt');
  assert.equal(advanceFailureReason(null), 'no-result');
  assert.equal(advanceFailureReason({ type: 'result', success: true, verified: 'sent' }), '');
});

test('server wires foreground advance into caretaker quota switch', () => {
  const server = fs.readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');
  assert.match(server, /import \{ foregroundAdvanceThread \} from '\.\/desktop-advance\.mjs'/);
  assert.match(server, /caretakerFrontAdvance: true/);
  assert.match(server, /async function advanceCaretakerInForeground/);
  // The old background continuation after a quota switch must be gone.
  const quotaSwitchBlock = server.slice(
    server.indexOf('async function checkCaretakerQuota'),
    server.indexOf('async function checkAutoRedeemCredits'),
  );
  assert.match(quotaSwitchBlock, /advanceCaretakerInForeground\(\)/);
  assert.doesNotMatch(quotaSwitchBlock, /continueThreadFromFeishu\(lastId/);
});

test('deep-link wakes the exact thread before foreground send, no title gate', () => {
  const mjs = fs.readFileSync(new URL('../desktop-advance.mjs', import.meta.url), 'utf8');
  // wakeThreadId is threaded through both helpers and passed to the script.
  assert.match(mjs, /export async function foregroundAdvanceThread\(\{[\s\S]{0,300}wakeThreadId = ''/);
  assert.match(mjs, /runAdvance\(\{[^}]*wakeThreadId/);
  assert.match(mjs, /'-WakeThreadId', String\(wakeThreadId\)/);

  const ps1 = fs.readFileSync(new URL('../Desktop Advance.ps1', import.meta.url), 'utf8');
  assert.match(ps1, /\[string\]\$WakeThreadId = ''/);
  // Wakes the exact conversation via the client's own deep link.
  assert.match(ps1, /Start-Process "codex:\/\/threads\/\$WakeThreadId"/);
  // Deep-link mode skips title matching (client title is constant "ChatGPT").
  assert.match(ps1, /\$TargetTitle -and -not \$WakeThreadId/);
  // Title match is a preference, not a hard gate when a single window exists.
  assert.match(ps1, /\$candidates\.Count -gt 1/);
});
