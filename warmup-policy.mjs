// Codex 5-hour quota windows are anchored to the first request, not to the
// clock: while no window is open nothing is counting down, and the first
// request starts a fresh 5-hour window. Once it is running the reset timestamp
// never moves for later requests -- so warming up an already-running window
// cannot change the reset time, it only burns a little quota. That is the only
// case where a warm-up is pointless; on an idle account it starts the window.
//
// Keep this module pure so both the server and its tests can reason about the
// decision without starting a Codex process.

function clock(seconds, now = Date.now()) {
  if (!Number.isFinite(seconds) || seconds <= 0) return '';
  const date = new Date(seconds * 1000);
  return date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
}

function numberOrNull(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export function windowStart(usage) {
  const resetAt = numberOrNull(usage?.primary_resets_at);
  if (!resetAt) return 0;
  const minutes = numberOrNull(usage?.primary_window_minutes) || 300;
  return resetAt - minutes * 60;
}

/**
 * Decide whether a warm-up is worth sending at all.
 * Returns { action: 'allow' | 'skip', reason, resetAt, startedAt, message }.
 */
export function warmupDecision(usage, { now = Date.now(), accountName = '' } = {}) {
  const nowSec = Math.floor(now / 1000);
  const resetAt = numberOrNull(usage?.primary_resets_at) || 0;
  const startedAt = windowStart(usage);
  const running = resetAt > nowSec + 30;
  const fiveHourUsed = numberOrNull(usage?.primary_used_percent);
  const weeklyUsed = numberOrNull(usage?.secondary_used_percent);
  const who = accountName ? `【${accountName}】` : '';
  const base = { resetAt, startedAt };

  if (Number.isFinite(weeklyUsed) && weeklyUsed >= 100) {
    return { ...base, action: 'skip', reason: 'weekly_exhausted', message: `${who}周额度已用完，预热已跳过（没消耗额度）。` };
  }
  if (usage && typeof usage.error === 'string' && usage.error.trim()) {
    return { ...base, action: 'skip', reason: 'usage_error', message: `${who}额度暂时读不到，预热已跳过；请先刷新额度再试。` };
  }
  if (running && Number.isFinite(fiveHourUsed) && fiveHourUsed >= 100) {
    return { ...base, action: 'skip', reason: 'five_hour_exhausted', message: `${who}5 小时额度已用完，${clock(resetAt, now)} 重置。预热发不出去，已跳过（没消耗额度）。` };
  }
  // A full quota with a future reset timestamp is contradictory: an idle
  // account has no countdown at all, so that timestamp is a leftover from an
  // older window (or the API is still showing a stale value). Do NOT skip here
  // -- this is exactly the case where the user clicked 预热 on a fresh account
  // and nothing happened. Send the request and verify the window afterwards.
  if (running && !(Number.isFinite(fiveHourUsed) && fiveHourUsed > 0)) {
    return {
      ...base,
      action: 'allow',
      reason: 'window_running_idle',
      message: `${who}额度是满的，但界面上还留着一个旧的窗口时间（${clock(resetAt, now)} 重置）。空账号本来不倒计时，所以这次会真的发一次最小请求，并核对 5 小时窗口有没有从现在开始。`,
    };
  }
  if (running) {
    return {
      ...base,
      action: 'skip',
      reason: 'window_running',
      message: `${who}5 小时窗口 ${clock(startedAt, now)} 开始 · ${clock(resetAt, now)} 重置。\n预热不能提前重置，已跳过（没消耗额度）。`,
    };
  }
  return {
    ...base,
    action: 'allow',
    reason: resetAt ? 'window_expired' : 'no_window',
    message: `${who}现在没有在计时的 5 小时窗口：不用就一直不开始，用一次才从这次请求开始倒数 5 小时。预热会启动新窗口。`,
  };
}

/**
 * 自动预热决策（2026-12-15）：用户要的是「多号用户提前把窗口开起来，不用等切换后再等 5 小时」，
 * 不是让重置变快。所以：窗口正在计时的号绝不预热（只会白烧额度），周额度用完/额度读不到也不碰；
 * 只有确实空闲、且距上次自动预热超过间隔的号才放行。返回 action: 'run' | 'skip'。
 */
export function autoWarmupDecision({ usage, now = Date.now(), lastAt = 0, intervalMinutes = 30, accountName = '', lastKnownResetAt = 0, confirmResetAt = 0 } = {}) {
  const base = warmupDecision(usage, { now, accountName });
  if (base.action === 'skip') {
    return { ...base, action: 'skip', reason: `auto_${base.reason}`, source: 'auto' };
  }
  // 最后一块漏洞（2026-12-15 晚）：window_expired / no_window 放行只看「这一次读回」的
  // resetAt。官方接口在窗口交替时会抖动，偶尔读回已过期值或干脆不给 resetAt，把明明在计时的
  // 号当成空窗放行（用户 20:04 收到预热、但浮窗显示 19:03 就在计时，就是这个）。
  // 兜底：只要历史已知窗口 或 放行前二次确认 里有任何一个 resetAt 还在未来，就判定窗口在计时，跳过。
  const nowSec = Math.floor(now / 1000);
  const known = numberOrNull(lastKnownResetAt) || 0;
  const confirm = numberOrNull(confirmResetAt) || 0;
  const futureReset = [known, confirm].some(value => value > nowSec + 30);
  if (futureReset && (base.reason === 'window_expired' || base.reason === 'no_window')) {
    return {
      ...base,
      action: 'skip',
      reason: 'auto_known_window_running',
      source: 'auto',
      message: `${accountName ? `【${accountName}】` : ''}最近已知的重置时间还在未来——窗口其实在计时，这次读回的过期/缺失值只是接口抖动。自动预热不碰它，避免白烧额度。`,
    };
  }
  // 根因修复（2026-12-15）：手动预热用 window_running_idle 放行「额度满、但界面还留着旧窗口时间」
  // 的空账号，让用户点一次预热核对窗口有没有真的启动。但自动巡检读到的可能是滞后的额度快照
  // （primary_used_percent=0 或缺失），窗口其实早就在计时——继承这条放行就会每 30 分钟白发一次
  // 请求、白烧一点额度、还刷一条通知（实测 test-account 一天刷了 6 次，回报全是 window_unchanged）。
  // 自动预热只允许「确实没有窗口在计时」的账号（no_window / window_expired）。
  if (base.reason === 'window_running_idle') {
    return {
      ...base,
      action: 'skip',
      reason: 'auto_window_running_idle',
      source: 'auto',
      message: `${accountName ? `【${accountName}】` : ''}窗口时间还在未来、额度快照却显示满格——多半是快照滞后、窗口其实在计时。自动预热不碰它，免得白发请求、白耗额度、还刷通知；确实要核对请手动点预热。`,
    };
  }
  const minutes = Math.max(1, Number(intervalMinutes) || 30);
  const last = Number(lastAt) || 0;
  if (last > 0 && now - last < minutes * 60000) {
    const wait = Math.ceil((minutes * 60000 - (now - last)) / 60000);
    return {
      ...base,
      action: 'skip',
      reason: 'auto_throttled',
      source: 'auto',
      message: `${accountName ? `【${accountName}】` : ''}刚预热过，${wait} 分钟内不再重复，避免白耗额度。`,
    };
  }
  return { ...base, action: 'run', reason: `auto_${base.reason}`, source: 'auto' };
}

/**
 * Truthful feedback after a real warm-up, using the freshly read window.
 * `started` comes from verifyWarmupWindow -- the previous version always said
 * "from this request" even when the reset timestamp had not moved at all,
 * which is exactly the misleading message users saw on an already-running
 * window. When the window did NOT start, say so plainly.
 */
export function describeWarmupWindow(usage, { now = Date.now(), name = '', started = true, reason = '' } = {}) {
  const resetAt = numberOrNull(usage?.primary_resets_at) || 0;
  const who = name ? `${name} ` : '';
  if (!resetAt) return `${who}已发送最小预热请求；额度窗口时间还没读回来，稍后会自动刷新。`;
  const startedAt = windowStart(usage);
  if (!started) {
    const why = reason === 'window_unchanged'
      ? '这个窗口本来就在计时'
      : reason === 'usage_stale' ? '读回来的还是旧额度' : '这次请求没有启动新窗口';
    return `${who}已发出请求，但窗口没有从这次开始（${why}）。\n当前 5 小时窗口 ${clock(startedAt, now)} 开始 · ${clock(resetAt, now)} 重置，重置时间没变；预热也不会让它提前。`;
  }
  // 2026-12-17 用户要求精简：只报账号 + 窗口起止，删掉「从这次请求开始计时…」解释。
  return `${who}5 小时窗口 ${clock(startedAt, now)} 开始 · ${clock(resetAt, now)} 重置。`;
}
