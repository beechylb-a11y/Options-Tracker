// ── Autotrack daemon (Nov 2026) ──
//
// Runs on the Mac next to the bridge (launchd: com.options-tracker.autotrack.plist) and
// needs no browser and no one watching:
//   1. Timed scans — at fixed New York times it runs the app's own scan code over every
//      ticked watchlist name and records every result as a shadow verdict, low scores
//      and blocked ones included, each with a real TWS quote on its legs at that moment.
//   2. Real marks — once a minute in the session it prices the legs of every live verdict
//      (0DTE every minute until the bell, 45DTE every 30 minutes until its rule exit) and
//      keeps the path and the exit-rule outcomes, at the touch and at mid, on the row.
//   3. Chain tape — every quote taken, plus a ±1% band of today's chain every 5 minutes,
//      goes to data/tape/ in the ThetaData file layout.
// It only reads from TWS (quotes, chains) and never places, stages or changes an order.
//
//   node --import ./autotrack/hook.mjs autotrack.js            run (launchd keeps it alive)
//   node --import ./autotrack/hook.mjs autotrack.js --check    print what it would do, write nothing
//   … autotrack.js --scan 0dte|45dte                           one scan now, then exit
//   … autotrack.js --tick                                      one marking pass now, then exit
//
// Settings (bridge/.env, all optional): AUTOTRACK_SLOTS_0DTE="10:00,10:30,11:30,13:00",
// AUTOTRACK_SLOTS_45DTE="11:00", AUTOTRACK_ACCOUNT (default: the account linked to the
// bridge's TWS login), AUTOTRACK_TAPE="SPX,XSP,SPY,QQQ,IWM", AUTOTRACK_TAPE_PCT=0.01,
// AUTOTRACK_TAPE_DIR (default <repo>/data/tape), AUTOTRACK_OFF=1 to pause.

import './env.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { DEFAULT_SLOTS, parseSlots, etNow, dueSlots, marketState, missedReason, scanNames, pickAccount, rowsToMark, contractsOf, chunk, tapeBand, is45Mark,
  OPEN_MIN, BELL_MIN, TAPE_EVERY_MIN, withDeadline, TICK_DEADLINE_MS } from './autotrack/plan.js';
import { createStore } from './autotrack/store.js';
import { appendTape } from './autotrack/tape.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const BRIDGE = process.env.CAPTURE_BRIDGE_URL || `http://localhost:${process.env.BRIDGE_PORT || 3333}`;
const STATE_FILE = path.join(HERE, '.autotrack-state.json');
const TAPE_DIR = process.env.AUTOTRACK_TAPE_DIR || path.join(REPO, 'data', 'tape');
const TAPE_SYMS = (process.env.AUTOTRACK_TAPE || 'SPX,XSP,SPY,QQQ,IWM').split(',').map(s => s.trim().toUpperCase()).filter(Boolean);
const TAPE_PCT = Number(process.env.AUTOTRACK_TAPE_PCT) > 0 ? Number(process.env.AUTOTRACK_TAPE_PCT) : 0.01;
const SLOTS = {
  '0dte': parseSlots(process.env.AUTOTRACK_SLOTS_0DTE, DEFAULT_SLOTS['0dte']),
  '45dte': parseSlots(process.env.AUTOTRACK_SLOTS_45DTE, DEFAULT_SLOTS['45dte']),
};
const args = process.argv.slice(2);
const CHECK = args.includes('--check');
const log = (...a) => console.log(`[autotrack] ${new Date().toISOString()}`, ...a);

// The app's own scan and recording code, loaded through autotrack/hook.mjs.
const { fetchScanData, computeScan, newScanCache } = await import('../client/src/utils/multiScan.js');
const { recordScanResults, quotesFor } = await import('../client/src/utils/scanRecord.js');
const { tradingSession } = await import('../client/src/engine/session.js');
const { comboFromQuotes, quoteKey, SCAN_SOURCE } = await import('../client/src/engine/scanShadow.js');
const { initTrack, stepTrack, finishTrack, etStamp } = await import('../client/src/engine/realMarks.js');
const { holdCandidates, initHold, stepHold, holdOutcome, holdDone } = await import('../client/src/engine/holdShadow.js');
const { closeByFor } = await import('../client/src/utils/expiryTimeline.js');
const { engineCommit, rulesHash } = await import('../client/engineVersion.mjs');
const ENGINE = { commit: engineCommit(process.env, REPO), rules: rulesHash(path.join(REPO, 'client', 'src', 'engine')) };

