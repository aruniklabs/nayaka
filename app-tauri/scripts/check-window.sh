#!/usr/bin/env bash
# scripts/check-window.sh <picture.png> <program> [arguments]
# Starts a Linux program with its own home folder, D-Bus and screen. Fails when no window named Nayaka is there after 20 s.
set -euo pipefail
picture=$(realpath -m "$1"); shift
home=$(mktemp -d)
# A service the program started can still be writing there.
trap 'rm -rf "$home" 2> /dev/null || { sleep 2; rm -rf "$home"; } || true' EXIT
mkdir -m 700 "$home/run"
env -u WAYLAND_DISPLAY HOME="$home" XDG_RUNTIME_DIR="$home/run" XDG_CONFIG_HOME="$home/.config" XDG_DATA_HOME="$home/.local/share" XDG_CACHE_HOME="$home/.cache" GDK_BACKEND=x11 \
  dbus-run-session -- xvfb-run -a -s "-screen 0 1280x800x24" bash -c '
    picture=$1; shift
    "$@" & app=$!
    sleep 20
    import -window root "$picture"
    ok=0
    kill -0 $app || { echo "Nayaka stopped by itself"; ok=1; }
    xdotool search --name "^Nayaka$" > /dev/null || { echo "Nayaka has no window"; ok=1; }
    pkill -TERM -P $app || true
    kill $app 2> /dev/null || true
    exit $ok' _ "$picture" "$@" 2> "$home/errors" || { tail -30 "$home/errors"; exit 1; }
echo "Window: Nayaka"
