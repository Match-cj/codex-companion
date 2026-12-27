// Foreground desktop advance: after an account switch restarts the Codex
// desktop client, the client reopens holding the thread write lock, so a
// background "continue" can never resume it (active-writer conflict). The
// only reliable resume is to send in the foreground: type the advance prompt
// into the client's own composer and press its own Send button, so Codex
// continues itself with a clean context.
//
// This module keeps the decision logic as pure functions (unit-testable
// without Windows UI automation). Only runAdvance() spawns the PowerShell
// script, mirroring the desktop-retry.mjs structure.

import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const sourceDir = path.dirname(fileURLToPath(import.meta.url));
const scriptPath = path.join(sourceDir, 'Desktop Advance.ps1');
const PROCESS_PATTERN = 'codex|chatgpt|openai';

// Per-thread cooldown so a noisy switch cycle cannot fire several prompts in
// one conversation. A foreground send is a real user message; duplicates are
// far worse than a missed advance.
const COOLDOWN_MS = 90000;
const lastAdvanceAt = new Map();

export function desktopAdvanceSupported() {
  return process.platform === 'win32';
}

// Whether the foreground advance path should be used at all. Only when the
// client is actually open: if the user closed Codex there is no composer to
// type into, and we must not pop a window open just to send.
export function shouldForegroundAdvance({ config = {}, desktopOpen = false, prompt = '' } = {}) {
  if (!desktopAdvanceSupported()) return { should: false, reason: 'unsupported' };
  if (!desktopOpen) return { should: false, reason: 'desktop-closed' };
  if (!prompt || typeof prompt !== 'string' || !prompt.trim()) return { should: false, reason: 'empty-prompt' };
  // The caller decides caretaker/timing policy; here we only gate on mechanics.
  if (config.desktopAdvanceEnabled === false) return { should: false, reason: 'disabled' };
  return { should: true, reason: 'ok' };
}

// Decide whether a thread is due for an advance. Key can be a thread id or a
// window title; unknown threads are always allowed (first advance).
export function advanceDue(key, now = Date.now(), cooldownMs = COOLDOWN_MS) {
  const k = String(key || 'default');
  const last = Number(lastAdvanceAt.get(k) || 0);
  if (last && now - last < cooldownMs) return false;
  return true;
}

export function markAdvanced(key, now = Date.now()) {
  lastAdvanceAt.set(String(key || 'default'), now);
  // Bound memory: drop entries older than a day.
  if (lastAdvanceAt.size > 200) {
    const cutoff = now - 86400000;
    for (const [k, at] of lastAdvanceAt) if (at < cutoff) lastAdvanceAt.delete(k);
  }
}

// Claim the cooldown BEFORE queueing a send. Two caretaker triggers (quota
// switch foreground advance and quota-resume) fire in parallel in the same
// 15s tick; waiting until the send finishes to markAdvanced let both pass
// advanceDue and queue two identical prompts in one conversation.
export function claimAdvance(key, now = Date.now(), cooldownMs = COOLDOWN_MS) {
  if (!advanceDue(key, now, cooldownMs)) return false;
  markAdvanced(key, now);
  return true;
}

// Release a claimed cooldown only if this claim is still the current one, so a
// failed/skipped send can be retried on the next tick without opening a window
// for a stale failure to clear someone else's newer claim.
export function releaseAdvance(key, claimedAt) {
  const k = String(key || 'default');
  if (Number(lastAdvanceAt.get(k) || 0) === Number(claimedAt)) lastAdvanceAt.delete(k);
}

export function resetAdvanceState() {
  lastAdvanceAt.clear();
}

// Parse one JSON line emitted by the PowerShell script.
export function parseAdvanceEvent(line) {
  if (!line) return null;
  try { return JSON.parse(String(line).trim()); } catch { return null; }
}

// A send counts as successful only if the script reports a result with
// success true and the composer cleared ('sent' or 'cleared'). 'sent' is the
// strong proof (new turn visible); 'cleared' is accepted so a slightly slow UI
// does not cause a duplicate re-send.
export function advanceSucceeded(event) {
  if (!event || event.type !== 'result' || event.success !== true) return false;
  return event.verified === 'sent' || event.verified === 'cleared';
}

export function advanceFailureReason(event) {
  if (!event) return 'no-result';
  if (event.type === 'error') return String(event.message || 'script-error');
  if (event.type === 'result' && event.success === true) return '';
  return String(event.message || event.verified || 'unknown');
}

function writePromptFile(prompt) {
  const file = path.join(os.tmpdir(), `cc-advance-${process.pid}-${Date.now()}.txt`);
  // UTF-8 without BOM: the PowerShell script reads with [Text.Encoding]::UTF8.
  fs.writeFileSync(file, prompt, { encoding: 'utf8' });
  return file;
}

