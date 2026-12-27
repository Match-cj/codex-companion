import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  ADVANCE_PROMPT, CARETAKER_DEFAULT_VERSION, migrateCaretaker, inCaretakerWindow, caretakerActive,
  caretakerAutoScheduleShouldEnable, caretakerAutoScheduleShouldDisable,
  shanghaiWeekday, remainingWorkdays, reservedWeeklyPercent,
  usableQuota, primaryExhausted, quotaCaretakerDecision, caretakerAccountPlan, caretakerProactiveSwitch,
  hasSubstantiveOutput, advanceDecision, parseDecisionNotes, decisionRecord,
  caretakerDayKey, freshCaretakerStats, ensureCaretakerStats, accumulateQuotaUsage,
  bumpCaretakerStat, bumpCaretakerCompleted, formatCaretakerSummary, syncRetryCount,
} from '../caretaker.mjs';

const at = (weekday, hour = 12) => {
  // 找一个确定是指定北京星期几的 UTC 时刻（北京时间 = UTC+8）。
  const base = Date.UTC(2026, 2, 1, hour - 8); // 2026-03-01 是周日
  return base + weekday * 86400000;
};

test('北京时间星期几：周日=0，周三=3，周六=6', () => {
  assert.equal(shanghaiWeekday(at(0)), 0);
  assert.equal(shanghaiWeekday(at(3)), 3);
  assert.equal(shanghaiWeekday(at(6)), 6);
});

test('剩余工作日：周一=5，周三=3，周五=1，周末=0', () => {
  assert.equal(remainingWorkdays(at(1)), 5);
  assert.equal(remainingWorkdays(at(3)), 3);
  assert.equal(remainingWorkdays(at(5)), 1);
  assert.equal(remainingWorkdays(at(0)), 0);
  assert.equal(remainingWorkdays(at(6)), 0);
});

test('周额度预留：剩余工作日 × 每工作日预留；周末全放开', () => {
  assert.equal(reservedWeeklyPercent(at(1), 10), 50);
  assert.equal(reservedWeeklyPercent(at(3), 10), 30); // 用户原话：周三留 30%
  assert.equal(reservedWeeklyPercent(at(5), 10), 10);
  assert.equal(reservedWeeklyPercent(at(6), 10), 0);
  assert.equal(reservedWeeklyPercent(at(0), 10), 0);
  assert.equal(reservedWeeklyPercent(at(1), 10), 50);
});

test('预留封顶 100，非法预留按 0', () => {
  assert.equal(reservedWeeklyPercent(at(1), 50), 100);
  assert.equal(reservedWeeklyPercent(at(1), -5), 0);
  assert.equal(reservedWeeklyPercent(at(1), 'abc'), 0);
});

test('usableQuota：周剩 40% + 周三预留 30% -> 可动用 10%；5h 留 30 保底', () => {
  const account = { usage: { primary_used_percent: 10, secondary_used_percent: 60 } }; // 5h剩90，周剩40
  const result = usableQuota(account, { now: at(3), perWorkday: 10, primaryReserve: 30 });
  assert.equal(result.reserve, 30);
  assert.equal(result.weekly, 40);
  assert.equal(result.usableWeekly, 10);
  assert.equal(result.usablePrimary, 60); // 90 - 30
  assert.equal(result.available, true);
});

test('usableQuota：周末不预留，周剩 40% 全可动用', () => {
  const account = { usage: { primary_used_percent: 50, secondary_used_percent: 60 } };
  const result = usableQuota(account, { now: at(6), perWorkday: 10, primaryReserve: 30 });
  assert.equal(result.reserve, 0);
  assert.equal(result.usableWeekly, 40);
  assert.equal(result.usablePrimary, 20); // 50-30
});

