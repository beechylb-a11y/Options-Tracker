// Autotrack — the pure parts (Nov 2026): when the timed scans fall, what to scan, which
// account the rows belong to, which verdicts to mark this minute, and the chain tape's
// rows. No I/O here, so the daemon (bridge/autotrack.js) and the tests share it.

export const DEFAULT_SLOTS = { '0dte': ['10:00', '10:30', '11:30', '13:00'], '45dte': ['11:00'] };
export const SLOT_GRACE_MIN = 20;          // a slot missed by more than this (Mac asleep) is skipped, not run late
export const OPEN_MIN = 9 * 60 + 30, BELL_MIN = 16 * 60;
export const TAPE_EVERY_MIN = 5;

const pad = n => String(n).padStart(2, '0');
export const toMin = hhmm => { const [h, m] = String(hhmm).split(':').map(Number); return h * 60 + m; };

/** "10:00, 10:30" → ['10:00', '10:30'] (valid times in session, sorted); fallback when empty. */
export function parseSlots(s, fallback = []) {
  const out = String(s || '').split(/[,\s]+/).map(x => x.trim()).filter(x => /^\d{1,2}:\d{2}$/.test(x))
    .map(x => { const [h, m] = x.split(':'); return `${pad(+h)}:${m}`; })
    .filter(x => toMin(x) >= OPEN_MIN && toMin(x) < BELL_MIN);
  return out.length ? [...new Set(out)].sort() : fallback;
}

/** New York clock for a moment → { ymd, iso, min, hhmm, weekday (true Mon–Fri), offset '-0500' }. */
export function etNow(at = new Date()) {
  const d = new Date(at);
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', weekday: 'short', hour12: false, timeZoneName: 'shortOffset' }).formatToParts(d).map(x => [x.type, x.value]));
  const hour = p.hour === '24' ? 0 : +p.hour;
  const off = /GMT([+-])(\d{1,2})(?::(\d{2}))?/.exec(p.timeZoneName || '');
  return {
    ymd: `${p.year}${p.month}${p.day}`, iso: `${p.year}-${p.month}-${p.day}`, min: hour * 60 + +p.minute, hhmm: `${pad(hour)}:${p.minute}`,
    weekday: !['Sat', 'Sun'].includes(p.weekday), offset: off ? `${off[1]}${pad(+off[2])}${off[3] || '00'}` : '-0500',
  };
}

/**
 * Slots to run now. A slot runs once a day, from its time until SLOT_GRACE_MIN after;
 * later than that it is reported missed (a 10:00 scan run at 14:00 is a 14:00 scan).
 * @param done Set of `${mode}@${slot}` already run (or missed) today
 * @returns { due: [{ mode, slot }], missed: [{ mode, slot }] }
 */
export function dueSlots(slots, done, et) {
  const due = [], missed = [];
  if (!et.weekday) return { due, missed };
  for (const mode of Object.keys(slots)) {
    for (const slot of slots[mode]) {
      const k = `${mode}@${slot}`, m = toMin(slot);
      if (done.has(k) || et.min < m) continue;
      (et.min <= m + SLOT_GRACE_MIN ? due : missed).push({ mode, slot });
    }
  }
  return { due, missed };
}

const SYM = /^[A-Z][A-Z.]{0,5}$/;
const DEFAULT_WATCH = [['SPX', 1, 1], ['SPY', 1, 1], ['XSP', 1, 0], ['QQQ', 1, 1], ['IWM', 1, 1], ['TSLA', 0, 1], ['NVDA', 0, 1], ['AAPL', 0, 1], ['AMD', 0, 1], ['GLD', 0, 1]];
/** The app's watchlist (options.config 'watchlist') → the names each timed scan covers. Every ticked name, not just the top N. */
export function scanNames(raw) {
  let w = raw;
  if (typeof w === 'string') { try { w = JSON.parse(w); } catch { w = null; } }
  const items = w && Array.isArray(w.items) ? w.items
    : DEFAULT_WATCH.map(([sym, on0, on45]) => ({ sym, on0: !!on0, on45: !!on45 }));
  const seen = new Set(), on0 = [], on45 = [];
  for (const it of items) {
    const s = String((it && it.sym) || '').trim().toUpperCase().replace(/^\$/, '');
    if (!SYM.test(s) || seen.has(s)) continue;
    seen.add(s);
    if (it.on0 !== false) on0.push(s);
    if (it.on45 !== false) on45.push(s);
    if (seen.size >= 20) break;
  }
  return { '0dte': on0, '45dte': on45 };
}

