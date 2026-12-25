#!/usr/bin/env bash
# On a Mac, after "tauri build --bundles app": puts Nayaka.app into target/release/bundle/dmg/Nayaka_<version>_aarch64.dmg.
# The disk image step of Tauri asks Finder to arrange the window, and build machines often refuse that.
# dmgbuild writes the same arrangement into the image without Finder.
set -euo pipefail
cd "$(dirname "$0")/.."
bundle=${CARGO_TARGET_DIR:-$PWD/app/target}/release/bundle
version=$(sed -n 's/^version = "\(.*\)"/\1/p' app/Cargo.toml | head -1)
tools=$(mktemp -d)
trap 'rm -rf "$tools"' EXIT
python3 -m venv "$tools/venv"
"$tools/venv/bin/pip" install --quiet --disable-pip-version-check dmgbuild==1.6.5 ds-store==1.3.1 mac-alias==2.2.2
mkdir -p "$bundle/dmg"
"$tools/venv/bin/dmgbuild" -s app/installer/dmg.py -D app="$bundle/macos/Nayaka.app" Nayaka "$bundle/dmg/Nayaka_${version}_aarch64.dmg"
ls -l "$bundle/dmg"
