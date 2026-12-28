#!/bin/sh
set -eu

cd "$(dirname "$0")"
build=$(mktemp -d "${TMPDIR:-/tmp}/boundary-blood-core.XXXXXX")
trap 'rm -rf "$build"' EXIT
mkdir "$build/runner" "$build/home"
# regex declares verify as a test dependency, so resolve both in the same workspace.
git -C "$BLOOD_SOURCE" archive "$BLOOD_COMMIT" pkg/regex pkg/verify > "$build/pkg.tar"
tar -C "$build" -xf "$build/pkg.tar"
echo 'Workspace { members: ["pkg/regex", "pkg/verify", "runner"] }' > "$build/workspace.blood"
cp ./*.blood "$build/runner/"
(
    cd "$build/runner"
    HOME="$build/home" "$BLOOD_BIN" build boundary_core.main -o "$build/core"
)
node --import tsx check.ts "$build/core"
