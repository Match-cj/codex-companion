import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  QUOTA_CATCHUP_LOOKBACK_MS, quotaClearlyExhausted, rememberQuotaExhaustedRecent,
  forgetQuotaExhaustedRecent, pruneQuotaExhaustedRecent, quotaResumeCatchupDecision,
  quotaResumePendingSummary, cancelQuotaResume,
} from '../quota-resume-catchup.mjs';

const NOW = Date.parse('2026-12-24T05:40:00Z');
const server = fs.readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');
const widget = fs.readFileSync(new URL('../Quota Widget WPF.ps1', import.meta.url), 'utf8');

const exhausted = (over = {}) => ({
  id: 'a1', name: '品牌组', display_name: '品牌组', is_active: true,
  usage: { primary_used_percent: 100, secondary_used_percent: 28, ...(over.usage || {}) },
});
const usable = () => exhausted({ usage: { primary_used_percent: 19, secondary_used_percent: 51 } });

test('quotaClearlyExhausted: only fresh, explicit exhaustion counts', () => {
  assert.equal(quotaClearlyExhausted(exhausted()), true);
  assert.equal(quotaClearlyExhausted(exhausted({ usage: { primary_used_percent: 95, secondary_used_percent: 10 } })), true);
  assert.equal(quotaClearlyExhausted(exhausted({ usage: { primary_used_percent: 20, secondary_used_percent: 100 } })), true);
  assert.equal(quotaClearlyExhausted(usable()), false);
  assert.equal(quotaClearlyExhausted(exhausted({ usage: { primary_used_percent: 100, cached: true } })), false);
  assert.equal(quotaClearlyExhausted(exhausted({ usage: { primary_used_percent: 100, error: '504' } })), false);
  assert.equal(quotaClearlyExhausted({ usage: {} }), false);
  assert.equal(quotaClearlyExhausted(null), false);
});

test('recent exhaustion ledger remembers, forgets and prunes by lookback', () => {
  const first = rememberQuotaExhaustedRecent({}, { threadId: 't1', at: NOW - 4 * 3600000, title: '全量 Jest' });
  assert.equal(first.added, true);
  const second = rememberQuotaExhaustedRecent(first.recent, { threadId: 't2', at: NOW, title: '修复回归' });
  assert.equal(second.added, true);
  assert.equal(rememberQuotaExhaustedRecent(second.recent, { threadId: '' }).added, false);
  assert.equal(Object.keys(second.recent).length, 2);
  const forgotten = forgetQuotaExhaustedRecent(second.recent, 't2');
  assert.equal(forgotten.removed, true);
  assert.equal(forgetQuotaExhaustedRecent(forgotten.recent, 't2').removed, false);
  const pruned = pruneQuotaExhaustedRecent(second.recent, { now: NOW });
  assert.deepEqual(Object.keys(pruned), ['t2']);
  assert.equal(QUOTA_CATCHUP_LOOKBACK_MS, 3 * 3600 * 1000);
});

test('enter-caretaker catch-up registers only the most recent single conversation when quota is exhausted', () => {
  const recent = rememberQuotaExhaustedRecent(
    rememberQuotaExhaustedRecent({}, { threadId: 'old', at: NOW - 2 * 3600000, title: '老对话' }).recent,
    { threadId: 'latest', at: NOW - 60000, title: '当前任务' },
  ).recent;
  const decision = quotaResumeCatchupDecision({ pending: {}, recent, active: exhausted(), now: NOW });
  assert.equal(decision.reason, 'registered');
  assert.equal(decision.entry.threadId, 'latest');
  assert.equal(decision.entry.title, '当前任务');
  assert.equal(decision.entry.accountName, '品牌组');
  assert.equal(decision.entry.source, 'caretaker-enter-catchup');
  assert.deepEqual(Object.keys(decision.pending), ['latest']);
});

