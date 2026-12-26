# Install Warden

Status: early preview. The macOS path is tested. Warden on Linux is new. Please report problems at https://github.com/salvorhq/warden/issues.

This guide covers macOS and Linux. It tells you how to start, what the installer asks, what it writes, and how to add an agent, upgrade, uninstall and fix problems.

## Start

If you run the installer as root, it warns you to use a regular user account and continues.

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

It asks these questions:

| Question | When | Default | Flag |
| --- | --- | --- | --- |
| `Install it with Homebrew ("brew install node@24")? [Y/n]` | macOS, no Node 24 or later, Homebrew installed | yes | `--yes`, or `--node` |
| `This runs "sudo pacman -S --needed --noconfirm nodejs npm" and asks for your password. [Y/n]` | Arch based Linux, no Node 24 or later | yes | `--yes` |
| `OpenRouter API key (hidden, press Enter to add it later):` | no key saved yet | add it later | `--api-key-file FILE` |
| `Use the key from your shell? [Y/n]` | `OPENROUTER_API_KEY` is set in your shell | yes | `--use-shell-key` |
| `Use these settings?` | a terminal | yes. Select `Change something` to change the data folder, the owner name or the background services | `--defaults` |
| `Which sources do you want to connect?` | a terminal | none | `--connect LIST`, or `--skip connect` |
| `Which agents do you use?` | a terminal | Claude Code on the first run | `--agent ID`, or `--skip agent` |
| `Use this folder anyway? [y/N]` | the data folder holds other files and no Warden config | no | `--home DIR` |

The API key input is hidden. Setup never prints the key. When your shell has a key, setup shows only its last 4 characters, such as `****abcd`, and saves it only after a yes.

Without a terminal, or with `--defaults`, setup asks nothing about the settings, sources and agents. It connects only the sources in `--connect`, and creates the token for `claude-code`. Without a terminal, it prints plain lines without colors. With `--defaults` on a terminal, the output keeps the colors and the card at the end. `NO_COLOR` turns colors off on a terminal too. Setup then takes numbers in place of the arrow keys.

With `--connect` and nobody to answer, a sign-in opens the browser and waits for at most 5 minutes. It never waits for a pasted address. It fails at once when the Google address is missing (give `--google-address`), or when no browser can open, such as over SSH. Setup goes on with the other sources and exits with 1 when a source in `--connect` is not connected.

`--no-service` never installs a background service, and `--no-interactive` (or `--non-interactive`) always selects the scripted setup, also together with other flags. The scripted setup connects no source.

For each source that you select, setup runs the sign-in, checks the result and goes on when one fails. Google needs your own OAuth client, and setup shows the steps and asks for the client ID and secret. It saves them in `.env` in the data folder, because the background service cannot read your shell, and restarts the server. When the client is only in your shell, setup asks before it saves it. A pasted sign-in address never shows on the screen. It uses the Gmail API path. For each agent, setup shows the config to copy. It changes no config file of an agent.

These have a default:

| Item | Default | Flag |
| --- | --- | --- |
| Owner name (the person Warden protects) | the full name of your account (`id -F` on macOS, the passwd entry on Linux), else your user name. The summary shows it as `Owner`. | `--name NAME` |
| Data folder | `~/.config/warden` | `--home DIR`, or `WARDEN_HOME` |
| Install folder | the npm global folder. When npm cannot write it without sudo (for example `/usr` on Linux), `~/.local`. | `--prefix DIR` |
| PATH | when the `warden` folder is not on your PATH, setup adds one line to your shell profile and tells you | `--no-path-edit` |
| Linux: keep running after you log out | on (linger) | `--no-linger` |
| Connect sources (Google, Granola, Notion, WhatsApp) | none | `--connect LIST` |
| First agent | `claude-code` | `--agent ID`. `web`, `funnel` and `funnel-upstream` are reserved |
| Dashboard service | on for a new config | `--no-dashboard` |
| Background services | installed | `--skip services`, or `--no-service` |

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
| `--verbose` | Show command output during the install and setup. |
| `--dry-run` | Show each action. Change nothing. |

The script passes these options to `warden setup`: `--home`, `--name`, `--api-key-file`, `--use-shell-key`, `--agent`, `--connect`, `--google-address`, `--linger`, `--no-linger`, `--no-path-edit`, `--dashboard`, `--no-dashboard` and `--skip`. Run `./install.sh --help` and `warden setup --help` for the full lists.

