// 托管「队列跑空」收口判定（2026-12-19 用户拍板重做）。
// 判据只用客观信号，不再读 Codex 的回复文字：
//   - activeTaskCount：系统里「进行中 / 排队中」的任务数（publicTaskActivity，桌面真实会话 + 任务表）。
//   - pendingResumeCount：等额度恢复后自动续跑的任务数（caretakerQuotaResumePending）。这类任务 turn 已中断，
//     不在进行中列表里，但「没做完」——2026-12-19 用户核对任务后拍板：算还没做完，不能误报「这一批做完了」。
// 规则：托管开着 + 开关开 + 曾经有过任务 + 现在没有在跑/排队的任务 + 没有待续跑的任务 + 已连续空了一段时间 → 通知一次「这一批做完了」。
// 不通知的情况：还有任务在跑/排队（含手动点继续、排队、自动推进）；有任务等额度恢复续跑；从没见过任务（刚开托管还没派活）；空窗不够长（推进间隙）。
// 通知一次后要 distinct 去重，直到又有任务进来才重新武装——避免空转时每 15 秒刷一条。
// 全部是纯函数，不碰网络 / 配置 / 时钟，副作用（通知、落盘）在 server.mjs 里接。

export const CARETAKER_QUEUE_IDLE_DEFAULT_VERSION = 1;

// 默认开启迁移：老配置没有这个字段，靠一次性版本标记打开；打标后尊重用户手动关闭。
export function migrateCaretakerQueueIdle(storedConfig) {
  const stored = storedConfig && typeof storedConfig === 'object' ? storedConfig : {};
  if (stored.caretakerQueueIdleDefaultVersion === CARETAKER_QUEUE_IDLE_DEFAULT_VERSION) return {};
  return { caretakerQueueIdleEnabled: true, caretakerQueueIdleDefaultVersion: CARETAKER_QUEUE_IDLE_DEFAULT_VERSION };
}

// 此刻是否该推「这一批做完了」。
// caretakerActive: 托管是否生效；enabled: 功能开关
// activeTaskCount: 当前进行中/排队任务数；pendingResumeCount: 等额度恢复后续跑的任务数
// sawTask: 本次托管是否见过任务
// idleMs: 已连续空了多久；graceMs: 空多久才算「没活了」（跨过自动推进间隙）
// sessionIdleMs: 最近一次会话文件真实写入距今多久（v1.0.148 忙碌心跳）；sessionBusyMs: 多久以内算还在忙
// notified: 这一轮空闲是否已经通知过
export function queueIdleNoticeDecision({
  caretakerActive = false,
  enabled = true,
  activeTaskCount = 0,
  pendingResumeCount = 0,
  sawTask = false,
  idleMs = 0,
  graceMs = 45000,
  sessionIdleMs = Infinity,
  sessionBusyMs = 90000,
  notified = false,
} = {}) {
  if (!caretakerActive) return { notify: false, reason: 'not-caretaker' };
  if (!enabled) return { notify: false, reason: 'disabled' };
  if (activeTaskCount > 0) return { notify: false, reason: 'busy', rearm: notified };
  // 等额度恢复续跑的任务算「还没做完」：turn 中断了所以不在进行中列表，但会自己接上。
  if (pendingResumeCount > 0) return { notify: false, reason: 'quota-resume-pending', rearm: notified };
  // Codex 还在写会话日志（执行命令 / 跑子代理）＝还在忙：看不到任务也不算空（2026-12-27 误报修复）。
  if (Number(sessionIdleMs) < Number(sessionBusyMs)) return { notify: false, reason: 'session-active', rearm: notified };
  if (!sawTask) return { notify: false, reason: 'no-task-seen' };
  if (Number(idleMs) < Number(graceMs)) return { notify: false, reason: 'idle-grace' };
  if (notified) return { notify: false, reason: 'already-notified' };
  return { notify: true, reason: 'queue-empty' };
}
