# Nayaka on Tauri

The program around the window: Rust, with the system's own webview. The window is built from the sources in `../window`. Nayaka was first built with Electron; that version is in the Git history.

| Part | What it does |
| --- | --- |
| `app` | The program: windows, tray, dialogs, notifications, microphone and speaker, speech engine |
| `app/ui` | Builds the window; `bridge.ts` gives it `window.mao`, its way to call the program |
| `crates/nayaka-services` | Costs, schedules, webhooks, phone access, voice, command line |
| `crates/nayaka-agents` | Sessions with agents over ACP, groups, terminals |
| `crates/nayaka-data` | Saved data, secrets, extensions, the copy of the Electron version's data |
| `crates/nayaka-git` | Git, working copies, files |
| `scripts` | Makes the packages and checks them |

## Run and test

You need Rust, Node.js 22, CMake and a C++ compiler (for the speech engine), and on Linux WebKitGTK 4.1, libayatana-appindicator and ALSA (`alsa-lib`, or `libasound2-dev` on Debian). Run cargo inside this folder: `.cargo/config.toml` has settings the program needs.

```sh
(cd ../window && npm ci)          # the window's sources and build tool
node app/ui/build.mjs
(cd app && cargo run)
for c in app crates/*; do (cd $c && cargo test && cargo clippy --all-targets -- -D warnings); done
```

`scripts/package-linux.sh` makes an archive for Linux that runs from any folder. On a push to the branch `tauri`, GitHub Actions (`.github/workflows/packages.yml`) makes the Windows installer, the macOS disk image (macOS 11 or later, Apple processors) and the Linux packages: deb, rpm and AppImage, for Ubuntu 24.04, Debian 13, Fedora 40 or later. The look and the texts of the Windows installer, and the window of the macOS disk image, are in `app/installer`; run `make-pictures.sh` there after a change to one of the drawings. `scripts/make-dmg.sh` makes that disk image on a Mac. When GitHub has no free Mac, start `codemagic.yaml` by hand on Codemagic. `app/icons/make-icons.sh` does the same for the icon. Software centers on Linux read `app/id.aruniklabs.nayaka.metainfo.xml`; a new version goes on top of its releases. `node scripts/check-speech.mjs <program>` lets a finished program turn a recording into text. What is inside the packages from others is in `THIRD-PARTY.md`; run `node scripts/third-party.mjs` after a change of dependencies.

## Data

Data is in `id.aruniklabs.nayaka` in the system's config folder. On the first start the data of the Electron version is copied there. The old folder is only read, so both versions can be used side by side; after the copy they no longer share sessions.

Claude Code and Codex run with your own Node.js and your own `claude` and `codex`. The Install button in the app adds the small adapter they need.

## Agents and speech models

Nothing of these is in the package, and nothing is downloaded until the user clicks. Install (Settings › Agents) runs the official installer of the agent, or downloads the version named in the ACP registry. Download (Settings › Voice) gets a speech model from its page on Hugging Face and compares it with the checksum in `crates/nayaka-services/src/speech-models.json`. Dictation then works without the internet. With Cloud chosen, the recordings go to the voice service of the user.

## Not done yet

- Voice was tried on Linux with a made-up microphone and the smallest model. On Windows the microphone was tried by hand and works. On macOS only the speech engine is tested.
- Memory: on a virtual display it uses about as much as the Electron version (320 MB and 309 MB). Not measured on a real screen.
- Windows and macOS: GitHub builds, tests and starts them, and both were tried by hand. On both, a click on a notification does nothing, and Design Mode adds no picture. The packages are not signed, so macOS asks again after every update if Nayaka may use its password in the Keychain.
