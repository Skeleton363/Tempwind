// The translated conformance run's pieces (docs/design/wine-build.md, "Conformance runs (M5)"):
// run-wine's status line, `cause`, the rates and the warning rule, and Wine's own exit as a status.
// Every input is written here; no recorded fixture is read.
import test from 'node:test';
import assert from 'node:assert/strict';
import { causeOf, parseUnit, parseWineStatus } from '../conformance/parse.mjs';
import { BASELINES, CHECKS_MARGIN, buildRecord, exeRates, markdownTable, warnings } from '../conformance/rates.mjs';
import { TRANSLATED_ENV, envArgs } from '../wine/translated-env.mjs';
import { statusOfExit, unixExitCode } from '../../runtime/src/wine/wine-process.mjs';

const SUMMARY = (e, f) => `0042:file: ${e} tests executed (0 marked as todo, 0 as flaky, ${f} failures), 0 skipped.\n`;

test('parseWineStatus: the full status of run-wine --stats, null with none', () => {
  assert.equal(parseWineStatus('x\nrun-wine: status 0xc0000005, boot 516 ms\nrun-wine: AOT links 5: a\n'), 0xc0000005);
  assert.equal(parseWineStatus('run-wine: status 0x0, boot 5 ms\n'), 0);
  assert.equal(parseWineStatus('run-wine: status (none), boot 5 ms\n'), null);
  assert.equal(parseWineStatus('run-wine: the process stopped: boom\n'), null);
});

test('the full status decides crashed where an 8-bit exit code cannot', () => {
  // 0xc0000005 is 5 as a Unix exit code; with a summary line it would read as `failed`.
  const out = SUMMARY(10, 0);
  assert.equal(parseUnit({ unit: 'u', output: out, exit: 5 }).status, 'failed');
  assert.equal(parseUnit({ unit: 'u', output: out, exit: 0xc0000005 }).status, 'crashed');
  // No status at all: exit -1, crashed.
  const none = parseUnit({ unit: 'u', output: out, exit: null });
  assert.equal(none.status, 'crashed');
  assert.equal(none.exit, -1);
});

test('cause: unsupported, crashed (stub, stop, status) and none for the rest', () => {
  const tw = 'tempwind: unsupported: int 0x2d at 0x1000\nrun-wine: the process stopped: x\n';
  assert.equal(causeOf({ status: 'unsupported', output: `noise\n${tw}`, exit: -1 }), 'tempwind: unsupported: int 0x2d at 0x1000');
  const stub = 'wine: Call from 0x7ffe0001 to unimplemented function ntdll.NtFoo, aborting\n';
  assert.equal(causeOf({ status: 'crashed', output: `${tw}${stub}`, exit: 0x80000100 }), stub.trim());
  assert.equal(causeOf({ status: 'crashed', output: 'run-wine: the process stopped: wasm trap\n', exit: -1 }), 'the process stopped: wasm trap');
  assert.equal(causeOf({ status: 'crashed', output: SUMMARY(3, 0), exit: 0xc0000005 }), '0xc0000005');
  assert.equal(causeOf({ status: 'crashed', output: '', exit: -1 }), undefined);
  for (const status of ['ok', 'failed', 'timeout']) assert.equal(causeOf({ status, output: stub, exit: 1 }), undefined);
});

const unit = (name, status, executed = 10, failures = 0) => ({ unit: name, status, executed, todo: 0, flaky: 0, failures, skipped: 0, exit: 0, seconds: 1 });
const exe = (name, units) => ({ schema: 1, platform: 'x', exe: name, units });
const baseline = (...results) => ({ schema: 1, platform: 'p', results });

test('rates: units, checks over every status, and ok in both against each baseline', () => {
  const mine = exe('a.exe', [unit('u1', 'ok', 10), unit('u2', 'failed', 20, 5), unit('u3', 'crashed', 30, 0), unit('u4', 'ok', 40)]);
  const win = exe('a.exe', [unit('u1', 'ok'), unit('u2', 'ok'), unit('u3', 'ok'), unit('u5', 'ok')]);
  const wine = exe('a.exe', [unit('u1', 'ok'), unit('u4', 'ok')]);
  const x = exeRates(mine, { 'windows-2025': win, 'wine-11.0-native': wine });
  assert.deepEqual(x.rates, {
    units: 4, units_ok: 2, checks: 100, checks_ok: 95,
    vs: { 'windows-2025': { ok_both: 1, ok_baseline: 4 }, 'wine-11.0-native': { ok_both: 2, ok_baseline: 2 } },
  });
  assert.deepEqual(x.lost, { 'windows-2025': ['u2', 'u3', 'u5'], 'wine-11.0-native': [] });
});

