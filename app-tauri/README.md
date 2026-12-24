# Nayaka on Tauri

The same Nayaka as `../app-v3`, with the main process written in Rust and the system's own webview instead of Electron. The window is built from the sources in `../app-v3/src/renderer`.

| Part | What it does |
| --- | --- |
| `app` | The program: windows, tray, dialogs, notifications |
| `app/ui` | Builds the window; `bridge.ts` gives it the same `window.mao` as Electron's preload script |
| `crates/nayaka-services` | Costs, schedules, webhooks, phone access, voice, command line |
| `crates/nayaka-agents` | Sessions with agents over ACP, groups, terminals |
| `crates/nayaka-data` | Saved data, secrets, extensions, the copy of the Electron version's data |
| `crates/nayaka-git` | Git, working copies, files |

## Run and test

You need Rust, Node.js 22, and on Linux WebKitGTK 4.1 and libayatana-appindicator. Voice also needs the GStreamer plugins (`gst-plugins-good` on Arch).

```sh
(cd ../app-v3 && npm ci)          # the window's sources and build tool
node app/ui/build.mjs
(cd app && cargo run)
for c in app crates/*; do (cd $c && cargo test && cargo clippy --all-targets -- -D warnings); done
```

`./package-linux.sh` makes a package for Linux. GitHub Actions makes the Windows installer and the macOS disk image (`.github/workflows/packages.yml`) on a push to the branch `tauri`.

## Data

Data is in `id.aruniklabs.nayaka` in the system's config folder. On the first start the data of the Electron version is copied there. The old folder is only read, so both versions can be used side by side; after the copy they no longer share sessions.

Claude Code and Codex run with your own Node.js and your own `claude` and `codex`. The Install button in the app adds the small adapter they need.

## Not done yet

- Voice in a real window: recording and playback were not tested.
- Memory: on a virtual display it uses about as much as the Electron version (320 MB and 309 MB). Not measured on a real screen.
- Windows and macOS: never built or tested. Secrets cannot be stored there, a click on a notification does nothing, and Design Mode adds no picture.
