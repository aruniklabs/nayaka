#!/usr/bin/env bash
# Draws icon.svg in the sizes that Linux desktops ask for, and as icon.icns for macOS.
# Needs rsvg-convert and python3. Run it again after a change to the drawing.
set -euo pipefail
cd "$(dirname "$0")"
for size in 16 24 32 48 64 128 256; do rsvg-convert -w "$size" -h "$size" icon.svg -o "${size}x$size.png"; done
rsvg-convert icon.svg -o icon.png
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
# macOS icons keep a free edge, so that they are as large as their neighbours in the Dock.
sed 's/viewBox="0 0 512 512"/viewBox="-62.136 -62.136 636.272 636.272"/' icon.svg > "$tmp/mac.svg"
for size in 32 64 128 256 512 1024; do rsvg-convert -w "$size" -h "$size" "$tmp/mac.svg" -o "$tmp/$size.png"; done
python3 - "$tmp" <<'PY'
import struct, sys
kinds = [("ic11", 32), ("ic12", 64), ("ic07", 128), ("ic13", 256), ("ic08", 256), ("ic14", 512), ("ic09", 512), ("ic10", 1024)]
parts = b""
for kind, size in kinds:
    data = open(f"{sys.argv[1]}/{size}.png", "rb").read()
    parts += kind.encode() + struct.pack(">I", len(data) + 8) + data
open("icon.icns", "wb").write(b"icns" + struct.pack(">I", len(parts) + 8) + parts)
PY
