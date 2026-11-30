// The JS host of a Wine process (docs/design/wine-unix.md, sections 8 and
// 12; abi.md v5, "Host entries of the Unix side"):
// - stdio as FIFOs: fstat reports S_IFIFO, not a tty;
// - a lazy boot-set node: stat before the first read, the whole file on it;
//   from M5 a short read is ranged, and a read of 4 KiB or more loads the
//   whole file, checked against the manifest's sha256;
// - the prefix's data files (M5), written up front;
// - the catalog: a hit links the AOT module and sets PAGE_CODE, a miss is a
//   counted fallback whose code tw_translate translates at run time;
//   tw_invalidate removes it again;
// - the exit code run-wine.mjs gives a Windows status, as native Wine does.
// The catalog checks boot wine-unix to the entry (BOOT_STOP_AT_ENTRY), where
// the program and ntdll are mapped. Needs target/wine-unix (TW_WINE_UNIX_DIR),
// target/wine prepared by tests/wine/prepare.sh (TW_WINE_DIR), and the
// run-time translator and floating-point helper (cargo build -p x64wasm-rt
// -p x64wasm-fp --release --target wasm32-unknown-unknown, or TW_RT_WASM and
// TW_FP_WASM).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { STATE_RIP, PAGE_CODE } from '../../runtime/src/abi.mjs';
import { createUnixHost, S_IFMT, S_IFIFO } from '../../runtime/src/wine/unix-host.mjs';
import { installBootSet, parseBootSetManifest, BOOT_STOP_AT_ENTRY, PE_DIR } from '../../runtime/src/wine/boot-set.mjs';
import { parseCatalog, matchCatalog } from '../../runtime/src/wine/aot-catalog.mjs';
import { loadWineInputs, wineDirs, nodeReader, nodeRangeReader } from '../../runtime/src/wine/node-files.mjs';
import { RANGE_BLOCK, RANGE_LIMIT } from '../../runtime/src/wine/lazy-node.mjs';
import { createWineProcess, unixExitCode } from '../../runtime/src/wine/wine-process.mjs';
import { RuntimeTranslator } from '../../runtime/src/rt.mjs';

const dirs = wineDirs();
const inputs = await loadWineInputs(dirs);
const HELLO = { name: 'hello.exe', bytes: new Uint8Array(readFileSync(join(dirs.wine, 'hello.exe'))) };
const NTDLL = '/wine/lib/wine/x86_64-windows/ntdll.dll';
const HELLO_PATH = '/home/runner/wine-prefix/drive_c/tempwind/hello.exe';

/** A fresh Unix-side instance of test-link, the smallest module, with stdout and stderr as bytes. */
async function smallHost() {
  const { default: factory } = await import(join(dirs.unix, 'test-link.mjs'));
  const wasm = new WebAssembly.Module(readFileSync(join(dirs.unix, 'test-link.wasm')));
  const out = [];
  const host = await createUnixHost({ factory, wasm, stdout: (b) => out.push(...b) });
  return { host, out };
}

// The FS calls the syscalls make (__syscall_stat64: FS.stat and FS.lstat;
// __syscall_openat: FS.open). POSIX resolves "name/" only to a directory;
// the server's open_fd relies on it (server/fd.c L1989-1990).
test('paths: a trailing slash after a file is ENOTDIR, after a directory it resolves', async () => {
  const { host } = await smallHost();
  const FS = host.FS;
  const ENOTDIR = 54; // Emscripten's (WASI's) errno value
  FS.mkdirTree('/t/dir');
  FS.writeFile('/t/file', 'x');
  FS.symlink('/t/file', '/t/link');
  FS.symlink('/t/dir', '/t/dirlink');
  assert.throws(() => FS.stat('/t/file/'), (e) => e.errno === ENOTDIR);
  assert.throws(() => FS.stat('/t/link/'), (e) => e.errno === ENOTDIR);
  assert.throws(() => FS.open('/t/file/', 0 /* O_RDONLY */), (e) => e.errno === ENOTDIR);
  assert.throws(() => FS.open('/t/file/', 0o101 /* O_WRONLY | O_CREAT */));
  assert.equal(FS.readFile('/t/file', { encoding: 'utf8' }), 'x', 'the file is unchanged');
  assert.ok(FS.isDir(FS.stat('/t/dir/').mode));
  assert.ok(FS.isDir(FS.stat('/t/dirlink/').mode));
  assert.ok(FS.isFile(FS.stat('/t/file').mode));
  assert.ok(FS.isDir(FS.stat('/').mode));
  FS.close(FS.open('/t/dir/', 0));
});