By default, the script saves npm output in a temporary log. If npm fails, the script keeps the log and shows its path and the last 30 lines. On macOS the script never uses `sudo` and never installs Homebrew.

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

In a terminal, setup guides you through the settings, the data folder, the background service, your sources and your agents. A card at the end shows the dashboard address and the health of each part.

Without a terminal, setup shows five numbered steps. Steps 1 and 2 come from `install.sh`:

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

Set `WARDEN_HOME` or give `--home DIR` to use another folder. Then setup shows the `export WARDEN_HOME="..."` line for your shell profile, and the commands that it prints for you to copy start with `WARDEN_HOME='...'`. Nothing in this folder belongs in git.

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

Codex Desktop reads the token from `~/.codex/config.toml`:

```toml
[mcp_servers.warden]
url = "http://127.0.0.1:7410/mcp"
http_headers = { Authorization = "Bearer <token>" }
```

The Codex CLI reads the token from an environment variable. Set it before you start Codex:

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

In a terminal, `warden setup` asks which sources to connect. Run it again to add one. You can also name them:

```sh
warden setup --connect google --google-address you@example.com
warden setup --connect granola,notion
```

Or use the commands: `warden google connect`, `warden granola connect`, `warden notion connect`, and `warden whatsapp check` on macOS. The [reference](reference.md) covers each source.

## Upgrade

Run one command in the checkout that you cloned:

```sh
cd warden
warden update
```

`warden update` does these steps:

1. It fetches `main` from `origin` and moves the checkout forward (fast-forward only).
2. It copies the new commit to a temporary folder. There it builds the new version like `install.sh` (`npm ci`, `npm pack`), and then it runs `npm install -g` into the npm prefix of the current install. It does not change `dist/` and `node_modules/` in the checkout, so a program that runs from the checkout keeps its files. It checks that the package is complete before it replaces the installed Warden. It deletes the temporary folder at the end, also after an error.
3. It checks that the installed `warden` command shows the version of the new commit, and that the installed files are the files that it built.
4. It restarts the server and the dashboard, and on macOS the proxy. It restarts a service only if it runs, and if launchd or systemd confirms that it uses this data folder and the program that was updated. It does not change the service files. It does not restart or rebuild the WhatsApp reader.

It does not run `warden setup`. Your config, data and tokens stay as they are. If there are no new commits, it stops without a build or a restart.

- `--check` shows the new commits on `origin`. It downloads them to a temporary folder. It does not change your files, the refs in the checkout, the installed Warden or the services.
- `--dry-run` shows the commands. It does not fetch and does not change anything.
- `--no-restart` leaves the services on the old code. The update shows the commands that restart them later.
- `--dir <folder>` names the checkout. You can also set `WARDEN_CHECKOUT` to an absolute path, and then run `warden update` in any folder.

Without `--dir` and `WARDEN_CHECKOUT`, Warden uses its own folder if that is a checkout. Then it looks in the current folder and its parents. If you deleted the checkout, clone it again and run `./install.sh --no-setup --prefix <prefix>` in it. This does not start setup. The prefix is the folder that holds `bin/warden` of the current install. For `~/.local/bin/warden`, use `~/.local`. Without `--prefix`, the installer uses the npm global folder, which can be another folder.

If `bin/warden` in that prefix is a command file from `npm run setup`, move it to another folder before you run `install.sh`. `install.sh` can replace the file. The file can set `WARDEN_HOME` and `WARDEN_SERVICE_PREFIX`. Without it, Warden uses the default data folder and the default prefix for services.

The update refuses a checkout with local changes, on another branch, with a detached HEAD, or with a `main` that diverged from `origin/main`. It never resets, stashes or deletes your changes. It checks the checkout again before the build and before the install. For a build in the checkout, it also checks before the restart.

The temporary folder needs space for the npm packages, and npm runs programs in it. If your temporary folder is too small or does not allow programs, set `TMPDIR` to another folder. The copy has only the files that are in git. So npm does not use a `.npmrc` that you added to the checkout yourself.

The update also refuses these cases:

- The new commit or its package is not a complete Warden, or the commit has a link at `node_modules` or `dist`.
- A data folder, a database or a linked token file is inside a folder that the update replaces. For a global install, this is the installed package. For a build in the checkout, these are `dist/` and `node_modules/`. This includes the data of every Warden service of your user. The update also looks in these folders for files that look like data of Warden, such as `config.yaml`, a database or a private file with credentials. So it also finds data that no service names. See "Private files in a folder that the update replaces" below.
- The path to a data folder, a database or a token file goes through a link inside a folder that the update replaces. The data itself can be outside, but Warden could not find it after the update. Write the real path, or move the link.
- The data folder of a Warden service is not confirmed. The update stops in each of these cases:
  - The service has no `WARDEN_HOME`.
  - `EnvironmentFile=` or `UnsetEnvironment=` can change the value.
  - The service does not start Warden directly. A script, a shell or a program such as `env` can use another data folder than the service shows. The same applies to `NODE_OPTIONS` that loads a file, and to a program that does not exist. There are two exceptions, and in both the service must still show its data folder:
    - Only Node.js itself is missing, and the service names `dist/cli.js` of a Warden package. The missing Node.js cannot start anything else.
    - Only the file of Warden is missing, such as `dist/cli.js`, and the `package.json` of its folder is the one of Warden. This occurs after a build that stopped. The next build makes the file again.

    Both can be missing at the same time.
  - launchd or systemd does not answer.

  To solve this, use the full path of Node.js and of `dist/cli.js` in the service, and set `WARDEN_HOME` in the service itself. The services that `warden setup` writes do this. The command file that `npm run setup` writes, such as `~/.local/bin/warden`, is also accepted. A service counts as a Warden service in each of these cases:
  - Its name has the word `warden`.
  - It sets `WARDEN_HOME`.
  - The path of its program or script has the word `warden`. Your home folder does not count.
  - Its command has the word `warden` or a variable such as `$WARDEN_BIN`, also in a shell command. For `ssh` and `scp`, that word is the name of a computer and does not count.
  - Its command has a variable and the words `service serve` or `web serve`, so the variable can hide Warden.
  - A script that it starts names the Warden command, a variable such as `$WARDEN_BIN` or a path in a Warden package. Comments do not count, but a comment behind a command counts if the line also has a quote, a variable or a backslash. The same applies to a command in `package.json` that `npm`, `pnpm`, `yarn`, `bun` or `node --run` starts.
  - A variable of the service, such as `PROGRAM`, names the Warden command or a path in a Warden package.
  - Its command or working folder uses a path in a Warden package or checkout. A backup that starts `rsync`, `cp` or `ditto` directly does not count. A backup in a shell command counts.
- The database in the `--db` argument of the WhatsApp reader is inside a folder that the update replaces, or the path to it goes through a link in such a folder. The update does not open the database. One exception: for a database in `~/Library/Group Containers/`, the update checks only that folder and not the links in it, because the folders in it are private to other apps. If you made a link there that leads through a folder that the update replaces, move the link first.
- launchd or systemd does not list its services. The update must also find a Warden service that has no service file, for example from `systemd-run --user`.
- A service has a relative `WARDEN_HOME`, and the update cannot confirm its working folder. The same applies to a relative `db_path` or `whatsapp.db_path` in the config of such a service. Write the full path. The update confirms the folder only when the service starts Warden directly, without a shell, a variable or a program such as `env`. The services that `warden setup` writes do this.
- The command file `~/.local/bin/warden` sets a data folder in a form that `npm run setup` does not write.
- For a build in the checkout: `dist/` or `node_modules/` is a link, or a file or folder in `dist/` is a link. The build can write through such a link.
- For a build in the checkout: the `.npmrc` in the checkout, or in a parent project with workspaces, leads to `~/.npmrc`.
- For a global install: the temporary folder is inside an npm project with workspaces. Set `TMPDIR` to another folder.
- For a global install: `bin/warden` in the npm prefix is not the link of this install. `npm install -g` replaces that file without a question. A command file from `npm run setup` can set `WARDEN_HOME` and `WARDEN_SERVICE_PREFIX`, so without it Warden uses the default data folder. Move the file to a folder that is earlier in your `PATH`.

### Files that the update reads to check a service

To check a command, the update reads a program or a script only when the service clearly starts it. It also reads `package.json` files, but not through a link to a file with another name. It does not open other files that a command names, such as a config, a database or an environment file. There is one exception: a file in a folder that the update replaces. The next section explains it.

So the update cannot see everything. If a command or a script hides the next program, for example behind a quote, a calculated path or a compiled program, and nothing in the service names Warden, the update does not know that this service starts Warden. In that case, set `WARDEN_HOME` in the service itself, or start Warden directly.

### Private files in a folder that the update replaces

