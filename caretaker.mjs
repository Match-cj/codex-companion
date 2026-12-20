// 托管「大脑」：把任务完成判定、额度接力、发话术串成一条无人值守流水线。
// 命名（2026-12-15 用户拍板）：手动开 = 「托管」，立即全天生效；按时段自动开 = 「夜间托管」。
// 全部是纯函数，不碰网络、不碰配置、不碰 Codex；真正的副作用在 server.mjs 里接。
//
// 两条铁律（用户 2026-12-13 拍板）：
// 1) 只在「任务真正完成」的那一刻推进；排队 / 重连 / 429 一律不动（那一刻让重试器去点）。
// 2) 需要拍板的不叫醒用户：自己挑推荐方案做掉并说明影响，记进晨间报告让用户知情。

// 这段是自动发给 Codex 的推进话术。刻意写成封闭指令 + 授权 + 完成标记，
// 不给 Codex 反问的空间（一句「接下来做什么？」在重连场景下能白耗一整轮）。
export const ADVANCE_PROMPT = [
  '继续推进项目（托管自动发出的指令，不用回复确认）。',
  '',
  '1. 按计划文档里未完成的最高优先级任务往下做。不要停下来问「接下来做什么」，也不要等我确认。',
  '2. 不用确认、直接做：写代码、改 bug、跑测试 / 构建、补文档——只要完成标准能自己验证。',
  '3. 卡住了（报错 / 缺信息 / 依赖问题）：记下具体卡点，跳到下一项能做的，别耗在原地等我。',
  '4. 做完一项：输出一行 [DONE] 任务名｜验证结果，然后自动开始下一项。',
  '5. 遇到需要拍板 / 取舍的地方：我在睡觉，不要停下等我。自己挑一个推荐方案做下去并说明为什么；',
  '   风险太大就先留着不动。把这类决策单独列成下面这段，我早上会看，不用你现在等我回复：',
  '   【需拍板】一句话说清决策点',
  '   推荐：你选了什么',
  '   理由：为什么这么选',
  '   影响：会带来什么后果、之后要不要回头改',
  '6. 只有真正没法继续、又不能自己定的，才输出【需人工】并说清卡在哪。',
].join('\n');

export const CARETAKER_DEFAULT_VERSION = 2;

// 2026-12-20 用户拍板：任务完成自动推进默认关。以前托管开着就会「做完一句立刻发下一句」，
// 用户想先验收当前任务再决定下一步，所以新默认=关；真要连推时右键菜单自己打开。
// 一次性版本标记：把老配置里继承来的 true 切成 false 并打标，之后尊重用户手动开关。
export const TASK_ADVANCE_DEFAULT_VERSION = 1;
export function migrateTaskAdvanceDefault(storedConfig) {
  const stored = storedConfig && typeof storedConfig === 'object' ? storedConfig : {};
  if (stored.taskAdvanceDefaultVersion === TASK_ADVANCE_DEFAULT_VERSION) return {};
  return { caretakerNightPilotEnabled: false, taskAdvanceDefaultVersion: TASK_ADVANCE_DEFAULT_VERSION };
}

// 2026-12-14 用户拍板改为「默认关闭、手动开启」：托管会抢鼠标、置顶、强制关掉桌面
// Codex（完成任务就推进下一句时撞到桌面占用就 kill 重开），白天用电脑时很烦。
// 不再强制给老配置打开——之前 v1 迁移强制打开是错的，这里升到 v2 只打标，
// 开关一律尊重用户当前值（默认关闭来自 defaultConfig，不再由迁移强行打开）。
export function migrateCaretaker(storedConfig) {
  const stored = storedConfig && typeof storedConfig === 'object' ? storedConfig : {};
  if (stored.caretakerDefaultVersion === CARETAKER_DEFAULT_VERSION) return {};
  // 若老配置已被 v1 强制打开且用户从未手动改过，我们无从判断是否本人意愿；
  // 保守起见交给用户决定——这里只打版本标记，不写 caretakerEnabled。
  return { caretakerDefaultVersion: CARETAKER_DEFAULT_VERSION };
}

