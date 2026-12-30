// 极简 Codex 混合模型路由（本机 HTTP 网关，127.0.0.1）。
// 目的：让同一个 Codex 客户端里，模型选择器同时列出官方 GPT 与 DeepSeek，
// 选哪个模型就走哪家，不用来回切供应商/改配置。
// 做法只做最小转发，不做协议转换：
//   Codex -> http://127.0.0.1:<port>/v1/... -> 按请求体里的 model 名分流：
//     - deepseek*  -> DeepSeek API（config.toml [model_providers.deepseek] 的 base_url + Key）
//     - 其他       -> ChatGPT 官方（chatgpt.com/backend-api/codex，带 Codex 自己发的登录凭据）
// DeepSeek 官方已支持 Responses API（wire_api=responses），所以同一份请求体两边通用。
// 出站网络：官方走系统代理优先（读注册表，和 Companion 其它出站一致），失败回退直连；
// DeepSeek 走直连优先，失败再回退代理。本机回环地址永远直连。
import http from 'node:http';
import https from 'node:https';
import httpsProxyAgentPkg from 'https-proxy-agent';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { readDeepSeekEndpoint } from './codex-mode.mjs';
import { readSystemProxy } from './network-health.mjs';
import { noteSlowOp } from './perf-lag.mjs';

const HttpsProxyAgent = httpsProxyAgentPkg.HttpsProxyAgent || httpsProxyAgentPkg;

export const CODEX_ROUTER_DEFAULT_PORT = 17842;
export const CODEX_ROUTER_OFFICIAL_BASE = 'https://chatgpt.com/backend-api/codex';
export const CODEX_ROUTER_DEEPSEEK_BASE = 'https://api.deepseek.com/';
const MAX_REQUESTS_KEPT = 30;
const HOP_BY_HOP = new Set([
  'host', 'connection', 'keep-alive', 'proxy-connection', 'transfer-encoding',
  'content-length', 'expect', 'upgrade', 'te', 'trailer', 'accept-encoding',
]);

export function isDeepSeekModelName(model) {
  return /^deepseek/i.test(String(model || '').trim());
}

// 纯函数：按模型名决定转发目标（单测直接钉它）。
export function resolveRouterTarget({ model, deepseekBaseUrl, officialBaseUrl } = {}) {
  if (isDeepSeekModelName(model)) {
    const base = String(deepseekBaseUrl || CODEX_ROUTER_DEEPSEEK_BASE).trim() || CODEX_ROUTER_DEEPSEEK_BASE;
    return { kind: 'deepseek', baseUrl: base.replace(/\/+$/, '') };
  }
  const base = String(officialBaseUrl || CODEX_ROUTER_OFFICIAL_BASE).trim() || CODEX_ROUTER_OFFICIAL_BASE;
  return { kind: 'official', baseUrl: base.replace(/\/+$/, '') };
}

// Codex 的 base_url 是 http://127.0.0.1:<port>/v1，请求路径形如 /v1/responses?x=1。
// 上游要的是 /responses（接在各家 base_url 后面）。
export function stripRouterPrefix(reqUrl) {
  const raw = String(reqUrl || '/');
  const q = raw.indexOf('?');
  const pathname = q >= 0 ? raw.slice(0, q) : raw;
  const search = q >= 0 ? raw.slice(q) : '';
  let rest = pathname.replace(/^\/v1(?=\/|$)/, '');
  if (!rest.startsWith('/')) rest = '/' + rest;
  return { pathname: rest || '/', search };
}

export function readCodexAuthToken({ codexHome = path.join(os.homedir(), '.codex') } = {}) {
  try {
    const auth = JSON.parse(readFileSync(path.join(codexHome, 'auth.json'), 'utf8'));
    const tokens = auth.tokens || {};
    return {
      token: String(tokens.access_token || auth.OPENAI_API_KEY || ''),
      accountId: String(tokens.account_id || ''),
    };
  } catch {
    return { token: '', accountId: '' };
  }
}

function jsonError(res, status, message) {
  if (res.headersSent) { try { res.end(); } catch {} return; }
  const body = JSON.stringify({ error: { message: `Companion Router: ${message}`, type: 'router_error' } });
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}