test('record and table: one entry per exe, a missing baseline says so', () => {
  const mine = [exe('a.exe', [unit('u1', 'ok')]), exe('b.exe', [unit('v1', 'failed', 4, 1)])];
  const { record, lost } = buildRecord({
    results: mine, commit: 'abc', date: 'd', run: 'r', wine: 'wine-1234567',
    baselines: { 'windows-2025': baseline(exe('a.exe', [unit('u1', 'ok')])) },
  });
  assert.deepEqual(Object.keys(record), ['commit', 'date', 'run', 'wine', 'exes']);
  assert.deepEqual(Object.keys(record.exes), ['a.exe', 'b.exe']);
  assert.deepEqual(record.exes['a.exe'].vs, { 'windows-2025': { ok_both: 1, ok_baseline: 1 } });
  assert.deepEqual(record.exes['b.exe'].vs, {});
  const table = markdownTable(record, lost);
  assert.match(table, /\| a\.exe \| 1 \/ 1 \(100\.0 %\) \| 10 \/ 10 \(100\.0 %\) \| 1 \/ 1 \(100\.0 %\) \| no baseline \|/);
  assert.match(table, /\| b\.exe \| 0 \/ 1 \(0\.0 %\) \| 3 \/ 4 \(75\.0 %\)/);
  assert.deepEqual(BASELINES, ['windows-2025', 'wine-11.0-native']);
});

test('warnings: a regressed unit and a checks rate past the margin; none without a record', () => {
  const before = [exe('a.exe', [unit('u1', 'ok', 1000), unit('u2', 'ok', 1000)])];
  assert.deepEqual(warnings(before, []), []);
  const same = warnings(before, before);
  assert.deepEqual(same, []);
  const worse = [exe('a.exe', [unit('u1', 'ok', 1000), unit('u2', 'failed', 1000, 2)])];
  const w = warnings(worse, before);
  assert.equal(w.length, 1);
  assert.match(w[0], /^::warning::a\.exe: 1 unit\(s\) ok in the latest record and not ok here: u2$/);
  // 0.1 % of the checks lost is inside the margin, 1 % is not (the margin is CHECKS_MARGIN points).
  assert.equal(CHECKS_MARGIN, 0.5);
  const small = [exe('a.exe', [unit('u1', 'ok', 1000), unit('u2', 'ok', 1000, 0)])];
  small[0].units[1].failures = 2; // 2 of 2000 = 0.1 points
  small[0].units[1].status = 'ok';
  assert.deepEqual(warnings(small, before), []);
  const big = [exe('a.exe', [unit('u1', 'ok', 1000), unit('u2', 'ok', 1000)])];
  big[0].units[1].failures = 40; // 2 points
  const wb = warnings(big, before);
  assert.equal(wb.length, 1);
  assert.match(wb[0], /checks rate 98\.00 % is 2\.00 points below/);
  // A faster-improving exe, and an exe with no previous record, never warn.
  assert.deepEqual(warnings(before, worse), []);
  assert.deepEqual(warnings([exe('c.exe', [unit('u', 'failed')])], before), []);
});

test('the translated environment goes through --env, every entry', () => {
  assert.deepEqual(TRANSLATED_ENV, { TZ: 'UTC', WINEDEBUG: '-all' });
  assert.deepEqual(envArgs({ WINETEST_DEBUG: '1' }), ['--env', 'TZ=UTC', '--env', 'WINEDEBUG=-all', '--env', 'WINETEST_DEBUG=1']);
  assert.deepEqual(envArgs({ TZ: 'X' }).slice(0, 2), ['--env', 'TZ=X']);
});

test('statusOfExit: Wine\'s own exit() is the status, any other stop is not', () => {
  const exit = Object.assign(new Error('Program terminated with exit(3)'), { name: 'ExitStatus', status: 3 });
  assert.equal(statusOfExit(exit), 3);
  assert.equal(unixExitCode(statusOfExit(exit)), 3);
  assert.equal(statusOfExit(new Error('tempwind: unsupported')), undefined);
  assert.equal(statusOfExit(Object.assign(new Error('x'), { name: 'ExitStatus' })), undefined);
  assert.equal(statusOfExit(undefined), undefined);
});
