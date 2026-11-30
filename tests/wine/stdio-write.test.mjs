// run-wine.mjs's end of the guest's stdout (docs/design/wine-unix.md, section 8,
// "stdio, as FIFOs"; runtime/src/wine/sync-write.mjs). The guest writes while
// Node's event loop can't run, so the writes must not queue in the process:
// a writer waits while the pipe is full, as a native blocking write() does.
// A child Node process writes 32 MiB in 64 KiB pieces, each a fresh copy (as
// the stdio device's callback gets them), without returning to its event
// loop; this process doesn't read the pipe for the first 300 ms. The child
// then reports the ArrayBuffer memory it still holds after a full GC: the
// bytes must have left it, and they must all arrive, in order.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';

const MODULE = new URL('../../runtime/src/wine/sync-write.mjs', import.meta.url).href;
const PIECE = 64 * 1024;
const PIECES = 512; // 32 MiB
// What a child holds at most besides its own code: one piece and slack, far
// below the 32 MiB that a queue of the pieces would hold.
const HELD_LIMIT = 8 * 1024 * 1024;

const child = `
import { writeAllSync } from ${JSON.stringify(MODULE)};
for (let i = 0; i < ${PIECES}; i++) writeAllSync(1, new Uint8Array(${PIECE}).fill(i & 0xff));
globalThis.gc();
process.stderr.write(JSON.stringify(process.memoryUsage()) + '\\n');
`;

test('stdio: the guest\'s stdout waits for the reader instead of queuing in the process', async () => {
  const p = spawn(process.execPath, ['--expose-gc', '--input-type=module', '-e', child],
    { stdio: ['ignore', 'pipe', 'pipe'] });
  const chunks = [];
  let err = '';
  p.stderr.on('data', (d) => { err += d; });
  p.stdout.pause();
  p.stdout.on('data', (d) => chunks.push(d));
  setTimeout(() => p.stdout.resume(), 300);
  const code = await new Promise((resolve) => p.on('close', resolve));
  assert.equal(code, 0, err);
  const out = Buffer.concat(chunks);
  assert.equal(out.length, PIECE * PIECES);
  for (let i = 0; i < PIECES; i++) {
    const at = i * PIECE;
    assert.ok(out[at] === (i & 0xff) && out[at + PIECE - 1] === (i & 0xff), `piece ${i} out of order or damaged`);
  }
  const usage = JSON.parse(err.trim().split('\n').pop());
  assert.ok(usage.arrayBuffers < HELD_LIMIT, `the child still holds ${usage.arrayBuffers} bytes of buffers`);
});