// 2026-12-20: 全局串行锁。切号前台推进 / 额度恢复续跑 / 任务完成推进三条路径
// 都会调到这里，过去各用各的 caretakerInFlight key 互不相锁，19:12 实测两个脚本
// 同时抢同一个 Codex 输入框：一个写话术、一个点发送，结果 verified=unknown、
// 话术残留在输入框里没发出去。桌面只有一个输入框，任何时刻只允许一个脚本操作，
// 后来的排进队列等前一个结束，彻底消除并发竞争。
let foregroundQueue = Promise.resolve();
function enqueueForeground(task) {
  const run = foregroundQueue.then(task, task);
  // 无论成功失败都要让队列继续，避免一次异常卡死后续所有发送。
  foregroundQueue = run.catch(() => {});
  return run;
}
// 仅供测试：等待当前串行队列清空。
export function foregroundIdle() { return foregroundQueue; }
// 仅供测试：往串行队列里塞任务，验证先后顺序。
export function enqueueForegroundForTest(task) { return enqueueForeground(task); }

function spawnAdvance({ prompt, targetTitle = '', wakeThreadId = '', waitSeconds = 90, onEvent } = {}) {
  return new Promise(resolve => {
    if (!desktopAdvanceSupported()) {
      resolve({ ok: false, event: { type: 'error', message: 'unsupported platform' } });
      return;
    }
    let promptFile = '';
    try { promptFile = writePromptFile(String(prompt || '')); }
    catch (error) { resolve({ ok: false, event: { type: 'error', message: `prompt file: ${error.message}` } }); return; }

    let child;
    try {
      child = spawn('powershell.exe', [
        '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath,
        '-PromptFile', promptFile,
        '-ProcessPattern', PROCESS_PATTERN,
        '-WaitSeconds', String(waitSeconds),
        '-Mode', 'advance',
        ...(targetTitle ? ['-TargetTitle', String(targetTitle)] : []),
        ...(wakeThreadId ? ['-WakeThreadId', String(wakeThreadId)] : []),
      ], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      try { fs.unlinkSync(promptFile); } catch { }
      resolve({ ok: false, event: { type: 'error', message: `spawn: ${error.message}` } });
      return;
    }

    let buffer = '';
    let final = null;
    let stderr = '';
    const finish = event => {
      clearTimeout(timer);
      try { fs.unlinkSync(promptFile); } catch { }
      if (!final) final = event || { type: 'error', message: stderr.slice(0, 300) || 'no result event' };
      resolve({ ok: advanceSucceeded(final), event: final });
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch { }
      finish({ type: 'error', message: `advance timeout after ${waitSeconds}s` });
    }, (waitSeconds + 20) * 1000);

    child.stdout.on('data', chunk => {
      buffer += chunk.toString('utf8');
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() || '';
      for (const line of lines) {
        const event = parseAdvanceEvent(line);
        if (!event) continue;
        if (typeof onEvent === 'function') { try { onEvent(event); } catch { } }
        if (event.type === 'result' || event.type === 'error') final = event;
      }
    });
    child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
    child.on('error', error => finish({ type: 'error', message: `child: ${error.message}` }));
    child.on('close', () => finish(final));
  });
}

// Same target + same prompt already queued/running: skip instead of sending a
// second identical message. Different conversations (or different prompts) are
// unaffected.
const pendingSends = new Set();
export function foregroundQueueKey({ prompt = '', wakeThreadId = '', targetTitle = '' } = {}) {
  return `${String(wakeThreadId || targetTitle || '')}\u0000${String(prompt || '')}`;
}

// Spawn the foreground advance script, serialized through a global queue so two
// triggers never fight over the single Codex composer. Resolves with the final
// 'result' or 'error' event; stdout events are parsed line by line. Times out defensively.
export function runAdvance(args = {}) {
  const key = foregroundQueueKey(args);
  if (pendingSends.has(key)) {
    return Promise.resolve({ ok: false, skipped: 'duplicate-in-queue', event: { type: 'result', success: false, verified: 'duplicate' } });
  }
  pendingSends.add(key);
  return enqueueForeground(async () => {
    try { return await spawnAdvance(args); }
    finally { pendingSends.delete(key); }
  });
}

// High-level helper used by server.mjs after a quota switch: decides gating,
// cooldown, sends in the foreground, and marks the thread on success.
export async function foregroundAdvanceThread({ config = {}, threadKey = '', prompt = '', desktopOpen = false, targetTitle = '', wakeThreadId = '', onEvent, run = runAdvance } = {}) {
  const gate = shouldForegroundAdvance({ config, desktopOpen, prompt });
  if (!gate.should) return { ok: false, skipped: gate.reason };
  const key = String(threadKey || wakeThreadId || 'default');
  const claimedAt = Date.now();
  // Claim before queueing: concurrent caretaker paths must not both pass the
  // cooldown gate while the first send is still in flight.
  if (!claimAdvance(key, claimedAt)) return { ok: false, skipped: 'cooldown' };
  let result;
  try {
    result = await run({ prompt, targetTitle, wakeThreadId, onEvent });
  } catch (error) {
    releaseAdvance(key, claimedAt);
    throw error;
  }
  if (result.ok) markAdvanced(key);
  else releaseAdvance(key, claimedAt);
  return result;
}
