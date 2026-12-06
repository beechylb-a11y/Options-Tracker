# IBKR TWS Bridge — Setup Guide

## What this does
Connects to your running TWS (Trader Workstation) and serves market data to the Options Tracker decision engine via a REST API. One click in the app auto-fills all engine inputs.

## Prerequisites
- Node.js 18+ installed
- TWS running and logged in
- Ngrok installed (`brew install ngrok` on Mac)

## TWS Configuration
1. Open TWS → Edit → Global Configuration → API → Settings
2. Check **Enable ActiveX and Socket Clients**
3. Set **Socket port** to `7496` (paper: `7497`)
4. Check **Allow connections from localhost only**
5. Uncheck **Read-Only API** (needed for market data)
6. Click OK and restart TWS

## Installation
```bash
cd bridge
npm install
```

## Running
```bash
# Terminal 1: Start the bridge
npm start

# Terminal 2: Expose via ngrok
ngrok http 3333
```

Ngrok will show a URL like `https://abc123.ngrok-free.app`. Copy this URL.

## Connect to Options Tracker
1. Go to Settings in the app
2. Paste the ngrok URL in the **IBKR Bridge URL** field
3. Click Save

Now the "Auto-fill" button in the Decision Engine will fetch all market data in one click.

## Bridge key and TWS capture (Nov 2026)
The bridge is reachable by anyone who knows the ngrok URL, so calls through ngrok now
need a key. Run once on the Mac:
```bash
cd bridge && bash setup-key.sh
```
It writes `BRIDGE_KEY` (and copies `DATABASE_URL` from server/.env) into `bridge/.env`,
restarts the bridge, installs the hourly TWS capture (`captureTws.js`, launchd job
`com.options-tracker.tws-capture`, log `/tmp/tws-capture.log`) and prints the key.
Paste the key into the app under Settings → IBKR Bridge → Bridge key.
Calls made directly on the Mac (`curl localhost:3333/...`) don't need the key.
The capture fills `options.tws_executions`, `options.tws_positions` and
`options.tws_capture_runs`, which the Saturday review reconciles against.

## Live book and push stream (Nov 2026)

The bridge keeps one set of always-on TWS subscriptions and pushes changes to the app
over a single stream, instead of opening a fresh request on every poll.

- **What streams:** the watched underlyings (`LIVE_WATCH`, default `SPX,XSP,SPY,QQQ,IWM,VIX,VIX1D`),
  every option leg you hold a position in (added and dropped as TWS reports positions), and the legs
  of a ticket open in the app (they expire 2 minutes after the app stops asking).
- **Data lines:** `LIVE_MAX_LINES` (default 60) caps the lines the live book uses, leaving the rest of
  your allowance to TWS's own windows. Positions and watched underlyings always get a line; ticket legs
  are refused when the budget is full (the app says so).
- **Endpoints:** `GET /api/stream` (Server-Sent Events: `snapshot`, then `delta` at most 4×/s, `ping`
  every 15 s) · `GET /api/live` (the whole book as JSON) · `POST /api/live/watch` · `POST /api/live/unwatch`.
- `/api/positions` and every `getSnapshot` caller now answer from the book when it already holds the data.

Check it by hand on the Mac: `curl -N localhost:3333/api/stream`.

## Autotrack — timed scans and real marks (Nov 2026)

`autotrack.js` runs beside the bridge and needs no browser:

- **Timed scans** at 10:00, 10:30, 11:30 and 13:00 ET (0DTE) and 11:00 ET (45DTE). It runs the app's own scan over every ticked watchlist name and records every result as a shadow verdict, including low scores and blocked ones, each with a real TWS quote on its legs.
- **Real marks**: each minute it prices every live verdict's legs (45DTE every 30 minutes) and runs the exit rules on those prices, at the touch and at mid. Results go to `options.shadow_verdicts.track`.
- **Chain tape**: every quote, plus a ±1% band of today's chain every 5 minutes, goes to `data/tape/0dte/<SYMBOL>/<date>.csv.gz` in the ThetaData layout. `tools/theta-replay.mjs` reads it with `--dir data/tape`.

It only reads from TWS. It never places or stages orders. It needs Node 20.6+ and the `DATABASE_URL` already in `bridge/.env`. A slot missed while the Mac sleeps is skipped, not run late.

