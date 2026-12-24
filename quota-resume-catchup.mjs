// 托管「没额度时点进入托管 → 等额度恢复自动继续刚才那个对话」的回看登记（2026-12-24 用户拍板）。
// 旧实现只在「额度用尽失败发生当刻、且当时托管已经开着」才登记；用户先撞上限再点托管，
// 事件已经过去，点托管又不会回头看，于是不会续跑。这里补上进入托管时的兜底回看。
//
// 原则：宁可漏登记，也不把多个旧对话一起续跑。只回看回看窗口内「最近一个」因额度用尽
// 停住的桌面对话；用户手动发消息、退出托管、或点取消，立刻撤销登记。
import { QUOTA_RESUME_RECOVERED_BELOW, registerQuotaResume, clearQuotaResume } from './quota-resume.mjs';

export const QUOTA_CATCHUP_LOOKBACK_MS = 3 * 3600 * 1000; // 3 小时内的中断才算「刚才那个」
export const QUOTA_CATCHUP_RECENT_MAX = 10;

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

// 当前号是否「明确读到额度且确实不足」。读数残缺 / 缓存 / 报错一律 false，
// 避免额度还没刷新好就把旧对话登记进等待队列。
export function quotaClearlyExhausted(active, { recoveredBelow = QUOTA_RESUME_RECOVERED_BELOW } = {}) {
  const usage = active?.usage;
  if (!usage || usage.cached || usage.error) return false;
  const primary = Number(usage.primary_used_percent);
  const weekly = Number(usage.secondary_used_percent);
  if (!Number.isFinite(primary)) return false;
  return primary >= recoveredBelow || (Number.isFinite(weekly) && weekly >= 100);
}

// 记一笔「桌面对话因额度用尽停住」，落盘保留，重启后进托管仍可回看。
export function rememberQuotaExhaustedRecent(recent, { threadId, at = Date.now(), title = '', cwd = '' } = {}) {
  const id = String(threadId || '');
  if (!id) return { recent: asObject(recent), added: false };
  const next = {
    ...asObject(recent),
    [id]: { at: Number(at) || Date.now(), title: String(title || '').slice(0, 100), cwd: String(cwd || '') },
  };
  const ranked = Object.entries(next)
    .sort((a, b) => (Number(b[1]?.at) || 0) - (Number(a[1]?.at) || 0))
    .slice(0, QUOTA_CATCHUP_RECENT_MAX);
  return { recent: Object.fromEntries(ranked), added: true };
}

// 用户手动发消息 / 取消时，撤销该对话的中断记录。
export function forgetQuotaExhaustedRecent(recent, threadId) {
  const base = asObject(recent);
  const id = String(threadId || '');
  if (!base[id]) return { recent: base, removed: false };
  const next = { ...base };
  delete next[id];
  return { recent: next, removed: true };
}

// 清掉过期的中断记录，避免账本无限堆积。
export function pruneQuotaExhaustedRecent(recent, { now = Date.now(), lookbackMs = QUOTA_CATCHUP_LOOKBACK_MS } = {}) {
  const base = asObject(recent);
  const kept = Object.entries(base).filter(([, item]) => {
    const at = Number(item?.at) || 0;
    return at > 0 && now - at <= lookbackMs && now - at >= -60000;
  });
  return Object.fromEntries(kept);
}

// 进入托管时的回看判定（纯函数，无副作用）：只挑最近一个符合条件的对话。
export function quotaResumeCatchupDecision({
  pending, recent, active, now = Date.now(),
  lookbackMs = QUOTA_CATCHUP_LOOKBACK_MS, enabled = true,
} = {}) {
  const noChange = reason => ({ pending: asObject(pending), entry: null, reason });
  if (!enabled) return noChange('disabled');
  if (!quotaClearlyExhausted(active)) return noChange('quota-not-exhausted');
  const currentPending = asObject(pending);
  const candidates = Object.entries(pruneQuotaExhaustedRecent(recent, { now, lookbackMs }))
    .sort((a, b) => (Number(b[1]?.at) || 0) - (Number(a[1]?.at) || 0));
  if (!candidates.length) return noChange('no-recent-exhaustion');
  const [threadId, item] = candidates[0];
  if (currentPending[threadId]) return noChange('already-pending');
  const usage = active.usage || {};
  const registered = registerQuotaResume(currentPending, {
    threadId,
    accountId: String(active.id || ''),
    accountName: String(active.display_name || active.alias || active.name || ''),
    primaryUsed: usage.primary_used_percent ?? null,
    weeklyUsed: usage.secondary_used_percent ?? null,
    at: Number(item.at) || now,
  });
  if (!registered.added) return noChange(registered.reason);
  const entry = { ...registered.pending[threadId], title: String(item.title || ''), source: 'caretaker-enter-catchup' };
  return { pending: { ...registered.pending, [threadId]: entry }, entry, reason: 'registered' };
}

// 供浮窗 / 完整页面显示的待续跑摘要（只给必要字段，不暴露整份配置）。
export function quotaResumePendingSummary(pending, recent) {
  const base = asObject(pending);
  const rec = asObject(recent);
  return {
    count: Object.keys(base).length,
    entries: Object.entries(base).map(([threadId, item]) => ({
      threadId,
      at: Number(item?.at) || 0,
      title: String(item?.title || rec[threadId]?.title || ''),
      accountName: String(item?.accountName || ''),
    })),
  };
}

// 取消全部或指定对话的等待恢复登记，同时清掉对应的中断记录，防止下次进托管又翻出来。
export function cancelQuotaResume(pending, recent, threadId = '') {
  const base = asObject(pending);
  const ids = threadId ? [String(threadId)].filter(id => base[id]) : Object.keys(base);
  let nextPending = base;
  let nextRecent = asObject(recent);
  for (const id of ids) {
    nextPending = clearQuotaResume(nextPending, id).pending;
    nextRecent = forgetQuotaExhaustedRecent(nextRecent, id).recent;
  }
  return { pending: nextPending, recent: nextRecent, removed: ids };
}
