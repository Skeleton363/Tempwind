// The browser tests' static server (tests/browser/server.mjs) serves a file
// only when its real path is inside the directory it is served from:
// target/wine/wine-prefix/dosdevices/z: is a symlink to /, and must not be
// reachable (wine-unix.md, section 8). Also the mounts of TW_WINE_DIR and the
// others. Needs no Wine inputs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, envMounts, resolvePath } from '../browser/server.mjs';

function fixture() {
  const tmp = mkdtempSync(join(tmpdir(), 'server-test-'));
  const wine = join(tmp, 'wine');
  mkdirSync(join(wine, 'wine-prefix/dosdevices'), { recursive: true });
  mkdirSync(join(wine, 'wine-prefix/drive_c'));
  writeFileSync(join(wine, 'boot-set.json'), '{"ok":1}');
  writeFileSync(join(wine, 'wine-prefix/drive_c/inside.txt'), 'inside');
  symlinkSync('/', join(wine, 'wine-prefix/dosdevices/z:'));
  symlinkSync('../drive_c', join(wine, 'wine-prefix/dosdevices/c:'));
  writeFileSync(join(tmp, 'secret.txt'), 'secret');
  symlinkSync(join(tmp, 'secret.txt'), join(wine, 'leak.txt'));
  writeFileSync(join(tmp, 'rt.wasm'), '\0asm');
  return { tmp, wine };
}

async function serve(cfg) {
  const server = createServer(cfg);
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const origin = `http://127.0.0.1:${server.address().port}`;
  return { origin, close: () => new Promise((ok) => server.close(ok)) };
}

test('a symlink that leaves the served directory is refused; a normal file is served', async () => {
  const { tmp, wine } = fixture();
  const s = await serve({ mounts: envMounts({ TW_WINE_DIR: wine }) });
  try {
    let r = await fetch(`${s.origin}/target/wine/boot-set.json`);
    assert.equal(r.status, 200);
    assert.equal(await r.text(), '{"ok":1}');
    // A link that stays inside is served.
    r = await fetch(`${s.origin}/target/wine/wine-prefix/dosdevices/c:/inside.txt`);
    assert.equal(r.status, 200);
    assert.equal(await r.text(), 'inside');
    // dosdevices/z: is a link to /: nothing under it is served, nor the link itself.
    for (const p of ['wine-prefix/dosdevices/z:/etc/passwd', 'wine-prefix/dosdevices/z:', 'leak.txt']) {
      r = await fetch(`${s.origin}/target/wine/${p}`);
      assert.equal(r.status, 403, p);
      assert.doesNotMatch(await r.text(), /secret|root:/);
    }
    r = await fetch(`${s.origin}/target/wine/../secret.txt`);
    assert.notEqual(r.status, 200);
    r = await fetch(`${s.origin}/target/wine/missing`);
    assert.equal(r.status, 404);
  } finally { await s.close(); rmSync(tmp, { recursive: true, force: true }); }
});

test('the repository root is served under the same rule, and TW_* files are mounted', async () => {
  const { tmp, wine } = fixture();
  try {
    assert.ok((await resolvePath('/tests/browser/server.mjs')).endsWith('tests/browser/server.mjs'));
    assert.ok(!(await resolvePath('/../../etc/passwd'))); // clamped under the root: not found, never /etc/passwd
    const m = envMounts({ TW_WINE_DIR: wine, TW_WINE_UNIX_DIR: wine, TW_RT_WASM: join(tmp, 'rt.wasm') });
    assert.equal(m.length, 3);
    const s = await serve({ mounts: m });
    try {
      const r = await fetch(`${s.origin}/target/wasm32-unknown-unknown/release/x64wasm_rt.wasm`);
      assert.equal(r.status, 200);
      assert.equal(r.headers.get('content-type'), 'application/wasm');
      assert.equal((await fetch(`${s.origin}/target/wine-unix/boot-set.json`)).status, 200);
    } finally { await s.close(); }
  } finally { rmSync(tmp, { recursive: true, force: true }); }
});

// A lazy node's short read in a Worker is a synchronous XHR with `Range`
// (wine-unix.md, section 8, "Lazy nodes"), which the server answers with 206.
test('a Range of one byte range gets 206 with its bytes; no Range, or several, the whole file', async () => {
  const { tmp, wine } = fixture();
  const s = await serve({ mounts: envMounts({ TW_WINE_DIR: wine }) });
  const url = `${s.origin}/target/wine/wine-prefix/drive_c/inside.txt`; // "inside", 6 bytes
  const get = (range) => fetch(url, range === undefined ? {} : { headers: { Range: range } });
  try {
    let r = await get('bytes=1-3');
    assert.equal(r.status, 206);
    assert.equal(r.headers.get('content-range'), 'bytes 1-3/6');
    assert.equal(r.headers.get('content-length'), '3');
    assert.equal(await r.text(), 'nsi');
    r = await get('bytes=4-100'); // clipped to the end
    assert.equal(r.status, 206);
    assert.equal(r.headers.get('content-range'), 'bytes 4-5/6');
    assert.equal(await r.text(), 'de');
    r = await get('bytes=-2');
    assert.equal(r.status, 206);
    assert.equal(await r.text(), 'de');
    r = await get('bytes=6-7');
    assert.equal(r.status, 416);
    assert.equal(r.headers.get('content-range'), 'bytes */6');
    for (const range of [undefined, 'bytes=0-1,3-4', 'lines=1-2']) {
      r = await get(range);
      assert.equal(r.status, 200, String(range));
      assert.equal(r.headers.get('accept-ranges'), 'bytes');
      assert.equal(await r.text(), 'inside');
    }
  } finally { await s.close(); rmSync(tmp, { recursive: true, force: true }); }
});
