#!/bin/sh
set -eu

cd "$(dirname "$0")"
build=$(mktemp -d "${TMPDIR:-/tmp}/boundary-blood-verify.XXXXXX")
trap 'rm -rf "$build"' EXIT
mkdir "$build/runner" "$build/home"
git -C "$BLOOD_SOURCE" archive "$BLOOD_COMMIT" pkg/verify > "$build/pkg.tar"
tar -C "$build" -xf "$build/pkg.tar"
echo 'Workspace { members: ["pkg/verify", "runner"] }' > "$build/workspace.blood"
cp ./*.blood "$build/runner/"
(
    cd "$build/runner"
    HOME="$build/home" "$BLOOD_BIN" build model.main -o "$build/model"
)
node --import tsx crosscheck.ts "$build/model"
