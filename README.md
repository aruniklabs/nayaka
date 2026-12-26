<p align="center">
  <img src="app-tauri/app/icons/icon.png" width="80" height="80" alt="">
</p>

<h1 align="center">Nayaka</h1>

<p align="center">One desktop window for all your coding agents.</p>

<p align="center">
  <a href="https://aruniklabs.github.io/nayaka/"><strong>Website</strong></a> ·
  <a href="https://github.com/aruniklabs/nayaka/releases">Download</a> ·
  <a href="#install">Install</a> ·
  <a href="#first-steps">First steps</a> ·
  <a href="CHANGELOG.md">Release notes</a> ·
  <a href=".github/CONTRIBUTING.md">Contributing</a> ·
  <a href=".github/SECURITY.md">Security</a>
</p>

<p align="center">
  <img src=".github/readme/sessions.webp" width="100%" alt="Nayaka with seven sessions in two sample projects. Claude Code has finished, and its changed lines are open next to the conversation. Two other sessions wait for permission.">
</p>

Nayaka runs the coding agents on your computer side by side. You see what each one is doing, read its changes, and decide what reaches your code.

It works with Claude Code, Codex, Antigravity, OpenCode, and other agents from the ACP Registry. It talks to them through the [Agent Client Protocol](https://agentclientprotocol.com). Each agent uses your own account or API key.

## What you get

- **Sessions side by side.** Run agents in separate sessions, or put several in one group to discuss, work in parallel, or follow a coordinator.
- **A copy per session.** A session can work in its own copy of your project. Review the diff, then merge what you like.
- **Review that goes back.** Send notes on changed lines to the agent, or return to the checkpoint saved with a message. Checkpoints need a folder that uses Git; the last 200 of a session are kept.
- **Costs in view.** Watch daily costs, set a daily limit, and use several accounts for Claude Code, Codex, or Antigravity. The limit counts only costs that an agent reports in US dollars, not estimates.
- **Shared tools.** Give Claude Code, Codex, Antigravity, and OpenCode the same skills and MCP servers.
- **Automation.** Use schedules, webhooks, and the `nayaka` command line.
- **Phone access.** Follow sessions and answer questions from your phone, over your home network or a private VPN.

## Install

On Linux, this command installs the package for your system, or the AppImage if there is none. [Read the script](install.sh) first if you like.

```sh
curl -fsSL https://raw.githubusercontent.com/aruniklabs/nayaka/tauri/install.sh | sh
```

On macOS, with [Homebrew](https://brew.sh):

```sh
brew install --cask aruniklabs/tap/nayaka
```

Or get the file for your system from [Releases](https://github.com/aruniklabs/nayaka/releases).

| System | File | Install |
| --- | --- | --- |
| Ubuntu 24.04, Debian 13 or later | `.deb` | `sudo apt install ./Nayaka_*_amd64.deb` |
| Fedora 40 or later | `.rpm` | `sudo dnf install ./Nayaka-*.x86_64.rpm` |
| Arch, CachyOS | `.pkg.tar.zst` | `sudo pacman -U nayaka-*.pkg.tar.zst` |
| Other Linux with glibc 2.39 or later | `.AppImage` | `chmod +x Nayaka_*.AppImage`, then open it |
| Windows, 64-bit | `-setup.exe` | Open it |
| macOS 11 or later, Apple processors | `.dmg` | Open it and drag Nayaka to Applications |

The packages are not signed by a known developer. macOS stops Nayaka the first time, and Windows may do so too. To open it:

- **Windows:** if you see "Windows protected your PC", choose More info, then Run anyway.
- **macOS:** open Nayaka once and close the message. Then go to System Settings › Privacy & Security and choose Open Anyway. On macOS 11 and 12 this is in System Preferences › Security & Privacy › General.

## First steps

The Board shows these steps until you have done each of them once, or hide them. Search (Ctrl K) has "Show getting started" to bring them back.

1. Connect an agent. Nayaka installs it for you; sign in when its first session asks. Claude Code, Codex, and OpenCode need [Node.js](https://nodejs.org) 22 or newer on your computer first.
2. Choose your project folder.
3. Start a session. If the folder uses Git, keep "Work in a separate copy" on.
4. Send your first task. Say what should change, where, and how to check it.
5. Open Review, read the changed lines, then merge or discard.

## Known limits

Nayaka is developed on Linux x64. The Windows and macOS packages are built, tested and started automatically, and both were also tried by hand and work.

- **Windows and macOS:** the microphone was tried on Windows, not yet on macOS. After an update, macOS asks once if Nayaka may use its password in the Keychain: choose Always Allow, or saved tokens stay closed. [What is missing](app-tauri/README.md#not-done-yet) has the full list.
- **Phone access has no HTTPS.** Use it only on your home network or through a private VPN.
- **There is no update notice.** Look at Releases for new versions. On Linux, run the install command again to update.

## Contributing

Bug reports and small fixes are welcome. Open an issue before you build a new feature.

- [CONTRIBUTING.md](.github/CONTRIBUTING.md) explains how to run Nayaka from source, test it, and send a change.
- Report a security problem privately, as described in [SECURITY.md](.github/SECURITY.md).

## License

Nayaka's own code is under the [MIT License](LICENSE). The software inside the packages keeps its own licenses, listed in [THIRD-PARTY.md](app-tauri/THIRD-PARTY.md).

The MIT License covers the code, not the Nayaka name and logo. If you publish your own version, give it another name and logo, and say that it is not the official one.

Agent names and logos are trademarks of their owners. Nayaka is not affiliated with or endorsed by them.
