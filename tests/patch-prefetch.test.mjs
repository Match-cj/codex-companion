import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  patchCacheKey,
  patchCachePath,
  readVerifiedPatch,
  writeVerifiedPatch,
  cleanupPatchCache,
  sha256Of,
} from '../patch-prefetch.mjs';

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'patch-prefetch-test-'));
}
const sha = buf => sha256Of(buf);

test('cache key is isolated by both version and patch hash (v1.0.114 regression)', () => {
  const a = patchCacheKey('1.0.114', 'abcdef0123456789' + '0'.repeat(48));
  const b = patchCacheKey('1.0.115', 'abcdef0123456789' + '0'.repeat(48));
  const c = patchCacheKey('1.0.114', '9999990123456789' + '0'.repeat(48));
  assert.notEqual(a, b, 'new version must not reuse old cache');
  assert.notEqual(a, c, 're-published patch must not reuse old cache');
  assert.match(a, /^patch-1\.0\.114-abcdef0123456789\.zip$/);
  // Unsafe characters cannot escape the cache directory.
  assert.doesNotMatch(patchCacheKey('../evil', '../../sha'), /[/\\]/);
});

test('a verified cached patch is returned byte-for-byte', async () => {
  const dir = tmpDir();
  const bytes = Buffer.from('a small verified patch payload');
  const hash = sha(bytes);
  const p = patchCachePath(dir, '1.0.114', hash);
  assert.equal(await writeVerifiedPatch(p, bytes, hash), true);
  const hit = await readVerifiedPatch(p, hash, bytes.length);
  assert.ok(hit);
  assert.deepEqual(hit, bytes);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a truncated or tampered cache is a miss, never trusted (v1.0.114 regression)', async () => {
  const dir = tmpDir();
  const bytes = Buffer.from('integrity matters');
  const hash = sha(bytes);
  const p = patchCachePath(dir, '1.0.114', hash);
  await writeVerifiedPatch(p, bytes, hash);
  // wrong size -> miss
  assert.equal(await readVerifiedPatch(p, hash, bytes.length + 1), null);
  // tampered bytes under a valid-looking filename -> miss
  fs.writeFileSync(p, Buffer.from('corrupted!'));
  assert.equal(await readVerifiedPatch(p, hash, bytes.length), null);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('write rejects mismatched bytes and leaves no cache entry', async () => {
  const dir = tmpDir();
  const p = patchCachePath(dir, '1.0.114', 'a'.repeat(64));
  assert.equal(await writeVerifiedPatch(p, Buffer.from('wrong'), 'a'.repeat(64)), false);
  assert.equal(fs.existsSync(p), false);
  // no sha / malformed sha is never accepted
  assert.equal(await writeVerifiedPatch(p, Buffer.from('x'), ''), false);
  assert.equal(await readVerifiedPatch(p, 'not-a-sha', 1), null);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('cleanup removes stale patches but keeps the current one', async () => {
  const dir = tmpDir();
  const keep = patchCachePath(dir, '1.0.114', 'a'.repeat(64));
  const stale = patchCachePath(dir, '1.0.110', 'b'.repeat(64));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(keep, 'keep');
  fs.writeFileSync(stale, 'stale');
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'unrelated');
  const removed = await cleanupPatchCache(dir, path.basename(keep));
  assert.equal(removed, 1);
  assert.equal(fs.existsSync(keep), true);
  assert.equal(fs.existsSync(stale), false);
  assert.equal(fs.existsSync(path.join(dir, 'notes.txt')), true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('server wires prefetch into update checks and trusts cache only after verification (v1.0.114 regression)', () => {
  const server = fs.readFileSync(path.join(import.meta.dirname, '..', 'server.mjs'), 'utf8');
  assert.match(server, /prefetchPatchInBackground\(status\)/, 'detected update must kick off background prefetch');
  assert.match(server, /readVerifiedPatch\(cachePath/, 'apply must read cache through verification');
  assert.match(server, /命中后台预下载缓存/, 'apply must log a cache hit');
  assert.match(server, /downloadPatch\(status\.patch, zipPath\)/, 'normal download path must remain as fallback');
});

test('no user-facing "10 seconds" promise remains (v1.0.114 regression)', () => {
  const root = path.join(import.meta.dirname, '..');
  for (const file of ['Quota Widget WPF.ps1', 'dashboard.html', 'server.mjs']) {
    const text = fs.readFileSync(path.join(root, file), 'utf8');
    assert.doesNotMatch(text, /10 秒(后)?(自动)?回来|大约 10 秒|约 10 秒回来/, `${file} still promises an inaccurate 10-second return`);
  }
});
