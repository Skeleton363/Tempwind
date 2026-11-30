#!/usr/bin/env node
// The AOT catalog and the boot-set manifest of a Wine process
// (docs/design/wine-build.md, "Packaging for the Unix side").
//
//   node tests/wine/catalog.mjs [--all] [--tests] [--dir target/wine] [--cli target/release/x64wasm] [--jobs N]
//   node tests/wine/catalog.mjs --check [--all] [--tests] [--dir target/wine]
//
// Build: runs `translate-pe FILE --shared --null-check --store-check` per PE
// file of target/wine (or --dir, or TW_WINE_DIR): the closure's lib/ files
// (from rebased/ where they moved), except apisetschema.dll, plus the test
// programs. Writes catalog/catalog.json, catalog/<file>.wasm and
// catalog/<file>.plan.json, and boot-set.json. By default the catalog holds the
// modules the test programs load (closure.json's "roots"); --all holds the
// whole closure. Needs closure.json, rebased/ (pe-rebase) and the programs.
// The resource DLLs (RESOURCE_DLLS; wine-build.md, "Resource DLLs (M5)"),
// which the closure misses, join the boot set as lazy files from pe/,
// unchanged, and the catalog as data entries; each must be data only.
//
// --check: compiles every module catalog.json lists with the synchronous
// `new WebAssembly.Module` (the translation gate); a failure names the file.
// With --all it also fails if the catalog lacks a closure file or a resource
// DLL's data entry. It also fails when a data entry differs from its file or
// the file has code, and when prefix.json is missing or differs from a fresh
// walk of wine-prefix/.
//
// prefix.json: the prefix as made, listed for the browser host, which can't
// walk wine-prefix/ (wine-build.md, "Layout under target/wine"). Written next
// to boot-set.json by the build.
import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpus } from 'node:os';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';
import { readPrefix } from '../../runtime/src/wine/node-files.mjs';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';

export const PROGRAMS = ['hello.exe', 'l2_int.exe', 'l2_crt.exe', 'l2_float.exe', 'basic.exe', 'l2_threads.exe', 'l2_suspend.exe', 'l2_seh.exe', '7zz.exe', 'coremark.exe'];
/** The conformance test executables of the wine.lock release, under pe/tests/ (`--tests`; wine-build.md, "Conformance runs (M5)"). */
export const TEST_EXES = ['kernel32_test.exe', 'ntdll_test.exe'];
/**
 * PE files kernelbase loads only as data, outside the closure (wine-build.md, "Resource DLLs (M5)"):
 * lazy files of the boot set from pe/, unrebased, with a data entry in the catalog.
 */
export const RESOURCE_DLLS = ['tzres.dll'];
export const OPTIONS = ['--shared', '--null-check', '--store-check'];
const MEMFS_LIB = '/wine/lib/wine/x86_64-windows';
const MEMFS_DATA = '/wine/share/wine';
const SKIP = new Set(['apisetschema.dll']);
/** IMAGE_SCN_CNT_CODE and IMAGE_SCN_MEM_EXECUTE (PE/COFF, "Section Flags"). */
const SCN_CODE = 0x00000020 | 0x20000000;

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const hex = (n) => '0x' + n.toString(16);

/** ImageBase of a PE32+ file. */
export function imageBase(bytes, name) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const pe = dv.getUint32(0x3c, true);
  if (bytes[0] !== 0x4d || bytes[1] !== 0x5a || dv.getUint32(pe, true) !== 0x4550) throw new Error(`${name}: not a PE file`);
  return dv.getBigUint64(pe + 24 + 24, true);
}

/** The sections of a PE file that hold code or are executable, by name (empty: data only). */
export function codeSections(bytes, name) {
  imageBase(bytes, name);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const pe = dv.getUint32(0x3c, true);
  const count = dv.getUint16(pe + 6, true);
  let sec = pe + 24 + dv.getUint16(pe + 20, true);
  const code = [];
  for (let i = 0; i < count; i++, sec += 40) {
    if (dv.getUint32(sec + 36, true) & SCN_CODE) code.push(new TextDecoder().decode(bytes.subarray(sec, sec + 8)).replace(/\0+$/, ''));
  }
  return code;
}