// ===== 夜间托管时段（2026-12-14）====================
// 这里的时段只服务于「夜间托管」＝勾选「到点自动开启」后的定时托管。
// 手动开的「托管」立即全天生效，不受这个时段限制。默认 22:00→08:00，北京时间、支持跨午夜。
export function inCaretakerWindow(config, nowMs = Date.now()) {
  if (!config || config.caretakerWindowEnabled === false) return true; // 明确关掉时段限制=全天（用户自选）
  const parse = (value, fallback) => {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(value || ''));
    if (!m) return fallback;
    const h = Number(m[1]); const min = Number(m[2]);
    if (h > 23 || min > 59) return fallback;
    return h * 60 + min;
  };
  const start = parse(config.caretakerStart, 22 * 60);
  const end = parse(config.caretakerEnd, 8 * 60);
  if (start === end) return true; // 起止相同视为不限制
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(new Date(nowMs));
  const now = (Number(parts.find(p => p.type === 'hour')?.value || 0) % 24) * 60 + Number(parts.find(p => p.type === 'minute')?.value || 0);
  return start < end ? (now >= start && now < end) : (now >= start || now < end);
}

// 托管此刻是否真的在生效。
// 用户定的规矩（2026-12-15）：手动点开总开关 = 立即全天托管，不再等时段；
// 时段是独立的「到点自动开」调度（caretakerAutoSchedule），由巡检负责在
// 时段内打开、时段外关掉，且不覆盖用户手动开的意图。
export function caretakerActive(config) {
  return config?.caretakerEnabled === true;
}

// 「到点自动开」是否应该开启：勾选了自动调度 + 当前在北京时间托管时段内。
export function caretakerAutoScheduleShouldEnable(config, nowMs = Date.now()) {
  return config?.caretakerAutoSchedule === true && inCaretakerWindow(config, nowMs);
}

// 到点自动开应该关掉的条件：勾选了自动调度 + 现在出了时段。
// 只有「是自动调度开起来的」那种状态才该被它关掉，见 server 里的 autoOpened 标记。
export function caretakerAutoScheduleShouldDisable(config, nowMs = Date.now()) {
  return config?.caretakerAutoSchedule === true && !inCaretakerWindow(config, nowMs);
}

// 北京时间星期几：0=周日，1=周一 ... 6=周六。跟项目里 shanghaiDayKey 同一口径。
export function shanghaiWeekday(now = Date.now()) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Shanghai', weekday: 'short' }).formatToParts(new Date(now));
  const value = parts.find(part => part.type === 'weekday')?.value || '';
  const index = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(value);
  return index < 0 ? new Date(now).getDay() : index;
}

// 剩余工作日数（含今天；今天若是周末则为 0）。周一=5 ... 周五=1，周六/日=0。
export function remainingWorkdays(now = Date.now()) {
  const weekday = shanghaiWeekday(now);
  if (weekday === 0 || weekday === 6) return 0;
  return 6 - weekday;
}

// 周额度要给同事留多少：剩余工作日 × 每工作日预留%；周末全放开=0。封顶 100。
export function reservedWeeklyPercent(now = Date.now(), perWorkday = 10) {
  const per = Math.max(0, Number(perWorkday) || 0);
  return Math.min(100, remainingWorkdays(now) * per);
}

function remainingPercent(usedPercent) {
  const used = Number(usedPercent);
  if (!Number.isFinite(used)) return null;
  return Math.max(0, Math.min(100, 100 - used));
}

// 一个账号此刻「能放心动用」的额度：扣掉给同事的预留和 5h 保底。
// 周额度读不到时不影响（沿用现网的保守口径：不淘汰、只排序）。
export function usableQuota(account, { now = Date.now(), perWorkday = 10, primaryReserve = 30 } = {}) {
  const usage = account?.usage || {};
  const primary = remainingPercent(usage.primary_used_percent);
  const weekly = remainingPercent(usage.secondary_used_percent);
  const reserve = reservedWeeklyPercent(now, perWorkday);
  const floor = Math.max(0, Number(primaryReserve) || 0);
  const usablePrimary = primary === null ? null : Math.max(0, primary - floor);
  const usableWeekly = weekly === null ? null : Math.max(0, weekly - reserve);
  return {
    primary, weekly, reserve, floor, usablePrimary, usableWeekly,
    available: usablePrimary !== null && usablePrimary > 0 && (usableWeekly === null || usableWeekly > 0),
  };
}

