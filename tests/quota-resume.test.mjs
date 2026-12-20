import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  QUOTA_RESUME_DEFAULT_VERSION, QUOTA_RESUME_RECOVERED_BELOW, QUOTA_RESUME_MAX_AGE_MS,
  migrateQuotaResume, registerQuotaResume, clearQuotaResume, quotaIsUsable, quotaResumeDue, quotaResumePathDecision, quotaResumeCanRunOnActive,
} from '../quota-resume.mjs';

const NOW = Date.parse('2026-12-19T00:00:00Z');
const acct = (over = {}) => ({
  id: 'a1', name: '品牌组', is_active: true,
  usage: { primary_used_percent: 100, secondary_used_percent: 42, observed_at: NOW / 1000, ...(over.usage || {}) },
  ...(over.id ? { id: over.id } : {}),
  ...(over.is_active !== undefined ? { is_active: over.is_active } : {}),
  ...(over.cached ? { cached: true } : {}),
});

function pending(threadId = 't1', over = {}) {
  return registerQuotaResume({}, { threadId, accountId: 'a1', accountName: '品牌组', primaryUsed: 100, weeklyUsed: 42, at: NOW, ...over }).pending;
}

test('默认开启迁移：老配置打标打开，打标后不覆盖用户手动关闭', () => {
  const m = migrateQuotaResume({});
  assert.equal(m.caretakerQuotaResumeEnabled, true);
  assert.equal(m.quotaResumeDefaultVersion, QUOTA_RESUME_DEFAULT_VERSION);
  assert.deepEqual(migrateQuotaResume({ quotaResumeDefaultVersion: QUOTA_RESUME_DEFAULT_VERSION, caretakerQuotaResumeEnabled: false }), {});
});

test('登记按 threadId 去重，空 threadId 不登记，不清空原记录', () => {
  const first = pending('t1');
  const again = registerQuotaResume(first, { threadId: 't1', accountId: 'other', at: NOW + 1 });
  assert.equal(again.added, false);
  assert.equal(again.reason, 'already-pending');
  assert.equal(again.pending.t1.accountId, 'a1');
  assert.equal(registerQuotaResume(first, { threadId: '' }).added, false);
  assert.equal(clearQuotaResume(first, 't1').removed, true);
  assert.equal(clearQuotaResume(first, 'nope').removed, false);
});

test('恢复判据：5h 明显回落且周额度可用才算恢复', () => {
  assert.equal(quotaIsUsable(acct({ usage: { primary_used_percent: 100 } })), false, '仍见底');
  assert.equal(quotaIsUsable(acct({ usage: { primary_used_percent: 95 } })), false, '只回落一点不算');
  assert.equal(quotaIsUsable(acct({ usage: { primary_used_percent: 0 } })), true, '重置回 0 算恢复');
  assert.equal(quotaIsUsable(acct({ usage: { primary_used_percent: 0, secondary_used_percent: 100 } })), false, '周额度见底整体跑不了');
  assert.equal(quotaIsUsable(acct({ usage: { primary_used_percent: 0, secondary_used_percent: null } })), true, '周额度读不到不挡路');
});

test('读数残缺 / 缓存 / 错误一律不算恢复', () => {
  assert.equal(quotaIsUsable(acct({ usage: { primary_used_percent: null } })), false, '没读数');
  assert.equal(quotaIsUsable(acct({ usage: { primary_used_percent: 0, cached: true } })), false, '缓存');
  assert.equal(quotaIsUsable(acct({ usage: { primary_used_percent: 0, error: 'x' } })), false, '错误');
  assert.equal(quotaIsUsable(null), false, '没账号');
});

test('到点：额度恢复 + 托管开启 → 续跑该对话；额度没回来不续', () => {
  const p = pending('t1');
  const gone = quotaResumeDue(p, [acct({ usage: { primary_used_percent: 100 } })], { now: NOW, caretakerActive: true });
  assert.equal(gone.resumes.length, 0);
  const back = quotaResumeDue(p, [acct({ usage: { primary_used_percent: 0 } })], { now: NOW, caretakerActive: true });
  assert.equal(back.resumes.length, 1);
  assert.equal(back.resumes[0].threadId, 't1');
});

