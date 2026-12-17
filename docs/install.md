# Install Warden

Status: beta prototype. The macOS path is tested. Warden on Linux is new. Please report problems at https://github.com/salvorhq/warden/issues.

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

- macOS, or Linux (Warden on Linux is new).
- Node.js 24 or later.
- An OpenRouter API key for the purpose check. You can add it later.
- Rust (cargo) only for the WhatsApp reader on macOS. The basic install does not need Rust.

The SQLite library (better-sqlite3) ships prebuilt binaries for macOS and Linux on x64 and arm64. You do not need a compiler.

## What you see

The installer first shows what it will do, and asks one question: `Start? [Y/n]`. Then it shows five numbered steps:

1. `[1/5] Checking Node.js` (install.sh)
2. `[2/5] Installing Warden` (install.sh)
3. `[3/5] Setting up your data folder` (warden setup)
4. `[4/5] Starting the background service` (warden setup)
5. `[5/5] Creating an access token for Claude Code` (warden setup)

Before step 3, setup asks only what it needs, in one group:

- `Your name (the person Warden protects) [Ann Example]:` The default is the full name of your account (`id -F` on macOS, the gecos field of the passwd entry on Linux). With no full name, the default is your user name.
- `OpenRouter API key (hidden, press Enter to add it later):`
- When `OPENROUTER_API_KEY` is set in your shell, setup shows it masked (only the last 4 characters, such as `****abcd`) and asks `Use the key from your shell? [Y/n]`. It never saves the key without a yes. The scripted setup never saves it silently either: it saves the key from the shell only with `--api-key-from-env` (or `--use-shell-key`), and it prints what it did with the key.
- On Linux: `Keep Warden running after you log out? [Y/n]` (see Linux below).

At the end, setup asks `Connect sources now? [y/N]`. After a yes, it shows a numbered list (Google, Granola, Notion, and WhatsApp on macOS) and you type the numbers.

The last screen is a short summary: the data folder, where the agent token is saved (`warden token show claude-code` copies it), the dashboard address, and the next steps (`warden doctor`, and the service status command). Setup never prints a token.

On the default path you press Enter four times: Start, name, API key, and connect sources. With a key in your shell, the key question is a yes or no.

## The install script

Options:

| Option | Effect |
| --- | --- |
| `--node 24` | Use Node 24 (macOS). |
| `--node latest` | Use the newest Node from Homebrew (formula `node`). |
| `--node current` | Keep the Node that is installed. It must be 24 or later. |
| `--prefix DIR` | Install into this npm prefix. The command is `DIR/bin/warden`. |
| `--yes` | Ask nothing. Take the default for each question, in the script and in setup. |
| `--no-setup` | Stop after the install. Run `warden setup` later. |
| `--dry-run` | Show each action. Change nothing. |

The script passes these options to `warden setup`: `--home`, `--name`, `--api-key-file`, `--use-shell-key`, `--agent`, `--connect`, `--google-address`, `--linger`, `--no-linger`, `--dashboard`, `--no-dashboard` and `--skip`. See the table under warden setup. Run `install.sh --help` for the full list.

To give options through a pipe, use `bash -s --`:

```sh
curl -fsSL https://salvorsecurity.com/install.sh | bash -s -- --yes --no-setup
```

The script reads your answers from `/dev/tty`, because a pipe uses standard input for the script. When there is no terminal, it takes the defaults and does not start setup.

The npm output goes to a log file. The script shows the log path only when npm fails.

The script never uses `sudo` on macOS. On Linux it asks before it uses `sudo`. It never installs Homebrew.

### macOS

- When a Node 24 or later is installed, the script uses it and asks nothing about Node.
- When there is no suitable Node and Homebrew is installed, step 1 asks `Install it with Homebrew ("brew install node@24")? [Y/n]`. The script then uses the stable path, such as `/opt/homebrew/opt/node@24/bin`, and never a versioned `Cellar` path. A versioned path stops working after `brew upgrade`.
- When Homebrew is missing, the script tells you how to install Node 24 and stops before it changes anything.

