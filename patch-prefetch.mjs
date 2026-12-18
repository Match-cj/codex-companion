// Background patch prefetch + verified local cache.
//
// Goal: downloading the release asset is the slow, network-bound part of an
// update (on restricted corporate networks it can take minutes). We download
// and verify it in the background as soon as a new version is detected, so the
// moment the user clicks "update" we skip the network entirely and go straight
// to extract -> replace -> restart.
//
// Safety rules:
//   - a cache entry is keyed by BOTH version and PATCH-SHA256, so a changed or
//     re-published patch can never be mistaken for the verified one;
//   - reads re-verify size + sha256, so a truncated/tampered file is discarded;
//   - writes are atomic (temp file + rename), so a crash never leaves a half
//     file that looks valid;
//   - everything is best-effort: a miss simply falls back to a normal download.
import path from 'node:path';
import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';

export function patchCacheKey(version, sha256) {
  const v = String(version || '').replace(/[^0-9A-Za-z.\-_]/g, '');
  const h = String(sha256 || '').toLowerCase().replace(/[^0-9a-f]/g, '').slice(0, 16);
  return `patch-${v || 'unknown'}-${h || 'nosha'}.zip`;
}

export function patchCachePath(cacheDir, version, sha256) {
  return path.join(cacheDir, patchCacheKey(version, sha256));
}

export function sha256Of(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

// Returns a Buffer only when the cached bytes match BOTH the expected sha256
// and (when supplied) size. Any mismatch is a cache miss.
export async function readVerifiedPatch(cachePath, expectedSha, expectedSize) {
  const sha = String(expectedSha || '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(sha)) return null; // never trust an unverifiable entry
  let buffer;
  try {
    buffer = await fs.readFile(cachePath);
  } catch {
    return null;
  }
  if (expectedSize && buffer.length !== Number(expectedSize)) return null;
  if (sha256Of(buffer) !== sha) return null;
  return buffer;
}

// Atomically store bytes only if they match the expected sha256. Returns true
// on success. A mismatch leaves no cache entry behind.
export async function writeVerifiedPatch(cachePath, buffer, expectedSha) {
  const sha = String(expectedSha || '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(sha)) return false;
  if (sha256Of(buffer) !== sha) return false;
  await fs.mkdir(path.dirname(cachePath), { recursive: true });
  const tmp = `${cachePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    await fs.writeFile(tmp, buffer);
    await fs.rename(tmp, cachePath);
    return true;
  } catch {
    await fs.rm(tmp, { force: true }).catch(() => {});
    return false;
  }
}

// Remove stale patch-cache zip files, keeping only `keepName`. Best-effort.
export async function cleanupPatchCache(cacheDir, keepName) {
  let names = [];
  try {
    names = await fs.readdir(cacheDir);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const name of names) {
    if (name === keepName) continue;
    if (!/^patch-.*\.zip$/.test(name) && !/\.tmp$/.test(name)) continue;
    await fs.rm(path.join(cacheDir, name), { force: true }).catch(() => {});
    removed += 1;
  }
  return removed;
}
