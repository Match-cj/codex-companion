import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { verifyWarmupWindow, isTransientWarmupError, warmupRetryDecision } from '../warmup-verify.mjs';

const nowSec = 1_794_360_000;
const now = nowSec * 1000;
const HOUR = 3600;

test('a natural reset near the request is NOT reported as this warm-up starting a window', () => {
  // 真实事故：14:05 发的预热，窗口其实 14:00 自然开始、19:00 自然重置。
  // before(旧13:59) != after(新19:00)，旧逻辑误报「预热成功·从这次请求开始计时」。
  const before = { primary_resets_at: Math.floor(Date.parse('2026-12-15T13:59:00+08:00') / 1000), primary_window_minutes: 300 };
  const after = { primary_resets_at: Math.floor(Date.parse('2026-12-15T19:00:00+08:00') / 1000), primary_window_minutes: 300 };
  // 请求 14:20 发出，但窗口 14:00 就已自然开始（相差 20 分钟 > 10 分钟容差）。
  const requestAt = Date.parse('2026-12-15T14:20:00+08:00');
  const verdict = verifyWarmupWindow(before, after, { now: requestAt, name: 'test-account' });
  assert.equal(verdict.started, false);
  assert.equal(verdict.reason, 'natural_reset');
  assert.doesNotMatch(verdict.message, /从这次请求开始计时/);
  assert.match(verdict.message, /不是本次请求时间/);

  // 真正这次启动的（窗口开始紧贴 now）仍报成功。
  const realStart = verifyWarmupWindow(
    { primary_resets_at: nowSec - 600, primary_window_minutes: 300 },
    { primary_resets_at: nowSec + 5 * HOUR, primary_window_minutes: 300 },
    { now },
  );
  assert.equal(realStart.started, true);
  assert.equal(realStart.reason, 'window_started');
});

test('warm-up notices use the account remark name, never the raw email (2026-12-21)', () => {
  // 回归：用户给两个号备注了「品牌组/设计二组」，但预热通知又显示成 mrk44444@163.com。
  // 根因：warmupNativeAccount 返回 entry.email 优先，server 用 result.name || name 把它
  // 盖掉了备注名。三处通知 + 源头都必须备注名优先。
  const nu = fs.readFileSync(new URL('../native-usage.mjs', import.meta.url), 'utf8');
  assert.match(nu, /name: publicAccount\?\.display_name \|\| publicAccount\?\.name \|\| entry\.email/);
  const src = fs.readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /result\.name\s*\|\|\s*name/);
  assert.match(src, /const name = accountDisplayName\(account\);\s*\n\s*\/\/ 判定必须用实时额度/);
  // 自动预热循环与手动预热端点都用 accountDisplayName 取名字。
  const nameDecls = src.match(/const name\s*=\s*accountDisplayName\(account\)/g) || [];
  assert.ok(nameDecls.length >= 2, '自动预热和手动预热都要用备注名');
});

test('warm-up cooldown is charged when the request is sent, even if it fails', () => {
  const server = fs.readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');
  const sendIdx = server.indexOf('const result = await warmupNativeAccount(id);');
  const chargeIdx = server.indexOf('lastMap[id] = now;');
  assert.ok(sendIdx > 0 && chargeIdx > 0);
  assert.ok(chargeIdx < sendIdx, 'lastMap 记账必须在发出预热请求之前，失败/at capacity 也要计入 30 分钟冷却');
});

test('a changed reset timestamp means the window really started', () => {
  const before = { primary_resets_at: nowSec - 600, primary_window_minutes: 300 };
  const after = { primary_resets_at: nowSec + 5 * HOUR, primary_window_minutes: 300 };
  const verdict = verifyWarmupWindow(before, after, { now, name: '品牌组' });
  assert.equal(verdict.started, true);
  assert.equal(verdict.reason, 'window_started');
  assert.equal(verdict.startedAt, nowSec);
  assert.equal(verdict.beforeResetAt, before.primary_resets_at);
  assert.equal(verdict.afterResetAt, after.primary_resets_at);
  assert.match(verdict.message, /预热成功/);
  assert.match(verdict.message, /品牌组/);
});

test('full quota with an unchanged stale reset is never reported as success', () => {
  const stale = nowSec + 3 * HOUR;
  const before = { primary_used_percent: 0, primary_resets_at: stale, primary_window_minutes: 300 };
  const verdict = verifyWarmupWindow(before, { ...before }, { now, name: '品牌组' });
  assert.equal(verdict.started, false);
  assert.equal(verdict.reason, 'window_unchanged');
  assert.match(verdict.message, /没有从现在开始/);
  assert.match(verdict.message, /没有白白提前重置/);
  assert.match(verdict.message, /预热日志/);
});

test('stale or unreadable usage is reported honestly', () => {
  const before = { primary_resets_at: 0 };
  const unreadable = verifyWarmupWindow(before, { primary_resets_at: 0 }, { now });
  assert.equal(unreadable.started, false);
  assert.equal(unreadable.reason, 'usage_unreadable');
  assert.match(unreadable.message, /不会假装成功/);
  const old = { primary_resets_at: nowSec - 3600, primary_window_minutes: 300 };
  const stale = verifyWarmupWindow(before, old, { now });
  assert.equal(stale.reason, 'usage_stale');
  assert.match(stale.message, /旧额度/);
});

test('transient network errors get a friendlier hint', () => {
  assert.equal(isTransientWarmupError(Error('fetch failed')), true);
  assert.equal(isTransientWarmupError(Error('预热请求超时')), true);
  assert.equal(isTransientWarmupError(Error('ECONNRESET')), true);
  assert.equal(isTransientWarmupError(Error('账号凭据不完整，无法预热。')), false);
});

test('model-at-capacity is a transient error (safe to retry a throwaway warmup)', () => {
  assert.equal(isTransientWarmupError(Error('操作没有完成：Selected model is at capacity. Please try a different model.')), true);
  assert.equal(isTransientWarmupError(Error('模型繁忙')), true);
  assert.equal(isTransientWarmupError(Error('429 too many requests')), true);
});

test('warmup retries transient failures with growing delay, stops at cap', () => {
  const busy = Error('Selected model is at capacity');
  const first = warmupRetryDecision(busy, { attempt: 1 });
  assert.equal(first.retry, true);
  assert.equal(first.attempt, 2);
  assert.equal(first.delayMs, 2500);
  const second = warmupRetryDecision(busy, { attempt: 2 });
  assert.equal(second.retry, true);
  assert.equal(second.delayMs, 5000);
  const third = warmupRetryDecision(busy, { attempt: 3 });
  assert.equal(third.retry, false, '第三次失败后不再重试');
  assert.equal(third.delayMs, 0);
});

test('permanent warmup errors are never retried', () => {
  const permanent = Error('这个账号的周额度已经耗尽，不能预热。');
  assert.equal(warmupRetryDecision(permanent, { attempt: 1 }).retry, false);
});
