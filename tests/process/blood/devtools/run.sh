#!/bin/sh
set -eu
root=$(mktemp -d "${TMPDIR:-/tmp}/boundary-blood-devtools.XXXXXX")
trap 'rm -rf "$root"' EXIT
mkdir -p "$root/ws/devtools_proof" "$root/home"
sh scripts/build/blood.sh "$root/source.tar.gz"
tar -xf "$root/source.tar.gz" -C "$root/ws"
cp tests/process/blood/devtools/*.blood "$root/ws/devtools_proof/"
echo 'Workspace { members: ["blood", "devtools_proof"] }' > "$root/ws/workspace.blood"
(
    cd "$root/ws/devtools_proof"
    HOME="$root/home" "${BLOOD_BIN:-blood}" build devtools_proof.main -o "$root/devtools_proof"
)
node --import tsx tests/process/blood/devtools/check.mjs "$root/devtools_proof"
