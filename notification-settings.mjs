export const notificationRules = [
  ['quota_early','额度提前恢复','原计划时间之前从有消耗恢复到 100%','刷新额度时检测；同一恢复不重复'],
  ['quota_reset_soon','额度即将重置','进入勾选的重置前提醒时间','按下方提前量；每个账号、周期、提前量一次'],
  ['quota_exhausted','额度用尽','已用额度达到 100%','检测到时；同账号同额度每天最多一次'],
  ['quota_expiry','重置次数即将到期','可用重置次数的到期时间在 7 天内','每天最多一次'],
  ['plan_expiry','会员即将到期','会员到期时间在 7 天内，或刚到期 48 小时内','每天最多一次；续期后按新到期时间重新计'],
  ['quota_waste','防浪费提醒（5 小时额度）','5 小时额度重置前还剩很多（下方可设提前量和剩余阈值）','每个账号每个周期最多一次；不需要就关掉'],
  ['auto_warmup','自动预热通知','自动预热真正发出请求并启动额度窗口后提醒','只在至少一个账号成功预热时发送；没有可预热账号时静默'],
  ['network_down','网络 / VPN 断开提醒','额度读不到，且诊断出断网、VPN / 代理掉线或连不上 OpenAI','故障时提醒一次，恢复后再提醒一次；10 分钟内不重复'],
  ['task_started','主对话开始','识别真实用户主对话，或从网页启动任务','建立话题时；子代理不通知'],
  ['task_completed','主对话完成或中止','主对话本轮有最终结果，或任务已中止','本轮结束时；不发送过程输出'],
  ['task_failed','主对话最终失败','任务失败或自动接管最终失败','最终失败时'],
  ['task_approval','任务等待确认','后台任务请求用户确认或补充输入','收到请求时'],
  ['task_stalled','任务长时间无进展','后台任务持续无新事件','按下方无进展分钟数'],
  ['takeover_start','开始自动接管','检测到符合自动接管条件的失败','开始接管时；需要已开启自动接管'],
  ['task_retry','逐次重试进度','后台正在等待自动重试','每次重试等待时；默认关闭'],
  ['context_pressure','上下文接近上限','主对话已用上下文超过 70% / 85% / 95%','每个对话每档一次；压缩或新对话后重新计'],
  ['service_exit','后台引擎退出','运行任务的 Codex 引擎意外退出','检测到退出时；不保证捕获 Companion 自身退出'],
  ['windows','Windows 应用通知','检测到 Windows 通知中心的新通知','收到时；还受下方应用静音控制'],
  ['retry_unhelpful','「重试」帮不上忙的提醒','桌面端出现自动重试点了也不会好的错误（如会话在另一个应用中打开）','出现时；默认关闭，历史里仍可查'],
].map(([id,name,condition,timing]) => ({ id,name,condition,timing,defaultEnabled:!['task_retry','retry_unhelpful'].includes(id) }));

export function resetReminderLeads(config) {
  return Array.isArray(config.resetReminderLeadMinutes) ? config.resetReminderLeadMinutes : [Number(config.resetReminderMinutes) || 15];
}

// 免打扰时段：只压掉次要信息，任务相关照常通知（夜里交代的活跑完要能知道）。
const QUIET_HOURS_ALWAYS_NOTIFY = new Set(['task_started', 'task_completed', 'task_failed', 'task_approval', 'task_stalled', 'takeover_start']);

export function parseClockMinutes(value, fallback) {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(value || '').trim());
  if (!match) return fallback;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return fallback;
  return hour * 60 + minute;
}

// 用北京时间判断时段，跟你 elsewhere 的日期口径一致；跨午夜（22:00→08:00）也支持。
export function shanghaiClockMinutes(value) {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(new Date(value));
  const hour = Number(parts.find(part => part.type === 'hour')?.value || 0) % 24;
  const minute = Number(parts.find(part => part.type === 'minute')?.value || 0);
  return hour * 60 + minute;
}

