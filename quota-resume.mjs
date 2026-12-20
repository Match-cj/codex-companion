// 托管「额度用尽中断 → 额度恢复自动续跑」的状态机（纯函数，不碰网络 / 配置 / 凭据）。
// 严格限定触发面：只有 handleQuotaExhaustedFailure 登记过的对话才会进来；
// 429、排队、普通失败、用户手动中止一律不登记，避免额度一有风吹草动就乱续跑。
//
// 判据（2026-12-19 定，2026-12-20 用户拍板改）：
// - 登记时记下当时用的账号 + 5h / 周额度读数（只作记录，不再作为续跑判据）；
// - 恢复 = 当前正在用的号读数新鲜（非缓存 / 非错误）、5h 已明显回落、周额度没见底；
//   双号交替用是常态，登记后当前号多半已经切走——不再要求「登记账号恢复」，
//   只看当前号能不能干活，哪个号恢复了就用哪个号把对话推起来（用户原话）。
//   当前号见底 → 不续（否则话术发出去又撞额度）；周额度见底的号整体跑不了。

export const QUOTA_RESUME_DEFAULT_VERSION = 1;
export const QUOTA_RESUME_RECOVERED_BELOW = 90; // 5h 已用回落到 90% 以下视为恢复（留 10% 余量）
export const QUOTA_RESUME_MAX_AGE_MS = 7 * 24 * 3600 * 1000; // 超过 7 天的登记直接丢弃

// 默认开启迁移：老配置没有这个字段，靠一次性版本标记打开；打标后尊重用户手动关闭。
export function migrateQuotaResume(storedConfig) {
  const stored = storedConfig && typeof storedConfig === 'object' ? storedConfig : {};
  if (stored.quotaResumeDefaultVersion === QUOTA_RESUME_DEFAULT_VERSION) return {};
  return { caretakerQuotaResumeEnabled: true, quotaResumeDefaultVersion: QUOTA_RESUME_DEFAULT_VERSION };
}

function pct(value) {
  if (value === null || value === undefined || value === '') return null; // Number(null)===0，不能把「没读数」当成 0% 已用
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(0, Math.min(100, n)) : null;
}

// 登记一个因额度用尽而中断的对话。按 threadId 去重，重复登记不覆盖原记录。
// 不可变：返回新的 pending 对象，由调用方挂回 config 并落盘。
export function registerQuotaResume(pending, { threadId, accountId = '', accountName = '', primaryUsed = null, weeklyUsed = null, at = Date.now() } = {}) {
  const id = String(threadId || '');
  if (!id) return { pending, added: false, reason: 'no-thread' };
  const base = pending && typeof pending === 'object' && !Array.isArray(pending) ? pending : {};
  if (base[id]) return { pending: base, added: false, reason: 'already-pending' };
  const next = {
    ...base,
    [id]: {
      threadId: id,
      accountId: String(accountId || ''),
      accountName: String(accountName || ''),
      primaryUsed: pct(primaryUsed),
      weeklyUsed: pct(weeklyUsed),
      at: Number(at) || Date.now(),
    },
  };
  return { pending: next, added: true, reason: 'registered' };
}

// 清空某个对话的登记（续跑成功后调用，防重复）。
export function clearQuotaResume(pending, threadId) {
  const base = pending && typeof pending === 'object' && !Array.isArray(pending) ? pending : {};
  const id = String(threadId || '');
  if (!base[id]) return { pending: base, removed: false };
  const next = { ...base };
  delete next[id];
  return { pending: next, removed: true };
}

// 额度恢复后自动续跑走哪条路（2026-12-19）：
// - 桌面开着 → 前台发（在 Codex 自己的输入框打字 + 点发送），因为后台注入必撞桌面持有的写锁，
//   这正是 12-19 那次卡住 185 次的原因。与切号续跑 / 手机继续同一条已验证路径。
// - 桌面没开 / 前台被手动关 → 后台注入（没有写锁可撞，原来的路可靠）。
export function quotaResumePathDecision({ desktopOpen = false, foregroundEnabled = true } = {}) {
  if (foregroundEnabled === false) return { path: 'backend', reason: 'foreground-disabled' };
  if (!desktopOpen) return { path: 'backend', reason: 'desktop-closed' };
  return { path: 'foreground', reason: 'desktop-open' };
}

// 账号此刻是否「能重新干活」。读数残缺 / 缓存 / 错误一律不算，避免误判。
export function quotaIsUsable(account, { recoveredBelow = QUOTA_RESUME_RECOVERED_BELOW } = {}) {
  const usage = account?.usage;
  if (!usage || usage.cached || usage.error) return false;
  const primary = pct(usage.primary_used_percent);
  const weekly = pct(usage.secondary_used_percent);
  if (primary === null) return false;
  if (primary >= recoveredBelow) return false;         // 5h 还没明显回落
  if (weekly !== null && weekly >= 100) return false;  // 周额度见底 → 整个号跑不了
  return true;
}

// 当前号能否用来续跑登记对话（2026-12-20 用户拍板改）：
// 双号交替用是常态，登记后当前号多半已经切走。对话是本地文件、深链按 threadId
// 定位，不认账号，所以只要当前号本身额度可用（能干活），就用它发话术。
export function quotaResumeCanRunOnActive(active, { recoveredBelow = QUOTA_RESUME_RECOVERED_BELOW } = {}) {
  if (!active) return false;
  return quotaIsUsable(active, { recoveredBelow });
}

// 扫描待恢复列表，给出此刻该续跑的对话 + 该丢弃的过期登记。纯判定，副作用交给调用方。
// 恢复判据只看「当前正在用的号」（activeAccount）：它额度可用就把所有未过期的登记
// 放出去续跑，不再要求登记账号自己恢复——双号交替时登记号多半已经不是当前号。
// activeAccount 由调用方传入；没传时退回 accounts 里 is_active 的号，再退回第一个号。
export function quotaResumeDue(pending, accounts, {
  now = Date.now(),
  maxAgeMs = QUOTA_RESUME_MAX_AGE_MS,
  caretakerActive = false,
  enabled = true,
  recoveredBelow = QUOTA_RESUME_RECOVERED_BELOW,
  activeAccount = null,
} = {}) {
  const base = pending && typeof pending === 'object' && !Array.isArray(pending) ? pending : {};
  const list = Array.isArray(accounts) ? accounts : [];
  const active = activeAccount || list.find(item => item?.is_active === true) || null;
  const activeUsable = quotaIsUsable(active, { recoveredBelow });
  const resumes = [];
  const expired = [];
  for (const [threadId, entry] of Object.entries(base)) {
    const at = Number(entry?.at) || 0;
    if (at && now - at > maxAgeMs) { expired.push(threadId); continue; }
    if (!enabled || !caretakerActive) continue;
    if (!activeUsable) continue;
    resumes.push({ ...entry, threadId });
  }
  return { resumes, expired };
}