test('usableQuota：扣掉预留后不够 -> 不可用（不给同事挤没）', () => {
  const account = { usage: { primary_used_percent: 80, secondary_used_percent: 75 } }; // 5h剩20，周剩25
  const result = usableQuota(account, { now: at(3), perWorkday: 10, primaryReserve: 30 });
  assert.equal(result.available, false); // 5h 20<30 且 周 25<30
});

test('usableQuota：周额度读不到不淘汰，只影响排序', () => {
  const account = { usage: { primary_used_percent: 10 } };
  const result = usableQuota(account, { now: at(3), perWorkday: 10, primaryReserve: 30 });
  assert.equal(result.weekly, null);
  assert.equal(result.available, true);
});

test('primaryExhausted：只剩 <=2% 才算见底', () => {
  assert.equal(primaryExhausted({ usage: { primary_used_percent: 99 } }), true);
  assert.equal(primaryExhausted({ usage: { primary_used_percent: 100 } }), true);
  assert.equal(primaryExhausted({ usage: { primary_used_percent: 90 } }), false);
  assert.equal(primaryExhausted({ usage: {} }), false);
});

test('额度接力：当前号见底 + 有号可用 + 无别的窗口 -> 切', () => {
  const active = { id: 'brand', usage: { primary_used_percent: 100, secondary_used_percent: 10 } };
  const design = { id: 'design', usage: { primary_used_percent: 0, secondary_used_percent: 0 } };
  const decision = quotaCaretakerDecision({ active, others: [design], now: at(6), busyCount: 0 });
  assert.equal(decision.should, true);
  assert.equal(decision.target.id, 'design');
});

test('额度接力护栏：别的窗口在跑 -> 不切（切号会重启引擎打断它们）', () => {
  const active = { id: 'brand', usage: { primary_used_percent: 100 } };
  const design = { id: 'design', usage: { primary_used_percent: 0, secondary_used_percent: 0 } };
  const decision = quotaCaretakerDecision({ active, others: [design], now: at(6), busyCount: 2 });
  assert.equal(decision.should, false);
  assert.equal(decision.reason, 'busy-windows');
});

test('额度接力：当前号还有额度 -> 不动', () => {
  const active = { id: 'brand', usage: { primary_used_percent: 34 } };
  const decision = quotaCaretakerDecision({ active, others: [], now: at(6) });
  assert.equal(decision.should, false);
  assert.equal(decision.reason, 'primary-ok');
});

test('额度接力：候选号扣掉预留后不够 -> 不切，宁可不折腾', () => {
  const active = { id: 'brand', usage: { primary_used_percent: 100 } };
  const design = { id: 'design', usage: { primary_used_percent: 90, secondary_used_percent: 95 } };
  const decision = quotaCaretakerDecision({ active, others: [design], now: at(3), perWorkday: 10, primaryReserve: 30 });
  assert.equal(decision.should, false);
  assert.equal(decision.reason, 'no-target-with-reserve');
});

test('实质产出判定：空话不算，长结果算', () => {
  assert.equal(hasSubstantiveOutput(''), false);
  assert.equal(hasSubstantiveOutput('好的'), false);
  assert.equal(hasSubstantiveOutput('正在重试，请稍候'), false);
  assert.equal(hasSubstantiveOutput('已完成登录模块重构，跑通全部 42 项测试，并修正了三处边界条件的判断逻辑。'), true);
});

test('推进决策：只有真正完成才推进', () => {
  assert.equal(advanceDecision({ status: 'failed' }).reason, 'not-completed');
  assert.equal(advanceDecision({ status: 'retry_waiting' }).reason, 'not-completed');
  assert.equal(advanceDecision({ enabled: false }).reason, 'disabled');
});

test('推进决策：排队 / 忙 / 额度低都不动（那一刻让重试器点）', () => {
  assert.equal(advanceDecision({ status: 'completed', busyCount: 1 }).reason, 'busy-windows');
  assert.equal(advanceDecision({ status: 'completed', quotaOk: false }).reason, 'quota-low');
});

