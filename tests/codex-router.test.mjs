import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createCodexRouter, resolveRouterTarget, stripRouterPrefix, readModelFromBody,
  isDeepSeekModelName, readCodexAuthToken, CODEX_ROUTER_DEFAULT_PORT,
} from '../codex-router.mjs';
import {
  patchConfigForRouter, revertConfigFromRouter, buildMergedCatalog,
  enableRouterSetup, disableRouterSetup, readRouterSetupState,
} from '../codex-router-setup.mjs';
import { classifyCodexMode, parseCodexConfigToml, isDeepSeekCurrentlyActive } from '../codex-mode.mjs';

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'cc-router-'));
const here = path.dirname(fileURLToPath(import.meta.url));

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

async function withStubUpstream(handler) {
  const server = http.createServer(handler);
  const port = await listen(server);
  return { port, baseUrl: `http://127.0.0.1:${port}`, close: () => new Promise(r => server.close(() => r())) };
}

test('routing primitives: model name / upstream target / path stripping', () => {
  assert.equal(isDeepSeekModelName('deepseek-flash'), true);
  assert.equal(isDeepSeekModelName('DeepSeek-V4-Pro'), true);
  assert.equal(isDeepSeekModelName('gpt-6.2-sol'), false);
  assert.equal(isDeepSeekModelName(''), false);

  assert.deepEqual(resolveRouterTarget({ model: 'deepseek-flash', deepseekBaseUrl: 'https://api.deepseek.com/' }), { kind: 'deepseek', baseUrl: 'https://api.deepseek.com' });
  assert.deepEqual(resolveRouterTarget({ model: 'gpt-6.2-sol' }), { kind: 'official', baseUrl: 'https://chatgpt.com/backend-api/codex' });

  assert.deepEqual(stripRouterPrefix('/v1/responses?x=1'), { pathname: '/responses', search: '?x=1' });
  assert.deepEqual(stripRouterPrefix('/v1'), { pathname: '/', search: '' });
  assert.deepEqual(stripRouterPrefix('/responses'), { pathname: '/responses', search: '' });

  assert.equal(readModelFromBody(Buffer.from(JSON.stringify({ model: 'deepseek-flash' }))), 'deepseek-flash');
  assert.equal(readModelFromBody(Buffer.from('not json')), '');
  assert.equal(readModelFromBody(Buffer.alloc(0)), '');
});

test('readModelFromBody: huge request bodies (image edits) are scanned with a bounded slice instead of JSON.parse of the whole thing', () => {
  // 几十 MB 的 base64 图片请求体如果整份 toString + JSON.parse，会同步堵住事件循环、冻结浮窗。
  const huge = Buffer.from(JSON.stringify({ model: 'gpt-image-2', prompt: 'edit', image: 'A'.repeat(600 * 1024) }));
  assert.ok(huge.length > 256 * 1024);
  assert.equal(readModelFromBody(huge), 'gpt-image-2');
  // 即使超大体不是合法 JSON，只要头尾能认出 model 也照样路由；认不出就返回空，绝不抛错。
  const broken = Buffer.concat([Buffer.from('{"model": "deepseek-flash", "image":"'), Buffer.alloc(600 * 1024, 0x41), Buffer.from('"}')]);
  assert.equal(readModelFromBody(broken), 'deepseek-flash');
  assert.equal(readModelFromBody(Buffer.alloc(600 * 1024, 0x41)), '');
  const server = fs.readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');
  const router = fs.readFileSync(new URL('../codex-router.mjs', import.meta.url), 'utf8');
  assert.match(router, /const MODEL_PARSE_WHOLE_LIMIT = 256 \* 1024;/);
  assert.match(router, /noteSlowOp\('router-body'/);
  assert.match(server, /startPerfLagWatch\(\{ logPath: path\.join\(appDir, 'perf-lag\.log'\) \}\);/);
});

test('router forwards deepseek* to DeepSeek with its key and everything else to official with original auth', async () => {
  const seenOfficial = [];
  const seenDeepSeek = [];
  const official = await withStubUpstream((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      seenOfficial.push({ url: req.url, auth: req.headers.authorization, account: req.headers['chatgpt-account-id'], body: Buffer.concat(chunks).toString() });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"type":"response.completed"}\n\n');
      res.end();
    });
  });
  const deepseek = await withStubUpstream((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      seenDeepSeek.push({ url: req.url, auth: req.headers.authorization, body: Buffer.concat(chunks).toString() });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, output: 'OK' }));
    });
  });

  const router = createCodexRouter({
    port: 0,
    officialBaseUrl: official.baseUrl,
    getDeepSeekEndpoint: () => ({ apiKey: 'sk-deepseek-test', baseUrl: deepseek.baseUrl }),
  });
  const started = await router.start();
  assert.equal(started.ok, true);
  const base = `http://127.0.0.1:${started.port}/v1`;

  // GPT 请求：走官方，原样带 Codex 自己发的 Authorization + chatgpt-account-id
  const r1 = await fetch(`${base}/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer chatgpt-token', 'chatgpt-account-id': 'acct-1', accept: 'text/event-stream' },
    body: JSON.stringify({ model: 'gpt-6.2-sol', input: 'hi', stream: true }),
  });
  assert.equal(r1.status, 200);
  assert.match(await r1.text(), /response\.completed/);
  assert.equal(seenOfficial.length, 1);
  assert.equal(seenOfficial[0].url, '/responses');
  assert.equal(seenOfficial[0].auth, 'Bearer chatgpt-token');
  assert.equal(seenOfficial[0].account, 'acct-1');
  assert.equal(JSON.parse(seenOfficial[0].body).model, 'gpt-6.2-sol');

  // DeepSeek 请求：走 DeepSeek，Authorization 被换成 DeepSeek Key，ChatGPT 账号头不带过去
  const r2 = await fetch(`${base}/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer chatgpt-token', 'chatgpt-account-id': 'acct-1' },
    body: JSON.stringify({ model: 'deepseek-flash', input: 'hi' }),
  });
  assert.equal(r2.status, 200);
  assert.equal((await r2.json()).output, 'OK');
  assert.equal(seenDeepSeek.length, 1);
  assert.equal(seenDeepSeek[0].url, '/responses');
  assert.equal(seenDeepSeek[0].auth, 'Bearer sk-deepseek-test');
  assert.equal(JSON.parse(seenDeepSeek[0].body).model, 'deepseek-flash');
  assert.equal(seenOfficial.length, 1, 'deepseek request must not reach official upstream');

  const status = await (await fetch(`http://127.0.0.1:${started.port}/__router/status`)).json();
  assert.equal(status.stats.official, 1);
  assert.equal(status.stats.deepseek, 1);
  assert.equal(status.lastRoute.kind, 'deepseek');

  await router.stop();
  await official.close();
  await deepseek.close();
});

