#!/bin/bash
# Options Tracker — install the Mac's launchd services with this Mac's paths.
#
#   bash setup-autostart.sh                  # bridge + ngrok (the original setup)
#   bash setup-autostart.sh autotrack        # just the autotrack service
#   bash setup-autostart.sh bridge autotrack tws-capture ngrok
#   bash setup-autostart.sh tws-start        # open TWS on weekday evenings (Dec 2026)
#
# The .plist files in the repo are templates: they say /Users/lewis and
# /usr/local/bin/node. Copying one as-is makes launchctl fail with
# "Load failed: 5: Input/output error" on any other account (1 Dec 2026). This
# rewrites the home folder and the node / ngrok paths, unloads any old copy and
# loads the new one. Safe to run again after a git pull.

cd "$(dirname "$0")" || exit 1

NODE_PATH=$(which node)
NGROK_PATH=$(which ngrok)
AGENTS="$HOME/Library/LaunchAgents"
mkdir -p "$AGENTS"
echo "Home: $HOME · node: ${NODE_PATH:-not found} · ngrok: ${NGROK_PATH:-not found}"

install_agent() {
  local name="$1" src="com.options-tracker.$1.plist" dst="$AGENTS/com.options-tracker.$1.plist"
  if [ ! -f "$src" ]; then echo "❌ $src not found"; return 1; fi
  sed -e "s|/Users/lewis|$HOME|g" \
      -e "s|/usr/local/bin/node|${NODE_PATH:-/usr/local/bin/node}|g" \
      -e "s|/opt/homebrew/bin/ngrok|${NGROK_PATH:-/opt/homebrew/bin/ngrok}|g" \
      "$src" > "$dst"
  if ! plutil -lint "$dst" >/dev/null; then echo "❌ $dst is not a valid plist"; return 1; fi
  launchctl unload "$dst" 2>/dev/null
  launchctl load "$dst" && echo "✅ $name loaded ($dst)"
}

SERVICES=("$@")
[ ${#SERVICES[@]} -eq 0 ] && SERVICES=(ib-bridge ngrok)
for s in "${SERVICES[@]}"; do
  case "$s" in
    bridge) s=ib-bridge ;;
    autotrack)
      v=$(node -p 'process.versions.node' 2>/dev/null)
      node -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>20||(a===20&&b>=6)?0:1)' 2>/dev/null \
        || { echo "❌ autotrack needs Node 20.6 or newer (found ${v:-none})"; continue; } ;;
  esac
  install_agent "$s"
done

sleep 2
echo ""
echo "=== Status (a number in the first column = running) ==="
launchctl list | grep options-tracker
echo ""
echo "Logs: /tmp/ib-bridge.log · /tmp/ngrok.log · /tmp/autotrack.log · /tmp/tws-capture.log · /tmp/tws-start.log"
echo "Stop one: launchctl unload ~/Library/LaunchAgents/com.options-tracker.<name>.plist"
