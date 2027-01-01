#!/bin/sh
set -eu
root=$(mktemp -d "${TMPDIR:-/tmp}/boundary-blood-bus.XXXXXX")
trap 'rm -rf "$root"' EXIT
mkdir -p "$root/ws/bus" "$root/home"
sh scripts/build/blood.sh "$root/source.tar.gz"
tar -xf "$root/source.tar.gz" -C "$root/ws"
cp tests/process/blood/bus/*.blood "$root/ws/bus/"
echo 'Workspace { members: ["blood", "blood-host/bus", "bus"] }' > "$root/ws/workspace.blood"
(
    cd "$root/ws/bus"
    HOME="$root/home" "${BLOOD_BIN:-blood}" build bus.main -o "$root/service"
)
node --import tsx tests/process/blood/bus/check.mjs "$root/service"
