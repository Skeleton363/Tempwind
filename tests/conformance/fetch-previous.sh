#!/usr/bin/env bash
# The results files of the latest record on the orphan branch `conformance-data`
# (docs/design/wine-build.md, "Conformance runs (M5)"), for rates.mjs --previous.
#
#   tests/conformance/fetch-previous.sh REMOTE OUTDIR
#
# Copies results/<sha7>/*.json of the last line of conformance.jsonl into OUTDIR and prints
# their paths, one per line. With no branch, no record or no results it prints nothing and
# succeeds: no record yet means no warnings. Only a git failure other than a missing branch fails.
set -euo pipefail
remote=${1:?usage: fetch-previous.sh REMOTE OUTDIR}
out=${2:?usage: fetch-previous.sh REMOTE OUTDIR}
mkdir -p "$out"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
git init -q "$work/repo"
cd "$work/repo"
git remote add origin "$remote"
# `ls-remote --exit-code` is 2 for a missing branch; anything else is a real failure.
rc=0
git ls-remote --exit-code --heads origin conformance-data >/dev/null 2>&1 || rc=$?
if [ "$rc" = 2 ]; then exit 0; fi
if [ "$rc" != 0 ]; then echo "fetch-previous: cannot reach $remote (git exit $rc)" >&2; exit 1; fi
git fetch -q --depth=1 origin conformance-data
git checkout -q FETCH_HEAD
[ -s conformance.jsonl ] || exit 0
sha=$(tail -n 1 conformance.jsonl | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).commit.slice(0,7)))')
[ -d "results/$sha" ] || exit 0
for f in "results/$sha"/*.json; do
  [ -e "$f" ] || continue
  cp "$f" "$out/"
  echo "$out/$(basename "$f")"
done
