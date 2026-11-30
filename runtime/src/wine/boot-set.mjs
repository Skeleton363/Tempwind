// The boot set (docs/design/wine-unix.md, section 8): what MEMFS holds
// before `boot`. Host-neutral: the caller reads the files (from target/wine
// in Node, from the static assets in the browser) and passes their bytes.
//
// - the prefix at its recorded path: its .reg files, the dosdevices
//   symlinks and drive_c's directories, the prefix's data files (from M5:
//   prefix.json's dataFiles, drive_c's files that aren't PE files, without
//   the .nls copies), and the install copies: each drive_c file named like a
//   closure PE file is a symlink to it in PE_DIR. drive_c's other files are
//   not written;
// - Wine's install tree at the constant paths of section 8: the PE files the
//   boot opens under PE_DIR, the data files (closure.json's data_files, the
//   NLS files and wine.inf) under DATA_DIR;
// - the programs, by DOS path on C: (C:\tempwind\hello.exe), in drive_c;
// - overlay.reg, wineboot's per-boot keys (native/wine/prefix/overlay.reg),
//   at OVERLAY_PATH, which the server loads right after user.reg;
// - lazy nodes (lazy-node.mjs) for the boot-set manifest's lazy
//   files (boot-set.json: every closure PE file, rebased, and closure.json's
//   data_files; from M5 the resource DLLs), sized from the manifest and read
//   whole on their first read, or by block for a short read (lazy-node.mjs).

import { createLazyFile } from './lazy-node.mjs';

/** Where init_paths finds the PE files (section 8). */
export const PE_DIR = '/wine/lib/wine/x86_64-windows';
/** Where init_paths finds NLS and wine.inf (section 8). */
export const DATA_DIR = '/wine/share/wine';
/** Where the server loads the overlay from, right after user.reg (section 8). */
export const OVERLAY_PATH = '/wine/share/tempwind/overlay.reg';
/** The PE files the Unix side opens before LdrInitializeThunk: load_ntdll and load_apiset_dll. */
export const BOOT_DLLS = Object.freeze(['ntdll.dll', 'apisetschema.dll']);

/**
 * Writes the boot set into MEMFS.
 * @param {object} FS  Emscripten's FS (host.FS)
 * @param {object} set
 * @param {string} set.prefixPath  the prefix's recorded path (WINEPREFIX)
 * @param {Record<string, Uint8Array>} set.prefixFiles  top-level prefix files by name (system.reg, user.reg, userdef.reg, ...)
 * @param {string[]} set.prefixDirs  the prefix's directories, relative (drive_c, drive_c/windows, ...)
 * @param {[string, string][]} set.prefixLinks  symlinks [relative path, target] (dosdevices/c:, ...)
 * @param {Record<string, Uint8Array>} [set.prefixDataFiles]  the prefix's data files by path relative
 *   to the prefix (drive_c/windows/win.ini, ...), written up front
 * @param {string[]} [set.installFiles]  the paths of drive_c's files, relative to the prefix
 *   (drive_c/windows/system32/kernel32.dll, ...): each whose name is a lazy file's in PE_DIR
 *   becomes a symlink to it (the install copies); the others are not written
 * @param {Record<string, Uint8Array>} [set.dlls]  PE files by name, for PE_DIR, written up front
 * @param {Record<string, Uint8Array>} [set.data]  data files by path relative to DATA_DIR (nls/locale.nls, wine.inf), up front
 * @param {{path: string, size: number, source: string}[]} [set.lazy]  lazy files (the manifest's entries with `lazy`)
 * @param {(source: string) => Uint8Array} [set.read]  loads a lazy file's `source` (relative to target/wine), whole
 * @param {(source: string, offset: number, length: number) => {bytes: Uint8Array, whole?: boolean}} [set.readRange]
 *   reads a block of a lazy file's `source` for a short read (lazy-node.mjs); without it every read loads the file whole
 * @param {Record<string, Uint8Array>} set.programs  programs by DOS path on C: (C:\tempwind\hello.exe)
 * @param {Uint8Array} set.overlay  native/wine/prefix/overlay.reg
 * @returns {{files: number, bytes: number, paths: string[], blocks: number, blockBytes: number}} kept
 *   current: the lazy files loaded whole so far, their bytes and their paths in load order, and the
 *   blocks short reads have read and their bytes
 */
