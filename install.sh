#!/usr/bin/env bash
# Warden installer (prototype).
#
#   curl -fsSL https://salvorsecurity.com/install.sh | bash
#   curl -fsSL https://salvorsecurity.com/install.sh | bash -s -- --yes --no-setup
#
# What it does:
#   1. Checks the OS (macOS or Linux).
#   2. Finds a Node.js 24 or later, or offers to install one.
#   3. Runs "npm install -g @salvorhq/warden".
#   4. Starts "warden setup", which asks for each step.
#
# It never uses sudo on macOS. On Linux it asks before it runs sudo.
# It never installs Homebrew. Run with --help for the options.
#
# The Linux path is UNTESTED. It is a prototype for Arch (and Arch based distros such as Omarchy) and a
# set of instructions for other distros.

set -euo pipefail

WARDEN_PACKAGE="${WARDEN_INSTALL_PACKAGE:-@salvorhq/warden}"
MIN_NODE=24

NODE_CHOICE=""     # 24 | latest | current, empty: ask
ASSUME_YES=0
RUN_SETUP=1
DRY_RUN=0
PREFIX="${npm_config_prefix:-}"

say() { printf '%s\n' "$*"; }
warn() { printf 'warning: %s\n' "$*" >&2; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

usage() {
  cat <<'EOF'
Usage: install.sh [options]

  --node 24|latest|current  Node.js to use (macOS). 24 is the recommended version.
                            latest is the newest Homebrew "node". current keeps the
                            Node that is already installed when it is 24 or later.
  --yes                     Do not ask. Take the default for every question.
  --no-setup                Stop after the install. Run "warden setup" later.
  --dry-run                 Show what the installer would do. Change nothing.
  --prefix DIR              Install into this npm prefix (DIR/bin/warden).
  -h, --help                Show this text.

Environment:
  WARDEN_INSTALL_PACKAGE    Install this package or tarball instead of @salvorhq/warden.
  npm_config_prefix         The npm prefix, the same as --prefix.
EOF
}

# --- small helpers. Tests source this file with WARDEN_INSTALL_LIB=1 and call them. ---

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

if [ "${WARDEN_INSTALL_LIB:-}" = 1 ]; then
  # sourced by the tests: stop before anything runs.
  # shellcheck disable=SC2317
  return 0 2>/dev/null || exit 0
fi

# --- the install ---

while [ $# -gt 0 ]; do
  case "$1" in
    --node) [ $# -ge 2 ] || die "--node needs a value: 24, latest or current."; NODE_CHOICE="$2"; shift 2 ;;
    --node=*) NODE_CHOICE="${1#--node=}"; shift ;;
    --yes|-y) ASSUME_YES=1; shift ;;
    --no-setup) RUN_SETUP=0; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    --prefix) [ $# -ge 2 ] || die "--prefix needs a folder."; PREFIX="$2"; shift 2 ;;
    --prefix=*) PREFIX="${1#--prefix=}"; shift ;;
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