// 当前号 5h 是否见底（见底才需要接力，不是「快没了」就折腾）。留 2% 容差防抖动。
export function primaryExhausted(account) {
  const remaining = remainingPercent(account?.usage?.primary_used_percent);
  return remaining !== null && remaining <= 2;
}

// 额度接力决策：当前号 5h 见底时，从别的号里挑一个「扣掉预留后还能用」的。
// busyCount>0 时不动手——切号会重启引擎，打断别的窗口（用户认可的护栏）。
export function quotaCaretakerDecision({ active = null, others = [], now = Date.now(), perWorkday = 10, primaryReserve = 30, busyCount = 0 } = {}) {
  if (!active) return { should: false, reason: 'no-active' };
  if (!primaryExhausted(active)) return { should: false, reason: 'primary-ok' };
  if (busyCount > 0) return { should: false, reason: 'busy-windows' };
  const list = Array.isArray(others) ? others : [];
  const candidates = list
    .map(account => ({ account, usable: usableQuota(account, { now, perWorkday, primaryReserve }) }))
    .filter(item => item.usable.available)
    .sort((a, b) => (b.usable.usablePrimary ?? 0) - (a.usable.usablePrimary ?? 0));
  if (!candidates.length) return { should: false, reason: 'no-target-with-reserve' };
  return { should: true, reason: 'switch', target: candidates[0].account, targets: candidates.map(item => item.account) };
}

// 托管主动选号（2026-12-18 用户拍板）：额度重置会抹平已用量，所以「临近重置的号
// 现在用等于免费额度，该先用；重支点远、快见底的号留着慢慢用」。
// 注意这不违背「额度只做信息层」的旧原则——那是禁止软件自作主张弹窗建议浪费，
// 这里是用户明确要求的托管执行策略，只在托管时段、无人值守时生效。
// 两道硬约束不破：① 5h 或周额度见底（扣掉给同事的预留后）的号不能当目标；
// ② 给同事留的额度不能被挤占（沿用 usableQuota 的 reserve）。
export function caretakerAccountPlan(account, { now = Date.now(), perWorkday = 10, primaryReserve = 30 } = {}) {
  const usage = account?.usage || {};
  const primary = remainingPercent(usage.primary_used_percent);
  const weekly = remainingPercent(usage.secondary_used_percent);
  const weeklyResetAt = Number(usage.secondary_resets_at) || 0;
  const primaryResetAt = Number(usage.primary_resets_at) || 0;
  const usable = usableQuota(account, { now, perWorkday, primaryReserve });
  const hoursTo = resetAt => (!Number.isFinite(resetAt) || resetAt <= 0) ? null : (resetAt - now / 1000) / 3600;
  const weeklyHours = hoursTo(weeklyResetAt);
  const primaryHours = hoursTo(primaryResetAt);
  // 重置紧迫度：越临近重置，当前额度越「不用就作废」，越该先消耗掉。
  // 6h 内=1；12h=0.75；24h=0.45；72h=0.15；更远=0（视为不紧迫）。
  const urgency = hours => {
    if (hours === null) return 0;
    if (hours < 0) return 1;      // 重置时间已过但读数还没更新：当作马上重置。
    if (hours <= 6) return 1;
    if (hours <= 12) return 0.75;
    if (hours <= 24) return 0.45;
    if (hours <= 72) return 0.15;
    return 0;
  };
  const weeklyUrgency = urgency(weeklyHours);
  const primaryUrgency = urgency(primaryHours);
  const canWork = usable.available;
  // 评分：能干活是前提（+1000）；临近重置优先；其次 5h 剩余（眼下能撑多久）与
  // 周剩余扣预留（后劲）。当前号能干活时，只有明显领先才值得付切号代价。
  const score = (canWork ? 1000 : 0)
    + weeklyUrgency * 40
    + primaryUrgency * 20
    + (primary ?? 0) * 0.25
    + (usable.usableWeekly ?? 0) * 0.15;
  return { account, canWork, primary, weekly, usable, weeklyResetAt, weeklyHours, score };
}

