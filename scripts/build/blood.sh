#!/bin/sh
# Pack both capability-free libraries without compiler state or test fixtures.
set -eu
destination=${1:-dist/boundary-blood.tar.gz}
stage=$(mktemp -d "${TMPDIR:-/tmp}/boundary-pack.XXXXXX")
trap 'rm -rf "$stage"' EXIT
mkdir -p "$(dirname "$destination")"
for package in blood blood-typed; do
    mkdir "$stage/$package"
    for file in "$package"/*.blood; do
        case "$file" in *_tests.blood) continue ;; esac
        cp "$file" "$stage/$package/"
    done
    cp LICENSE NOTICE "$stage/$package/"
done
COPYFILE_DISABLE=1 tar -czf "$stage/package.tar.gz" -C "$stage" blood blood-typed
mv "$stage/package.tar.gz" "$destination"