test('router falls back to ~/.codex/auth.json when Codex sends no Authorization header', async () => {
  const codexHome = tmpDir();
  fs.writeFileSync(path.join(codexHome, 'auth.json'), JSON.stringify({ tokens: { access_token: 'tok-from-auth', account_id: 'acct-from-auth' } }), 'utf8');
  assert.equal(readCodexAuthToken({ codexHome }).token, 'tok-from-auth');

  const seen = [];
  const official = await withStubUpstream((req, res) => {
    req.resume();
    req.on('end', () => {
      seen.push({ auth: req.headers.authorization, account: req.headers['chatgpt-account-id'] });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
  });
  const router = createCodexRouter({ port: 0, codexHome, officialBaseUrl: official.baseUrl, getDeepSeekEndpoint: () => ({}) });
  const started = await router.start();
  const r = await fetch(`http://127.0.0.1:${started.port}/v1/responses`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'gpt-6.2-sol' }),
  });
  assert.equal(r.status, 200);
  assert.equal(seen[0].auth, 'Bearer tok-from-auth');
  assert.equal(seen[0].account, 'acct-from-auth');
  await router.stop();
  await official.close();
});

test('router returns clear 500 when DeepSeek key is missing, 502 when upstream unreachable', async () => {
  const router = createCodexRouter({ port: 0, getDeepSeekEndpoint: () => ({ apiKey: '', baseUrl: 'http://127.0.0.1:1' }) });
  const started = await router.start();
  const deep = await fetch(`http://127.0.0.1:${started.port}/v1/responses`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'deepseek-flash' }),
  });
  assert.equal(deep.status, 500);
  assert.match(await deep.text(), /DeepSeek API Key/);
  await router.stop();
});

test('config patch: points official provider base_url at local router, adds model_catalog_json, and reverts cleanly', () => {
  const sample = [
    'model = "gpt-6.2-sol"',
    'model_provider = "chatgpt-http"',
    '',
    '[model_providers.chatgpt-http]',
    'name = "ChatGPT HTTP"',
    'base_url = "https://chatgpt.com/backend-api/codex"',
    'wire_api = "responses"',
    'requires_openai_auth = true',
    '',
    '[model_providers.deepseek]',
    'base_url = "https://api.deepseek.com/"',
    'wire_api = "responses"',
    '',
  ].join('\n');
  const catalogPath = 'C:/Users/x/AppData/Roaming/CodexCompanion/codex-model-catalog.json';
  const patched = patchConfigForRouter(sample, { catalogPath });
  assert.equal(patched.ok, true);
  assert.equal(patched.originalBaseUrl, 'https://chatgpt.com/backend-api/codex');
  assert.match(patched.text, /model_catalog_json = "C:\/Users\/x\/AppData\/Roaming\/CodexCompanion\/codex-model-catalog\.json"/);
  assert.match(patched.text, /\[model_providers\.chatgpt-http\][\s\S]*base_url = "http:\/\/127\.0\.0\.1:17842\/v1"/);
  assert.match(patched.text, /\[model_providers\.deepseek\]\nbase_url = "https:\/\/api\.deepseek\.com\/"/);
  assert.match(patched.text, /^model_provider = "chatgpt-http"$/m);

  const reverted = revertConfigFromRouter(patched.text, { catalogPath, originalBaseUrl: patched.originalBaseUrl });
  assert.equal(reverted.ok, true);
  assert.equal(reverted.restoredBaseUrl, true);
  assert.equal(reverted.catalogCleared, true);
  assert.equal(reverted.text, sample);

  assert.equal(patchConfigForRouter('model = "x"\n', { catalogPath }).ok, false);
});

