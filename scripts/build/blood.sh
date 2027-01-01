#!/bin/sh
# Package production sources only. Host packages are opt-in workspace members.
set -eu
destination=${1:-dist/boundary-blood.tar.gz}
stage=$(mktemp -d "${TMPDIR:-/tmp}/boundary-pack.XXXXXX")
trap 'rm -rf "$stage"' EXIT
mkdir -p "$(dirname "$destination")"
set -- blood blood-typed blood-host/http blood-host/bus blood-control blood-wasm-host
for package do
    mkdir -p "$stage/$package"
    for file in "$package"/*.blood; do
        case "$file" in *_tests.blood) continue ;; esac
        cp "$file" "$stage/$package/"
    done
    cp LICENSE NOTICE "$stage/$package/"
done
# The optional component engine is an independent executable. Ship its
# locked sources so consumers can build it for their own platform.
engine=blood-wasm-host/engine
mkdir -p "$stage/$engine/src"
cp "$engine/Cargo.toml" "$engine/Cargo.lock" "$stage/$engine/"
cp "$engine"/src/*.rs "$stage/$engine/src/"
COPYFILE_DISABLE=1 tar -czf "$stage/package.tar.gz" -C "$stage" "$@"
mv "$stage/package.tar.gz" "$destination"
