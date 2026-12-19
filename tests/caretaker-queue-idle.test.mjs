import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  migrateCaretakerQueueIdle, queueIdleNoticeDecision,
} from '../caretaker-queue-idle.mjs';

// ---------- 队列跑空收口：客观判据，不读文字 ----------

test('queue idle: never notifies while any task is running or queued', () => {
  const d = queueIdleNoticeDecision({ caretakerActive: true, activeTaskCount: 1, sawTask: true, idleMs: 999999 });
  assert.equal(d.notify, false);
  assert.equal(d.reason, 'busy');
});

test('queue idle: queued tasks count too (activeTaskCount > 0 means still working)', () => {
  assert.equal(queueIdleNoticeDecision({ caretakerActive: true, activeTaskCount: 2, sawTask: true, idleMs: 999999 }).notify, false);
});

test('queue idle: task waiting for quota recovery counts as not-done (no false batch-done)', () => {
  const d = queueIdleNoticeDecision({ caretakerActive: true, activeTaskCount: 0, pendingResumeCount: 1, sawTask: true, idleMs: 999999 });
  assert.equal(d.notify, false);
  assert.equal(d.reason, 'quota-resume-pending');
});

test('queue idle: no task ever seen -> no notice (just entered caretaker, nothing assigned)', () => {
  const d = queueIdleNoticeDecision({ caretakerActive: true, activeTaskCount: 0, sawTask: false, idleMs: 999999 });
  assert.equal(d.notify, false);
  assert.equal(d.reason, 'no-task-seen');
});

test('queue idle: within grace window -> no notice (advance gap / reconnection)', () => {
  const d = queueIdleNoticeDecision({ caretakerActive: true, activeTaskCount: 0, sawTask: true, idleMs: 44999, graceMs: 45000 });
  assert.equal(d.notify, false);
  assert.equal(d.reason, 'idle-grace');
});

test('queue idle: fires once when queue empty long enough', () => {
  const d = queueIdleNoticeDecision({ caretakerActive: true, activeTaskCount: 0, sawTask: true, idleMs: 45000, graceMs: 45000 });
  assert.deepEqual(d, { notify: true, reason: 'queue-empty' });
});

test('queue idle: notified once per idle stretch, never repeats', () => {
  const d = queueIdleNoticeDecision({ caretakerActive: true, activeTaskCount: 0, sawTask: true, idleMs: 90000, notified: true });
  assert.equal(d.notify, false);
  assert.equal(d.reason, 'already-notified');
});

test('queue idle: new task re-arms the notice', () => {
  const d = queueIdleNoticeDecision({ caretakerActive: true, activeTaskCount: 1, sawTask: true, idleMs: 0, notified: true });
  assert.equal(d.rearm, true);
});

test('queue idle: respects caretaker-active gate and switch', () => {
  assert.equal(queueIdleNoticeDecision({ caretakerActive: false, activeTaskCount: 0, sawTask: true, idleMs: 999999 }).reason, 'not-caretaker');
  assert.equal(queueIdleNoticeDecision({ caretakerActive: true, enabled: false, activeTaskCount: 0, sawTask: true, idleMs: 999999 }).reason, 'disabled');
});

// ---------- 迁移 ----------

test('migration turns queue-idle on once for old configs, then respects stored version', () => {
  assert.deepEqual(migrateCaretakerQueueIdle({}), { caretakerQueueIdleEnabled: true, caretakerQueueIdleDefaultVersion: 1 });
  assert.deepEqual(migrateCaretakerQueueIdle({ caretakerQueueIdleDefaultVersion: 1 }), {});
  assert.deepEqual(migrateCaretakerQueueIdle({ caretakerQueueIdleDefaultVersion: 1, caretakerQueueIdleEnabled: false }), {});
});

// ---------- server 接线断言 ----------

test('server drives queue-idle from real task activity, not from reply text', () => {
  const server = readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');
  assert.match(server, /import \{ migrateCaretakerQueueIdle, queueIdleNoticeDecision \} from '\.\/caretaker-queue-idle\.mjs'/);
  // 默认字段 + 迁移
  assert.match(server, /caretakerQueueIdleEnabled: true/);
  assert.match(server, /migrateCaretakerQueueIdle\(storedConfig\)/);
  // 判据来自客观任务数，不是 finalText
  const fnStart = server.indexOf('function checkCaretakerQueueIdle()');
  const fn = server.slice(fnStart, server.indexOf('// 托管切号后，在桌面端前台', fnStart));
  assert.match(fn, /publicTaskActivity\(\)\.length/);
  // 待额度续跑的任务也算「还没做完」，不能误报队列空
  assert.match(fn, /Object\.keys\(config\.caretakerQuotaResumePending \|\| \{\}\)\.length/);
  assert.match(fn, /pendingResumeCount/);
  assert.match(fn, /queueIdleNoticeDecision/);
  assert.match(fn, /caretaker_batch_done/);
  assert.doesNotMatch(fn, /finalText/);
  // 挂在 15 秒巡检上
  assert.match(server, /checkCaretakerQueueIdle\(\);\s*\/\/ 队列跑空收口|checkCaretakerQueueIdle\(\);/);
  // 进入托管时重置信号，不继承上一批
  assert.match(server, /caretakerQueueIdleSawTask = false/);
});

test('caretaker-report whitelists queue-idle finish notice so it is not deferred', () => {
  const src = readFileSync(new URL('../caretaker-report.mjs', import.meta.url), 'utf8');
  assert.match(src, /'caretaker_batch_done'/);
});
