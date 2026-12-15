// A warm-up used to be reported as successful as soon as the Codex turn
// completed -- the code never checked whether a 5-hour window actually
// started. If the account was showing a stale reset timestamp, the user saw
// "预热完成，窗口已开始计时" while nothing had moved. These pure helpers
// compare the window before and after and say what really happened.

function clock(seconds, now = Date.now()) {
  if (!Number.isFinite(seconds) || seconds <= 0) return '';
  return new Date(seconds * 1000).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
}

function numberOrNull(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Decide whether a warm-up really opened a fresh 5-hour window.
 * Returns { started, reason, message, beforeResetAt, afterResetAt,
 *           resetAt, startedAt }.
 */
export function verifyWarmupWindow(before, after, { now = Date.now(), name = '' } = {}) {
  const nowSec = Math.floor(now / 1000);
  const beforeReset = numberOrNull(before?.primary_resets_at) || 0;
  const afterReset = numberOrNull(after?.primary_resets_at) || 0;
  const minutes = numberOrNull(after?.primary_window_minutes) || 300;
  const startedAt = afterReset ? afterReset - minutes * 60 : 0;
  const who = name ? `【${name}】` : '';
  const base = { beforeResetAt: beforeReset, afterResetAt: afterReset, resetAt: afterReset, startedAt };

  if (!afterReset) {
    return {
      ...base, started: false, reason: 'usage_unreadable',
      message: `${who}预热请求已发出，但额度时间还没读回来。稍后会自动刷新；这次结果已记入预热日志，不会假装成功。`,
    };
  }
  if (afterReset <= nowSec) {
    return {
      ...base, started: false, reason: 'usage_stale',
      message: `${who}预热请求已发出，读回来的还是上一次的旧额度（${clock(afterReset, now)} 已过）。稍后自动刷新即可看到新窗口；结果已记入预热日志。`,
    };
  }
  if (afterReset === beforeReset) {
    return {
      ...base, started: false, reason: 'window_unchanged',
      message: `${who}预热请求已发出，但 5 小时窗口没有从现在开始：重置时间仍是 ${clock(afterReset, now)}（预热前也是这个时间）。没有白白提前重置。常见原因是这个账号当时已经在计时、或这次请求没被计费；详情看预热日志，可稍后再试。`,
    };
  }
  // 关键：重置时间变了 ≠ 这次预热启动的。5 小时窗口是自然滚动的，若恰好在预热前后
  // 撞上自然重置，before != after 会让这里误报「预热成功」，还说「从这次请求开始计时」——
  // 用户 14:05 发出的请求、窗口却是 14:00 开始的，就是这种假成功。
  // 只有窗口开始时间与本次请求时间足够接近（默认 10 分钟内），才算这次真启动了窗口。
  const graceMs = 10 * 60 * 1000;
  if (startedAt && Math.abs(now - startedAt * 1000) > graceMs) {
    return {
      ...base, started: false, reason: 'natural_reset',
      message: `${who}预热请求已发出，但这次没有启动新窗口：读回的窗口 ${clock(startedAt, now)} 就开始（不是本次请求时间），只是刚好赶上了自然重置。预热不会让重置变快，稍后会自动刷新。`,
    };
  }
  return {
    ...base, started: true, reason: 'window_started',
    message: `${who}预热成功：5 小时窗口 ${clock(startedAt, now)} 开始 · ${clock(afterReset, now)} 重置（从这次请求开始计时）。`,
  };
}

export function isTransientWarmupError(error) {
  const text = String(error?.message || error || '').toLowerCase();
  // "Selected model is at capacity" is a temporary server-side overload,
  // not a bad account. It is safe to retry a throwaway warm-up request.
  return /timeout|timed out|超时|etimedout|econn|enotfound|eai_again|fetch failed|network|网络|socket hang up|502|503|504|at capacity|model.*capacity|模型繁忙|繁忙|too many requests|rate.?limit/i.test(text);
}

/**
 * 预热失败后的重试决策（纯函数，方便测试）。
 * 只对明确的临时失败重试（网络/超时/模型繁忙）；凭据不全、周额度耗尽等
 * 永久性错误不重试，免得白等。
 * 返回 { retry, delayMs, attempt }，attempt 从 1 起算（表示将进行第几次尝试）。
 * 每次尝试都在一次性隔离进程里跑，绝不碰用户桌面的 Codex 窗口。
 */
export function warmupRetryDecision(error, { attempt = 1, maxAttempts = 3, baseDelayMs = 2500 } = {}) {
  const n = Number.isFinite(attempt) ? Math.max(1, Math.round(attempt)) : 1;
  const cap = Number.isFinite(maxAttempts) ? Math.max(1, Math.round(maxAttempts)) : 3;
  if (!isTransientWarmupError(error) || n >= cap) return { retry: false, delayMs: 0, attempt: n };
  const delay = Math.min(15000, Number.isFinite(baseDelayMs) ? baseDelayMs : 2500) * n;
  return { retry: true, delayMs: delay, attempt: n + 1 };
}
