# Security policy

## Report a vulnerability

Report it privately on GitHub: [Report a vulnerability](https://github.com/aruniklabs/nayaka/security/advisories/new). Please do not open a public issue, pull request, or discussion about it.

Include:

- the version of Nayaka and your operating system
- the steps to reproduce it on the latest release
- who the attacker is, what access they start with, and what they gain

Remove your own keys, tokens, and private code from the report. If a tool or an AI agent found the problem, reproduce it yourself first.

Nayaka is maintained by one person, so an answer can take some days. Please wait for a release with the fix before you publish details. There is no bug bounty.

## Supported versions

Only the latest release gets fixes. The earlier version, built with Electron, gets none.

## What Nayaka protects

Nayaka runs coding agents, terminals, and Git with the permissions of your user account. It is not a sandbox. An agent can do what you allow it to do, and with full access it can do what you can do.

A report is a security problem when someone gets something they should not have, for example:

- **Access without the right token:** using phone access, a webhook, the local control socket, or the server for delegated tasks.
- **Secrets in the wrong place:** a saved MCP secret, account, or token that reaches a log, a web page, another agent, or another user of the computer.
- **Code from untrusted content:** a conversation, a file, a diff, or a page in the preview that runs script in the Nayaka window or reaches its functions.
- **Commands from names:** a branch, file, host, or project name that runs a command.
- **Files outside the project:** a path that makes Nayaka itself write outside the folder of the session.

## What is intended

These are not vulnerabilities. If one of them behaves worse than described here, do report it.

- **Programs of the same user.** A program that already runs as you can read your files, including the data of Nayaka.
- **Phone access without HTTPS.** It is off until you turn it on. Anyone who can read the network traffic can read the conversation and the token, so use it only on your home network or through a private VPN.
- **What a paired phone can do.** It can read conversations, send prompts, stop agents, and answer permission questions.
- **Webhook text.** A webhook starts an agent with text from outside. Nayaka marks that text as data, but an agent can still be misled by it. Use a signing secret, and do not give such an agent full access.
- **Tokens in files.** The tokens for phone access and webhooks are in files in the data folder, not in the system keyring. On Linux and macOS only your user can read them.
- **MCP secrets, the key of the voice service, and the variables you set for an agent.** On Linux the system keyring protects them, on Windows the encryption of your Windows account (DPAPI). On macOS they are encrypted with a password in the Keychain.
- **Unsigned packages.** Compare a download with `SHA256SUMS` in the release.

Report problems in an agent, Git, or another program to its own maintainers, unless Nayaka makes the problem worse.
