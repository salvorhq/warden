# Warden

Warden is a data-access firewall for AI agents. It sits between your agents and your private data as an MCP server. An agent asks Warden for context. Warden applies your rules and a purpose check, asks you when a rule needs your approval, and writes every answer to a hash-chained audit log.

Warden runs on your own computer (macOS or Linux). Your data, tokens and audit log stay on your machine.

Status: early preview. Expect breaking changes. macOS is tested. Linux support is new: please report problems in the [issues](https://github.com/salvorhq/warden/issues).

## What it does

- Per-agent bearer tokens. Each agent gets its own token and its own rules.
- Rules and approvals: allow, deny or ask, per source and per target. You approve in the client, in the owner queue, or in the local web app.
- Sources: a local vault of facts, Gmail, Google Calendar, Google Drive, Granola, Notion, Superlist, WhatsApp (macOS desktop app) and voice notes.
- An append-only, hash-chained audit log. `warden audit verify` checks it.
- Binds only to `127.0.0.1` and your Tailscale address. Never to `0.0.0.0`.

## Requirements

- macOS (Apple silicon or Intel), or Linux.
- Node.js 24 or later. The installer finds it, or offers to install it with Homebrew (macOS) or pacman (Arch Linux).
- git.
- An OpenRouter API key for the purpose check (the resolver). You can add it later.
- Tailscale, signed in, if you want to reach Warden from other devices.
- Rust (cargo) only if you want the WhatsApp reader (macOS).

## Install

```sh
git clone https://github.com/salvorhq/warden.git
cd warden && ./install.sh
```

The installer builds Warden from the checkout, installs the `warden` command, and runs `warden setup`. It asks one question: your OpenRouter API key (hidden, press Enter to add it later). It also asks before it installs Node.js. Everything else has a default that you can change with a flag, such as `--name NAME`, `--no-linger` or `--no-path-edit`.

There is no one-line `curl | bash` install yet. Warden has no published, checksummed release, and a script piped from a URL that can change is not safe enough for a data firewall.

Setup writes your data to `~/.config/warden` (mode 0700, secret files 0600), installs background services (launchd on macOS, systemd user units on Linux), and saves a token for the first agent, `claude-code`. It never prints the token.

[docs/install.md](docs/install.md) explains each question, flag, file, service and port, and covers upgrade, uninstall and troubleshooting.

Check that it runs:

```sh
warden doctor
```

On macOS and Linux, run `warden service status` to check the services. On Linux, `warden doctor` also shows whether linger keeps the services active after logout.

Moving from an older install? Run `warden data migrate --from <old folder>` before setup. See "Move from an older install" in the [reference](docs/reference.md#move-from-an-older-install). For a second install on the same computer, see "Run a second install" in the [reference](docs/reference.md#run-a-second-install).

`npm run setup -- --client-rules` also adds Warden's source priority to your global Claude Code and Codex instructions (`~/.claude/CLAUDE.md` and `~/.codex/AGENTS.md`). See the [reference](docs/reference.md#set-up).

## Connect a client

Warden serves MCP over Streamable HTTP at `http://127.0.0.1:7410/mcp`, and at `http://<tailscale-ip>:7410/mcp` for your other devices. Each client sends its own token as `Authorization: Bearer <token>`. `warden token show claude-code` copies the first token (on Linux, add `--print`).

Claude Code:

```sh
claude mcp add --transport http warden http://127.0.0.1:7410/mcp --header "Authorization: Bearer <token>"
```

Give every client its own agent token: `warden agent add <id> --save-token` or `warden setup --interactive --agent <id>`. Replace a token with `warden token rotate <id>`. See [docs/install.md](docs/install.md#add-an-agent-mcp-client) for Codex and a JSON example.

The old shared Funnel token is legacy and retired: do not use it for new clients, and turn it off on older installs. For a public HTTPS URL (for example for Claude.ai or ChatGPT), see "Public access through Funnel" in the [reference](docs/reference.md#public-access-through-funnel). Clients that need OAuth on the MCP endpoint are not supported yet.

## Connect your data

`warden help` lists every command. Setup connects no source by default. Connect one with `warden setup --connect google,notion`, or with `warden google connect`, `warden granola connect`, `warden notion connect`, `warden superlist connect` or `warden connect beeper`. Check WhatsApp with `warden whatsapp check`. Run `warden doctor` to see the health of each source and the one command that fixes it. The [reference](docs/reference.md) covers each source: Gmail, Google Calendar and Google Drive (you create your own Google Cloud OAuth client), Granola, Notion, WhatsApp and voice notes. For Telegram, Signal and other chats through Beeper, see [docs/beeper.md](docs/beeper.md).

The owner web app (the dashboard) runs as a service on a new install. It listens on `127.0.0.1` and your Tailscale address, port 7420. Sign in with the token that `warden token show web` shows. For an older config, `warden setup --dashboard` turns the service on, or `warden web serve` runs it in the foreground.

Tool changes are strict by default: when Granola, Notion, Superlist or Gmail changes a tool, Warden blocks it until you accept the change. You can turn on auto-accept for all connectors or one, on the Connections page or with `warden trust set`. See "Tool changes" in the [reference](docs/reference.md).

## Upgrade and uninstall

To upgrade on macOS or Linux, run `warden update` in your checkout. It pulls `main`, builds and installs Warden, and restarts the services that run and belong to this install. `warden update --check` shows the new commits first. See [Upgrade](docs/install.md#upgrade). To remove Warden and its data, run `warden uninstall`. To keep your data, use `warden uninstall --keep-data`. See [Uninstall](docs/install.md#uninstall).

## Hosted Warden

A hosted version is coming soon. See [docs/hosted.md](docs/hosted.md).

## Development

```sh
npm ci
npm run typecheck
npm run build
npm test
cargo test --locked --manifest-path reader/Cargo.toml
```

Tests run on a temp home folder and a temp `WARDEN_HOME`. They never open a live database. See [CONTRIBUTING.md](CONTRIBUTING.md).

## Security

Report vulnerabilities privately. See [SECURITY.md](SECURITY.md).

## License

Apache License 2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE). Third-party logos in `web/assets` stay the marks of their owners and are not covered by the license.