/**
 * Which app account the timed scans' rows belong to: AUTOTRACK_ACCOUNT if set, else the
 * account linked (Settings › account › TWS account) to the login the bridge is on, else
 * the one paper account when the bridge is on a paper login, else ''.
 */
export function pickAccount(accountsRaw, twsAccounts = [], override = '') {
  if (override) return override;
  let list = accountsRaw;
  if (typeof list === 'string') { try { list = JSON.parse(list); } catch { list = []; } }
  if (!Array.isArray(list)) return '';
  const tws = (twsAccounts || []).map(String);
  const linked = list.find(a => a && a.twsAccount && tws.includes(String(a.twsAccount)));
  if (linked) return linked.id;
  if (tws.some(a => /^DU/i.test(a))) {
    const paper = list.filter(a => a && (/paper/i.test(String(a.id)) || /paper/i.test(String(a.name)) || a.paper));
    if (paper.length === 1) return paper[0].id;
  }
  return '';
}

/** 45DTE verdicts are marked every 30 minutes, 09:45 … 15:45 (15:45 is their time exit). */
export const is45Mark = min => min >= OPEN_MIN + 15 && min <= 15 * 60 + 45 && (min - (OPEN_MIN + 15)) % 30 === 0;

/** The verdicts to mark this minute, from the trackable rows. */
export function rowsToMark(rows, et) {
  return (rows || []).filter(r => !collapsed(r.legs) && (r.engine === '45DTE' ? is45Mark(et.min) : String(r.expiry) === et.ymd));
}

// The same contract long and short: how scans stored a calendar before per-leg expiries
// (16 Dec 2026). Its mark is always 0, so it is not worth a quote.
function collapsed(legs) {
  const net = new Map();
  for (const l of legs || []) { const k = `${l.strike}|${l.right}|${l.expiry || ''}`; net.set(k, (net.get(k) || 0) + Number(l.qty || 0)); }
  return net.size > 0 && [...net.values()].every(q => q === 0);
}