export function installBootSet(FS, set) {
  const prefix = set.prefixPath.replace(/\/+$/, '');
  FS.mkdirTree(prefix);
  for (const dir of set.prefixDirs) FS.mkdirTree(`${prefix}/${dir}`);
  for (const [path, target] of set.prefixLinks) {
    FS.mkdirTree(parent(`${prefix}/${path}`));
    FS.symlink(target, `${prefix}/${path}`);
  }
  for (const [name, bytes] of Object.entries(set.prefixFiles)) FS.writeFile(`${prefix}/${name}`, bytes);
  writeTree(FS, prefix, set.prefixDataFiles ?? {});
  writeTree(FS, PE_DIR, set.dlls ?? {});
  writeTree(FS, DATA_DIR, set.data ?? {});
  const loaded = { files: 0, bytes: 0, paths: [], blocks: 0, blockBytes: 0 };
  const whole = (path, bytes) => {
    loaded.files++;
    loaded.bytes += bytes.length;
    loaded.paths.push(path);
    return bytes;
  };
  const readRange = set.readRange;
  for (const f of set.lazy ?? []) {
    if (!set.read) throw new Error('installBootSet: lazy files need set.read');
    createLazyFile(FS, f.path, f.size, () => whole(f.path, set.read(f.source)), readRange && ((offset, length) => {
      const r = readRange(f.source, offset, length);
      if (r.whole) whole(f.path, r.bytes);
      else { loaded.blocks++; loaded.blockBytes += r.bytes.length; }
      return r;
    }));
  }
  // The install copies (wine-unix.md, section 8): Wine's loader finds a DLL
  // only by its file in drive_c, then maps the builtin from PE_DIR instead.
  // A symlink to the lazy node loads nothing extra, and an fd opened through
  // it carries the node's own path, which the catalog matches. drive_c's
  // files are never written otherwise, so a clash throws (EEXIST).
  const pe = new Set((set.lazy ?? []).filter((f) => parent(f.path) === PE_DIR).map((f) => f.path));
  for (const rel of set.installFiles ?? []) {
    const target = `${PE_DIR}/${rel.slice(rel.lastIndexOf('/') + 1)}`;
    if (pe.has(target)) FS.symlink(target, `${prefix}/${rel}`);
  }
  FS.mkdirTree(parent(OVERLAY_PATH));
  FS.writeFile(OVERLAY_PATH, set.overlay);
  for (const [dosPath, bytes] of Object.entries(set.programs)) {
    const path = drivePath(prefix, dosPath);
    FS.mkdirTree(parent(path));
    FS.writeFile(path, bytes);
  }
  return loaded;
}

/** The MEMFS path of a program's DOS path on C: under the prefix. */
export function drivePath(prefixPath, dosPath) {
  const m = /^[cC]:\\(.*)$/.exec(dosPath);
  if (!m) throw new Error(`${dosPath}: not a DOS path on C:`);
  const rest = m[1].replaceAll('\\', '/').replace(/\/+$/, '');
  return `${prefixPath.replace(/\/+$/, '')}/drive_c${rest ? '/' + rest : ''}`;
}

/**
 * Validates boot-set.json (schema 1; wine-build.md, "The catalog").
 * @returns {{path: string, source: string, size: number, sha256: string, lazy: boolean}[]}
 */
export function parseBootSetManifest(json) {
  if (json?.schema !== 1) throw new Error(`boot-set.json: schema ${JSON.stringify(json?.schema)}, expected 1`);
  if (!Array.isArray(json.files)) throw new Error('boot-set.json: files must be an array');
  return json.files.map((f, i) => {
    const w = `boot-set.json: files[${i}]`;
    if (typeof f.path !== 'string' || !f.path.startsWith('/')) throw new Error(`${w}: path must be an absolute MEMFS path`);
    if (typeof f.source !== 'string') throw new Error(`${w} (${f.path}): source must be a path relative to target/wine`);
    if (!Number.isSafeInteger(f.size) || f.size < 0) throw new Error(`${w} (${f.path}): size must be a byte count`);
    if (typeof f.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(f.sha256)) throw new Error(`${w} (${f.path}): sha256 must be 64 hex digits`);
    return { path: f.path, source: f.source, size: f.size, sha256: f.sha256, lazy: f.lazy === true };
  });
}

/** boot's flags (abi.md v5, "Host entries of the Unix side"). */
export const BOOT_STOP_AT_ENTRY = 1;
/** Runs the process to its exit. */
export const BOOT_RUN = 0;

/**
 * Enters `boot` (section 8): writes argv into the host heap through the raw
 * `malloc` (argv[0] /wine/bin/wine, argv[1] the program as a DOS path, then
 * its arguments) and calls boot through `promising`.
 * @param {object} host  a createUnixHost of wine-unix
 * @param {string[]} args  the program's DOS path, then its arguments
 * @param {number} [flags]  BOOT_STOP_AT_ENTRY, or BOOT_RUN
 * @returns {Promise<number>} boot's result: 0 once stopped at the entry; in
 *   run mode the process's exit status, the full Windows status as an i32
 */
export function boot(host, args, flags = BOOT_STOP_AT_ENTRY) {
  const argv = ['/wine/bin/wine', ...args];
  const encoder = new TextEncoder();
  const malloc = (size) => {
    const p = host.raw.malloc(BigInt(size));
    if (p === 0n) throw new Error(`boot: malloc(${size}) failed`);
    return p;
  };
  const ptrs = argv.map((s) => {
    const bytes = encoder.encode(s + '\0');
    const p = malloc(bytes.length);
    new Uint8Array(host.memory.buffer, Number(p), bytes.length).set(bytes);
    return p;
  });
  const array = malloc(8 * (ptrs.length + 1));
  const view = new BigUint64Array(host.memory.buffer, Number(array), ptrs.length + 1);
  ptrs.forEach((p, i) => { view[i] = p; });
  view[ptrs.length] = 0n;
  return host.call('boot', argv.length, array, flags);
}

/**
 * Records the paths the module opens from now on (every FS.open, which the
 * open syscalls go through), absolute, in order.
 * @returns {{ paths: string[], stop: () => void }}
 */
export function recordOpens(FS) {
  const paths = [];
  const open = FS.open;
  FS.open = function (path, ...rest) {
    const stream = open.call(this, path, ...rest);
    paths.push(typeof path === 'string' ? stream.path ?? path : path);
    return stream;
  };
  return { paths, stop() { FS.open = open; } };
}

function writeTree(FS, base, files) {
  for (const [rel, bytes] of Object.entries(files)) {
    const path = `${base}/${rel}`;
    FS.mkdirTree(parent(path));
    FS.writeFile(path, bytes);
  }
}

function parent(path) {
  return path.slice(0, path.lastIndexOf('/')) || '/';
}
