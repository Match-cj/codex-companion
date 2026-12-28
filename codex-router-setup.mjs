// 极简 Codex 混合模型路由的「配置开关」：生成合并模型目录 + 改/还原 ~/.codex/config.toml。
// 只动两个地方：官方 HTTP provider 的 base_url 改指本机路由；顶层加 model_catalog_json。
// 不改登录方式、不写 Key、不动其它配置；关闭时原样还原。
import { readFileSync, writeFileSync, existsSync, readdirSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { parseCodexConfigToml, readDeepSeekEndpoint } from './codex-mode.mjs';
import { CODEX_ROUTER_DEFAULT_PORT, CODEX_ROUTER_OFFICIAL_BASE } from './codex-router.mjs';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
export const OFFICIAL_PROVIDER_SECTION = 'model_providers.chatgpt-http';
export const ROUTER_BASE_URL = (port = CODEX_ROUTER_DEFAULT_PORT) => `http://127.0.0.1:${port}/v1`;

export function defaultStateDir() {
  return path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'CodexCompanion');
}
export function catalogPathFor(stateDir = defaultStateDir()) {
  return path.join(stateDir, 'codex-model-catalog.json');
}
export function statePathFor(stateDir = defaultStateDir()) {
  return path.join(stateDir, 'codex-router-state.json');
}

function findSectionRange(lines, sectionName) {
  const header = `[${sectionName}]`;
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim() === header) { start = i; break; }
  }
  if (start < 0) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^\s*\[.*\]\s*$/.test(lines[i])) { end = i; break; }
  }
  return { start, end };
}

function firstSectionLine(lines) {
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*\[.*\]\s*$/.test(lines[i])) return i;
  }
  return lines.length;
}

function tomlString(value) {
  return `"${String(value).replace(/\\/g, '/').replace(/"/g, '\\"')}"`;
}

