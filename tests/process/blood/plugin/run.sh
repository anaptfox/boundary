#!/bin/sh
set -eu
cd "$(dirname "$0")"
build=$(mktemp -d "${TMPDIR:-/tmp}/boundary-blood-plugin.XXXXXX")
trap 'rm -rf "$build"' EXIT
mkdir "$build/boundary" "$build/plugin" "$build/home"
cp ../../../../blood/*.blood "$build/boundary/"
cp ./*.blood "$build/plugin/"
echo 'Workspace { members: ["boundary", "plugin"] }' > "$build/workspace.blood"
(cd "$build/plugin" && HOME="$build/home" "${BLOOD_BIN:-blood}" build plugin.main -o "$build/runner")
node check.mjs "$build/runner"
