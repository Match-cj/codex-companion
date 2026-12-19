// 托管「批次收口」判定（纯函数，不碰网络 / 配置 / 凭据）。
// 两件事（用户拍板 2026-12-19）：
// 1) 托管中因额度用尽中断、且已登记「额度恢复自动续跑」的失败，不再推通知——
//    软件会自动接上，通知只会制造恐慌；没登记成功一律照常通知，绝不静默丢任务。
// 2) 托管判定「这一批没活了」（连续 N 轮无实质产出）时实时通知一次，分两条：
//    正常收口 → 「这一批做完了」；其它 → 「停住了，你瞄一眼」。不攒到早上报告。
//
// 为什么不用「任务数归零」当信号：桌面 Codex 里手动开的活不进 Companion 的任务表，
// 那个数从一开始就是 0，归零无从谈起。真正可靠的信号是托管自己的 idle-limit stop。

export const CARETAKER_BATCH_DEFAULT_VERSION = 1;

// 默认开启迁移：老配置没有这个字段，靠一次性版本标记打开；打标后尊重用户手动关闭。
export function migrateCaretakerBatch(storedConfig) {
  const stored = storedConfig && typeof storedConfig === 'object' ? storedConfig : {};
  if (stored.caretakerBatchDefaultVersion === CARETAKER_BATCH_DEFAULT_VERSION) return {};
  return { caretakerBatchFinishEnabled: true, caretakerBatchDefaultVersion: CARETAKER_BATCH_DEFAULT_VERSION };
}

// 额度用尽失败通知是否抑制。
// 只有四个条件同时满足才抑制：托管中 + 开关开 + 确实是额度用尽 + 已登记自动续跑。
// 任一条不满足都照常通知——尤其「没登记成功」，静默掉会让用户以为任务还在跑。
export function quotaFailureNoticeDecision({
  caretakerActive = false,
  resumeEnabled = true,
  isQuotaExhausted = false,
  resumeRegistered = false,
} = {}) {
  if (!caretakerActive) return { suppress: false, reason: 'not-caretaker' };
  if (resumeEnabled === false) return { suppress: false, reason: 'resume-disabled' };
  if (!isQuotaExhausted) return { suppress: false, reason: 'not-quota' };
  if (!resumeRegistered) return { suppress: false, reason: 'no-resume-registered' };
  return { suppress: true, reason: 'auto-resume-pending' };
}

// Codex 明确表达「全做完了」的措辞。ADVANCE_PROMPT 要求每做完一项输出 [DONE]，
// 全部跑完时通常说没有更多任务 / 项目已完成。命中且有 DONE 语义才算正常收口。
const DONE_PATTERNS = [
  /\[\s*ALL\s*DONE\s*\]/i,
  /所有(任务|事项|工作).{0,8}(完成|做完|结束)/,
  /全部(任务|事项|工作).{0,8}(完成|做完|结束)/,
  /没有(更多|其它|其他|待办|剩余).{0,6}(任务|事项|工作|可做)/,
  /不再有.{0,6}(任务|事项|工作|可做)/,
  /(项目|工作|任务).{0,6}(已经|已).{0,4}(全部)?(完成|做完|收口)/,
  /无.{0,4}(待办|任务|事项|工作).{0,6}(可做|继续)/,
  /nothing (more )?(left|to do|remaining)/i,
  /all (tasks|items|work) (are )?(done|complete|completed|finished)/i,
];

// 明确卡住 / 需要人工的措辞，优先判成 stalled，哪怕文本里也带「完成」字样。
const STALLED_PATTERNS = [
  /【需人工】|需人工/,
  /卡住|卡在|无法继续|走不下去|需要(你|您|人工)(确认|介入|处理|拍板)/,
  /报错|错误|失败|exception|error|blocked|stuck/i,
];

// 托管判定停止推进时，该不该发「这一批收口」通知，以及发哪一条。
// noticeSent：同一批只发一次；有实质产出后由调用方重新武装（置 false）。
export function batchFinishNotice({
  finalText = '',
  idleRounds = 0,
  maxIdleRounds = 2,
  noticeSent = false,
  enabled = true,
} = {}) {
  if (!enabled) return { notify: false, reason: 'disabled', kind: '' };
  if (Number(idleRounds) < Number(maxIdleRounds)) return { notify: false, reason: 'not-stopped', kind: '' };
  if (noticeSent) return { notify: false, reason: 'already-sent', kind: '' };
  const text = String(finalText || '');
  const stalled = STALLED_PATTERNS.some(pattern => pattern.test(text));
  const done = DONE_PATTERNS.some(pattern => pattern.test(text));
  const kind = !stalled && done ? 'done' : 'stalled';
  return { notify: true, reason: kind, kind };
}
