#!/bin/sh
# Keep the optional Blood toolchain out of normal package builds.
set -eu

blocked() {
    echo "blocked: $1 (see docs/guides/blood.md)" >&2
    exit 1
}

BLOOD_BIN=$(command -v "${BLOOD_BIN:-blood}") || blocked "install Blood 0.0.19 or set BLOOD_BIN"
case "$BLOOD_BIN" in
    /*) ;;
    *) BLOOD_BIN="$PWD/$BLOOD_BIN" ;;
esac
version=$("$BLOOD_BIN" --version) || blocked "cannot run $BLOOD_BIN"
case "$version" in
    'blood 0.0.19'|'blood 0.0.19 '*) ;;
    *) blocked "expected Blood 0.0.19, found $version" ;;
esac
export BLOOD_BIN

if [ "$1" = "--native" ]; then
    shift
    exec "$BLOOD_BIN" "$@"
fi

if [ "$1" = "--source" ]; then
    shift
    BLOOD_COMMIT=2d107f137191b2c89b36998034017627a48fbf34
    [ -n "${BLOOD_SOURCE:-}" ] || blocked "set BLOOD_SOURCE to a Blood v0.0.19 checkout"
    BLOOD_SOURCE=$(cd "$BLOOD_SOURCE" && pwd) || blocked "cannot open BLOOD_SOURCE"
    revision=$(git -C "$BLOOD_SOURCE" rev-parse --verify HEAD) || blocked "cannot verify BLOOD_SOURCE"
    [ "$revision" = "$BLOOD_COMMIT" ] || blocked "expected Blood source $BLOOD_COMMIT, found $revision"
    export BLOOD_SOURCE BLOOD_COMMIT
fi
exec "$@"