Homebrew does not put `node@24` on `PATH`. The `warden` command starts with `#!/usr/bin/env node`, so it needs Node 24 or later first on `PATH`. When that is not so, the summary shows the line to add to your shell profile, for example:

```sh
export PATH="/opt/homebrew/opt/node@24/bin:$PATH"
```

The background services do not need this line. They use the full Node path.

### Linux

Warden on Linux is new. Please report problems at https://github.com/salvorhq/warden/issues.

- On Arch Linux and distros based on it (for example Omarchy), step 1 offers `sudo pacman -S --needed --noconfirm nodejs npm` (pacman does not ask again) when Node 24 or later is missing. The default is yes. The question says that it uses `sudo` and asks for your password.
- On other distros, the script tells you how to install Node 24 (distro packages, NodeSource, or nvm) and stops.
- When the npm global folder is not writable (for example `/usr`), step 2 asks `Install Warden in ~/.local instead? No sudo needed. [Y/n]`. It does not use `sudo` for npm. When `~/.local/bin` is not on `PATH`, the summary shows the line for your shell profile.
- The background services are systemd user units (see below).
- systemd stops user services when you log out, unless linger is on. Setup asks `Keep Warden running after you log out? [Y/n]` (default yes) and then runs `loginctl enable-linger`. When that needs `sudo`, it asks for your password. When it fails, setup says so in one line and goes on. `--linger` and `--no-linger` answer the question.
- The WhatsApp reader is macOS only.
- `warden service start`, `stop`, `restart` and `status` use launchd and do not work on Linux yet. Use `systemctl --user` for the units. The summary shows the command.

## warden setup

`warden setup` in a terminal, with no other options, starts the interactive setup. `warden setup --interactive` starts it too. It shows the same overview and the same `Start? [Y/n]` question as the install script. Steps 1 and 2 only check Node.js and the package.

Run setup again at any time. A step that is complete says `already done` and changes nothing. A second run does not change existing config, tokens or data. The only question on a second run is the one about sources (and the API key, when it is still missing).

What each step does:

- `[3/5]` The data folder. Setup uses `--home`, `WARDEN_HOME` or `~/.config/warden`, and does not ask. It asks only when that folder cannot be used: it is a file, its parent is not writable, or it holds other files and no `config.yaml` (then it asks `Use this folder anyway? [y/N]`). A folder that already holds a Warden install is used as it is. Setup creates the folder with mode 0700, a new config (mode 0600) and the database, and saves the API key in `.env`. When the folder is not `~/.config/warden`, the summary shows the `export WARDEN_HOME="..."` line for your shell profile. When Tailscale is not running, setup says that only this computer can reach Warden.
- `[4/5]` The background services, without a question. On macOS: launchd agents for the server, the dashboard (when `web.service: true`) and the WhatsApp reader (when it is built). On Linux: systemd user units in `~/.config/systemd/user/`. `WARDEN_SERVICE_PREFIX` sets the service names. Setup never replaces a service that another install owns.
- `[5/5]` The first agent token. Creates the agent (default `claude-code`) when it is missing and saves its token in the `tokens` folder. Setup does not print it. `warden token show claude-code` copies it.

### The server waits for the API key

The server needs the OpenRouter API key. Without a key, setup installs the server service but does not start it:

- On macOS, setup writes the launchd file in `~/Library/LaunchAgents` and does not load it. Add your OpenRouter key with: `warden setup`. When the key is saved, `warden setup` enables and starts the server itself. Note: launchd loads the files in `~/Library/LaunchAgents` at the next login. When the key is still missing then, the server stops and launchd tries again every few seconds. Add the key before you log in again.
- On Linux, setup writes the systemd unit and does not enable or start it. Add your OpenRouter key with: `warden setup`. When the key is saved, `warden setup` enables and starts the server itself.

