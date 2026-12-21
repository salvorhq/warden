#!/usr/bin/env bash
# Warden installer.
#
#   git clone https://github.com/salvorhq/warden.git
#   cd warden && ./install.sh
#
# What it does:
#   1. Checks the OS (macOS or Linux) and shows what will happen. Then it starts. Ctrl-C stops it.
#   2. [1/5] Finds a Node.js 24 or later, or offers to install one.
#   3. [2/5] Installs Warden with "npm install -g". From a checkout it first builds a package of the checkout
#      (npm ci, npm pack). Without a checkout it installs @salvorhq/warden. The npm output goes to a log file.
#   4. Starts "warden setup", which does steps 3 to 5: the data folder, the background service and the agent token.
#
# It never uses sudo on macOS. On Linux it asks before it runs sudo.
# It never installs Homebrew. Run with --help for the options.
#
# Warden on Linux is new. Please report problems at https://github.com/salvorhq/warden/issues.
# The Linux path is for Arch (and Arch based distros such as Omarchy), with instructions for other distros.

set -euo pipefail

WARDEN_PACKAGE="${WARDEN_INSTALL_PACKAGE:-@salvorhq/warden}"
CHECKOUT=""        # the git checkout that holds this script, when there is one and no WARDEN_INSTALL_PACKAGE
MIN_NODE=24

NODE_CHOICE=""     # 24 | latest | current, empty: keep a suitable Node, else 24
ASSUME_YES=0
RUN_SETUP=1
DRY_RUN=0
PREFIX="${npm_config_prefix:-}"
SETUP_ARGS=()      # flags for "warden setup"
HOME_ARG=""        # --home DIR
AGENT_ARG=""       # --agent ID
SKIP_SERVICES=0
NO_DASHBOARD=0
LINUX_NOTE="Warden on Linux is new. Please report problems at https://github.com/salvorhq/warden/issues."

say() { printf '%s\n' "$*"; }
warn() { printf 'warning: %s\n' "$*" >&2; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

usage() {
  cat <<'EOF'
Usage: install.sh [options]

The installer shows what it will do, then starts. Press Ctrl-C to stop. It asks only before
it installs Node.js, and for the OpenRouter API key (hidden, press Enter to add it later).
Each default below can be changed with a flag.

Run from a git checkout, it builds and installs that checkout.

Install:
  --node 24|latest|current  Node.js to use (macOS). Default: keep a Node 24 or later that is
                            already installed, else Node 24 from Homebrew. latest is the newest
                            Homebrew "node". current keeps the installed Node (24 or later).
  --prefix DIR              Install into this npm prefix (DIR/bin/warden). Default: the npm global
                            folder, or ~/.local when npm cannot write that folder without sudo.
  --yes                     Do not ask. Take the default for every question (also in setup).
  --no-setup                Stop after the install. Run "warden setup" later.
  --dry-run                 Show what the installer would do. Change nothing.
  -h, --help                Show this text.

Setup (passed to "warden setup"):
  --home DIR                Data folder (default: WARDEN_HOME or ~/.config/warden).
  --name NAME               Owner name (default: the full name of your account, else the user name).
  --api-key-file FILE       Read the OpenRouter API key from FILE.
  --use-shell-key           Save OPENROUTER_API_KEY from the shell without the question.
  --agent ID                First agent (default: claude-code).
  --connect LIST            Connect sources at the end: google, granola, notion, whatsapp (macOS).
                            Separate them with commas. Default: connect none.
  --google-address ADDRESS  The Google address for --connect google.
  --linger, --no-linger     Linux: keep Warden running after you log out, or not (default: on).
                            Linger tries loginctl, then sudo. sudo may ask for your password.
  --no-path-edit            Do not add the warden folder to PATH in your shell profile. Print the line.
  --dashboard               Run the dashboard as a service, also in an existing config.
  --no-dashboard            A new config without the dashboard service.
  --skip STEP               Skip a part of setup: services, agent, connect, dashboard (commas or repeat).

Environment:
  WARDEN_INSTALL_PACKAGE    Install this package or tarball. Default: this checkout, else @salvorhq/warden.
  npm_config_prefix         The npm prefix, the same as --prefix.
  WARDEN_HOME               The data folder, the same as --home.
EOF
}

# --- small helpers. Tests source this file with WARDEN_INSTALL_LIB=1 and call them. ---

root_warning() {
  if [ "$1" = 0 ]; then
    warn "Warden is designed for a regular user account. Running the installer as root can cause permission or user service problems on a normal Mac or Linux machine. Switch to a non-root user, unless you are installing on purpose in a root-only container or VPS."
  fi
}

# The major version from "v24.3.0" or "24.3.0". Empty when it does not parse.
node_major() {
  local v="${1#v}"
  v="${v%%.*}"
  case "$v" in
    ''|*[!0-9]*) printf '' ;;
    *) printf '%s' "$v" ;;
  esac
}