// 主动选号决策。当前号见底=救命切，无视 cooldown；当前号还能干=优化切，
// 必须「最优号明显更优 + 距上次切号够久 + 没有别的窗口在跑」才动手。
export function caretakerProactiveSwitch({ accounts = [], activeId = '', now = Date.now(), perWorkday = 10, primaryReserve = 30, minScoreGap = 25, busyCount = 0, lastSwitchAt = 0, cooldownMinutes = 120 } = {}) {
  if (busyCount > 0) return { should: false, reason: 'busy-windows' };
  const plans = (Array.isArray(accounts) ? accounts : []).filter(Boolean)
    .map(account => caretakerAccountPlan(account, { now, perWorkday, primaryReserve }));
  const activePlan = plans.find(p => String(p.account.id) === String(activeId));
  if (!activePlan) return { should: false, reason: 'no-active' };
  const activeExhausted = !activePlan.canWork;
  const candidates = plans.filter(p => p.canWork && String(p.account.id) !== String(activeId))
    .sort((a, b) => b.score - a.score);
  const best = candidates[0];
  if (!best) return { should: false, reason: 'no-target-with-reserve' };
  const gap = best.score - activePlan.score;
  if (!activeExhausted) {
    if (Number.isFinite(lastSwitchAt) && lastSwitchAt > 0 && now - lastSwitchAt < cooldownMinutes * 60000) {
      return { should: false, reason: 'cooldown', gap: Math.round(gap) };
    }
    if (gap < minScoreGap) return { should: false, reason: 'not-worth-switching', gap: Math.round(gap) };
  }
  return {
    should: true,
    reason: activeExhausted ? 'active-exhausted' : 'better-target',
    target: best.account,
    targetScore: Math.round(best.score),
    activeScore: Math.round(activePlan.score),
    gap: Math.round(gap),
  };
}

// 本轮有没有实质产出：空话 / 极短 / 纯排队提示都算「没推进」。
export function hasSubstantiveOutput(finalText) {
  const text = String(finalText || '').trim();
  if (text.length < 30) return false;
  if (/^(继续|好的|收到|已完成|done|ok)[。.!！\s]*$/i.test(text)) return false;
  if (/正在重试|等待自动重试|还在排队|please wait/i.test(text) && text.length < 200) return false;
  return true;
}

// 要不要发下一句推进话术。只有「真正完成」才配推进；排队 / 重连 / 忙 / 额度低一律不动。
// 连续 maxIdleRounds 轮没有实质产出 -> 停下并报告（防止对着重连空转烧额度）。
export function advanceDecision({ enabled = true, status = 'completed', finalText = '', idleRounds = 0, maxIdleRounds = 2, busyCount = 0, quotaOk = true } = {}) {
  if (!enabled) return { should: false, reason: 'disabled' };
  if (status !== 'completed') return { should: false, reason: 'not-completed' };
  if (busyCount > 0) return { should: false, reason: 'busy-windows' };
  if (!quotaOk) return { should: false, reason: 'quota-low' };
  const substantive = hasSubstantiveOutput(finalText);
  if (!substantive && Number(idleRounds) >= maxIdleRounds) return { should: false, reason: 'idle-limit', stop: true };
  return { should: true, reason: substantive ? 'progress' : 'idle-continues', substantive };
}

