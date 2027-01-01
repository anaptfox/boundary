#!/bin/sh
set -eu
root=$(mktemp -d "${TMPDIR:-/tmp}/boundary-mcp.XXXXXX")
trap 'rm -rf "$root"' EXIT
sh scripts/build/blood.sh "$root/source.tar.gz"
mkdir -p "$root/ws/consumer" "$root/home"
tar -xf "$root/source.tar.gz" -C "$root/ws"
cp tests/process/blood/mcp/*.blood examples/snippets/blood/host.blood "$root/ws/consumer/"
echo 'Workspace { members: ["blood", "blood-host/http", "consumer"] }' > "$root/ws/workspace.blood"
(
    cd "$root/ws/consumer"
    HOME="$root/home" "$BLOOD_BIN" build deploy.main -o "$root/server"
)
node tests/process/blood/mcp/run.mjs "$root/server"
node tests/process/blood/mcp/experimental.mjs "$root/server"
node tests/process/blood/mcp/http.mjs "$root/server"
