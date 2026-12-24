#!/usr/bin/env bash
# Builds release/nayaka-<version>-linux-<arch>.tar.gz. Unpack it anywhere and start usr/bin/nayaka.
set -euo pipefail
cd "$(dirname "$0")"
version=$(sed -n 's/^version = "\(.*\)"/\1/p' app/Cargo.toml | head -1)
arch=$(uname -m)
target=${CARGO_TARGET_DIR:-$PWD/app/target}
# The program must not carry the folders, and so the user name, of the computer that built it.
export RUSTFLAGS="${RUSTFLAGS:-} --remap-path-prefix=$HOME=/build"
export CFLAGS="${CFLAGS:-} -ffile-prefix-map=$HOME=/build" CXXFLAGS="${CXXFLAGS:-} -ffile-prefix-map=$HOME=/build"
node app/ui/build.mjs
cargo build --release --locked --manifest-path app/Cargo.toml
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
root=$dir/nayaka-$version
install -Dm755 "$target/release/nayaka" "$root/usr/bin/nayaka"
install -Dm644 app/icons/icon.png "$root/usr/share/icons/hicolor/512x512/apps/nayaka.png"
install -Dm644 app/nayaka.desktop "$root/usr/share/applications/nayaka.desktop"
install -Dm644 ../LICENSE "$root/usr/share/licenses/nayaka/LICENSE"
install -Dm644 THIRD-PARTY.md "$root/usr/share/licenses/nayaka/THIRD-PARTY.md"
node check-package.mjs "$root"
mkdir -p release
tar -C "$dir" --owner=0 --group=0 -czf "release/nayaka-$version-linux-$arch.tar.gz" "nayaka-$version"
ls -lh "release/nayaka-$version-linux-$arch.tar.gz"