// 从 Codex 的回复里抠出「需拍板 / 需人工」决策，记进晨间报告让用户知情。
export function parseDecisionNotes(finalText) {
  const text = String(finalText || '');
  const notes = [];
  const block = /【需拍板】([\s\S]*?)(?=【需拍板】|【需人工】|$)/g;
  let match;
  while ((match = block.exec(text))) {
    const body = match[1] || '';
    const field = name => {
      const found = body.match(new RegExp(`${name}[：:]\\s*([^\\n]+)`));
      return found ? found[1].trim() : '';
    };
    notes.push({ kind: 'needs-decision', summary: body.trim().split('\n')[0].trim(), recommendation: field('推荐'), reason: field('理由'), impact: field('影响') });
    if (match.index === block.lastIndex) block.lastIndex += 1;
  }
  const human = /【需人工】([\s\S]*?)(?=【需拍板】|【需人工】|$)/g;
  while ((match = human.exec(text))) {
    notes.push({ kind: 'needs-human', summary: String(match[1] || '').trim().split('\n')[0].trim() });
    if (match.index === human.lastIndex) human.lastIndex += 1;
  }
  return notes;
}

// ===== 本次托管统计（用了多少额度 / 完成几个任务）====================
// 一个「托管日」按北京时间中午 12 点切分：夜里 22:00→次日 08:00 落在同一个
// 托管日内，早上看到的报告就是完整一夜，不会被午夜切成两半。
export function caretakerDayKey(now = Date.now()) {
  const shifted = new Date(now - 12 * 3600000);
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(shifted);
  const get = type => parts.find(p => p.type === type)?.value || '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

export function freshCaretakerStats(now = Date.now()) {
  return {
    dayKey: caretakerDayKey(now),
    startedAt: now,
    completed: 0,   // 本托管日「任务真正完成」的次数（按对话去重）
    countedThreads: [], // 本托管日已计入 completed 的对话 ID，避免一轮对话多次完成被重复计数
    advances: 0,    // 自动发出的推进话术数
    switches: 0,    // 自动切号数
    redeems: 0,     // 自动用掉的重置卡数
    retries: 0,     // 本托管日重试器点击数
    retryHitsBaseline: 0, // 托管开始时重试器的累计 hits（用来算增量）
    quotaPrimary: 0, // 累计消耗的 5h 额度（百分点，只累加正增量）
    quotaWeekly: 0,  // 累计消耗的周额度（百分点）
    samples: {},     // 账号 id -> 上一次 { primary, weekly } 用量百分比
  };
}

// 老配置没有统计 / 跨了托管日 -> 重置一份。用户手动数据只保留 decisions。
export function ensureCaretakerStats(stored, now = Date.now()) {
  const key = caretakerDayKey(now);
  const stats = stored && typeof stored === 'object' ? stored : null;
  if (stats && stats.dayKey === key) return { stats, changed: false };
  return { stats: freshCaretakerStats(now), changed: true };
}

function usedPercent(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.min(100, n));
}

// 采样各账号额度用量，只累加「正增量」：窗口重置导致的归零不算负消耗，
// 切号也不会把别的号的账算进来。这样得到的「用了多少」是可证伪的。
export function accumulateQuotaUsage(stats, accounts, now = Date.now()) {
  const result = stats && typeof stats === 'object' ? { ...stats } : freshCaretakerStats(now);
  const samples = { ...(result.samples || {}) };
  let addPrimary = 0;
  let addWeekly = 0;
  const list = Array.isArray(accounts) ? accounts : [];
  for (const account of list) {
    const id = String(account?.id ?? account?.name ?? '');
    if (!id) continue;
    const usage = account?.usage || {};
    const primary = usedPercent(usage.primary_used_percent);
    const weekly = usedPercent(usage.secondary_used_percent);
    const prev = samples[id] || {};
    if (primary !== null && Number.isFinite(prev.primary)) {
      const delta = primary - prev.primary;
      if (delta > 0 && delta < 100) addPrimary += delta;
    }
    if (weekly !== null && Number.isFinite(prev.weekly)) {
      const delta = weekly - prev.weekly;
      if (delta > 0 && delta < 100) addWeekly += delta;
    }
    samples[id] = {
      primary: primary === null ? (prev.primary ?? null) : primary,
      weekly: weekly === null ? (prev.weekly ?? null) : weekly,
    };
  }
  return {
    ...result,
    samples,
    quotaPrimary: Math.round((Number(result.quotaPrimary) || 0) + addPrimary),
    quotaWeekly: Math.round((Number(result.quotaWeekly) || 0) + addWeekly),
  };
}

