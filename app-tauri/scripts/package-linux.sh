#!/usr/bin/env bash
# Builds release/nayaka-<version>-linux-<arch>.tar.gz. Unpack it anywhere and start usr/bin/nayaka.
set -euo pipefail
cd "$(dirname "$0")/.."
version=$(sed -n 's/^version = "\(.*\)"/\1/p' app/Cargo.toml | head -1)
arch=$(uname -m)
target=${CARGO_TARGET_DIR:-$PWD/app/target}
# The program must not carry the folders, and so the user name, of the computer that built it.
source=$(realpath ..)
export RUSTFLAGS="${RUSTFLAGS:-} --remap-path-prefix=$HOME=/build --remap-path-prefix=$source=/build/nayaka"
maps="-ffile-prefix-map=$HOME=/build -ffile-prefix-map=$source=/build/nayaka -ffile-prefix-map=$target=/build/target"
export CFLAGS="${CFLAGS:-} $maps" CXXFLAGS="${CXXFLAGS:-} $maps"
node app/ui/build.mjs
cargo build --release --locked --manifest-path app/Cargo.toml
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
root=$dir/nayaka-$version
install -Dm755 "$target/release/nayaka" "$root/usr/bin/nayaka"
install -Dm644 app/icons/icon.png "$root/usr/share/icons/hicolor/512x512/apps/nayaka.png"
for icon in app/icons/*x*.png; do install -Dm644 "$icon" "$root/usr/share/icons/hicolor/$(basename "$icon" .png)/apps/nayaka.png"; done
install -Dm644 app/nayaka.desktop "$root/usr/share/applications/nayaka.desktop"
# Tauri calls the desktop file of the other packages Nayaka.desktop.
install -d "$root/usr/share/metainfo"
sed 's/Nayaka\.desktop/nayaka.desktop/' app/id.aruniklabs.nayaka.metainfo.xml > "$root/usr/share/metainfo/id.aruniklabs.nayaka.metainfo.xml"
install -Dm644 ../LICENSE "$root/usr/share/licenses/nayaka/LICENSE"
install -Dm644 THIRD-PARTY.md "$root/usr/share/licenses/nayaka/THIRD-PARTY.md"
node scripts/check-package.mjs "$root"
if grep -qaF -e "$source/" -e "$target/" "$root/usr/bin/nayaka"; then echo "The program names the folder it was built in."; exit 1; fi
mkdir -p release
tar -C "$dir" --owner=0 --group=0 -czf "release/nayaka-$version-linux-$arch.tar.gz" "nayaka-$version"
ls -lh "release/nayaka-$version-linux-$arch.tar.gz"