test('托管关闭 → 即便额度恢复也不续（但不清登记，托管回来还能续）', () => {
  const p = pending('t1');
  const r = quotaResumeDue(p, [acct({ usage: { primary_used_percent: 0 } })], { now: NOW, caretakerActive: false });
  assert.equal(r.resumes.length, 0);
  assert.equal(r.expired.length, 0);
  const on = quotaResumeDue(p, [acct({ usage: { primary_used_percent: 0 } })], { now: NOW, caretakerActive: true });
  assert.equal(on.resumes.length, 1);
});

test('功能总开关关闭 → 不续跑', () => {
  const r = quotaResumeDue(pending('t1'), [acct({ usage: { primary_used_percent: 0 } })], { now: NOW, caretakerActive: true, enabled: false });
  assert.equal(r.resumes.length, 0);
});

test('账号不存在 / 周额度见底 → 不续跑', () => {
  const p = pending('t1');
  assert.equal(quotaResumeDue(p, [], { now: NOW, caretakerActive: true }).resumes.length, 0, '账号不在列表');
  const weekly = acct({ usage: { primary_used_percent: 0, secondary_used_percent: 100 } });
  assert.equal(quotaResumeDue(p, [weekly], { now: NOW, caretakerActive: true }).resumes.length, 0);
});

test('过期登记被丢弃；阈值常量合理', () => {
  const old = pending('old', { at: NOW - QUOTA_RESUME_MAX_AGE_MS - 1 });
  const r = quotaResumeDue(old, [acct({ usage: { primary_used_percent: 0 } })], { now: NOW, caretakerActive: true });
  assert.deepEqual(r.expired, ['old']);
  assert.equal(r.resumes.length, 0);
  assert.ok(QUOTA_RESUME_RECOVERED_BELOW > 0 && QUOTA_RESUME_RECOVERED_BELOW <= 100);
});

test('续完清空后不再重复续跑', () => {
  const p = pending('t1');
  const cleaned = clearQuotaResume(p, 't1').pending;
  const r = quotaResumeDue(cleaned, [acct({ usage: { primary_used_percent: 0 } })], { now: NOW, caretakerActive: true });
  assert.equal(r.resumes.length, 0, '已清理，不再触发');
});

test('跨号续跑：只看当前号有没有额度，不要求等于登记账号、也不要求登记号恢复（2026-12-20 双号交替）', () => {
  // 任务登记在 a2（设计二组，当时额度用尽），但当前号已切到 a1（品牌组）。
  const p = pending('t2', { accountId: 'a2', accountName: '设计二组' });
  // 当前号 a1 额度恢复、登记号 a2 仍见底 → 照样进入续跑（用户：哪个恢复了就用哪个继续）。
  const currentBack = [
    acct({ id: 'a1', is_active: true, usage: { primary_used_percent: 0 } }),
    acct({ id: 'a2', is_active: false, usage: { primary_used_percent: 100 } }),
  ];
  const r = quotaResumeDue(p, currentBack, { now: NOW, caretakerActive: true });
  assert.equal(r.resumes.length, 1, '当前号恢复 → 进入待续，不管登记号 a2 是否恢复');
  assert.equal(r.resumes[0].threadId, 't2');
  assert.equal(quotaResumeCanRunOnActive(currentBack[0]), true, '当前号 a1 可用 → 允许用当前号发话术');
  // 显式传 activeAccount 时以它为准（server.mjs 就是这么传的）。
  const explicit = quotaResumeDue(p, currentBack, { now: NOW, caretakerActive: true, activeAccount: currentBack[0] });
  assert.equal(explicit.resumes.length, 1);
  // 当前号自己见底 → 不续（即使登记号恢复了），否则话术发出去又撞额度。
  const currentGone = [
    acct({ id: 'a1', is_active: true, usage: { primary_used_percent: 100 } }),
    acct({ id: 'a2', is_active: false, usage: { primary_used_percent: 0 } }),
  ];
  assert.equal(quotaResumeDue(p, currentGone, { now: NOW, caretakerActive: true }).resumes.length, 0, '当前号见底 → 不续');
  assert.equal(quotaResumeCanRunOnActive(currentGone[0]), false, '当前号见底 → 不允许续');
  assert.equal(quotaResumeCanRunOnActive(null), false, '没有当前号 → 不允许续');
});