function parseArgs(argv) {
  const a = { all: false, tests: false, check: false, dir: process.env.TW_WINE_DIR ?? 'target/wine', cli: 'target/release/x64wasm', jobs: Math.max(1, cpus().length) };
  for (let i = 0; i < argv.length; i++) {
    switch (argv[i]) {
      case '--all': a.all = true; break;
      case '--tests': a.tests = true; break;
      case '--check': a.check = true; break;
      case '--dir': a.dir = argv[++i]; break;
      case '--cli': a.cli = argv[++i]; break;
      case '--jobs': a.jobs = Number(argv[++i]); break;
      default: throw new Error(`usage: catalog.mjs [--all] [--tests] [--check] [--dir DIR] [--cli PATH] [--jobs N] (got ${argv[i]})`);
    }
  }
  a.dir = resolve(a.dir);
  a.cli = resolve(a.cli);
  return a;
}

const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'));

/** The catalog's entries and the boot set's files, from target/wine. */
export function plan(dir, all, tests = false) {
  const closure = readJson(join(dir, 'closure.json'));
  const rebasedPath = join(dir, 'rebased/rebase.json');
  const rebased = new Map((existsSync(rebasedPath) ? readJson(rebasedPath).modules : []).map((m) => [m.path, m]));
  const prefixPath = readFileSync(join(dir, 'wine-prefix.path'), 'utf8').trim().replace(/\/+$/, '');
  const lib = closure.modules.filter((m) => m.path.startsWith('lib/') && !SKIP.has(m.name));
  const wanted = all ? lib : lib.filter((m) => m.roots.some((r) => PROGRAMS.includes(r)));
  if (!all && wanted.length === 0) throw new Error('closure.json: no lib/ module is loaded by the test programs; are hello.exe and the L2 programs among its roots?');
  const files = [];
  for (const m of wanted) {
    const mv = rebased.get(m.path);
    files.push({ name: m.name, memfs: `/wine/${m.path}`, source: mv ? `rebased/${m.path}` : `pe/${m.path}`, base: mv ? BigInt(mv.base) : BigInt(m.base) });
  }
  for (const p of PROGRAMS) files.push({ name: p, memfs: `${prefixPath}/drive_c/tempwind/${p}`, source: p, base: null });
  // --tests: the conformance exes, translated like a program (the `lib/` filter above drops pe/tests/).
  const testExes = tests ? TEST_EXES : [];
  for (const p of testExes) files.push({ name: p, memfs: `${prefixPath}/drive_c/tempwind/${p}`, source: `pe/tests/${p}`, base: null });
  // Everything the closure lists in lib/ goes into the boot set, translated or not.
  const bootPe = lib.concat(closure.modules.filter((m) => SKIP.has(m.name))).map((m) => {
    const mv = rebased.get(m.path);
    return { path: `/wine/${m.path}`, source: mv ? `rebased/${m.path}` : `pe/${m.path}`, lazy: true };
  });
  const bootData = closure.data_files.map((f) => ({ path: `/wine/${f}`, source: `native/opt/wine-11.0/${f}`, lazy: true }));
  const bootPrograms = PROGRAMS.map((p) => ({ path: `${prefixPath}/drive_c/tempwind/${p}`, source: p, lazy: false }));
  // The test exes are lazy: run-wine.mjs writes the one it runs, and no other process needs the other.
  const bootTests = testExes.map((p) => ({ path: `${prefixPath}/drive_c/tempwind/${p}`, source: `pe/tests/${p}`, lazy: true }));
  // The resource DLLs: from the release's pe/ tree, unchanged, lazy, with a data entry each.
  const resources = resourceFiles();
  const bootResources = resources.map((r) => ({ path: r.memfs, source: r.source, lazy: true }));
  return { closure, files, lib, resources, boot: [...bootPe, ...bootResources, ...bootData, ...bootPrograms, ...bootTests] };
}

