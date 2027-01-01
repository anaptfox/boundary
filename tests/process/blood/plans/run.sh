#!/bin/sh
set -eu
cd "$(dirname "$0")"
build=$(mktemp -d "${TMPDIR:-/tmp}/boundary-blood-plans.XXXXXX")
trap 'rm -rf "$build"' EXIT
mkdir "$build/boundary" "$build/plans" "$build/home"
cp ../../../../blood/*.blood "$build/boundary/"
cp ./*.blood "$build/plans/"
echo 'Workspace { members: ["boundary", "plans"] }' > "$build/workspace.blood"
(cd "$build/plans" && HOME="$build/home" "${BLOOD_BIN:-blood}" build plans.main -o "$build/runner")
node check.mjs "$build/runner"
