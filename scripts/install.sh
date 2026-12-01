#!/bin/bash
# Installs GeminiAppBridge.app + CLI/ACP wrappers on macOS.
# Verified on macOS only (requires /Applications/Gemini.app + Accessibility permission for GeminiAppBridge.app).
#
#   scripts/install.sh [--bin-dir DIR] [--app-dir DIR] [--dry-run] [--uninstall]
set -euo pipefail

SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
BIN_DIR="$HOME/.local/bin"
SHARE="$HOME/.local/share/gemini-app-bridge"
APP_DIR="/Applications"
DRY=0
UNINSTALL=0

while [ $# -gt 0 ]; do
  case "$1" in
    --bin-dir) BIN_DIR="$2"; shift 2 ;;
    --app-dir) APP_DIR="$2"; shift 2 ;;
    --dry-run) DRY=1; shift ;;
    --uninstall) UNINSTALL=1; shift ;;
    -h|--help) sed -n '2,6p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done
BIN_DIR="${BIN_DIR/#\~/$HOME}"
APP_DIR="${APP_DIR/#\~/$HOME}"
APP_BUNDLE="$APP_DIR/GeminiAppBridge.app"

say() { printf '%s\n' "$*"; }
run() { if [ "$DRY" = 1 ]; then printf '  [dry-run] %s\n' "$*"; else "$@"; fi; }
fail() { printf 'error: %s\n' "$*" >&2; exit 1; }

if [ "$UNINSTALL" = 1 ]; then
  say "Uninstalling gemini-app-bridge from $APP_BUNDLE, $SHARE and $BIN_DIR"
  for c in gemini-app-cli gemini-app-acp; do
    if [ -L "$BIN_DIR/$c" ] && [[ "$(readlink "$BIN_DIR/$c")" == "$SHARE"/* ]]; then
      run /usr/bin/trash "$BIN_DIR/$c" 2>/dev/null || true
    fi
  done
  [ -d "$APP_BUNDLE" ] && run /usr/bin/trash "$APP_BUNDLE" 2>/dev/null || true
  [ -d "$SHARE" ] && run /usr/bin/trash "$SHARE" 2>/dev/null || true
  say "Done. State in ~/.gemini-app-bridge was left intact."
  exit 0
fi

[ "$(uname -s)" = "Darwin" ] || fail "bb-plugin-gemini-app runs on macOS only (requires /Applications/Gemini.app and macOS Accessibility API)."

GEMINI_APP=""
for p in /Applications/Gemini.app "$HOME/Applications/Gemini.app"; do
  [ -d "$p" ] && GEMINI_APP="$p" && break
done
[ -n "$GEMINI_APP" ] || fail "Gemini.app was not found in /Applications. Install Gemini.app, sign in, then re-run."
say "Gemini.app: $GEMINI_APP"

command -v node >/dev/null || fail "node 20+ is required for gemini-app-acp."
node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 20 ? 0 : 1)' || fail "node 20+ is required (found $(node -v))."
command -v swiftc >/dev/null || fail "swiftc is required (install Xcode Command Line Tools: xcode-select --install)."

if [ ! -w "$APP_DIR" ]; then
  APP_DIR="$HOME/Applications"
  APP_BUNDLE="$APP_DIR/GeminiAppBridge.app"
fi

BUILD="$(mktemp -d /tmp/gemini-app-bridge-build.XXXXXX)"
cleanup() { /usr/bin/trash "$BUILD" 2>/dev/null || true; }
trap cleanup EXIT

say "Compiling native/gemini-app-cli.swift into $APP_BUNDLE..."
run swiftc -O -o "$BUILD/GeminiAppBridge" "$SRC/native/gemini-app-cli.swift"

if [ "$DRY" = 0 ]; then
  mkdir -p "$APP_BUNDLE/Contents/MacOS" "$APP_BUNDLE/Contents/Resources"
  install -m 0755 "$BUILD/GeminiAppBridge" "$APP_BUNDLE/Contents/MacOS/GeminiAppBridge"
  if [ -f "$SRC/icons/AppIcon.icns" ]; then
    install -m 0644 "$SRC/icons/AppIcon.icns" "$APP_BUNDLE/Contents/Resources/AppIcon.icns"
  fi
  cat > "$APP_BUNDLE/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key>
  <string>pro.vechkasov.gemini-app-bridge</string>
  <key>CFBundleName</key>
  <string>GeminiAppBridge</string>
  <key>CFBundleDisplayName</key>
  <string>GeminiAppBridge</string>
  <key>CFBundleExecutable</key>
  <string>GeminiAppBridge</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>0.1.3</string>
  <key>CFBundleVersion</key>
  <string>0.1.3</string>
  <key>LSUIElement</key>
  <true/>
</dict>
</plist>
PLIST
  codesign --force --sign - --identifier pro.vechkasov.gemini-app-bridge "$APP_BUNDLE" >/dev/null 2>&1 || true
  touch "$APP_BUNDLE"
fi

say "Installing CLI/ACP wrappers to $SHARE and linking into $BIN_DIR..."
run mkdir -p "$SHARE" "$BIN_DIR"
run install -m 0755 "$SRC/bin/gemini-app-cli" "$SHARE/gemini-app-cli"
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

Installed:
  App bundle: $APP_BUNDLE
  CLI / ACP:  $BIN_DIR/gemini-app-cli, $BIN_DIR/gemini-app-acp

Required one-time macOS setup:
  System Settings -> Privacy & Security -> Accessibility:
    Click '+', choose Applications -> GeminiAppBridge.app, and enable it.
    (Because GeminiAppBridge is a real .app bundle launched via LaunchServices,
     both BB and Terminal share its permission and Homebrew Node upgrades never break it.)

Check status:  $BIN_DIR/gemini-app-cli status --json
MSG