# Exit 0 when the version is 24 or later.
node_suitable() {
  local major
  major="$(node_major "$1")"
  [ -n "$major" ] && [ "$major" -ge "$MIN_NODE" ]
}

# macos | linux | other, from a uname -s value.
detect_os() {
  case "$1" in
    Darwin) printf 'macos' ;;
    Linux) printf 'linux' ;;
    *) printf 'other' ;;
  esac
}

# Read one key (ID or ID_LIKE) from an os-release file. Quotes are removed.
os_release_value() {
  local file="$1" key="$2" line value
  [ -r "$file" ] || return 0
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in
      "$key="*)
        value="${line#*=}"
        value="${value#\"}"; value="${value%\"}"
        value="${value#\'}"; value="${value%\'}"
        printf '%s' "$value"
        return 0
        ;;
    esac
  done < "$file"
}

# Exit 0 for Arch Linux or a distro based on it (ID=arch, or arch in ID_LIKE).
is_arch_like() {
  local file="$1" id like word
  id="$(os_release_value "$file" ID)"
  like="$(os_release_value "$file" ID_LIKE)"
  [ "$id" = "arch" ] && return 0
  for word in $like; do
    [ "$word" = "arch" ] && return 0
  done
  return 1
}

# Choose the Node to use.
#   $1: the requested choice (24, latest, current or empty)
#   $2: the version of the Node already found (empty when there is none)
# Prints 24, latest or current. Exit 1 with a message when the choice cannot work.
# With no request, a suitable Node already installed is kept. Otherwise the default is 24.
resolve_node_choice() {
  local requested="$1" found="$2"
  case "$requested" in
    24|latest) printf '%s' "$requested" ;;
    current)
      if [ -n "$found" ] && node_suitable "$found"; then
        printf 'current'
      else
        printf 'The installed Node (%s) is not 24 or later. Use --node 24 or --node latest.\n' "${found:-none}" >&2
        return 1
      fi
      ;;
    '')
      if [ -n "$found" ] && node_suitable "$found"; then printf 'current'; else printf '24'; fi
      ;;
    *)
      printf 'Unknown --node value "%s". Use 24, latest or current.\n' "$requested" >&2
      return 1
      ;;
  esac
}

# The stable Homebrew path for a choice. Never a versioned Cellar path: that breaks after brew upgrade.
brew_node_dir() {
  local brew_prefix="$1" choice="$2"
  case "$choice" in
    24) printf '%s/opt/node@24/bin' "$brew_prefix" ;;
    latest) printf '%s/opt/node/bin' "$brew_prefix" ;;
  esac
}

# Exit 0 when DIR is a Warden git checkout: package.json of @salvorhq/warden, src/ and the prepack script.
is_checkout() {
  local dir="$1"
  [ -n "$dir" ] && [ -f "$dir/package.json" ] && [ -d "$dir/src" ] && [ -f "$dir/scripts/prepack.mjs" ] &&
    grep -q '"name": "@salvorhq/warden"' "$dir/package.json"
}