The update also looks for credentials in these folders, because a service does not always show where they are. It uses only the names, the links and the modes of the files. It does not open a private file. The update stops in each of these cases:

- A file has a name such as `work.json` (an account and `.json`), and only its owner can open the file or its folder. The name can have small letters, digits and `-`.
- Only its owner can open a file with an unknown type, such as `key` or `app.conf`.
- Only its owner can open a file of any other type, such as `settings.yaml`, `secrets.txt` or `google_work.json`, or a folder above it in the folder that the update replaces. This does not count in an npm package, in a cache folder, or for the files that the compiler writes, such as `.js` and `.map`.
- A folder has such account files and no other files of a package beside them, with any mode. This does not count in an npm package or in a cache folder, where such files are normal.
- A link leads to a folder outside, and that folder has data of Warden or files as above. This does not count for a folder with a `package.json`.
- A link leads to a file outside, and only its owner can open that file or its folder. The same applies when the file or a link on the way has a name that Warden uses, such as `config.yaml`, `.env` or a database, also when the file is missing. This does not count for the links to commands in `node_modules/.bin/`.
- A link outside a package and a cache folder leads to a place that you cannot open.

A cache folder is one of these folders directly in `node_modules/`: `.cache`, `.vite`, `.vite-temp`, `.vitest` and `.vitest-cache`. The update checks every other hidden folder there, such as `node_modules/.private/`, as an ordinary folder.

npm and the build do not make private files, so an ordinary install passes. If your `umask` makes every file private, such as `077`, the mode says nothing. Then the update uses only the names and the links. A link to a private file still counts outside a package and a cache folder, because npm does not make such a link.

The update opens a file of an unknown type only when other users can also open it, or when your `umask` makes every file private. It reads the first 16 bytes, to find a database or a token. It does not do this when it already has a reason to stop.

This check has limits. It does not find an account file in an npm package or a cache folder when other users can also open the file and its folder, or when your `umask` makes every file private. It also does not find an account file that other users can open, beside other files of a package.

It also does not find these files:

- A file with a name that Warden does not use, such as `settings.yaml`, when other users can also open the file and its folder, or when your `umask` makes every file private.
- A private YAML, JSON or text file in an npm package or a cache folder, when its name is not an account name or a name that Warden uses.
- Data with a name that ends in `.js`, `.ts` or `.map`.
- Data in a deeper folder behind a link. The update looks only in the folder that the link leads to.

Keep your data outside the folders that the update replaces.

### Services of other programs

The update does not stop for a service that has nothing to do with Warden, such as a backup of your documents or a Python program. You do not need to stop such a service. There is a difference between these two cases:

- **The command is unclear.** launchd or systemd shows the service, but the update cannot tell what its command starts, for example a shell command with a variable. If nothing in the service points to Warden, the update goes on.
- **The query fails.** launchd or systemd lists the service, but does not show what it runs. An active systemd unit that has no definition any more is one example. The service could then be a Warden service, so the update stops and shows its name. Run `launchctl print gui/$(id -u)/<name>` or `systemctl --user status <name>` to see the problem. Start the service again or remove it, then run `warden update` again.

If this Warden is a global install, and another service runs Warden from the checkout, that service keeps running. The pull changes the source files in the checkout, including `web/assets/`, as `git pull` does. The update does not build the checkout, so the service keeps the old code in `dist/`. The update shows the name of each service that uses the checkout, also a service of `warden setup` such as the server.

It also shows the command that builds the checkout: `npm ci --prefix . && npm run build --prefix .`. A second `warden update` finds no new commit, so it does not build. The command replaces `node_modules/` and `dist/`, so stop the services that run from the checkout first. Start them again after the build. If the build could delete other files, the update shows the problem and not the command.

### Linux without a systemd user session

The update asks systemd for the services of your user, also if you installed Warden with `--no-service`. Without a user session, it stops. This often occurs after `sudo` or `su`, and in a container.

1. Log in directly as the user who installed Warden, for example with SSH. You can also run `export XDG_RUNTIME_DIR=/run/user/$(id -u)`.
2. Run `systemctl --user list-units --type=service`. If it shows a list, run `warden update` again.

If the computer has no systemd, update by hand:

