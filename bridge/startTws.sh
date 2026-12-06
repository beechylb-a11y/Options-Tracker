#!/bin/bash
# Open TWS before tonight's New York session (Dec 2026).
#
# Run by launchd on weekday evenings (com.options-tracker.tws-start.plist, 20:15 Mac
# local time, Melbourne). It only OPENS the TWS app: it never types, clicks or enters
# a password in it. Vasa logs in himself and approves on IBKR Mobile. With TWS's own
# "Auto restart" on (Global Configuration > Lock and Exit), TWS stays logged in from
# that login until IBKR's weekly reset (Sunday 01:00 New York), so on most evenings
# this finds TWS already up and only refreshes the capture heartbeat.
#
#   bash startTws.sh            what launchd runs
#   bash startTws.sh --force    open TWS even on a weekend or NYSE holiday
#
# Steps: skip if New York has no session today (weekend, NYSE holiday) · if the bridge
# already sees TWS connected, run one capture and stop · otherwise open TWS, show a Mac
# notification, wait up to 45 minutes for the login, then run one capture so the
# heartbeat (and FRANK's 21:13 pre-open check) sees TWS connected. Log: /tmp/tws-start.log

cd "$(dirname "$0")" || exit 1
PORT="${BRIDGE_PORT:-3333}"
WAIT_MIN="${TWS_START_WAIT_MIN:-45}"
NODE="${NODE_BIN:-$(command -v node)}"
log() { echo "[tws-start] $(date '+%Y-%m-%d %H:%M:%S %Z') $*"; }

if [ "$1" != "--force" ] && ! "$NODE" marketHours.js --trading-today; then
  log "no New York session today ($("$NODE" marketHours.js)) - not opening TWS"
  exit 0
fi

connected() { curl -s -m 5 "http://localhost:$PORT/api/health" | grep -q '"connected":true'; }
capture() { "$NODE" captureTws.js >> /tmp/tws-capture.log 2>&1; log "capture run: $(tail -1 /tmp/tws-capture.log)"; }
notify() { /usr/bin/osascript -e "display notification \"$1\" with title \"Shadowbook\"" >/dev/null 2>&1; }

if connected; then log "TWS already connected"; capture; exit 0; fi

# Find the TWS app: $TWS_APP if set, else the usual install places (newest first).
APP="$TWS_APP"
if [ -z "$APP" ]; then
  for c in "$HOME/Applications/Trader Workstation"*/"Trader Workstation"*.app \
           "$HOME/Applications/Trader Workstation"*.app \
           "/Applications/Trader Workstation"*/"Trader Workstation"*.app \
           "/Applications/Trader Workstation"*.app; do
    [ -d "$c" ] && APP="$c"
  done
fi
if [ -z "$APP" ] || [ ! -d "$APP" ]; then
  log "TWS app not found - set TWS_APP in the plist to its full path"
  notify "Could not find the TWS app to open. Set TWS_APP in com.options-tracker.tws-start.plist."
  exit 1
fi

if pgrep -f "Trader Workstation" >/dev/null; then
  log "TWS is running but not connected (login screen or API off) - bringing it forward"
else
  log "opening $APP"
fi
open "$APP"
notify "TWS is open for tonight's session. Log in and approve on IBKR Mobile."

for ((i = 0; i < WAIT_MIN; i++)); do
  sleep 60
  if connected; then log "TWS connected after $((i + 1)) min"; capture; exit 0; fi
done
log "TWS still not connected after $WAIT_MIN min"
notify "TWS is still not logged in. The New York session opens later tonight."
capture   # records tws_connected = false so the pre-open check can alert
exit 0