# run COMMAND...: runs it, or only prints it with --dry-run.
run() {
  if [ "$DRY_RUN" = 1 ]; then
    say "[dry-run] $*"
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

OS="$(detect_os "$(uname -s)")"
say "Warden installer"
[ "$DRY_RUN" = 1 ] && say "Dry run: nothing is installed or changed."

NODE_BIN=""
case "$OS" in
  macos)
    FOUND="$(find_node)"
    FOUND_VERSION=""
    [ -n "$FOUND" ] && FOUND_VERSION="$(version_of "$FOUND")"
    PATH_NODE="$(command -v node 2>/dev/null || true)"
    if [ -n "$FOUND" ]; then
      say "Found Node $FOUND_VERSION at $FOUND"
    elif [ -n "$PATH_NODE" ]; then
      say "Found Node $(version_of "$PATH_NODE") at $PATH_NODE. Warden needs Node $MIN_NODE or later."
    else
      say "No Node.js found."
    fi

    if [ -z "$NODE_CHOICE" ] && [ "$ASSUME_YES" = 0 ] && [ "$HAVE_TTY" != 0 ]; then
      DEFAULT="$(resolve_node_choice "" "$FOUND_VERSION")"
      say "Choose the Node.js for Warden:"
      say "  24       Node 24, the recommended version"
      say "  latest   The newest Node from Homebrew (formula \"node\")"
      [ -n "$FOUND" ] && say "  current  Keep $FOUND ($FOUND_VERSION)"
      NODE_CHOICE="$(ask "Node [$DEFAULT]:" "$DEFAULT")"
    fi
    CHOICE="$(resolve_node_choice "$NODE_CHOICE" "$FOUND_VERSION")" || exit 1

    if [ "$CHOICE" = current ]; then
      NODE_BIN="$(dirname "$FOUND")"
    else
      BREW="$(command -v brew 2>/dev/null || true)"
      [ -z "$BREW" ] && [ -x /opt/homebrew/bin/brew ] && BREW=/opt/homebrew/bin/brew
      [ -z "$BREW" ] && [ -x /usr/local/bin/brew ] && BREW=/usr/local/bin/brew
      if [ -z "$BREW" ]; then
        # a Node 24 found earlier may still match the choice "24".
        if [ "$CHOICE" = 24 ] && [ "$(node_major "$FOUND_VERSION")" = 24 ]; then
          NODE_BIN="$(dirname "$FOUND")"
        else
          say "Homebrew is not installed, and this installer does not install it."
          say "Install Node $MIN_NODE in one of these ways, then run the installer again:"
          say "  - Homebrew (https://brew.sh): brew install node@24"
          say "  - The official installer: https://nodejs.org/en/download"
          say "  - A version manager such as nvm or fnm: nvm install 24"
          exit 1
        fi
      else
        BREW_PREFIX="$("$BREW" --prefix)"
        NODE_BIN="$(brew_node_dir "$BREW_PREFIX" "$CHOICE")"
        FORMULA=node@24
        [ "$CHOICE" = latest ] && FORMULA=node
        if node_suitable "$(version_of "$NODE_BIN/node")"; then
          say "Using $NODE_BIN/node ($(version_of "$NODE_BIN/node"))"
        elif confirm "Install Node with \"brew install $FORMULA\"?" y; then
          run "$BREW" install "$FORMULA"
        else
          die "Warden needs Node $MIN_NODE or later. Install it, then run the installer again."
        fi
      fi
    fi
    ;;

  linux)
    # UNTESTED: the Linux path has not run on a real Linux system yet.
    say "Linux support is UNTESTED. Please report problems."
    FOUND="$(find_node)"
    if [ -n "$FOUND" ]; then
      say "Found Node $(version_of "$FOUND") at $FOUND"
      NODE_BIN="$(dirname "$FOUND")"
    elif is_arch_like /etc/os-release; then
      say "Arch Linux (or an Arch based distro) found. Node $MIN_NODE or later is missing."
      if confirm "Install nodejs and npm with \"sudo pacman -S --needed nodejs npm\"?" n; then
        run sudo pacman -S --needed nodejs npm
        FOUND="$(find_node)"
        [ -n "$FOUND" ] || [ "$DRY_RUN" = 1 ] || die "Node is still missing after pacman. Check the pacman output."
        NODE_BIN="$(dirname "${FOUND:-/usr/bin/node}")"
      else
        die "Install Node $MIN_NODE or later (sudo pacman -S nodejs npm), then run the installer again."
      fi
    else
      say "Node $MIN_NODE or later is missing. Install it in one of these ways, then run the installer again:"
      say "  - Your distro packages, when they have Node $MIN_NODE or later"
      say "  - NodeSource packages: https://github.com/nodesource/distributions"
      say "  - A version manager such as nvm or fnm: nvm install 24"
      exit 1
    fi
    [ -n "$NODE_CHOICE" ] && [ "$NODE_CHOICE" != current ] && say "Note: --node $NODE_CHOICE applies to macOS only. Using $NODE_BIN/node."
    ;;

  *)
    die "Warden supports macOS and Linux. This system is $(uname -s)."
    ;;
esac

NODE="$NODE_BIN/node"
NPM="$NODE_BIN/npm"
if [ "$DRY_RUN" = 0 ] || [ -x "$NPM" ]; then
  [ -x "$NPM" ] || die "npm is missing next to $NODE."
fi
# npm runs "node" from PATH for install scripts. Put the chosen Node first.
ORIGINAL_PATH="$PATH"
export PATH="$NODE_BIN:$PATH"

# A global prefix that this user cannot write (for example /usr) would need sudo. Offer ~/.local instead.
if [ -z "$PREFIX" ] && [ -x "$NPM" ]; then
  GLOBAL="$("$NPM" prefix -g 2>/dev/null || true)"
  if [ -n "$GLOBAL" ] && [ ! -w "$GLOBAL/lib" ] && [ ! -w "$GLOBAL" ]; then
    say "The npm folder $GLOBAL is not writable for $(id -un)."
    if confirm "Install into $HOME/.local instead (no sudo)?" y; then
      PREFIX="$HOME/.local"
    else
      die "Choose a writable folder with --prefix DIR."
    fi
  fi
fi

INSTALL=("$NPM" install -g)
[ -n "$PREFIX" ] && INSTALL+=(--prefix "$PREFIX")
INSTALL+=("$WARDEN_PACKAGE")
say "Installing $WARDEN_PACKAGE"
run "${INSTALL[@]}"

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
  say "Installed $("$NODE" "$WARDEN" --version) at $WARDEN"
fi

case ":$PATH:" in
  *":$BIN_DIR:"*) ;;
  *) warn "$BIN_DIR is not on PATH. Add this line to your shell profile: export PATH=\"$BIN_DIR:\$PATH\"" ;;
esac
# the warden command starts with "#!/usr/bin/env node", so the shell must find Node 24 or later first.
SHELL_NODE="$(env PATH="$ORIGINAL_PATH" sh -c 'command -v node' 2>/dev/null || true)"
if [ -z "$SHELL_NODE" ] || ! node_suitable "$(version_of "$SHELL_NODE")"; then
  warn "The warden command needs $NODE first on PATH. Add this line to your shell profile: export PATH=\"$NODE_BIN:\$PATH\""
fi

if [ "$RUN_SETUP" = 0 ]; then
  say "Done. Run \"warden setup\" to configure Warden."
  exit 0
fi
if [ "$DRY_RUN" = 1 ]; then
  say "[dry-run] $NODE $WARDEN setup --interactive"
  exit 0
fi
if [ "$HAVE_TTY" = 0 ]; then
  say "Done. No terminal is available for questions. Run \"warden setup\" in a terminal to configure Warden."
  exit 0
fi
say "Starting warden setup"
if [ "$HAVE_TTY" = 1 ]; then
  exec "$NODE" "$WARDEN" setup --interactive
else
  exec "$NODE" "$WARDEN" setup --interactive </dev/tty
fi