/** The resource DLLs: their MEMFS paths in the PE dir and their sources in the release's pe/ tree. */
export function resourceFiles() {
  return RESOURCE_DLLS.map((name) => ({ name, memfs: `${MEMFS_LIB}/${name}`, source: `pe/lib/wine/x86_64-windows/${name}` }));
}

/** A resource DLL's data entry: its path, sha256 and own base; fails if the file has code. */
export function dataEntry(dir, r) {
  const bytes = readFileSync(join(dir, r.source));
  const code = codeSections(bytes, r.name);
  if (code.length) throw new Error(`${r.name}: a resource DLL must be data only, but has code in ${code.join(', ')}`);
  return { path: r.memfs, sha256: sha256(bytes), base: hex(imageBase(bytes, r.name)), data: true };
}

function translate(cli, dir, entry, outDir) {
  const tmp = mkdtempSync(join(outDir, '.tmp-'));
  const src = join(dir, entry.source);
  return new Promise((ok, fail) => {
    const p = spawn(cli, ['translate-pe', src, '--out-dir', tmp, ...OPTIONS], { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    p.stderr.on('data', (d) => { err += d; });
    p.on('error', fail);
    p.on('close', (code) => {
      try {
        if (code !== 0) throw new Error(`${entry.name}: translate-pe exited ${code}: ${err.split('\n').filter((l) => l.trim()).slice(0, 2).join(' | ')}`);
        const stem = entry.name.replace(/\.[^.]*$/, '');
        renameSync(join(tmp, `${stem}.wasm`), join(outDir, `${entry.name}.wasm`));
        renameSync(join(tmp, `${stem}.plan.json`), join(outDir, `${entry.name}.plan.json`));
        ok();
      } catch (e) { fail(e); } finally { rmSync(tmp, { recursive: true, force: true }); }
    });
  });
}

async function pool(items, jobs, fn) {
  let next = 0;
  const run = async () => { while (next < items.length) await fn(items[next++]); };
  await Promise.all(Array.from({ length: Math.min(jobs, items.length) }, run));
}

async function build(a) {
  const { dir } = a;
  const { closure, files, resources, boot } = plan(dir, a.all, a.tests);
  for (const f of [...files, ...resources]) if (!existsSync(join(dir, f.source))) throw new Error(`${f.name}: ${f.source} is missing in ${dir} (run tests/wine/prepare.sh)`);
  const dataEntries = resources.map((r) => dataEntry(dir, r));
  if (!existsSync(a.cli)) throw new Error(`${a.cli} is missing (cargo build --release -p x64wasm-cli)`);
  const cliSha = sha256(readFileSync(a.cli));
  let translator = 'unknown';
  try { translator = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(); } catch { /* not a checkout */ }
  const outDir = join(dir, 'catalog');
  mkdirSync(outDir, { recursive: true });
  const modules = [];
  let translated = 0;
  const failures = [];
  await pool(files, a.jobs, async (f) => {
    try {
    const bytes = readFileSync(join(dir, f.source));
    const fileSha = sha256(bytes);
    f.sha256 = fileSha;
    f.base ??= imageBase(bytes, f.name);
    // The translation is reused when the file, the options and the translator binary are the same.
    const key = sha256(`${fileSha} ${cliSha} ${OPTIONS.join(' ')}`);
    const keyPath = join(outDir, `${f.name}.key`);
    const wasm = join(outDir, `${f.name}.wasm`);
    const fresh = existsSync(keyPath) && readFileSync(keyPath, 'utf8') === key && existsSync(wasm) && existsSync(join(outDir, `${f.name}.plan.json`));
    if (!fresh) {
      rmSync(keyPath, { force: true });
      await translate(a.cli, dir, f, outDir);
      writeFileSync(keyPath, key);
      translated++;
    }
    f.wasm_bytes = statSync(wasm).size;
    } catch (e) { failures.push(e.message); }
  });
  if (failures.length) {
    console.error(`catalog: ${failures.length} file(s) failed to translate:\n  ${failures.sort().join('\n  ')}`);
    process.exit(1);
  }
  for (const f of files) {
    modules.push({ path: f.memfs, sha256: f.sha256, base: hex(f.base), wasm: `${f.name}.wasm`, plan: `${f.name}.plan.json`, wasm_bytes: f.wasm_bytes });
  }
  modules.push(...dataEntries);
  modules.sort((x, y) => (x.path < y.path ? -1 : 1));
  writeFileSync(join(outDir, 'catalog.json'), JSON.stringify({ schema: 1, wine: closure.wine, translator, options: OPTIONS, modules }, null, 2) + '\n');
  // The boot-set manifest: the PE files and data files the host loads lazily, and the programs.
  const entries = boot.map((b) => {
    const bytes = readFileSync(join(dir, b.source));
    return { path: b.path, source: b.source, size: bytes.length, sha256: sha256(bytes), lazy: b.lazy };
  }).sort((x, y) => (x.path < y.path ? -1 : 1));
  writeFileSync(join(dir, 'boot-set.json'), JSON.stringify({ schema: 1, wine: closure.wine, files: entries }, null, 2) + '\n');
  writeFileSync(join(dir, 'prefix.json'), JSON.stringify(prefixListing(dir), null, 2) + '\n');
  console.log(`catalog: ${files.length} modules (${translated} translated, ${files.length - translated} reused) and ${dataEntries.length} data entries, boot-set: ${entries.length} files`);
}

/** prefix.json's content: readPrefix's values, the files by name (their bytes are wine-prefix/<name>). */
export function prefixListing(dir) {
  const p = readPrefix(dir);
  return { schema: 1, path: p.path, files: Object.keys(p.files), dirs: p.dirs, links: p.links, installFiles: p.installFiles, dataFiles: Object.keys(p.dataFiles) };
}

/** Problems of prefix.json against a fresh walk (empty when it matches). */
export function checkPrefix(dir) {
  const file = join(dir, 'prefix.json');
  if (!existsSync(file)) return [`prefix.json is missing in ${dir} (run node tests/wine/catalog.mjs [--all])`];
  const have = JSON.stringify(readJson(file));
  if (have !== JSON.stringify(prefixListing(dir))) return [`prefix.json differs from a fresh walk of ${join(dir, 'wine-prefix')} (rerun node tests/wine/catalog.mjs [--all])`];
  return [];
}

function check(a) {
  const { dir } = a;
  const outDir = join(dir, 'catalog');
  const catalog = readJson(join(outDir, 'catalog.json'));
  const failures = checkPrefix(dir);
  const have = new Map(catalog.modules.map((m) => [m.path, m]));
  if (a.all) {
    for (const f of plan(dir, true, a.tests).files) if (!have.has(f.memfs)) failures.push(`${f.name}: not in catalog.json`);
  }
  // Each resource DLL's data entry (required with --all) matches its file, which is data only.
  for (const r of resourceFiles()) {
    if (!have.has(r.memfs)) {
      if (a.all) failures.push(`${r.name}: no data entry in catalog.json`);
      continue;
    }
    try {
      if (JSON.stringify(have.get(r.memfs)) !== JSON.stringify(dataEntry(dir, r))) failures.push(`${r.name}: catalog.json's data entry differs from ${r.source}`);
    } catch (e) {
      failures.push(e.message);
    }
  }
  let bytes = 0;
  for (const m of catalog.modules) {
    if (m.data) continue;
    try {
      const wasm = readFileSync(join(outDir, m.wasm));
      new WebAssembly.Module(wasm);
      bytes += wasm.length;
    } catch (e) {
      failures.push(`${m.wasm}: ${e.message}`);
    }
  }
  if (failures.length) {
    console.error(`catalog --check: ${failures.length} failure(s):\n  ${failures.join('\n  ')}`);
    process.exit(1);
  }
  const data = catalog.modules.filter((m) => m.data).length;
  console.log(`catalog --check: ${catalog.modules.length - data} modules compile in V8 (${(bytes / 1048576).toFixed(1)} MiB of wasm); ${data} data entries`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const a = parseArgs(process.argv.slice(2));
  if (a.check) check(a);
  else await build(a);
}