### The dashboard

A new config runs the dashboard as a service (`web.service: true`). It binds `127.0.0.1`, and the Tailscale address only when Tailscale runs, as the server does. It never binds `0.0.0.0`, `::` or a LAN address. The summary shows its address. Sign in with the web token: `warden token show web`.

An existing config keeps its own `web.service` setting. To run the dashboard as a service in an existing config, run `warden setup --dashboard`. `--no-dashboard` makes a new config without the service.

### Options

Each question that setup no longer asks has a flag:

| Option | Effect |
| --- | --- |
| `--home DIR` | The data folder (`WARDEN_HOME`). |
| `--name NAME` | The owner name for a new config. |
| `--api-key-file FILE` | Read the OpenRouter key from this file. |
| `--use-shell-key` | Save `OPENROUTER_API_KEY` from the shell without the question. |
| `--api-key-from-env` | The same as `--use-shell-key`. The scripted setup needs it to save a key from the shell. |
| `--agent ID` | The first agent (default `claude-code`). |
| `--connect LIST` | Connect these sources without the question: `google`, `granola`, `notion`, `whatsapp` (macOS). Use commas, or repeat the flag. |
| `--google-address ADDRESS` | The Google address for `--connect google`. |
| `--linger`, `--no-linger` | Linux: keep Warden running after you log out, or not. |
| `--dashboard`, `--no-dashboard` | Run the dashboard as a service, or not (see above). |
| `--skip STEP` | Skip a part: `node`, `home`, `services`, `agent`, `connect` or `dashboard`. Repeat it, or give a list with commas. The old numbers 1 to 6 still work and keep their old meaning (1 `node`, 2 `home`, 3 `services`, 4 `connect`, 5 `agent`, 6 `dashboard`). They are deprecated, and setup prints a note when you use one. Prefer the names. |
| `--defaults` | Take the default answer for each question. Read nothing. A key from the shell is saved only with `--use-shell-key`. |
| `--interactive` | Start the interactive setup, also without a terminal. |
| `--no-interactive` | Use the scripted setup. |
| `--after-install` | Used by the install script. Skip the overview and steps 1 and 2. |

`--name`, `--agent` and `--api-key-file` alone still select the scripted setup, as before. Add `--interactive` to use them with the interactive setup. The install script does this for you.

Without a terminal, answers can come on standard input, one line for each question.

### Scripted setup

Each option that setup had before (`--name`, `--no-prompt`, `--no-service`, `--funnel-port` and the others) still selects the scripted setup, as before. Run `warden setup --help` for the list. A new config from the scripted setup also runs the dashboard as a service, unless you give `--no-dashboard`.

The scripted setup prints what it did with the OpenRouter API key. When `OPENROUTER_API_KEY` is set in the shell and no key is saved yet, it does not save it. It prints the key masked and says to run setup again with `--api-key-from-env`. `--api-key-file FILE` saves the key from a file.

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

Run the last command again. Each step then reports `already done` or `skipped`.

## Uninstall

1. Remove the services. On macOS: `launchctl bootout gui/$(id -u)/dev.warden.server`, then delete the file in `~/Library/LaunchAgents`. Do the same for the other `dev.warden.*` services. On Linux: `systemctl --user disable --now dev.warden.server`, then delete the unit file.
2. Remove the package: `npm uninstall -g @salvorhq/warden`.
3. Remove the data only when you are sure: `~/.config/warden` holds your config, tokens, vault and audit log.

### PATH

When the Warden command folder is not on your PATH, the interactive setup asks to add it to your shell profile (default yes). The profile file depends on your login shell: bash uses ~/.bashrc, zsh uses ~/.zshrc, and fish uses ~/.config/fish/config.fish. The line uses $HOME, not ~, because ~ does not expand inside quotes. fish gets fish_add_path. Setup appends the line only when it is not already in the file. After a yes, open a new terminal or source the file. After a no, or for another shell, setup prints the line to add yourself.
