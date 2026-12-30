// 识别当前 Codex 用的是官方订阅额度，还是第三方 API 模型。
// 只读取 ~/.codex/config.toml 的少量字段，不解析整份 TOML、不碰凭据、不改任何文件。
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const OFFICIAL_PROVIDERS = new Set(['', 'openai', 'chatgpt', 'chatgpt-http', 'codex']);

function unquote(value) {
  const v = String(value || '').trim();
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) return v.slice(1, -1);
  return v;
}

export function parseCodexConfigToml(text) {
  const src = String(text || '');
  const lines = src.split(/\r?\n/);
  const top = {};
  const sections = new Map();
  let section = null;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const header = trimmed.match(/^\[([^\]]+)\]$/);
    if (header) {
      section = header[1];
      if (!sections.has(section)) sections.set(section, {});
      continue;
    }
    const kv = trimmed.match(/^([A-Za-z0-9_.-]+)\s*=\s*(.*)$/);
    if (!kv) continue;
    const key = kv[1];
    const value = unquote(kv[2].replace(/\s+#.*$/, ''));
    if (section) sections.get(section)[key] = value;
    else top[key] = value;
  }
  return { top, sections };
}

export function classifyCodexMode(parsed) {
  const top = parsed?.top || {};
  const sections = parsed?.sections || new Map();
  const provider = String(top.model_provider || 'openai').trim() || 'openai';
  const model = String(top.model || '').trim();
  const authMethod = String(top.preferred_auth_method || '').trim().toLowerCase();
  const forcedLogin = String(top.forced_login_method || '').trim().toLowerCase();
  const providerSection = sections.get(`model_providers.${provider}`) || {};
  const baseUrl = String(providerSection.base_url || '').trim();
  const envKey = String(providerSection.env_key || '').trim();
  const requiresOpenAiAuth = String(providerSection.requires_openai_auth || '').trim().toLowerCase() === 'true';
  const apiKeyMode = authMethod === 'apikey' || forcedLogin === 'api';
  const isOfficialProvider = OFFICIAL_PROVIDERS.has(provider.toLowerCase()) && !baseUrl.includes('api.deepseek.com');
  // 本机极简路由（Companion 内置，base_url=http://127.0.0.1:<port>/v1）：同一个 provider 下按请求体
// 的模型名分流，官方 GPT 与 DeepSeek 随时可能交替使用。Codex 桌面端会把「某次选过的模型」写进
// config.toml 顶层 model，但每个对话又有自己的模型覆盖——所以顶层 model 不能代表当前对话用什么。
// 路由模式下官方额度链路必须常开（刷新/托管/切号/预热/额度恢复续跑），不能因为顶层 model 是
// deepseek-flash 就把整个官方模式停掉；具体哪条通道正在用，由 isDeepSeekCurrentlyActive 看真实请求。
  const routed = /^https?:\/\/(?:127\.0\.0\.1|localhost):\d+(?:\/v1)?\/?$/i.test(baseUrl);
  const mode = routed
    ? 'official'
    : ((!isOfficialProvider || apiKeyMode) ? 'third_party' : 'official');
  return {
    mode,
    routed,
    provider,
    model,
    baseUrl,
    envKey,
    requiresOpenAiAuth,
    apiKeyMode,
    label: routed ? '混合模型路由（官方 + DeepSeek）' : (mode === 'official' ? 'ChatGPT 官方订阅' : `第三方模型（${provider}）`),
  };
}

export function readCodexMode({ codexHome = path.join(os.homedir(), '.codex'), now = Date.now() } = {}) {
  const configPath = path.join(codexHome, 'config.toml');
  try {
    const text = readFileSync(configPath, 'utf8');
    const parsed = parseCodexConfigToml(text);
    let configMtimeMs = 0;
    try { configMtimeMs = statSync(configPath).mtimeMs; } catch {}
    return { ...classifyCodexMode(parsed), configPath, configMtimeMs, readAt: now, error: null };
  } catch (error) {
    return {
      mode: 'official', provider: 'openai', model: '', baseUrl: '', envKey: '',
      requiresOpenAiAuth: false, apiKeyMode: false, label: 'ChatGPT 官方订阅',
      configPath, configMtimeMs: 0, readAt: now, error: error?.message || 'read failed',
    };
  }
}

// DeepSeek 配置与「当前 Codex 正在用哪个模型」解耦：即使当前跑的是 GPT，
// 只要 config.toml 里配过 deepseek 或环境里有 Key，余额/用量也要一直能显示。
export function readDeepSeekEndpoint({ codexHome = path.join(os.homedir(), '.codex'), env = process.env } = {}) {
  let baseUrl = '';
  let configKey = '';
  let envKeyName = '';
  try {
    const parsed = parseCodexConfigToml(readFileSync(path.join(codexHome, 'config.toml'), 'utf8'));
    const section = parsed.sections.get('model_providers.deepseek') || {};
    baseUrl = String(section.base_url || '').trim();
    configKey = unquote(section.experimental_bearer_token || '');
    envKeyName = unquote(section.env_key || '');
  } catch {}
  const apiKey = String(env.DEEPSEEK_API_KEY || '').trim()
    || (envKeyName ? String(env[envKeyName] || '').trim() : '')
    || configKey;
  return { apiKey, baseUrl, envKey: envKeyName };
}

// 「当前是否真的在用 DeepSeek」只用于切换圆环/卡片高亮，绝不能拿它暂停官方额度链路。
// 混合路由模式下以「最近一个真实对话回合用的模型」为准（conversationModel，10 分钟内有效）；
// 没有对话记录时才退回网关 lastRoute。原因：Codex 会用 config.toml 顶层 model（常滞留
// deepseek-flash）发内部后台请求，那些请求不写会话日志，不能让它把圆环翻成 DeepSeek 余额。
// 非路由的老第三方模式沿用 config.toml 判定，保持既有行为。
export function isDeepSeekCurrentlyActive({ mode = null, lastRoute = null, setupEnabled = false, now = Date.now(), recentMs = 10 * 60 * 1000, conversationModel = null } = {}) {
  if (mode && mode.routed) {
    if (!setupEnabled) return false;
    const model = String(conversationModel?.model || '').trim().toLowerCase();
    const at = Number(conversationModel?.at || 0);
    if (model) {
      if (!at || now - at >= recentMs) return false;
      return model.startsWith('deepseek');
    }
    if (!lastRoute || lastRoute.kind !== 'deepseek') return false;
    return now - Number(lastRoute.at || 0) < recentMs;
  }
  if (!mode || mode.mode !== 'third_party') return false;
  const provider = String(mode.provider || '').toLowerCase();
  const model = String(mode.model || '').toLowerCase();
  return provider === 'deepseek' || model.startsWith('deepseek');
}
