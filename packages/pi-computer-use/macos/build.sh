#!/bin/bash
# Build from the Git trees of libs/cua-driver and libs/cua in trycua/cua at
# 953083a02ae04b49f05f96cb560363a27669775d (cua-driver-rs-v0.65.0).
set -euo pipefail
[[ $(uname -s) == Darwin && $# == 2 ]] || { echo "Usage on macOS: bash build.sh CUA_REPOSITORY NEW_OUTPUT_DIRECTORY" >&2; exit 2; }
driver=e21c725364e4d189673384bc8642f8cdd4af1d9d
cua=0ecfac5731e86d4bb2f6facdcfe3bda2aead4424
images=6b3286623e2e9dc349be9cd259b4f8ab12f65961
patch="$(cd "$(dirname "$0")" && pwd)/guard.patch"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
mkdir "$tmp/cua-driver" "$tmp/cua"
mkdir "$tmp/images"
git --no-replace-objects -C "$1" cat-file blob "$images" > "$tmp/images/sandbox-images.json"
git --no-replace-objects -C "$1" archive "$driver" | tar -xf - -C "$tmp/cua-driver"
git --no-replace-objects -C "$1" archive "$cua" | tar -xf - -C "$tmp/cua"
mkdir -m 700 "$2"
out="$(cd "$2" && pwd)"
cd "$tmp/cua-driver/rust"
git apply --check "$patch"
git apply "$patch"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$tmp/target}"
cargo +stable test --locked -p platform-macos --lib background_press_needs_the_key_window_only_in_a_native_background_app
cargo +stable build --locked -p cua-driver
install -m 755 "$CARGO_TARGET_DIR/debug/cua-driver" "$out/cua-driver"
"$out/cua-driver" --version
