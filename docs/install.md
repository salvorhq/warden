# Install Warden

Status: early preview. The macOS path is tested. Warden on Linux is new. Please report problems at https://github.com/salvorhq/warden/issues.

This guide covers macOS and Linux. It tells you how to start, what the installer asks, what it writes, and how to add an agent, upgrade, uninstall and fix problems.

## Start

Run these two lines in a terminal:

```sh
git clone https://github.com/salvorhq/warden.git
cd warden && ./install.sh
```

`./install.sh` in a checkout builds a package from that checkout (`npm ci`, then `npm pack`) and installs it with `npm install -g`. Then it starts `warden setup`. When the installer is done, you can move or delete the checkout. The installed copy does not use it.

There is no one-line `curl ... | bash` start yet. Warden has no published release: the npm package is not published, and there is no tagged and checksummed download. A script piped from a URL that can change is not safe enough for a tool that guards your data, so start from a git checkout.

### Other ways to install

- For work on Warden itself: `npm ci`, then `npm run setup` in the checkout. Setup builds `dist/` and writes the `warden` command to `~/.local/bin/warden`. That command and the services run the code in the checkout, so keep the checkout.
- When `@salvorhq/warden` is published on npm: `npm install -g @salvorhq/warden`, then `warden setup`. Outside a checkout, `install.sh` installs that package.
- `WARDEN_INSTALL_PACKAGE=/path/to/salvorhq-warden-0.1.0.tgz ./install.sh` installs a tarball that you built (see "Test from a local tarball").

## Requirements

- macOS (Apple silicon or Intel), or Linux.
- Node.js 24 or later. The installer finds it, or offers to install it (see below).
- git, to get the checkout.
- An OpenRouter API key for the purpose check. You can add it later.
- Tailscale, signed in, only if you want to reach Warden from your other devices.
- Rust (cargo) only for the WhatsApp reader on macOS.

The SQLite library (better-sqlite3) ships prebuilt binaries for macOS and Linux on x64 and arm64. You do not need a compiler.

## What the installer asks

The installer first shows what it will do. Then it starts at once. Press Ctrl-C to stop it.

It asks only these questions:

| Question | When | Default | Flag |
| --- | --- | --- | --- |
| `Install it with Homebrew ("brew install node@24")? [Y/n]` | macOS, no Node 24 or later, Homebrew installed | yes | `--yes`, or `--node` |
| `This runs "sudo pacman -S --needed --noconfirm nodejs npm" and asks for your password. [Y/n]` | Arch based Linux, no Node 24 or later | yes | `--yes` |
| `OpenRouter API key (hidden, press Enter to add it later):` | no key saved yet | add it later | `--api-key-file FILE` |
| `Use the key from your shell? [Y/n]` | `OPENROUTER_API_KEY` is set in your shell | yes | `--use-shell-key` |
| `Use this folder anyway? [y/N]` | the data folder holds other files and no Warden config | no | `--home DIR` |

The API key input is hidden. Setup never prints the key. When your shell has a key, setup shows only its last 4 characters, such as `****abcd`, and saves it only after a yes.

So on a new Mac with Node 24, you answer one question: the API key. Press Enter to add it later.

Setup does not ask these. It uses the default and prints the result:

| Item | Default | Flag |
| --- | --- | --- |
| Owner name (the person Warden protects) | the full name of your account (`id -F` on macOS, the passwd entry on Linux), else your user name. The summary shows it as `Owner`. | `--name NAME` |
| Data folder | `~/.config/warden` | `--home DIR`, or `WARDEN_HOME` |
| Install folder | the npm global folder. When npm cannot write it without sudo (for example `/usr` on Linux), `~/.local`. | `--prefix DIR` |
| PATH | when the `warden` folder is not on your PATH, setup adds one line to your shell profile and tells you | `--no-path-edit` |
| Linux: keep running after you log out | on (linger) | `--no-linger` |
| Connect sources (Google, Granola, Notion, WhatsApp) | none. The summary shows the command for later. | `--connect LIST` |
| First agent | `claude-code` | `--agent ID` |
| Dashboard service | on for a new config | `--no-dashboard` |
| Background services | installed | `--skip services` |

To change the owner name later, run `warden setup --interactive --name "Your Name"`. It changes `subject.name` in `config.yaml`. Restart the server after the change.

### PATH

