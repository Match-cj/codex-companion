import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseCodexConfigToml, classifyCodexMode, readCodexMode, readDeepSeekEndpoint } from '../codex-mode.mjs';
import {
  DEEPSEEK_BALANCE_URL, getDeepSeekApiKey, balanceEndpoint, fetchDeepSeekBalance,
  readBalanceHistory, appendBalanceSnapshot, compactBalanceHistory, computeBalanceSpend, balanceTone, shanghaiDayKey,
} from '../deepseek-balance.mjs';
import { summarizeSessionUsage } from '../deepseek-usage.mjs';

const server = fs.readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');
const widget = fs.readFileSync(new URL('../Quota Widget WPF.ps1', import.meta.url), 'utf8');
const dashboard = fs.readFileSync(new URL('../dashboard.html', import.meta.url), 'utf8');

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'cc-deepseek-'));

test('classifyCodexMode: official subscription vs third-party provider', () => {
  const official = classifyCodexMode(parseCodexConfigToml('model = "gpt-6.3"\nmodel_provider = "openai"\n'));
  assert.equal(official.mode, 'official');
  assert.equal(official.label, 'ChatGPT 官方订阅');

  const officialHttp = classifyCodexMode(parseCodexConfigToml('model = "gpt-6.3"\nmodel_provider = "chatgpt-http"\n[model_providers.chatgpt-http]\nbase_url = "https://chatgpt.com/backend-api/codex"\nrequires_openai_auth = true\n'));
  assert.equal(officialHttp.mode, 'official');
  assert.equal(officialHttp.requiresOpenAiAuth, true);

  const deepseek = classifyCodexMode(parseCodexConfigToml('model = "deepseek-flash"\nmodel_provider = "deepseek"\npreferred_auth_method = "apikey"\n[model_providers.deepseek]\nbase_url = "https://api.deepseek.com/"\nwire_api = "responses"\n'));
  assert.equal(deepseek.mode, 'third_party');
  assert.equal(deepseek.provider, 'deepseek');
  assert.equal(deepseek.model, 'deepseek-flash');
  assert.equal(deepseek.baseUrl, 'https://api.deepseek.com/');
  assert.equal(deepseek.apiKeyMode, true);

  const apikeyOnly = classifyCodexMode(parseCodexConfigToml('model = "deepseek-flash"\nmodel_provider = "openai"\npreferred_auth_method = "apikey"\n'));
  assert.equal(apikeyOnly.mode, 'third_party');
});

test('readCodexMode: reads config.toml and degrades safely when missing', () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'config.toml'), 'model = "deepseek-chat"\nmodel_provider = "deepseek"\n[model_providers.deepseek]\nbase_url = "https://api.deepseek.com/v1"\n', 'utf8');
  const mode = readCodexMode({ codexHome: dir });
  assert.equal(mode.mode, 'third_party');
  assert.equal(mode.model, 'deepseek-chat');
  assert.ok(mode.configMtimeMs > 0);
  const missing = readCodexMode({ codexHome: path.join(dir, 'nope') });
  assert.equal(missing.mode, 'official');
});

test('readDeepSeekEndpoint: keeps DeepSeek key/base even when current Codex model is official', () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'config.toml'), [
    'model = "gpt-6.2-sol"',
    'model_provider = "chatgpt-http"',
    '[model_providers.chatgpt-http]',
    'base_url = "https://chatgpt.com/backend-api/codex"',
    '[model_providers.deepseek]',
    'base_url = "https://api.deepseek.com/"',
    'experimental_bearer_token = "sk-from-config"',
  ].join('\n'), 'utf8');
  const endpoint = readDeepSeekEndpoint({ codexHome: dir, env: {} });
  assert.equal(endpoint.apiKey, 'sk-from-config');
  assert.equal(endpoint.baseUrl, 'https://api.deepseek.com/');
  assert.equal(readDeepSeekEndpoint({ codexHome: dir, env: { DEEPSEEK_API_KEY: 'sk-env' } }).apiKey, 'sk-env');
});

test('getDeepSeekApiKey / balanceEndpoint', () => {
  assert.equal(getDeepSeekApiKey({ DEEPSEEK_API_KEY: 'sk-env' }, {}), 'sk-env');
  assert.equal(getDeepSeekApiKey({ CUSTOM_KEY: 'sk-custom', DEEPSEEK_API_KEY: 'sk-env' }, { envKey: 'CUSTOM_KEY' }), 'sk-custom');
  assert.equal(balanceEndpoint(''), DEEPSEEK_BALANCE_URL);
  assert.equal(balanceEndpoint('https://api.deepseek.com/'), DEEPSEEK_BALANCE_URL);
  assert.equal(balanceEndpoint('https://api.deepseek.com/v1'), DEEPSEEK_BALANCE_URL);
  assert.equal(balanceEndpoint('https://proxy.example.com/'), 'https://proxy.example.com/user/balance');
});

