#!/bin/bash
# Installs the Gemini App Accessibility CLI and ACP agent on macOS.
# Verified on macOS only (requires /Applications/Gemini.app + Accessibility permission).
#
#   scripts/install.sh [--bin-dir DIR] [--dry-run] [--uninstall]
set -euo pipefail

SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
BIN_DIR="$HOME/.local/bin"
SHARE="$HOME/.local/share/gemini-app-bridge"
DRY=0
UNINSTALL=0

while [ $# -gt 0 ]; do
  case "$1" in
    --bin-dir) BIN_DIR="$2"; shift 2 ;;
    --dry-run) DRY=1; shift ;;
    --uninstall) UNINSTALL=1; shift ;;
    -h|--help) sed -n '2,6p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done
BIN_DIR="${BIN_DIR/#\~/$HOME}"

say() { printf '%s\n' "$*"; }
run() { if [ "$DRY" = 1 ]; then printf '  [dry-run] %s\n' "$*"; else "$@"; fi; }
fail() { printf 'error: %s\n' "$*" >&2; exit 1; }

if [ "$UNINSTALL" = 1 ]; then
  say "Uninstalling gemini-app-bridge from $SHARE and $BIN_DIR"
  for c in gemini-app-cli gemini-app-acp; do
    if [ -L "$BIN_DIR/$c" ] && [[ "$(readlink "$BIN_DIR/$c")" == "$SHARE"/* ]]; then
      run /usr/bin/trash "$BIN_DIR/$c" 2>/dev/null || run rm -f "$BIN_DIR/$c"
    fi
  done
  if [ -d "$SHARE" ]; then
    run /usr/bin/trash "$SHARE" 2>/dev/null || run rm -rf "$SHARE"
  fi
  say "Done. State in ~/.gemini-app-bridge was left intact."
  exit 0
fi

[ "$(uname -s)" = "Darwin" ] || fail "bb-plugin-gemini-app runs on macOS only (requires /Applications/Gemini.app and macOS Accessibility API)."

APP=""
for p in /Applications/Gemini.app "$HOME/Applications/Gemini.app"; do
  [ -d "$p" ] && APP="$p" && break
done
[ -n "$APP" ] || fail "Gemini.app was not found in /Applications. Install Gemini.app, sign in, then re-run."
say "Gemini.app: $APP"

command -v node >/dev/null || fail "node 20+ is required for gemini-app-acp."
node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 20 ? 0 : 1)' || fail "node 20+ is required (found $(node -v))."
command -v swiftc >/dev/null || fail "swiftc is required (install Xcode Command Line Tools: xcode-select --install)."

BUILD="$(mktemp -d)"
trap 'rm -rf "$BUILD"' EXIT

say "Compiling native/gemini-app-cli.swift..."
run swiftc -O -o "$BUILD/gemini-app-cli" "$SRC/native/gemini-app-cli.swift"

say "Installing to $SHARE and linking into $BIN_DIR..."
run mkdir -p "$SHARE" "$BIN_DIR"
run install -m 0755 "$BUILD/gemini-app-cli" "$SHARE/gemini-app-cli"
run install -m 0755 "$SRC/bin/gemini-app-acp" "$SHARE/gemini-app-acp"
run install -m 0755 "$SRC/bin/gemini-app-acp.mjs" "$SHARE/gemini-app-acp.mjs"

for c in gemini-app-cli gemini-app-acp; do
  if [ -e "$BIN_DIR/$c" ] && [ ! -L "$BIN_DIR/$c" ]; then
    say "  $BIN_DIR/$c exists and is not a symlink; moving to $BIN_DIR/$c.bak"
    run mv "$BIN_DIR/$c" "$BIN_DIR/$c.bak"
  fi
  run ln -sfn "$SHARE/$c" "$BIN_DIR/$c"
done

cat <<MSG

Installed gemini-app-cli and gemini-app-acp into $BIN_DIR.

Required one-time macOS setup:
  System Settings -> Privacy & Security -> Accessibility:
    1. Enable your terminal app (for CLI testing)
    2. Enable the binary running BB's host daemon (e.g. node; check via: ps -axo comm | grep -i node)

Keep Gemini.app open and signed in (it can stay minimized in the Dock).
Check status:  $BIN_DIR/gemini-app-cli status --json
MSG
