// 2026-12-27 v1.0.149：修「Codex 还在跑、托管却报这一批做完了」的两个根因。
// 1) seed 回放只读会话文件尾部 1MB；长会话（如 8MB 的主对话）的 task_started 在文件前部会被截掉，
//    重启后这个对话的状态变成 unknown，publicTaskActivity() 看不到它 → 巡检以为队列空了。
//    这里从文件末尾倒着按块找最近一条 turn 事件（task_started / task_complete / turn_aborted），
//    把对话当前的真实状态找回来；只做字符串筛选 + 极少量 JSON.parse，不解析整份历史。
// 2) Codex 正在执行命令 / 跑子代理时会话 JSONL 会持续增长。latestWriteAgeMs 用「最近一次真实写入」
//    当忙碌心跳：最近还在写就不算空，哪怕内存里的状态暂时不对也不会误报。
import { open } from 'node:fs/promises';

const TURN_MARKERS = ['"task_started"', '"task_complete"', '"turn_aborted"'];
const MODEL_MARKERS = ['"turn_context"', '"token_usage_record"'];

// 2026-12-30 v1.0.152：从会话事件里取「这个对话真实用的模型」。
// 路由模式下不能用 config.toml 顶层 model（常滞留 deepseek-flash），也不能只看网关最近一条请求
// （Codex 内部后台请求会用顶层 model 打到 DeepSeek，却不属于任何对话）。对话回合的 turn_context /
// token_usage_record 才是用户眼前真正在跑的模型。
export function sessionModelFromEvent(event) {
  let model = '';
  if (event?.type === 'turn_context') model = String(event.payload?.model || '').trim();
  else if (event?.type === 'token_usage_record') model = String(event.payload?.model || '').trim();
  if (!model) return null;
  const timestamp = Date.parse(String(event.timestamp || ''));
  return { model, at: Number.isFinite(timestamp) ? timestamp : 0 };
}

export function turnStateFromEvent(event) {
  if (!event || event.type !== 'event_msg') return null;
  const payload = event.payload || {};
  const type = payload.type;
  if (type !== 'task_started' && type !== 'task_complete' && type !== 'turn_aborted') return null;
  const timestamp = Date.parse(String(event.timestamp || ''));
  const turnId = String(payload.turn_id || payload.turn_attribution?.turn_id || '');
  const at = Number.isFinite(timestamp) ? timestamp : 0;
  if (type === 'task_started') return { status: 'recorded_running', turnId, at };
  if (type === 'task_complete') return { status: 'completed', turnId, at };
  return { status: 'interrupted', turnId, at };
}

// 从文件末尾倒序找最近一条 turn 事件；返回 { status, turnId, at } 或 null。
// 按字节块倒读，跨块的半行用 Buffer 拼接（含中文的 JSON 行不会在块边界被截坏）。
export async function readLastSessionTurnState(file, { chunkSize = 512 * 1024 } = {}) {
  const handle = await open(file, 'r');
  try {
    const stat = await handle.stat();
    let end = Number(stat.size) || 0;
    let carry = Buffer.alloc(0);
    const size = Math.max(1024, Number(chunkSize) || 512 * 1024);
    while (end > 0) {
      const start = Math.max(0, end - size);
      const buffer = Buffer.alloc(end - start);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
      const combined = carry.length ? Buffer.concat([buffer.subarray(0, bytesRead), carry]) : buffer.subarray(0, bytesRead);
      let body = combined;
      if (start > 0) {
        const newline = combined.indexOf(0x0a);
        if (newline < 0) {
          // 整块都只是同一长行的一部分，继续往前拼。
          carry = combined;
          end = start;
          continue;
        }
        carry = combined.subarray(0, newline + 1);
        body = combined.subarray(newline + 1);
      } else {
        carry = Buffer.alloc(0);
      }
      const lines = body.toString('utf8').split('\n');
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i];
        if (!line || !line.includes('event_msg')) continue;
        let hit = false;
        for (const marker of TURN_MARKERS) { if (line.includes(marker)) { hit = true; break; } }
        if (!hit) continue;
        let event;
        try { event = JSON.parse(line); } catch { continue; }
        const state = turnStateFromEvent(event);
        if (state) return state;
      }
      end = start;
    }
    return null;
  } finally {
    await handle.close();
  }
}

// 从文件末尾倒序找最近一条带模型名的会话事件（turn_context / token_usage_record）。
// 与 readLastSessionTurnState 同样按块倒读，避免长会话只读尾部 1MB 时漏掉回合开头的 turn_context。
export async function readLastSessionModel(file, { chunkSize = 512 * 1024 } = {}) {
  const handle = await open(file, 'r');
  try {
    const stat = await handle.stat();
    let end = Number(stat.size) || 0;
    let carry = Buffer.alloc(0);
    const size = Math.max(1024, Number(chunkSize) || 512 * 1024);
    while (end > 0) {
      const start = Math.max(0, end - size);
      const buffer = Buffer.alloc(end - start);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
      const combined = carry.length ? Buffer.concat([buffer.subarray(0, bytesRead), carry]) : buffer.subarray(0, bytesRead);
      let body = combined;
      if (start > 0) {
        const newline = combined.indexOf(0x0a);
        if (newline < 0) { carry = combined; end = start; continue; }
        carry = combined.subarray(0, newline + 1);
        body = combined.subarray(newline + 1);
      } else {
        carry = Buffer.alloc(0);
      }
      const lines = body.toString('utf8').split('\n');
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i];
        if (!line) continue;
        let hit = false;
        for (const marker of MODEL_MARKERS) { if (line.includes(marker)) { hit = true; break; } }
        if (!hit) continue;
        let event;
        try { event = JSON.parse(line); } catch { continue; }
        const found = sessionModelFromEvent(event);
        if (found) return found;
      }
      end = start;
    }
    return null;
  } finally {
    await handle.close();
  }
}

// 最近一次会话写入距今多久（毫秒）；没有任何写入记录返回 Infinity（不算忙）。
export function latestWriteAgeMs(values, now = Date.now()) {
  let latest = 0;
  if (values) {
    for (const value of values) {
      const t = Number(value) || 0;
      if (t > latest) latest = t;
    }
  }
  return latest > 0 ? Math.max(0, Number(now) - latest) : Infinity;
}