test('推进决策：连续空转达到上限 -> 停下', () => {
  const d = advanceDecision({ status: 'completed', finalText: '好的', idleRounds: 2, maxIdleRounds: 2 });
  assert.equal(d.should, false);
  assert.equal(d.reason, 'idle-limit');
  assert.equal(d.stop, true);
});

test('推进决策：有实质产出 -> 推进', () => {
  const d = advanceDecision({ status: 'completed', finalText: '已完成登录模块的重构工作，跑通了全部单元测试，并修正了三处边界条件的判断逻辑，详情见提交记录。' });
  assert.equal(d.should, true);
  assert.equal(d.reason, 'progress');
});

test('话术是封闭指令，不含反问句', () => {
  assert.match(ADVANCE_PROMPT, /不要停下来问/);
  assert.match(ADVANCE_PROMPT, /\[DONE\]/);
  assert.match(ADVANCE_PROMPT, /【需拍板】/);
  assert.doesNotMatch(ADVANCE_PROMPT, /接下来做什么\？$/m);
});

test('解析需拍板 / 需人工决策', () => {
  const text = '做完了。\n【需拍板】要不要上深色模式\n推荐：先不上\n理由：工期紧\n影响：用户要等下个版本\n\n【需人工】账号登录态失效';
  const notes = parseDecisionNotes(text);
  assert.equal(notes.length, 2);
  assert.equal(notes[0].kind, 'needs-decision');
  assert.equal(notes[0].recommendation, '先不上');
  assert.equal(notes[0].impact, '用户要等下个版本');
  assert.equal(notes[1].kind, 'needs-human');
});

test('无决策标记 -> 空数组', () => {
  assert.deepEqual(parseDecisionNotes('一切正常，继续推进。'), []);
});

test('决策记录字段齐全且截断', () => {
  const rec = decisionRecord({ threadId: 't1', note: { kind: 'needs-decision', summary: '选A还是B', impact: 'x'.repeat(500) } });
  assert.equal(rec.kind, 'needs-decision');
  assert.equal(rec.threadId, 't1');
  assert.equal(rec.impact.length, 300);
  assert.ok(rec.id);
});

test('托管迁移（2026-12-14 改为默认关闭）：只打标，绝不强制打开，尊重用户当前值', () => {
  assert.deepEqual(migrateCaretaker({}), { caretakerDefaultVersion: CARETAKER_DEFAULT_VERSION });
  assert.deepEqual(migrateCaretaker({ caretakerEnabled: false }), { caretakerDefaultVersion: CARETAKER_DEFAULT_VERSION });
  // 老配置里被旧版强制打开过的，也不再改它——交用户自己决定（但默认配置是关的）。
  assert.deepEqual(migrateCaretaker({ caretakerEnabled: true, caretakerDefaultVersion: 1 }), { caretakerDefaultVersion: CARETAKER_DEFAULT_VERSION });
  assert.deepEqual(migrateCaretaker({ caretakerDefaultVersion: CARETAKER_DEFAULT_VERSION, caretakerEnabled: false }), {});
});