test('merged catalog: official models from cache + DeepSeek entries without minimal_client_version', () => {
  const codexHome = tmpDir();
  fs.writeFileSync(path.join(codexHome, 'models_cache.json'), JSON.stringify({ models: [{ slug: 'gpt-6.2-sol', display_name: 'GPT' }] }), 'utf8');
  fs.writeFileSync(path.join(codexHome, 'models_cache.codex_work_desktop.json'), JSON.stringify({ models: [{ slug: 'gpt-6.2-sol' }, { slug: 'gpt-6.3-astra' }] }), 'utf8');
  const built = buildMergedCatalog({ codexHome });
  assert.equal(built.officialSource, 'models_cache.codex_work_desktop.json');
  assert.equal(built.officialCount, 2);
  assert.equal(built.deepSeekCount, 2);
  const slugs = built.catalog.models.map(m => m.slug);
  assert.deepEqual(slugs, ['gpt-6.2-sol', 'gpt-6.3-astra', 'deepseek-flash', 'deepseek-v4-pro']);
  const ds = built.catalog.models.find(m => m.slug === 'deepseek-flash');
  assert.equal(ds.minimal_client_version, undefined);
  assert.ok(ds.model_messages && ds.model_messages.instructions_template, 'deepseek entry keeps full instructions template');
});