test('stdio: fds 0-2 are FIFOs, not ttys, and writes still reach the host', async () => {
  const { host, out } = await smallHost();
  for (const fd of [0, 1, 2]) {
    const stream = host.FS.getStream(fd);
    assert.equal(host.FS.fstat(fd).mode & S_IFMT, S_IFIFO, `fd ${fd}`);
    assert.ok(!stream.tty, `fd ${fd} is a tty`); // isatty: ioctl TCGETS fails with ENOTTY without stream.tty
    assert.throws(() => host.FS.llseek(stream, 0, 0), (e) => e.errno === 70, `fd ${fd} seeks`); // ESPIPE
  }
  host.FS.write(host.FS.getStream(1), new TextEncoder().encode('pipe\n'), 0, 5);
  assert.equal(new TextDecoder().decode(new Uint8Array(out)), 'pipe\n');
});

test('lazy node: stat and seek give the manifest\'s size before the first read, which loads the whole file once', async () => {
  const { host } = await smallHost();
  const bytes = new TextEncoder().encode('lazy file contents\n');
  const reads = [];
  const loaded = installBootSet(host.FS, {
    prefixPath: '/p', prefixFiles: {}, prefixDirs: [], prefixLinks: [], programs: {}, overlay: new Uint8Array(0),
    lazy: [{ path: '/wine/x/a.dll', size: bytes.length, source: 'pe/a.dll' }, { path: '/wine/x/bad', size: 3, source: 'bad' }],
    read: (source) => { reads.push(source); return source === 'bad' ? new Uint8Array(4) : bytes; },
  });
  const st = host.FS.stat('/wine/x/a.dll');
  assert.equal(st.size, bytes.length);
  assert.equal(st.mode & S_IFMT, 0o100000); // a regular file
  const stream = host.FS.open('/wine/x/a.dll', 0);
  assert.equal(host.FS.llseek(stream, 0, 2), bytes.length); // SEEK_END
  assert.deepEqual(reads, []);
  assert.deepEqual(loaded, { files: 0, bytes: 0, paths: [], blocks: 0, blockBytes: 0 });
  const buf = new Uint8Array(4);
  // Without set.readRange even a short read loads the whole file.
  assert.equal(host.FS.read(stream, buf, 0, 4, 5), 4);
  assert.equal(new TextDecoder().decode(buf), 'file');
  host.FS.close(stream);
  assert.deepEqual(host.FS.readFile('/wine/x/a.dll'), bytes);
  assert.deepEqual(reads, ['pe/a.dll']);
  assert.deepEqual(loaded, { files: 1, bytes: bytes.length, paths: ['/wine/x/a.dll'], blocks: 0, blockBytes: 0 });
  // A file whose bytes don't match the manifest's size stops loudly.
  assert.throws(() => host.FS.readFile('/wine/x/bad'), /4 bytes, the boot-set manifest says 3/);
});