The `warden` command must be on your PATH, and Node 24 or later must come first on your PATH (the command starts with `#!/usr/bin/env node`). When that is not so, setup adds the missing line to the profile of your login shell:

- bash: `~/.bashrc`
- zsh: `~/.zshrc`
- fish: `~/.config/fish/config.fish` (it uses `fish_add_path`)

Setup adds the line only when it is not in the file yet, under the comment `# Added by the Warden installer`. Then open a new terminal, or run `source` on the file. With `--no-path-edit`, or with another shell, setup prints the line and you add it yourself, for example:

```sh
export PATH="$HOME/.local/bin:$PATH"
```

The background services do not need this line. They use the full Node path.

### Install script options

| Option | Effect |
| --- | --- |
| `--node 24`, `--node latest`, `--node current` | macOS: the Node to use. Default: keep a Node 24 or later, else `node@24` from Homebrew. |
| `--prefix DIR` | Install into this npm prefix. The command is `DIR/bin/warden`. |
| `--yes` | Take the default for each question, also the Node install and the API key (added later). Without a terminal, setup then still runs. |
| `--no-setup` | Stop after the install. Run `warden setup` later. |
| `--dry-run` | Show each action. Change nothing. |

The script passes these options to `warden setup`: `--home`, `--name`, `--api-key-file`, `--use-shell-key`, `--agent`, `--connect`, `--google-address`, `--linger`, `--no-linger`, `--no-path-edit`, `--dashboard`, `--no-dashboard` and `--skip`. Run `./install.sh --help` and `warden setup --help` for the full lists.

The npm output goes to a log file. The script shows the log path only when npm fails. On macOS the script never uses `sudo` and never installs Homebrew.

### macOS

- With Node 24 or later installed, the script uses it.
- Without it, and with Homebrew, the script asks to run `brew install node@24`. It then uses the stable path, such as `/opt/homebrew/opt/node@24/bin`, and never a versioned `Cellar` path, which stops working after `brew upgrade`.
- Without Homebrew, the script tells you how to install Node 24 and stops before it changes anything.

### Linux

- On Arch Linux and distros based on it (for example Omarchy), the script asks before it runs `sudo pacman -S --needed --noconfirm nodejs npm` when Node 24 or later is missing. It asks because `sudo` needs your consent.
- On other distros, the script tells you how to install Node 24 (distro packages, NodeSource, or nvm) and stops.
- When npm cannot write its global folder without `sudo`, Warden goes in `~/.local` and the command is `~/.local/bin/warden`. No `sudo` is used for npm.
- systemd stops user services when you log out, unless linger is on. Setup turns on linger in two tries:
  1. Setup runs `loginctl enable-linger $USER` without `sudo`.
  2. If that fails, setup runs `sudo loginctl enable-linger $USER`. In a terminal, `sudo` can ask for your password. Without a terminal, setup uses `sudo -n`, which never waits for a password.

  If both fail, the install continues. Setup prints the command to run yourself: `sudo loginctl enable-linger $USER`. `--no-linger` leaves linger off.
- The WhatsApp reader is macOS only.
- The `warden service` commands for start, stop, restart and status use `systemctl --user`.

## What setup does

Setup shows five numbered steps. Steps 1 and 2 come from `install.sh`:

1. `[1/5] Checking Node.js`
2. `[2/5] Installing Warden`
3. `[3/5] Setting up your data folder`
4. `[4/5] Starting the background service`
5. `[5/5] Creating an access token for Claude Code`

Then it shows a summary: the data folder, the owner name, where the agent token is, the server state, the dashboard address and the next steps.

Run `warden setup` again at any time. A step that is complete says `already done`. A second run keeps your config, tokens and data. Use a second run to add the API key later.

## What it writes and where

### The program

- `install.sh`: the package goes in the npm global folder, or in `--prefix DIR`, or in `~/.local`. The command is `<prefix>/bin/warden`. Find it with `command -v warden`.
- `npm run setup` in a checkout: the command is `~/.local/bin/warden` (or `--bin-dir DIR`). It runs the code in the checkout.
- PATH: one line in your shell profile, as above.

### The data folder: `~/.config/warden`

The folder has mode 0700: only your user can open it. Each file that holds a secret has mode 0600.

