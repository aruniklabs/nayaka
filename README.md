# Nayaka

Nayaka is a desktop app for running several coding agents side by side: Claude Code, Codex, Antigravity, OpenCode, and other agents from the ACP Registry. It talks to them through the [Agent Client Protocol](https://agentclientprotocol.com).

## Features

- Run agents in separate sessions, or put several in one group to discuss, work in parallel, or follow a coordinator.
- Give a session its own copy of your project, review the diff, and merge what you like.
- Send line notes on a diff back to the agent, and return to the checkpoint saved with any message.
- Watch daily costs, set limits, and use several accounts for one agent.
- Share skills and MCP servers between Claude Code, Codex, Antigravity, and OpenCode.
- Automate work with schedules, webhooks, and the `nayaka` command line.

See the [release notes](app-v3/CHANGELOG.md) for the full list.

## Status

Version 0.1.0. Developed and used on Linux x64. Windows and macOS packages are built automatically, but nobody has worked with them yet; see [what is missing there](app-tauri/README.md#not-done-yet).

## Run from source

The app is in `app-tauri`: a Rust program that shows its window in the system's own webview. The window's sources are in `app-v3`, the earlier Electron version.

You need Git, Rust, and Node.js 22.12 or newer. [app-tauri/README.md](app-tauri/README.md) lists the libraries Linux needs.

```sh
(cd app-v3 && npm ci)
node app-tauri/app/ui/build.mjs
(cd app-tauri/app && cargo run)
```

Each agent needs its own account or API key. Antigravity is installed separately.

## First steps

The Board shows these steps until you have done each of them once. Search (Ctrl K) has "Show getting started" to bring them back.

1. Connect an agent. Nayaka installs it for you; sign in when its first session asks.
2. Choose your project folder.
3. Start a session. If the folder uses Git, keep "Work in a separate copy" on.
4. Send your first task. Say what should change, where, and how to check it.
5. Open Review, read the changed lines, then merge or discard.

## Test

```sh
(cd app-v3 && npm run typecheck && npm test)
for c in app-tauri/app app-tauri/crates/*; do (cd $c && cargo test); done
```

## Build a package

```sh
app-tauri/package-linux.sh   # tar.gz in app-tauri/release
```

## License

Nayaka's own code is under the [MIT License](LICENSE). Dependencies keep their own licenses. In particular, `@anthropic-ai/claude-agent-sdk` has separate terms, so check them before you redistribute a package.

Agent names and logos are trademarks of their owners. Nayaka is not affiliated with or endorsed by them.
