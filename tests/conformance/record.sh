#!/usr/bin/env bash
# Append a conformance run to the orphan branch `conformance-data` (wine-build.md, "Conformance
# runs (M5)"), with bench.yml's fetch, commit and push retries.
#
#   tests/conformance/record.sh REMOTE SHA RECORD.json RESULTS.json...
#
# Appends RECORD.json (one JSON line) to conformance.jsonl and copies the results files to
# results/<sha7>/. The first run creates the branch.
set -euo pipefail
remote=${1:?usage: record.sh REMOTE SHA RECORD.json RESULTS.json...}
sha=${2:?}
record=$(realpath "${3:?}")
shift 3
[ "$#" -gt 0 ] || { echo "record.sh: no results files" >&2; exit 2; }
files=()
for f in "$@"; do files+=("$(realpath "$f")"); done
sha7=${sha:0:7}
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
git init -q "$work/repo"
cd "$work/repo"
git remote add origin "$remote"
git config user.name "github-actions[bot]"
git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
for attempt in 1 2 3 4 5; do
  if git fetch -q --depth=1 origin conformance-data 2>/dev/null; then
    git checkout -q -B conformance-data FETCH_HEAD
  else
    git checkout -q --orphan conformance-data   # first run: create the orphan branch
  fi
  cat "$record" >> conformance.jsonl
  mkdir -p "results/$sha7"
  cp "${files[@]}" "results/$sha7/"
  git add conformance.jsonl "results/$sha7"
  git commit -q -m "conformance: $sha7"
  if git push -q origin conformance-data; then exit 0; fi
  echo "push raced with another run (attempt $attempt); retrying"
  git reset -q --hard
  sleep $((attempt * 3))
done
exit 1
