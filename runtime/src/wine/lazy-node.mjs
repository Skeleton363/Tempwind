// Lazy boot-set nodes (docs/design/wine-unix.md, section 8, "Lazy nodes"):
// a MEMFS file whose size comes from the boot-set manifest, so a stat works
// before the first read, and whose bytes are loaded whole on the first
// access to its contents (a read, a write, a truncate). Wine stats a file
// before it reads it (unix/file.c L2970, server/fd.c L1999, server/mapping.c
// L1087 and L1158), which Emscripten's FS.createLazyFile can't serve in Node
// (docs/dev/research.md, 2026-11-14).
//
// From M5 a short read is ranged: while the file isn't loaded, a read
// shorter than RANGE_LIMIT is served from the RANGE_BLOCK-aligned blocks it
// covers, each read once (`readRange`) and kept until the whole load. A
// read of RANGE_LIMIT or more, a write, a truncate or a resize loads the
// whole file, as before. Creating the \KnownDlls sections reads a few
// hundred bytes of each known DLL (section 8, "`\KnownDlls` (M5)"); a view
// copies whole sections, 4 KiB or more each, so it still loads its file.
//
// How: MEMFS keeps a file's bytes in `node.contents` and its size in
// `node.usedBytes`; getattr and llseek read only `usedBytes`. The node gets
// accessors for both: `usedBytes` answers the manifest's size, and the first
// access to `contents` loads the file and turns both back into the plain
// properties MEMFS expects. The node's own `stream_ops` wrap MEMFS's read
// for the short reads. Host-neutral: the caller passes the loaders (fs in
// Node, `xhrReader` and `xhrRangeReader` in a Worker).

/** A short read is served from blocks of this size, aligned to it (section 8). */
export const RANGE_BLOCK = 65536;
/** A read of this many bytes or more loads the whole file (section 8). */
export const RANGE_LIMIT = 4096;

/**
 * Creates a lazy file at `path` (its parent directories too).
 * @param {object} FS  Emscripten's FS
 * @param {string} path  absolute MEMFS path
 * @param {number} size  the file's size from the manifest
 * @param {() => Uint8Array} load  the whole file; called once, on the first access to its bytes
 * @param {(offset: number, length: number) => {bytes: Uint8Array, whole?: boolean}} [readRange]
 *   the bytes [offset, offset + length) of the file; or, with `whole`, the whole file (a 200
 *   reply), which then loads in place of `load`. Without it every read loads the whole file.
 * @returns {object} the node
 */
export function createLazyFile(FS, path, size, load, readRange) {
  const dir = path.slice(0, path.lastIndexOf('/')) || '/';
  FS.mkdirTree(dir);
  const node = FS.create(path, 0o644);
  /** The blocks read so far, by index; null once the file is loaded. */
  let blocks = new Map();
  const settle = (bytes) => {
    if (!(bytes instanceof Uint8Array)) throw new Error(`lazy file ${path}: the loader returned no bytes`);
    if (bytes.length !== size) {
      throw new Error(`lazy file ${path}: ${bytes.length} bytes, the boot-set manifest says ${size}`);
    }
    blocks = null;
    Object.defineProperty(node, 'contents', { value: bytes, writable: true, configurable: true, enumerable: true });
    Object.defineProperty(node, 'usedBytes', { value: bytes.length, writable: true, configurable: true, enumerable: true });
    return bytes;
  };
  const materialize = () => settle(load());
  Object.defineProperty(node, 'usedBytes', {
    configurable: true, enumerable: true,
    get: () => size,
    set(v) { materialize(); node.usedBytes = v; },
  });
  Object.defineProperty(node, 'contents', {
    configurable: true, enumerable: true,
    get: () => materialize(),
    set(v) { materialize(); node.contents = v; },
  });
  if (!readRange) return node;
  const memfs = node.stream_ops;
  node.stream_ops = {
    ...memfs,
    read(stream, buffer, offset, length, position) {
      if (!blocks || length >= RANGE_LIMIT) return memfs.read(stream, buffer, offset, length, position);
      if (position >= size) return 0;
      const end = Math.min(size, position + length);
      for (let at = position; at < end;) {
        const index = Math.floor(at / RANGE_BLOCK);
        const start = index * RANGE_BLOCK;
        let block = blocks.get(index);
        if (!block) {
          const want = Math.min(RANGE_BLOCK, size - start);
          const r = readRange(start, want);
          if (r.whole) {
            // The source sent the whole file (a 200 reply): it loads, and
            // MEMFS serves the rest of the read.
            settle(r.bytes);
            return (at - position) + memfs.read(stream, buffer, offset + (at - position), end - at, at);
          }
          if (!(r.bytes instanceof Uint8Array) || r.bytes.length !== want) {
            throw new Error(`lazy file ${path}: the block at ${start} has ${r.bytes?.length} bytes, expected ${want}`);
          }
          block = r.bytes;
          blocks.set(index, block);
        }
        const take = Math.min(end, start + block.length) - at;
        buffer.set(block.subarray(at - start, at - start + take), offset + (at - position));
        at += take;
      }
      return end - position;
    },
  };
  return node;
}

/**
 * A loader for a Worker: one synchronous XHR per file, relative to `base`
 * (the static assets' `target/wine`).
 * @param {string|URL} base
 * @returns {(source: string) => Uint8Array}
 */
export function xhrReader(base) {
  return (source) => {
    const url = new URL(source, base).href;
    const xhr = new XMLHttpRequest();
    xhr.open('GET', url, false);
    xhr.responseType = 'arraybuffer';
    xhr.send(null);
    if (xhr.status !== 200) throw new Error(`${url}: HTTP ${xhr.status}`);
    return new Uint8Array(xhr.response);
  };
}

/**
 * A ranged loader for a Worker: one synchronous XHR with `Range` per block,
 * relative to `base`. A 206 reply is the block, checked against its
 * `Content-Range`; a 200 reply carries the whole file, which then loads.
 * @param {string|URL} base
 * @returns {(source: string, offset: number, length: number) => {bytes: Uint8Array, whole?: boolean}}
 */
export function xhrRangeReader(base) {
  return (source, offset, length) => {
    const url = new URL(source, base).href;
    const want = `${offset}-${offset + length - 1}`;
    const xhr = new XMLHttpRequest();
    xhr.open('GET', url, false);
    xhr.responseType = 'arraybuffer';
    xhr.setRequestHeader('Range', `bytes=${want}`);
    xhr.send(null);
    if (xhr.status === 200) return { bytes: new Uint8Array(xhr.response), whole: true };
    if (xhr.status !== 206) throw new Error(`${url}: bytes ${want}: HTTP ${xhr.status}`);
    const got = xhr.getResponseHeader('Content-Range');
    if (!(got ?? '').startsWith(`bytes ${want}/`)) throw new Error(`${url}: asked for bytes ${want}, got Content-Range ${got}`);
    return { bytes: new Uint8Array(xhr.response) };
  };
}
