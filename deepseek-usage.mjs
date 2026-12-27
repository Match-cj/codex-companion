// 从本机 Codex 会话日志统计第三方模型的 token 用量。
// DeepSeek 官方没有账户级用量接口，这里只统计本地可见的会话 token，
// 金额花费仍以余额快照差值为准（见 deepseek-balance.mjs），避免价目表过时导致算错钱。
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { shanghaiDayKey } from './deepseek-balance.mjs';

function collectSessionFiles(root, minMtime, maxFiles = 200) {
  const found = [];
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile() && entry.name.startsWith('rollout-') && entry.name.endsWith('.jsonl')) {
        try {
          const st = statSync(full);
          if (st.mtimeMs >= minMtime && st.size <= 25 * 1024 * 1024) found.push({ file: full, mtimeMs: st.mtimeMs, size: st.size });
        } catch {}
      }
    }
  }
  found.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return found.slice(0, maxFiles);
}

export function summarizeSessionUsage({ codexHome = path.join(os.homedir(), '.codex'), provider = 'deepseek', days = 7, now = Date.now(), maxFiles = 200 } = {}) {
  const root = path.join(codexHome, 'sessions');
  const minMtime = now - Math.max(1, days) * 86400000;
  const files = collectSessionFiles(root, minMtime, maxFiles);
  const byDay = new Map();
  const totals = { input: 0, cachedInput: 0, output: 0, total: 0 };
  let matchedSessions = 0;
  let scannedLines = 0;
  let lastActiveAt = 0;
  let lastTurn = null;
  for (const { file } of files) {
    let text;
    try { text = readFileSync(file, 'utf8'); } catch { continue; }
    let fileProvider = '';
    let hasCount = false;
    const lines = text.split(/\r?\n/);
    for (const line of lines) {
      if (!line || !line.startsWith('{')) continue;
      let event;
      try { event = JSON.parse(line); } catch { continue; }
      scannedLines++;
      if (event.type === 'session_meta') {
        fileProvider = String(event.payload?.model_provider || '').toLowerCase();
        continue;
      }
      if (event.type !== 'event_msg' || event.payload?.type !== 'token_count') continue;
      if (fileProvider && fileProvider !== String(provider).toLowerCase()) continue;
      const usage = event.payload?.info?.last_token_usage;
      if (!usage || typeof usage !== 'object') continue;
      const input = Number(usage.input_tokens) || 0;
      const cachedInput = Number(usage.cached_input_tokens) || 0;
      const output = Number(usage.output_tokens) || 0;
      const total = Number(usage.total_tokens) || (input + output);
      if (!total) continue;
      hasCount = true;
      const ts = Date.parse(event.timestamp) || now;
      if (ts > lastActiveAt) lastActiveAt = ts;
      if (!lastTurn || ts >= lastTurn.at) lastTurn = { at: ts, input, cachedInput, output, total };
      const day = shanghaiDayKey(ts);
      const bucket = byDay.get(day) || { input: 0, cachedInput: 0, output: 0, total: 0 };
      bucket.input += input; bucket.cachedInput += cachedInput; bucket.output += output; bucket.total += total;
      byDay.set(day, bucket);
      totals.input += input; totals.cachedInput += cachedInput; totals.output += output; totals.total += total;
    }
    if (hasCount && (!fileProvider || fileProvider === String(provider).toLowerCase())) matchedSessions++;
  }
  const daysList = [...byDay.entries()].sort((a, b) => a[0].localeCompare(b[0]))
    .map(([date, v]) => ({ date, ...v }));
  const todayKey = shanghaiDayKey(now);
  return {
    provider,
    today: byDay.get(todayKey) || { input: 0, cachedInput: 0, output: 0, total: 0 },
    days: daysList,
    total: totals,
    sessions: matchedSessions,
    filesScanned: files.length,
    linesScanned: scannedLines,
    lastActiveAt: lastActiveAt || null,
    lastTurn: lastTurn || null,
    note: '本地会话日志统计，仅含本机可见 token；实际扣费以 DeepSeek 余额差值为准',
  };
}
