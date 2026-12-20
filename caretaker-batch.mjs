// 托管「额度用尽失败通知抑制」判定（纯函数，不碰网络 / 配置 / 凭据）。
// 规则（用户拍板 2026-12-19）：托管中因额度用尽中断、且已登记「额度恢复自动续跑」的失败，
// 不再推通知——软件会自动接上，通知只会制造恐慌；没登记成功一律照常通知，绝不静默丢任务。
//
// 注：旧的「猜文字判断批次收口」（batchFinishNotice / DONE_PATTERNS / STALLED_PATTERNS）
// 与配套迁移字段在 v1.0.123 收口判据改成「客观任务数」后已全部废弃，v1.0.127 清理删除。
// 收口判据见 caretaker-queue-idle.mjs。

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