async function bridge(p, { method = 'GET', body, ms = 60000 } = {}) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    const r = await fetch(BRIDGE + p, { method, signal: ctrl.signal,
      headers: body ? { 'Content-Type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`${p} → HTTP ${r.status} ${j.error || ''}`.trim());
    return j;
  } finally { clearTimeout(t); }
}

if (!process.env.DATABASE_URL) { console.error('[autotrack] DATABASE_URL not set (bridge/.env) — the same value the TWS capture uses'); process.exit(1); }
// Timeouts on every connect and query (Dec 2026): with none, a connection that dies under
// a query (Mac asleep, Wi-Fi change) waits for ever and holds up whatever awaits it.
const db = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 3,
  connectionTimeoutMillis: 15000, query_timeout: 30000, statement_timeout: 30000, keepAlive: true, idleTimeoutMillis: 30000,
  ssl: /localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL) ? false : { rejectUnauthorized: false } });
const store = createStore(db);

// ── state: which slots ran today (survives a restart) ──
function loadState(ymd) {
  try { const s = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); if (s.ymd === ymd) return { ymd, done: new Set(s.done || []), eod: !!s.eod, down: s.down || null }; } catch { /* first run */ }
  return { ymd, done: new Set(), eod: false, down: null };
}
function saveState(st) {
  try { fs.writeFileSync(STATE_FILE, JSON.stringify({ ymd: st.ymd, done: [...st.done], eod: st.eod, down: st.down || null })); } catch (e) { log('state not saved:', e.message); }
}

/** Is the market actually trading (SPX's live line ticked in the last 10 minutes), and if not, why. */
async function marketCheck() {
  let live, health;
  try { live = await bridge('/api/live', { ms: 10000 }); } catch (e) { return marketState({ error: e.message }); }
  if (!(live.quotes && live.quotes.SPX && live.session && live.session.connected && Date.now() - (live.quotes.SPX.ts || 0) < 10 * 60000)) {
    try { health = await bridge('/api/health', { ms: 10000 }); } catch { health = null; }
  }
  return marketState({ live, health });
}

async function context() {
  const health = await bridge('/api/health', { ms: 10000 });
  const cfg = await store.config(['watchlist', 'accounts']);
  return { health, names: scanNames(cfg.watchlist), account: pickAccount(cfg.accounts, health.accounts || [], process.env.AUTOTRACK_ACCOUNT || '') };
}

// ── 1. timed scans ──
async function runScan(mode, slot) {
  const t0 = Date.now();
  const run = { kind: `scan-${mode}`, slot };
  try {
    const ctx = await context();
    if (!ctx.health.connected) throw new Error('bridge up, TWS not connected');
    const names = ctx.names[mode];
    const { mergedData } = await fetchScanData({ mode, underlyings: names, bridgeUrl: BRIDGE, cache: newScanCache() });
    // The hours actually left at this slot (Dec 2026): a 13:00 scan is not a full day.
    const results = computeScan(mode, names, mergedData, { session: tradingSession() });
    // greeks: TWS's own greeks for each 0DTE structure (Dec 2026), so the gamma tests
    // get the same numbers the live gate reads on every scan verdict, not only tickets.
    const r = await recordScanResults({ mode, results, bridgeUrl: BRIDGE, post: store.insertShadow, source: SCAN_SOURCE.auto,
      account: ctx.account, engineCommit: ENGINE.commit, rulesHash: ENGINE.rules, greeks: mode === '0dte' });
    Object.assign(run, { ok: true, results: results.length, recorded: r.recorded, quoted: r.quoted,
      error: [r.skipped, ...(r.errors || [])].filter(Boolean).join('; ') || null });
    log(`scan ${mode} ${slot}: ${results.length} names, ${r.recorded} recorded (${r.quoted} with a real quote${mode === '0dte' ? `, ${r.greeks || 0} with TWS greeks` : ''})${r.duplicates ? `, ${r.duplicates} already there` : ''}${run.error ? ' · ' + run.error : ''} · account ${ctx.account || '(none)'}`);
  } catch (e) {
    run.error = e.message;
    log(`scan ${mode} ${slot} FAILED: ${e.message}`);
  } finally {
    run.ms = Date.now() - t0;
    await store.logRun(run);
  }
}

