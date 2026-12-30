import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { queueIdleNoticeDecision } from '../caretaker-queue-idle.mjs';
import { turnStateFromEvent, readLastSessionTurnState, readLastSessionModel, sessionModelFromEvent, latestWriteAgeMs } from '../session-turn-state.mjs';

const tmpFile = (content) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-turn-'));
  const file = path.join(dir, 'rollout.jsonl');
  fs.writeFileSync(file, content, 'utf8');
  return file;
};
const ev = (type, turn, ts) => JSON.stringify({ timestamp: ts || '2026-12-27T05:00:00.000Z', type: 'event_msg', payload: { type, turn_id: turn } });
const padding = (count) => Array.from({ length: count }, (_, i) => JSON.stringify({ timestamp: '2026-12-27T05:01:00.000Z', type: 'response_item', payload: { type: 'custom_tool_call', n: i, pad: 'x'.repeat(220) } })).join('\n');

test('turn state: recent task_started behind a bigger-than-tail body is recovered as recorded_running', async () => {
  const file = tmpFile([
    ev('task_started', 'turn-1', '2026-12-27T04:54:46.000Z'),
    padding(60),
    JSON.stringify({ timestamp: '2026-12-27T05:04:00.000Z', type: 'response_item', payload: { type: 'reasoning', text: '仍在执行命令' } }),
  ].join('\n'));
  const state = await readLastSessionTurnState(file, { chunkSize: 1024 });
  assert.equal(state.status, 'recorded_running');
  assert.equal(state.turnId, 'turn-1');
  assert.equal(state.at, Date.parse('2026-12-27T04:54:46.000Z'));
});

test('turn state: latest completion / abort wins and no turn events returns null', async () => {
  const completed = tmpFile([ev('task_started', 't1'), ev('task_complete', 't1', '2026-12-27T05:02:00.000Z'), padding(20)].join('\n'));
  assert.equal((await readLastSessionTurnState(completed, { chunkSize: 1024 })).status, 'completed');
  const aborted = tmpFile([ev('task_started', 't2'), ev('turn_aborted', 't2', '2026-12-27T05:03:00.000Z')].join('\n'));
  assert.equal((await readLastSessionTurnState(aborted)).status, 'interrupted');
  const none = tmpFile([JSON.stringify({ type: 'response_item', payload: { type: 'message' } }), 'not json at all'].join('\n'));
  assert.equal(await readLastSessionTurnState(none), null);
  assert.equal(turnStateFromEvent({ type: 'response_item', payload: { type: 'task_started' } }), null);
});

test('latestWriteAgeMs: no writes means Infinity; newest timestamp wins', () => {
  assert.equal(latestWriteAgeMs([], 5000), Infinity);
  assert.equal(latestWriteAgeMs([1000, 4800, 3000], 5000), 200);
  assert.equal(latestWriteAgeMs(new Map().values(), 5000), Infinity);
});

test('queue idle decision: a session still being written counts as busy, not done', () => {
  const busy = queueIdleNoticeDecision({ caretakerActive: true, activeTaskCount: 0, pendingResumeCount: 0, sawTask: true, idleMs: 999999, sessionIdleMs: 3000, sessionBusyMs: 90000 });
  assert.equal(busy.notify, false);
  assert.equal(busy.reason, 'session-active');
  const quiet = queueIdleNoticeDecision({ caretakerActive: true, activeTaskCount: 0, pendingResumeCount: 0, sawTask: true, idleMs: 999999, sessionIdleMs: 120000, sessionBusyMs: 90000 });
  assert.equal(quiet.notify, true);
});

test('conversation model: backwards scan recovers the real model behind a big tail body', async () => {
  const tc = (model, ts) => JSON.stringify({ timestamp: ts, type: 'turn_context', payload: { cwd: 'D:\\x', model } });
  const tu = (model, ts) => JSON.stringify({ timestamp: ts, type: 'token_usage_record', payload: { model, usage: { total_tokens: 1 } } });
  const file = tmpFile([
    tc('gpt-6.3-astra', '2026-12-30T01:00:00.000Z'),
    tu('gpt-6.3-astra', '2026-12-30T01:01:00.000Z'),
    padding(80),
  ].join('\n'));
  const found = await readLastSessionModel(file, { chunkSize: 1024 });
  assert.equal(found.model, 'gpt-6.3-astra');
  assert.equal(found.at, Date.parse('2026-12-30T01:01:00.000Z'));
  assert.equal(sessionModelFromEvent({ type: 'turn_context', payload: { model: 'deepseek-flash' } }).model, 'deepseek-flash');
  assert.equal(sessionModelFromEvent({ type: 'event_msg', payload: { type: 'task_started' } }), null);
  // 没写模型的会话返回 null，不误判
  assert.equal(await readLastSessionModel(tmpFile([ev('task_started', 't1'), padding(5)].join('\n'))), null);
});

test('server.mjs: seeds long sessions with the last turn state and treats live session writes as busy', () => {
  const server = fs.readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');
  assert.match(server, /import \{ readLastSessionTurnState, readLastSessionModel, sessionModelFromEvent, latestWriteAgeMs \} from '\.\/session-turn-state\.mjs';/);
  assert.match(server, /const codexSessionLastWriteAt = new Map\(\);/);
  assert.match(server, /const lastTurn = await readLastSessionTurnState\(file\)/);
  assert.match(server, /codexSessionLastWriteAt\.set\(file, Date\.now\(\)\);/);
  // v1.0.152：启动时和实时追加都要记下最近对话模型，供圆环判断当前通道
  assert.match(server, /const lastModel = await readLastSessionModel\(file\)/);
  assert.match(server, /const sawModel = sessionModelFromEvent\(event\);\s*\n\s*if \(sawModel\) observeConversationModel/);
  assert.match(server, /conversationModel: latestConversationModel/);
  const start = server.indexOf('function checkCaretakerQueueIdle()');
  const fn = server.slice(start, server.indexOf('// 托管切号后', start));
  assert.match(fn, /latestWriteAgeMs\(codexSessionLastWriteAt\.values\(\)\)/);
  assert.match(fn, /sessionIdleMs < sessionBusyMs/);
  assert.match(fn, /sessionIdleMs,/);
});