test('catch-up stays quiet on usable quota, stale events, disabled switch or existing pending', () => {
  const recent = rememberQuotaExhaustedRecent({}, { threadId: 't1', at: NOW - 60000 }).recent;
  assert.equal(quotaResumeCatchupDecision({ recent, active: usable(), now: NOW }).reason, 'quota-not-exhausted');
  assert.equal(quotaResumeCatchupDecision({ recent, active: exhausted(), now: NOW, enabled: false }).reason, 'disabled');
  assert.equal(quotaResumeCatchupDecision({ recent, active: exhausted(), now: NOW + 4 * 3600000 }).reason, 'no-recent-exhaustion');
  const pending = { t1: { threadId: 't1', at: NOW - 60000 } };
  assert.equal(quotaResumeCatchupDecision({ pending, recent, active: exhausted(), now: NOW }).reason, 'already-pending');
  assert.equal(quotaResumeCatchupDecision({ pending: {}, recent: {}, active: exhausted(), now: NOW }).reason, 'no-recent-exhaustion');
});

test('cancel clears pending and the matching recent record so it cannot resurface', () => {
  const recent = rememberQuotaExhaustedRecent({}, { threadId: 't1', at: NOW - 60000, title: '全量 Jest' }).recent;
  const { pending } = quotaResumeCatchupDecision({ pending: {}, recent, active: exhausted(), now: NOW });
  assert.equal(quotaResumePendingSummary(pending, recent).count, 1);
  assert.equal(quotaResumePendingSummary(pending, recent).entries[0].title, '全量 Jest');
  const canceled = cancelQuotaResume(pending, recent);
  assert.equal(canceled.removed.length, 1);
  assert.equal(quotaResumePendingSummary(canceled.pending, canceled.recent).count, 0);
  assert.equal(Object.keys(canceled.recent).length, 0);
  assert.equal(quotaResumeCatchupDecision({ pending: canceled.pending, recent: canceled.recent, active: exhausted(), now: NOW }).reason, 'no-recent-exhaustion');
});

test('server wires catch-up into caretaker enter/exit, session monitor, manual message and cancel API', () => {
  assert.match(server, /rememberQuotaExhaustedRecent, forgetQuotaExhaustedRecent, pruneQuotaExhaustedRecent, quotaResumeCatchupDecision, quotaResumePendingSummary, cancelQuotaResume/);
  assert.match(server, /caretakerQuotaExhaustedRecent: \{\}/);
  const enterBlock = server.slice(server.indexOf('function notifyCaretakerStateChange()'), server.indexOf('function sendCaretakerSessionReport()'));
  assert.match(enterBlock, /quotaResumeCatchupDecision\(\{/);
  assert.match(enterBlock, /caretakerQuotaResumeEnabled !== false/);
  assert.match(enterBlock, /cancelQuotaResume\(config\.caretakerQuotaResumePending, config\.caretakerQuotaExhaustedRecent\)/);
  assert.match(server, /isQuotaExhaustedText\(`\$\{message\}\\n\$\{rawError\}`\)/);
  const promptBlock = server.slice(server.indexOf('function observeSessionPrompt('), server.indexOf('function conversationTitle('));
  assert.match(promptBlock, /cancelQuotaResume\(config\.caretakerQuotaResumePending, recent, threadId\)/);
  assert.match(server, /quotaResumePending:quotaResumePendingSummary\(config\.caretakerQuotaResumePending, config\.caretakerQuotaExhaustedRecent\)/);
  assert.match(server, /u\.pathname==='\/api\/caretaker\/quota-resume\/cancel'/);
});

test('widget shows pending wait state and offers cancel entry', () => {
  assert.match(widget, /等待额度恢复：\$waitCount 个对话（点此取消）/);
  assert.match(widget, /等额度恢复自动继续：\$waitCount 个对话/);
  assert.match(widget, /\/api\/caretaker\/quota-resume\/cancel/);
  assert.match(widget, /\$script:CaretakerItems\['resumeWait'\]/);
});
