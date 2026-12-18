import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { observeEarlyQuotaReset } from '../quota-reset.mjs';
import { weeklyQuotaExhausted } from '../quota-facts.mjs';
import { notificationEnabled, resetReminderLeads, nextResetReminder, nextWasteReminder, parseExpirySeconds, planExpiryStale } from '../notification-settings.mjs';
import { classifyQuotaFailure, networkNoticeDecision } from '../network-health.mjs';

const now = 1800000000;
test('early reset uses previous deadline, not rolled new deadline, and deduplicates persisted snapshots', () => {
  const state = {};
  assert.equal(observeEarlyQuotaReset(state, 'account:week', { used: 34, resetAt: now + 86400, observedAt: now }), false);
  const restarted = JSON.parse(JSON.stringify(state));
  assert.equal(observeEarlyQuotaReset(restarted, 'account:week', { used: 0, resetAt: now + 604800, observedAt: now + 300 }), true);
  assert.equal(observeEarlyQuotaReset(restarted, 'account:week', { used: 0, resetAt: now + 604800, observedAt: now + 600 }), false);
  assert.equal(observeEarlyQuotaReset(restarted, 'account:week', { used: 80, resetAt: now + 86400, observedAt: now - 1 }), false);
  assert.equal(restarted['account:week'].used, 0);
});
test('scheduled reset and near-deadline readings never produce full-reset alerts', () => {
  for (const offset of [30, 60, 61, 300]) {
    const state = {};
    observeEarlyQuotaReset(state, 'week', { used: 80, resetAt: now + offset, observedAt: now });
    assert.equal(observeEarlyQuotaReset(state, 'week', { used: 0, resetAt: now + 604800, observedAt: now + offset }), false);
  }
  const state = { week: { used: 30, resetAt: now + 30, observedAt: now - 1 } };
  assert.equal(observeEarlyQuotaReset(state, 'week', { used: 0, resetAt: now + 604800, observedAt: now }), false);
});
test('first full snapshot, legacy baseline, missing deadline and partial recovery stay silent', () => {
  assert.equal(observeEarlyQuotaReset({}, 'week', { used: 0, resetAt: now + 86400, observedAt: now }), false);
  assert.equal(observeEarlyQuotaReset({ week: 30 }, 'week', { used: 0, resetAt: now + 86400, observedAt: now }), false);
  assert.equal(observeEarlyQuotaReset({ week: { used: 20, resetAt: null, observedAt: now - 10 } }, 'week', { used: 0, observedAt: now }), false);
  assert.equal(observeEarlyQuotaReset({ week: { used: 60, resetAt: now + 86400, observedAt: now - 10 } }, 'week', { used: 5, observedAt: now }), false);
});

function notifier() {
  const source = fs.readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');
  let clock = now;
  class FakeDate extends Date { static now() { return clock * 1000; } }
  const c = { Date: FakeDate, Map, accounts: [], config: { resetReminderMinutes: 15 }, quotaNotifierState: new Map(), subscriptionNotifierState: new Map(), planExpiryNotifierState: new Map(),
    observeEarlyQuotaReset, weeklyQuotaExhausted, notificationEnabled, resetReminderLeads, nextResetReminder, nextWasteReminder, parseExpirySeconds, planExpiryStale, maybeRefreshStalePlanExpiry: () => {}, accountDisplayName: account => account?.display_name || account?.name || '账号', notices: [], saveConfig: async () => {}, sentQuotaNoticeToday: () => false, dashboardLink: () => '',
    quotaLabel: minutes => minutes === 10080 ? '周额度' : '5 小时额度', notify: async text => { c.notices.push(text); return { ok: true }; },
    // applyNativeUsageMap now also feeds the network-health state machine.
    classifyQuotaFailure, networkNoticeDecision, probeNetwork: async () => ({ state: 'upstream', label: '', hint: '', proxy: '' }),
    setTimeout: () => ({ unref() {} }), console: { error() {}, warn() {}, log() {} } };
  vm.createContext(c);
  c.syncNativePublicMetadata=async()=>{};
  vm.runInContext(source.slice(source.indexOf('const resetReminderTimers = new Map()'),source.indexOf('const tasks = new Map()')),c);
  vm.runInContext(source.slice(source.indexOf('function withoutLegacyQuotaWindows('),source.indexOf('async function refreshAccounts(')),c);
  vm.runInContext(source.slice(source.indexOf('async function checkQuotaNotices('), source.indexOf('function activeQuotaSnapshot(')), c);
  c.tick = value => { clock = value; };
  c.account = (id, used, resetAt, extra = {}) => ({ id, name: '测试账号', usage: { primary_used_percent: used, primary_window_minutes: 10080, primary_resets_at: resetAt, observed_at: clock, ...extra } });
  // 和截图一致的账号：5 小时额度窗口 300 分钟，周额度可单独配置见底/重置时间。
  c.fullAccount = (id, { primaryUsed = 50, primaryReset = 600, weeklyUsed = 100, weeklyReset = 2 * 86400 } = {}) => ({
    id, name: '设计二组',
    usage: {
      primary_used_percent: primaryUsed, primary_window_minutes: 300, primary_resets_at: now + primaryReset,
      secondary_used_percent: weeklyUsed, secondary_window_minutes: 10080, secondary_resets_at: now + weeklyReset,
      observed_at: now,
    },
  });
  return c;
}
test('notifier coalesces early resets and ignores cached/error snapshots', async () => {
  const c = notifier();
  c.accounts = [c.account('A', 40, now + 86400), c.account('B', 60, now + 86400)];
  await c.checkQuotaNotices();
  c.tick(now + 300);
  c.accounts = [c.account('A', 0, now + 604800, { cached: true }), c.account('B', 0, now + 604800, { error: 'temporary failure' })];
  await c.checkQuotaNotices();
  assert.equal(c.notices.length, 0);
  c.accounts = [c.account('A', 0, now + 604800), c.account('B', 0, now + 604800)];
  await c.checkQuotaNotices();
  assert.equal(c.notices.length, 1);
  assert.match(c.notices[0], /提前恢复至 100%/);
  assert.equal((c.notices[0].match(/剩余 100%/g) || []).length, 2);
  await c.checkQuotaNotices();
  assert.equal(c.notices.length, 1);
});
test('normal scheduled expiry preserves upcoming reminder only', async () => {
  const c = notifier();
  c.accounts = [c.account('A', 40, now + 600)];
  await c.checkQuotaNotices();
  assert.equal(c.notices.length, 1);
  assert.match(c.notices[0], /即将重置/);
  c.tick(now + 601);
  c.accounts = [c.account('A', 0, now + 604800)];
  await c.checkQuotaNotices();
  assert.equal(c.notices.length, 1);
});