// 旧版默认把免打扰关着，等于功能白做。旧配置里存的 false 是继承来的默认值，
// 不是用户主动关的。用一次性版本标记：没标记的旧配置强制开启一次；打标记后
// 用户再手动开/关都尊重，不再被覆盖。
export const QUIET_HOURS_DEFAULT_VERSION = 2;
export function migrateQuietHours(storedConfig) {
  const stored = storedConfig && typeof storedConfig === 'object' ? storedConfig : {};
  if (stored.quietHoursDefaultVersion === QUIET_HOURS_DEFAULT_VERSION) return {};
  return { quietHoursEnabled: true, quietHoursDefaultVersion: QUIET_HOURS_DEFAULT_VERSION };
}

export function inQuietHours(config, nowMs = Date.now()) {
  if (!config?.quietHoursEnabled) return false;
  const start = parseClockMinutes(config.quietHoursStart, 22 * 60);
  const end = parseClockMinutes(config.quietHoursEnd, 8 * 60);
  if (start === end) return false;
  const now = shanghaiClockMinutes(nowMs);
  return start < end ? (now >= start && now < end) : (now >= start || now < end);
}

// 免打扰时段内是否压掉这类通知。没有类型的消息（无法判断重要性）照常发，避免误吞。
export function quietHoursMutes(config, type, nowMs = Date.now()) {
  if (!type || !inQuietHours(config, nowMs)) return false;
  return !QUIET_HOURS_ALWAYS_NOTIFY.has(type);
}
export function notificationEnabled(config, id) {
  return config.notificationTypes?.[id] ?? notificationRules.find(rule=>rule.id===id)?.defaultEnabled ?? true;
}
export function notificationType(text, appName, explicit) {
  if (explicit && notificationRules.some(rule=>rule.id===explicit)) return explicit;
  const body=String(text);
  if (body.startsWith('Windows 通知')) return 'windows';
  for (const [pattern,id] of [
    [/^Codex 额度已提前恢复/,'quota_early'],[/^Codex 额度即将重置/,'quota_reset_soon'],[/^Codex 额度已用尽/,'quota_exhausted'],[/^Codex 重置次数将在 7 天内到期/,'quota_expiry'],
    [/^Codex 会员(即将到期|已到期)/,'plan_expiry'],[/^Codex 5 小时额度快重置/,'quota_waste'],[/^(额度读不到了|网络已恢复)/,'network_down'],[/^这个「重试」不是模型繁忙/,'retry_unhelpful'],
    [/上下文已用约/,'context_pressure'],[/开始自动接管/,'takeover_start'],[/正在自动重试/,'task_retry'],[/^Codex 还在排队，已自动重试/,'task_retry'],[/等待确认\n/,'task_approval'],[/长时间没有进展/,'task_stalled'],[/后台服务已退出/,'service_exit'],
    [/状态：失败|自动接管重试没有成功|因 429 限流中断/,'task_failed'],[/状态：已完成|状态：已中断/,'task_completed'],[/Codex 对话已开始|Codex 任务已启动/,'task_started']
  ]) if(pattern.test(body)) return id;
  return '';
}
export function validateNotificationSettings(data) {
  const result={};
  if(Object.hasOwn(data,'notificationTypes')) {
    if(!data.notificationTypes || typeof data.notificationTypes!=='object' || Array.isArray(data.notificationTypes)) throw Error('通知开关格式不正确。');
    result.notificationTypes={};
    for(const [id,value] of Object.entries(data.notificationTypes)) {
      if(!notificationRules.some(rule=>rule.id===id) || typeof value!=='boolean') throw Error('包含未知通知类型或无效开关。');
      result.notificationTypes[id]=value;
    }
  }
  if(Object.hasOwn(data,'resetReminderLeadMinutes')) {
    const values=data.resetReminderLeadMinutes;
    if(!Array.isArray(values) || values.length>20 || values.some(v=>!Number.isInteger(v)||v<1||v>10080)) throw Error('提前量应为 1～10080 分钟，最多 20 项；可全部取消。');
    result.resetReminderLeadMinutes=[...new Set(values)].sort((a,b)=>b-a);
  }
  if(Object.hasOwn(data,'quietHoursEnabled')) {
    if(typeof data.quietHoursEnabled!=='boolean') throw Error('免打扰开关格式不正确。');
    result.quietHoursEnabled=data.quietHoursEnabled;
  }
  if(Object.hasOwn(data,'quietHoursStart')) {
    if(parseClockMinutes(data.quietHoursStart,null)===null) throw Error('免打扰开始时间应为 HH:MM。');
    result.quietHoursStart=data.quietHoursStart;
  }
  if(Object.hasOwn(data,'quietHoursEnd')) {
    if(parseClockMinutes(data.quietHoursEnd,null)===null) throw Error('免打扰结束时间应为 HH:MM。');
    result.quietHoursEnd=data.quietHoursEnd;
  }
  if(Object.hasOwn(data,'stallMinutes')) {
    if(!Number.isInteger(data.stallMinutes)||data.stallMinutes<1||data.stallMinutes>1440) throw Error('无进展时间应为 1～1440 分钟。');
    result.stallMinutes=data.stallMinutes;
  }
  if(Object.hasOwn(data,'wasteReminderLeadMinutes')) {
    if(!Number.isInteger(data.wasteReminderLeadMinutes)||data.wasteReminderLeadMinutes<1||data.wasteReminderLeadMinutes>1440) throw Error('防浪费提前量应为 1～1440 分钟。');
    result.wasteReminderLeadMinutes=data.wasteReminderLeadMinutes;
  }
  if(Object.hasOwn(data,'wasteReminderMinPercent')) {
    if(!Number.isInteger(data.wasteReminderMinPercent)||data.wasteReminderMinPercent<1||data.wasteReminderMinPercent>99) throw Error('防浪费剩余阈值应为 1～99 之间的整数百分比。');
    result.wasteReminderMinPercent=data.wasteReminderMinPercent;
  }
  if(Object.hasOwn(data,'resetCreditAutoRedeem')) {
    if(typeof data.resetCreditAutoRedeem!=='boolean') throw Error('重置卡自动使用开关格式不正确。');
    result.resetCreditAutoRedeem=data.resetCreditAutoRedeem;
  }
  if(Object.hasOwn(data,'resetCreditAutoRedeemLeadMinutes')) {
    if(!Number.isInteger(data.resetCreditAutoRedeemLeadMinutes)||data.resetCreditAutoRedeemLeadMinutes<1||data.resetCreditAutoRedeemLeadMinutes>1440) throw Error('重置卡提前自动使用应为 1～1440 分钟。');
    result.resetCreditAutoRedeemLeadMinutes=data.resetCreditAutoRedeemLeadMinutes;
  }
  // 托管（手动立即）/ 夜间托管（到点自动）：总开关 + 子开关 + 时段 + 预留 / 空转阈值。
  for(const key of ['caretakerEnabled','caretakerQuotaEnabled','caretakerQuotaResumeEnabled','caretakerNightPilotEnabled','caretakerProactiveSwitch','caretakerAutoSchedule','caretakerWindowEnabled','caretakerWeeklyReserveEnabled']) {
    if(Object.hasOwn(data,key)) {
      if(typeof data[key]!=='boolean') throw Error('托管开关格式不正确。');
      result[key]=data[key];
    }
  }
  // 时段起止：HH:MM，北京时间，支持跨午夜（22:00→08:00）。
  for(const key of ['caretakerStart','caretakerEnd']) {
    if(Object.hasOwn(data,key)) {
      if(parseClockMinutes(data[key],null)===null) throw Error('托管时段格式不正确，应为 HH:MM（如 22:00）。');
      result[key]=String(data[key]);
    }
  }
  if(Object.hasOwn(data,'caretakerWeeklyReservePerWorkday')) {
    if(!Number.isInteger(data.caretakerWeeklyReservePerWorkday)||data.caretakerWeeklyReservePerWorkday<0||data.caretakerWeeklyReservePerWorkday>100) throw Error('每工作日预留应为 0～100 之间的整数百分比。');
    result.caretakerWeeklyReservePerWorkday=data.caretakerWeeklyReservePerWorkday;
  }
  // 手动托管「本次时长 / 托管到几点」（2026-12-26）：0=不限；时长 1～1440 分钟；到几点 HH:MM。
  if(Object.hasOwn(data,'caretakerSessionLimitMinutes')) {
    if(!Number.isInteger(data.caretakerSessionLimitMinutes)||data.caretakerSessionLimitMinutes<0||data.caretakerSessionLimitMinutes>1440) throw Error('本次托管时长应为 0～1440 分钟。');
    result.caretakerSessionLimitMinutes=data.caretakerSessionLimitMinutes;
  }
  if(Object.hasOwn(data,'caretakerSessionUntil')) {
    const value=String(data.caretakerSessionUntil||'').trim();
    if(value&&parseClockMinutes(value,null)===null) throw Error('托管到几点应为 HH:MM（如 23:30）。');
    result.caretakerSessionUntil=value;
  }
  if(Object.hasOwn(data,'caretakerPrimaryReserve')) {
    if(!Number.isInteger(data.caretakerPrimaryReserve)||data.caretakerPrimaryReserve<0||data.caretakerPrimaryReserve>100) throw Error('切号保底 5 小时额度应为 0～100 之间的整数百分比。');
    result.caretakerPrimaryReserve=data.caretakerPrimaryReserve;
  }
  if(Object.hasOwn(data,'caretakerMaxIdleRounds')) {
    if(!Number.isInteger(data.caretakerMaxIdleRounds)||data.caretakerMaxIdleRounds<1||data.caretakerMaxIdleRounds>10) throw Error('空转停止轮数应为 1～10。');
    result.caretakerMaxIdleRounds=data.caretakerMaxIdleRounds;
  }
  // 自动预热：默认关；间隔 5～240 分钟。只预热确实空闲的号，不让额度重置变快。
  if(Object.hasOwn(data,'autoWarmupEnabled')) {
    if(typeof data.autoWarmupEnabled!=='boolean') throw Error('自动预热开关格式不正确。');
    result.autoWarmupEnabled=data.autoWarmupEnabled;
  }
  if(Object.hasOwn(data,'autoWarmupIntervalMinutes')) {
    if(!Number.isInteger(data.autoWarmupIntervalMinutes)||data.autoWarmupIntervalMinutes<5||data.autoWarmupIntervalMinutes>240) throw Error('自动预热间隔应为 5～240 分钟。');
    result.autoWarmupIntervalMinutes=data.autoWarmupIntervalMinutes;
  }
  return result;
}
export function nextResetReminder(ledger,key,{resetAt,now,leads,windowMinutes}) {
  if(!Number.isFinite(resetAt)||resetAt<=now) return null;
  const remaining=resetAt-now;
  const due=leads.filter(m=>Number.isInteger(m)&&m>0&&(!windowMinutes||m<=windowMinutes)&&remaining<=m*60).sort((a,b)=>a-b);
  if(!due.length) return null;
  // 官方返回的重置时间偶尔会有一两秒的抖动（21:30:09 ↔ 21:30:10）。
  // 严格相等会把这种抖动当成新周期，导致同一窗口重复提醒；±120 秒内视为同一周期。
  const previousEntry=ledger[key];
  const sameCycle=previousEntry&&Number.isFinite(previousEntry.resetAt)&&Math.abs(previousEntry.resetAt-resetAt)<=120;
  const previous=sameCycle?previousEntry.sentMinutes||[]:[];
  const nearest=due[0];
  ledger[key]={resetAt,sentMinutes:[...new Set([...previous,...due])]};
  return previous.includes(nearest) ? null : nearest;
}