test('fetchDeepSeekBalance: parses CNY balance, handles 401 and network errors', async () => {
  const ok = await fetchDeepSeekBalance({
    apiKey: 'k', now: 1798249432187,
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '96.59', granted_balance: '0.00', topped_up_balance: '96.59' }] }) }),
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.currency, 'CNY');
  assert.equal(ok.totalBalance, 96.59);
  assert.equal(ok.grantedBalance, 0);
  assert.equal(ok.toppedUpBalance, 96.59);
  assert.equal(ok.available, true);

  const unauthorized = await fetchDeepSeekBalance({ apiKey: 'bad', fetchImpl: async () => ({ ok: false, status: 401 }) });
  assert.equal(unauthorized.ok, false);
  assert.equal(unauthorized.error, 'invalid_key');

  const offline = await fetchDeepSeekBalance({ apiKey: 'k', fetchImpl: async () => { throw Error('fetch failed'); } });
  assert.equal(offline.ok, false);
  assert.equal(offline.error, 'network_error');

  const missing = await fetchDeepSeekBalance({ apiKey: '' });
  assert.equal(missing.ok, false);
  assert.equal(missing.error, 'missing_key');
});

test('balance history: append, read, and real spend from balance deltas', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'history.jsonl');
  const day = Date.parse('2026-12-26T02:00:00Z');
  const snap = (observedAt, totalBalance) => ({ observedAt, currency: 'CNY', totalBalance, grantedBalance: 0, toppedUpBalance: totalBalance });
  appendBalanceSnapshot(file, snap(day - 14 * 3600000, 100));
  appendBalanceSnapshot(file, snap(day, 96.59));
  appendBalanceSnapshot(file, snap(day + 3600000, 94.19));
  const history = readBalanceHistory(file);
  assert.equal(history.length, 3);
  const current = snap(day + 3600000 + 60000, 94.19);
  const spend = computeBalanceSpend([...history, current], current, day + 3600000 + 60000);
  assert.equal(spend.currency, 'CNY');
  assert.equal(spend.spentToday, 5.81);
  assert.equal(spend.spentSinceLast, 0);

  const afterUse = snap(day + 7200000, 93.0);
  const spend2 = computeBalanceSpend(history, afterUse, day + 7200000);
  assert.equal(spend2.spentSinceLast, 1.19);
  assert.equal(spend2.spentToday, 7);

  // Top-up raises the balance: never counted as negative spend.
  const toppedUp = snap(day + 9000000, 193);
  const spend3 = computeBalanceSpend(history, toppedUp, day + 9000000);
  assert.equal(spend3.spentSinceLast, 0);
  assert.equal(spend3.spentToday, 5.81);
});

test('balance history: 400-row sliding window must not erase earlier same-day spend', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'history.jsonl');
  const dayStart = Date.parse('2026-12-26T16:00:00Z'); // 北京时间 12-27 00:00
  const snap = (observedAt, totalBalance) => ({ observedAt, currency: 'CNY', totalBalance, grantedBalance: 0, toppedUpBalance: totalBalance });
  const full = [];
  let balance = 100;
  for (let m = 0; m < 1200; m++) {
    if ((m > 10 && m <= 110) || (m > 950 && m <= 1037)) balance = Math.round((balance - 0.05) * 100) / 100;
    full.push(snap(dayStart + m * 60000, balance));
  }
  const last = full[full.length - 1];
  const expected = Math.round((100 - last.totalBalance) * 100) / 100;
  fs.writeFileSync(file, full.map(item => JSON.stringify(item)).join('\n') + '\n', 'utf8');
  // 旧实现只回看 400 条（约 6.7 小时），早上的 5 元扣款被挤出，今日花费会往回走
  const oldWindow = computeBalanceSpend(full.slice(-400), last, last.observedAt);
  assert.ok(oldWindow.spentToday < expected - 4, `old window should lose early spend, got ${oldWindow.spentToday}`);
  // 压缩写入后保留所有变化点 + 每天首末点，全天花费完整且不再回退
  const history = appendBalanceSnapshot(file, last);
  assert.ok(history.length < 400, `compressed history should be small, got ${history.length}`);
  const spend = computeBalanceSpend(history, last, last.observedAt);
  assert.equal(spend.spentToday, expected);
  let prev = -1;
  for (let i = 1; i < history.length; i++) {
    const cur = history[i];
    const value = computeBalanceSpend(history.slice(0, i + 1), cur, cur.observedAt).spentToday;
    assert.ok(value >= prev, `spentToday regressed at ${cur.observedAt}: ${prev} -> ${value}`);
    prev = value;
  }
  // 次日重新从 0 起算
  const nextDay = snap(dayStart + 24 * 3600000, balance);
  assert.equal(computeBalanceSpend([...history, nextDay], nextDay, nextDay.observedAt).spentToday, 0);
});

