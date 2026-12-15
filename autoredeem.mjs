// 重置卡到期前自动使用：判断 + 去重 + 默认开启迁移。
// 纯函数，不碰网络、不碰凭据。真正的兑换在 native-usage.mjs 的 redeemNativeReset。
//
// 「重置卡」是账号级的免费重置次数：有 reset_count 次、有一个到期时间
// reset_credits_expires_at，到期作废。快到期时自动用掉，总比白白过期强。
// 这是不可逆操作，所以判据要保守：只有确实进入提前窗口、确实还有次数、
// 确实没处理过这一批卡时才返回 true。

export const AUTO_REDEEM_DEFAULT_VERSION = 1;
export const AUTO_REDEEM_LEAD_MINUTES = 10;

// 默认开启迁移：新默认值不等于老用户会生效——saveConfig 会把整份旧配置写回，
// 里面没有这个字段就等于没开。用一次性版本标记强制打开；打标后尊重用户手动关闭。
export function migrateAutoRedeem(storedConfig) {
  const stored = storedConfig && typeof storedConfig === 'object' ? storedConfig : {};
  if (stored.autoRedeemDefaultVersion === AUTO_REDEEM_DEFAULT_VERSION) return {};
  return { resetCreditAutoRedeem: true, autoRedeemDefaultVersion: AUTO_REDEEM_DEFAULT_VERSION };
}

function expiryMs(value) {
  if (value === null || value === undefined || value === '') return null;
  // 秒级 unix 时间戳（10 位）与毫秒（13 位）都支持，跟 reset-credit.mjs 一致。
  const number = Number(value);
  if (Number.isFinite(number) && number > 0) return number < 1e12 ? number * 1000 : number;
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : null;
}

// 去重的身份：同一批卡（同一到期时间）只自动用一次。
// 用掉之后官方会下发新的到期时间，窗口重新计算，下一次到期会拿到新的 key，
// 因此不会永久熄火；也不会因为 15 秒巡检在 10 分钟窗口里重复扣次数。
export function autoRedeemKey(account, expiryValue) {
  const id = String(account?.id ?? account?.account_id ?? '');
  const ms = expiryMs(expiryValue);
  return ms ? `${id}:${ms}` : '';
}

// 该账号此刻是否该自动用掉重置卡。
// processed 是 Set/数组/对象，含 autoRedeemKey 即视为这一批已处理。
export function autoRedeemDecision(account, { now = Date.now(), leadMinutes = AUTO_REDEEM_LEAD_MINUTES, processed = null, enabled = true } = {}) {
  if (!enabled) return { should: false, reason: 'disabled' };
  if (!account) return { should: false, reason: 'no-account' };
  const count = Number(account.reset_count);
  if (!Number.isFinite(count) || count <= 0) return { should: false, reason: 'no-credit' };
  const expiryValue = account.reset_credits_expires_at ?? account.reset_credits_expiry ?? null;
  const expiry = expiryMs(expiryValue);
  if (!expiry) return { should: false, reason: 'no-expiry' };
  const leadMs = Math.max(0, Number(leadMinutes) || 0) * 60000;
  const until = expiry - now;
  // 还没进入提前窗口（离到期还远）。
  if (until > leadMs) return { should: false, reason: 'too-early' };
  // 已经过期：过期的卡用不了，别白跑一趟，也别误报成功。
  if (until < 0) return { should: false, reason: 'expired' };
  const key = autoRedeemKey(account, expiryValue);
  const seen = processed instanceof Set
    ? processed.has(key)
    : Array.isArray(processed) ? processed.includes(key)
      : Boolean(processed && typeof processed === 'object' && Object.hasOwn(processed, key));
  if (seen) return { should: false, reason: 'already-processed', key };
  return { should: true, reason: 'in-window', key, expiryMs: expiry, count };
}