// 会员到期时间可能是 ISO 字符串，也可能是秒/毫秒时间戳，统一换算成秒。
export function parseExpirySeconds(value) {
  if (value == null || value === '') return NaN;
  if (typeof value === 'number' && Number.isFinite(value)) return value > 1e12 ? Math.floor(value / 1000) : Math.floor(value);
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^\d{10,13}$/.test(trimmed)) { const num = Number(trimmed); return num > 1e12 ? Math.floor(num / 1000) : Math.floor(num); }
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) ? Math.floor(parsed / 1000) : NaN;
  }
  return NaN;
}

// 付费计划 + 到期时间已过 = 本地令牌还是旧的，不代表真过期（续费后要等令牌刷新才更新）。
// 实测案例：账号续费后 plan_type=plus 且能正常用，但 subscription_expires_at 还停在昨天。
const PAID_PLANS = new Set(['plus', 'pro', 'team', 'enterprise']);
export function planExpiryStale(account) {
  const plan = String(account?.plan_type || '').toLowerCase();
  const expiry = parseExpirySeconds(account?.subscription_expires_at);
  return PAID_PLANS.has(plan) && Number.isFinite(expiry) && expiry <= Date.now() / 1000;
}

// 一句话说明会员到期情况：空字符串 = 不用提。
export function planExpirySuffix(account) {
  const expiry = parseExpirySeconds(account?.subscription_expires_at);
  if (!Number.isFinite(expiry) || planExpiryStale(account)) return '';
  if (expiry <= Date.now() / 1000) return '会员已到期';
  const days = (expiry - Date.now() / 1000) / 86400;
  const date = new Date(expiry * 1000).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
  return days <= 7 ? `会员 ${date} 到期` : '';
}

