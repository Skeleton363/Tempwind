// The `boot` checks (docs/design/wine-unix.md, section 10): the Unix side
// boots to LdrInitializeThunk without running guest code. The harness is
// native/wine/tests/boot.c; the boot set comes from
// runtime/src/wine/boot-set.mjs.
// The boot set is section 8's: the prefix with its data files and install
// copies, the overlay and the program up front, and every file of
// boot-set.json's manifest marked lazy as a lazy node (the closure's PE
// files, rebased, its data files and the resource DLLs), whose short reads
// are ranged.
// Needs native/wine/build.sh's output in target/wine-unix (or TW_WINE_UNIX_DIR)
// and tests/wine/prepare.sh's target/wine (or TW_WINE_DIR): the PE tree, the
// install tree's data files, the prefix, boot-set.json, hello.exe and kuser.bin.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { STATE_RIP, STATE_GS_BASE } from '../../runtime/src/abi.mjs';
import { createUnixHost, DEFAULT_ENV } from '../../runtime/src/wine/unix-host.mjs';
import { unixDir, wineDir } from './harness-imports.mjs';
import { installBootSet, recordOpens, boot, parseBootSetManifest, OVERLAY_PATH, PE_DIR } from '../../runtime/src/wine/boot-set.mjs';
import { readPrefix, nodeReader, nodeRangeReader } from '../../runtime/src/wine/node-files.mjs';

const root = new URL('../../', import.meta.url);
const read = (rel) => readFileSync(new URL(rel, wineDir));

const PROGRAM = 'C:\\tempwind\\hello.exe';
/** Where the harness reads the KUSER oracle. */
const KUSER_PATH = '/tempwind-test/kuser.bin';

/** The boot set from target/wine (section 8): lazy nodes from boot-set.json. */
function bootSet() {
  const dir = fileURLToPath(wineDir);
  const prefix = readPrefix(dir);
  assert.equal(prefix.path, DEFAULT_ENV.WINEPREFIX);
  const json = JSON.parse(read('boot-set.json'));
  return {
    prefixPath: prefix.path, prefixFiles: prefix.files, prefixDirs: prefix.dirs, prefixLinks: prefix.links,
    prefixDataFiles: prefix.dataFiles, installFiles: prefix.installFiles,
    lazy: parseBootSetManifest(json).filter((f) => f.lazy),
    read: nodeReader(dir, json),
    readRange: nodeRangeReader(dir),
    programs: { [PROGRAM]: read('hello.exe') },
    overlay: readFileSync(new URL('native/wine/prefix/overlay.reg', root)),
  };
}

const SET = bootSet();

/** A fresh instance of NAME (test-boot or wine-unix) with the boot set in MEMFS. */
async function start(name) {
  const { default: factory } = await import(new URL(`${name}.mjs`, unixDir));
  const wasm = new WebAssembly.Module(readFileSync(new URL(`${name}.wasm`, unixDir)));
  const out = { stdout: '', stderr: '' };
  const dec = () => { const d = new TextDecoder(); return (b) => d.decode(b, { stream: true }); };
  const o = dec(), e = dec();
  const host = await createUnixHost({
    factory, wasm,
    stdout: (b) => { out.stdout += o(b); },
    stderr: (b) => { out.stderr += e(b); },
  });
  const loaded = installBootSet(host.FS, SET);
  host.FS.mkdirTree(KUSER_PATH.slice(0, KUSER_PATH.lastIndexOf('/')));
  host.FS.writeFile(KUSER_PATH, read('kuser.bin'));
  // The launch directory: the program's own (section 8).
  host.FS.chdir(`${DEFAULT_ENV.WINEPREFIX}/drive_c/tempwind`);
  return { host, out, loaded };
}

const CHECKS = ['rip_ldr_initialize_thunk', 'context_and_state', 'images_at_preferred_bases', 'apiset_map',
  'registry_values', 'nls_loaded', 'kuser', 'processor_environment', 'kuser_cpu', 'known_dlls'];

