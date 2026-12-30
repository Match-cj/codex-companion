// 从本机 Codex 会话日志统计第三方模型的 token 用量。
// DeepSeek 官方没有账户级用量接口，这里只统计本地可见的会话 token，
// 金额花费仍以余额快照差值为准（见 deepseek-balance.mjs），避免价目表过时导致算错钱。
import { readdirSync, readFileSync, statSync, openSync, readSync, closeSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { shanghaiDayKey } from './deepseek-balance.mjs';

// 2026-12-30 v1.0.152：以前每次刷新余额都把 7 天内所有 rollout 整份读进内存逐行 JSON.parse
// （本机 33 个文件共 700MB，单次同步阻塞 Node 主线程约 0.9 秒，正好让浮窗每 3 秒一次的状态轮询
// 卡住、Launcher 健康检查偶发超时重启）。现在：
// ① 先只读文件头判断 session_meta.model_provider，provider 不匹配的文件直接跳过、不再读整份；
// ② 按文件 mtime+size 缓存解析结果，没变化的文件下次不再重读。
const fileSummaryCache = new Map();
const HEAD_BYTES = 64 * 1024;

function readHeadProvider(file) {
  let fd;
  try {
    fd = openSync(file, 'r');
    const size = Math.min(HEAD_BYTES, statSync(file).size);
    const buffer = Buffer.alloc(size);
    const bytes = readSync(fd, buffer, 0, size, 0);
    const firstLine = buffer.subarray(0, bytes).toString('utf8').split(/\r?\n/, 1)[0];
    const head = JSON.parse(firstLine);
    if (head?.type !== 'session_meta') return { known: false, provider: '' };
    return { known: true, provider: String(head.payload?.model_provider || '').trim().toLowerCase() };
  } catch {
    return { known: false, provider: '' };
  } finally {
    try { if (fd !== undefined) closeSync(fd); } catch {}
  }
}

function scanSessionFile(file) {
  let text;
  try { text = readFileSync(file, 'utf8'); } catch { return null; }
  let fileProvider = '';
  let hasCount = false;
  let linesScanned = 0;
  const byDay = {};
  const totals = { input: 0, cachedInput: 0, output: 0, total: 0 };
  let lastActiveAt = 0;
  let lastTurn = null;
  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    if (!line || !line.startsWith('{')) continue;
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    linesScanned++;
    if (event.type === 'session_meta') {
      fileProvider = String(event.payload?.model_provider || '').trim().toLowerCase();
      continue;
    }
    if (event.type !== 'event_msg' || event.payload?.type !== 'token_count') continue;
    const usage = event.payload?.info?.last_token_usage;
    if (!usage || typeof usage !== 'object') continue;
    const input = Number(usage.input_tokens) || 0;
    const cachedInput = Number(usage.cached_input_tokens) || 0;
    const output = Number(usage.output_tokens) || 0;
    const total = Number(usage.total_tokens) || (input + output);
    if (!total) continue;
    hasCount = true;
    const ts = Date.parse(event.timestamp) || Date.now();
    if (ts > lastActiveAt) lastActiveAt = ts;
    if (!lastTurn || ts >= lastTurn.at) lastTurn = { at: ts, input, cachedInput, output, total };
    const day = shanghaiDayKey(ts);
    const bucket = byDay[day] || (byDay[day] = { input: 0, cachedInput: 0, output: 0, total: 0 });
    bucket.input += input; bucket.cachedInput += cachedInput; bucket.output += output; bucket.total += total;
    totals.input += input; totals.cachedInput += cachedInput; totals.output += output; totals.total += total;
  }
  return { fileProvider, hasCount, linesScanned, byDay, totals, lastActiveAt, lastTurn };
}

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
  const providerKey = String(provider).toLowerCase();
  const minMtime = now - Math.max(1, days) * 86400000;
  const files = collectSessionFiles(root, minMtime, maxFiles);
  const byDay = new Map();
  const totals = { input: 0, cachedInput: 0, output: 0, total: 0 };
  let matchedSessions = 0;
  let scannedLines = 0;
  let lastActiveAt = 0;
  let lastTurn = null;
  const liveFiles = new Set(files.map(item => item.file));
  for (const key of fileSummaryCache.keys()) if (!liveFiles.has(key)) fileSummaryCache.delete(key);
  for (const { file, mtimeMs, size } of files) {
    const head = readHeadProvider(file);
    // 开头就写明是别的 provider：不必读整份日志（路由模式下绝大部分是 chatgpt-http）。
    if (head.known && head.provider && head.provider !== providerKey) {
      fileSummaryCache.delete(file);
      continue;
    }
    let cached = fileSummaryCache.get(file);
    if (!cached || cached.mtimeMs !== mtimeMs || cached.size !== size) {
      const parsed = scanSessionFile(file);
      if (!parsed) { fileSummaryCache.delete(file); continue; }
      cached = { mtimeMs, size, ...parsed };
      fileSummaryCache.set(file, cached);
    }
    if (cached.fileProvider && cached.fileProvider !== providerKey) continue;
    scannedLines += cached.linesScanned;
    if (cached.hasCount) matchedSessions++;
    for (const [day, bucket] of Object.entries(cached.byDay)) {
      const target = byDay.get(day) || { input: 0, cachedInput: 0, output: 0, total: 0 };
      target.input += bucket.input; target.cachedInput += bucket.cachedInput; target.output += bucket.output; target.total += bucket.total;
      byDay.set(day, target);
    }
    totals.input += cached.totals.input; totals.cachedInput += cached.totals.cachedInput;
    totals.output += cached.totals.output; totals.total += cached.totals.total;
    if (cached.lastActiveAt > lastActiveAt) lastActiveAt = cached.lastActiveAt;
    if (cached.lastTurn && (!lastTurn || cached.lastTurn.at >= lastTurn.at)) lastTurn = cached.lastTurn;
  }
  if (fileSummaryCache.size > 500) {
    for (const key of [...fileSummaryCache.keys()].slice(0, fileSummaryCache.size - 500)) fileSummaryCache.delete(key);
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
