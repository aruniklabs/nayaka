# Nayaka release notes

## 0.1.0, new files · 26 December 2026

The files of 0.1.0 were replaced. The version number is the same, so an installed Nayaka does not say that there is something new.

- **Sessions start again when a connector is broken.** A saved token that could not be opened stopped every new session. Now only that connector is left out, and the session says so.
- **Windows and macOS can store tokens.** Windows encrypts them for your account, macOS with a password in the Keychain. Tokens from the earlier Nayaka open again. After an update macOS asks once for that password: choose Always Allow.
- **A click on a notification opens the session on Windows and macOS too.** Notifications there now carry the name and icon of Nayaka.
- **Design Mode adds a picture on Windows and macOS too.** The element you pick goes to the agent with its picture, as on Linux.
- macOS no longer asks for the microphone when an agent is done and Nayaka plays its tone.
- After the data of the earlier Nayaka is copied, a banner at the top of the window names what to do again. No dialog stops the app.
- When the keyring of the system does not open, the message also says the reason the system gave.
- **Extensions & MCP is easier to read.** What you can add and what you have are now two tabs, search shows how many matches each has, and descriptions are no longer cut to one line.
- **Real logos.** 261 products have their own logo there. The logos are part of the app, so nothing is downloaded to show them.
- Every text in the app is in English. Some buttons and messages were still in Indonesian.
- On a large window, the Board uses the full width: the first steps stand next to each other, and the columns reach the bottom.
- The Windows installer and the macOS disk image have the look of Nayaka.
- On Linux, software centers show a description, the maker and a picture, and the icon comes in more sizes.
- `install.sh` adds Nayaka to the app menu when it installs the AppImage.

To replace an installed copy:

- **Linux:** run the install command again.
- **macOS:** `brew update`, then `brew reinstall --cask nayaka`, or open the new `.dmg` and drag Nayaka to Applications.
- **Windows:** open the new installer and choose "Install this version again".

Your sessions and settings stay.

## 0.1.0 · 24 December 2026

Meet Nayaka: one desk for all your coding agents. Run them side by side, see what each one is doing, and stay in charge of what reaches your code.

### One window, many agents
- Work with Claude Code, Codex, Antigravity and OpenCode, plus agents from the ACP Registry.
- Put several agents in one group: let them discuss, check each other's work, run in parallel, or follow a coordinator that hands out the tasks.
- Give a session its own copy of your project, then compare the results and merge what you like.
- Reach agents running on other computers over SSH.
- Close the app without losing your place. Open sessions resume when you come back.

### Review before you keep it
- Read every change as a unified or side-by-side diff, and send line notes straight back to the agent.
- Go back to the checkpoint saved with any message.
- Preview images, Markdown and PDF files.
- Point at an element in a web preview and hand it to the agent with Design Mode.
- Follow pull requests, CI status and issues from the GitHub panel. On GitLab, Nayaka can open a merge request.

### Always know where things stand
- The sidebar puts the sessions that need you first.
- Watch daily costs, set limits, and use several accounts for one agent.
- Get notified from the tray, and check in from your phone over your home network or a private VPN.

### Make it yours
- Dark and light themes, VS Code theme import, interface scale and clock format.
- Search everything with Ctrl+K, and change the keyboard shortcuts to suit you.
- Automate work with schedules, webhooks and the `nayaka` command line.
- Add skills and MCP servers for your agents. MCP secrets are saved only when your system can encrypt them.