// The files of the boot set that the boot opens, in the order of their first
// open (section 10): NLS (init_environment, then the server's
// init_directories), the prefix's registry and the overlay (init_registry),
// from M5 the known DLLs (the wineboot skip's \KnownDlls, below; kernel32
// imports ntdll, so ntdll.dll's first open is there), the program
// (load_main_exe), and the API set schema (load_apiset_dll; load_ntdll opens
// ntdll.dll again). Besides these the boot opens only the prefix directory
// and the server's own directory and temporary mapping files under /tmp.
const P = DEFAULT_ENV.WINEPREFIX;
const BOOT_OPENS = [
  '/wine/share/wine/nls/locale.nls',
  '/wine/share/wine/nls/l_intl.nls',
  `${P}/system.reg`,
  `${P}/userdef.reg`,
  `${P}/user.reg`,
  OVERLAY_PATH,
  `${PE_DIR}/ntdll.dll`,
  `${P}/drive_c/tempwind/hello.exe`,
  `${PE_DIR}/apisetschema.dll`,
];
const SERVER_FILE = /^\/tmp\/\.wine-0\/server-[0-9a-f]+-[0-9a-f]+(\/tmpmap-[0-9a-f]+)?$/;

/**
 * The known DLLs' files (wine-unix.md, section 8, "\KnownDlls (M5)"): the
 * values of the prefix's KnownDLLs key (system.reg), then, transitively, the
 * imports of each whose file the boot set has, kept when the boot set has
 * the file (a name without one is skipped, L1040), as PE_DIR paths.
 */