test('quota recovery picks foreground when desktop is open, backend only when closed', () => {
  assert.deepEqual(quotaResumePathDecision({ desktopOpen: true }), { path: 'foreground', reason: 'desktop-open' });
  assert.deepEqual(quotaResumePathDecision({ desktopOpen: false }), { path: 'backend', reason: 'desktop-closed' });
  assert.deepEqual(quotaResumePathDecision({ desktopOpen: true, foregroundEnabled: false }), { path: 'backend', reason: 'foreground-disabled' });
});

test('server wires quota-resume: import, config, migration, register, watchdog, foreground resume', () => {
  const server = fs.readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');
  assert.match(server, /import \{ migrateQuotaResume, registerQuotaResume, clearQuotaResume, quotaResumeDue, quotaResumePathDecision, quotaResumeCanRunOnActive \} from '\.\/quota-resume\.mjs'/);
  assert.match(server, /caretakerQuotaResumeEnabled: true/);
  assert.match(server, /caretakerQuotaResumeForeground: true/);
  assert.match(server, /caretakerQuotaResumePending: \{\}/);
  assert.match(server, /quotaResumeDefaultVersion: 0/);
  assert.match(server, /migrateQuotaResume\(storedConfig\)/);
  // 登记只在额度用尽中断分支，且要托管 + 开关开启 + 当前账号存在。
  const failureBlock = server.slice(
    server.indexOf('async function handleQuotaExhaustedFailure'),
    server.indexOf('async function handleQuotaSwitchCommand'),
  );
  assert.match(failureBlock, /registerQuotaResume\(config\.caretakerQuotaResumePending/);
  assert.match(failureBlock, /caretakerActive\(config\) && config\.caretakerQuotaResumeEnabled !== false/);
  // 巡检函数 + 挂到 15 秒循环。
  assert.match(server, /async function checkQuotaResume\(\)/);
  assert.match(server, /checkQuotaResume\(\)\.catch/);
  const resumeBlock = server.slice(
    server.indexOf('async function checkQuotaResume()'),
    server.indexOf('async function checkAutoRedeemCredits'),
  );
  // 2026-12-20：续跑不再要求「当前号 == 登记账号」，只看当前号有没有额度可用。
  assert.match(resumeBlock, /quotaResumeCanRunOnActive\(active\)/);
  assert.doesNotMatch(resumeBlock, /String\(active\.id\) !== String\(entry\.accountId\)/);
  // 判据统一：quotaResumeDue 也收当前号（activeAccount），不再按登记账号判恢复。
  assert.match(resumeBlock, /activeAccount: active/);
  assert.match(resumeBlock, /const active = accounts\.find\(account => account\.is_active\)/);
  // 先按桌面是否开着选路；桌面开 → 深链唤醒对话 + 前台发（用推进话术），失败保留 pending
  assert.match(resumeBlock, /quotaResumePathDecision\(\{/);
  assert.match(resumeBlock, /await isCodexDesktopRunning\(\)/);
  assert.match(resumeBlock, /path\.path === 'foreground'/);
  assert.match(resumeBlock, /foregroundAdvanceThread\(\{/);
  assert.match(resumeBlock, /prompt: ADVANCE_PROMPT/);
  assert.match(resumeBlock, /wakeThreadId: canonical \|\| id/);
  assert.doesNotMatch(resumeBlock, /targetTitle: title/);
  assert.match(resumeBlock, /foreground not sent, keeping pending/);
  // 桌面没开 / 前台被关 → 后台注入老路
  assert.match(resumeBlock, /await continueThreadFromFeishu\(id, \[\{ type: 'text', text: ADVANCE_PROMPT \}\]/);
  assert.match(resumeBlock, /clearQuotaResume\(config\.caretakerQuotaResumePending, id\)/);
});

test('429 / transient / idle branches never register a quota resume', () => {
  const server = fs.readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');
  const engineBlock = server.slice(
    server.indexOf('if (task.status === \'failed\' && rateLimited'),
    server.indexOf('async function checkQuotaResume'),
  );
  assert.doesNotMatch(engineBlock, /registerQuotaResume/);
});