| Path | What it holds |
| --- | --- |
| `config.yaml` | The settings: bind addresses, ports, the owner name (`subject.name`), the dashboard (`web.service`). |
| `.env` | The OpenRouter API key (`OPENROUTER_API_KEY`). Mode 0600. |
| `warden.db` | The database: the vault, agents (only token hashes), rules, approvals and the hash-chained audit log. |
| `tokens/` | One file per agent, such as `tokens/claude-code`, with the agent token. Mode 0600. |
| `web-token` | The token for the dashboard sign-in. |
| `logs/` | One log per service, such as `logs/dev.warden.server.log`. Tokens never appear in the logs. |
| `google/`, `granola/`, `notion/` | The sign-ins of connected sources, when you connect them. |
| `bin/`, `run/` | macOS: the WhatsApp reader and its socket, when you build it. |

Set `WARDEN_HOME` or give `--home DIR` to use another folder. Then setup shows the `export WARDEN_HOME="..."` line for your shell profile. Nothing in this folder belongs in git.

### Background services

Setup installs the services without a question. Skip them with `--skip services`.

| | macOS (launchd) | Linux (systemd user units) |
| --- | --- | --- |
| Files | `~/Library/LaunchAgents/dev.warden.server.plist`, `dev.warden.web.plist` | `~/.config/systemd/user/dev.warden.server.service`, `dev.warden.web.service` |
| WhatsApp reader | `dev.warden.whatsapp.plist`, only when the reader is built | not available |
| Starts | at login, and again after a failure | at boot with linger on, and again after a failure |
| Status | `warden service status` | `warden service status` |
| Start | `warden service start` | `warden service start` |
| Stop | `warden service stop` | `warden service stop` |
| Restart | `warden service restart` | `warden service restart` |

`dev.warden.server` is the MCP server. `dev.warden.web` is the dashboard. On Linux, if you set `XDG_CONFIG_HOME`, setup puts the units in `$XDG_CONFIG_HOME/systemd/user`.

On Linux, the four commands manage the server and the dashboard, if installed. On macOS, they leave the dashboard alone.

For a second install, `WARDEN_SERVICE_PREFIX` replaces `dev.warden` in the names. Use the same `WARDEN_SERVICE_PREFIX` and `WARDEN_HOME` for setup, service commands and doctor. Setup never replaces a service that another install owns.

### The server waits for the API key

The server needs the OpenRouter API key. Without a key, setup installs the server service but does not start it. The summary shows `Warden server (installed, waits for the API key)`. Add the key with `warden setup`. When the key is saved, setup starts the server.

On macOS, launchd loads the files in `~/Library/LaunchAgents` at the next login. If the key is still missing then, the server stops, and launchd tries again every few seconds. Add the key before you log in again.

## Ports and addresses

| Port | What | Addresses |
| --- | --- | --- |
| 7410 | The MCP server: `http://<address>:7410/mcp` (`/warden` is the same) | `127.0.0.1`, and your Tailscale address when Tailscale runs |
| 7420 | The dashboard (owner web app) | `127.0.0.1`, and your Tailscale address when Tailscale runs |
| 7411 | The Funnel proxy. Off by default. It exists only after `warden setup --funnel-port 10000`. Tailscale Funnel sends public HTTPS requests to it, and it passes them to the MCP server on 7410. | `127.0.0.1` only |

