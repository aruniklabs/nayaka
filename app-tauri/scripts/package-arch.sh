#!/usr/bin/env bash
# Builds release/nayaka-<version>-1-<arch>.pkg.tar.zst on Arch Linux. PACKAGER names who made it.
set -euo pipefail
cd "$(dirname "$0")/.."
version=$(sed -n 's/^version = "\(.*\)"/\1/p' app/Cargo.toml | head -1)
arch=$(uname -m)
bash scripts/package-linux.sh
# makepkg keeps the permissions of its folder, and not every disk has them.
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
cp "release/nayaka-$version-linux-$arch.tar.gz" "$dir/"
cat > "$dir/PKGBUILD" <<PKG
pkgname=nayaka
pkgver=$version
pkgrel=1
pkgdesc='Run coding agents side by side'
arch=('$arch')
url='https://github.com/aruniklabs/nayaka'
license=('MIT')
depends=('gtk3' 'webkit2gtk-4.1' 'alsa-lib' 'cairo' 'libayatana-appindicator')
source=('nayaka-$version-linux-$arch.tar.gz')
sha256sums=('$(sha256sum "$dir"/*.tar.gz | cut -d' ' -f1)')
options=('!strip' '!debug')

package() {
  cp -a "\$srcdir/nayaka-\$pkgver/usr" "\$pkgdir/"
}
PKG
# The program is finished, so the packages it needs do not have to be installed here.
(cd "$dir" && PKGDEST="$dir" PKGEXT=.pkg.tar.zst makepkg --nodeps)
package=nayaka-$version-1-$arch.pkg.tar.zst
mkdir "$dir/check"
bsdtar -xf "$dir/$package" -C "$dir/check"
rm "$dir"/check/.[A-Z]*
node scripts/check-package.mjs "$dir/check"
cp "$dir/$package" release/
ls -lh "release/$package"
