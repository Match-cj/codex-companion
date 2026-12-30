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
// 2026-12-30 v1.0.153：还在用的 DeepSeek 会话文件会一直追加（本机单个 10~17MB，整份重读要几百毫秒），
// 改成增量解析：记住已解析到的字节偏移，文件变长时只读追加的那一段，只把累加值并进缓存。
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

// 把一段完整行（以换行结尾）累加进 entry。可反复调用：首次整份读、之后只喂追加的片段。
function accumulateLines(text, entry) {
  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    if (!line || !line.startsWith('{')) continue;
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    entry.linesScanned++;
    if (event.type === 'session_meta') {
      entry.fileProvider = String(event.payload?.model_provider || '').trim().toLowerCase();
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
    entry.hasCount = true;
    const ts = Date.parse(event.timestamp) || Date.now();
    if (ts > entry.lastActiveAt) entry.lastActiveAt = ts;
    if (!entry.lastTurn || ts >= entry.lastTurn.at) entry.lastTurn = { at: ts, input, cachedInput, output, total };
    const day = shanghaiDayKey(ts);
    const bucket = entry.byDay[day] || (entry.byDay[day] = { input: 0, cachedInput: 0, output: 0, total: 0 });
    bucket.input += input; bucket.cachedInput += cachedInput; bucket.output += output; bucket.total += total;
    entry.totals.input += input; entry.totals.cachedInput += cachedInput; entry.totals.output += output; entry.totals.total += total;
  }
}

function newSummaryEntry(mtimeMs, size) {
  return {
    mtimeMs, size, offset: 0, fileProvider: '', hasCount: false, linesScanned: 0,
    byDay: {}, totals: { input: 0, cachedInput: 0, output: 0, total: 0 }, lastActiveAt: 0, lastTurn: null,
  };
}

function fullParseSessionFile(file, mtimeMs, size) {
  const entry = newSummaryEntry(mtimeMs, size);
  let buffer;
  try { buffer = readFileSync(file); } catch { return null; }
  const lastNewline = buffer.lastIndexOf(0x0A);
  const usable = lastNewline >= 0 ? buffer.subarray(0, lastNewline + 1) : Buffer.alloc(0);
  entry.offset = usable.length;
  if (usable.length) accumulateLines(usable.toString('utf8'), entry);
  return entry;
}

// 只处理「追加」场景：从 offset 往后读新字节，且只消费到最后一个换行（不完整的末行等下次再读）。
function appendParseSessionFile(file, entry, mtimeMs, size) {
  if (size <= entry.offset) return false;
  const length = size - entry.offset;
  let fd;
  try {
    fd = openSync(file, 'r');
    const buffer = Buffer.alloc(length);
    let read = 0;
    while (read < length) {
      const n = readSync(fd, buffer, read, length - read, entry.offset + read);
      if (n <= 0) break;
      read += n;
    }
    const slice = buffer.subarray(0, read);
    const lastNewline = slice.lastIndexOf(0x0A);
    if (lastNewline < 0) { entry.mtimeMs = mtimeMs; entry.size = size; return true; }
    const usable = slice.subarray(0, lastNewline + 1);
    accumulateLines(usable.toString('utf8'), entry);
    entry.offset += usable.length;
    entry.mtimeMs = mtimeMs;
    entry.size = size;
    return true;
  } catch {
    return false;
  } finally {
    try { if (fd !== undefined) closeSync(fd); } catch {}
  }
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
    let entry = fileSummaryCache.get(file);
    if (!entry || entry.mtimeMs !== mtimeMs || entry.size !== size) {
      // 只有文件头明确写着别的 provider 时才跳过；读不到文件头就照旧读内容判定。
      const head = readHeadProvider(file);
      if (head.known && head.provider && head.provider !== providerKey) {
        fileSummaryCache.delete(file);
        continue;
      }
      let updated = false;
      if (entry && size > entry.offset) updated = appendParseSessionFile(file, entry, mtimeMs, size);
      if (!updated) {
        entry = fullParseSessionFile(file, mtimeMs, size);
        if (!entry) { fileSummaryCache.delete(file); continue; }
        if (!entry.fileProvider && head.known && head.provider) entry.fileProvider = head.provider;
      }
      fileSummaryCache.set(file, entry);
    }
    if (entry.fileProvider && entry.fileProvider !== providerKey) continue;
    scannedLines += entry.linesScanned;
    if (entry.hasCount) matchedSessions++;
    for (const [day, bucket] of Object.entries(entry.byDay)) {
      const target = byDay.get(day) || { input: 0, cachedInput: 0, output: 0, total: 0 };
      target.input += bucket.input; target.cachedInput += bucket.cachedInput; target.output += bucket.output; target.total += bucket.total;
      byDay.set(day, target);
    }
    totals.input += entry.totals.input; totals.cachedInput += entry.totals.cachedInput;
    totals.output += entry.totals.output; totals.total += entry.totals.total;
    if (entry.lastActiveAt > lastActiveAt) lastActiveAt = entry.lastActiveAt;
    if (entry.lastTurn && (!lastTurn || entry.lastTurn.at >= lastTurn.at)) lastTurn = entry.lastTurn;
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