// 防浪费提醒：5 小时额度快重置了但还剩很多，提醒一次别浪费。
// 每个账号、每个重置周期最多一次；官方重置时间偶有一两秒抖动，±120 秒内视为同一周期。
// 当天是否已经为「同一条额度通知」报过（含托管暂存）。
// 托管期间次要通知被 notify() 暂存：sent=false、reason='caretaker-deferred'，
// 旧的去重只认 sent=true，于是状态机一抖动就重复暂存同一条，攒进结束报告刷屏。
// 判据：今天 + appName=Codex 额度 + 指定特征串全命中，且不是 type-disabled/muted 这类「没发成功」的失败态。
// 注意只用于「额度已用尽/即将重置」这类幂等通知，不用于图片回传失败等需要重试的条目。
export function quotaNoticeAlreadyToday(history, needles, dayKeyOf, now = Date.now()) {
  const list = Array.isArray(history) ? history : [];
  const today = dayKeyOf ? dayKeyOf(now) : new Date(now).toISOString().slice(0, 10);
  const wanted = (Array.isArray(needles) ? needles : [needles]).map(v => String(v));
  return list.some(item => {
    if (!item || item.appName !== 'Codex 额度') return false;
    // type-disabled / muted / 发送异常 = 没真正报给用户，允许下次补报；其余（sent/deferred/quiet）都算报过。
    if (['type-disabled', 'muted', 'feishu-not-configured'].includes(item.reason)) return false;
    if (item.reason && /fail|error|异常|失败/.test(String(item.reason))) return false;
    const day = dayKeyOf ? dayKeyOf(item.at) : new Date(item.at).toISOString().slice(0, 10);
    if (day !== today) return false;
    const body = String(item.body || '');
    return wanted.every(needle => body.includes(needle));
  });
}

export function nextWasteReminder(ledger,key,{resetAt,now,leadMinutes,remainingPercent,minPercent,windowMinutes}) {
  const lead=Number(leadMinutes)>0?Number(leadMinutes):30;
  const min=Number(minPercent)>0?Number(minPercent):30;
  if(!Number.isFinite(resetAt)||resetAt<=now) return false;
  // 只看小时级窗口（5 小时额度），周额度重置前剩得多是正常事，不提醒。
  if(Number.isFinite(windowMinutes)&&windowMinutes>1440) return false;
  if(!Number.isFinite(remainingPercent)||remainingPercent<min) return false;
  if(resetAt-now>lead*60) return false;
  const previousEntry=ledger[key];
  const sameCycle=previousEntry&&Number.isFinite(previousEntry.resetAt)&&Math.abs(previousEntry.resetAt-resetAt)<=120;
  if(sameCycle&&previousEntry.notified) return false;
  ledger[key]={resetAt,notified:true};
  return true;
}