/** Every leg of the rows, deduped, as /api/quotes contracts. */
export function contractsOf(rows) {
  const seen = new Set(), out = [];
  for (const r of rows || []) for (const l of r.legs || []) {
    const e = String(l.expiry || r.expiry);                 // a back-month leg carries its own expiry
    const k = `${r.underlying}|${e}|${l.strike}|${l.right}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({ underlying: r.underlying, expiry: e, strike: Number(l.strike), right: l.right });
  }
  return out;
}

export const chunk = (xs, n) => { const out = []; for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n)); return out; };

/** Strikes within ±pct of spot, both rights, from an expiry's listed strikes. */
export function tapeBand(listed, spot, pct = 0.01) {
  if (!listed || !(spot > 0)) return [];
  const lo = spot * (1 - pct), hi = spot * (1 + pct);
  const pick = (ks, right) => (ks || []).filter(k => k >= lo && k <= hi).map(strike => ({ strike, right }));
  return [...pick(listed.calls, 'C'), ...pick(listed.puts, 'P')];
}

/** ThetaData folder names: SPX's 0DTE chain is SPXW. */
export const tapeSymbol = u => ({ SPX: 'SPXW', RUT: 'RUTW', NDX: 'NDXP' })[String(u).toUpperCase()] || String(u).toUpperCase();

export const TAPE_HEAD = 'symbol,expiration,strike,right,timestamp,bid_size,bid_exchange,bid,bid_condition,ask_size,ask_exchange,ask,ask_condition';
/**
 * Quotes → CSV lines in the ThetaData download's exact format, so tools/theta/quotes.mjs,
 * theta-replay and theta-backtest read the tape unchanged. Sizes and exchanges are not
 * known from a snapshot and are left 0.
 */
export function tapeLines(quotes, et) {
  const lines = [];
  for (const q of quotes || []) {
    if (!q || !(q.ask > 0)) continue;
    const e = String(q.expiry);
    const exp = `${e.slice(0, 4)}-${e.slice(4, 6)}-${e.slice(6, 8)}`;
    lines.push([tapeSymbol(q.underlying), exp, Number(q.strike).toFixed(1), q.right === 'C' ? 'CALL' : 'PUT',
      `${et.iso}T${et.hhmm}:00.000${et.offset}`, 0, 0, Number(q.bid || 0), 0, 0, 0, Number(q.ask), 0].join(','));
  }
  return lines;
}

/**
 * A pass that takes longer than `ms` is given up on (Dec 2026). The tracker runs one
 * marking pass at a time; a pass that never came back left it "busy" for good — from
 * 30 Nov 14:55 ET (TWS dropped mid-afternoon) no verdict was marked again, while the
 * timed scans and the end of day kept running, so 1–2 Dec closed every 0DTE track as
 * "no marks before the bell". Resolves { ok, value } or { ok: false, timedOut: true }.
 */
export function withDeadline(promise, ms) {
  let t;
  const late = new Promise(res => { t = setTimeout(() => res({ ok: false, timedOut: true }), ms); });
  return Promise.race([Promise.resolve(promise).then(value => ({ ok: true, value }), error => ({ ok: false, error })), late])
    .finally(() => clearTimeout(t));
}
export const TICK_DEADLINE_MS = 4 * 60000;

// ── Why there is no market data (Dec 2026) ──
// On 4 Dec the bridge's TWS connection was down from the open until 11:45 ET; autotrack
// logged only "SPX not ticking — holiday, TWS logged out or data down" and later called
// the skipped slots "Mac asleep or bridge down". Now it names the cause from what the
// bridge reports, records it in options.autotrack_runs (kind 'no-data'), and FRANK's
// market data watch alerts Lew from those rows.
export const SPX_STALE_MS = 10 * 60000;
export const NO_DATA_FIX = {
  'bridge-down': 'On the Mac: launchctl kickstart -k gui/$(id -u)/com.options-tracker.ib-bridge',
  'tws-disconnected': 'Open TWS and log in; if it is already up, Settings › Bridge health › Reconnect in Shadowbook.',
  'competing-session': 'Log out of IBKR mobile, the Client Portal or any other TWS on your live username.',
  'not-entitled': 'Check the market data subscriptions shared to the paper login.',
  'spx-quiet': 'Check SPX is moving in TWS; if the market is open, Settings › Bridge health › Reconnect.',
};

/**
 * Is SPX ticking, and if not, why? From the bridge's /api/live and /api/health
 * answers, or the error when the bridge did not answer.
 * @returns {{ live: boolean, code: string, text: string }}
 */
export function marketState({ live, health, error, now = Date.now() } = {}) {
  if (error || !live) return { live: false, code: 'bridge-down', text: `the bridge is not answering${error ? ` (${String(error).slice(0, 80)})` : ''}` };
  const q = live.quotes && live.quotes.SPX;
  const connected = !!(live.session && live.session.connected);
  if (connected && q && q.ts && now - q.ts < SPX_STALE_MS) return { live: true, code: 'ok', text: 'SPX ticking' };
  if (!connected) {
    const why = health && health.lastError ? ` (${String(health.lastError).slice(0, 80)})` : '';
    return { live: false, code: 'tws-disconnected', text: `the bridge is up but not connected to TWS: TWS closed, logged out or restarting${why}` };
  }
  const recent = ((health && health.recentErrors) || []).filter(e => e && now - Date.parse(e.at) < 20 * 60000);
  if ((q && q.entCode === 10197) || recent.some(e => Number(e.code) === 10197))
    return { live: false, code: 'competing-session', text: 'another login on the live IBKR username (IBKR mobile, Client Portal or a second TWS) is blocking market data (10197)' };
  if (q && q.notEntitled) return { live: false, code: 'not-entitled', text: `TWS says SPX data is not entitled${q.entCode ? ` (${q.entCode})` : ''}` };
  const mins = q && q.ts ? Math.round((now - q.ts) / 60000) : null;
  return { live: false, code: 'spx-quiet', text: mins == null ? 'TWS is connected but has sent no SPX price yet (a holiday, or the feed has not started)'
    : `TWS is connected but SPX has been quiet for ${mins} min (a holiday, or the feed stopped)` };
}

/** What to say when a slot's window passed without it running. */
export function missedReason(down) {
  return down ? `no market data since ${down.since} ET: ${down.text}` : 'Mac asleep or autotrack not running then';
}
