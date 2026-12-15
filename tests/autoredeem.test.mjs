import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  AUTO_REDEEM_DEFAULT_VERSION, AUTO_REDEEM_LEAD_MINUTES,
  migrateAutoRedeem, autoRedeemKey, autoRedeemDecision,
} from '../autoredeem.mjs';

const NOW = Date.parse('2026-12-12T12:00:00Z');
const account = (over = {}) => ({
  id: 'a1', reset_count: 2, reset_credits_expires_at: '2026-12-12T12:09:00Z', ...over,
});

test('默认开启迁移：老配置无标记强制打开并打标', () => {
  const m = migrateAutoRedeem({});
  assert.equal(m.resetCreditAutoRedeem, true);
  assert.equal(m.autoRedeemDefaultVersion, AUTO_REDEEM_DEFAULT_VERSION);
});

test('迁移只在首次生效：打标后不再覆盖用户的手动关闭', () => {
  const marked = { autoRedeemDefaultVersion: AUTO_REDEEM_DEFAULT_VERSION, resetCreditAutoRedeem: false };
  assert.deepEqual(migrateAutoRedeem(marked), {});
  assert.deepEqual(migrateAutoRedeem({ autoRedeemDefaultVersion: AUTO_REDEEM_DEFAULT_VERSION }), {});
});

test('提前量默认 10 分钟', () => {
  assert.equal(AUTO_REDEEM_LEAD_MINUTES, 10);
});

test('进入提前窗口才自动用：窗口内 true，窗口外 false', () => {
  // 到期前 9 分钟 → 在 10 分钟窗口内
  assert.equal(autoRedeemDecision(account(), { now: NOW, leadMinutes: 10 }).should, true);
  // 到期前 11 分钟 → 还太早
  const far = account({ reset_credits_expires_at: '2026-12-12T12:11:00Z' });
  assert.equal(autoRedeemDecision(far, { now: NOW, leadMinutes: 10 }).reason, 'too-early');
  // 刚好 10 分钟边界 → 进入窗口
  const edge = account({ reset_credits_expires_at: '2026-12-12T12:10:00Z' });
  assert.equal(autoRedeemDecision(edge, { now: NOW, leadMinutes: 10 }).should, true);
});

test('已过期 / 0 次 / 无到期时间 / 关闭 → 都不自动用', () => {
  assert.equal(autoRedeemDecision(account({ reset_credits_expires_at: '2026-12-12T11:59:00Z' }), { now: NOW }).reason, 'expired');
  assert.equal(autoRedeemDecision(account({ reset_count: 0 }), { now: NOW }).reason, 'no-credit');
  assert.equal(autoRedeemDecision(account({ reset_credits_expires_at: null }), { now: NOW }).reason, 'no-expiry');
  assert.equal(autoRedeemDecision(account(), { now: NOW, enabled: false }).reason, 'disabled');
  assert.equal(autoRedeemDecision(null, { now: NOW }).reason, 'no-account');
});

test('秒级与毫秒级到期时间都识别', () => {
  const sec = account({ reset_credits_expires_at: NOW / 1000 + 540 });
  assert.equal(autoRedeemDecision(sec, { now: NOW, leadMinutes: 10 }).should, true);
  const ms = account({ reset_credits_expires_at: NOW + 540000 });
  assert.equal(autoRedeemDecision(ms, { now: NOW, leadMinutes: 10 }).should, true);
});

test('去重：同一批卡只处理一次，换新到期时间后重新武装', () => {
  const acc = account();
  const key = autoRedeemKey(acc, acc.reset_credits_expires_at);
  assert.equal(autoRedeemDecision(acc, { now: NOW, processed: new Set([key]) }).reason, 'already-processed');
  assert.equal(autoRedeemDecision(acc, { now: NOW, processed: [key] }).reason, 'already-processed');
  assert.equal(autoRedeemDecision(acc, { now: NOW, processed: { [key]: 1 } }).reason, 'already-processed');
  // 官方下发新到期时间（用掉卡之后）→ 新 key → 再次进入窗口可再处理
  const renewed = account({ reset_credits_expires_at: '2026-12-13T12:09:00Z' });
  assert.equal(autoRedeemDecision(renewed, { now: Date.parse('2026-12-13T12:00:00Z'), processed: new Set([key]) }).should, true);
});
