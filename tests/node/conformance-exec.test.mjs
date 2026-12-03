// run-baseline.mjs's exec() (tests/conformance/exec.mjs) holds a unit's output, which can be
// millions of tiny writes: kernel32's sync test fails a check in a loop, and winetest writes
// each line in pieces of about 11 bytes (include/wine/test.h, winetest_print_location). The
// runner must hold those bytes as bytes, not as one Buffer per 'data' event: that cost about
// 180 bytes per piece even after a GC, and grew the runner by gigabytes.
//
// A measuring process (--expose-gc) runs exec() on a writer that writes 200,000 pieces of
// 11 bytes, pacing them so they arrive as separate reads, and samples its own memory after a
// full GC every 50 ms: what exec() holds while the unit runs. The output must also come back
// byte for byte, stderr included, and in the stderr file.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const EXEC = new URL('../conformance/exec.mjs', import.meta.url).href;
const PIECES = 200_000;
const PIECE = 'sync.c:28: '; // 11 bytes
// The bytes are 2.2 MB, and exec() held 4.7-6.8 MB with its doubling buffer; with a Buffer per
// piece it held 36 MB (measured on this test). The limit is between, well clear of both.
const HELD_LIMIT = 16 * 1024 * 1024;

const writer = `
const fs = require('fs');
const piece = Buffer.from(${JSON.stringify(PIECE)});
for (let i = 0; i < ${PIECES}; i++) {
  fs.writeSync(1, piece);
  const t = process.hrtime.bigint(); while (process.hrtime.bigint() - t < 10000n);
}
fs.writeSync(2, 'the end\\n');
`;

const measure = (stderrFile) => `
import { exec } from ${JSON.stringify(EXEC)};
const held = () => { globalThis.gc(); const m = process.memoryUsage(); return m.heapUsed + m.arrayBuffers; };
const base = held();
let peak = 0;
const tick = setInterval(() => { peak = Math.max(peak, held() - base); }, 50);
const r = await exec([process.execPath, '-e', ${JSON.stringify(writer)}], process.cwd(), 60000,
  ${JSON.stringify(stderrFile)}, process.env);
clearInterval(tick);
process.stdout.write(JSON.stringify({ peak, exit: r.exit, timedOut: r.timedOut,
  stdoutLength: r.stdout.length, stdoutOk: r.stdout === ${JSON.stringify(PIECE)}.repeat(${PIECES}),
  stderr: r.stderr, outputOk: r.output === r.stdout + r.stderr }));
`;

test('exec: a unit\'s many tiny writes are held as bytes, and come back byte for byte', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wt-exec-'));
  const stderrFile = join(dir, 'unit.log');
  try {
    const p = spawn(process.execPath, ['--expose-gc', '--input-type=module', '-e', measure(stderrFile)],
      { stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    const code = await new Promise((resolve) => p.on('close', resolve));
    assert.equal(code, 0);
    const r = JSON.parse(out);
    assert.equal(r.exit, 0);
    assert.equal(r.timedOut, false);
    assert.equal(r.stdoutLength, PIECE.length * PIECES);
    assert.ok(r.stdoutOk, 'stdout differs from what was written');
    assert.equal(r.stderr, 'the end\n');
    assert.ok(r.outputOk, 'output is not stdout then stderr');
    assert.equal(readFileSync(stderrFile, 'latin1'), 'the end\n');
    assert.ok(r.peak < HELD_LIMIT, `exec() held ${r.peak} bytes while the unit ran`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
