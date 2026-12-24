import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { taskEndRefreshDue, TASK_END_REFRESH_GAP_MS } from '../task-end-quota-refresh.mjs';

const read = name => fs.readFileSync(new URL(`../${name}`, import.meta.url), 'utf8');
const server = read('server.mjs');
const widget = read('Quota Widget WPF.ps1');

// ---------- 节流判定（可证伪） ----------

test('task-end refresh fires on first completion and obeys the throttle', () => {
  assert.equal(TASK_END_REFRESH_GAP_MS, 10000);
  assert.equal(taskEndRefreshDue(1_000_000, 0), true);
  assert.equal(taskEndRefreshDue(1_000_000, null), true);
  assert.equal(taskEndRefreshDue(1_000_000, 999_000), false);
  assert.equal(taskEndRefreshDue(1_009_999, 1_000_000), false);
  assert.equal(taskEndRefreshDue(1_010_000, 1_000_000), true);
  assert.equal(taskEndRefreshDue(NaN, 0), false);
});

// ---------- 后端：所有任务结束出口都触发强制刷新 ----------

test('server triggers the existing async quota refresh on task end', () => {
  assert.match(server, /import \{ taskEndRefreshDue, TASK_END_REFRESH_GAP_MS \} from '\.\/task-end-quota-refresh\.mjs'/);
  assert.match(server, /function refreshQuotaOnTaskEnd\(\)/);
  assert.match(server, /if \(!taskEndRefreshDue\(now, lastTaskEndQuotaRefreshAt, TASK_END_REFRESH_GAP_MS\)\) return false;/);
  assert.match(server, /const result = startManualQuotaRefresh\(\);/);
});

test('notifyTurnResult (single task-end funnel) refreshes quota', () => {
  const fn = server.slice(server.indexOf('async function notifyTurnResult('), server.indexOf('async function notifyTurnResult(') + 400);
  assert.match(fn, /if \(!await markCodexTurnComplete\(turnId\)\) return;\s*if \(typeof refreshQuotaOnTaskEnd === 'function'\) refreshQuotaOnTaskEnd\(\);/);
});

test('quota-exhausted suppressed branch also refreshes quota', () => {
  const idx = server.indexOf('quota-exhausted failure notice suppressed');
  assert.ok(idx > 0);
  const block = server.slice(idx, idx + 300);
  assert.match(block, /refreshQuotaOnTaskEnd\(\);/);
});

// ---------- 浮窗：刷新完成立刻重绘 ----------

test('widget watches quota refresh completion and repaints immediately', () => {
  assert.match(widget, /\$script:LastSeenQuotaRefreshAt=0/);
  assert.match(widget, /function Poll-QuotaRefresh\{[\s\S]{0,700}\$st\.quotaRefresh[\s\S]{0,300}if\(\$hadBaseline\)\{Complete-QuotaRefresh;return\}/);
  assert.match(widget, /FromMilliseconds\(3000\);\$script:QuotaPollTimer\.Add_Tick\(\{Poll-QuotaRefresh\}\);\$script:QuotaPollTimer\.Start\(\)/);
  const complete = widget.slice(widget.indexOf('function Complete-QuotaRefresh{'), widget.indexOf('function Poll-QuotaRefresh{'));
  assert.doesNotMatch(complete, /QuotaPollTimer\.Stop\(\)/);
});
