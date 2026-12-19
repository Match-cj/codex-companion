import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  migrateCaretakerBatch, quotaFailureNoticeDecision, batchFinishNotice,
} from '../caretaker-batch.mjs';

// ---------- 额度用尽失败通知抑制 ----------

test('quota failure notice suppressed only when caretaker + enabled + quota + registered', () => {
  const full = { caretakerActive: true, resumeEnabled: true, isQuotaExhausted: true, resumeRegistered: true };
  assert.deepEqual(quotaFailureNoticeDecision(full), { suppress: true, reason: 'auto-resume-pending' });
});

test('quota failure notice never suppressed outside caretaker', () => {
  assert.equal(quotaFailureNoticeDecision({ caretakerActive: false, isQuotaExhausted: true, resumeRegistered: true }).suppress, false);
});

test('quota failure notice stays when auto-resume disabled', () => {
  assert.equal(quotaFailureNoticeDecision({ caretakerActive: true, resumeEnabled: false, isQuotaExhausted: true, resumeRegistered: true }).suppress, false);
});

test('quota failure notice stays when not a quota failure', () => {
  assert.equal(quotaFailureNoticeDecision({ caretakerActive: true, isQuotaExhausted: false, resumeRegistered: true }).suppress, false);
});

test('quota failure notice stays when resume was NOT registered (never silently drop a task)', () => {
  const d = quotaFailureNoticeDecision({ caretakerActive: true, isQuotaExhausted: true, resumeRegistered: false });
  assert.equal(d.suppress, false);
  assert.equal(d.reason, 'no-resume-registered');
});

// ---------- 批次收口通知 ----------

test('batch finish: all done wording -> done', () => {
  assert.equal(batchFinishNotice({ finalText: '所有任务已完成，没有更多待办事项可做。', idleRounds: 2, maxIdleRounds: 2 }).kind, 'done');
  assert.equal(batchFinishNotice({ finalText: '[ALL DONE] 全部完成', idleRounds: 2, maxIdleRounds: 2 }).kind, 'done');
  assert.equal(batchFinishNotice({ finalText: 'All tasks are done, nothing left to do.', idleRounds: 2, maxIdleRounds: 2 }).kind, 'done');
});

test('batch finish: stalled wording -> stalled', () => {
  assert.equal(batchFinishNotice({ finalText: '【需人工】卡在数据库连接，需要你介入处理。', idleRounds: 2, maxIdleRounds: 2 }).kind, 'stalled');
  assert.equal(batchFinishNotice({ finalText: '报错：module not found，无法继续。', idleRounds: 2, maxIdleRounds: 2 }).kind, 'stalled');
});

test('batch finish: ambiguous wording -> stalled (conservative)', () => {
  assert.equal(batchFinishNotice({ finalText: '嗯。', idleRounds: 2, maxIdleRounds: 2 }).kind, 'stalled');
});

test('batch finish: stalled wins when both patterns present', () => {
  const d = batchFinishNotice({ finalText: '所有任务已完成，但最后一步报错无法继续。', idleRounds: 2, maxIdleRounds: 2 });
  assert.equal(d.kind, 'stalled');
});

test('batch finish: only fires at idle limit, once per batch, and respects switch', () => {
  assert.equal(batchFinishNotice({ finalText: '全部完成', idleRounds: 1, maxIdleRounds: 2 }).notify, false);
  assert.equal(batchFinishNotice({ finalText: '全部完成', idleRounds: 2, maxIdleRounds: 2, noticeSent: true }).notify, false);
  assert.equal(batchFinishNotice({ finalText: '全部完成', idleRounds: 2, maxIdleRounds: 2, enabled: false }).notify, false);
  assert.equal(batchFinishNotice({ finalText: '全部完成', idleRounds: 2, maxIdleRounds: 2, noticeSent: false, enabled: true }).notify, true);
});

// ---------- 迁移 ----------

test('migration turns batch finish on once for old configs, then respects stored version', () => {
  assert.deepEqual(migrateCaretakerBatch({}), { caretakerBatchFinishEnabled: true, caretakerBatchDefaultVersion: 1 });
  assert.deepEqual(migrateCaretakerBatch({ caretakerBatchDefaultVersion: 1 }), {});
  assert.deepEqual(migrateCaretakerBatch({ caretakerBatchDefaultVersion: 1, caretakerBatchFinishEnabled: false }), {});
});

// ---------- server 接线断言 ----------

test('server wires quota-failure suppression into both notification paths', () => {
  const server = readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');
  assert.match(server, /import \{ migrateCaretakerBatch, quotaFailureNoticeDecision, batchFinishNotice \} from '\.\/caretaker-batch\.mjs'/);
  // 默认字段 + 迁移
  assert.match(server, /caretakerBatchFinishEnabled: true/);
  assert.match(server, /migrateCaretakerBatch\(storedConfig\)/);
  // 桌面会话监控失败分支：抑制判定 + 登记续跑
  const sessionBlock = server.slice(
    server.indexOf('if (!message) {', server.indexOf('async function monitorCodexSession') > -1 ? server.indexOf('async function monitorCodexSession') : 0),
    server.indexOf('const imagePaths = codexSessionImagePaths'),
  );
  assert.match(sessionBlock, /quotaFailureNoticeDecision/);
  assert.match(sessionBlock, /registerQuotaResume/);
  // 任务引擎额度用尽分支：登记后才考虑抑制
  const quotaBlock = server.slice(
    server.indexOf('async function handleQuotaExhaustedFailure'),
    server.indexOf('// 飞书里回复「切换」时使用'),
  );
  assert.match(quotaBlock, /quotaFailureNoticeDecision/);
  // 注意：批次收口通知已从「猜文字」改为「看真实任务数」，见 caretaker-queue-idle.test.mjs。
  // 这里不再断言 batchFinishNotice 接线——那个纯函数保留仅为历史兼容，server 不再用它做收口。
});

test('caretaker-report whitelists queue-idle finish notice so it is not deferred', () => {
  const src = readFileSync(new URL('../caretaker-report.mjs', import.meta.url), 'utf8');
  assert.match(src, /'caretaker_batch_done'/);
});

test('version bumped', () => {
  const server = readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');
  assert.match(server, /const APP_VERSION = '1\.0\.125'/);
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.version, '1.0.125');
  const widget = readFileSync(new URL('../Quota Widget WPF.ps1', import.meta.url), 'utf8');
  assert.match(widget, /\$script:AppVersion='1\.0\.125'/);
});
