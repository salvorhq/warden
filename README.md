# Warden

Warden is a data-access firewall for AI agents. It sits between your agents and your private data as an MCP server. An agent asks Warden for context. Warden applies your rules and a purpose check, asks you when a rule needs your approval, and writes every answer to a hash-chained audit log.

Warden runs on your own Mac. Your data, tokens and audit log stay on your machine.

Status: early preview. Expect breaking changes. macOS only for now. Linux support is planned.

## What it does

- Per-agent bearer tokens. Each agent gets its own token and its own rules.
- Rules and approvals: allow, deny or ask, per source and per target. You approve in the client, in the owner queue, or in the local web app.
- Sources: a local vault of facts, Gmail, Google Calendar, Google Drive, Granola, Notion, WhatsApp (macOS desktop app) and voice notes.
- An append-only, hash-chained audit log. `warden audit verify` checks it.
- Binds only to `127.0.0.1` and your Tailscale address. Never to `0.0.0.0`.

## Requirements

- macOS on Apple silicon or Intel.
- Node.js 24 or later.
- Tailscale, signed in, if you want to reach Warden from other devices.
- An OpenRouter API key for the purpose check (the resolver).
- Rust (cargo) only if you want the WhatsApp reader.

## Install (self-hosted)

Beta: install without a checkout with `curl -fsSL https://salvorsecurity.com/install.sh | bash` or `npm install -g @salvorhq/warden`, then run `warden setup`. See [docs/install.md](docs/install.md).

From a checkout:

```sh
git clone https://github.com/salvorhq/warden.git
cd warden
npm run setup
```

Setup asks for your name and your OpenRouter key. It installs dependencies, builds Warden, installs the `warden` command in `~/.local/bin`, creates the vault and a first agent (`claude-code`), and starts Warden with launchd.

Add `--client-rules` (`npm run setup -- --client-rules`) to also add Warden's source priority to your global Claude Code and Codex instructions. This edits `~/.claude/CLAUDE.md` and `~/.codex/AGENTS.md` (or `AGENTS.override.md`) for every project on this Mac. It keeps the rest of each file and replaces only its own marked block.

Runtime files live in `~/.config/warden/` (mode 0700, files 0600). To use another folder, give setup `--home <dir>`, or set `WARDEN_HOME` before setup. Nothing in that folder belongs in git.

Setup writes the path of the current Node.js binary into the `warden` command and the launchd services. For Homebrew it uses the stable `opt` link, so `brew upgrade` keeps them working. After you switch to another Node.js, run `npm run setup` again.

Moving from an older install? Run `warden data migrate --from <old folder>` before setup. It copies connections, agent tokens, rules, approvals, the audit log and memory, so agents keep working. See "Move from an older install" in the [reference](docs/reference.md#move-from-an-older-install).

Already running Warden on this Mac? A second install needs its own folder, port, service names and command. See "Run a second install" in the [reference](docs/reference.md#run-a-second-install).

Check that it runs:

```sh
warden service status
```

## Connect a client

Warden serves MCP over Streamable HTTP at `http://<tailscale-ip>:7410/mcp`. Each client sends its own token as `Authorization: Bearer <token>`. Setup saves the first token in `~/.config/warden/tokens/claude-code`.

Claude Code:

```sh
claude mcp add --transport http warden http://<tailscale-ip>:7410/mcp --header "Authorization: Bearer <token>"
```

Codex:

```sh
codex mcp add warden --url http://<tailscale-ip>:7410/mcp --bearer-token-env-var WARDEN_TOKEN
```

Give every client its own agent token. Create another agent and its token with `warden agent add <id>` or `warden setup --agent <id>`. The old shared Funnel token is legacy and retired: do not use it for new clients, and turn it off on older installs (see "Public access through Funnel" in the [reference](docs/reference.md)). For a public HTTPS URL (for example for Claude.ai or ChatGPT), see "Public access through Funnel" in the [reference](docs/reference.md). Clients that need OAuth on the MCP endpoint are not supported yet.

## Connect your data

`warden help` lists every command. Connect a source with `warden google connect`, `warden granola connect` or `warden notion connect`. Check WhatsApp with `warden whatsapp check`. Run `warden doctor` to see the health of each source and the one command that fixes it. The [reference](docs/reference.md) covers each source: Gmail, Google Calendar and Google Drive (you create your own Google Cloud OAuth client), Granola, Notion, WhatsApp and voice notes.

Open the owner web app with `warden web serve`. It listens on `127.0.0.1` and your Tailscale address, port 7420. It runs in the foreground. To run it as a service, set `web.service: true` in `config.yaml` and run setup again (see the [reference](docs/reference.md)). Log in with the token that `warden token show web` shows.

Tool changes are strict by default: when Granola, Notion or Gmail changes a tool, Warden blocks it until you accept the change. You can turn on auto-accept for all connectors or one, on the Connections page or with `warden trust set`. See "Tool changes" in the [reference](docs/reference.md).

## Uninstall

See "Uninstall" in the [reference](docs/reference.md#uninstall).

## Hosted Warden

A hosted version is coming soon. See [docs/hosted.md](docs/hosted.md).

## Not in this release

GAIA, the shared memory for AI coding tools, is not part of the first public release. The code is in the tree but it is off by default. See "Memory watcher (GAIA)" in the [reference](docs/reference.md).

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