// 大请求体（例如 /images/edits 带多张 base64 图片，动辄几十 MB）不能再整份转字符串 + JSON.parse：
// 那是同步 CPU 活，会把同一个进程里的 /api/status 一起堵住，浮窗跟着冻结。
// 超过 256KB 的请求体只扫描头尾各 64KB 找 "model" 字段（Codex 总把它放在开头附近），小请求照旧完整解析。
const MODEL_PARSE_WHOLE_LIMIT = 256 * 1024;
const MODEL_SCAN_SLICE = 64 * 1024;
export function readModelFromBody(body) {
  if (!body || !body.length) return '';
  if (body.length <= MODEL_PARSE_WHOLE_LIMIT) {
    try {
      const parsed = JSON.parse(body.toString('utf8'));
      return String(parsed && parsed.model ? parsed.model : '');
    } catch {
      return '';
    }
  }
  const head = body.subarray(0, MODEL_SCAN_SLICE).toString('utf8');
  const tail = body.subarray(Math.max(0, body.length - MODEL_SCAN_SLICE)).toString('utf8');
  const match = `${head}\n${tail}`.match(/"model"\s*:\s*"([^"\\]{1,120})"/);
  return match ? match[1] : '';
}

function isLoopbackHost(hostname) {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1' || hostname === '[::1]';
}

// 发一个上游请求，resolve 成 IncomingMessage（响应头已到）。
// https 走代理时用 CONNECT 隧道（HttpsProxyAgent）；直连就是普通 https 请求。
function sendUpstream({ url, method, headers, body, proxy, timeoutMs = 20000 }) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const isHttps = target.protocol === 'https:';
    const agent = isHttps && proxy ? new HttpsProxyAgent(`http://${proxy.host}:${proxy.port}`) : undefined;
    const options = { method, headers, timeout: timeoutMs, ...(agent ? { agent } : {}) };
    const client = isHttps ? https : http;
    const request = client.request(url, options);
    const cleanup = () => {
      request.removeListener('response', onResponse);
      request.removeListener('error', onError);
      request.removeListener('timeout', onTimeout);
    };
    const onResponse = (response) => { response.setTimeout(0); cleanup(); resolve(response); };
    const onError = (error) => { cleanup(); reject(error); };
    const onTimeout = () => { request.destroy(new Error('upstream connect timeout')); };
    request.once('response', onResponse);
    request.once('error', onError);
    request.once('timeout', onTimeout);
    if (body && body.length) request.end(body); else request.end();
  });
}

