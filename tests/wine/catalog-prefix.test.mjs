// catalog.mjs --check and prefix.json (wine-build.md, "Layout under
// target/wine"): the check fails when prefix.json is missing or differs from a
// fresh walk of wine-prefix/, and passes when it matches; prefix.json's
// dataFiles (M5) are drive_c's files that aren't PE files, without the .nls
// copies. The resource DLLs (wine-build.md, "Resource DLLs (M5)") must be
// data only, and --check compares their data entries. Runs on a small
// synthetic target/wine; needs no Wine inputs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { prefixListing, checkPrefix, resourceFiles, dataEntry, codeSections } from './catalog.mjs';

const script = fileURLToPath(new URL('./catalog.mjs', import.meta.url));

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'prefix-test-'));
  const p = join(dir, 'wine-prefix');
  mkdirSync(join(p, 'drive_c/windows/system32'), { recursive: true });
  mkdirSync(join(p, 'dosdevices'));
  writeFileSync(join(p, 'system.reg'), 'x');
  writeFileSync(join(p, 'drive_c/windows/system32/kernel32.dll'), 'MZy');
  writeFileSync(join(p, 'drive_c/windows/system32/l_intl.nls'), 'n');
  writeFileSync(join(p, 'drive_c/windows/win.ini'), '[windows]\r\n');
  symlinkSync('../drive_c', join(p, 'dosdevices/c:'));
  writeFileSync(join(dir, 'wine-prefix.path'), '/home/runner/wine-prefix\n');
  mkdirSync(join(dir, 'catalog'));
  writeFileSync(join(dir, 'catalog/catalog.json'), JSON.stringify({ schema: 1, modules: [] }));
  return dir;
}
const run = (dir) => spawnSync(process.execPath, [script, '--check', '--dir', dir], { encoding: 'utf8' });

test("the listing has readPrefix's values", () => {
  const dir = fixture();
  try {
    const l = prefixListing(dir);
    assert.equal(l.schema, 1);
    assert.equal(l.path, '/home/runner/wine-prefix');
    assert.deepEqual(l.files, ['system.reg']);
    assert.ok(l.dirs.includes('drive_c/windows/system32'));
    assert.deepEqual(l.links, [['dosdevices/c:', '../drive_c']]);
    assert.deepEqual(l.installFiles.sort(), ['drive_c/windows/system32/kernel32.dll', 'drive_c/windows/system32/l_intl.nls', 'drive_c/windows/win.ini']);
    // dataFiles: not the PE file (MZ), not the .nls copy.
    assert.deepEqual(l.dataFiles, ['drive_c/windows/win.ini']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

/** A minimal PE32+ image with one section of the given characteristics. */
function pe(characteristics) {
  const b = new Uint8Array(0x200);
  const dv = new DataView(b.buffer);
  b.set([0x4d, 0x5a]);
  dv.setUint32(0x3c, 0x40, true);
  dv.setUint32(0x40, 0x4550, true); // "PE\0\0"
  dv.setUint16(0x40 + 6, 1, true); // NumberOfSections
  dv.setUint16(0x40 + 20, 0xf0, true); // SizeOfOptionalHeader
  dv.setUint16(0x40 + 24, 0x20b, true); // PE32+
  dv.setBigUint64(0x40 + 24 + 24, 0x180000000n, true); // ImageBase
  const sec = 0x40 + 24 + 0xf0;
  b.set(new TextEncoder().encode('.rsrc'), sec);
  dv.setUint32(sec + 36, characteristics, true);
  return b;
}

test('a resource DLL must be data only; --check compares its data entry', () => {
  const dir = fixture();
  try {
    writeFileSync(join(dir, 'prefix.json'), JSON.stringify(prefixListing(dir), null, 2) + '\n');
    const [r] = resourceFiles();
    assert.equal(r.memfs, '/wine/lib/wine/x86_64-windows/tzres.dll');
    mkdirSync(join(dir, 'pe/lib/wine/x86_64-windows'), { recursive: true });
    const file = join(dir, r.source);
    writeFileSync(file, pe(0x40000040)); // initialized data, readable
    assert.deepEqual(codeSections(pe(0x40000040), 'x'), []);
    const entry = dataEntry(dir, r);
    assert.deepEqual(Object.keys(entry).sort(), ['base', 'data', 'path', 'sha256']);
    assert.equal(entry.base, '0x180000000');
    // Without --all a missing data entry passes, a matching one passes, a stale one fails.
    assert.equal(run(dir).status, 0);
    writeFileSync(join(dir, 'catalog/catalog.json'), JSON.stringify({ schema: 1, modules: [entry] }));
    let res = run(dir);
    assert.equal(res.status, 0, res.stderr);
    // A section with code fails the check, naming it.
    writeFileSync(file, pe(0x60000020));
    assert.deepEqual(codeSections(pe(0x60000020), 'x'), ['.rsrc']);
    assert.throws(() => dataEntry(dir, r), /data only, but has code in \.rsrc/);
    res = run(dir);
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /tzres\.dll: a resource DLL must be data only/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('--check fails without prefix.json, passes with a fresh one, fails when the prefix changed', () => {
  const dir = fixture();
  try {
    let r = run(dir);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /prefix\.json is missing/);
    writeFileSync(join(dir, 'prefix.json'), JSON.stringify(prefixListing(dir), null, 2) + '\n');
    assert.deepEqual(checkPrefix(dir), []);
    r = run(dir);
    assert.equal(r.status, 0, r.stderr);
    writeFileSync(join(dir, 'wine-prefix/drive_c/windows/new.dll'), 'z');
    r = run(dir);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /prefix\.json differs/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