```bash
cd ~/Options-Tracker/bridge
node --import ./autotrack/hook.mjs autotrack.js --check      # what it sees: bridge, account, names, DB columns
bash setup-autostart.sh autotrack                               # installs with this Mac's home folder and node, then loads
tail -f /tmp/autotrack.log
```

Don't `cp` the plist by hand: it is a template that says `/Users/lewis` and `/usr/local/bin/node`, and launchctl answers "Load failed: 5: Input/output error" on any other account. `setup-autostart.sh` rewrites both (any service: `bridge`, `ngrok`, `autotrack`, `tws-capture`).

The daemon connects as the `options_app` role in `DATABASE_URL`. That role needs grants and the `app_all` policy on every table it writes (`20261201_options_autotrack_runs_grant.sql` for `autotrack_runs`); without them the run log is skipped silently, because `information_schema` hides a table the role has no rights on.

Optional settings in `bridge/.env`: `AUTOTRACK_SLOTS_0DTE`, `AUTOTRACK_SLOTS_45DTE`, `AUTOTRACK_ACCOUNT` (by default, the account linked to the bridge's TWS login in Settings), `AUTOTRACK_TAPE`, `AUTOTRACK_TAPE_PCT`, `AUTOTRACK_OFF=1` to pause.

## Test
```bash
# Check bridge is running
curl http://localhost:3333/api/health

# Get SPX market data
curl http://localhost:3333/api/market-data?underlying=SPX

# Get SPY market data
curl http://localhost:3333/api/market-data?underlying=SPY
```

## Environment Variables (optional)
```
BRIDGE_PORT=3333      # Local server port (default: 3333)
TWS_HOST=127.0.0.1    # TWS host (default: localhost)
TWS_PORT=7496         # TWS API port (default: 7496, paper: 7497)
CLIENT_ID=99          # TWS client ID (default: 99)
```

## Troubleshooting
- **"TWS connection timeout"** — TWS not running or API not enabled
- **"No market data"** — Check TWS has market data subscriptions for SPX/SPY/VIX
- **VWAP shows 0** — Need real-time market data subscription (not delayed)
- **Ngrok disconnects** — Free tier limits; consider ngrok paid or Cloudflare Tunnel

## Market hours, TWS start and the pre-open check (Dec 2026)

TWS is normally closed outside NYSE regular sessions, so the capture no longer logs
those hours as failures.

- **`marketHours.js`**: NYSE sessions, holidays and 13:00 early closes for 2026 to 2028
  (add 2029 when NYSE publishes it). `node marketHours.js` prints the state now;
  `--trading-today` exits 0 when New York has a session today.
- **Capture heartbeat**: each `options.tws_capture_runs` row now carries `market`
  (open, pre, post, weekend, holiday) and `tws_connected`. TWS down while the market is
  closed is written with `ok = null` (expected); TWS down during a session stays
  `ok = false`. Needs migration `20261207_tws_capture_market.sql`; until then the
  capture writes the old row.
- **TWS start** (`startTws.sh`, launchd `com.options-tracker.tws-start`, log
  `/tmp/tws-start.log`): Monday to Friday at 20:15 Mac time it opens TWS if the bridge
  does not already see it connected, shows a Mac notification, waits up to 45 minutes
  for you to log in, then runs one capture. It only opens the app: it never types,
  clicks or enters a password. Install: `bash setup-autostart.sh tws-start`.
- **Pre-open check**: FRANK's "Pre-open TWS check" (Mon to Fri 21:13 Melbourne) reads
  the latest heartbeat and pushes to your phone if TWS is not logged in, the bridge is
  down or the Mac has gone quiet.

One-off settings on the Mac (yours to do; Claude never changes TWS or system settings):
1. TWS: Global Configuration > Lock and Exit > **Auto restart** (and Never lock TWS).
   TWS then stays logged in through the week; IBKR asks for a fresh login only after
   its weekly reset at Sunday 01:00 New York, so usually once on Monday evening.
2. Keep the Mac awake on power in the evenings (System Settings > Battery or Energy:
   prevent sleeping when the display is off), or schedule a wake just before the
   launcher: `sudo pmset repeat wakeorpoweron MTWRF 20:10:00`. Auto restart and the
   capture both fail while the Mac sleeps.

