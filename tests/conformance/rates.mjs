// Conformance rates of a translated run against the two baselines (docs/design/wine-build.md,
// "Conformance baselines" and "Conformance runs (M5)").
//
//   node tests/conformance/rates.mjs --results kernel32_test.exe.json --results ntdll_test.exe.json
//        --windows baseline-windows.json --wine baseline-wine.json
//        [--previous FILE]... [--commit SHA] [--date ISO] [--run URL] [--wine-id wine-<sha7>]
//        [--table OUT.md] [--record OUT.json]
//
// Per exe: units `ok` / listed; checks (executed - failures) / executed over every unit's
// summary lines, whatever its status; against each baseline, units `ok` in both / units `ok`
// in the baseline, with the units `ok` there and not here. Stdout (or --table) gets the Markdown
// table, --record the one JSON line of conformance.jsonl. --previous names the results files of
// the latest record on `conformance-data`: a unit `ok` there and not here, or a checks rate more
// than CHECKS_MARGIN points below there, is a `::warning::` line on stderr (never a failure).
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

export const CHECKS_MARGIN = 0.5; // percentage points
export const BASELINES = ['windows-2025', 'wine-11.0-native'];

const okUnits = (r) => new Set(r.units.filter((u) => u.status === 'ok').map((u) => u.unit));

/** One exe's numbers: `mine` its results object, `baselines` { platform: results object | undefined }. */
export function exeRates(mine, baselines) {
  const ok = okUnits(mine);
  const checks = mine.units.reduce((n, u) => n + u.executed, 0);
  const checksOk = mine.units.reduce((n, u) => n + u.executed - u.failures, 0);
  const vs = {};
  const lost = {};
  for (const platform of BASELINES) {
    const base = baselines[platform];
    if (!base) continue;
    const baseOk = okUnits(base);
    vs[platform] = { ok_both: [...baseOk].filter((u) => ok.has(u)).length, ok_baseline: baseOk.size };
    lost[platform] = [...baseOk].filter((u) => !ok.has(u)).sort();
  }
  return { rates: { units: mine.units.length, units_ok: ok.size, checks, checks_ok: checksOk, vs }, lost };
}

/** The result object of `exe` in a baseline file ({ results: [...] }), or undefined. */
export const baselineFor = (file, exe) => file?.results?.find((r) => r.exe === exe);

/** The record line of conformance.jsonl and the per-exe `lost` lists. */
export function buildRecord({ results, baselines, commit = '', date = '', run = '', wine = '' }) {
  const exes = {};
  const lost = {};
  for (const r of results) {
    const per = {};
    for (const platform of BASELINES) per[platform] = baselineFor(baselines[platform], r.exe);
    const x = exeRates(r, per);
    exes[r.exe] = x.rates;
    lost[r.exe] = x.lost;
  }
  return { record: { commit, date, run, wine, exes }, lost };
}

const pct = (a, b) => (b === 0 ? 'n/a' : `${((100 * a) / b).toFixed(1)} %`);

/** The Markdown table of a record (job summary, status note). */
export function markdownTable({ exes }, lost) {
  const rows = [
    '| exe | units ok / listed | checks passed / executed | vs windows-2025 (ok in both / ok there) | vs wine-11.0-native |',
    '|---|---|---|---|---|',
  ];
  for (const [exe, x] of Object.entries(exes)) {
    const vs = (p) => (x.vs[p] ? `${x.vs[p].ok_both} / ${x.vs[p].ok_baseline} (${pct(x.vs[p].ok_both, x.vs[p].ok_baseline)})` : 'no baseline');
    rows.push(`| ${exe} | ${x.units_ok} / ${x.units} (${pct(x.units_ok, x.units)}) | ${x.checks_ok} / ${x.checks} (${pct(x.checks_ok, x.checks)}) | ${vs('windows-2025')} | ${vs('wine-11.0-native')} |`);
  }
  const out = [rows.join('\n')];
  for (const [exe, byPlatform] of Object.entries(lost)) {
    for (const [p, units] of Object.entries(byPlatform)) {
      if (units.length) out.push(`\n${exe}: ok on ${p} and not here (${units.length}): ${units.join(', ')}`);
    }
  }
  return out.join('\n') + '\n';
}

/**
 * Warnings against the latest record's results (same exe): units `ok` there and not here, and
 * a checks rate more than CHECKS_MARGIN points lower. No previous results of an exe: no warning.
 * @returns {string[]} annotation lines
 */
export function warnings(results, previous) {
  const out = [];
  for (const now of results) {
    const before = previous.find((p) => p.exe === now.exe);
    if (!before) continue;
    const nowOk = okUnits(now);
    const regressed = [...okUnits(before)].filter((u) => !nowOk.has(u)).sort();
    if (regressed.length) out.push(`::warning::${now.exe}: ${regressed.length} unit(s) ok in the latest record and not ok here: ${regressed.join(', ')}`);
    const rate = (r) => {
      const e = r.units.reduce((n, u) => n + u.executed, 0);
      return e === 0 ? null : (100 * r.units.reduce((n, u) => n + u.executed - u.failures, 0)) / e;
    };
    const a = rate(before), b = rate(now);
    if (a !== null && b !== null && a - b > CHECKS_MARGIN) {
      out.push(`::warning::${now.exe}: checks rate ${b.toFixed(2)} % is ${(a - b).toFixed(2)} points below the latest record's ${a.toFixed(2)} %`);
    }
  }
  return out;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const { values: o } = parseArgs({
    options: {
      results: { type: 'string', multiple: true, default: [] }, previous: { type: 'string', multiple: true, default: [] },
      windows: { type: 'string' }, wine: { type: 'string' }, 'wine-id': { type: 'string', default: '' },
      commit: { type: 'string', default: process.env.GITHUB_SHA ?? '' }, date: { type: 'string', default: new Date().toISOString() },
      run: { type: 'string', default: '' }, table: { type: 'string' }, record: { type: 'string' },
    },
  });
  if (o.results.length === 0) { console.error('rates.mjs: no --results'); process.exit(2); }
  const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'));
  const results = o.results.map(readJson);
  const baselines = {};
  if (o.windows) baselines['windows-2025'] = readJson(o.windows);
  if (o.wine) baselines['wine-11.0-native'] = readJson(o.wine);
  const { record, lost } = buildRecord({ results, baselines, commit: o.commit, date: o.date, run: o.run, wine: o['wine-id'] });
  const table = markdownTable(record, lost);
  if (o.table) writeFileSync(o.table, table); else process.stdout.write(table);
  if (o.record) writeFileSync(o.record, JSON.stringify(record) + '\n');
  for (const w of warnings(results, o.previous.map(readJson))) console.error(w);
}