test('balanceTone thresholds and shanghai day key', () => {
  assert.equal(balanceTone(5), 'red');
  assert.equal(balanceTone(10), 'red');
  assert.equal(balanceTone(10.01), 'yellow');
  assert.equal(balanceTone(30), 'yellow');
  assert.equal(balanceTone(96.59), 'green');
  assert.equal(shanghaiDayKey(Date.parse('2026-12-25T16:30:00Z')), '2026-12-26');
});

test('summarizeSessionUsage: counts only the matching provider tokens from local rollout logs', () => {
  const dir = tmpDir();
  const nested = path.join(dir, 'sessions', '2026', '12', '25');
  fs.mkdirSync(nested, { recursive: true });
  const now = Date.parse('2026-12-26T02:00:00Z');
  const lines = [
    { timestamp: '2026-12-25T06:00:00Z', type: 'session_meta', payload: { model_provider: 'deepseek' } },
    { timestamp: '2026-12-26T01:00:00Z', type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 200, total_tokens: 1200 } } } },
    { timestamp: '2026-12-26T01:05:00Z', type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 500, cached_input_tokens: 0, output_tokens: 100, total_tokens: 600 } } } },
  ];
  fs.writeFileSync(path.join(nested, 'rollout-deepseek.jsonl'), lines.map(l => JSON.stringify(l)).join('\n') + '\n', 'utf8');
  const other = [
    { timestamp: '2026-12-26T01:00:00Z', type: 'session_meta', payload: { model_provider: 'openai' } },
    { timestamp: '2026-12-26T01:00:00Z', type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 9999, output_tokens: 9999, total_tokens: 19998 } } } },
  ];
  fs.writeFileSync(path.join(nested, 'rollout-openai.jsonl'), other.map(l => JSON.stringify(l)).join('\n') + '\n', 'utf8');
  const summary = summarizeSessionUsage({ codexHome: dir, provider: 'deepseek', days: 7, now });
  assert.equal(summary.sessions, 1);
  assert.equal(summary.total.input, 1500);
  assert.equal(summary.total.cachedInput, 800);
  assert.equal(summary.total.output, 300);
  assert.equal(summary.total.total, 1800);
  assert.equal(summary.today.total, 1800);
  assert.equal(summary.lastTurn.total, 600);
  assert.equal(summary.lastTurn.output, 100);
  assert.equal(summary.lastTurn.at, Date.parse('2026-12-26T01:05:00Z'));
});

