#!/usr/bin/env bash
# Warden installer.
#
#   git clone https://github.com/salvorhq/warden.git
#   cd warden && ./install.sh
#
# What it does:
#   1. Checks the OS (macOS or Linux) and shows what will happen. Then it starts. Ctrl-C stops it.
#   2. Finds a Node.js 24 or later, or offers to install one.
#   3. Installs Warden with "npm install -g". From a checkout it first builds a package of the checkout
#      (npm ci, npm pack). Without a checkout it installs @salvorhq/warden. The npm output goes to a log file.
#   4. Starts "warden setup", which sets up the data folder, the background service and the agent token.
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
VERBOSE=0
PREFIX="${npm_config_prefix:-}"
SETUP_ARGS=()      # flags for "warden setup"
HOME_ARG=""        # --home DIR
AGENT_ARG=""       # --agent ID
SKIP_SERVICES=0
NO_DASHBOARD=0
LINUX_NOTE="Warden on Linux is new. Please report problems at https://github.com/salvorhq/warden/issues."

say() { printf '%s\n' "$*"; }
# Match the setup palette even before Node.js is available.
GOLD="" DIM="" OK="" WARN="" FAIL="" RESET=""
ACTIVE_MARK="◆" OK_MARK="✓"
case "${TERM:-}:${LC_ALL:-${LC_CTYPE:-${LANG:-}}}" in
  dumb:*|linux:*|*:C|*:POSIX) ACTIVE_MARK="*" OK_MARK="+" ;;
esac
if [ "${TERM:-}" != dumb ] && [ -z "${NO_COLOR+x}" ] && [ "${FORCE_COLOR:-}" != 0 ] && [ "${FORCE_COLOR:-}" != false ] &&
   { [ -n "${FORCE_COLOR+x}" ] || { [ -t 1 ] && [ -z "${CI:-}" ]; }; }; then
  RESET=$'\033[0m'
  color() {
    case "${FORCE_COLOR:-}:${COLORTERM:-}:${TERM:-}" in
      2:*) printf '\033[38;5;%sm' "$2" ;;
      3:*|*:truecolor:*|*:24bit:*) printf '\033[38;2;%sm' "$3" ;;
      *:*:*256color) printf '\033[38;5;%sm' "$2" ;;
      *) printf '\033[%sm' "$1" ;;
    esac
  }
  GOLD="$(color 33 179 '212;162;89')"
  DIM="$(color 90 245 '138;141;150')"
  OK="$(color 32 108 '127;176;135')"
  WARN="$(color 93 214 '229;169;60')"
  FAIL="$(color 31 167 '229;96;84')"
fi

warn() { printf '%swarning:%s %s\n' "$WARN" "$RESET" "$*" >&2; }
die() { printf '%serror:%s %s\n' "$FAIL" "$RESET" "$*" >&2; exit 1; }
step() {
  if [ -n "$GOLD" ]; then printf '  %s%s%s  %s\n' "$GOLD" "$ACTIVE_MARK" "$RESET" "$*"; else say "$*"; fi
}
done_step() {
  if [ -n "$OK" ]; then printf '  %s%s%s  %s\n' "$OK" "$OK_MARK" "$RESET" "$*"; else say "$*"; fi
}
quiet_note() {
  if [ "$DRY_RUN" = 0 ] && [ "$VERBOSE" = 0 ]; then
    say "      ${DIM}This can take a minute.$RESET"
  fi
}

usage() {
  cat <<'EOF'
Usage: install.sh [options]

The installer shows what it will do, then starts. Press Ctrl-C to stop. It asks before it
installs Node.js. Then "warden setup" asks for your settings, sources and agents.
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
  --verbose                 Show command output during install and setup.
  --dry-run                 Show what the installer would do. Change nothing.
  -h, --help                Show this text.

Setup (passed to "warden setup"):
  --home DIR                Data folder (default: WARDEN_HOME or ~/.config/warden).
  --name NAME               Owner name (default: the full name of your account, else the user name).
  --api-key-file FILE       Read the OpenRouter API key from FILE.
  --use-shell-key           Save OPENROUTER_API_KEY from the shell without the question.
  --agent ID                First agent (default: claude-code).
  --connect LIST            Connect sources at the end: google, granola, notion, whatsapp (macOS).
                            Separate them with commas. Without it, setup asks.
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
    warn "Warden needs a regular user account for file permissions and background services. Unless you use a root-only container or VPS, switch to a non-root user."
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
    --verbose) VERBOSE=1; SETUP_ARGS+=(--verbose); shift ;;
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

