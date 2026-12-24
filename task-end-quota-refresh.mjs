// Task-end quota refresh: keep the displayed quota fresh when a Codex turn ends.
// Throttled so several completion paths for the same turn do not stack refreshes.
export const TASK_END_REFRESH_GAP_MS = 10000;

export function taskEndRefreshDue(now, lastAt, minGapMs = TASK_END_REFRESH_GAP_MS) {
  if (!Number.isFinite(now)) return false;
  if (!Number.isFinite(lastAt) || lastAt <= 0) return true;
  return now - lastAt >= minGapMs;
}
