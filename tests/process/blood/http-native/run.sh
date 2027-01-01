#!/bin/sh
set -eu

root=$(mktemp -d "${TMPDIR:-/tmp}/boundary-native-http.XXXXXX")
trap 'rm -rf "$root"' EXIT
mkdir -p "$root/home" "$root/ws/consumer"
sh scripts/build/blood.sh "$root/source.tar.gz"
tar -xf "$root/source.tar.gz" -C "$root/ws"
cp tests/process/blood/http-native/*.blood examples/snippets/blood/host.blood "$root/ws/consumer/"
echo 'Workspace { members: ["blood", "blood-host/http", "consumer"] }' > "$root/ws/workspace.blood"
(
    cd "$root/ws/consumer"
    HOME="$root/home" "$BLOOD_BIN" build deploy.main -o "$root/server"
)
node --import tsx tests/process/blood/http-native/run.mjs "$root/server"
