#!/bin/sh
set -eu

script_dir=$(CDPATH= cd -- "$(dirname "$0")" && pwd)
repo_root=$(CDPATH= cd -- "$script_dir/../../../.." && pwd)
blood_bin="${BLOOD_BIN:-blood}"

engine_bin="${BOUNDARY_BLOOD_WASM_ENGINE:-}"
if [ -z "$engine_bin" ]; then
    cargo build --locked --manifest-path "$repo_root/blood-wasm-host/engine/Cargo.toml" --target-dir "$repo_root/target"
    engine_bin="$repo_root/target/debug/boundary-blood-wasm-engine"
fi
[ -x "$engine_bin" ] || { echo "missing executable native wasm engine: $engine_bin" >&2; exit 1; }

ws=$(mktemp -d "${TMPDIR:-/tmp}/boundary-blood-wasm-host.XXXXXX")
home=$(mktemp -d "${TMPDIR:-/tmp}/boundary-blood-wasm-host-home.XXXXXX")
trap 'rm -rf "$ws" "$home"' EXIT

mkdir -p "$ws/proof"
(cd "$repo_root" && sh scripts/build/blood.sh "$ws/source.tar.gz")
tar -xf "$ws/source.tar.gz" -C "$ws"
cp "$script_dir"/*.blood "$ws/proof/"
echo 'Workspace { members: ["blood", "blood-wasm-host", "proof"] }' > "$ws/workspace.blood"

(cd "$ws/proof" && HOME="$home" "$blood_bin" build wasm_host_proof.main -o "$ws/proof-runner")
BOUNDARY_REPO_ROOT="$repo_root" BOUNDARY_BLOOD_WASM_ENGINE="$engine_bin" "$ws/proof-runner"