// ===== 托管生效时段（2026-12-14）=====
const bj = (hour, minute = 0) => Date.UTC(2026, 11, 14, hour - 8, minute); // 12-14 北京时刻
test('托管时段默认 22:00–08:00，北京时间、跨午夜', () => {
  const cfg = { caretakerWindowEnabled: true, caretakerStart: '22:00', caretakerEnd: '08:00' };
  assert.equal(inCaretakerWindow(cfg, bj(23)), true);
  assert.equal(inCaretakerWindow(cfg, bj(1)), true);
  assert.equal(inCaretakerWindow(cfg, bj(7, 59)), true);
  assert.equal(inCaretakerWindow(cfg, bj(8)), false);
  assert.equal(inCaretakerWindow(cfg, bj(21, 59)), false);
});
test('关掉时段限制=全天；起止相同=不限制；格式错误按默认值兜底', () => {
  assert.equal(inCaretakerWindow({ caretakerWindowEnabled: false }, bj(14)), true);
  assert.equal(inCaretakerWindow({ caretakerStart: '09:00', caretakerEnd: '09:00' }, bj(14)), true);
  assert.equal(inCaretakerWindow({ caretakerStart: 'bad', caretakerEnd: 'bad' }, bj(23)), true); // 兜底 22:00–08:00
});
test('caretakerActive = 只看总开关：手动开启立即全天生效，不看时段', () => {
  const base = { caretakerEnabled: true, caretakerWindowEnabled: true, caretakerStart: '22:00', caretakerEnd: '08:00' };
  assert.equal(caretakerActive(base, bj(23)), true);
  assert.equal(caretakerActive(base, bj(14)), true);  // 白天手动开也生效
  assert.equal(caretakerActive({ ...base, caretakerEnabled: false }, bj(23)), false);
});

