// 事件循环卡顿观测（2026-12-30 v1.0.153）。
// 浮窗每 3 秒取一次 /api/status；Node 主线程一旦被同步动作堵住，浮窗 UI 线程也会跟着冻结。
// 这里持续量测事件循环延迟并记录慢动作，写入 %APPDATA%\CodexCompanion\perf-lag.log，方便排查偶发卡顿。
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { appendFileSync, statSync, renameSync } from 'node:fs';

let currentPhase = '';
let slowSink = null;

export function setPerfPhase(name) {
  currentPhase = String(name || '');
}

export function getPerfPhase() {
  return currentPhase;
}

export function setSlowSink(fn) {
  slowSink = typeof fn === 'function' ? fn : null;
}

export function noteSlowOp(label, ms, detail = '') {
  if (!(ms >= 120) || !slowSink) return;
  slowSink(label, Math.round(ms), detail);
}

export function startPerfLagWatch({ logPath, thresholdMs = 180, intervalMs = 2000, maxBytes = 256 * 1024 } = {}) {
  if (!logPath) return null;
  const histogram = monitorEventLoopDelay({ resolution: 20 });
  histogram.enable();
  const write = (line) => {
    try {
      try { if (statSync(logPath).size > maxBytes) renameSync(logPath, `${logPath}.old`); } catch {}
      appendFileSync(logPath, `${new Date().toISOString()} ${line}\n`, 'utf8');
    } catch {}
  };
  const timer = setInterval(() => {
    const maxMs = histogram.max / 1e6;
    histogram.reset();
    if (maxMs >= thresholdMs) write(`[lag] event-loop blocked ${Math.round(maxMs)}ms phase=${currentPhase || '-'}`);
  }, intervalMs);
  timer.unref?.();
  slowSink = (label, ms, detail) => write(`[slow] ${label} ${ms}ms ${detail}`);
  return {
    log: write,
    stop() { clearInterval(timer); histogram.disable(); if (slowSink) slowSink = null; },
  };
}