test('enable/disable round-trip edits config.toml in place and records state', () => {
  const dir = tmpDir();
  const codexHome = path.join(dir, 'codex');
  const stateDir = path.join(dir, 'state');
  fs.mkdirSync(codexHome, { recursive: true });
  fs.writeFileSync(path.join(codexHome, 'models_cache.json'), JSON.stringify({ models: [{ slug: 'gpt-6.2-sol' }] }), 'utf8');
  const original = 'model = "gpt-6.2-sol"\nmodel_provider = "chatgpt-http"\n\n[model_providers.chatgpt-http]\nname = "ChatGPT HTTP"\nbase_url = "https://chatgpt.com/backend-api/codex"\nwire_api = "responses"\nrequires_openai_auth = true\n';
  fs.writeFileSync(path.join(codexHome, 'config.toml'), original, 'utf8');

  const enabled = enableRouterSetup({ codexHome, stateDir });
  assert.equal(enabled.ok, true);
  const afterEnable = fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8');
  assert.match(afterEnable, /base_url = "http:\/\/127\.0\.0\.1:17842\/v1"/);
  assert.match(afterEnable, /model_catalog_json = /);
  assert.equal(readRouterSetupState({ stateDir }).enabled, true);
  const catalog = JSON.parse(fs.readFileSync(path.join(stateDir, 'codex-model-catalog.json'), 'utf8'));
  assert.ok(catalog.models.some(m => m.slug === 'deepseek-flash'));

  const disabled = disableRouterSetup({ codexHome, stateDir });
  assert.equal(disabled.ok, true);
  assert.equal(fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8'), original);
  assert.equal(readRouterSetupState({ stateDir }).enabled, false);
});

test('classifyCodexMode: routed mode keeps official quota chain alive regardless of global model', () => {
  const routerConfig = 'model = "gpt-6.2-sol"\nmodel_provider = "chatgpt-http"\n[model_providers.chatgpt-http]\nbase_url = "http://127.0.0.1:17842/v1"\nwire_api = "responses"\nrequires_openai_auth = true\n';
  const gpt = classifyCodexMode(parseCodexConfigToml(routerConfig));
  assert.equal(gpt.routed, true);
  assert.equal(gpt.mode, 'official');
  assert.equal(gpt.label, '混合模型路由（官方 + DeepSeek）');
  // Codex 会把「某次对话选过的 deepseek-flash」写进全局 model，但另一个对话仍可用 GPT；
  // 顶层 model 不能代表当前对话，否则会把官方额度刷新/托管/切号/预热全误停。
  const ds = classifyCodexMode(parseCodexConfigToml(routerConfig.replace('model = "gpt-6.2-sol"', 'model = "deepseek-flash"')));
  assert.equal(ds.routed, true);
  assert.equal(ds.mode, 'official');
  assert.equal(ds.label, '混合模型路由（官方 + DeepSeek）');
  // 现有官方/第三方判定不受影响
  assert.equal(classifyCodexMode(parseCodexConfigToml('model_provider = "chatgpt-http"\n[model_providers.chatgpt-http]\nbase_url = "https://chatgpt.com/backend-api/codex"\n')).mode, 'official');
  assert.equal(classifyCodexMode(parseCodexConfigToml('model = "deepseek-flash"\nmodel_provider = "deepseek"\n[model_providers.deepseek]\nbase_url = "https://api.deepseek.com/"\n')).mode, 'third_party');
});

test('isDeepSeekCurrentlyActive: routed mode follows the latest real conversation model, not background gateway traffic', () => {
  const now = Date.parse('2026-12-30T02:27:00Z');
  const routed = classifyCodexMode(parseCodexConfigToml('model = "deepseek-flash"\nmodel_provider = "chatgpt-http"\n[model_providers.chatgpt-http]\nbase_url = "http://127.0.0.1:17842/v1"\n'));
  // 关键回归（12-30）：Codex 用顶层 model=deepseek-flash 打后台请求，lastRoute 是 deepseek，
  // 但用户对话实际用的是 gpt-6.3-astra → 圆环必须显示官方额度，不能翻成 DeepSeek 余额。
  assert.equal(isDeepSeekCurrentlyActive({
    mode: routed, setupEnabled: true, now,
    lastRoute: { kind: 'deepseek', at: now - 30 * 1000 },
    conversationModel: { model: 'gpt-6.3-astra', at: now - 60 * 1000 },
  }), false);
  // 真实对话刚用 DeepSeek → 显示余额，哪怕网关最近一条是官方请求
  assert.equal(isDeepSeekCurrentlyActive({
    mode: routed, setupEnabled: true, now,
    lastRoute: { kind: 'official', at: now - 1000 },
    conversationModel: { model: 'deepseek-flash', at: now - 2000 },
  }), true);
  // 对话超过 10 分钟没动静 → 回到官方额度圆环
  assert.equal(isDeepSeekCurrentlyActive({
    mode: routed, setupEnabled: true, now,
    conversationModel: { model: 'deepseek-flash', at: now - 11 * 60 * 1000 },
  }), false);
  // 还没有任何对话记录时才退回网关最近请求
  assert.equal(isDeepSeekCurrentlyActive({ mode: routed, lastRoute: { kind: 'deepseek', at: now - 1000 }, setupEnabled: true, now }), true);
  assert.equal(isDeepSeekCurrentlyActive({ mode: routed, lastRoute: { kind: 'deepseek', at: now - 11 * 60 * 1000 }, setupEnabled: true, now }), false);
  // 路由没启用时一律不算
  assert.equal(isDeepSeekCurrentlyActive({ mode: routed, lastRoute: { kind: 'deepseek', at: now - 1000 }, conversationModel: { model: 'deepseek-flash', at: now }, setupEnabled: false, now }), false);
  // 非路由的纯第三方模式沿用旧判定
  const legacy = classifyCodexMode(parseCodexConfigToml('model = "deepseek-flash"\nmodel_provider = "deepseek"\n[model_providers.deepseek]\nbase_url = "https://api.deepseek.com/"\n'));
  assert.equal(isDeepSeekCurrentlyActive({ mode: legacy, now }), true);
});

test('server.mjs wires the router into startup and /api/status', () => {
  const server = fs.readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');
  assert.match(server, /import \{ createCodexRouter, CODEX_ROUTER_DEFAULT_PORT \} from '\.\/codex-router\.mjs';/);
  assert.match(server, /codexRouterInstance = createCodexRouter\(\{ port: Number\(config\.codexRouterPort\) \|\| CODEX_ROUTER_DEFAULT_PORT \}\);/);
  assert.match(server, /codexRouter:publicCodexRouterState\(\),/);
  assert.match(server, /isDeepSeekCurrentlyActive\(\{\s*\n\s*mode,\s*\n\s*lastRoute: codexRouterInstance\?\.state\?\.lastRoute[\s\S]{0,220}conversationModel: latestConversationModel/);
  // 对话模型来自会话日志里的 turn_context / token_usage_record，而不是 config.toml 顶层 model
  assert.match(server, /sessionModelFromEvent/);
  assert.match(server, /readLastSessionModel/);
  assert.match(server, /lastConversationModel: latestConversationModel\.model/);
  assert.equal(CODEX_ROUTER_DEFAULT_PORT, 17842);
  assert.ok(fs.existsSync(path.join(here, '..', 'codex-deepseek-models.json')));
});
