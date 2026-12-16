# Install Warden

Status: beta prototype. The macOS path is tested. The Linux path is UNTESTED.

You can install Warden without a git checkout. There are two entry points:

```sh
curl -fsSL https://salvorsecurity.com/install.sh | bash
```

```sh
npm install -g @salvorhq/warden
warden setup
```

Both install the npm package `@salvorhq/warden`. The install script also finds or installs Node.js, and then starts `warden setup` for you.

To work on Warden itself, use a checkout and `npm run setup`. See the [README](../README.md).

## Requirements

- macOS, or Linux (UNTESTED).
- Node.js 24 or later.
- An OpenRouter API key for the purpose check. You can add it later.
- Rust (cargo) only for the WhatsApp reader on macOS. The basic install does not need Rust.

The SQLite library (better-sqlite3) ships prebuilt binaries for macOS and Linux on x64 and arm64. You do not need a compiler.

## The install script

The script does these steps:

1. It checks the OS. It supports macOS and Linux. On other systems it stops.
2. It finds Node.js 24 or later. It looks on `PATH` and in `/opt/homebrew/opt/node@24/bin`, `/opt/homebrew/bin` and `/usr/local/bin`.
3. It installs Node.js when you choose a version that is missing (see below).
4. It runs `npm install -g @salvorhq/warden`.
5. It finds the installed command at `$(npm prefix -g)/bin/warden`. It warns when that folder is not on `PATH`.
6. It starts `warden setup --interactive`.

Options:

| Option | Effect |
| --- | --- |
| `--node 24` | Use Node 24. This is the recommended version. |
| `--node latest` | Use the newest Node from Homebrew (formula `node`). |
| `--node current` | Keep the Node that is installed. It must be 24 or later. |
| `--yes` | Ask nothing. Take the default for each question. |
| `--no-setup` | Stop after the install. Run `warden setup` later. |
| `--dry-run` | Show each action. Change nothing. |
| `--prefix DIR` | Install into this npm prefix. The command is `DIR/bin/warden`. |

To give options through a pipe, use `bash -s --`:

```sh
curl -fsSL https://salvorsecurity.com/install.sh | bash -s -- --yes --no-setup
```

The script reads your answers from `/dev/tty`, because a pipe uses standard input for the script. When there is no terminal, it takes the defaults and does not start setup.

The script never uses `sudo` on macOS. On Linux it asks before it uses `sudo`. It never installs Homebrew.

### macOS

The Node choice:

- When a Node 24 or later is installed, the default is to keep it.
- When there is no suitable Node, the default is Node 24.

When the chosen Node is missing and Homebrew is installed, the script offers `brew install node@24` (or `brew install node` for `latest`). It then uses the stable path, such as `/opt/homebrew/opt/node@24/bin`, and never a versioned `Cellar` path. A versioned path stops working after `brew upgrade`.

When Homebrew is missing, the script tells you how to install Node 24 and stops.

Homebrew does not put `node@24` on `PATH`. The `warden` command starts with `#!/usr/bin/env node`, so it needs Node 24 or later first on `PATH`. The script tells you the line to add to your shell profile, for example:

```sh
export PATH="/opt/homebrew/opt/node@24/bin:$PATH"
```

The background services do not need this line. They use the full Node path.

### Linux (UNTESTED)

This path has not run on a real Linux system yet.

- On Arch Linux and distros based on it (for example Omarchy), the script offers `sudo pacman -S --needed nodejs npm` when Node 24 or later is missing. It asks first.
- On other distros, the script tells you how to install Node 24 (distro packages, NodeSource, or nvm) and stops.
- When the npm global folder is not writable (for example `/usr`), the script offers to install into `~/.local`. It does not use `sudo` for npm.
- The background services are systemd user units (see below).
- The WhatsApp reader is macOS only.
- `warden service start`, `stop`, `restart` and `status` use launchd and do not work on Linux yet. Use `systemctl --user` for the units.

## warden setup

`warden setup` in a terminal, with no other options, starts the interactive setup. `warden setup --interactive` starts it too.

Each step shows its number, its current state, and a question: do it, skip it, or quit. A step that is complete has skip as its default. You can skip any step and run setup again later. A second run does not change existing config, tokens or data.

1. Node.js. Shows the Node in use and its path. Tells you when it is older than 24.
2. Data location. Asks for the data folder (`WARDEN_HOME`). The default is the current folder (`~/.config/warden` on a new install). An empty answer keeps the default, `~` expands, and a relative path starts from the current folder. Setup checks the folder: it must not be a file, and its parent must be writable. A folder that already holds a Warden install (`config.yaml`) is used as it is. A folder with other files and no `config.yaml` gets a warning, and setup asks before it uses it. Creates the folder with mode 0700. When the folder is not `~/.config/warden`, setup prints the `export WARDEN_HOME="..."` line for your shell profile. The services already carry `WARDEN_HOME`. Creates the config (it asks for the owner name) and the database when they are missing. Asks for the OpenRouter API key when `.env` has none. You can leave the key empty and add it later.
3. Background services. On macOS: launchd agents for the server, the web app (when `web.service: true`) and the WhatsApp reader (when it is built). When the reader is not built and Rust is installed, setup offers to build it. On Linux (UNTESTED): systemd user units in `~/.config/systemd/user/`, enabled with `systemctl --user`. `WARDEN_SERVICE_PREFIX` sets the service names. Setup never replaces a service that another install owns.
4. Connect sources. Google, Granola, Notion, and WhatsApp (macOS only). Each one runs the same command that you can run by hand: `warden google connect`, `warden granola connect`, `warden notion connect` or `warden whatsapp check`.
5. First agent token. Creates an agent (default `claude-code`) when it is missing and saves its token in the `tokens` folder. Setup shows the token only when you ask.
6. Dashboard. Shows the dashboard address and how to get the web token (`warden token show web`). Offers to open the dashboard in the browser.

At the end, setup shows a summary. Then run `warden doctor`.

Options for the interactive setup:

| Option | Effect |
| --- | --- |
| `--interactive` | Start the interactive setup, also without a terminal. |
| `--skip STEP` | Skip a step. Use a name (`node`, `home`, `services`, `connect`, `agent`, `dashboard`) or a number. Repeat it, or give a list with commas. |
| `--defaults` | Take the default answer for each question. Read nothing. |
| `--home DIR` | The data folder (`WARDEN_HOME`) for step 2. |
| `--name NAME` | The owner name for a new config. |
| `--agent ID` | The agent ID for step 5. |
| `--api-key-file FILE` | Read the OpenRouter key from this file. |
| `--no-interactive` | Use the scripted setup. |

Without a terminal, answers can come on standard input, one line for each question.

### Scripted setup

Each option that setup had before (`--name`, `--no-prompt`, `--no-service`, `--funnel-port` and the others) still selects the scripted setup, as before. Run `warden setup --help` for the list.

After an npm install, the scripted setup does not run `npm ci` or a build, and it does not write `~/.local/bin/warden`. Give `--bin-dir DIR` to write a `warden` command file anyway.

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

Run the last command again. Each step then reports `unchanged` or `skipped`.

## Uninstall

1. Remove the services. On macOS: `launchctl bootout gui/$(id -u)/dev.warden.server`, then delete the file in `~/Library/LaunchAgents`. Do the same for the other `dev.warden.*` services. On Linux: `systemctl --user disable --now dev.warden.server`, then delete the unit file.
2. Remove the package: `npm uninstall -g @salvorhq/warden`.
3. Remove the data only when you are sure: `~/.config/warden` holds your config, tokens, vault and audit log.