1. Stop Warden.
2. Make sure that your data folder and database are not in the installed package. For a checkout that uses `npm run setup`, they must not be in `dist/` or `node_modules/`.
3. Check `bin/warden` in the npm prefix. If it is a command file, move it to another folder first.
4. Run `git pull --ff-only origin main` in the checkout, on the branch `main`.
5. Run `./install.sh --no-setup --prefix <prefix>`. For a checkout that uses `npm run setup`, run `npm ci --prefix . && npm run build --prefix .` instead.
6. Start Warden again.

### npm config and errors

The update runs npm without your `~/.npmrc`. If you need a private registry, set it in the environment, for example `npm_config_registry=https://registry.example.com/ warden update`. To use an npm config file, name another file in `npm_config_userconfig`. The update also names the global npm config: the file in `npm_config_globalconfig`, or `etc/npmrc` in the npm prefix or beside Node.js, or an empty file. If npm uses another global config on your computer, name it in `npm_config_globalconfig`.

If a step fails, the update shows the error and the commands to finish by hand. After the pull, a second `warden update` sees no new commits, so use those commands. If a build by hand could delete other files, the update shows the problem and not the commands. Solve the problem, then run `warden update` again to see the commands. For a global install, the commands make a clone of the checkout in a temporary folder and start `install.sh` there. So they do not change `dist/` and `node_modules/` in the checkout. You can delete the clone later.

You can also run `install.sh` in the checkout itself, but this builds in the checkout. Stop each service that runs from the checkout first. For an install from `install.sh`, use the npm prefix of that install, for example `~/.local`. Before you run `install.sh`, check `bin/warden` in that prefix. If it is a command file that sets `WARDEN_HOME` or `WARDEN_SERVICE_PREFIX`, move it to another folder first, because `install.sh` can replace it:

```sh
./install.sh --no-setup --prefix ~/.local
```

Then restart only the services that the update shows. These commands restart the server and change no service file. Do not use them if the server belongs to another install. The examples use the default prefix `dev.warden`. If you set `WARDEN_SERVICE_PREFIX`, use its value in the place of `dev.warden`.

```sh
launchctl kickstart -k gui/$(id -u)/dev.warden.server    # macOS
systemctl --user restart dev.warden.server.service       # Linux
```

If the update cannot confirm what a service runs, it does not restart it. It shows a command that prints the program and the environment of the service. Check them first.

For a checkout that uses `npm run setup`, `warden update` runs `npm ci` and `npm run build` in the checkout. It makes no global install.

## Uninstall

Run `warden uninstall` to remove Warden and its data. Check the plan before you confirm.

- `--help` or `-h` shows the usage and flags.
- `--dry-run` shows the plan without changes.
- `--keep-data` keeps the data folder, including your tokens, vault and audit log.
- `--yes` or `-y` skips the question. Use this flag for a terminal without user input.
- `--disable-linger` turns off linger on Linux. This affects all user services.

For a second install, set its `WARDEN_HOME` and `WARDEN_SERVICE_PREFIX` first.
Warden checks the prefix of the current copy, the default global prefix and `~/.local`.
It uses `npm_config_prefix` if that value is an absolute path.
Otherwise, it uses the parent of the folder that contains the Node executable (`dirname(dirname(process.execPath))`).
It checks each prefix for `lib/node_modules/@salvorhq/warden`. The dry run does not call npm.
Check all npm prefixes in the plan. Other installs can share the program.
If you chose a custom `--bin-dir`, check that folder for a command file after the uninstall.

Warden stops the services for this install. The process sweep matches the program path only.
If another service file names the same program, Warden reports that file and skips the sweep.
It cannot identify a second install that you started by hand in a terminal.
Stop that install first if it uses the same program.

