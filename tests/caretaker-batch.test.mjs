import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { quotaFailureNoticeDecision } from '../caretaker-batch.mjs';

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

// ---------- server 接线断言 ----------

test('server wires quota-failure suppression into both notification paths', () => {
  const server = readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');
  assert.match(server, /import \{ quotaFailureNoticeDecision \} from '\.\/caretaker-batch\.mjs'/);
  // 旧批次收口死代码已清理干净，不得残留
  assert.doesNotMatch(server, /batchFinishNotice/);
  assert.doesNotMatch(server, /migrateCaretakerBatch/);
  assert.doesNotMatch(server, /caretakerBatchFinishEnabled/);
  assert.doesNotMatch(server, /caretakerBatchNoticeSent/);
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
  // 批次收口判据已从「猜文字」改为「看真实任务数」，见 caretaker-queue-idle.test.mjs；
  // 旧的 batchFinishNotice 猜文字实现已在 v1.0.130 彻底删除，上面有 doesNotMatch 反向断言守住。
});

test('caretaker-report whitelists queue-idle finish notice so it is not deferred', () => {
  const src = readFileSync(new URL('../caretaker-report.mjs', import.meta.url), 'utf8');
  assert.match(src, /'caretaker_batch_done'/);
});

test('version bumped', () => {
  const server = readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');
  assert.match(server, /const APP_VERSION = '1\.0\.137'/);
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.version, '1.0.137');
  const widget = readFileSync(new URL('../Quota Widget WPF.ps1', import.meta.url), 'utf8');
  assert.match(widget, /\$script:AppVersion='1\.0\.137'/);
});
