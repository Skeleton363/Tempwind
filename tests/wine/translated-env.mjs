// The environment of a translated run, the one both runners use (tests/sevenzip/matrix.mjs and
// tests/conformance/run-baseline.mjs --platform tempwind; docs/design/wine-build.md, "Conformance
// runs (M5)"): UTC (zip's DOS times and the tests' time zone checks are local time), no Wine noise.
// Our Wine reads only the environment its host is given (wine-unix.md, section 8), so a runner
// passes every entry through run-wine.mjs's --env (`envArgs`), not through the process environment.
export const TRANSLATED_ENV = Object.freeze({ TZ: 'UTC', WINEDEBUG: '-all' });

/** `--env NAME=VALUE` arguments for run-wine.mjs: the translated environment, then `extra`. */
export function envArgs(extra = {}) {
  return Object.entries({ ...TRANSLATED_ENV, ...extra }).flatMap(([k, v]) => ['--env', `${k}=${v}`]);
}