LOG=""
KEEP_LOG=0
PACK_DIR=""
cleanup() {
  if [ -n "$LOG" ] && [ "$KEEP_LOG" = 0 ]; then rm -f "$LOG"; fi
  if [ -n "$PACK_DIR" ]; then rm -rf "$PACK_DIR"; fi
}
trap cleanup EXIT

# Keep only the current step in the log. Leave questions and the wizard on the terminal.
run_step() {
  local name="$1"
  shift
  if [ "$DRY_RUN" = 1 ]; then
    say "      [dry-run] $*"
  elif [ "$VERBOSE" = 1 ]; then
    if [ -n "$GOLD" ]; then "$@"; else NO_COLOR=1 FORCE_COLOR=0 "$@"; fi || die "$name failed."
  else
    [ -n "$LOG" ] || LOG="$(mktemp "${TMPDIR:-/tmp}/warden-install-XXXXXX")"
    if ! NO_COLOR=1 FORCE_COLOR=0 "$@" >"$LOG" 2>&1; then
      KEEP_LOG=1
      printf '%serror:%s %s failed.\n' "$FAIL" "$RESET" "$name" >&2
      tail -n 30 "$LOG" | LC_ALL=C sed -E $'s/\033\\[[0-?]*[ -/]*[@-~]//g; s/\033//g' >&2
      printf 'Full log: %s\n' "$LOG" >&2
      die "Run the installer again with --verbose to see all output."
    fi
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
if [ -n "$GOLD" ]; then
  printf '\n  %s\033[1mWarden installer%s\n' "$GOLD" "$RESET"
else
  say "Warden installer"
fi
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
case "$OS" in
  macos)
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

# Show what setup will change before the first command runs.
[ "$OS" = linux ] && say "${DIM}$LINUX_NOTE$RESET"
if [ "$RUN_SETUP" = 1 ]; then
  say "  Install Warden on this computer and start setup."
  say "  ${DIM}Data folder          $(tilde "$DATA_DIR")$RESET"
  if [ "$SKIP_SERVICES" = 0 ]; then
    SERVICES="Warden server"
    [ "$NO_DASHBOARD" = 0 ] && [ ! -e "$DATA_DIR/config.yaml" ] && SERVICES="$SERVICES and dashboard"
    say "  ${DIM}Background services  $SERVICES$RESET"
  fi
  say "  ${DIM}Agent token          $AGENT_NAME$RESET"
else
  say "  Install Warden on this computer."
fi
say ""

if [ "$NODE_PLAN" != keep ]; then
  if [ -n "$GOLD" ]; then step "Install Node.js"; else say "[1/5] Checking Node.js... not found"; fi
fi
case "$NODE_PLAN" in
  keep)
    if [ -n "$GOLD" ]; then
      done_step "Node.js $(version_of "$NODE_BIN/node")"
    else
      say "[1/5] Checking Node.js... found $(version_of "$NODE_BIN/node")"
    fi
    ;;
  brew)
    if confirm "      Warden needs Node.js $MIN_NODE or later. Install it with Homebrew (\"brew install $NODE_FORMULA\")?" y; then
      quiet_note
      run_step "brew install $NODE_FORMULA" "$BREW" install "$NODE_FORMULA"
      [ "$DRY_RUN" = 1 ] || node_suitable "$(version_of "$NODE_BIN/node")" || die "Node is still missing after brew. Run brew doctor."
      [ "$DRY_RUN" = 1 ] || done_step "Node.js $(version_of "$NODE_BIN/node")"
    else
      die "Warden needs Node $MIN_NODE or later. Install it, then run the installer again."
    fi
    ;;
  pacman)
    say "      Warden needs Node.js $MIN_NODE or later. Install it with pacman?"
    if confirm "      This runs \"sudo pacman -S --needed --noconfirm nodejs npm\" and asks for your password." y; then
      quiet_note
      run_step "pacman install" sudo pacman -S --needed --noconfirm --noprogressbar nodejs npm
      FOUND="$(find_node)"
      [ -n "$FOUND" ] || [ "$DRY_RUN" = 1 ] || die "Node is still missing after pacman. Check your PATH."
      NODE_BIN="$(dirname "${FOUND:-/usr/bin/node}")"
      [ "$DRY_RUN" = 1 ] || done_step "Node.js $(version_of "$FOUND")"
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

