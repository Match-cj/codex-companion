// 桌面 Codex 决策卡提醒（2026-12-16 v1.0.101）
// 背景：用户在 Codex 桌面手动开的会话里，Codex 会弹「问题+选项」的决策卡等人拍板，
// 不答复就一直卡着。Companion 的会话文件监视器原本只认 completion/token/image，
// 完全无视这类卡，用户只能干等。本模块从会话 jsonl 里识别这些卡、生成提醒文案和去重键。
// 只做提醒，不自动答复：自动答复需要接管/关闭桌面 Codex，且等于替用户拍板有后果的决定。

// Codex 把决策卡写成 response_item.function_call，name=request_user_input_async，
// arguments 是 JSON 字符串：{ questions:[{title, question?, options:[...] }]
export function decisionCardFromEvent(event) {
  if (!event || event.type !== 'response_item') return null;
  const payload = event.payload;
  if (!payload || payload.type !== 'function_call') return null;
  const name = String(payload.name || '');
  if (!/^request_user_input(?:_async)?$/.test(name)) return null;
  let args;
  try { args = typeof payload.arguments === 'string' ? JSON.parse(payload.arguments) : payload.arguments; } catch { return null; }
  const questions = Array.isArray(args?.questions) ? args.questions : [];
  if (!questions.length) return null;
  const parsed = questions.map((q, index) => {
    const title = String(q?.title ?? '').trim();
    const question = String(q?.question ?? '').trim();
    const options = Array.isArray(q?.options) ? q.options.map(option => String(option ?? '').trim()).filter(Boolean) : [];
    return { index, title, question, options };
  }).filter(q => q.title || q.question);
  if (!parsed.length) return null;
  return {
    callId: String(payload.id || '').trim(),
    questions: parsed,
  };
}

// 答复标记：<send_user_message_question_reply> 里的 questionItemId 形如
// ["request_user_input_async","call_xxx",0]。只要拿到 call id 就知道这张卡答过了。
export function answeredCallIdsFromText(text) {
  const ids = new Set();
  const raw = String(text || '');
  if (!raw.includes('send_user_message_question_reply')) return ids;
  const regex = /call_[a-z0-9]+/gi;
  let match;
  while ((match = regex.exec(raw))) ids.add(match[0]);
  return ids;
}

// 去重键用 callId 就够（全局唯一），没有时用 对话+问题首句 兜底。
export function decisionCardKey(card, threadId = '') {
  if (!card) return '';
  if (card.callId) return `call:${card.callId}`;
  const first = card.questions?.[0] || {};
  return `text:${threadId}:${String(first.title || first.question || '').slice(0, 120)}`;
}

export function formatDecisionCardNotice(card, label = 'Codex 对话') {
  if (!card) return '';
  const lines = [`🙋 ${label} 卡在决策卡上了，需要你去点一下才能继续`];
  for (const q of card.questions || []) {
    const heading = q.title || q.question;
    if (heading) lines.push('', heading);
    if (q.options?.length) {
      q.options.forEach((option, i) => lines.push(`  ${i + 1}. ${option}`));
    }
  }
  lines.push('', '打开桌面上的 Codex，选一个答案或自己回复，任务才会继续。');
  return lines.join('\n');
}

// 清理账本：只留最近 N 条，避免 config 无限增长。
export function trimDecisionLedger(ledger, max = 200) {
  if (!ledger || typeof ledger !== 'object' || Array.isArray(ledger)) return {};
  const entries = Object.entries(ledger).filter(([, value]) => value && typeof value === 'object');
  if (entries.length <= max) return { ...ledger };
  entries.sort((a, b) => Number(b[1].at || 0) - Number(a[1].at || 0));
  return Object.fromEntries(entries.slice(0, max));
}
