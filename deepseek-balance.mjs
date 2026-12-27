// DeepSeek 按量付费账户的余额读取与真实花费计算。
// 官方只提供 GET /user/balance，没有账户级用量接口；真实花费来自余额快照差值，
// 不依赖容易过时的价目表（峰谷/周末优惠会变），token 明细另由本地会话日志统计。
import { appendFileSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';

export const DEEPSEEK_BALANCE_URL = 'https://api.deepseek.com/user/balance';
export const LOW_BALANCE_RED = 10;
export const LOW_BALANCE_YELLOW = 30;

export function getDeepSeekApiKey(env = process.env, mode = {}) {
  const fromEnvKey = mode.envKey ? String(env[mode.envKey] || '').trim() : '';
  return fromEnvKey || String(env.DEEPSEEK_API_KEY || '').trim();
}

export function balanceEndpoint(baseUrl = '') {
  const cleaned = String(baseUrl || '').trim().replace(/\/+$/, '').replace(/\/v1$/i, '');
  if (!cleaned || /api\.deepseek\.com$/i.test(cleaned)) return DEEPSEEK_BALANCE_URL;
  return `${cleaned}/user/balance`;
}

export async function fetchDeepSeekBalance({ apiKey, baseUrl = '', fetchImpl = globalThis.fetch, timeoutMs = 8000, now = Date.now() } = {}) {
  if (!apiKey) return { ok: false, error: 'missing_key', message: '没有找到 DEEPSEEK_API_KEY' };
  const url = balanceEndpoint(baseUrl);
  try {
    const response = await fetchImpl(url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (response.status === 401 || response.status === 403) {
      return { ok: false, error: 'invalid_key', status: response.status, message: 'DeepSeek API Key 无效或已过期' };
    }
    if (!response.ok) {
      return { ok: false, error: 'http_error', status: response.status, message: `DeepSeek 余额接口返回 ${response.status}` };
    }
    const data = await response.json();
    const infos = Array.isArray(data?.balance_infos) ? data.balance_infos : [];
    const info = infos.find(item => String(item?.currency || '').toUpperCase() === 'CNY') || infos[0];
    if (!info) return { ok: false, error: 'bad_response', message: 'DeepSeek 余额接口没有返回余额数据' };
    const toNumber = value => {
      const n = Number(value);
      return Number.isFinite(n) ? n : 0;
    };
    return {
      ok: true,
      available: Boolean(data.is_available),
      currency: String(info.currency || 'CNY'),
      totalBalance: toNumber(info.total_balance),
      grantedBalance: toNumber(info.granted_balance),
      toppedUpBalance: toNumber(info.topped_up_balance ?? info.purchased_balance),
      observedAt: now,
    };
  } catch (error) {
    return { ok: false, error: 'network_error', message: error?.message || '无法连接 DeepSeek 余额接口' };
  }
}

export function shanghaiDayKey(ts) {
  return new Date(Number(ts) + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

export function readBalanceHistory(filePath) {
  try {
    return String(readFileSync(filePath, 'utf8')).split(/\r?\n/)
      .filter(Boolean)
      .map(line => { try { return JSON.parse(line); } catch { return null; } })
      .filter(item => item && Number.isFinite(Number(item.totalBalance)) && Number(item.observedAt) > 0)
      .slice(-400);
  } catch {
    return [];
  }
}

export function appendBalanceSnapshot(filePath, snapshot, { maxLines = 400 } = {}) {
  try {
    mkdirSync(path.dirname(filePath), { recursive: true });
    const entry = {
      observedAt: Number(snapshot.observedAt) || Date.now(),
      currency: snapshot.currency || 'CNY',
      totalBalance: Number(snapshot.totalBalance),
      grantedBalance: Number(snapshot.grantedBalance || 0),
      toppedUpBalance: Number(snapshot.toppedUpBalance || 0),
    };
    appendFileSync(filePath, `${JSON.stringify(entry)}\n`, 'utf8');
    const history = readBalanceHistory(filePath);
    if (history.length > maxLines) {
      writeFileSync(filePath, history.slice(-maxLines).map(item => JSON.stringify(item)).join('\n') + '\n', 'utf8');
    }
    return history.length > maxLines ? history.slice(-maxLines) : [...history, entry];
  } catch {
    return readBalanceHistory(filePath);
  }
}

export function computeBalanceSpend(history, current, now = Date.now()) {
  const currency = current?.currency || 'CNY';
  const list = (history || [])
    .filter(item => String(item.currency || 'CNY') === currency && Number(item.observedAt) <= Number(current?.observedAt || now))
    .slice()
    .sort((a, b) => Number(a.observedAt) - Number(b.observedAt));
  if (current && Number.isFinite(Number(current.totalBalance))) {
    const lastItem = list[list.length - 1];
    if (!lastItem || Number(lastItem.observedAt) !== Number(current.observedAt) || Number(lastItem.totalBalance) !== Number(current.totalBalance)) {
      list.push({ observedAt: Number(current.observedAt) || now, currency, totalBalance: Number(current.totalBalance) });
    }
  }
  const todayKey = shanghaiDayKey(now);
  let spentToday = 0;
  let spentSinceLast = 0;
  for (let i = 1; i < list.length; i++) {
    const prev = Number(list[i - 1].totalBalance);
    const curr = Number(list[i].totalBalance);
    if (curr < prev && shanghaiDayKey(list[i].observedAt) === todayKey) spentToday += prev - curr;
  }
  if (list.length >= 2) {
    const prev = Number(list[list.length - 2].totalBalance);
    const curr = Number(list[list.length - 1].totalBalance);
    if (curr < prev) spentSinceLast = prev - curr;
  }
  return {
    spentToday: Math.round(spentToday * 100) / 100,
    spentSinceLast: Math.round(spentSinceLast * 100) / 100,
    currency,
  };
}

export function balanceTone(totalBalance) {
  const n = Number(totalBalance);
  if (!Number.isFinite(n)) return 'muted';
  if (n <= LOW_BALANCE_RED) return 'red';
  if (n <= LOW_BALANCE_YELLOW) return 'yellow';
  return 'green';
}