if [ "${WARDEN_INSTALL_LIB:-}" = 1 ]; then
  # sourced by the tests: stop before anything runs.
  # shellcheck disable=SC2317
  return 0 2>/dev/null || exit 0
fi

# --- the install ---

# value FLAG ARGC: dies when a flag that needs a value has none.
need_value() { [ "$2" -ge 2 ] || die "$1 needs a value."; }

while [ $# -gt 0 ]; do
  case "$1" in
    --node) need_value "$1" $#; NODE_CHOICE="$2"; shift 2 ;;
    --node=*) NODE_CHOICE="${1#--node=}"; shift ;;
    --yes|-y) ASSUME_YES=1; shift ;;
    --no-setup) RUN_SETUP=0; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    --prefix) need_value "$1" $#; PREFIX="$2"; shift 2 ;;
    --prefix=*) PREFIX="${1#--prefix=}"; shift ;;
    --home) need_value "$1" $#; HOME_ARG="$2"; SETUP_ARGS+=(--home "$2"); shift 2 ;;
    --agent) need_value "$1" $#; AGENT_ARG="$2"; SETUP_ARGS+=(--agent "$2"); shift 2 ;;
    --skip)
      need_value "$1" $#
      case ",$2," in *,services,*|*,3,*) SKIP_SERVICES=1 ;; esac
      SETUP_ARGS+=(--skip "$2"); shift 2 ;;
    --name|--api-key-file|--connect|--google-address)
      need_value "$1" $#; SETUP_ARGS+=("$1" "$2"); shift 2 ;;
    --use-shell-key|--linger|--no-linger|--dashboard|--no-path-edit) SETUP_ARGS+=("$1"); shift ;;
    --no-dashboard) NO_DASHBOARD=1; SETUP_ARGS+=("$1"); shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "Unknown option: $1. Run with --help." ;;
  esac
done

# A piped script (curl | bash) reads the script on stdin, so questions use /dev/tty.
HAVE_TTY=0
if [ -t 0 ]; then
  HAVE_TTY=1
elif (exec </dev/tty) 2>/dev/null; then
  HAVE_TTY=2
fi

# ask QUESTION DEFAULT: prints the answer. --yes or no terminal: the default.
ask() {
  local question="$1" default="$2" answer=""
  if [ "$ASSUME_YES" = 1 ] || [ "$HAVE_TTY" = 0 ]; then
    printf '%s %s\n' "$question" "$default" >&2
    printf '%s' "$default"
    return 0
  fi
  if [ "$HAVE_TTY" = 1 ]; then
    printf '%s ' "$question" >&2
    IFS= read -r answer || answer=""
  else
    printf '%s ' "$question" >/dev/tty
    IFS= read -r answer </dev/tty || answer=""
  fi
  printf '%s' "${answer:-$default}"
}

# confirm QUESTION DEFAULT(y|n): exit 0 for yes.
confirm() {
  local hint="[y/N]" answer
  [ "$2" = y ] && hint="[Y/n]"
  answer="$(ask "$1 $hint" "$2")"
  case "$answer" in
    [Yy]|[Yy][Ee][Ss]) return 0 ;;
    *) return 1 ;;
  esac
}

# pacman_node: install nodejs and npm with pacman. The output is kept and printed indented under the step.
# It is printed in full on success and on failure, so no error is hidden. --noprogressbar keeps the download bars out.
pacman_node() {
  if [ "$DRY_RUN" = 1 ]; then
    say "      [dry-run] sudo pacman -S --needed --noconfirm --noprogressbar nodejs npm"
    return 0
  fi
  PACMAN_LOG="$(mktemp "${TMPDIR:-/tmp}/warden-pacman-XXXXXX")"
  PACMAN_STATUS=0
  # The redirect is done by this shell, into a file that this user owns.
  # shellcheck disable=SC2024
  sudo pacman -S --needed --noconfirm --noprogressbar nodejs npm >"$PACMAN_LOG" 2>&1 || PACMAN_STATUS=$?
  sed 's/^/      /' "$PACMAN_LOG"
  rm -f "$PACMAN_LOG"
  return "$PACMAN_STATUS"
}


