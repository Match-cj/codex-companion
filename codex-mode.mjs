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
  // 本机极简路由（Companion 内置，base_url=http://127.0.0.1:<port>/v1）：同一个 provider 下按模型名分流，
  // 所以模式要按当前模型名判：deepseek* 才算第三方（暂停官方额度托管），其余仍算官方订阅。
  const routed = /^https?:\/\/(?:127\.0\.0\.1|localhost):\d+(?:\/v1)?\/?$/i.test(baseUrl);
  const mode = routed
    ? (/^deepseek/i.test(model) ? 'third_party' : 'official')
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
    label: mode === 'official' ? 'ChatGPT 官方订阅' : (routed ? '第三方模型（DeepSeek）' : `第三方模型（${provider}）`),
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
