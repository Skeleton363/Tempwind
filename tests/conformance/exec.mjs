// One run of run-baseline.mjs (docs/design/wine-build.md, "Conformance baselines" and
// "Conformance runs (M5)"): a command in its own process tree, killed with the tree at the
// time limit, with its stdout and stderr collected.
import { spawn, spawnSync } from 'node:child_process';
import { createWriteStream } from 'node:fs';

/**
 * Bytes collected from a stream, in one buffer that doubles as it fills. A unit can write
 * millions of pieces of a few bytes (kernel32's sync test fails a check in a loop, and winetest
 * writes a line in several pieces); a Buffer kept per 'data' event costs hundreds of bytes per
 * piece, which grew the runner by gigabytes.
 */
class Bytes {
  buf = Buffer.allocUnsafe(64 * 1024);
  length = 0;

  push(d) {
    if (this.length + d.length > this.buf.length) {
      const bigger = Buffer.allocUnsafe(Math.max(2 * this.buf.length, this.length + d.length));
      this.buf.copy(bigger, 0, 0, this.length);
      this.buf = bigger;
    }
    d.copy(this.buf, this.length);
    this.length += d.length;
  }

  get bytes() { return this.buf.subarray(0, this.length); }
}

function killTree(child) {
  try {
    if (process.platform === 'win32') spawnSync('taskkill', ['/T', '/F', '/PID', String(child.pid)]);
    else process.kill(-child.pid, 'SIGKILL');
  } catch { /* already gone */ }
}

/**
 * Run a command with environment `env`; resolves {stdout, stderr, output (stdout then stderr),
 * exit, timedOut, seconds}. stderr also goes to `stderrFile` when one is given.
 */
export function exec(args, cwd, ms, stderrFile, env) {
  return new Promise((done) => {
    const t0 = performance.now();
    const [cmd, ...rest] = args;
    const child = spawn(cmd, rest, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
    const out = new Bytes();
    const err = new Bytes();
    const file = stderrFile ? createWriteStream(stderrFile) : null;
    child.stdout.on('data', (d) => out.push(d));
    child.stderr.on('data', (d) => { err.push(d); file?.write(d); });
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; killTree(child); }, ms);
    const finish = (exit) => {
      clearTimeout(timer);
      file?.end();
      // Leftover children of a finished unit would hold the pipes open; the tree is gone by now.
      done({
        stdout: out.bytes.toString('latin1'),
        stderr: err.bytes.toString('latin1'),
        output: Buffer.concat([out.bytes, err.bytes]).toString('latin1'),
        exit, timedOut, seconds: (performance.now() - t0) / 1000,
      });
    };
    child.on('error', (e) => { err.push(Buffer.from(String(e))); finish(null); });
    child.on('close', (code) => finish(code));
  });
}