test('weekly quota exhausted suppresses 5-hour reset and waste notices but still reports weekly exhaustion', async () => {
  const c = notifier();
  c.accounts = [c.fullAccount('A')];
  await c.checkQuotaNotices();
  // 5 小时额度这条线：即将重置（15 分钟内）和防浪费（剩 50% > 30%）都不该再报。
  assert.equal(c.notices.some(t => /即将重置/.test(t) && /5 小时额度/.test(t)), false);
  assert.equal(c.notices.some(t => /快重置了/.test(t)), false);
  // 周额度见底本身是事实，照常报——用户正是靠这条知道这个号废了。
  assert.equal(c.notices.some(t => /额度已用尽/.test(t) && /周额度/.test(t)), true);
});

test('weekly quota about to reset still gets its own reset notice', async () => {
  const c = notifier();
  c.accounts = [c.fullAccount('A', { weeklyReset: 600 })];
  await c.checkQuotaNotices();
  const soon = c.notices.filter(t => /即将重置/.test(t));
  assert.equal(soon.length, 1);
  assert.match(soon[0], /周额度/);
});

test('weekly quota unknown keeps the 5-hour reminder (no false suppression)', async () => {
  const c = notifier();
  const account = c.fullAccount('A', { weeklyUsed: undefined });
  delete account.usage.secondary_used_percent;
  c.accounts = [account];
  await c.checkQuotaNotices();
  assert.equal(c.notices.some(t => /即将重置/.test(t) && /5 小时额度/.test(t)), true);
});

test('exact reset timer re-checks weekly exhaustion at fire time', async () => {
  const c = notifier();
  c.accounts = [c.fullAccount('A')];
  await c.fireExactResetReminder({ key: 'A:5 小时额度', timerKey: 'A:5 小时额度:15', label: '5 小时额度', resetKey: 'primary_resets_at', resetAt: now + 600, lead: 15, accountId: 'A' });
  assert.equal(c.notices.length, 0);
  // 周额度恢复后同一定时器可以正常发。
  c.accounts = [c.fullAccount('A', { weeklyUsed: 90 })];
  await c.fireExactResetReminder({ key: 'A:5 小时额度', timerKey: 'A:5 小时额度:15', label: '5 小时额度', resetKey: 'primary_resets_at', resetAt: now + 600, lead: 15, accountId: 'A' });
  assert.equal(c.notices.length, 1);
  assert.match(c.notices[0], /即将重置/);
});

test('fresh native response replaces startup cached flag, records baseline and notifies early reset once', async () => {
  const c=notifier();
  c.accounts=[c.account('A',40,now+86400,{cached:true,error:'old error'})];
  const fresh={primary_used_percent:40,primary_window_minutes:10080,primary_resets_at:now+86400,observed_at:now};
  await c.applyNativeUsageMap(new Map([['A',fresh]]));
  assert.equal(c.accounts[0].usage.cached,undefined);
  assert.equal(c.accounts[0].usage.error,undefined);
  assert.equal(c.config.quotaRecoveryObservations['A:10080'].used,40);
  c.tick(now+300);
  const reset={...fresh,primary_used_percent:0,primary_resets_at:now+604800,observed_at:now+300};
  await c.applyNativeUsageMap(new Map([['A',reset]]));
  assert.equal(c.notices.length,1);
  assert.match(c.notices[0],/提前恢复至 100%/);
  await c.applyNativeUsageMap(new Map([['A',reset]]));
  assert.equal(c.notices.length,1);
});
test('cached native response and failed reads preserve baseline until a fresh observation arrives', async () => {
  const c=notifier();
  c.accounts=[c.account('A',40,now+86400)];
  await c.checkQuotaNotices();
  c.tick(now+300);
  const reset={primary_used_percent:0,primary_window_minutes:10080,primary_resets_at:now+604800,observed_at:now+300};
  await c.applyNativeUsageMap(new Map([['A',{...reset,cached:true}]]));
  assert.equal(c.notices.length,0);
  assert.equal(c.config.quotaRecoveryObservations['A:10080'].used,40);
  await c.applyNativeUsageMap(new Map([['A',{error:'read failed'}]]));
  assert.equal(c.notices.length,0);
  await c.applyNativeUsageMap(new Map([['A',reset]]));
  assert.equal(c.notices.length,1);
});