function knownDllFiles() {
  const reg = new TextDecoder().decode(SET.prefixFiles['system.reg']);
  const body = reg.split('[System\\\\ControlSet001\\\\Control\\\\Session Manager\\\\KnownDLLs]')[1].split(/\r?\n\r?\n/)[0];
  const names = [...body.matchAll(/^"[^"]*"="([^"]*)"$/gm)].map((m) => m[1]);
  assert.ok(names.length >= 19, 'the KnownDLLs key has its values');
  const lazy = new Map(SET.lazy.map((f) => [f.path, f]));
  const list = [];
  const add = (n) => { if (!list.some((x) => x.toLowerCase() === n.toLowerCase())) list.push(n); };
  names.forEach(add);
  const files = [];
  for (let i = 0; i < list.length; i++) {
    const f = lazy.get(`${PE_DIR}/${list[i].toLowerCase()}`);
    if (!f) continue;
    files.push(f.path);
    imports(SET.read(f.source)).forEach(add);
  }
  return files;
}

/** The DLL names of a PE32+ file's import directory (PE/COFF, "The .idata Section"). */
function imports(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const pe = dv.getUint32(0x3c, true);
  const count = dv.getUint16(pe + 6, true);
  const secs = pe + 24 + dv.getUint16(pe + 20, true);
  const off = (rva) => {
    for (let i = 0; i < count; i++) {
      const s = secs + 40 * i, va = dv.getUint32(s + 12, true), size = dv.getUint32(s + 16, true);
      if (rva >= va && rva < va + size) return dv.getUint32(s + 20, true) + rva - va;
    }
    throw new Error(`rva 0x${rva.toString(16)} is in no section's raw data`);
  };
  let d = dv.getUint32(pe + 24 + 112 + 8, true); // DataDirectory[IMAGE_DIRECTORY_ENTRY_IMPORT]
  const names = [];
  for (; d && dv.getUint32(off(d) + 12, true); d += 20) {
    let p = off(dv.getUint32(off(d) + 12, true)), s = '';
    for (let c; (c = bytes[p]); p++) s += String.fromCharCode(c);
    if (s.length < 64) names.push(s);
  }
  return names;
}

test('boot: the harness checks pass, and the boot opens only its boot set', async () => {
  const { host, out, loaded } = await start('test-boot');
  const opens = recordOpens(host.FS);
  const ret = await host.call('tw_test_main');
  opens.stop();
  const lines = out.stdout.trim().split('\n');
  assert.deepEqual(lines.filter((l) => l.startsWith('not ok')), [], out.stdout + out.stderr);
  assert.deepEqual(lines.filter((l) => l.startsWith('ok ')).map((l) => l.slice(3)), CHECKS);
  assert.equal(lines.at(-1), `done ${CHECKS.length}/${CHECKS.length}`);
  assert.equal(ret, 0);

  const opened = [...new Set(opens.paths)].filter((p) => p !== KUSER_PATH); // the harness's oracle
  assert.deepEqual(opened.filter((p) => BOOT_OPENS.includes(p)), BOOT_OPENS);
  // The known DLLs' files are opened too, and each is in the boot set.
  const known = knownDllFiles();
  assert.ok(known.includes(`${PE_DIR}/kernel32.dll`) && known.includes(`${PE_DIR}/psapi.dll`) && known.includes(`${PE_DIR}/kernelbase.dll`));
  assert.deepEqual(opened.filter((p) => known.includes(p)).sort(), [...known].sort());
  // The system directories of the two machines the server reports are opened
  // to look the names up (\KnownDlls and \KnownDlls32; syswow64 holds no file).
  const sysdirs = [`${P}/drive_c/windows/system32`, `${P}/drive_c/windows/syswow64`];
  const others = opened.filter((p) => !BOOT_OPENS.includes(p) && !known.includes(p) && !sysdirs.includes(p) && p !== P && !SERVER_FILE.test(p));
  assert.deepEqual(others, [], `opened outside the boot set: ${others.join(', ')}`);
  // Making the sections reads them by block (ranged lazy reads): the boot
  // loads none of them whole but ntdll.dll, which it maps (load_ntdll).
  assert.deepEqual(known.filter((p) => loaded.paths.includes(p)), [`${PE_DIR}/ntdll.dll`]);
  assert.ok(loaded.blocks > 0);
});

// The real module, entered as the JS host enters it (section 8): argv from
// the raw malloc, boot through promising, the state block from tw_main_state.
test('boot: wine-unix stops at LdrInitializeThunk (measured)', async (t) => {
  const { host, out } = await start('wine-unix');
  const t0 = performance.now();
  const ret = await boot(host, [PROGRAM]);
  const ms = performance.now() - t0;
  assert.equal(ret, 0, out.stderr);
  const mem = () => new DataView(host.memory.buffer);
  const state = Number(host.raw.tw_main_state());
  // LdrInitializeThunk from ntdll's export table, at ntdll's preferred base
  // (the PE optional header's ImageBase).
  const dll = SET.read(SET.lazy.find((f) => f.path === `${PE_DIR}/ntdll.dll`).source);
  const file = new DataView(dll.buffer, dll.byteOffset, dll.byteLength);
  const base = Number(file.getBigUint64(file.getUint32(0x3c, true) + 0x18 + 0x18, true));
  assert.equal(mem().getBigUint64(state + STATE_RIP, true), BigInt(base + exportRva(mem(), base, 'LdrInitializeThunk')));
  assert.notEqual(mem().getBigUint64(state + STATE_GS_BASE, true), 0n); // GS base: the TEB
  const pages = host.memory.buffer.byteLength / 65536;
  t.diagnostic(`boot to LdrInitializeThunk: ${ms.toFixed(1)} ms; memory after boot: ${pages} pages of 64 KiB`);
});

/** A named export's RVA, read from an image in memory at base. */
function exportRva(mem, base, name) {
  const nt = base + mem.getUint32(base + 0x3c, true);
  const dir = base + mem.getUint32(nt + 0x18 + 0x70, true); // the export directory's RVA
  const count = mem.getUint32(dir + 0x18, true);
  const functions = base + mem.getUint32(dir + 0x1c, true);
  const names = base + mem.getUint32(dir + 0x20, true);
  const ordinals = base + mem.getUint32(dir + 0x24, true);
  for (let i = 0; i < count; i++) {
    let p = base + mem.getUint32(names + 4 * i, true), s = '';
    for (let c; (c = mem.getUint8(p)); p++) s += String.fromCharCode(c);
    if (s === name) return mem.getUint32(functions + 4 * mem.getUint16(ordinals + 2 * i, true), true);
  }
  throw new Error(`no export ${name}`);
}
