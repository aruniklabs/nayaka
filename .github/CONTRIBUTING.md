# Contributing to Nayaka

Thank you for helping. Nayaka is maintained by one person, so small changes with one purpose are the easiest to review.

Did you find a security problem? Do not open an issue. Report it privately, as described in [SECURITY.md](SECURITY.md).

## What to send

- **A bug:** [open an issue](https://github.com/aruniklabs/nayaka/issues/new/choose) with the steps to see it. A small fix for an obvious bug can come without an issue.
- **A new feature:** open an issue first and wait for an answer before you build it. A pull request for a feature that was not discussed can be closed.
- **Windows and macOS:** nobody has worked with these packages of the Tauri version yet. A report of what works and what does not is very useful.

## Run from source

The app is in `app-tauri`: a Rust program that shows its window in the system's own webview. The sources of the window are in `window`. [app-tauri/README.md](../app-tauri/README.md) explains the parts.

You need Git, Rust, Node.js 22.12 or newer, CMake, and a C++ compiler. On Linux you also need the development files of WebKitGTK 4.1, libayatana-appindicator, and ALSA.

```sh
(cd window && npm ci)
node app-tauri/app/ui/build.mjs
(cd app-tauri/app && cargo run)
```

Run cargo inside `app-tauri`, because `app-tauri/.cargo/config.toml` has settings the program needs. After a change in `window/src`, run the second command again.

Nayaka started this way uses the same data folder as an installed one. To keep them apart on Linux, start it with another `XDG_CONFIG_HOME`.

## Test

Run the part you changed:

```sh
(cd window && npm run typecheck && npm test)      # the window
for c in app-tauri/app app-tauri/crates/*; do     # the Rust program
  (cd "$c" && cargo test && cargo clippy --all-targets -- -D warnings)
done
```

GitHub builds the packages and tests them on Windows and macOS only after a change is merged, so say in the pull request what you ran and on which system.

## Rules for code

- Fix one problem per pull request. Leave out unrelated cleanup.
- Add a test when a mistake could go unnoticed, such as in parsing, saved data, permissions, or Git.
- Remember all three systems. Do not build paths or commands that work only on Linux.
- Write texts for the window in short, plain English. Older texts are Indonesian in the source and get their English from `window/src/renderer/i18n-en.ts`.
- Explain in a comment why something is needed, not what the line does.
- After a change of dependencies, run `node app-tauri/third-party.mjs` and add the new `THIRD-PARTY.md`.
- You may use AI agents. Read and test the result yourself before you send it.

## Pull requests

Send it to the branch `tauri`. Say what changes for the user, why, and how you checked it. Add a picture when the window changes. Leave the version number alone; it changes with a release.

Your contribution is published under the [MIT License](../LICENSE).