// Ranged reads (wine-unix.md, section 8, "Lazy nodes", M5): creating the
// \KnownDlls sections reads a few hundred bytes of each known DLL.
test('lazy node: a short read loads only its blocks; a read of 4 KiB or more loads the whole file and checks its sha256', async () => {
  const { host } = await smallHost();
  const dir = mkdtempSync(join(tmpdir(), 'lazy-range-'));
  try {
    const size = 3 * RANGE_BLOCK + 3392; // the last block is short
    const bytes = new Uint8Array(size).map((_, i) => (i * 7 + (i >> 8)) & 0xff);
    mkdirSync(join(dir, 'pe'));
    writeFileSync(join(dir, 'pe/a.dll'), bytes);
    writeFileSync(join(dir, 'pe/b.dll'), bytes);
    const manifest = { files: [
      { source: 'pe/a.dll', sha256: createHash('sha256').update(bytes).digest('hex') },
      { source: 'pe/b.dll', sha256: '0'.repeat(64) }, // not b.dll's: its whole load fails
    ] };
    const ranges = [];
    const ranged = nodeRangeReader(dir);
    const loaded = installBootSet(host.FS, {
      prefixPath: '/p', prefixFiles: {}, prefixDirs: [], prefixLinks: [], programs: {}, overlay: new Uint8Array(0),
      lazy: [{ path: '/wine/x/a.dll', size, source: 'pe/a.dll' }, { path: '/wine/x/b.dll', size, source: 'pe/b.dll' }],
      read: nodeReader(dir, manifest),
      readRange: (source, offset, length) => { ranges.push([source, offset, length]); return ranged(source, offset, length); },
    });
    const a = host.FS.open('/wine/x/a.dll', 0);
    const read = (stream, at, n) => {
      const buf = new Uint8Array(n);
      const got = host.FS.read(stream, buf, 0, n, at);
      return buf.subarray(0, got);
    };
    // A short read inside one block reads that block only.
    assert.deepEqual(read(a, RANGE_BLOCK + 100, 200), bytes.subarray(RANGE_BLOCK + 100, RANGE_BLOCK + 300));
    assert.deepEqual(ranges, [['pe/a.dll', RANGE_BLOCK, RANGE_BLOCK]]);
    // One across a block boundary reads the block it lacks; a block is read once.
    assert.deepEqual(read(a, RANGE_BLOCK - 50, 100), bytes.subarray(RANGE_BLOCK - 50, RANGE_BLOCK + 50));
    assert.deepEqual(read(a, RANGE_BLOCK + 1000, 8), bytes.subarray(RANGE_BLOCK + 1000, RANGE_BLOCK + 1008));
    assert.deepEqual(ranges.slice(1), [['pe/a.dll', 0, RANGE_BLOCK]]);
    // The last block is as long as the file's rest; a read past the end reads nothing.
    assert.deepEqual(read(a, size - 10, 100), bytes.subarray(size - 10));
    assert.deepEqual(ranges.slice(2), [['pe/a.dll', 3 * RANGE_BLOCK, 3392]]);
    assert.equal(read(a, size + 5, 10).length, 0);
    assert.equal(ranges.length, 3);
    assert.deepEqual(loaded, { files: 0, bytes: 0, paths: [], blocks: 3, blockBytes: 2 * RANGE_BLOCK + 3392 });
    // A block isn't checked against the manifest's sha256: b.dll's short read works.
    const b = host.FS.open('/wine/x/b.dll', 0);
    assert.deepEqual(read(b, 2, 2), bytes.subarray(2, 4));
    // A read of RANGE_LIMIT bytes loads the whole file, checked: b.dll's sha256 differs.
    assert.throws(() => read(b, 0, RANGE_LIMIT), /sha256 differs from boot-set\.json's/);
    // a.dll's whole load passes the check; then reads come from the file, with no more blocks.
    assert.deepEqual(read(a, 10, RANGE_LIMIT), bytes.subarray(10, 10 + RANGE_LIMIT));
    assert.deepEqual(loaded.paths, ['/wine/x/a.dll']);
    assert.equal(loaded.files, 1);
    assert.equal(loaded.bytes, size);
    assert.deepEqual(read(a, 2 * RANGE_BLOCK + 1, 3), bytes.subarray(2 * RANGE_BLOCK + 1, 2 * RANGE_BLOCK + 4));
    assert.equal(ranges.length, 4); // b.dll's one block
    host.FS.close(a);
    host.FS.close(b);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('lazy node: a source that sends the whole file for a block (a 200 reply) loads it', async () => {
  const { host } = await smallHost();
  const bytes = new TextEncoder().encode('the whole file');
  const loaded = installBootSet(host.FS, {
    prefixPath: '/p', prefixFiles: {}, prefixDirs: [], prefixLinks: [], programs: {}, overlay: new Uint8Array(0),
    lazy: [{ path: '/wine/x/w.dll', size: bytes.length, source: 'w' }],
    read: () => assert.fail('the whole load came with the block'),
    readRange: () => ({ bytes, whole: true }),
  });
  const s = host.FS.open('/wine/x/w.dll', 0);
  const buf = new Uint8Array(5);
  assert.equal(host.FS.read(s, buf, 0, 5, 4), 5);
  assert.equal(new TextDecoder().decode(buf), 'whole');
  host.FS.close(s);
  assert.deepEqual(loaded, { files: 1, bytes: bytes.length, paths: ['/wine/x/w.dll'], blocks: 0, blockBytes: 0 });
  assert.deepEqual(host.FS.readFile('/wine/x/w.dll'), bytes);
});

test('install copies: drive_c\'s copies of closure PE files are symlinks to the PE dir\'s lazy nodes', async () => {
  const { host } = await smallHost();
  const reads = [];
  const prefixPath = inputs.prefix.path.replace(/\/+$/, '');
  const lazy = parseBootSetManifest(inputs.manifest).filter((f) => f.lazy);
  installBootSet(host.FS, {
    prefixPath, prefixFiles: inputs.prefix.files, prefixDirs: inputs.prefix.dirs, prefixLinks: inputs.prefix.links,
    installFiles: inputs.prefix.installFiles, programs: {}, overlay: new Uint8Array(0),
    lazy, read: (source) => { reads.push(source); return inputs.read(source); },
  });
  // Where the links are (wine-unix.md, section 8, "the install copies"): the
  // counts of wine-4c6ec0d's prefix and closure, and from M5 system32's
  // tzres.dll, a resource DLL (wine-build.md, "Resource DLLs (M5)").
  const drive = `${prefixPath}/drive_c/`;
  const byDir = {};
  const walk = (dir) => {
    for (const name of host.FS.readdir(dir)) {
      if (name === '.' || name === '..') continue;
      const p = `${dir}/${name}`;
      const st = host.FS.lstat(p);
      if (host.FS.isLink(st.mode)) {
        const target = host.FS.readlink(p);
        assert.equal(target, `${PE_DIR}/${name}`, p);
        const rel = dir.slice(drive.length);
        const key = rel.startsWith('windows/winsxs') ? 'windows/winsxs' : rel;
        byDir[key] = (byDir[key] ?? 0) + 1;
      } else if (host.FS.isDir(st.mode)) walk(p);
    }
  };
  walk(drive.slice(0, -1));
  assert.deepEqual(byDir, { 'windows/system32': 67, 'windows/system32/drivers': 8, windows: 1, 'windows/winsxs': 3 });
  assert.equal(host.FS.readlink(`${drive}windows/system32/tzres.dll`), `${PE_DIR}/tzres.dll`);
  // kernel32.dll's link reaches the PE dir's node: a stat before its first read, and the path an fd gets.
  const k32 = `${drive}windows/system32/kernel32.dll`;
  const node = lazy.find((f) => f.path === `${PE_DIR}/kernel32.dll`);
  assert.equal(host.FS.stat(k32).size, node.size);
  const stream = host.FS.open(k32, 0);
  assert.equal(stream.path, node.path); // tw_image_mapped's catalog path
  host.FS.close(stream);
  assert.deepEqual(reads, []);
});

test('catalog: a module matches by path, sha256 and base only', () => {
  const sha = 'a'.repeat(64);
  const cat = parseCatalog({ schema: 1, options: ['--shared', '--null-check', '--store-check'],
    modules: [{ path: '/wine/a.dll', sha256: sha, base: '0x180000000', wasm: 'a.dll.wasm', plan: 'a.dll.plan.json' }] });
  assert.equal(matchCatalog(cat, '/wine/a.dll', sha, 0x1_8000_0000n).entry.wasm, 'a.dll.wasm');
  assert.match(matchCatalog(cat, '/wine/b.dll', sha, 0x1_8000_0000n).reason, /not in the catalog/);
  assert.match(matchCatalog(cat, '/wine/a.dll', 'b'.repeat(64), 0x1_8000_0000n).reason, /sha256/);
  assert.match(matchCatalog(cat, '/wine/a.dll', null, 0x1_8000_0000n).reason, /sha256 is unknown/);
  assert.match(matchCatalog(cat, '/wine/a.dll', sha, 0x1_7000_0000n).reason, /mapped at 0x170000000, translated at 0x180000000/);
  assert.throws(() => parseCatalog({ schema: 1, options: ['--shared'], modules: [] }), /--null-check/);
  // A data entry (a resource DLL, M5) matches the same way and has nothing to link.
  const data = parseCatalog({ schema: 1, options: ['--shared', '--null-check', '--store-check'],
    modules: [{ path: '/wine/t.dll', sha256: sha, base: '0x180000000', data: true }] });
  const hit = matchCatalog(data, '/wine/t.dll', sha, 0x1_8000_0000n).entry;
  assert.equal(hit.data, true);
  assert.equal(hit.wasm, undefined);
  assert.match(matchCatalog(data, '/wine/t.dll', 'b'.repeat(64), 0x1_8000_0000n).reason, /sha256/);
  assert.throws(() => parseCatalog({ schema: 1, options: ['--shared', '--null-check', '--store-check'],
    modules: [{ path: '/wine/t.dll', sha256: sha, base: '0x180000000', data: true, wasm: 't.wasm' }] }), /a data entry has no wasm or plan/);
});

test('the prefix\'s data files are written up front at their paths; the .nls copies and PE files are not', async () => {
  const { host } = await smallHost();
  const prefixPath = inputs.prefix.path.replace(/\/+$/, '');
  const data = inputs.prefix.dataFiles;
  // Today's prefix (wine-unix.md, section 8, "the prefix's data files").
  assert.equal(Object.keys(data).length, 28);
  assert.ok(Object.keys(data).every((p) => p.startsWith('drive_c/') && !/\.nls$/i.test(p)));
  installBootSet(host.FS, {
    prefixPath, prefixFiles: inputs.prefix.files, prefixDirs: inputs.prefix.dirs, prefixLinks: inputs.prefix.links,
    prefixDataFiles: data, installFiles: inputs.prefix.installFiles, programs: {}, overlay: new Uint8Array(0),
    lazy: parseBootSetManifest(inputs.manifest).filter((f) => f.lazy), read: inputs.read,
  });
  for (const ini of ['drive_c/windows/win.ini', 'drive_c/windows/system.ini']) {
    assert.deepEqual(host.FS.readFile(`${prefixPath}/${ini}`), new Uint8Array(data[ini]));
  }
  assert.throws(() => host.FS.stat(`${prefixPath}/drive_c/windows/system32/l_intl.nls`), { name: 'ErrnoError', errno: 44 }); // ENOENT
});

/** A wine-unix process booted to the entry with `catalog`; its stderr as text. */
async function bootToEntry(catalog) {
  let stderr = '';
  const dec = new TextDecoder();
  const proc = await createWineProcess({ ...inputs, catalog, program: HELLO, stderr: (b) => { stderr += dec.decode(b, { stream: true }); } });
  assert.equal(await proc.run(BOOT_STOP_AT_ENTRY), 0, stderr);
  return { proc, stderr: () => stderr };
}

const pageCode = (proc, addr) => new Uint8Array(proc.memory.buffer)[Number(proc.linker.pageFlagsAddr + (addr >> 12n))] & PAGE_CODE;

test('catalog hit: the program and ntdll, mapped by the boot, are linked from the catalog with PAGE_CODE on their code', async () => {
  const { proc } = await bootToEntry(inputs.catalog);
  const { stats } = proc;
  assert.deepEqual(stats.aot.map((a) => a.path), [HELLO_PATH, NTDLL]);
  assert.deepEqual(stats.imageFallbacks, []);
  assert.deepEqual(stats.translations, []);
  const rip = new DataView(proc.memory.buffer).getBigUint64(Number(proc.host.raw.tw_main_state()) + STATE_RIP, true);
  assert.notEqual(proc.linker.lookup(rip), null, 'LdrInitializeThunk has a block');
  assert.equal(pageCode(proc, rip), PAGE_CODE);
  assert.equal(pageCode(proc, 0x1_7000_0000n), 0, 'ntdll\'s headers are not code');
  assert.ok(stats.lazy.files >= 2 && stats.lazy.bytes > 0, 'the lazy nodes loaded ntdll and the NLS files');
});

test('catalog fallback: an image whose base differs is counted, tw_translate translates its code at run time, and tw_invalidate removes it', async () => {
  const json = structuredClone(inputs.catalog);
  const nt = json.modules.find((m) => m.path === NTDLL);
  nt.base = '0x' + (BigInt(nt.base) + 0x1_0000n).toString(16);
  const { proc, stderr } = await bootToEntry(json);
  const { stats, linker } = proc;
  assert.deepEqual(stats.aot.map((a) => a.path), [HELLO_PATH]);
  assert.equal(stats.imageFallbacks.length, 1);
  assert.equal(stats.imageFallbacks[0].path, NTDLL);
  assert.match(stats.imageFallbacks[0].reason, /mapped at 0x170000000, translated at 0x170010000/);
  const rip = new DataView(proc.memory.buffer).getBigUint64(Number(proc.host.raw.tw_main_state()) + STATE_RIP, true);
  assert.equal(linker.lookup(rip), null);

  // The run loop's EXIT_LEFT_CODE: ntdll's .text is the executable view.
  const plan = JSON.parse(readFileSync(join(dirs.wine, 'catalog', nt.plan), 'utf8'));
  const text = plan.sections.find((s) => s.name === '.text');
  const base = BigInt(text.va), size = (BigInt(text.virtualSize) + 0xfffn) & ~0xfffn;
  assert.equal(proc.imports.tw_translate(rip, base, size), 0, stderr());
  assert.equal(stats.translations.length, 1);
  assert.notEqual(linker.lookup(rip), null);
  assert.equal(pageCode(proc, base), PAGE_CODE);
  // A rip outside any code it can translate fails with the loud line, not an exception.
  assert.equal(proc.imports.tw_translate(rip, rip, 1n), 1);
  assert.match(stderr(), /tempwind: translate: 0x170[0-9a-f]+ /);

  proc.imports.tw_invalidate(base + 0x10n, 1n);
  assert.equal(stats.invalidated, 1);
  assert.equal(linker.lookup(rip), null);
  assert.equal(pageCode(proc, base), 0);
  assert.equal(pageCode(proc, size - 1n + base), 0);
  // The program's module is elsewhere and stays.
  assert.equal(pageCode(proc, 0x1_4000_1000n), PAGE_CODE);
});

// wine-unix.md section 12: a translation with no block at rip fails without
// linking its module or marking its pages (M4's known issue). The run-time
// translator always gives the entry a block, so the test makes one that
// doesn't: the translator, asked for rip, translates from the view's start.
test('tw_translate: a translation with no block at rip links nothing and marks no page', async () => {
  const json = structuredClone(inputs.catalog);
  const nt = json.modules.find((m) => m.path === NTDLL);
  nt.base = '0x' + (BigInt(nt.base) + 0x1_0000n).toString(16);
  const { proc, stderr } = await bootToEntry(json);
  const { stats, linker, table } = proc;
  const rip = new DataView(proc.memory.buffer).getBigUint64(Number(proc.host.raw.tw_main_state()) + STATE_RIP, true);
  const plan = JSON.parse(readFileSync(join(dirs.wine, 'catalog', nt.plan), 'utf8'));
  const text = plan.sections.find((s) => s.name === '.text');
  const base = BigInt(text.va), size = (BigInt(text.virtualSize) + 0xfffn) & ~0xfffn;
  const slots = linker.sortedKeys().length, slotsUsed = table.length;

  const translate = RuntimeTranslator.prototype.translate;
  RuntimeTranslator.prototype.translate = function (req) { return translate.call(this, { ...req, entry: req.codeBase }); };
  try {
    assert.equal(proc.imports.tw_translate(rip, base, size), 1, stderr());
  } finally {
    RuntimeTranslator.prototype.translate = translate;
  }
  assert.match(stderr(), /tempwind: translate: 0x170[0-9a-f]+ the translation has no block for it/);
  assert.deepEqual(stats.translations, []);
  assert.equal(table.length, slotsUsed, 'no module instantiated into env.table');
  assert.equal(linker.sortedKeys().length, slots, 'no block inserted');
  assert.equal(linker.lookup(base), null);
  assert.equal(pageCode(proc, base), 0);
  assert.equal(pageCode(proc, rip), 0);

  // The real translation then links as usual.
  assert.equal(proc.imports.tw_translate(rip, base, size), 0, stderr());
  assert.notEqual(linker.lookup(rip), null);
  assert.equal(pageCode(proc, rip), PAGE_CODE);
});

// The exit code of native Wine's process for a Windows status:
// get_unix_exit_code (dlls/ntdll/unix/thread.c L89-94) turns a nonzero status
// with a zero low byte into 1, and _exit keeps the low 8 bits.
test('unixExitCode: a Windows status gives native Wine\'s exit code', () => {
  for (const [status, code] of [[0, 0], [0x25, 0x25], [0x100, 1], [0xc0000135, 0x35], [0xc0000100, 1]]) {
    assert.equal(unixExitCode(status), code, `status 0x${status.toString(16)}`);
  }
});
