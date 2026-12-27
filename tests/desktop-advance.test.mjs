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
  // 切号推进与额度恢复续跑共用同一个 wakeThreadId，保证冷却和队列去重对齐。
  assert.match(server, /const canonical = canonicalCodexThreadId\(config\.lastActiveThreadId\) \|\| '';\s*const result = await foregroundAdvanceThread\(\{[\s\S]{0,220}wakeThreadId: canonical/);
});

test('deep-link wakes the exact thread before foreground send, no title gate', () => {
  const mjs = fs.readFileSync(new URL('../desktop-advance.mjs', import.meta.url), 'utf8');
  // wakeThreadId is threaded through both helpers and passed to the script.
  assert.match(mjs, /export async function foregroundAdvanceThread\(\{[\s\S]{0,300}wakeThreadId = ''/);
  assert.match(mjs, /run\(\{[^}]*wakeThreadId/);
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

// 2026-12-20: 前台发送全局串行锁。三个触发路径互不相锁，19:12 实测两个脚本
// 同时抢同一个 Codex 输入框，一个写一个点导致话术残留。这里验证队列严格串行。
test('foreground sends are serialized through one global queue', async () => {
  const { enqueueForegroundForTest } = mod;
  const order = [];
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const first = enqueueForegroundForTest(async () => {
    order.push('first:start');
    await sleep(25);
    order.push('first:end');
  });
  const second = enqueueForegroundForTest(async () => {
    order.push('second:start');
    order.push('second:end');
  });
  await Promise.all([first, second]);
  assert.deepEqual(order, ['first:start', 'first:end', 'second:start', 'second:end']);
});

test('a rejected foreground task does not jam the queue', async () => {
  const { enqueueForegroundForTest } = mod;
  const order = [];
  const bad = enqueueForegroundForTest(async () => { order.push('bad'); throw new Error('boom'); });
  const good = enqueueForegroundForTest(async () => { order.push('good'); });
  await Promise.allSettled([bad, good]);
  assert.deepEqual(order, ['bad', 'good']);
});

test('runAdvance goes through the serialized queue, and script rolls back unsent prompt', () => {
  const mjs = fs.readFileSync(new URL('../desktop-advance.mjs', import.meta.url), 'utf8');
  assert.match(mjs, /let foregroundQueue = Promise\.resolve\(\)/);
  assert.match(mjs, /function enqueueForeground\(task\)/);
  assert.match(mjs, /export function runAdvance\(args = \{\}\) \{[\s\S]{0,260}return enqueueForeground\(async \(\) => \{/);
  assert.match(mjs, /foregroundQueue = run\.catch/);

  const ps1 = fs.readFileSync(new URL('../Desktop Advance.ps1', import.meta.url), 'utf8');
  // Rollback only when verification is 'unknown' and composer still holds exactly our prompt.
  assert.match(ps1, /\$verified -eq 'unknown' -and \$after -ceq \$prompt/);
  assert.match(ps1, /\$vpObj\.SetValue\(''\)/);
});

// 2026-12-24: Codex now hides/disables the Send button while the composer is
// empty, so waiting for Send before typing timed out after an account switch.
test('foreground send stages the prompt before waiting for the Send button and rolls back on timeout', () => {
  const ps1 = fs.readFileSync(new URL('../Desktop Advance.ps1', import.meta.url), 'utf8');
  const bytes = fs.readFileSync(new URL('../Desktop Advance.ps1', import.meta.url));
  assert.equal(bytes.some(b => b > 127), false, 'Desktop Advance.ps1 must stay pure ASCII for PS 5.1');
  assert.match(ps1, /\$staged = \$false\s*\n\$beforeText = ''/);
  assert.match(ps1, /if \(-not \$best -and \$Mode -eq 'advance' -and -not \$staged\)/);
  assert.match(ps1, /stage = 'staged-before-send'/);
  assert.match(ps1, /\$vpObj\.SetValue\(\$beforeText\)/);
  // Stage must happen before the composer-wait branch, not after.
  const stagedAt = ps1.indexOf("stage = 'staged-before-send'");
  const waitAt = ps1.indexOf("stage = 'composer'");
  assert.ok(stagedAt > 0 && waitAt > stagedAt);
});

// 2026-12-27: 换号前台推进与额度恢复续跑在同一轮 15s 巡检里并发触发，
// 两条路径曾双双通过 advanceDue、排进串行队列连发同一句「继续推进项目」。
// 验收标准：同一对话并发调用只真正发送一次；失败释放冷却以便下轮重试。
test('concurrent foreground advances on one thread send only once', async () => {
  const { foregroundAdvanceThread } = mod;
  mod.resetAdvanceState();
  let sends = 0;
  const slowRunner = async () => {
    sends++;
    await new Promise(r => setTimeout(r, 20));
    return { ok: true, event: { type: 'result', success: true, verified: 'sent' } };
  };
  const args = { config: {}, threadKey: '01a28286-thread', prompt: '继续推进项目', desktopOpen: true, run: slowRunner };
  const [a, b] = await Promise.all([foregroundAdvanceThread(args), foregroundAdvanceThread(args)]);
  assert.equal(sends, 1);
  assert.equal(a.ok, true);
  assert.equal(b.ok, false);
  assert.equal(b.skipped, 'cooldown');
});

test('failed foreground advance releases the claimed cooldown', async () => {
  const { foregroundAdvanceThread } = mod;
  mod.resetAdvanceState();
  let sends = 0;
  const failing = async () => { sends++; return { ok: false, skipped: 'desktop-busy' }; };
  const succeeding = async () => { sends++; return { ok: true, event: { type: 'result', success: true, verified: 'sent' } }; };
  const base = { config: {}, threadKey: 'thread-recover', prompt: '继续推进项目', desktopOpen: true };
  const first = await foregroundAdvanceThread({ ...base, run: failing });
  assert.equal(first.ok, false);
  assert.equal(mod.advanceDue('thread-recover'), true);
  const second = await foregroundAdvanceThread({ ...base, run: succeeding });
  assert.equal(second.ok, true);
  assert.equal(sends, 2);
});

test('queue dedupes an identical prompt for the same target but allows other threads', () => {
  const { foregroundQueueKey, runAdvance } = mod;
  assert.equal(foregroundQueueKey({ prompt: 'p', wakeThreadId: 't1' }), foregroundQueueKey({ prompt: 'p', wakeThreadId: 't1' }));
  assert.notEqual(foregroundQueueKey({ prompt: 'p', wakeThreadId: 't1' }), foregroundQueueKey({ prompt: 'p', wakeThreadId: 't2' }));
  assert.notEqual(foregroundQueueKey({ prompt: 'p1', wakeThreadId: 't1' }), foregroundQueueKey({ prompt: 'p2', wakeThreadId: 't1' }));
  const mjs = fs.readFileSync(new URL('../desktop-advance.mjs', import.meta.url), 'utf8');
  assert.match(mjs, /pendingSends\.has\(key\)/);
  assert.match(mjs, /export function runAdvance/);
});