// ── 2 + 3. real marks and the tape ──
const listedCache = new Map();
async function bandContracts(et) {
  let live = {};
  try { live = (await bridge('/api/live', { ms: 10000 })).quotes || {}; } catch { return []; }
  const out = [];
  for (const u of TAPE_SYMS) {
    const q = live[u];
    const spot = q ? (q.bid > 0 && q.ask > 0 ? (q.bid + q.ask) / 2 : q.last) : null;
    if (!(spot > 0)) continue;
    const key = `${u}|${et.ymd}`;
    if (!listedCache.has(key)) {
      try { listedCache.set(key, await bridge(`/api/listed-strikes?underlying=${u}&expiry=${et.ymd}`, { ms: 35000 })); }
      catch { listedCache.set(key, null); }                // no expiry today (or no answer): skip it for the day
    }
    for (const l of tapeBand(listedCache.get(key), spot, TAPE_PCT)) out.push({ underlying: u, expiry: et.ymd, ...l });
  }
  return out;
}

async function quoteAll(contracts) {
  const map = new Map(), quotes = [];
  let asked = 0, got = 0;
  for (const part of chunk(contracts, 200)) {
    const j = await bridge('/api/quotes', { method: 'POST', body: { contracts: part }, ms: 90000 });
    asked += j.asked || 0; got += j.got || 0;
    for (const q of j.quotes || []) {
      if (!q || q.error) continue;
      quotes.push(q);
      map.set(`${q.underlying}|${q.expiry}|${quoteKey(q.strike, q.right)}`, q);
    }
  }
  return { map, quotes, asked, got };
}

let waitingSaid = 0;
async function tick(now = new Date()) {
  const t0 = Date.now();
  const et = etNow(now);
  const run = { kind: 'tick', slot: et.hhmm };
  try {
    if (!(await store.canTrack())) {
      if (Date.now() - waitingSaid > 30 * 60000) { log('real marks waiting: options.shadow_verdicts has no track column yet (migration 20261130 not applied)'); waitingSaid = Date.now(); }
      return;
    }
    const rows = rowsToMark(await store.trackable(et.ymd), et);
    const holds = is45Mark(et.min) ? await holdsToMark(et) : [];
    const band = et.min % TAPE_EVERY_MIN === 0 ? await bandContracts(et) : [];
    const contracts = contractsOf([...rows, ...holds]);
    const seen = new Set(contracts.map(c => `${c.underlying}|${c.expiry}|${c.strike}|${c.right}`));
    for (const c of band) if (!seen.has(`${c.underlying}|${c.expiry}|${c.strike}|${c.right}`)) contracts.push(c);
    if (!contracts.length) return;
    const q = await quoteAll(contracts);
    Object.assign(run, { asked: q.asked, got: q.got });
    let tracked = 0;
    for (const r of rows) {
      const combo = comboFromQuotes(r.legs || [], quotesFor(q.map, r.underlying, String(r.expiry)));
      let tr = r.track;
      if (!tr) { tr = initTrack(r, combo.ok ? combo : null, now); if (!tr) continue; }
      if (!tr.skipped && !tr.done) tr = stepTrack(tr, r, combo, now);
      await store.saveTrack(r.id, tr);
      tracked++;
    }
    run.tracked = tracked;
    const held = await markHolds(holds, q, now);
    const tape0 = appendTape(TAPE_DIR, '0dte', et, q.quotes.filter(x => x.expiry === et.ymd));
    const tape45 = et.hhmm === '15:45' ? appendTape(TAPE_DIR, '45dte', et, q.quotes.filter(x => x.expiry > et.ymd)) : 0;
    run.ok = true;
    if (et.min % 15 === 0 || tracked) log(`tick ${et.hhmm}: ${tracked} verdicts marked${held ? `, ${held} shadow holds` : ''}, quotes ${q.got}/${q.asked}, tape +${tape0 + tape45} rows`);
  } catch (e) {
    run.error = e.message;
    log(`tick ${et.hhmm} FAILED: ${e.message}`);
  } finally {
    run.ms = Date.now() - t0;
    if (run.ok || run.error) {
      // One run row per 15 minutes is plenty for the health view; failures always.
      if (run.error || et.min % 15 === 0) await store.logRun(run);
    }
  }
}

