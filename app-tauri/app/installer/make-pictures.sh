#!/usr/bin/env bash
# Draws side.svg and head.svg as the bitmaps of the Windows installer, one for each screen scale,
# and dmg.svg as the background of the macOS disk image, which holds a normal and a Retina picture.
# Needs rsvg-convert and ImageMagick. Run it again after a change to one of the drawings.
set -euo pipefail
cd "$(dirname "$0")"
for name in side head; do
  for scale in 100 125 150 200; do
    rsvg-convert -z "$(awk "BEGIN { print $scale / 100 }")" "$name.svg" | magick - -alpha off -colors 256 -type Palette -compress none "BMP3:$name-$scale.bmp"
  done
done
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
for scale in 1 2; do
  rsvg-convert -z "$scale" dmg.svg | magick - -alpha off -units PixelsPerInch -density "$((72 * scale))" "$tmp/$scale.tiff"
done
magick "$tmp/1.tiff" "$tmp/2.tiff" -compress lzw dmg.tiff
