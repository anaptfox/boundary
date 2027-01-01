#!/bin/sh
set -eu
root=$(mktemp -d "${TMPDIR:-/tmp}/boundary-blood-bus.XXXXXX")
trap 'rm -rf "$root"' EXIT
mkdir -p "$root/ws/boundary" "$root/ws/bus" "$root/home"
cp blood/*.blood "$root/ws/boundary/"
cp tests/process/blood/bus/*.blood "$root/ws/bus/"
echo 'Workspace { members: ["boundary", "bus"] }' > "$root/ws/workspace.blood"
(
    cd "$root/ws/bus"
    HOME="$root/home" "${BLOOD_BIN:-blood}" build bus.main -o "$root/service"
)
node --import tsx tests/process/blood/bus/check.mjs "$root/service"