export function createCodexRouter(options = {}) {
  const configuredPort = options.port === undefined ? CODEX_ROUTER_DEFAULT_PORT : Number(options.port);
  const port = Number.isFinite(configuredPort) ? configuredPort : CODEX_ROUTER_DEFAULT_PORT;
  const host = options.host || '127.0.0.1';
  const codexHome = options.codexHome || path.join(os.homedir(), '.codex');
  const getDeepSeekEndpoint = options.getDeepSeekEndpoint
    || (() => readDeepSeekEndpoint({ codexHome, env: process.env }));
  const officialBaseUrl = options.officialBaseUrl || CODEX_ROUTER_OFFICIAL_BASE;
  const proxyResolver = options.resolveProxy || (async () => {
    try {
      const parsed = await readSystemProxy({});
      return parsed && parsed.address ? { host: parsed.host, port: parsed.port } : null;
    } catch { return null; }
  });
  const state = {
    enabled: Boolean(options.enabled),
    listening: false,
    host,
    port,
    startedAt: 0,
    lastError: null,
    lastRoute: null,
    stats: { official: 0, deepseek: 0, errors: 0 },
    requests: [],
    seenModels: new Set(),
  };
  let server = null;
  let proxyCache = { at: 0, value: null };

  async function currentProxy() {
    if (options.skipProxy) return null;
    if (Date.now() - proxyCache.at < 60000) return proxyCache.value;
    let value = null;
    try { value = await proxyResolver(); } catch {}
    proxyCache = { at: Date.now(), value };
    return value;
  }

  function remember(entry) {
    state.requests.push(entry);
    if (state.requests.length > MAX_REQUESTS_KEPT) state.requests.splice(0, state.requests.length - MAX_REQUESTS_KEPT);
  }

  async function handle(req, res) {
    const startedAt = Date.now();
    try {
      if (req.method === 'GET' && req.url === '/__router/status') {
        const body = JSON.stringify({
          ok: true, listening: state.listening, port: state.port,
          lastRoute: state.lastRoute, stats: state.stats, requests: state.requests.slice(-8), lastError: state.lastError,
        });
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(body);
        return;
      }
      const { pathname, search } = stripRouterPrefix(req.url);
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const bodyStartedAt = performance.now();
      const body = Buffer.concat(chunks);
      const model = readModelFromBody(body);
      noteSlowOp('router-body', performance.now() - bodyStartedAt, `bytes=${body.length} path=${pathname}`);
      if (model) state.seenModels.add(model);
      const endpoint = getDeepSeekEndpoint() || {};
      const target = resolveRouterTarget({ model, deepseekBaseUrl: endpoint.baseUrl, officialBaseUrl });

      const headers = {};
      for (const [key, value] of Object.entries(req.headers)) {
        if (HOP_BY_HOP.has(String(key).toLowerCase())) continue;
        if (value === undefined) continue;
        headers[key] = value;
      }
      headers['accept-encoding'] = 'identity';

      if (target.kind === 'deepseek') {
        if (!endpoint.apiKey) return jsonError(res, 500, 'DeepSeek API Key 未配置（~/.codex/config.toml 的 [model_providers.deepseek]）');
        delete headers['chatgpt-account-id'];
        delete headers['cookie'];
        delete headers['originator'];
        delete headers['session_id'];
        headers['authorization'] = `Bearer ${endpoint.apiKey}`;
      } else {
        const authHeader = String(headers['authorization'] || '');
        if (!authHeader || /^Bearer\s+PROXY_MANAGED/i.test(authHeader)) {
          const auth = readCodexAuthToken({ codexHome });
          if (auth.token) {
            headers['authorization'] = `Bearer ${auth.token}`;
            if (auth.accountId && !headers['chatgpt-account-id']) headers['chatgpt-account-id'] = auth.accountId;
          }
        }
      }

      const upstreamUrl = `${target.baseUrl}${pathname}${search}`;
      const targetHost = new URL(upstreamUrl).hostname;
      const proxy = isLoopbackHost(targetHost) ? null : await currentProxy();
      const attempts = target.kind === 'official' ? [proxy, null] : [null, proxy];
      let upstream = null;
      let lastAttemptError = null;
      for (const attemptProxy of attempts) {
        if (upstream) break;
        if (attemptProxy === undefined) continue;
        try {
          upstream = await sendUpstream({ url: upstreamUrl, method: req.method, headers, body, proxy: attemptProxy });
        } catch (error) {
          lastAttemptError = error;
        }
      }
      if (!upstream) throw lastAttemptError || new Error('upstream unreachable');

      const responseHeaders = {};
      for (const name of ['content-type', 'cache-control', 'retry-after', 'x-request-id', 'openai-processing-ms', 'location']) {
        const value = upstream.headers[name];
        if (value) responseHeaders[name] = value;
      }
      if (!responseHeaders['content-type']) responseHeaders['content-type'] = 'application/json; charset=utf-8';
      if (String(responseHeaders['content-type']).includes('text/event-stream')) responseHeaders['cache-control'] = 'no-cache';
      res.writeHead(upstream.statusCode || 502, responseHeaders);
      upstream.on('error', () => { try { res.end(); } catch {} });
      res.on('close', () => { if (!upstream.destroyed) upstream.destroy(); });
      upstream.pipe(res);

      state.stats[target.kind] += 1;
      const entry = { at: startedAt, method: req.method, path: pathname, model, kind: target.kind, status: upstream.statusCode, ms: Date.now() - startedAt };
      state.lastRoute = entry;
      remember(entry);
    } catch (error) {
      state.stats.errors += 1;
      state.lastError = String(error && error.message ? error.message : error);
      remember({ at: startedAt, method: req.method, path: req.url, model: '', kind: 'error', status: 502, ms: Date.now() - startedAt, error: state.lastError });
      jsonError(res, 502, `转发失败：${state.lastError}`);
    }
  }

  function start() {
    if (server) return Promise.resolve({ ok: true, port: state.port });
    return new Promise((resolve) => {
      server = http.createServer(handle);
      server.keepAliveTimeout = 65000;
      server.on('error', (error) => {
        state.lastError = String(error && error.message ? error.message : error);
        state.listening = false;
        server = null;
        resolve({ ok: false, port: state.port, error: state.lastError });
      });
      server.listen(port, host, () => {
        state.listening = true;
        const address = server.address();
        if (address && typeof address === 'object' && address.port) state.port = address.port;
        state.startedAt = Date.now();
        state.lastError = null;
        resolve({ ok: true, port: state.port });
      });
    });
  }

  function stop() {
    if (!server) return Promise.resolve();
    const closing = server;
    server = null;
    state.listening = false;
    return new Promise((resolve) => closing.close(() => resolve()));
  }

  return { start, stop, state, handle };
}