Warden recognizes a data folder only if `config.yaml` passes the current Warden schema check.
If a nonempty folder lacks a valid `config.yaml`, Warden keeps the folder and its contents, even if `warden.db` exists.
Warden continues the other uninstall steps and exits with code 1.
Check `WARDEN_HOME` and follow the steps under [By hand](install.md#by-hand-when-the-warden-command-is-gone).

Warden checks the name and type of each entry at the top level of the data folder.
If one name is unknown or has the wrong type, Warden refuses to remove anything from the folder.
It lists the first 20 unknown names and gives the count of any others.
It continues the other uninstall steps and exits with code 1.
A dry run shows the same refusal and exits with code 1 without changes.

If Warden refuses a shared folder, choose one of these options.

- Remove Warden's own entries by hand.
- Move the other files out of the folder. Then run `warden uninstall` again.
- Run `warden uninstall --keep-data` to keep the entire folder. This option also works with a shared folder.

If the folder holds only Warden entries, Warden removes them one at a time.
It removes the folder only when it is empty.
Warden checks the folder again after the prompt. If the folder becomes shared, it removes nothing from it.

Warden recognizes these entries.

- `config.yaml`, `.env`, `warden.db`, `warden.db-wal`, `warden.db-shm` and `warden.db-journal`
- The folders `tokens/`, `google/`, `granola/`, `notion/`, `bin/`, `build/`, `logs/`, `tmp/` and `run/`, with their contents
- `web-token`, `web-session-key` and `web-sessions.json`
- `funnel.json`, `funnel-token`, `funnel-upstream-token` and `funnel-watchdog.json`
- `whatsapp-reader.json`, `memory-hmac.key`, `memory-machine-id` and `signing-identity`
- `reboot-baseline.json` and `reboot-report.json`
- Legacy token files with names that match `^[a-z0-9][a-z0-9_-]{0,63}-token$`
- Temporary copies of these files with a suffix that matches `\.[a-f0-9]{16}\.tmp$`
- A link with a known name is removed as a link. Warden does not change its target.

Token files at the top level must be regular files. For example, `github-token` matches the legacy rule.
Warden removes a regular `.DS_Store` file. It keeps a folder or link with that name.
Warden always keeps and lists each `pre-migrate-*/` folder.
These folders can contain your files from before `warden data migrate`.
Delete an older copy by hand only if you no longer need it.
Neither these folders nor `.DS_Store` make the data folder shared.

Warden refuses to remove a protected folder, even through a symbolic link or a change in letter case.
For a link to another data folder, it removes only the link.
Check the plan with `warden uninstall --dry-run` before you confirm.
If you store other files in a known folder, use `--keep-data`.

Warden removes its service files, installer temp files and program. It keeps the Git checkout.
It removes Warden blocks from client rules. In shell profiles, it removes the installer marker and one blank line before it.
It removes at most two PATH lines after the marker. Check those lines in the plan.
A PATH line that you added can match the installer format.
Before each edit, Warden saves a copy with the suffix `.warden-bak`. If that file exists, it adds `.1`, `.2` and so on.

Warden reports MCP entries and leaves them in place. It keeps databases that you specify with `db_path`.
For a relative path, check the program folder and the folder where you ran the command.
Warden treats `~/` in `db_path` as literal text. The plan also shows the path under your home folder.
It leaves the WhatsApp database alone. Remove the MCP entries and turn off Funnel by hand.
Revoke access in Google account permissions, Notion connections and Granola.

### By hand (when the warden command is gone)

Check that each service file names your Warden data folder.
If a service belongs to another install, skip that service.
For a second install, set its `WARDEN_SERVICE_PREFIX` before you use these commands.

On macOS, remove the launchd jobs.

```sh
prefix="${WARDEN_SERVICE_PREFIX:-dev.warden}"
for name in whatsapp server web proxy funnel reboot-check memory; do
  label="$prefix.$name"
  launchctl bootout "gui/$(id -u)/$label" 2>/dev/null
  rm -f "$HOME/Library/LaunchAgents/$label.plist"
done
```

On Linux, remove the systemd user units.

```sh
prefix="${WARDEN_SERVICE_PREFIX:-dev.warden}"
units="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
for name in server web; do
  unit="$prefix.$name.service"
  systemctl --user disable --now "$unit"
  rm -f "$units/$unit"
done
systemctl --user daemon-reload
```

Then complete these steps on both systems.

1. Stop any Warden process that you started by hand.
2. Run `npm uninstall -g @salvorhq/warden`. For a custom prefix, add `--prefix DIR`, for example `--prefix ~/.local`.
3. If you used `npm run setup`, check for `# Warden MCP command` in `~/.local/bin/warden`. Remove that file only if it belongs to Warden. You can also delete the checkout.
4. Remove `# Added by the Warden installer` and its PATH lines from your shell profile.
5. On Linux, if no other service needs linger, run `loginctl disable-linger "$USER"`.
6. Remove the MCP entries and revoke access at each provider. See the [reference](reference.md#uninstall) for Funnel and client rules.
7. Open a new shell.

To keep your data, stop here. A new install can use the same data folder.

If you no longer need your data, check the folder before you delete it.
For the default folder only, run the command below. For a custom folder, check `WARDEN_HOME` first.

```sh
rm -rf ~/.config/warden
```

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
