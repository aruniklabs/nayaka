#!/bin/sh
# Installs the newest Nayaka on Linux: the package for this system, or the AppImage where there is none.
#   curl -fsSL https://raw.githubusercontent.com/aruniklabs/nayaka/tauri/install.sh | sh
set -eu

main() {
  repo=https://github.com/aruniklabs/nayaka
  stop() { echo "nayaka: $*" >&2; exit 1; }
  has() { command -v "$1" >/dev/null 2>&1; }

  [ "$(uname -s)" = Linux ] || stop "this script is for Linux. Other systems: $repo/releases"
  [ "$(uname -m)" = x86_64 ] || stop "there is only a package for x86_64, not for $(uname -m)."
  has curl || stop "curl is missing."
  glibc=$(getconf GNU_LIBC_VERSION 2>/dev/null | cut -d' ' -f2) || true
  [ -n "$glibc" ] || stop "this system does not use glibc."
  [ "$(printf '%s\n' 2.39 "$glibc" | sort -V | head -n1)" = 2.39 ] || stop "glibc 2.39 or later is needed, this system has $glibc."

  if [ "$(id -u)" = 0 ]; then root=; else root=sudo; fi
  if [ -e /run/ostree-booted ]; then kind=AppImage
  elif has apt-get; then kind=deb
  elif has dnf; then kind=rpm
  elif has pacman; then kind=pkg.tar.zst
  else kind=AppImage; fi
  [ "$kind" = AppImage ] || [ -z "$root" ] || has sudo || stop "sudo is missing. Run this as root."

  new=$(curl -fsSL -o /dev/null -w '%{url_effective}' "$repo/releases/latest")
  tag=${new##*/}
  dir=$(mktemp -d)
  trap 'rm -rf "$dir"' EXIT
  chmod 755 "$dir" # apt reads the file as another user
  curl -fsSL -o "$dir/SHA256SUMS" "$repo/releases/download/$tag/SHA256SUMS"
  file=$(awk '{ sub(/^\*/, "", $2); print $2 }' "$dir/SHA256SUMS" | grep "\.$kind\$" | head -n1) || true
  [ -n "$file" ] || stop "release $tag has no $kind file."

  echo "Nayaka $tag: $file"
  curl -fL --progress-bar -o "$dir/$file" "$repo/releases/download/$tag/$file"
  (cd "$dir" && grep "$file\$" SHA256SUMS | sha256sum -c - >/dev/null) || stop "$file is damaged. Nothing was installed."

  # The questions of the package tools need the keyboard, not the script on standard input.
  if (: </dev/tty) 2>/dev/null; then input=/dev/tty yes=; else input=/dev/null yes=1; fi
  # A release can get new files under the same version. Without these words apt and dnf would keep the old ones.
  verb=install
  if [ "$kind" = rpm ] && rpm -q --quiet "nayaka-${tag#v}"; then verb=reinstall; fi
  case $kind in
    deb) $root apt-get update && $root apt-get install --reinstall ${yes:+-y} "$dir/$file" <$input ;;
    rpm) $root dnf $verb ${yes:+-y} "$dir/$file" <$input ;;
    pkg.tar.zst) $root pacman -U ${yes:+--noconfirm} "$dir/$file" <$input ;;
    AppImage)
      bin=$HOME/.local/bin
      mkdir -p "$bin"
      install -m 755 "$dir/$file" "$bin/nayaka"
      # The other packages bring a menu entry with an icon. An AppImage only carries them inside.
      share=${XDG_DATA_HOME:-$HOME/.local/share}
      if (cd "$dir" && "$bin/nayaka" --appimage-extract 'usr/share/*' >/dev/null 2>&1) && [ -f "$dir/squashfs-root/usr/share/applications/Nayaka.desktop" ]; then
        for icon in "$dir"/squashfs-root/usr/share/icons/hicolor/*/apps/nayaka.png; do
          size=$(basename "${icon%/apps/nayaka.png}")
          mkdir -p "$share/icons/hicolor/$size/apps"
          install -m 644 "$icon" "$share/icons/hicolor/$size/apps/nayaka.png"
        done
        mkdir -p "$share/applications"
        sed "s|^Exec=.*|Exec=\"$bin/nayaka\"|" "$dir/squashfs-root/usr/share/applications/Nayaka.desktop" >"$share/applications/Nayaka.desktop"
      fi
      echo "The program is $bin/nayaka"
      case ":$PATH:" in *":$bin:"*) ;; *) echo "$bin is not in PATH, so in a terminal use the full name." ;; esac ;;
  esac
  echo "Nayaka $tag is installed. Open it from the app menu."
}

main
