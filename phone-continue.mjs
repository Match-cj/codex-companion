// 手机「继续 / OK」走前台发送的决策逻辑（纯函数，可单测）。
//
// 背景：以前在手机回复 OK 表情或「继续」，后台用 codex CLI 精确续那个
// threadId，但会撞 active-writer 冲突、把用户桌面 Codex 关掉塞进后台
// （用户明确反感的「窗口突然没了、进后台」）。改成：这类「无实质内容的
// 继续信号」优先在前台 Codex 输入框发一句推进话术，Codex 原地续跑；
// 只有带实际内容的消息才继续走后台按 threadId 精确发送。
//
// 铁律：只有「纯继续信号」才前台。一旦消息里有真实指令（改文件、回答
// 问题、贴截图），必须走后台精确送到对应对话，绝不能拿固定话术替代。

// 推进话术：简洁、封闭、不给反问空间；与托管自动推进共用同一段。
export const PHONE_FOREGROUND_PROMPT = '继续往下推进，恢复本轮任务并完成剩余工作。';

// 把一段文字归一化成可判定的短语：去掉空白和常见句读标点。
function normalizePhrase(text) {
  return String(text || '').trim().replace(/[\s。.!！～~，,、]/g, '').toLowerCase();
}

const CONTINUE_WORDS = new Set([
  '继续', 'ok', 'okay', '好的', '好', '嗯', '对', '可以',
  '接着', '往下推进', '继续推进', '继续往下推进', '继续往下推进恢复本轮任务并完成剩余工作',
  'go', 'goon', 'continue', 'proceed', 'yes', 'y',
]);

// 这段手机消息是不是「纯继续信号」（没有实质指令）？
// 带图片的消息 input 会含 localImage，直接判定为非继续。
export function isPhoneContinueSignal(input) {
  const parts = Array.isArray(input) ? input : [];
  if (!parts.length) return false;
  if (parts.some(part => part && part.type !== 'text')) return false;
  const texts = parts.map(part => String(part?.text || '')).join('\n');
  const normalized = normalizePhrase(texts);
  if (!normalized) return false;
  return CONTINUE_WORDS.has(normalized);
}

// 是否允许走前台：显式开关关闭时不走；其它条件（桌面是否开着、_window_
// 是否匹配）由调用方在真正发送前确认，这里只做无副作用的策略判定。
export function phoneForegroundDecision({ enabled = true, isContinueSignal = false } = {}) {
  if (!isContinueSignal) return { foreground: false, reason: 'has-real-content' };
  if (enabled === false) return { foreground: false, reason: 'disabled' };
  return { foreground: true, reason: 'ok' };
}

// 老用户迁移：改了 defaultConfig 不等于老配置生效（saveConfig 会整包回写盖掉
// 新默认）。用一次性版本标记把「默认开启」补进老配置，并回写落盘。
export const PHONE_FOREGROUND_DEFAULT_VERSION = 1;
export function migratePhoneContinueForeground(stored = {}) {
  if (Number(stored?.phoneContinueForegroundDefaultVersion || 0) >= PHONE_FOREGROUND_DEFAULT_VERSION) return {};
  return {
    phoneContinueForegroundEnabled: stored?.phoneContinueForegroundEnabled !== false,
    phoneContinueForegroundDefaultVersion: PHONE_FOREGROUND_DEFAULT_VERSION,
  };
}