test('summarizeSessionUsage: growing deepseek logs are parsed incrementally without losing or double counting tokens', () => {
  const dir = tmpDir();
  const nested = path.join(dir, 'sessions', '2026', '12', '30');
  fs.mkdirSync(nested, { recursive: true });
  const now = Date.parse('2026-12-30T02:00:00Z');
  const file = path.join(nested, 'rollout-growing.jsonl');
  const meta = JSON.stringify({ timestamp: '2026-12-30T00:00:00Z', type: 'session_meta', payload: { model_provider: 'deepseek' } });
  const turn = (ts, input, output) => JSON.stringify({ timestamp: ts, type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: input, output_tokens: output, total_tokens: input + output } } } });
  fs.writeFileSync(file, `${meta}\n${turn('2026-12-30T01:00:00Z', 100, 10)}\n`, 'utf8');
  const first = summarizeSessionUsage({ codexHome: dir, provider: 'deepseek', days: 7, now });
  assert.equal(first.total.total, 110);

  // 追加第二回合；文件变大，只应把新增部分并进已有累加值，不能重复算第一回合。
  fs.appendFileSync(file, `${turn('2026-12-30T01:10:00Z', 200, 20)}\n`, 'utf8');
  const second = summarizeSessionUsage({ codexHome: dir, provider: 'deepseek', days: 7, now });
  assert.equal(second.total.total, 330);
  assert.equal(second.total.input, 300);
  assert.equal(second.total.output, 30);
  assert.equal(second.lastTurn.total, 220);
  assert.equal(second.lastTurn.at, Date.parse('2026-12-30T01:10:00Z'));

  // 末行还没写完（没有换行）时不能把半行当完整记录；写完后再统计到。
  const thirdLine = `${turn('2026-12-30T01:20:00Z', 300, 30)}\n`;
  fs.appendFileSync(file, thirdLine.slice(0, 30), 'utf8');
  const partial = summarizeSessionUsage({ codexHome: dir, provider: 'deepseek', days: 7, now });
  assert.equal(partial.total.total, 330);
  fs.appendFileSync(file, thirdLine.slice(30), 'utf8');
  const third = summarizeSessionUsage({ codexHome: dir, provider: 'deepseek', days: 7, now });
  assert.equal(third.total.total, 660);
  assert.equal(third.lastTurn.total, 330);

  // 文件被重写成更短的内容（如清空重开）：回退到整份重读，不能拿旧累加值充数。
  fs.writeFileSync(file, `${meta}\n${turn('2026-12-30T01:30:00Z', 7, 3)}\n`, 'utf8');
  const rewritten = summarizeSessionUsage({ codexHome: dir, provider: 'deepseek', days: 7, now });
  assert.equal(rewritten.total.total, 10);
  assert.equal(rewritten.lastTurn.total, 10);
});

test('third-party mode pauses official-quota caretaker actions and exposes deepseek state', () => {
  assert.match(server, /async function checkCaretakerQuota\(\) \{\s*\n\s*\/\/[^\n]*\n\s*if \(isThirdPartyMode\(\)\) return;/);
  assert.match(server, /async function checkQuotaResume\(\) \{\s*\n\s*\/\/[^\n]*\n\s*if \(isThirdPartyMode\(\)\) return;/);
  assert.match(server, /async function checkAutoWarmup\(\) \{\s*\n\s*\/\/[^\n]*\n\s*if \(isThirdPartyMode\(\)\) return;/);
  assert.match(server, /codexMode,\n\s*deepseek:publicDeepSeekState\(\)/);
  assert.match(server, /officialCaretakerPaused: isThirdPartyMode\(\)/);
  assert.match(server, /if \(isThirdPartyMode\(\)\) \{\s*\n\s*refreshDeepSeekState\(true\)/);
  assert.match(server, /!isThirdPartyMode\(\) && isQuotaExhaustedText/);
  // 官方模式下也要持续刷新 DeepSeek 余额，不能因为切回 GPT 就把 DeepSeek 清空。
  assert.match(server, /const endpoint = readDeepSeekEndpoint\(\{ env: process\.env \}\);/);
  assert.doesNotMatch(server, /if \(!isThirdPartyMode\(\)\) \{\s*\n\s*deepSeekState = \{ balance: null/);
  assert.match(server, /configured: Boolean\(deepSeekState\.configured\)/);
});

test('widget and dashboard always show DeepSeek balance/last usage alongside official accounts', () => {
  assert.match(widget, /function Get-DeepSeekView/);
  // 浮窗卡片精简版：短标题 + 图标式一行摘要，长说明只在 tooltip/圆环里，不再铺在卡片上。
  assert.match(widget, /New-Text 'DeepSeek' 12/);
  assert.match(widget, /\$dsLast=New-Text \('⏱ '/);
  assert.match(widget, /今日 -¥/);
  assert.doesNotMatch(widget, /DeepSeek API（备用）/);
  assert.doesNotMatch(widget, /\$dsNote=/);
  assert.match(widget, /官方额度刷新与托管照常运行/);
  assert.match(widget, /上次使用/);
  assert.match(widget, /近 7 天本机用量/);
  assert.match(widget, /if\(\$null-ne\$dsView-and\$dsView\.Active\)\{Show-DeepSeekRing/);
  assert.doesNotMatch(widget, /if\(\$null-ne\$dsView\)\{Show-DeepSeekRing/);
  assert.match(widget, /DeepSeekIdleViewPass/);
  assert.match(dashboard, /DeepSeek API\$\{ds\.active\?' · 当前使用':'（备用）'\}/);
  assert.match(dashboard, /上次使用 \$\{esc\(dsLastText\)\}/);
  assert.match(dashboard, /官方额度刷新与托管照常运行/);
  assert.doesNotMatch(dashboard, /const dsCard=ds\.officialCaretakerPaused\?/);
});