Warden never binds `0.0.0.0`, `::` or a LAN address. The server refuses any other address. When Tailscale does not run at setup, Warden binds only `127.0.0.1` and setup says so. See "Public access through Funnel" in the [reference](reference.md#public-access-through-funnel) for port 7411.

## Tokens

Each agent has its own token. Warden keeps only a hash of it in the database, and the token itself in `~/.config/warden/tokens/<agent>` (mode 0600). Setup creates the first token, for `claude-code`, and never prints it.

| Task | Command |
| --- | --- |
| Create an agent and save its token | `warden agent add codex --save-token`, or `warden setup --interactive --agent codex` |
| Copy a token to the clipboard (macOS) | `warden token show claude-code` |
| Print a token (Linux, or over SSH) | `warden token show claude-code --print` |
| Replace a token | `warden token rotate claude-code`. The old token stops at once. Give the new one to the client. |
| Remove an agent | `warden agent remove codex` |
| List the agents | `warden agent list` |
| Show the dashboard token | `warden token show web` |

`warden agent add codex` without `--save-token` prints the token once and saves no file. Store it at once.

A token shows only when you ask for it. Do not paste a token into chat or a log. Clear the clipboard or the terminal scrollback after use.

## Add an agent (MCP client)

Use `127.0.0.1` on the same computer. Use your Tailscale address (`tailscale ip -4`) from another device on your tailnet.

Claude Code:

```sh
claude mcp add --transport http warden http://127.0.0.1:7410/mcp --header "Authorization: Bearer <token>"
```

Codex reads the token from an environment variable. Set it before you start Codex:

```sh
export WARDEN_TOKEN='<token>'
codex mcp add warden --url http://127.0.0.1:7410/mcp --bearer-token-env-var WARDEN_TOKEN
```

See "Connect a client" in the [reference](reference.md#connect-a-client) for the Codex tool timeout.

Another MCP client that reads a JSON config with `mcpServers`:

```json
{
  "mcpServers": {
    "warden": {
      "type": "http",
      "url": "http://127.0.0.1:7410/mcp",
      "headers": { "Authorization": "Bearer <token>" }
    }
  }
}
```

Give each client its own agent and token. The audit log then shows which client asked.

## Connect sources

Setup does not connect sources unless you give `--connect`. Connect them when you want:

```sh
warden setup --connect google --google-address you@example.com
warden setup --connect granola,notion
```

Or use the commands: `warden google connect`, `warden granola connect`, `warden notion connect`, and `warden whatsapp check` on macOS. The [reference](reference.md) covers each source.

## Upgrade

From a checkout:

```sh
cd warden
git pull
./install.sh
```

The installer builds and installs the new version over the old one. Your data folder stays as it is. On macOS and Linux, run `warden service restart` to load the new code.

For a checkout that uses `npm run setup`: run `git pull` and `npm run setup` again, then restart the services.

## Uninstall

Remove the services, then the program. Your data stays until you delete it.

macOS:

```sh
for label in server web whatsapp; do
  launchctl bootout "gui/$(id -u)/dev.warden.$label" 2>/dev/null
  rm -f "$HOME/Library/LaunchAgents/dev.warden.$label.plist"
done
```

Linux:

```sh
systemctl --user disable --now dev.warden.server.service dev.warden.web.service
rm -f ~/.config/systemd/user/dev.warden.server.service ~/.config/systemd/user/dev.warden.web.service
systemctl --user daemon-reload
```

Then, on both:

1. Remove the program: `npm uninstall -g @salvorhq/warden`. If you used `--prefix DIR` (or Warden went in `~/.local`), add `--prefix DIR`, such as `--prefix ~/.local`. For `npm run setup`, delete `~/.local/bin/warden` and the checkout.
2. Remove the `# Added by the Warden installer` lines from your shell profile.
3. Linux, if you do not need linger for anything else: `loginctl disable-linger $USER`.
4. Revoke the access of connected sources at each provider (Google account permissions, Notion connections, Granola).

Keep your data: stop here. `~/.config/warden` keeps your config, tokens, vault and audit log. A new install with the same data folder uses them again.

Remove everything: also delete the data folder. Do this only when you no longer need the audit log.

```sh
rm -rf ~/.config/warden
```

If you used Funnel, the memory watcher or `--client-rules`, see "Uninstall" in the [reference](reference.md#uninstall) for the other services and files.

## Troubleshooting

- Run `warden doctor` to check all sources. Run `warden doctor service` to check the server. On Linux, both commands check the systemd user unit and show the linger state. On Linux, `warden doctor` and `warden doctor whatsapp` show WhatsApp as `info` and macOS only. That row does not change the exit code.
- If linger is off, the services can stop when you log out. To keep them active, run `sudo loginctl enable-linger "$USER"`.
- Logs: `~/.config/warden/logs/`, one file per service, such as `dev.warden.server.log`. A failed install prints the path of the npm log.
- `warden: command not found`: open a new terminal, or run `source` on your shell profile. Check the PATH line in the profile. Find the command with `ls "$(npm prefix -g)/bin/warden" ~/.local/bin/warden`.
- `env: node: No such file or directory`: Node 24 or later is not first on your PATH. Add the Node line that setup printed, such as `export PATH="/opt/homebrew/opt/node@24/bin:$PATH"`.
- API key missing: the summary says `waits for the API key`, or the server log says `OPENROUTER_API_KEY is missing`. Run `warden setup` and enter the key. It goes in `~/.config/warden/.env`.
- Port in use: the server or dashboard does not start, and its log shows `EADDRINUSE`. Find the other program with `lsof -nP -iTCP:7410 -sTCP:LISTEN` (or `:7420`). Stop it, or change `port` (server) or `web.port` (dashboard) in `config.yaml`, then restart the services.
- A service belongs to another Warden install: set `WARDEN_SERVICE_PREFIX` for a second install. See "Run a second install" in the [reference](reference.md#run-a-second-install).
- Tailscale was off at setup: Warden binds only `127.0.0.1`. Start Tailscale, then add your Tailscale address to `bind` in `config.yaml` and restart the services.

## warden setup in detail

`warden setup` in a terminal, with no other options, starts the interactive setup. `warden setup --interactive` starts it too. It shows the same overview as the install script and checks Node.js and the package in steps 1 and 2.

### Setup options

| Option | Effect |
| --- | --- |
| `--home DIR` | The data folder (`WARDEN_HOME`). |
| `--name NAME` | The owner name. For an existing config, use it with `--interactive` to change the name. |
| `--api-key-file FILE` | Read the OpenRouter key from this file. |
| `--use-shell-key` | Save `OPENROUTER_API_KEY` from the shell without the question. |
| `--api-key-from-env` | The same as `--use-shell-key`. The scripted setup needs it to save a key from the shell. |
| `--agent ID` | The first agent (default `claude-code`). |
| `--connect LIST` | Connect these sources: `google`, `granola`, `notion`, `whatsapp` (macOS). Use commas, or repeat the flag. |
| `--google-address ADDRESS` | The Google address for `--connect google`. |
| `--linger`, `--no-linger` | Linux: linger on, or off. Default: on. Setup tries `loginctl` without `sudo`, then with `sudo`. |
| `--no-path-edit` | Do not change your shell profile. Print the PATH line. |
| `--dashboard`, `--no-dashboard` | Run the dashboard as a service, or not. An existing config keeps its own `web.service`. `--dashboard` turns it on. |
| `--skip STEP` | Skip a part: `node`, `home`, `services`, `agent`, `connect` or `dashboard`. Repeat it, or use commas. The old numbers 1 to 6 still work but are deprecated. |
| `--defaults` | Take the default for each question. Read nothing. A key from the shell is saved only with `--use-shell-key`. |
| `--interactive` | Use the interactive setup, also without a terminal. |
| `--no-interactive` | Use the scripted setup. |
| `--after-install` | Used by the install script. Skip the overview and steps 1 and 2. |

`--name`, `--agent` and `--api-key-file` alone select the scripted setup, as before. Add `--interactive` to use them with the interactive setup. The install script does this for you.

### Scripted setup

Each older option (`--name`, `--no-prompt`, `--no-service`, `--funnel-port` and the others) selects the scripted setup, as before. Run `warden setup --help` for the list. The scripted setup installs launchd services and needs macOS, unless you give `--no-service`.

The scripted setup prints what it did with the OpenRouter API key. When `OPENROUTER_API_KEY` is set in the shell and no key is saved yet, it does not save it. It prints the key masked and says to run setup again with `--api-key-from-env`.

## Test from a local tarball

Use temporary folders. Do not use your real Warden folder or service names.

```sh
# 1. Build a tarball. "prepack" compiles dist/ first.
PACK=$(mktemp -d)
npm pack --pack-destination "$PACK"

# 2. Install it into a temporary npm prefix.
PREFIX=$(mktemp -d)
npm install -g --prefix "$PREFIX" "$PACK"/salvorhq-warden-*.tgz
"$PREFIX/bin/warden" --version

# 3. Run the install script without changes.
WARDEN_INSTALL_PACKAGE="$PACK"/salvorhq-warden-0.1.0.tgz ./install.sh --dry-run --yes --prefix "$PREFIX"

# 4. Run setup with a temporary home and service prefix. Skip the services and the connectors.
export HOME=$(mktemp -d) WARDEN_HOME=$(mktemp -d)/warden WARDEN_SERVICE_PREFIX=test.warden-$$
"$PREFIX/bin/warden" setup --interactive --defaults --name "Test Owner" --skip services,connect,dashboard
```

Run the last command again. Each step then reports `already done` or `skipped`.
