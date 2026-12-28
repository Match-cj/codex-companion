import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  enableRouterSetup, disableRouterSetup, readRouterSetupState, setDeepSeekApiKey, readDeepSeekProviderStatus, syncCatalogWithSeenModels,
} from '../codex-router-setup.mjs';

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'cc-router-ui-'));

function fixture({ baseUrl = 'https://chatgpt.com/backend-api/codex', deepseekKey = '' } = {}) {
  const dir = tmpDir();
  const codexHome = path.join(dir, 'codex');
  const stateDir = path.join(dir, 'state');
  fs.mkdirSync(codexHome, { recursive: true });
  fs.writeFileSync(path.join(codexHome, 'models_cache.json'), JSON.stringify({ models: [{ slug: 'gpt-6.2-sol' }] }), 'utf8');
  let config = `model = "gpt-6.2-sol"\nmodel_provider = "chatgpt-http"\n\n[model_providers.chatgpt-http]\nname = "ChatGPT HTTP"\nbase_url = "${baseUrl}"\nwire_api = "responses"\nrequires_openai_auth = true\n`;
  if (deepseekKey) config += `\n[model_providers.deepseek]\nname = "deepseek"\nbase_url = "https://api.deepseek.com/"\nwire_api = "responses"\nexperimental_bearer_token = "${deepseekKey}"\n`;
  fs.writeFileSync(path.join(codexHome, 'config.toml'), config, 'utf8');
  return { codexHome, stateDir, configPath: path.join(codexHome, 'config.toml') };
}

test('enable twice still lets disable restore the real official base_url', () => {
  const f = fixture();
  assert.equal(enableRouterSetup(f).ok, true);
  assert.equal(readRouterSetupState({ stateDir: f.stateDir }).originalBaseUrl, 'https://chatgpt.com/backend-api/codex');
  // 用户连点两次启用（2026-12-27 实际踩到：旧版把 originalBaseUrl 记成了路由地址本身）
  assert.equal(enableRouterSetup(f).ok, true);
  assert.equal(readRouterSetupState({ stateDir: f.stateDir }).originalBaseUrl, 'https://chatgpt.com/backend-api/codex');
  disableRouterSetup(f);
  const after = fs.readFileSync(f.configPath, 'utf8');
  assert.match(after, /base_url = "https:\/\/chatgpt\.com\/backend-api\/codex"/);
  assert.doesNotMatch(after, /127\.0\.0\.1:17842/);
});

test('disable heals a state file whose originalBaseUrl was poisoned by an older repeated enable', () => {
  const f = fixture();
  enableRouterSetup(f);
  const stateFile = path.join(f.stateDir, 'codex-router-state.json');
  const st = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  st.originalBaseUrl = 'http://127.0.0.1:17842/v1';
  fs.writeFileSync(stateFile, JSON.stringify(st), 'utf8');
  disableRouterSetup(f);
  assert.match(fs.readFileSync(f.configPath, 'utf8'), /base_url = "https:\/\/chatgpt\.com\/backend-api\/codex"/);
});

test('setDeepSeekApiKey writes a new section or updates the token in place, never echoes the key', () => {
  const f = fixture();
  const key = 'sk-test1234567890abcd';
  const saved = setDeepSeekApiKey({ codexHome: f.codexHome, stateDir: f.stateDir, apiKey: key });
  assert.equal(saved.ok, true);
  assert.equal(JSON.stringify(saved).includes(key), false);
  let text = fs.readFileSync(f.configPath, 'utf8');
  assert.match(text, /\[model_providers\.deepseek\]/);
  assert.match(text, /base_url = "https:\/\/api\.deepseek\.com\/"/);
  assert.match(text, /wire_api = "responses"/);
  assert.ok(text.includes(`experimental_bearer_token = "${key}"`));
  assert.equal(readDeepSeekProviderStatus({ codexHome: f.codexHome, env: {} }).configured, true);

  const newKey = 'sk-second9876543210wxyz';
  assert.equal(setDeepSeekApiKey({ codexHome: f.codexHome, stateDir: f.stateDir, apiKey: newKey }).ok, true);
  text = fs.readFileSync(f.configPath, 'utf8');
  assert.ok(!text.includes(key));
  assert.ok(text.includes(`experimental_bearer_token = "${newKey}"`));
  assert.equal((text.match(/\[model_providers\.deepseek\]/g) || []).length, 1);
  assert.equal((text.match(/experimental_bearer_token/g) || []).length, 1);

  const bad = setDeepSeekApiKey({ codexHome: f.codexHome, stateDir: f.stateDir, apiKey: 'not-a-key' });
  assert.equal(bad.ok, false);
  assert.equal(readDeepSeekProviderStatus({ codexHome: f.codexHome, env: {} }).configured, true);
  assert.equal(readDeepSeekProviderStatus({ codexHome: fixture().codexHome, env: {} }).configured, false);
});

test('server exposes router setup state and local-only enable/disable/key endpoints', () => {
  const server = fs.readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');
  assert.match(server, /import \{ enableRouterSetup, disableRouterSetup, readRouterSetupState, setDeepSeekApiKey, readDeepSeekProviderStatus, syncCatalogWithSeenModels \} from '\.\/codex-router-setup\.mjs';/);
  for (const ep of ['/api/codex-router/status', '/api/codex-router/enable', '/api/codex-router/disable', '/api/codex-router/deepseek-key']) {
    assert.ok(server.includes(ep), `${ep} endpoint missing`);
  }
  assert.match(server, /setupEnabled: Boolean\(state && state\.enabled\)/);
  assert.match(server, /deepseekKeyConfigured: Boolean\(endpoint && endpoint\.apiKey\)/);
  assert.match(server, /refreshCodexRouterSetup\(\);\s*\n\s*codexRouterInstance = createCodexRouter/);
});

test('widget has a mixed-model router submenu calling the new endpoints', () => {
  const widget = fs.readFileSync(new URL('../Quota Widget WPF.ps1', import.meta.url), 'utf8');
  assert.ok(widget.includes('混合模型路由：'));
  assert.ok(widget.includes('/api/codex-router/enable'));
  assert.ok(widget.includes('/api/codex-router/disable'));
  assert.ok(widget.includes('/api/codex-router/deepseek-key'));
  assert.ok(widget.includes('设置 DeepSeek API Key'));
  assert.ok(widget.includes('Update-RouterMenuItem'));
});

test('dashboard has the mixed-model router card and actions', () => {
  const html = fs.readFileSync(new URL('../dashboard.html', import.meta.url), 'utf8');
  assert.ok(html.includes('混合模型（官方 + DeepSeek）'));
  assert.ok(html.includes('function toggleRouter'));
  assert.ok(html.includes('/api/codex-router/status'));
});
