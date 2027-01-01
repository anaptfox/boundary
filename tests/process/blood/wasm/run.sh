#!/bin/sh
set -eu
root=$(mktemp -d "${TMPDIR:-/tmp}/boundary-wasm.XXXXXX")
trap 'rm -rf "$root"' EXIT
command -v "${BLOOD_WASM_LD:-wasm-ld}" >/dev/null || { echo "blocked: set BLOOD_WASM_LD to wasm-ld 23 or newer" >&2; exit 1; }
sh scripts/build/blood.sh "$root/source.tar.gz"
tar -xf "$root/source.tar.gz" -C "$root"
mkdir "$root/consumer"
cp tests/process/blood/wasm/*.blood "$root/consumer/"
echo 'Workspace { members: ["blood", "consumer"] }' > "$root/workspace.blood"
(
    cd "$root/consumer"
    HOME="$root" "$BLOOD_BIN" build checker.compare --release --target wasm32-unknown-unknown --emit cdylib -o "$root/checker.wasm"
)
if [ "${1:-}" = "--bench" ]; then
    mkdir "$root/native"
    cp tests/process/blood/wasm/native/*.blood "$root/native/"
    echo 'Workspace { members: ["blood", "native"] }' > "$root/workspace.blood"
    (
        cd "$root/native"
        HOME="$root" "$BLOOD_BIN" build measure.main --release -o "$root/measure"
    )
fi
node --import tsx tests/process/blood/wasm/run.mjs "$root/checker.wasm" "$@"