test('命名区分：手动开叫托管，到点自动开才叫夜间托管', () => {
  const widget = fs.readFileSync(new URL('../Quota Widget WPF.ps1', import.meta.url), 'utf8');
  const dashboard = fs.readFileSync(new URL('../dashboard.html', import.meta.url), 'utf8');
  const server = fs.readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');
  assert.match(widget, /\$script:CaretakerMenu\.Header='托管'/);
  assert.match(widget, /\$totalText=if\(\$total\)\{'结束托管（'\+\(Format-CaretakerRemaining \$endsAt\)/);
  assert.match(widget, /夜间托管/); // 只在「到点自动开」的说明里出现
  assert.match(dashboard, /托管（手动立即） \/ 夜间托管（定时自动）/);
  assert.match(dashboard, /id="caretakerAutoSchedule"[\s\S]{0,160}夜间托管：到点自动开/);
  assert.match(server, /const label = scheduled \? '夜间托管（定时）' : '托管'/);
  assert.doesNotMatch(ADVANCE_PROMPT, /夜间托管/);
});

test('到点自动开：勾选自动调度后按时段决定开/关，不勾则完全不动', () => {
  const base = { caretakerAutoSchedule: true, caretakerWindowEnabled: true, caretakerStart: '22:00', caretakerEnd: '08:00' };
  assert.equal(caretakerAutoScheduleShouldEnable(base, bj(23)), true);
  assert.equal(caretakerAutoScheduleShouldEnable(base, bj(14)), false);
  assert.equal(caretakerAutoScheduleShouldDisable(base, bj(14)), true);
  assert.equal(caretakerAutoScheduleShouldDisable(base, bj(23)), false);
  const off = { ...base, caretakerAutoSchedule: false };
  assert.equal(caretakerAutoScheduleShouldEnable(off, bj(23)), false);
  assert.equal(caretakerAutoScheduleShouldDisable(off, bj(14)), false);
});

// ===== 本次托管统计 =====
test('托管日按中午12点切分：夜里跨午夜仍在同一个托管日', () => {
  // 2026-03-02 23:00 北京时间 = UTC 15:00；03-03 02:00 = UTC 18:00 前一天
  const night = Date.UTC(2026, 2, 2, 15, 0);
  const nextMorning = Date.UTC(2026, 2, 2, 18, 0); // 北京 03-03 02:00
  assert.equal(caretakerDayKey(night), caretakerDayKey(nextMorning));
  // 中午之后换一天
  const noon = Date.UTC(2026, 2, 2, 4, 0); // 北京 03-02 12:00
  assert.equal(caretakerDayKey(noon), '2026-03-02');
});

test('ensureCaretakerStats：同一托管日复用，跨日重置', () => {
  const now = Date.UTC(2026, 2, 2, 15, 0);
  const fresh = freshCaretakerStats(now);
  const same = ensureCaretakerStats(fresh, now);
  assert.equal(same.changed, false);
  assert.equal(same.stats, fresh);
  const later = Date.UTC(2026, 2, 3, 5, 0); // 下一个托管日
  const changed = ensureCaretakerStats(fresh, later);
  assert.equal(changed.changed, true);
  assert.notEqual(changed.stats.dayKey, fresh.dayKey);
});

test('额度消耗只累加正增量，窗口重置归零不算负消耗', () => {
  const now = Date.UTC(2026, 2, 2, 15, 0);
  let stats = freshCaretakerStats(now);
  // 第一次采样：建立基线，不产生消耗
  stats = accumulateQuotaUsage(stats, [{ id: 'a', usage: { primary_used_percent: 10, secondary_used_percent: 20 } }], now);
  assert.equal(stats.quotaPrimary, 0);
  // 用量涨到 35% / 25%：消耗 25 / 5
  stats = accumulateQuotaUsage(stats, [{ id: 'a', usage: { primary_used_percent: 35, secondary_used_percent: 25 } }], now);
  assert.equal(stats.quotaPrimary, 25);
  assert.equal(stats.quotaWeekly, 5);
  // 窗口重置归零再涨到 8%：只算 8，不把 35→0 当负
  stats = accumulateQuotaUsage(stats, [{ id: 'a', usage: { primary_used_percent: 0, secondary_used_percent: 0 } }], now);
  assert.equal(stats.quotaPrimary, 25);
  stats = accumulateQuotaUsage(stats, [{ id: 'a', usage: { primary_used_percent: 8, secondary_used_percent: 2 } }], now);
  assert.equal(stats.quotaPrimary, 33);
});

test('bumpCaretakerStat 及 syncRetryCount：只认允许的字段，重试算增量', () => {
  const now = Date.UTC(2026, 2, 2, 15, 0);
  let stats = freshCaretakerStats(now);
  stats = bumpCaretakerStat(stats, 'completed');
  stats = bumpCaretakerStat(stats, 'completed');
  stats = bumpCaretakerStat(stats, 'switches');
  assert.equal(stats.completed, 2);
  assert.equal(stats.switches, 1);
  assert.equal(bumpCaretakerStat(stats, 'bogus').completed, 2);
  // 重试基线 5，当前 9 -> 4 次
  const withBase = { ...stats, retryHitsBaseline: 5 };
  assert.equal(syncRetryCount(withBase, 9).retries, 4);
  // hits 倒退（进程重启）不为负
  assert.equal(syncRetryCount(withBase, 3).retries, 0);
});

test('bumpCaretakerCompleted：同一对话多次完成只算一个任务，跨对话才累加', () => {
  const now = Date.UTC(2026, 2, 2, 15, 0);
  let stats = freshCaretakerStats(now);
  const a = '01a27902-d5e5-7333-bf15-ee44d65c8bc1';
  const b = '01a22f3c-c7b3-7f62-82a9-5dd57f815c72';
  const c = '01a250fa-19e2-7160-811d-b0f833c212c8';
  stats = bumpCaretakerCompleted(stats, a, now);
  stats = bumpCaretakerCompleted(stats, a, now); // 同一对话重复完成
  stats = bumpCaretakerCompleted(stats, b, now);
  stats = bumpCaretakerCompleted(stats, a, now);
  stats = bumpCaretakerCompleted(stats, b, now);
  stats = bumpCaretakerCompleted(stats, c, now);
  stats = bumpCaretakerCompleted(stats, '', now); // 空 id 不计数
  assert.equal(stats.completed, 3); // 3 个对话 = 3 个任务，不是 7 次完成回合
  assert.deepEqual(stats.countedThreads, [a, b, c]);
  // 旧配置没有 countedThreads：兼容，仍按新规则计数
  const legacy = { dayKey: stats.dayKey, startedAt: now, completed: 2 };
  assert.equal(bumpCaretakerCompleted(legacy, a, now).completed, 3);
});

test('formatCaretakerSummary 输出完成数与额度的人话', () => {
  const now = Date.UTC(2026, 2, 2, 15, 0);
  const stats = { ...freshCaretakerStats(now), completed: 3, quotaPrimary: 42, quotaWeekly: 15, switches: 2 };
  const text = formatCaretakerSummary(stats, now);
  assert.match(text, /完成任务 3 个/);
  assert.match(text, /切号 2 次/);
  assert.match(text, /5 小时额度约 42%/);
  assert.match(text, /周额度约 15%/);
});

// ===== 晨间报告：锁屏/防睡眠提醒 =====
test('formatCaretakerSummary：锁屏时提示无法推进，解锁后提示被锁次数', () => {
  const now = Date.UTC(2026, 2, 2, 15, 0);
  const stats = { ...freshCaretakerStats(now), completed: 1 };
  const clean = formatCaretakerSummary(stats, now, { keepAwake: true, sessionLocked: false, lockEvents: 0 });
  assert.match(clean, /完成任务 1 个/);
  assert.match(clean, /已阻止系统睡眠/);
  assert.doesNotMatch(clean, /锁屏/);
  const locked = formatCaretakerSummary(stats, now, { keepAwake: true, sessionLocked: true, lockEvents: 2 });
  assert.match(locked, /当前电脑处于锁屏状态/);
  const wasLocked = formatCaretakerSummary(stats, now, { keepAwake: false, sessionLocked: false, lockEvents: 3 });
  assert.match(wasLocked, /被锁屏 3 次/);
  // 不传 session 时保持向后兼容（旧调用签名）
  assert.doesNotMatch(formatCaretakerSummary(stats, now), /锁屏/);
});

// ===== 2026-12-18 主动选号：临近重置优先 + 护栏 =====
const WEEKEND = at(6); // 周六，周额度不预留，score 比较只看重置紧迫度和剩余
const acct = (id, { primary = 80, weekly = 80, weeklyResetHours = 72, primaryResetHours = 3 } = {}) => ({
  id,
  usage: {
    primary_used_percent: 100 - primary,
    secondary_used_percent: 100 - weekly,
    primary_resets_at: (WEEKEND / 1000) + primaryResetHours * 3600,
    secondary_resets_at: (WEEKEND / 1000) + weeklyResetHours * 3600,
  },
});

test('caretakerAccountPlan：临近周重置的号得分更高（不用就作废，该先用）', () => {
  const soon = caretakerAccountPlan(acct('soon', { weeklyResetHours: 2 }), { now: WEEKEND });
  const far = caretakerAccountPlan(acct('far', { weeklyResetHours: 200 }), { now: WEEKEND });
  assert.equal(soon.canWork, true);
  assert.equal(far.canWork, true);
  assert.ok(soon.score > far.score, `soon(${soon.score.toFixed(1)}) 应高于 far(${far.score.toFixed(1)})`);
});

test('caretakerAccountPlan：额度见底（扣预留后不可动用）不能当目标', () => {
  // 工作日周三：周剩 20% 但预留 30% -> 不可动用
  const wed = at(3);
  const poor = {
    id: 'poor',
    usage: { primary_used_percent: 0, secondary_used_percent: 80, secondary_resets_at: (wed / 1000) + 3600, primary_resets_at: (wed / 1000) + 3600 },
  };
  const plan = caretakerAccountPlan(poor, { now: wed, perWorkday: 10 });
  assert.equal(plan.usable.available, false);
  assert.equal(plan.canWork, false);
});

test('caretakerProactiveSwitch：当前号还能用、别的号临近重置明显更优 -> 主动切', () => {
  const active = acct('active', { primary: 80, weekly: 80, weeklyResetHours: 200 });
  const soon = acct('soon', { primary: 80, weekly: 80, weeklyResetHours: 2 });
  const d = caretakerProactiveSwitch({ accounts: [active, soon], activeId: 'active', now: WEEKEND });
  assert.equal(d.should, true);
  assert.equal(d.reason, 'better-target');
  assert.equal(d.target.id, 'soon');
  assert.ok(d.gap >= 25);
});

test('caretakerProactiveSwitch：差距不大时不值得付切号代价', () => {
  const active = acct('active', { primary: 80, weekly: 80, weeklyResetHours: 100 });
  const other = acct('other', { primary: 80, weekly: 80, weeklyResetHours: 90 });
  const d = caretakerProactiveSwitch({ accounts: [active, other], activeId: 'active', now: WEEKEND });
  assert.equal(d.should, false);
  assert.equal(d.reason, 'not-worth-switching');
});

test('caretakerProactiveSwitch：cooldown 内不重复切（防半夜反复重启 Codex）', () => {
  const active = acct('active', { primary: 80, weekly: 80, weeklyResetHours: 200 });
  const soon = acct('soon', { primary: 80, weekly: 80, weeklyResetHours: 2 });
  const d = caretakerProactiveSwitch({
    accounts: [active, soon], activeId: 'active', now: WEEKEND,
    lastSwitchAt: WEEKEND - 30 * 60000, cooldownMinutes: 120,
  });
  assert.equal(d.should, false);
  assert.equal(d.reason, 'cooldown');
});

test('caretakerProactiveSwitch：有别的窗口在跑时绝不切', () => {
  const active = acct('active', { primary: 80, weekly: 80, weeklyResetHours: 200 });
  const soon = acct('soon', { primary: 80, weekly: 80, weeklyResetHours: 2 });
  const d = caretakerProactiveSwitch({ accounts: [active, soon], activeId: 'active', now: WEEKEND, busyCount: 1 });
  assert.equal(d.should, false);
  assert.equal(d.reason, 'busy-windows');
});

test('caretakerProactiveSwitch：当前号见底时无视 cooldown 照常救急切', () => {
  // 当前号 5h 见底 -> canWork=false，应无视 cooldown 立刻切到能干活的号
  const active = acct('active', { primary: 0, weekly: 80, weeklyResetHours: 200 });
  const other = acct('other', { primary: 80, weekly: 80, weeklyResetHours: 200 });
  const d = caretakerProactiveSwitch({
    accounts: [active, other], activeId: 'active', now: WEEKEND,
    lastSwitchAt: WEEKEND - 1000, cooldownMinutes: 120,
  });
  assert.equal(d.should, true);
  assert.equal(d.reason, 'active-exhausted');
  assert.equal(d.target.id, 'other');
});

test('caretakerProactiveSwitch：重置时间已过（负数小时）视为最紧迫', () => {
  const active = acct('active', { primary: 80, weekly: 80, weeklyResetHours: 200 });
  const overdue = acct('overdue', { primary: 80, weekly: 80, weeklyResetHours: -0.5 });
  const d = caretakerProactiveSwitch({ accounts: [active, overdue], activeId: 'active', now: WEEKEND });
  assert.equal(d.should, true);
  assert.equal(d.target.id, 'overdue');
});

test('server 接线：主动选号已接入托管巡检，开关默认开且带 cooldown', () => {
  const server = fs.readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');
  assert.match(server, /caretakerProactiveSwitch,/);                       // 已 import
  assert.match(server, /caretakerProactiveSwitch: true,/);                 // 默认开
  assert.match(server, /caretakerSwitchCooldownMinutes: 120/);             // 默认 2 小时间隔
  assert.match(server, /if \(!urgent\.should && config\.caretakerProactiveSwitch !== false\)/); // 只在当前号还能干时主动挑
  assert.match(server, /caretakerLastSwitchAt = Date\.now\(\)/);           // 切号后记录时间供 cooldown
  assert.match(server, /lastSwitchAt: Number\(config\.caretakerLastSwitchAt\)/);
});
