#!/usr/bin/env bash
# Prepare the inputs of `npm run test:wine` (docs/design/wine-unix.md, section 10).
#
#   tests/wine/prepare.sh [--fetch] [--all] [--tests]
#
# 1. Fetches the assets of tests/targets/wine.lock into target/wine: the PE
#    tree, the prefix and the native tree (with share/wine), unpacked there.
# 2. Builds target/wine/hello.exe (tests/native/hello.c) and
#    target/wine/kuser-dump.exe (tests/wine/kuser-dump.c) with MinGW-w64.
# 3. Runs kuser-dump.exe under the native Wine 11 with the prefix and TZ=UTC
#    to write target/wine/kuser.bin.
# 4. Builds the Unix side into target/wine-unix with native/wine/build.sh, or,
#    with --fetch, downloads the files of the release tests/targets/wine-unix.lock
#    names (the tag on one line, like wine.lock).
#
# 5. Packaging for the Unix side (docs/design/wine-build.md): fetches
#    closure.json, builds the L2 programs (tests/native/build.sh) and basic.exe
#    (tests/pe/build.sh) and copies them into target/wine, fetches 7zz.exe and
#    coremark.exe from tests/targets/targets.lock's release into target/wine
#    rebases the closure's DLLs into target/wine/rebased
#    (native/wine/rebase, then its --verify), writes target/wine/bridge.wasm
#    (x64wasm-cli bridge) and runs tests/wine/catalog.mjs: catalog/ (an AOT
#    module per PE file) and boot-set.json. The catalog covers the modules the
#    test programs load; --all covers the whole closure. It also builds the
#    run-time translator and the floating-point helper for wasm32
#    (target/wasm32-unknown-unknown/release/x64wasm_{rt,fp}.wasm), which the
#    Wine processes of test:wine load.
#
# --tests also puts the conformance exes (kernel32_test.exe, ntdll_test.exe) in the
# catalog (catalog.mjs --tests; wine-build.md, "Conformance runs (M5)").
#
# Needs curl, zstd, tar, x86_64-w64-mingw32-gcc, cargo, node; Docker for build.sh.
set -euo pipefail
cd "$(dirname "$0")/../.."

fetch=0
all=
tests=
for arg in "$@"; do
  case "$arg" in
    --fetch) fetch=1 ;;
    --all) all=--all ;;
    --tests) tests=--tests ;;
    *) echo "usage: $0 [--fetch] [--all] [--tests]" >&2; exit 2 ;;
  esac
done

out=target/wine
mkdir -p "$out"
out=$(cd "$out" && pwd -P)
tag=$(cat tests/targets/wine.lock)

# 1. The Wine release assets, unpacked once per tag.
if [ "$(cat "$out/.tag" 2>/dev/null || true)" != "$tag" ]; then
  rm -rf "$out/native" "$out/pe" "$out/wine-prefix" "$out/closure.json" "$out/rebased" "$out/catalog"
  for asset in wine-pe-x86_64.tar.zst wine-native.tar.zst wine-prefix.tar.zst; do
    scripts/fetch-artifact.sh "$tag" "$asset" "$out"
  done
  mkdir -p "$out/pe" "$out/native"
  tar -C "$out/pe" -I zstd -xf "$out/wine-pe-x86_64.tar.zst"
  tar -C "$out/native" -I zstd -xf "$out/wine-native.tar.zst"
  # Without --no-same-owner Wine refuses a prefix that isn't owned by you.
  tar -C "$out" --no-same-owner -I zstd -xf "$out/wine-prefix.tar.zst"
  echo "$tag" > "$out/.tag"
fi
wine_bin="$out/native/opt/wine-11.0/bin"
[ -x "$wine_bin/wine" ] || { echo "prepare.sh: $wine_bin/wine missing after unpacking $tag" >&2; exit 1; }

# 2. The Windows programs.
x86_64-w64-mingw32-gcc -O2 -static -Wall -Wextra -Wl,--no-insert-timestamp -o "$out/hello.exe" tests/native/hello.c
x86_64-w64-mingw32-gcc -O2 -static -Wall -Wextra -o "$out/kuser-dump.exe" tests/wine/kuser-dump.c

# 3. KUSER_SHARED_DATA as native Wine 11 lays it out. Native Wine runs on a
# copy of the prefix: it rewrites user.reg and system.reg for the user it runs
# as (the shell folders, the version keys), and the boot test reads the prefix
# as fetched, made for the user runner.
rm -f "$out/kuser.bin"
rm -rf "$out/kuser-prefix"
cp -a "$out/wine-prefix" "$out/kuser-prefix"
rc=0
WINEPREFIX="$out/kuser-prefix" WINEDEBUG=-all TZ=UTC \
  "$wine_bin/wine" "$out/kuser-dump.exe" "$out/kuser.bin" || rc=$?
WINEPREFIX="$out/kuser-prefix" "$wine_bin/wineserver" -k 2>/dev/null || true
rm -rf "$out/kuser-prefix"
if [ "$rc" != 0 ] || [ "$(stat -c %s "$out/kuser.bin" 2>/dev/null || echo 0)" != 4096 ]; then
  echo "prepare.sh: kuser-dump.exe under native Wine failed (exit $rc) or wrote no 4096-byte kuser.bin" >&2
  exit 1
fi
echo "wrote $out/kuser.bin"

# 4. The Unix side.
if [ "$fetch" = 1 ]; then
  utag=$(cat tests/targets/wine-unix.lock)
  [ -n "$utag" ] || { echo "prepare.sh: tests/targets/wine-unix.lock is empty; build without --fetch" >&2; exit 1; }
  rm -rf target/wine-unix
  mkdir -p target/wine-unix
  files="wine-unix.mjs wine-unix.wasm build-info.json"
  for c in native/wine/tests/*.c; do
    n=$(basename "$c" .c)
    files="$files test-$n.mjs test-$n.wasm"
  done
  for f in $files; do
    scripts/fetch-artifact.sh "$utag" "$f" target/wine-unix >/dev/null
  done
else
  native/wine/build.sh
fi

# 5. Packaging for the Unix side.
[ -s "$out/closure.json" ] || scripts/fetch-artifact.sh "$tag" closure.json "$out"
tests/native/build.sh >/dev/null
for p in hello l2_int l2_crt l2_float l2_threads l2_suspend l2_seh; do cp "target/native/$p.exe" "$out/$p.exe"; done
tests/pe/build.sh >/dev/null
cp target/pe/basic.exe "$out/basic.exe"
# The target programs, from tests/targets/targets.lock's release
# (wine-unix.md, section 10).
for p in 7zz.exe coremark.exe; do scripts/fetch-artifact.sh "$(cat tests/targets/targets.lock)" "$p" "$out" >/dev/null; done
cargo build -q --release -p pe-rebase -p x64wasm-cli
cargo build -q --release -p x64wasm-rt -p x64wasm-fp --target wasm32-unknown-unknown
target/release/pe-rebase --tree "$out/pe" --closure "$out/closure.json" --out "$out/rebased"
target/release/pe-rebase --verify --tree "$out/pe" --closure "$out/closure.json" --out "$out/rebased"
target/release/x64wasm bridge --out "$out/bridge.wasm"
node tests/wine/catalog.mjs $all $tests --dir "$out"
echo "ready: $out, target/wine-unix"