# --- the package ---
if [ -z "$GOLD" ]; then say "[2/5] Installing Warden..."; fi

# A global prefix that this user cannot write (for example /usr) would need sudo. Offer ~/.local instead.
if [ -z "$PREFIX" ] && [ -x "$NPM" ]; then
  GLOBAL="$("$NPM" prefix -g 2>/dev/null || true)"
  if [ -n "$GLOBAL" ] && [ ! -w "$GLOBAL/lib" ] && [ ! -w "$GLOBAL" ]; then
    say "      npm cannot write to $GLOBAL without sudo. Warden goes in ~/.local instead (no sudo)."
    say "      To use another folder, run the installer with --prefix DIR."
    PREFIX="$HOME/.local"
  fi
fi

INSTALL=("$NPM" install -g --no-fund --no-audit)
[ -n "$PREFIX" ] && INSTALL+=(--prefix "$PREFIX")
if [ -n "$CHECKOUT" ]; then
  step "Build Warden from $(tilde "$CHECKOUT")"
  quiet_note
  if [ "$DRY_RUN" = 1 ]; then
    say "      [dry-run] cd $CHECKOUT && $NPM ci && $NPM pack --pack-destination TEMP"
    WARDEN_PACKAGE="TEMP/salvorhq-warden-VERSION.tgz"
  else
    # npm pack runs prepack, which builds dist/.
    PACK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/warden-pack-XXXXXX")"
    ORIGINAL_DIR="$PWD"
    cd "$CHECKOUT"
    npm_config_update_notifier=false run_step "npm ci" "$NPM" ci --no-fund --no-audit
    npm_config_update_notifier=false run_step "npm pack (build Warden)" "$NPM" pack --pack-destination "$PACK_DIR"
    cd "$ORIGINAL_DIR"
    WARDEN_PACKAGE="$(find "$PACK_DIR" -maxdepth 1 -name 'salvorhq-warden-*.tgz' | head -n 1)"
    [ -n "$WARDEN_PACKAGE" ] || die "npm pack made no package. Run the installer again with --verbose."
  fi
fi
if [ -n "$GOLD" ]; then step "Install Warden"; fi
if [ -z "$CHECKOUT" ]; then quiet_note; fi
npm_config_update_notifier=false run_step "npm install -g" "${INSTALL[@]}" "$WARDEN_PACKAGE"
# exec replaces the shell without an EXIT trap.
cleanup
trap - EXIT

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
  if [ "$DRY_RUN" = 0 ]; then
    done_step "Warden is installed."
    say "  ${DIM}Next: ${RESET}${GOLD}warden setup${RESET}"
  fi
  print_profile
  exit 0
fi
if [ "$DRY_RUN" = 1 ]; then
  say "[dry-run] ${SETUP[*]}"
  exit 0
fi
export WARDEN_INSTALL_PROFILE="$PROFILE"
# Keep setup plain too when CI supplies a terminal.
[ -n "$GOLD" ] || export FORCE_COLOR=0
if [ "$HAVE_TTY" != 0 ] || [ "$ASSUME_YES" = 1 ]; then
  done_step "Warden is installed."
  say ""
  say "  ${DIM}Starting warden setup...${RESET}"
fi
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