// 重试器是独立模块，用它的累计 hits 与托管开始时的基线做差，得到本托管日
// 的点重试次数。基线只在跨托管日时随 stats 一起重置。
export function syncRetryCount(stats, totalHits, now = Date.now()) {
  const base = stats && typeof stats === 'object' ? stats : freshCaretakerStats(now);
  const total = Math.max(0, Number(totalHits) || 0);
  const baseline = Math.max(0, Number(base.retryHitsBaseline) || 0);
  const retries = total >= baseline ? total - baseline : 0;
  return { ...base, retries };
}

export function bumpCaretakerStat(stats, field, now = Date.now()) {
  const base = stats && typeof stats === 'object' ? stats : freshCaretakerStats(now);
  if (!['completed', 'advances', 'switches', 'redeems', 'retries'].includes(field)) return base;
  return { ...base, [field]: (Number(base[field]) || 0) + 1 };
}

// 「完成任务」按对话去重：同一个 Codex 对话一轮里可能连续完成多次（理解、改稿、确认），
// 但用户眼里的「一个任务」是这一整段对话。旧版把每次完成回合都 +1，一夜 3 个对话
// 报成 7 个任务。这里用 canonical thread id 去重，并把已计数的 id 存进 stats，
// 服务重启/早上读报表都不会丢。空 id 不计数，避免无法去重时虚报。
export function bumpCaretakerCompleted(stats, threadId = '', now = Date.now()) {
  const ensured = ensureCaretakerStats(stats, now);
  const base = ensured.stats;
  const id = String(threadId || '').trim();
  if (!id) return base;
  const seen = Array.isArray(base.countedThreads) ? base.countedThreads : [];
  if (seen.includes(id)) return base;
  return {
    ...base,
    completed: (Number(base.completed) || 0) + 1,
    countedThreads: [...seen, id].slice(-200),
  };
}

// 网页早上报告里那句人话总结。
export function formatCaretakerSummary(stats, now = Date.now(), session = null) {
  const s = stats && typeof stats === 'object' ? stats : freshCaretakerStats(now);
  const since = new Date(s.startedAt || now).toLocaleString('zh-CN', { hour12: false });
  const quota = `5 小时额度约 ${Math.round(Number(s.quotaPrimary) || 0)}%、周额度约 ${Math.round(Number(s.quotaWeekly) || 0)}%`;
  let text = `本次托管从 ${since} 起：完成任务 ${Number(s.completed) || 0} 个，自动推进 ${Number(s.advances) || 0} 次，切号 ${Number(s.switches) || 0} 次，用掉重置卡 ${Number(s.redeems) || 0} 张，点重试 ${Number(s.retries) || 0} 次；累计消耗 ${quota}。`;
  // A locked workstation is the one stall caretaker cannot fix: no software can
  // lift the lock without the password. Surface it so the user knows why a
  // night run may have produced nothing. keepAwake means sleep was prevented.
  if (session && typeof session === 'object') {
    const locks = Number(session.lockEvents) || 0;
    if (session.sessionLocked === true) text += ' ⚠ 当前电脑处于锁屏状态，任务无法推进，请解锁。';
    else if (locks > 0) text += ` ⚠ 期间检测到电脑被锁屏 ${locks} 次，锁屏时任务不会推进。`;
    if (session.keepAwake === true) text += ' 已阻止系统睡眠（屏幕仍可自动关闭）。';
  }
  return text;
}

// 晨间报告的一条记录。
export function decisionRecord({ threadId = '', cwd = '', note, at = Date.now() } = {}) {
  return {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    at, threadId: String(threadId || ''), cwd: String(cwd || ''),
    kind: note?.kind || 'needs-decision',
    summary: String(note?.summary || '').slice(0, 300),
    recommendation: String(note?.recommendation || '').slice(0, 300),
    reason: String(note?.reason || '').slice(0, 300),
    impact: String(note?.impact || '').slice(0, 300),
  };
}
