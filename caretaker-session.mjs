// 手动托管「本次时长 / 托管到几点」收口（2026-12-26 v1.0.143）
// 设计边界：
// 1) 只作用于「手动打开」的托管总开关；夜间托管（caretakerAutoSchedule）自动开的那次不写截止，仍按夜间时段出点关。
// 2) 时长与「到几点」互斥：选时长就清 until，选到几点就把时长置 0。
// 3) 截止时间落盘 config，重启后不会逃避到点退出；巡检每 15 秒判一次。
// 4) 0 = 不限制（全天），保持老用户原有行为。

export function parseClockMinutes(value, fallback = null) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(value || ''));
  if (!m) return fallback;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) return fallback;
  return h * 60 + min;
}

export function shanghaiMinutes(now = Date.now(), timeZone = 'Asia/Shanghai') {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hour12: false })
    .formatToParts(new Date(now));
  const h = Number(parts.find(p => p.type === 'hour')?.value || 0) % 24;
  const min = Number(parts.find(p => p.type === 'minute')?.value || 0);
  return h * 60 + min;
}

// 计算本次手动托管的截止时间戳；返回 0 表示不限时长。
export function sessionEndsAt(config = {}, now = Date.now(), timeZone = 'Asia/Shanghai') {
  const minutes = Number(config.caretakerSessionLimitMinutes || 0);
  if (Number.isFinite(minutes) && minutes > 0) return now + Math.round(minutes * 60000);
  const until = parseClockMinutes(config.caretakerSessionUntil, null);
  if (until === null) return 0;
  // 北京时间固定 UTC+8（无夏令时），按目标钟点精确到整分（秒=0），避免带秒漂移。
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' })
    .formatToParts(new Date(now));
  const y = Number(parts.find(p => p.type === 'year')?.value || 0);
  const mo = Number(parts.find(p => p.type === 'month')?.value || 0);
  const d = Number(parts.find(p => p.type === 'day')?.value || 0);
  const h = Math.floor(until / 60);
  const min = until % 60;
  let target = Date.UTC(y, mo - 1, d, h - 8, min, 0, 0);
  if (target <= now) target += 24 * 3600000; // 已过该钟点则算明天（跨午夜）
  return target;
}

export function sessionRemaining(config = {}, now = Date.now()) {
  const endsAt = Number(config.caretakerSessionLimitEndsAt || 0);
  return endsAt > 0 ? Math.max(0, endsAt - now) : 0;
}

export function formatSessionRemaining(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '不到 1 分';
  const total = Math.ceil(ms / 60000);
  const h = Math.floor(total / 60);
  const m = total % 60;
  if (h > 0) return m > 0 ? `${h}小时${m}分` : `${h}小时`;
  return `${m}分`;
}

export function caretakerSessionDue(config = {}, now = Date.now()) {
  const endsAt = Number(config.caretakerSessionLimitEndsAt || 0);
  if (config.caretakerEnabled !== true || endsAt <= 0 || now < endsAt) return { due: false, endsAt };
  const startedAt = Number(config.caretakerSessionLimitStartedAt || 0);
  return { due: true, endsAt, durationMs: startedAt > 0 ? Math.max(0, endsAt - startedAt) : 0 };
}

// 设置变更后的截止时间重算；返回需要合并进 config 的补丁字段。
export function applySessionLimitOnSettingsChange(config = {}, changes = {}, now = Date.now(), { autoOpened = false } = {}) {
  const touched = ['caretakerEnabled', 'caretakerSessionLimitMinutes', 'caretakerSessionUntil']
    .some(key => Object.hasOwn(changes, key));
  if (!touched) return {};

  // 互斥规范化：选「到几点」时清时长，选时长时清「到几点」。
  const patch = {};
  if (Object.hasOwn(changes, 'caretakerSessionUntil') && String(changes.caretakerSessionUntil || '').trim()) {
    patch.caretakerSessionLimitMinutes = 0;
  } else if (Object.hasOwn(changes, 'caretakerSessionLimitMinutes') && Number(changes.caretakerSessionLimitMinutes) > 0) {
    patch.caretakerSessionUntil = '';
  }
  // 夜间托管自动开的那次不受「本次时长」约束，仍按夜间时段出点关。
  if (autoOpened) return patch;
  const next = { ...config, ...changes, ...patch };
  if (next.caretakerEnabled !== true) {
    return { ...patch, caretakerSessionLimitEndsAt: 0, caretakerSessionLimitStartedAt: 0 };
  }
  const endsAt = sessionEndsAt(next, now);
  return {
    ...patch,
    caretakerSessionLimitEndsAt: endsAt,
    caretakerSessionLimitStartedAt: endsAt ? now : 0,
  };
}

export function describeSessionLimit(config = {}) {
  const minutes = Number(config.caretakerSessionLimitMinutes || 0);
  if (minutes > 0) return minutes % 60 === 0 ? `${minutes / 60} 小时` : `${minutes} 分钟`;
  const until = String(config.caretakerSessionUntil || '').trim();
  if (until) return `到 ${until}`;
  return '不限制（全天）';
}