// ── Shadow holds (Dec 2026, engine/holdShadow.js) ──
// Every 45DTE ticket closed in profit before its close-by keeps being priced on the 30-minute
// 45DTE marks until it expires, so close-at-target can be compared with letting it run.
// New ones are picked up from options.decisions on each 45DTE mark; nothing here touches a
// ticket or an order.
async function holdsToMark(et) {
  try {
    if (!(await store.canHold())) return [];
    const src = await store.holdSources();
    const added = await store.insertHolds(holdCandidates(src.decisions, src.closes, closeByFor ? (x => closeByFor({ ...x, engine: '45DTE' })) : (() => null), et.ymd));
    if (added) log(`shadow holds: +${added} closed 45DTE winners to price on to expiry`);
    const open = await store.openHolds();
    // Past expiry with no last mark (the Mac was off that afternoon): close it on what it has.
    for (const h of open.filter(x => String(x.expiry) < et.ymd)) {
      const tr = h.track || initHold();
      await store.saveHold(h.ticket_ref, { ...tr, closedWithoutLastMark: true }, holdOutcome(h, tr, { final: true }), true);
    }
    return open.filter(h => String(h.expiry) >= et.ymd);
  } catch (e) { log(`shadow holds skipped: ${e.message}`); return []; }
}
async function markHolds(holds, q, now) {
  let n = 0;
  for (const h of holds) {
    try {
      const combo = comboFromQuotes(h.legs || [], quotesFor(q.map, h.underlying, String(h.expiry)));
      const tr = stepHold(h.track || initHold(now), combo, now);
      await store.saveHold(h.ticket_ref, tr, holdOutcome(h, tr), holdDone(h, tr, etStamp(now)));
      n++;
    } catch (e) { log(`shadow hold ${h.ticket_ref}: ${e.message}`); }
  }
  return n;
}

/** After the bell: close every 0DTE track still open (its last mark is the hold), skip those that never got one. */
async function endOfDay(now = new Date()) {
  const et = etNow(now);
  if (!(await store.canTrack())) return;
  const rows = (await store.trackable(et.ymd)).filter(r => r.engine === '0DTE');
  let n = 0;
  for (const r of rows) {
    const tr = r.track && !r.track.skipped ? finishTrack(r.track, r, now) : { v: 1, skipped: r.track && r.track.skipped ? r.track.skipped : 'no marks before the bell' };
    await store.saveTrack(r.id, tr);
    n++;
  }
  log(`end of day ${et.iso}: ${n} 0DTE tracks closed`);
  await store.logRun({ kind: 'eod', slot: et.hhmm, ok: true, tracked: n });
}

// ── the loop ──
let busyTick = false, busyScan = false;
const queue = [];
let state = loadState(etNow().ymd);

