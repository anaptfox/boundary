#!/bin/sh
set -eu
root=$(mktemp -d "${TMPDIR:-/tmp}/boundary-protocol.XXXXXX")
trap 'rm -rf "$root"' EXIT
sh scripts/build/blood.sh "$root/source.tar.gz"
tar -xf "$root/source.tar.gz" -C "$root"
mkdir "$root/consumer"
cp tests/process/blood/protocol/*.blood examples/snippets/blood/host.blood "$root/consumer/"
echo 'Workspace { members: ["blood", "consumer"] }' > "$root/workspace.blood"
(
    cd "$root/consumer"
    HOME="$root" "$BLOOD_BIN" build deploy.main -o "$root/protocol"
)
node --import tsx tests/process/blood/protocol/run.mjs "$root/protocol"
