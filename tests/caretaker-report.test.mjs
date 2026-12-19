import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  caretakerNoticeIsLive, statsCounters, sessionStatsDelta, formatCaretakerSessionReport,
} from '../caretaker-report.mjs';

test('caretakerNoticeIsLive: decision card, lock, failure, stall and caretaker lifecycle pass through', () => {
  // 必须实时推的：决策卡、锁屏、任务失败、无进展、托管自身生命周期。
  assert.equal(caretakerNoticeIsLive({ type: 'task_approval' }), true);
  assert.equal(caretakerNoticeIsLive({ explicit: 'task_approval' }), true);
  assert.equal(caretakerNoticeIsLive({ explicit: 'caretaker_lock' }), true);
  assert.equal(caretakerNoticeIsLive({ type: 'task_failed' }), true);
  assert.equal(caretakerNoticeIsLive({ explicit: 'task_failed' }), true);
  assert.equal(caretakerNoticeIsLive({ type: 'task_stalled' }), true);
  assert.equal(caretakerNoticeIsLive({ explicit: 'task_stalled' }), true);
  assert.equal(caretakerNoticeIsLive({ explicit: 'caretaker_start' }), true);
  assert.equal(caretakerNoticeIsLive({ explicit: 'caretaker_stop' }), true);
  assert.equal(caretakerNoticeIsLive({ explicit: 'caretaker_report' }), true);
  // 批次收口：托管没活了才推一次（v1.0.120），不是每完成一条推。
  assert.equal(caretakerNoticeIsLive({ explicit: 'caretaker_batch_done' }), true);
  assert.equal(caretakerNoticeIsLive({ explicit: 'caretaker_batch_stalled' }), true);
  // 其余全部静音：额度、预热、任务开始/完成、接管、上下文…
  // task_completed 必须静音——用户明确要「整批做完」才通知，逐条完成不推。v1.0.121 误加、v1.0.125 撤销。
  for (const type of ['quota_reset_soon', 'quota_waste', 'quota_exhausted', 'task_started', 'task_completed', 'takeover_start', 'context_pressure', '']) {
    assert.equal(caretakerNoticeIsLive({ type }), false, `${type} should be deferred`);
  }
  assert.equal(caretakerNoticeIsLive({ explicit: 'auto_warmup' }), false);
});

test('sessionStatsDelta: reports this session only, never negative across day reset', () => {
  const start = { at: 1000, dayKey: '2026-12-17', startedAt: 1000, completed: 2, advances: 3, switches: 1, redeems: 0, retries: 4, quotaPrimary: 10, quotaWeekly: 5 };
  const now = { dayKey: '2026-12-17', startedAt: 1000, completed: 5, advances: 3, switches: 2, redeems: 1, retries: 9, quotaPrimary: 34, quotaWeekly: 12 };
  const delta = sessionStatsDelta(start, now);
  assert.equal(delta.full, false);
  assert.equal(delta.completed, 3);
  assert.equal(delta.advances, 0);
  assert.equal(delta.switches, 1);
  assert.equal(delta.redeems, 1);
  assert.equal(delta.retries, 5);
  assert.equal(delta.quotaPrimary, 24);
  assert.equal(delta.quotaWeekly, 7);
  // 跨托管日 stats 被重置：用当前值兜底，不出负数。
  const crossed = sessionStatsDelta(start, { dayKey: '2026-12-18', startedAt: 2000, completed: 1 });
  assert.equal(crossed.full, true);
  assert.equal(crossed.completed, 1);
  // 没有快照：也用当前值。
  assert.equal(sessionStatsDelta(null, now).completed, 5);
  assert.equal(sessionStatsDelta(null, now).full, true);
  // statsCounters 只取计数字段，不把 startedAt 当计数。
  const counters = statsCounters(now, 3000);
  assert.equal(counters.at, 3000);
  assert.equal(counters.startedAt, 1000);
  assert.equal(counters.completed, 5);
});

test('formatCaretakerSessionReport: includes stats, deferred notices, decisions, lock info', () => {
  const text = formatCaretakerSessionReport({
    delta: { completed: 3, advances: 2, switches: 1, redeems: 0, retries: 4, quotaPrimary: 30, quotaWeekly: 12 },
    startedAt: '2026/12/17 22:00:00', endedAt: '2026/12/18 08:00:00',
    deferred: [
      { time: '23:10', appName: 'Codex 额度', body: '5 小时额度快重置了，还剩不少' },
      { time: '05:33', appName: '自动预热', body: 'mrk 5 小时窗口 05:33 开始 · 10:33 重置' },
    ],
    decisions: [{ summary: '前端方案二选一', recommendation: '选 A' }],
    session: { lockEvents: 1, sessionLocked: false, keepAwake: true },
  });
  assert.match(text, /本次托管报告/);
  assert.match(text, /22:00:00 → 2026\/12\/18 08:00:00/);
  assert.match(text, /完成任务 3 个/);
  assert.match(text, /累计消耗 5 小时额度约 30%/);
  assert.match(text, /替你攒下的通知（共 2 条/);
  assert.match(text, /【Codex 额度】/);
  assert.match(text, /05:33/);
  assert.match(text, /我自己拍板的事（1 件/);
  assert.match(text, /锁屏 1 次/);
  assert.match(text, /已阻止系统睡眠/);
});

test('server wires caretaker deferral and exit report, and drops the morning report', () => {
  const server = fs.readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');
  // notify() 里静音分支 + 历史原因
  assert.match(server, /caretakerActive\(config\) && !caretakerNoticeIsLive/);
  assert.match(server, /reason:'caretaker-deferred'/);
  // 退出时发报告，进入时拍快照
  assert.match(server, /sendCaretakerSessionReport\(\)/);
  assert.match(server, /config\.caretakerSessionStart = statsCounters/);
  assert.match(server, /notificationType: 'caretaker_report'/);
  assert.match(server, /caretakerReportSentFor/);
  // 早报调用已移除（函数体不再被巡检调用）
  assert.doesNotMatch(server, /\n\s*maybeSendMorningReport\(\);/);
});
