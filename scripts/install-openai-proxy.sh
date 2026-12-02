#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
SHARE_DIR="$HOME/.local/share/gemini-app-bridge"
PLIST_PATH="$HOME/Library/LaunchAgents/pro.vechkasov.gemini-app-openai-proxy.plist"
LOG_DIR="$HOME/.gemini-app-bridge"
NODE_BIN="$(command -v node)"
PORT="${GEMINI_APP_PROXY_PORT:-7349}"

mkdir -p "$SHARE_DIR" "$LOG_DIR" "$HOME/Library/LaunchAgents"
install -m 0755 "$REPO_ROOT/bin/gemini-app-openai-proxy.mjs" "$SHARE_DIR/gemini-app-openai-proxy.mjs"

cat > "$PLIST_PATH" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>pro.vechkasov.gemini-app-openai-proxy</string>
  <key>ProgramArguments</key>
  <array>
    <string>$NODE_BIN</string>
    <string>$SHARE_DIR/gemini-app-openai-proxy.mjs</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>GEMINI_APP_PROXY_HOST</key>
    <string>127.0.0.1</string>
    <key>GEMINI_APP_PROXY_PORT</key>
    <string>$PORT</string>
    <key>PATH</key>
    <string>/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>$LOG_DIR/openai-proxy.stdout.log</string>
  <key>StandardErrorPath</key>
  <string>$LOG_DIR/openai-proxy.stderr.log</string>
</dict>
</plist>
EOF

launchctl bootout "gui/$(id -u)/pro.vechkasov.gemini-app-openai-proxy" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST_PATH"
launchctl kickstart -k "gui/$(id -u)/pro.vechkasov.gemini-app-openai-proxy"
sleep 1
curl -fsS "http://127.0.0.1:$PORT/health"
echo ""
