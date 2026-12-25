# The window of the macOS disk image, for dmgbuild. ../../scripts/make-dmg.sh starts it from app-tauri.
app = defines["app"]
format = "UDZO"
compression_level = 9
files = [app]
symlinks = {"Applications": "/Applications"}
# No hide_extensions: its mark on the app breaks the strict check of the signature.
icon = "app/icons/icon.icns"
# Finder writes the names below the icons in black or in white. The rust ribbon in the picture is readable with both.
background = "app/installer/dmg.tiff"
window_rect = ((200, 160), (660, 440))
icon_size = 128
text_size = 14
icon_locations = {"Nayaka.app": (180, 236), "Applications": (480, 236)}
