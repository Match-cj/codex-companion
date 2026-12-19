// 托管期间的「免打扰 + 结束报告」（2026-12-17 v1.0.111）
// 规则（用户拍板 2026-12-17）：托管生效时，会卡住任务或必须本人知晓的通知照常推飞书——
// 决策卡(task_approval)、锁屏(caretaker_lock)、任务失败(task_failed)、
// 长时间无进展(task_stalled)、以及托管自身生命周期；其余（额度、预热、任务
// 开始/完成、自动接管、上下文…）一律不推，攒进 config.caretakerDeferredNotices，
// 退出托管时在「本次托管报告」里一次性列出来。
// ⚠️ task_completed 不在此列：用户明确要「这一批全部做完、托管没活了」才推一次（批次收口 caretaker_batch_done/stalled），
// 不是每完成一条就推。v1.0.121 曾误加进实时白名单，v1.0.125 撤销。
// 纯函数，不碰配置、不碰网络；副作用在 server.mjs 接。

// 这些类型即使在托管中也照常推送。
// - task_approval：桌面决策卡 / 后台等人拍板，不处理就一直卡着
// - caretaker_lock：锁屏，Codex 无法自动解锁，任务会停
// - task_failed：任务最终失败（含额度用尽自动切号失败），人要知道
// - task_stalled：长时间无进展，可能是繁忙/重连/真卡住，给一次提醒（同一轮去重）
// - caretaker_start/stop/lock/report：托管自身的生命周期与报告，必须让用户看见
const CARETAKER_LIVE_TYPES = new Set([
  'task_approval', 'caretaker_lock', 'task_failed', 'task_stalled',
  'caretaker_start', 'caretaker_stop', 'caretaker_report',
  // 批次收口：用户明确要「做完就通知，别攒到早上」（2026-12-19）。
  'caretaker_batch_done', 'caretaker_batch_stalled',
]);

// 托管中这条通知是否要照常推送。type = notificationType() 算出来的类型，
// explicit = 调用方显式传进来的 notificationType（托管 lifecycle 用的是自定义值，
// 没注册进 notificationRules，算出来的 type 可能是空，所以两个都要看）。
export function caretakerNoticeIsLive({ type = '', explicit = '' } = {}) {
  return CARETAKER_LIVE_TYPES.has(String(type || '')) || CARETAKER_LIVE_TYPES.has(String(explicit || ''));
}

const COUNTERS = ['completed', 'advances', 'switches', 'redeems', 'retries', 'quotaPrimary', 'quotaWeekly'];

// 进入托管时给统计拍个快照，退出时算增量 => 报告说的是「本次托管」，不是当天累计。
export function statsCounters(stats, now = Date.now()) {
  const base = stats && typeof stats === 'object' ? stats : {};
  const out = { at: now, dayKey: String(base.dayKey || ''), startedAt: Number(base.startedAt) || now };
  for (const key of COUNTERS) out[key] = Number(base[key]) || 0;
  return out;
}

// 跨了托管日（stats 被重置）就用当前值兜底，别把负数写进报告。
export function sessionStatsDelta(start, nowStats) {
  const current = statsCounters(nowStats);
  if (!start || typeof start !== 'object') return { ...current, full: true };
  if (start.dayKey && current.dayKey && start.dayKey !== current.dayKey) return { ...current, full: true };
  const delta = { at: current.at, dayKey: current.dayKey, startedAt: Number(start.startedAt) || current.startedAt, full: false };
  for (const key of COUNTERS) delta[key] = Math.max(0, current[key] - (Number(start[key]) || 0));
  return delta;
}

function shortBody(body, max = 90) {
  const oneLine = String(body || '').replace(/\s+/g, ' ').trim();
  return oneLine.length > max ? `${oneLine.slice(0, max)}…` : oneLine;
}

// 汇总成一段中文报告。deferred 是 [{time, appName, body}]，已按时间排好。
export function formatCaretakerSessionReport({
  delta = {}, startedAt = '', endedAt = '', deferred = [], decisions = [], session = null,
} = {}) {
  let text = `🤖 本次托管报告（${startedAt} → ${endedAt}）\n`;
  text += `完成任务 ${Number(delta.completed) || 0} 个 · 自动推进 ${Number(delta.advances) || 0} 次 · 切号 ${Number(delta.switches) || 0} 次 · 用掉重置卡 ${Number(delta.redeems) || 0} 张 · 点重试 ${Number(delta.retries) || 0} 次；`
    + `累计消耗 5 小时额度约 ${Math.round(Number(delta.quotaPrimary) || 0)}%、周额度约 ${Math.round(Number(delta.quotaWeekly) || 0)}%。`;

  if (session && typeof session === 'object') {
    const locks = Number(session.lockEvents) || 0;
    if (session.sessionLocked === true) text += ' ⚠ 结束时电脑处于锁屏状态，任务无法推进，请解锁。';
    else if (locks > 0) text += ` ⚠ 期间检测到电脑被锁屏 ${locks} 次，锁屏时任务不会推进。`;
    if (session.keepAwake === true) text += ' 已阻止系统睡眠（屏幕仍可自动关闭）。';
  }

  if (Array.isArray(deferred) && deferred.length) {
    text += `\n\n📋 托管期间替你攒下的通知（共 ${deferred.length} 条，没打扰你）：`;
    for (const item of deferred.slice(0, 40)) {
      const label = item.appName ? `【${shortBody(item.appName, 16)}】` : '';
      text += `\n• ${item.time || ''} ${label}${shortBody(item.body)}`;
    }
    if (deferred.length > 40) text += `\n…另有 ${deferred.length - 40} 条，详见网页「飞书通知」历史（标记为托管暂存）。`;
  }

  if (Array.isArray(decisions) && decisions.length) {
    text += `\n\n🤔 我自己拍板的事（${decisions.length} 件，你过目）：`;
    for (const d of decisions.slice(0, 10)) {
      text += `\n• ${shortBody(d.summary || d.kind || '一项决策', 300)}`;
      if (d.recommendation) text += `\n  我采用：${shortBody(d.recommendation, 300)}`;
    }
  }
  return text;
}