async function minute() {
  const now = new Date(), et = etNow(now);
  if (state.ymd !== et.ymd) state = loadState(et.ymd);
  if (process.env.AUTOTRACK_OFF === '1' || !et.weekday) return;
  if (et.min >= OPEN_MIN && et.min < BELL_MIN) {
    const { due, missed } = dueSlots(SLOTS, state.done, et);
    for (const m of missed) {
      state.done.add(`${m.mode}@${m.slot}`);
      const why = missedReason(state.down);
      log(`slot ${m.mode} ${m.slot} missed — ${why} — not run late`);
      store.logRun({ kind: `missed-${m.mode}`, slot: m.slot, ok: false, error: why }).catch(() => {});
    }
    if (due.length || !busyTick) {
      const mk = await marketCheck();
      if (!mk.live) {
        // Name the cause (Dec 2026): log and record it when it starts or changes, then every 15 minutes.
        const fresh = !state.down || state.down.code !== mk.code;
        if (fresh) state.down = { code: mk.code, text: mk.text, since: et.hhmm };
        else state.down.text = mk.text;
        if (fresh || et.min % 15 === 0) {
          log(`no market data${fresh ? '' : ` since ${state.down.since} ET`} — ${mk.text}; nothing recorded`);
          store.logRun({ kind: 'no-data', slot: et.hhmm, ok: false, error: `${mk.code}: ${mk.text} (since ${state.down.since} ET)` }).catch(() => {});
        }
        saveState(state); return;
      }
      if (state.down) {
        log(`market data back at ${et.hhmm} ET after ${state.down.since} — it was: ${state.down.text}`);
        store.logRun({ kind: 'data-back', slot: et.hhmm, ok: true, error: `was ${state.down.code}: ${state.down.text} (since ${state.down.since} ET)` }).catch(() => {});
        state.down = null;
      }
    }
    for (const d of due) { state.done.add(`${d.mode}@${d.slot}`); queue.push(d); }
    saveState(state);
    if (!busyScan && queue.length) {
      busyScan = true;
      (async () => { while (queue.length) { const d = queue.shift(); await runScan(d.mode, d.slot); } })().finally(() => { busyScan = false; });
    }
    if (!busyTick) {
      busyTick = true;
      withDeadline(tick(now), TICK_DEADLINE_MS).then(r => {
        if (r.timedOut) {
          log(`tick ${et.hhmm} still running after ${TICK_DEADLINE_MS / 60000} min — given up on; the next minute marks again`);
          store.logRun({ kind: 'tick', slot: et.hhmm, error: `stalled > ${TICK_DEADLINE_MS / 60000} min` }).catch(() => {});
        }
      }).finally(() => { busyTick = false; });
    }
  } else if (et.min >= BELL_MIN && et.min < BELL_MIN + 30 && !state.eod) {
    state.eod = true; saveState(state);
    await endOfDay(now).catch(e => log('end of day FAILED:', e.message));
  }
}

function scheduleNext() {
  const ms = 60000 - (Date.now() % 60000) + 3000;           // three seconds past each minute
  setTimeout(async () => { try { await minute(); } catch (e) { log('minute failed:', e.message); } scheduleNext(); }, ms);
}

async function check() {
  const out = { node: process.version, bridge: BRIDGE, engine: ENGINE, slots: SLOTS, tapeDir: TAPE_DIR, tape: TAPE_SYMS, tapePct: TAPE_PCT };
  try { const ctx = await context(); Object.assign(out, { connected: ctx.health.connected, mode: ctx.health.mode, twsAccounts: ctx.health.accounts, account: ctx.account || '(none — set AUTOTRACK_ACCOUNT or link the TWS account in Settings)', names: ctx.names }); }
  catch (e) { out.error = e.message; }
  try { out.trackColumns = await store.canTrack(); } catch (e) { out.dbError = e.message; }
  out.market = await marketCheck();
  console.log(JSON.stringify(out, null, 2));
}

if (CHECK) { await check(); await db.end(); }
else if (args.includes('--scan')) { const mode = args[args.indexOf('--scan') + 1] === '45dte' ? '45dte' : '0dte'; await runScan(mode, etNow().hhmm); await db.end(); }
else if (args.includes('--tick')) { await tick(); await db.end(); }
else {
  log(`started · engine ${ENGINE.commit} rules ${ENGINE.rules} · 0DTE scans ${SLOTS['0dte'].join(' ')} · 45DTE ${SLOTS['45dte'].join(' ')} ET · tape ${TAPE_SYMS.join(',')} → ${TAPE_DIR}`);
  scheduleNext();
}