# run COMMAND...: runs it, or only prints it with --dry-run.
run() {
  if [ "$DRY_RUN" = 1 ]; then
    say "      [dry-run] $*"
  else
    "$@"
  fi
}

# The version of a node binary, or empty.
version_of() {
  [ -x "$1" ] && "$1" --version 2>/dev/null || true
}

# Find the first suitable node: PATH first, then the well-known Homebrew folders.
find_node() {
  local candidate
  for candidate in "$(command -v node 2>/dev/null || true)" \
    /opt/homebrew/opt/node@24/bin/node /opt/homebrew/bin/node /usr/local/opt/node@24/bin/node /usr/local/bin/node; do
    [ -n "$candidate" ] || continue
    if node_suitable "$(version_of "$candidate")"; then
      printf '%s' "$candidate"
      return 0
    fi
  done
  return 0
}

# "~/x" for a path in the home folder.
tilde() {
  case "$1" in
    "$HOME") printf '~' ;;
    "$HOME"/*) printf '~%s' "${1#"$HOME"}" ;;
    *) printf '%s' "$1" ;;
  esac
}

# ./install.sh in a checkout installs that checkout. A piped script (curl | bash) has no file, so no checkout.
if [ -z "${WARDEN_INSTALL_PACKAGE:-}" ] && [ -n "${BASH_SOURCE[0]:-}" ] && [ -f "${BASH_SOURCE[0]}" ]; then
  SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  is_checkout "$SCRIPT_DIR" && CHECKOUT="$SCRIPT_DIR"
fi

OS="$(detect_os "$(uname -s)")"
say "Warden installer"
if [ "$(id -u 2>/dev/null || true)" = 0 ]; then
  root_warning 0
fi
say ""
[ "$DRY_RUN" = 1 ] && say "Dry run: nothing is installed or changed." && say ""

# --- look before asking: find Node and decide what step 1 does. Nothing changes here. ---

NODE_BIN=""        # the folder of the Node that Warden uses
NODE_PLAN=""       # keep | brew | pacman
NODE_FORMULA=""
FOUND="$(find_node)"
FOUND_VERSION=""
[ -n "$FOUND" ] && FOUND_VERSION="$(version_of "$FOUND")"
MACHINE="this computer"
case "$OS" in
  macos)
    MACHINE="this Mac"
    CHOICE="$(resolve_node_choice "$NODE_CHOICE" "$FOUND_VERSION")" || exit 1
    if [ "$CHOICE" = current ]; then
      NODE_BIN="$(dirname "$FOUND")"
      NODE_PLAN=keep
    else
      BREW="$(command -v brew 2>/dev/null || true)"
      [ -z "$BREW" ] && [ -x /opt/homebrew/bin/brew ] && BREW=/opt/homebrew/bin/brew
      [ -z "$BREW" ] && [ -x /usr/local/bin/brew ] && BREW=/usr/local/bin/brew
      if [ -z "$BREW" ]; then
        # a Node 24 found earlier may still match the choice "24".
        if [ "$CHOICE" = 24 ] && [ "$(node_major "$FOUND_VERSION")" = 24 ]; then
          NODE_BIN="$(dirname "$FOUND")"
          NODE_PLAN=keep
        else
          say "Warden needs Node.js $MIN_NODE or later. Homebrew is not installed, and this installer does not install it."
          say "Install Node $MIN_NODE in one of these ways, then run the installer again:"
          say "  - Homebrew (https://brew.sh): brew install node@24"
          say "  - The official installer: https://nodejs.org/en/download"
          say "  - A version manager such as nvm or fnm: nvm install 24"
          exit 1
        fi
      else
        NODE_BIN="$(brew_node_dir "$("$BREW" --prefix)" "$CHOICE")"
        NODE_FORMULA=node@24
        [ "$CHOICE" = latest ] && NODE_FORMULA=node
        if node_suitable "$(version_of "$NODE_BIN/node")"; then NODE_PLAN=keep; else NODE_PLAN=brew; fi
      fi
    fi
    ;;
  linux)
    if [ -n "$FOUND" ]; then
      NODE_BIN="$(dirname "$FOUND")"
      NODE_PLAN=keep
    elif is_arch_like /etc/os-release; then
      NODE_PLAN=pacman
    else
      say "Note: $LINUX_NOTE"
      say ""
      say "Warden needs Node.js $MIN_NODE or later. Install it in one of these ways, then run the installer again:"
      say "  - Your distro packages, when they have Node $MIN_NODE or later"
      say "  - NodeSource packages: https://github.com/nodesource/distributions"
      say "  - A version manager such as nvm or fnm: nvm install 24"
      exit 1
    fi
    ;;
  *)
    die "Warden supports macOS and Linux. This system is $(uname -s)."
    ;;
esac

DATA_DIR="${HOME_ARG:-${WARDEN_HOME:-$HOME/.config/warden}}"
AGENT_ID="${AGENT_ARG:-claude-code}"
AGENT_NAME="agent \"$AGENT_ID\""
[ "$AGENT_ID" = claude-code ] && AGENT_NAME="Claude Code"

# --- the overview and the one question ---

[ "$OS" = linux ] && say "Note: $LINUX_NOTE" && say ""
if [ "$RUN_SETUP" = 1 ]; then
  say "This installs Warden and sets it up on $MACHINE:"
else
  say "This installs Warden on $MACHINE:"
fi
WHAT="Warden"
[ -n "$CHECKOUT" ] && WHAT="Warden, built from the checkout in $(tilde "$CHECKOUT")"
case "$NODE_PLAN" in
  keep) say "  - $WHAT, with the Node.js $(version_of "$NODE_BIN/node") that you already have" ;;
  brew) say "  - Node.js from Homebrew (\"brew install $NODE_FORMULA\", asks first), then $WHAT" ;;
  pacman) say "  - Node.js 24 or later, from pacman (asks before it uses sudo), then $WHAT" ;;
esac
if [ "$RUN_SETUP" = 1 ]; then
  say "  - Your data in $(tilde "$DATA_DIR") (private to your user)"
  if [ "$SKIP_SERVICES" = 0 ]; then
    SERVICE_LINE="  - A background service"
    [ "$OS" = linux ] && SERVICE_LINE="$SERVICE_LINE (systemd user service)"
    SERVICE_LINE="$SERVICE_LINE that keeps Warden running"
    # a new config runs the dashboard as a service. An existing config keeps its own setting.
    [ "$NO_DASHBOARD" = 0 ] && [ ! -e "$DATA_DIR/config.yaml" ] && SERVICE_LINE="$SERVICE_LINE, and the dashboard"
    say "$SERVICE_LINE"
  fi
  say "  - An access token for $AGENT_NAME"
fi
say ""
say "Press Enter to accept the answer in [brackets]. Press Ctrl-C to stop at any time."
[ "$RUN_SETUP" = 1 ] && say "You can run \"warden setup\" again later. It keeps your data."
say ""

# --- [1/5] Node.js ---

case "$NODE_PLAN" in
  keep)
    say "[1/5] Checking Node.js... found $(version_of "$NODE_BIN/node")"
    ;;
  brew)
    say "[1/5] Checking Node.js... not found"
    if confirm "      Warden needs Node.js $MIN_NODE or later. Install it with Homebrew (\"brew install $NODE_FORMULA\")?" y; then
      run "$BREW" install "$NODE_FORMULA"
      [ "$DRY_RUN" = 1 ] || node_suitable "$(version_of "$NODE_BIN/node")" || die "Node is still missing after brew. Check the brew output."
      [ "$DRY_RUN" = 1 ] || say "      found $(version_of "$NODE_BIN/node")"
    else
      die "Warden needs Node $MIN_NODE or later. Install it, then run the installer again."
    fi
    ;;
  pacman)
    say "[1/5] Checking Node.js... not found"
    say "      Warden needs Node.js $MIN_NODE or later. Install it with pacman?"
    if confirm "      This runs \"sudo pacman -S --needed --noconfirm nodejs npm\" and asks for your password." y; then
      pacman_node || die "pacman could not install Node.js. See the pacman output above."
      FOUND="$(find_node)"
      [ -n "$FOUND" ] || [ "$DRY_RUN" = 1 ] || die "Node is still missing after pacman. Check the pacman output."
      NODE_BIN="$(dirname "${FOUND:-/usr/bin/node}")"
      [ "$DRY_RUN" = 1 ] || say "      found $(version_of "$FOUND")"
    else
      die "Install Node $MIN_NODE or later (sudo pacman -S nodejs npm), then run the installer again."
    fi
    ;;
esac
[ "$OS" = linux ] && [ -n "$NODE_CHOICE" ] && [ "$NODE_CHOICE" != current ] && say "      Note: --node $NODE_CHOICE applies to macOS only. Using $NODE_BIN/node."

NODE="$NODE_BIN/node"
NPM="$NODE_BIN/npm"
if [ "$DRY_RUN" = 0 ] || [ -x "$NPM" ]; then
  [ -x "$NPM" ] || die "npm is missing next to $NODE."
fi
# npm runs "node" from PATH for install scripts. Put the chosen Node first.
ORIGINAL_PATH="$PATH"
export PATH="$NODE_BIN:$PATH"

# --- [2/5] the package ---

# A global prefix that this user cannot write (for example /usr) would need sudo. Offer ~/.local instead.
STEP2="[2/5] Installing Warden..."
STEP2_OPEN=0
if [ -z "$PREFIX" ] && [ -x "$NPM" ]; then
  GLOBAL="$("$NPM" prefix -g 2>/dev/null || true)"
  if [ -n "$GLOBAL" ] && [ ! -w "$GLOBAL/lib" ] && [ ! -w "$GLOBAL" ]; then
    say "$STEP2"
    STEP2_OPEN=1
    say "      npm cannot write to $GLOBAL without sudo. Warden goes in ~/.local instead (no sudo)."
    say "      To use another folder, run the installer with --prefix DIR."
    PREFIX="$HOME/.local"
  fi
fi

INSTALL=("$NPM" install -g --no-fund --no-audit)
[ -n "$PREFIX" ] && INSTALL+=(--prefix "$PREFIX")
if [ "$STEP2_OPEN" = 0 ]; then
  if [ -n "$CHECKOUT" ]; then say "$STEP2"; STEP2_OPEN=1; else printf '%s ' "$STEP2"; fi
fi
if [ "$DRY_RUN" = 1 ]; then
  [ "$STEP2_OPEN" = 1 ] || say ""
  if [ -n "$CHECKOUT" ]; then
    say "      [dry-run] cd $CHECKOUT && $NPM ci && $NPM pack --pack-destination TEMP"
    INSTALL+=("TEMP/salvorhq-warden-VERSION.tgz")
  else
    INSTALL+=("$WARDEN_PACKAGE")
  fi
  say "      [dry-run] ${INSTALL[*]}"
else
  # npm notices and progress go to a log. The log path shows only when npm fails.
  LOG="$(mktemp "${TMPDIR:-/tmp}/warden-install-XXXXXX")"
  step_failed() {
    if [ "$STEP2_OPEN" = 1 ]; then say "      failed"; else say "failed"; fi
    die "$1 The npm output is in $LOG"
  }
  if [ -n "$CHECKOUT" ]; then
    # npm pack runs "prepack", which compiles dist/. The tarball holds what npm publish would ship.
    say "      Building a package from $(tilde "$CHECKOUT"). This takes a minute or two."
    PACK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/warden-pack-XXXXXX")"
    (cd "$CHECKOUT" && npm_config_update_notifier=false "$NPM" ci --no-fund --no-audit &&
      npm_config_update_notifier=false "$NPM" pack --pack-destination "$PACK_DIR") >"$LOG" 2>&1 ||
      step_failed "npm could not build Warden from $CHECKOUT."
    WARDEN_PACKAGE="$(find "$PACK_DIR" -maxdepth 1 -name 'salvorhq-warden-*.tgz' | head -n 1)"
    [ -n "$WARDEN_PACKAGE" ] || step_failed "npm pack made no package in $PACK_DIR."
  fi
  INSTALL+=("$WARDEN_PACKAGE")
  if npm_config_update_notifier=false "${INSTALL[@]}" >>"$LOG" 2>&1; then
    rm -f "$LOG"
    [ -n "$CHECKOUT" ] && rm -rf "$PACK_DIR"
    if [ "$STEP2_OPEN" = 1 ]; then say "      done"; else say "done"; fi
  else
    step_failed "npm could not install $WARDEN_PACKAGE."
  fi
fi

if [ -n "$PREFIX" ]; then
  BIN_DIR="$PREFIX/bin"
elif [ -x "$NPM" ]; then
  BIN_DIR="$("$NPM" prefix -g)/bin"
else
  BIN_DIR="(npm prefix -g)/bin"
fi
WARDEN="$BIN_DIR/warden"
if [ "$DRY_RUN" = 0 ]; then
  [ -e "$WARDEN" ] || die "The install finished, but $WARDEN is missing."
fi

# Lines for the shell profile. Setup shows them in its summary.
PROFILE=""
case ":$PATH:" in
  *":$BIN_DIR:"*) ;;
  *)
    case "$BIN_DIR" in
      "$HOME"/*) PROFILE="export PATH=\"\$HOME${BIN_DIR#"$HOME"}:\$PATH\"" ;;
      *) PROFILE="export PATH=\"$BIN_DIR:\$PATH\"" ;;
    esac ;;
esac
# the warden command starts with "#!/usr/bin/env node", so the shell must find Node 24 or later first.
SHELL_NODE="$(env PATH="$ORIGINAL_PATH" sh -c 'command -v node' 2>/dev/null || true)"
if [ -z "$SHELL_NODE" ] || ! node_suitable "$(version_of "$SHELL_NODE")"; then
  case "$NODE_BIN" in
    "$HOME"/*) NODE_LINE="export PATH=\"\$HOME${NODE_BIN#"$HOME"}:\$PATH\"" ;;
    *) NODE_LINE="export PATH=\"$NODE_BIN:\$PATH\"" ;;
  esac
  PROFILE="${PROFILE:+$PROFILE
}$NODE_LINE"
fi

print_profile() {
  [ -n "$PROFILE" ] || return 0
  while IFS= read -r line; do say "Add this to your shell profile: $line"; done <<<"$PROFILE"
}

SETUP=("$NODE" "$WARDEN" setup --interactive --after-install)
[ "$ASSUME_YES" = 1 ] && SETUP+=(--defaults)
[ "${#SETUP_ARGS[@]}" -gt 0 ] && SETUP+=("${SETUP_ARGS[@]}")

if [ "$RUN_SETUP" = 0 ]; then
  say ""
  say "Warden is installed. Run \"warden setup\" to set it up."
  print_profile
  exit 0
fi
if [ "$DRY_RUN" = 1 ]; then
  say "[dry-run] ${SETUP[*]}"
  exit 0
fi
export WARDEN_INSTALL_PROFILE="$PROFILE"
# --yes needs no answers, so setup runs also without a terminal. It reads nothing.
if [ "$HAVE_TTY" = 0 ] && [ "$ASSUME_YES" = 1 ]; then
  exec "${SETUP[@]}" </dev/null
fi
if [ "$HAVE_TTY" = 0 ]; then
  say ""
  say "Warden is installed. No terminal is available for questions. Run \"warden setup\" in a terminal to set it up."
  print_profile
  exit 0
fi
if [ "$HAVE_TTY" = 1 ]; then
  exec "${SETUP[@]}"
else
  exec "${SETUP[@]}" </dev/tty
fi
