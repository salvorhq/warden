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
| Connect sources (Google, Granola, Notion, Superlist, WhatsApp) | none | `--connect LIST` |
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
| `google/`, `granola/`, `notion/`, `superlist/`, `beeper/` | The sign-ins of connected sources, when you connect them. |
| `bin/`, `run/` | macOS: the WhatsApp reader and its socket, when you build it. `run/` also holds the last result of the purpose check. |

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

Works in both Codex CLI and Codex Desktop. Add this to `~/.codex/config.toml` (keep the file private with `chmod 600`), or run the setup command below, then restart Codex.

```toml
[mcp_servers.warden]
url = "http://127.0.0.1:7410/mcp"
http_headers = { Authorization = "Bearer <token>" }
```

Run the [Codex setup command](#codex-setup-command) to update `~/.codex/config.toml` safely.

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

A call that needs your approval can wait for your answer. If you answer in that time, the client gets the result in the same call. The time depends on the call:

- The long wait is 120 seconds by default (`sync_wait_seconds`). It is for a read that Warden asks you about directly, such as in a form of the client.
- The short wait is 10 seconds by default. It is for a change, and for a read that the agent asks you about in its chat. You set it for each agent.

A call that a rule allows does not wait. After the wait, the client gets a pending request ID. Warden can then tell the client about your answer in two ways:

- The MCP notification `notifications/warden/request_resolved`, when the client keeps its stream open. This needs no setup.
- A signed webhook. Open **Agents**, select **Settings** in the `...` menu of the agent, and enter the webhook URL.

A client with neither way calls `check_request` after your answer. See [Approval settings of an agent](reference.md#approval-settings-of-an-agent) for the settings and the webhook format.

### Codex setup command

If Warden runs on another computer, change `MCP_URL` to its address.
Paste the command into zsh or bash. Paste your token at the prompt. The terminal hides it.
Then restart Codex.

The command keeps your other settings and sets the file mode to `600`.
If it cannot update the file safely, it changes nothing.

```sh
(set +axv; unset token || exit 1
printf 'Paste the Warden token, then press Enter: '
IFS= read -rs token || {
  echo; echo 'Nothing changed: press Enter after the token.' >&2; exit 1
}
echo; printf '%s\n' "$token" |
MCP_URL='http://127.0.0.1:7410/mcp' \
/usr/bin/perl -e '
use strict; use Fcntl qw(:DEFAULT :flock); use IO::Handle; use POSIX ();
my $dir = "$ENV{HOME}/.codex"; my $file = "$dir/config.toml";
my $why = "the file is not valid TOML"; my $made;
sub stop {
  unlink $made if defined $made;
  print STDERR "Nothing changed: ", $_[0] || $why, ".\n",
    "Fix the problem and run the command again.\n",
    "Never add the token through a symlink.\n";
  exit 1;
}
sub quote {
  my $t = shift; $t =~ s/(["\\])/\\$1/g;
  $t =~ s/([\x00-\x1f\x7f])/sprintf "\\u%04X", ord $1/ge; "\"$t\"";
}

# A small TOML parser. It records where each value is, and stops at an error.
my ($s, %seen, %span, %kids, %count, @lines);
my $c = qr/[^\x00-\x08\x0a-\x1f\x7f]/;
my $gap = qr/(?:[ \t]|(?:#$c*)?\r?\n)*+/;
my $x = qr/[0-9a-fA-F]/; my $u = qr/[0-9abcefABCEF]$x{3}|[dD][0-7]$x{2}/;
my $esc = qr/\\(?:[btnfr"\\]|u$u|U(?:0000$u|(?:000[1-9a-fA-F]|0010)$x{4}))/;
my $str = qr/"(?:(?=[^"\\])$c|$esc)*+"|\x27(?:(?=[^\x27])$c)*+\x27/;
my $long = qr/"{3}(?:(?=[^"\\])(?:$c|\r?\n)|$esc|\\[ \t]*\r?\n
  |"{1,2}(?=[^"]))*+"{3,5}
  |\x27{3}(?:(?=[^\x27])(?:$c|\r?\n)|\x27{1,2}(?=[^\x27]))*+\x27{3,5}/x;
my $d = qr/[0-9](?:_?[0-9])*+/;
my $hm = qr/(?:[01][0-9]|2[0-3]):[0-5][0-9]/;
my $time = qr/$hm:[0-5][0-9](?:\.[0-9]+)?/; # no leap second
my $day = qr/[0-9]{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12][0-9]|3[01])/;
my $date = qr/$day(?:[Tt ]$time(?:[Zz]|[+-]$hm)?)?/;
my $int = qr/0x$x(?:_?$x)*|0o[0-7](?:_?[0-7])*
  |0b[01](?:_?[01])*/x;
my $num = qr/[+-]?(?:inf|nan|(?:0|(?=[1-9])$d)(?:\.$d)?(?:[eE][+-]?$d)?)/;
my $plain = qr/$long|$str|true|false|$date|$time|$int|$num/;
# The text of a path, and the names of the keys that are directly in a table.
sub path { join "", map { length($_) . ":$_" } @_ }
sub names {
  my $p = path(@_); my @names;
  for (sort keys %seen) {
    next unless index($_, $p) == 0 and length $_ > length $p;
    my $rest = substr $_, length $p; my ($n) = $rest =~ /^([0-9]+):/;
    my $name = substr $rest, 1 + length $n;
    push @names, $name if length $name == $n;
  }
  @names;
}
sub raw { my $r = $span{$_[0]}; $r ? substr $s, $$r[0], $$r[1] - $$r[0] : "" }
sub text { # the characters of a string on one line, or of a bare key
  my $k = shift;
  my %e = (b => "\b", t => "\t", n => "\n", f => "\f", r => "\r");
  if ($k =~ s/^"(.*)"$/$1/) {
    $k =~ s/\\(?:u(.{4})|U(.{8})|(.))/
      $3 ? $e{$3} || $3 : chr hex($1 || $2)/gex;
  } else { $k =~ s/^\x27(.*)\x27$/$1/ }
  $k;
}
sub key {
  my @k;
  do {
    $s =~ /\G[ \t]*(?:([A-Za-z0-9_-]+)|($str))[ \t]*/gc or stop();
    push @k, text(defined $1 ? $1 : $2);
  } while $s =~ /\G\./gc;
  @k;
}
sub valid { # the days of a month, and integers of 64 bits
  my $v = shift; $v =~ tr/_//d;
  if ($v =~ /^([0-9]{4})-([0-9]{2})-([0-9]{2})/) {
    my ($y, $m, $n) = ($1, $2, $3);
    my $leap = ($y % 4 == 0 and $y % 100 || $y % 400 == 0) ? 1 : 0;
    return $n <= ($m == 2 ? 28 + $leap : 30 + ($m + int($m / 8)) % 2);
  }
  if ($v =~ /^([+-]?)([0-9]+)\z/) {
    my ($n, $max) = ($2, "922337203685477580" . ($1 eq "-" ? 8 : 7));
    return (length $n < 19 or length $n == 19 && $n le $max);
  }
  $v =~ s/^(0[xob])0+/$1/; # zeros at the start do not count
  not $v =~ /^(?:0x(?:[89a-fA-F]$x{15}|$x{17})|0o[1-7][0-7]{21}|0b1[01]{63})/;
}
sub pair { # key = value, in the table @_
  my @k = key(); my @p = (@_, @k);
  $s =~ /\G=[ \t]*/gc or stop();
  for my $i (@_ + 1 .. $#p) {
    # A dotted key cannot extend an implicit table: Codex refuses that form.
    my $t = \$seen{path(@p[0 .. $i - 1])};
    $$t ||= "dotted"; stop() if $$t ne "dotted";
  }
  stop() if $seen{path(@p)}; $seen{path(@p)} = "value";
  value(@p); $k[0];
}
sub value {
  my $p = path(@_); my $from = pos $s;
  if ($s =~ /\G\[$gap/gc) {
    for (my $i = 0; substr($s, pos $s, 1) ne "]"; $i++) {
      value(@_, "#$i"); $s =~ /\G$gap(?:,$gap|(?=\]))/gc or stop();
    }
    pos($s)++;
  } elsif ($s =~ /\G\{[ \t]*/gc) {
    $kids{$p} = [];
    if ($s =~ /\G(?=[^}])/) {
      do {
        $s =~ /\G[ \t]*/gc; my $at = pos $s; my $k = pair(@_);
        push @{$kids{$p}}, [$k, substr $s, $at, pos($s) - $at];
        $s =~ /\G[ \t]*/gc;
      } while $s =~ /\G,/gc;
    }
    $s =~ /\G\}/gc or stop();
  } else { $s =~ /\G($plain)/gc && valid($1) or stop() }
  $span{$p} = [$from, pos $s];
}
sub header {
  my $list = $_[0] eq "[["; my @k = key(); my $last = pop @k; my @t;
  $s =~ /\G\]/gc or stop() for 1 .. length $_[0];
  for (@k) {
    push @t, $_; my $p = path(@t);
    stop() if ($seen{$p} ||= "parent") eq "value";
    push @t, "#$count{$p}" if $count{$p};
  }
  push @t, $last; my $p = path(@t);
  my $free = $list ? "list" : "parent";
  stop() if ($seen{$p} ||= $free) ne $free;
  if ($list) { push @t, "#" . ++$count{$p} } else { $seen{$p} = "table" }
  @t;
}
sub parse {
  $s = shift; pos($s) = 0; my @t;
  %seen = (); %span = (); %kids = (); %count = (); @lines = ();
  while ($s =~ /\G$gap/gc, pos($s) < length $s) {
    my $at = pos $s; my $k;
    if ($s =~ /\G(\[\[?)/gc) { @t = header($1) } else { $k = pair(@t) }
    $s =~ /\G[ \t]*(?:#$c*)?\r?\n/gc or stop();
    push @lines, [path(@t), $k, $at, pos $s];
  }
}

# The bytes of the file and what identifies it, or nothing without a file.
sub missing {
  POSIX::errno() == POSIX::ENOENT() or stop("~/.codex cannot be read"); ();
}
sub folder {
  lstat $dir or return missing();
  stop("~/.codex is a symlink") if -l _;
  stop("~/.codex is not a folder") unless -d _;
  1;
}
sub id { "@_[0, 1, 7, 9, 10]" } # device, inode, size, mtime, ctime
sub load {
  folder() or return;
  my @old = lstat $file or return missing();
  stop("config.toml is a symlink") if -l _;
  stop("config.toml is not a regular file") unless -f _;
  my $bad = "config.toml cannot be read";
  sysopen my $in, $file, O_RDONLY | O_NOFOLLOW or stop($bad);
  binmode $in; local $/; my $bytes = <$in>; my @new = stat $in;
  my $id = id(@old);
  stop($bad) if not defined $bytes or $in->error or not close $in;
  # Look at the name again: another program can replace the file at any time.
  stop("config.toml changed during the update") unless $id eq id(@new)
    and length $bytes == $new[7] and $id eq id(lstat $file);
  ($bytes, $id);
}
sub utf8 { # Perl also decodes surrogates and numbers above U+10FFFF
  utf8::decode($_[0]) and not $_[0] =~ /[\x{d800}-\x{dfff}]|[^\0-\x{10ffff}]/;
}
sub eol { substr($_[0], 0, $_[1]) =~ /(\r?\n)[^\n]*\z/ ? $1 : "\n" }

my $url = $ENV{MCP_URL}; my $token = join "", <STDIN>;
utf8($token) && utf8($url) or stop("the token or the address is not UTF-8");
$token =~ s/^\s+|\s+$//g;
stop("there is no token") unless length $token;
stop("put the MCP address in place of $url") unless $url =~ m{^https?://};

# Another run waits here until this one ends. The lock file stays.
my $no = "cannot write in ~/.codex"; my $lock = "$dir/.config.toml.warden-lock";
mkdir $dir, 0700; folder() or stop($no);
if (lstat $lock) { stop("$lock is not a regular file") unless -f _ }
else { missing() }
sysopen my $held, $lock, O_RDWR | O_CREAT | O_NOFOLLOW, 0600 or stop($no);
flock $held, LOCK_EX or stop("~/.codex cannot be locked");

my ($bytes, $id) = load(); my $text = defined $id ? $bytes : "";
utf8($text) or stop("the file is not UTF-8");
stop() if $text =~ /\r\z/;
$text .= eol($text, length $text) if $text =~ /[^\n]\z/;
parse($text);

my @w = ("mcp_servers", "warden"); my @h = (@w, "http_headers");
my ($m, $w, $h) = (path("mcp_servers"), path(@w), path(@h));
my $old = "bearer_token_env_var"; my $wait = "tool_timeout_sec";
sub kind { $seen{$_[0]} || "" }
sub auth { grep { lc $_ eq "authorization" } names(@_) }
# Codex rejects these keys next to url, or they also set Authorization.
my @other = qw(command args env env_vars cwd bearer_token http_headers_helper);
for my $k (@other) {
  stop("the Warden entry has $k") if kind(path(@w, $k));
}
stop("the Warden entry has env_http_headers for Authorization")
  if auth(@w, "env_http_headers");
my @auth = auth(@h);
stop("the Warden entry has a form that this command does not know")
  if @auth > 1 or grep { kind($_) eq "list" } $m, $w, $h
  or grep { kind($_) eq "dotted" } $w, $h
  or grep { kind($_) eq "value" and not $kids{$_} } $m, $w, $h
  or grep { kind($_) and kind($_) ne "value" }
    map { path(@w, $_) } "url", $old, $wait;
# Other headers can be secrets of the old server. Do not send them to another.
sub origin {
  $_[0] =~ m{^(https?)://([a-z0-9_.-]+|\[[0-9a-f:.]+\])
    (?::([0-9]+))?(?:[/?\#]|\z)}xi or return "";
  join " ", lc $1, lc $2, defined $3 ? $3 + 0 : lc $1 eq "http" ? 80 : 443;
}
my $was = text(raw(path(@w, "url")));
stop("the address is for another server, and the entry has other headers")
  if names(@h) + names(@w, "env_http_headers") > @auth
  and $was ne $url and (origin($was) eq "" or origin($was) ne origin($url));

# An inline table with new pairs, and its old pairs without the names in $drop.
sub table {
  my ($p, $drop, @new) = @_; my %drop = map { ($_ => 1) } @$drop;
  push @new, map { $drop{$$_[0]} ? () : $$_[1] } @{$kids{$p} || []};
  "{ " . join(", ", @new) . " }";
}
my $bearer = quote("Bearer $token"); my $address = quote($url); my @edits;
sub fill { # set a value, or add it after the header of the table @$t
  my ($t, @set) = @_; my $p = path(@$t); my $add = "";
  my ($top) = grep { $$_[0] eq $p and not defined $$_[1] } @lines;
  my $nl = eol($text, $$top[3]);
  for (@set) {
    my $at = $span{path(@$t, $$_[0])};
    if ($at) { push @edits, [@$at, $$_[1]] }
    else { $add .= "$$_[0] = $$_[1]$nl" }
  }
  push @edits, [$$top[3], $$top[3], $add];
}
my @set = (["url", $address]);
push @set, ["http_headers", table($h, \@auth, "Authorization = $bearer")]
  unless kind($h) eq "table";
my $timed = kind(path(@w, $wait)); push @set, [$wait, 150] unless $timed;
my @pairs = map { "$$_[0] = $$_[1]" } @set;
my $inline = table($w, ["url", "http_headers", $old], @pairs);
if ($kids{$w}) { push @edits, [@{$span{$w}}, $inline] }
elsif ($kids{$m}) {
  push @edits, [@{$span{$m}}, table($m, [], "warden = $inline")];
} elsif (kind($w) eq "table") {
  fill(\@w, @set);
  for (grep { $$_[0] eq $w and defined $$_[1] and $$_[1] eq $old } @lines) {
    # Remove the line. With a comment, remove only the part before it.
    my ($from, $to) = @$_[2, 3]; my $end = $span{path(@w, $old)}[1];
    if (substr($text, $end, $to - $end) =~ /^([ \t]*)#/) {
      $to = $end + length $1;
    } else { $from-- while substr($text, $from - 1, 1) =~ /[ \t]/ }
    push @edits, [$from, $to, ""];
  }
} else {
  push @edits, [length $text, length $text, join eol($text, length $text),
    ($text eq "" ? () : ""), "[mcp_servers.warden]", @pairs, ""];
}
my $name = "Authorization";
if (kind($h) eq "table") {
  $name = $auth[0] if @auth; fill(\@h, [$name, $bearer]);
}

# Change the text from its end to its start. Then check the result.
sub others { # all that the update must not change
  my %own = map { ($_ => 1) } $m, $w, $h, path(@w, "url"), path(@w, $old),
    ($timed ? () : path(@w, $wait)), map { path(@h, $_) } auth(@h);
  my %all = (%seen, %span);
  path(map { ($_, kind($_), raw($_)) } grep { not $own{$_} } sort keys %all);
}
my $before = others();
substr($text, $$_[0], $$_[1] - $$_[0]) = $$_[2]
  for sort { $$b[0] <=> $$a[0] or $$b[1] <=> $$a[1] } @edits;
$why = "the new text did not pass its check";
parse($text); @auth = auth(@h);
stop() unless others() eq $before and raw(path(@w, "url")) eq $address
  and @auth == 1 and raw(path(@h, $name)) eq $bearer
  and not $seen{path(@w, $old)} and $seen{path(@w, $wait)};

# Write a private file next to the old one, then replace the old one.
utf8::encode($text); my $new = "$file.$$";
sysopen my $out, $new, O_WRONLY | O_CREAT | O_EXCL, 0600 or stop($no);
$made = $new; binmode $out;
print($out $text) && close($out) or stop($no);
chmod(0600, $new) == 1 && ((stat $new)[2] & 07777) == 0600
  or stop("the file cannot be made private");
# The last check. Only the rename comes after it.
my ($now, $nid) = load();
stop("config.toml changed during the update") unless defined $id
  ? defined $nid && $nid eq $id && $now eq $bytes : not defined $nid;
rename $new, $file or stop($no);
print "Warden is in ~/.codex/config.toml. Quit Codex and open it again.\n";
')
```

## Connect sources

In a terminal, `warden setup` asks which sources to connect. Run it again to add one. You can also name them:

```sh
warden setup --connect google --google-address you@example.com
warden setup --connect granola,notion
```

Or use the commands: `warden google connect`, `warden granola connect`, `warden notion connect`, `warden superlist connect`, and `warden whatsapp check` on macOS. The [reference](reference.md) covers each source.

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
4. It restarts the server and the dashboard, and on macOS the proxy and the bridge to Hosted Warden. It restarts a service only if it runs, and if launchd or systemd confirms that it uses this data folder and the program that was updated. It does not change the service files. It does not restart or rebuild the WhatsApp reader.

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
  - A script that it starts names the Warden command, a variable such as `$WARDEN_BIN` or a path in a Warden package. Comments do not count, but a comment behind a command counts if the line also has a quote, a variable or an escape character. The same applies to a command in `package.json` that `npm`, `pnpm`, `yarn`, `bun` or `node --run` starts.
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

On macOS, there is one exception to both rules.
If a file with the bridge token can still be in the data folder, Warden stops before it edits the shell files and removes the program.
The program stays, because its `warden bridge disconnect` command removes the token.
Warden then prints these steps and exits with code 1.

1. Run `warden bridge disconnect` to revoke this Mac and remove the token.
2. If the token stays, delete it by hand in the `bridge/` folder of your data folder. Then revoke this Mac in **Integrations** in Hosted Warden.
3. Run `warden uninstall` again.

With `--keep-data`, Warden does not remove data, so this exception does not apply. Warden then removes the program and keeps the token.

If Warden refuses a shared folder, choose one of these options.

- Remove Warden's own entries by hand.
- Move the other files out of the folder. Then run `warden uninstall` again.
- Run `warden uninstall --keep-data` to keep the entire folder. This option also works with a shared folder.

If the folder holds only Warden entries, Warden removes them one at a time.
It removes the folder only when it is empty.
Warden checks the folder again after the prompt. If the folder becomes shared, it removes nothing from it.

Warden recognizes these entries.

- `config.yaml`, `.env`, `warden.db`, `warden.db-wal`, `warden.db-shm` and `warden.db-journal`
- The folders `tokens/`, `google/`, `granola/`, `notion/`, `superlist/`, `beeper/`, `bin/`, `build/`, `logs/`, `tmp/` and `run/`, with their contents
- The folder `webhooks/`, only if each entry in it is the webhook key or a temporary key file of Warden. One other entry makes the data folder shared.
- On macOS, the folder `bridge/`, only if each entry in it is a file that Warden knows. See [Files](bridge.md#files). One other entry makes the data folder shared.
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
Revoke access in Google account permissions, Notion connections, Granola and Superlist.
If this Mac has a bridge to Hosted Warden, open **Integrations** in Hosted Warden and revoke this Mac. The uninstall does not revoke its token.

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

The bridge has its own steps, because another Warden folder can have a bridge with the same label.
If `bridge/service.json` in your data folder has another `label`, use that label in these commands.

```sh
label="${WARDEN_SERVICE_PREFIX:-dev.warden}.bridge"
plist="$HOME/Library/LaunchAgents/$label.plist"
launchctl print "gui/$(id -u)/$label" | grep -E "WARDEN_HOME|pid ="
plutil -extract Label raw "$plist"
plutil -extract EnvironmentVariables.WARDEN_HOME raw "$plist"
```

1. Check the loaded job and the file. Each one that exists must name your Warden data folder in `WARDEN_HOME`. The `Label` in the file must be the label of the bridge.
2. If one of them names another folder, or if you cannot read its folder, do not remove it.
3. If the loaded job is yours, run `launchctl bootout "gui/$(id -u)/$label"`. Run the `launchctl print` command again until it says `Could not find service`.
4. If the file is yours, run `rm "$plist"`.
5. If you started `warden bridge start` in a terminal, press Ctrl-C there. If you cannot find the terminal, read `pid` and `started` in `bridge/daemon.lock` in your data folder. Run `ps -p <pid> -o args=`, and make sure that the output shows `bridge start`. Then run `LC_ALL=C TZ=UTC ps -p <pid> -o lstart=`, and compare the start time with `started` in `daemon.lock`. If both are the same, run `kill <pid>`. If the times differ, another process has this number now. Do not stop it.
6. In Hosted Warden, open **Integrations** and revoke this device. The removal of the files on this Mac does not revoke its token.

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

1. Stop any Warden process that you started by hand, also `warden bridge start`.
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
- API key expired: **Needs attention** on the Dashboard and `warden doctor` show that the purpose check is failing. Put a new key in `~/.config/warden/.env`, then run `warden service restart`. The warning goes away after the next check that succeeds.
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
| `--connect LIST` | Connect these sources: `google`, `granola`, `notion`, `superlist`, `whatsapp` (macOS). Use commas, or repeat the flag. |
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