// 纯函数：把官方 provider 的 base_url 指向本机路由，并在顶层加 model_catalog_json。
export function patchConfigForRouter(text, { port = CODEX_ROUTER_DEFAULT_PORT, catalogPath, providerSection = OFFICIAL_PROVIDER_SECTION } = {}) {
  const eol = String(text).includes('\r\n') ? '\r\n' : '\n';
  const lines = String(text).split(/\r?\n/);
  const range = findSectionRange(lines, providerSection);
  if (!range) return { ok: false, error: `config.toml 里找不到 [${providerSection}] 段，暂不支持自动开启` };
  const routerBase = ROUTER_BASE_URL(port);
  let originalBaseUrl = '';
  let baseReplaced = false;
  for (let i = range.start + 1; i < range.end; i++) {
    const m = lines[i].match(/^(\s*base_url\s*=\s*)(.*)$/);
    if (m) {
      if (!originalBaseUrl) originalBaseUrl = String(m[2]).trim().replace(/^["']|["']$/g, '');
      lines[i] = `${m[1]}${tomlString(routerBase)}`;
      baseReplaced = true;
    }
  }
  if (!baseReplaced) {
    lines.splice(range.start + 1, 0, `base_url = ${tomlString(routerBase)}`);
    originalBaseUrl = CODEX_ROUTER_OFFICIAL_BASE;
  }
  // 顶层 model_catalog_json：已有就替换，没有就插在第一个 [section] 之前。
  const topEnd = firstSectionLine(lines);
  let catalogSet = false;
  for (let i = 0; i < topEnd; i++) {
    if (/^\s*model_catalog_json\s*=/.test(lines[i])) {
      lines[i] = `model_catalog_json = ${tomlString(catalogPath)}`;
      catalogSet = true;
    }
  }
  if (!catalogSet) lines.splice(topEnd, 0, `model_catalog_json = ${tomlString(catalogPath)}`);
  return { ok: true, text: lines.join(eol), originalBaseUrl, providerSection, routerBase };
}

export function revertConfigFromRouter(text, { port = CODEX_ROUTER_DEFAULT_PORT, catalogPath, originalBaseUrl, providerSection = OFFICIAL_PROVIDER_SECTION } = {}) {
  const eol = String(text).includes('\r\n') ? '\r\n' : '\n';
  const lines = String(text).split(/\r?\n/);
  const routerBase = ROUTER_BASE_URL(port);
  let restored = false;
  const range = findSectionRange(lines, providerSection);
  if (range) {
    for (let i = range.start + 1; i < range.end; i++) {
      const m = lines[i].match(/^(\s*base_url\s*=\s*)(.*)$/);
      if (m && String(m[2]).trim().replace(/^["']|["']$/g, '') === routerBase) {
        lines[i] = `${m[1]}${tomlString(originalBaseUrl || CODEX_ROUTER_OFFICIAL_BASE)}`;
        restored = true;
      }
    }
  }
  let catalogCleared = false;
  if (catalogPath) {
    const topEnd = firstSectionLine(lines);
    for (let i = 0; i < topEnd; i++) {
      const m = lines[i].match(/^\s*model_catalog_json\s*=\s*(.*)$/);
      if (m && String(m[1]).trim().replace(/^["']|["']$/g, '').replace(/\\/g, '/') === String(catalogPath).replace(/\\/g, '/')) {
        lines.splice(i, 1);
        catalogCleared = true;
        break;
      }
    }
  }
  return { ok: restored || catalogCleared, text: lines.join(eol), restoredBaseUrl: restored, catalogCleared };
}

// 读官方模型列表：优先桌面/CLI 的 models_cache（挑模型最多的那个），排除 deepseek 条目。
export function loadOfficialModels(codexHome = path.join(os.homedir(), '.codex')) {
  const candidates = [];
  for (const name of readdirSync(codexHome)) {
    if (!/^models_cache.*\.json$/.test(name)) continue;
    try {
      const data = JSON.parse(readFileSync(path.join(codexHome, name), 'utf8'));
      const models = Array.isArray(data.models) ? data.models : [];
      candidates.push({ name, models });
    } catch {}
  }
  candidates.sort((a, b) => b.models.length - a.models.length);
  const best = candidates[0];
  if (!best) return { source: '', models: [] };
  return { source: best.name, models: best.models.filter(m => m && m.slug && !/^deepseek/i.test(String(m.slug))) };
}

export function loadDeepSeekModels(file = path.join(MODULE_DIR, 'codex-deepseek-models.json')) {
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'));
    return Array.isArray(data.models) ? data.models : [];
  } catch {
    return [];
  }
}

// 合并目录：官方模型 + DeepSeek 模型（去重；DeepSeek 条目去掉 minimal_client_version，避免小版本客户端把条目过滤掉）。
export function buildMergedCatalog({ codexHome = path.join(os.homedir(), '.codex'), deepSeekModelsFile, now = Date.now() } = {}) {
  const official = loadOfficialModels(codexHome);
  const deepseek = loadDeepSeekModels(deepSeekModelsFile).map((m) => {
    const copy = { ...m };
    delete copy.minimal_client_version;
    return copy;
  });
  // 兼容性归一化：
  //  - model_catalog_json 要求每个条目带 base_instructions 字符串，而 models_cache 里的新条目只有 model_messages.instructions_template；
  //    缺 base_instructions 就整份目录被 Codex 拒收（"Invalid configuration" / missing field 就是这么来的）。
  //  - Codex 0.142 的目录解析只认 text/image 两种输入模态（更新的模型带 audio 会被整份拒收）。
  const normalizeModel = (m) => {
    if (Array.isArray(m.input_modalities)) {
      const filtered = m.input_modalities.filter(x => x === 'text' || x === 'image');
      m.input_modalities = filtered.length ? filtered : ['text'];
    }
    if (typeof m.base_instructions !== 'string' || !m.base_instructions.trim()) {
      const fromMessages = m.model_messages && (m.model_messages.instructions_template || m.model_messages.persistent_instructions);
      m.base_instructions = typeof fromMessages === 'string' && fromMessages.trim()
        ? fromMessages
        : 'You are Codex, a coding agent. Follow the user instructions carefully and use the available tools when helpful.';
    }
    if (typeof m.supports_reasoning_summaries !== 'boolean') m.supports_reasoning_summaries = true;
    // 目录解析器要的是旧版字段集；models_cache 新格式省掉了几项，这里按默认值补齐。
    if (typeof m.prefer_websockets !== 'boolean') m.prefer_websockets = false;
    if (typeof m.supports_parallel_tool_calls !== 'boolean') m.supports_parallel_tool_calls = true;
    if (!('auto_compact_token_limit' in m)) m.auto_compact_token_limit = null;
    if (typeof m.reasoning_summary_format !== 'string') m.reasoning_summary_format = 'experimental';
    return m;
  };
  const seen = new Set();
  const models = [];
  for (const item of [...official.models, ...deepseek]) {
    const slug = String(item.slug || '');
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);
    models.push(normalizeModel({ ...item }));
  }
  return {
    catalog: { generated_at: new Date(now).toISOString(), generated_by: 'Codex Companion codex-router', models },
    officialSource: official.source,
    officialCount: official.models.length,
    deepSeekCount: deepseek.length,
  };
}

const normBase = (value) => String(value || '').trim().replace(/\/+$/, '').toLowerCase();

export function enableRouterSetup({ codexHome = path.join(os.homedir(), '.codex'), stateDir = defaultStateDir(), port = CODEX_ROUTER_DEFAULT_PORT } = {}) {
  const configPath = path.join(codexHome, 'config.toml');
  const catalogPath = catalogPathFor(stateDir);
  mkdirSync(stateDir, { recursive: true });
  const built = buildMergedCatalog({ codexHome });
  if (!built.officialCount) return { ok: false, error: '没找到官方模型列表（models_cache*.json），先正常启动一次 Codex 再试' };
  writeFileSync(catalogPath, JSON.stringify(built.catalog, null, 2), 'utf8');
  const before = readFileSync(configPath, 'utf8');
  const patched = patchConfigForRouter(before, { port, catalogPath });
  if (!patched.ok) return patched;
  const stateFile = statePathFor(stateDir);
  let previousState = null;
  try { previousState = JSON.parse(readFileSync(stateFile, 'utf8')); } catch {}
  const routerBase = patched.routerBase;
  const alreadyRouted = normBase(patched.originalBaseUrl) === normBase(routerBase);
  // 重复点启用（配置已指向本机路由）：别覆盖备份，也别把路由地址当成「官方地址」记下来，
  // 否则「恢复官方直连」会还原成一个指向本机路由的地址（2026-12-27 实测踩到）。
  const originalBaseUrl = alreadyRouted
    ? (previousState && previousState.originalBaseUrl && normBase(previousState.originalBaseUrl) !== normBase(routerBase)
      ? previousState.originalBaseUrl
      : CODEX_ROUTER_OFFICIAL_BASE)
    : patched.originalBaseUrl;
  if (!alreadyRouted) writeFileSync(path.join(stateDir, 'codex-config.before-router.toml'), before, 'utf8');
  writeFileSync(configPath, patched.text, 'utf8');
  const state = {
    enabled: true,
    enabledAt: previousState?.enabled && previousState.enabledAt ? previousState.enabledAt : new Date().toISOString(),
    codexHome,
    port,
    catalogPath,
    providerSection: patched.providerSection,
    originalBaseUrl,
    routerBase: patched.routerBase,
    officialModels: built.officialCount,
    deepSeekModels: built.deepSeekCount,
  };
  writeFileSync(stateFile, JSON.stringify(state, null, 2), 'utf8');
  return { ok: true, ...state, officialSource: built.officialSource };
}

export function disableRouterSetup({ codexHome = path.join(os.homedir(), '.codex'), stateDir = defaultStateDir() } = {}) {
  const stateFile = statePathFor(stateDir);
  let state = null;
  try { state = JSON.parse(readFileSync(stateFile, 'utf8')); } catch {}
  if (!state || !state.enabled) return { ok: true, alreadyDisabled: true };
  const configPath = path.join(codexHome, 'config.toml');
  const before = readFileSync(configPath, 'utf8');
  const routerBase = ROUTER_BASE_URL(state.port ?? CODEX_ROUTER_DEFAULT_PORT);
  // 老版重复启用会把 originalBaseUrl 写成路由自己；这里兜底回官方地址，保证「恢复官方直连」真的能还原。
  const originalBaseUrl = normBase(state.originalBaseUrl) && normBase(state.originalBaseUrl) !== normBase(routerBase)
    ? state.originalBaseUrl
    : CODEX_ROUTER_OFFICIAL_BASE;
  const reverted = revertConfigFromRouter(before, {
    port: state.port, catalogPath: state.catalogPath,
    originalBaseUrl, providerSection: state.providerSection,
  });
  writeFileSync(configPath, reverted.text, 'utf8');
  writeFileSync(stateFile, JSON.stringify({ ...state, enabled: false, originalBaseUrl, disabledAt: new Date().toISOString() }, null, 2), 'utf8');
  return { ok: true, restoredBaseUrl: reverted.restoredBaseUrl, catalogCleared: reverted.catalogCleared };
}

// DeepSeek API Key：只读/只写本机 ~/.codex/config.toml 的 [model_providers.deepseek] 段，明文永不回显。
export function readDeepSeekProviderStatus({ codexHome = path.join(os.homedir(), '.codex'), env = process.env } = {}) {
  const endpoint = readDeepSeekEndpoint({ codexHome, env });
  const hasKey = Boolean(endpoint && endpoint.apiKey);
  return { configured: hasKey, hasKey, baseUrl: endpoint?.baseUrl || '' };
}

export function setDeepSeekApiKey({ codexHome = path.join(os.homedir(), '.codex'), stateDir = defaultStateDir(), apiKey, baseUrl = 'https://api.deepseek.com/' } = {}) {
  const key = String(apiKey || '').trim();
  if (!/^sk-[A-Za-z0-9_-]{8,}$/.test(key)) return { ok: false, error: 'DeepSeek API Key 格式不对：应该是 sk- 开头的一串字符。' };
  const configPath = path.join(codexHome, 'config.toml');
  const before = readFileSync(configPath, 'utf8');
  const eol = before.includes('\r\n') ? '\r\n' : '\n';
  const lines = before.split(/\r?\n/);
  const section = 'model_providers.deepseek';
  const range = findSectionRange(lines, section);
  if (range) {
    let replaced = false;
    for (let i = range.start + 1; i < range.end; i++) {
      const m = lines[i].match(/^(\s*experimental_bearer_token\s*=\s*)(.*)$/);
      if (m) { lines[i] = `${m[1]}${tomlString(key)}`; replaced = true; break; }
    }
    if (!replaced) lines.splice(range.end, 0, `experimental_bearer_token = ${tomlString(key)}`);
  } else {
    if (lines.length && lines[lines.length - 1].trim() !== '') lines.push('');
    lines.push(`[${section}]`, 'supports_standalone_web_search = true', 'name = "deepseek"', `base_url = ${tomlString(baseUrl)}`, 'wire_api = "responses"', `experimental_bearer_token = ${tomlString(key)}`);
  }
  try {
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(path.join(stateDir, 'codex-config.before-deepseek-key.toml'), before, 'utf8');
  } catch {}
  writeFileSync(configPath, lines.join(eol), 'utf8');
  return { ok: true, saved: true, keyMask: `sk-***${key.slice(-4)}` };
}

export function readRouterSetupState({ stateDir = defaultStateDir() } = {}) {
  try { return JSON.parse(readFileSync(statePathFor(stateDir), 'utf8')); } catch { return { enabled: false }; }
}

// 挑最接近的同系列官方模型当模板：gpt-6.3-astra -> gpt-6.2-astra（同后缀优先、版本号最近）。
export function pickCatalogTemplate(models, slug) {
  const official = (models || []).filter(m => m && m.slug && !/^deepseek/i.test(String(m.slug)));
  if (!official.length) return null;
  const tail = String(slug || '').split('-').pop();
  const ver = String(slug || '').match(/(\d+(?:\.\d+)?)/)?.[1] || '';
  const score = (m) => {
    let s = 0;
    if (tail && String(m.slug).endsWith(`-${tail}`)) s += 100;
    const mv = String(m.slug).match(/(\d+(?:\.\d+)?)/)?.[1] || '';
    if (mv && ver) {
      const a = mv.split('.').map(Number), b = ver.split('.').map(Number);
      const diff = Math.abs((a[0] || 0) - (b[0] || 0)) * 10 + Math.abs((a[1] || 0) - (b[1] || 0));
      s += Math.max(0, 50 - diff * 5);
    }
    return s;
  };
  return official.slice().sort((a, b) => score(b) - score(a))[0];
}

// 官方常在服务端先上新模型（如 gpt-6.3-astra），而本机 models_cache / 静态合并目录还没更新，
// Codex 的 step_settings.rs 就会报 "Model metadata for `...` not found. Defaulting to fallback metadata"。
// 路由转发时能看到真实用到的模型名，把目录里缺的官方新模型按同系列模板补齐，重开 Codex 后警告消失。
// 只写 catalog 文件，不动 config.toml、不打断当前 Codex 会话。
export function syncCatalogWithSeenModels({ stateDir = defaultStateDir(), seenModels = [] } = {}) {
  const state = readRouterSetupState({ stateDir });
  if (!state || !state.enabled) return { ok: false, reason: 'router-disabled', added: [] };
  const catalogPath = catalogPathFor(stateDir);
  let catalog;
  try { catalog = JSON.parse(readFileSync(catalogPath, 'utf8')); } catch { return { ok: false, reason: 'catalog-missing', added: [] }; }
  if (!Array.isArray(catalog.models)) return { ok: false, reason: 'bad-catalog', added: [] };
  const existing = new Set(catalog.models.map(m => String(m.slug || '')));
  const added = [];
  for (const raw of Array.from(seenModels).sort()) {
    const slug = String(raw || '').trim();
    if (!slug || existing.has(slug) || /^deepseek/i.test(slug) || !/^gpt[-\d]/i.test(slug)) continue;
    const template = pickCatalogTemplate(catalog.models, slug);
    if (!template) continue;
    const copy = { ...template, slug, display_name: slug };
    delete copy.comp_hash;
    delete copy.fingerprint;
    catalog.models.push(copy);
    existing.add(slug);
    added.push({ slug, template: template.slug });
  }
  if (added.length) {
    catalog.generated_at = new Date().toISOString();
    writeFileSync(catalogPath, JSON.stringify(catalog, null, 2), 'utf8');
  }
  return { ok: true, added, catalogPath, modelCount: catalog.models.length };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const cmd = String(process.argv[2] || 'status').toLowerCase();
  let result;
  if (cmd === 'enable') result = enableRouterSetup();
  else if (cmd === 'disable') result = disableRouterSetup();
  else if (cmd === 'build-catalog') {
    const built = buildMergedCatalog();
    console.log(JSON.stringify({ ok: true, officialSource: built.officialSource, officialCount: built.officialCount, deepSeekCount: built.deepSeekCount }, null, 2));
    process.exit(0);
  } else result = readRouterSetupState();
  console.log(JSON.stringify(result, null, 2));
  if (cmd === 'enable' && result.ok) console.log('已开启：请彻底退出并重新打开 Codex（桌面版要连托盘一起退）。');
  if (cmd === 'disable' && result.ok) console.log('已还原为官方直连：请彻底退出并重新打开 Codex。');
  if (result && result.ok === false) process.exit(1);
}
