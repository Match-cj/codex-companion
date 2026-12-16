import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { decisionCardFromEvent, answeredCallIdsFromText, decisionCardKey, formatDecisionCardNotice, trimDecisionLedger } from '../decision-notice.mjs';

function cardEvent({ id = 'call_abc123', questions } = {}) {
  return {
    type: 'response_item',
    payload: {
      type: 'function_call',
      id,
      name: 'request_user_input_async',
      arguments: JSON.stringify({ questions }),
    },
  };
}

const realQuestions = [
  { title: '实际影响：网页账号已退出时是否同步账号中心状态？', options: ['同意，标记登录已失效并同步账号中心', '暂不改前端，只先完成 Gemini 图片识别'] },
];

test('decisionCardFromEvent 识别 request_user_input_async 决策卡', () => {
  const card = decisionCardFromEvent(cardEvent({ questions: realQuestions }));
  assert.ok(card);
  assert.equal(card.callId, 'call_abc123');
  assert.equal(card.questions.length, 1);
  assert.equal(card.questions[0].options.length, 2);
  assert.match(card.questions[0].title, /网页账号已退出/);
});

test('同时识别旧名 request_user_input', () => {
  const event = cardEvent({ questions: realQuestions });
  event.payload.name = 'request_user_input';
  assert.ok(decisionCardFromEvent(event));
});

test('忽略普通 function_call / 无 questions / 坏 JSON', () => {
  assert.equal(decisionCardFromEvent({ type: 'response_item', payload: { type: 'function_call', name: 'exec', arguments: '{}' } }), null);
  assert.equal(decisionCardFromEvent(cardEvent({ questions: [] })), null);
  const broken = cardEvent({ questions: realQuestions });
  broken.payload.arguments = '{not json';
  assert.equal(decisionCardFromEvent(broken), null);
  assert.equal(decisionCardFromEvent({ type: 'event_msg', payload: {} }), null);
});

test('提醒文案列出问题和编号选项，并告诉用户要回桌面点', () => {
  const text = formatDecisionCardNotice(decisionCardFromEvent(cardEvent({ questions: realQuestions })), 'match-tools｜登录失效');
  assert.match(text, /卡在决策卡上了/);
  assert.match(text, /match-tools｜登录失效/);
  assert.match(text, /网页账号已退出/);
  assert.match(text, /1\. 同意，标记登录已失效/);
  assert.match(text, /2\. 暂不改前端/);
  assert.match(text, /打开桌面上的 Codex/);
});

test('去重键用 callId，缺 callId 时用对话+问题首句兜底', () => {
  const card = decisionCardFromEvent(cardEvent({ questions: realQuestions }));
  assert.equal(decisionCardKey(card, 'thread-1'), 'call:call_abc123');
  const noId = decisionCardFromEvent(cardEvent({ id: '', questions: realQuestions }));
  assert.equal(decisionCardKey(noId, 'thread-1'), `text:thread-1:${realQuestions[0].title.slice(0, 120)}`);
});

test('答复标记里能提取 call id，用于清账本；普通消息不误提', () => {
  const reply = '<send_user_message_question_reply>\n[{"questionItemId":"[\\"request_user_input_async\\",\\"call_ce91f88\\",0]","answer":"试试1"}]';
  const ids = answeredCallIdsFromText(reply);
  assert.ok(ids.has('call_ce91f88'));
  assert.equal(answeredCallIdsFromText('普通的一条回复').size, 0);
});

test('账本裁剪只保留最近 N 条', () => {
  const ledger = {};
  for (let i = 0; i < 10; i++) ledger[`call_${i}`] = { at: i * 1000, threadId: 't' };
  const trimmed = trimDecisionLedger(ledger, 3);
  assert.equal(Object.keys(trimmed).length, 3);
  assert.ok(trimmed.call_9);
  assert.ok(!trimmed.call_0);
});

test('用真实会话文件验证：能识别到卡、并能从答复里取回 call id', () => {
  const file = path.join(process.env.USERPROFILE || '', '.codex', 'sessions', '2026', '12', '16', 'rollout-2026-12-16T10-16-13-01a27ca2-cab9-7a33-985c-e131f80d730f.jsonl');
  if (!fs.existsSync(file)) return; // 用户换机/清理会话时跳过，不当失败
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean);
  let cards = 0;
  const cardCallIds = new Set();
  const answeredIds = new Set();
  for (const line of lines) {
    let e; try { e = JSON.parse(line); } catch { continue; }
    const card = decisionCardFromEvent(e);
    if (card) { cards += 1; cardCallIds.add(card.callId); }
    if (e?.payload?.type === 'message' && e.payload.role === 'user') {
      const text = (e.payload.content || []).map(c => c.text || '').join('');
      for (const id of answeredCallIdsFromText(text)) answeredIds.add(id);
    }
  }
  assert.ok(cards >= 1, '真实会话里至少识别到一张决策卡');
  assert.ok(answeredIds.size >= 1, '真实会话里至少有一条答复 call id');
});
