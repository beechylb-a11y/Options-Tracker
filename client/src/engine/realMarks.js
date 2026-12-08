// ── Real marks for shadow verdicts (Nov 2026, autotrack steps C and D) ──
//
// The managed outcome (managed.js) is a model: the underlying's bars marked with a
// normal model or Black-Scholes at the entry IV, because IBKR keeps no quotes for
// expired options. The autotrack tick on the Mac (bridge/autotrack.js) now prices every
// recorded verdict's legs from TWS once a minute (45DTE every 30 minutes) while they are
// live, and keeps the path here, in the verdict's `track` column. The exit rules run on
// those real marks, filled at the touch (natural) and at mid.
//
// Pure, node-safe (explicit .js imports). One track per verdict:
//   { v, entry: { at, open, mid, spread, from }, path: [[t, markCents, spreadCents]],
//     mfe, mae, exits: { natural, mid }, hold, done, doneAt, missing, ticks, lastAt }
// t is New York YYYYMMDDHHMM (a number). Money per share in the shadow sign convention:
// entry + credit / − debit, mark = what the holding is worth. close = mark − spread/2 and
// open = −mark − spread/2 hold exactly for any structure, so the path keeps mark and spread only.

import { exitRuleFor, STOP_LOSS_PCT } from './data.js';
import { maxProfitPS, commissionPerCt } from './managed.js';
import { exit0 } from './rules0.js';

export const TRACK_V = 1;
const r2 = x => Math.round(x * 100) / 100;
const cents = x => Math.round(x * 100);

/** New York YYYYMMDDHHMM for a moment. */
export function etStamp(at = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(new Date(at)).map(x => [x.type, x.value]));
  return Number(`${p.year}${p.month}${p.day}${p.hour === '24' ? '00' : p.hour}${p.minute}`);
}
export const stampYmd = t => String(t).slice(0, 8);
export const stampMin = t => { const s = String(t); return +s.slice(8, 10) * 60 + +s.slice(10, 12); };
export const stampLabel = t => { const s = String(t); return `${s.slice(8, 10)}:${s.slice(10, 12)}`; };
const hhmmMin = s => { const [h, m] = String(s).split(':').map(Number); return h * 60 + m; };

/** When the rule's time exit falls: 0DTE a clock time (rules0.js: 15:45 into shares, the 16:00 settlement cash settled, or the rule's closeEt); 45DTE a date (closeDte before expiry). */
export function timeExitOf(row) {
  const rule = exitRuleFor(row.engine, row.strategy);
  if (/45/.test(String(row.engine))) {
    const e = String(row.expiry);
    const d = new Date(Date.UTC(+e.slice(0, 4), +e.slice(4, 6) - 1, +e.slice(6, 8)) - (rule.closeDte || 21) * 864e5);
    return { ymd: d.toISOString().slice(0, 10).replace(/-/g, ''), min: 15 * 60 + 45 };
  }
  return { ymd: String(row.expiry), min: rule.closeEt ? hhmmMin(rule.closeEt) : exit0(row.underlying).exitMin };
}

/**
 * Start a track. The entry is the quote taken when the verdict was recorded (scan rows
 * carry it in inputs.scan.quote); otherwise the first mark, if it comes soon enough
 * after the verdict was first seen (`firstSeenAt`, 20 min for 0DTE, same day for 45DTE).
 * @param combo  comboFromQuotes() now
 * @returns track, or { v, skipped } when there is no honest entry
 */
export function initTrack(row, combo, at = new Date()) {
  const q = row.inputs && row.inputs.scan && row.inputs.scan.quote;
  if (q && Number.isFinite(q.open) && Number.isFinite(q.mid)) {
    return { v: TRACK_V, entry: { at: etStamp(q.at || row.first_seen || at), open: q.open, mid: q.mid, spread: q.spread ?? null, from: 'scan' },
      path: [], exits: {}, ticks: 0, missing: 0, done: false };
  }
  const first = row.first_seen ? new Date(row.first_seen) : null;
  const late = first && (/45/.test(String(row.engine)) ? etStamp(first).toString().slice(0, 8) !== etStamp(at).toString().slice(0, 8)
    : (new Date(at) - first) > 20 * 60000);
  if (late) return { v: TRACK_V, skipped: 'no entry quote: the verdict was recorded before tracking could price it' };
  if (!combo || !combo.ok) return null;                     // try again next tick
  return { v: TRACK_V, entry: { at: etStamp(at), open: combo.open, mid: combo.mid, spread: combo.spread, from: 'first mark' },
    path: [], exits: {}, ticks: 0, missing: 0, done: false };
}

function exitAt(row, entryNet, value, fill, t, reason) {
  const pnlPS = value + entryNet;
  const comm = commissionPerCt(row.legs || [], reason === 'hold' ? 1 : 2);
  return { pnl: Math.round(pnlPS * 100 - comm), pnlPS: r2(pnlPS), reason, at: t, fill, commission: comm };
}

/**
 * Add one minute's mark. The rule exits (profit target on the strategy's basis, the
 * 100%-of-premium stop, the time exit) are judged on the mid mark — the same as the
 * managed model and the ThetaData replay — and filled at the close price (natural)
 * or the mark (mid). 0DTE keeps marking after the rule exit until the bell, so the path
 * also answers "what if I had held".
 * @param combo comboFromQuotes() now; a combo with a leg missing counts in `missing`
 */
export function stepTrack(track, row, combo, at = new Date()) {
  if (!track || track.skipped || track.done) return track;
  const t = etStamp(at);
  const tr = { ...track, exits: { ...(track.exits || {}) }, path: [...(track.path || [])], ticks: (track.ticks || 0) + 1, lastAt: t };
  if (!combo || !combo.ok) { tr.missing = (tr.missing || 0) + 1; return tr; }
  if (tr.path.length && tr.path[tr.path.length - 1][0] === t) return track;     // one mark a minute
  const mark = combo.mark, spread = combo.spread, close = r2(mark - spread / 2);
  tr.path.push([t, cents(mark), cents(spread)]);
  const midPnl = r2(tr.entry.mid + mark);
  tr.mfe = tr.mfe == null ? midPnl : Math.max(tr.mfe, midPnl);
  tr.mae = tr.mae == null ? midPnl : Math.min(tr.mae, midPnl);
  const rule = exitRuleFor(row.engine, row.strategy);
  const te = timeExitOf(row);
  const pastTime = stampYmd(t) > te.ymd || (stampYmd(t) === te.ymd && stampMin(t) >= te.min);
  for (const [fill, entryNet, fillValue] of [['natural', tr.entry.open, close], ['mid', tr.entry.mid, mark]]) {
    if (tr.exits[fill]) continue;
    const prem = Math.abs(entryNet);
    const goal = rule.basis === 'max' ? (rule.target / 100) * Math.max(0, maxProfitPS(row.legs || [], entryNet)) : (rule.target / 100) * prem;
    const stop = (STOP_LOSS_PCT / 100) * prem;
    const p = mark + entryNet;                                  // judged on the mark
    const reason = goal > 0 && p >= goal ? 'target' : stop > 0 && p <= -stop ? 'stop' : pastTime ? 'time' : null;
    if (reason) tr.exits[fill] = exitAt(row, entryNet, fillValue, fill, t, reason);
  }
  const is45 = /45/.test(String(row.engine));
  const bothOut = tr.exits.natural && tr.exits.mid;
  // 0DTE: the last mark before the bell is the hold. 45DTE: done at the rule exit (held
  // to expiry comes from the close, as before).
  if (!is45 && stampYmd(t) === String(row.expiry) && stampMin(t) >= 15 * 60 + 59) return finishTrack(tr, row, at);
  if (is45 && bothOut) return { ...tr, done: true, doneAt: t };
  return tr;
}

/** Close a track: time exits for anything still open at the last mark, and the hold. */
export function finishTrack(track, row, at = new Date()) {
  if (!track || track.skipped || track.done) return track;
  const tr = { ...track, exits: { ...(track.exits || {}) }, done: true, doneAt: etStamp(at) };
  const last = tr.path && tr.path[tr.path.length - 1];
  if (last) {
    const t = last[0], mark = last[1] / 100, spread = last[2] / 100;
    if (!tr.exits.natural) tr.exits.natural = exitAt(row, tr.entry.open, r2(mark - spread / 2), 'natural', t, 'time');
    if (!tr.exits.mid) tr.exits.mid = exitAt(row, tr.entry.mid, mark, 'mid', t, 'time');
    if (!/45/.test(String(row.engine))) {
      tr.hold = { natural: exitAt(row, tr.entry.open, r2(mark - spread / 2), 'natural', t, 'hold'),
        mid: exitAt(row, tr.entry.mid, mark, 'mid', t, 'hold') };
    }
  }
  return tr;
}

/** A verdict's real managed outcome, per contract $ — null until its track has one. */
export function realOutcome(row, fill = 'natural') {
  const tr = row && row.track;
  if (!tr || tr.skipped || !tr.done || !tr.exits || !tr.exits[fill]) return null;
  return tr.exits[fill];
}

/** Where a track stands, in a word: live / done / skipped / none. */
export function trackState(row) {
  const tr = row && row.track;
  if (!tr) return 'none';
  if (tr.skipped) return 'skipped';
  return tr.done ? 'done' : 'live';
}

const mean = xs => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
function ci(xs) {
  const n = xs.length, m = mean(xs);
  if (n < 2) return { m, lo: null, hi: null, n };
  const sd = Math.sqrt(xs.reduce((a, b) => a + (b - m) * (b - m), 0) / (n - 1));
  const h = 1.96 * sd / Math.sqrt(n);
  return { m, lo: m - h, hi: m + h, n };
}
export function structureGroup(strategy) {
  const s = String(strategy || '').toLowerCase();
  if (/condor|iron butterfly|iron fly/.test(s)) return 'Condors & iron flies';
  if (/butterfly|fly/.test(s)) return 'Butterflies';
  if (/put spread|call spread|credit spread|vertical/.test(s)) return /bull put|bear call|credit/.test(s) ? 'Credit spreads' : 'Debit spreads';
  return 'Other';
}

/**
 * Model vs real: for verdicts that have both a modelled managed outcome (pnl_managed)
 * and a finished real track, how far the model sat from what the quotes paid.
 * diff = model − real, per contract; + means the model was too kind.
 * @returns [{ group, n, model, real, diff: {m, lo, hi, n}, entryGap }] with an 'All' row first
 */
export function modelVsReal(rows, fill = 'natural') {
  const pairs = [];
  for (const r of rows || []) {
    const real = realOutcome(r, fill);
    const model = Number(r.pnl_managed);
    if (!real || r.managed_at == null || !Number.isFinite(model)) continue;
    const tr = r.track;
    // Entry gap: the recorded entry (natural for a quoted row, fair − half-spread for a
    // model row) against the real natural entry the track opened at.
    const entryGap = Number.isFinite(Number(r.entry_net)) && tr.entry ? (Number(r.entry_net) - tr.entry.open) * 100 : null;
    pairs.push({ group: structureGroup(r.strategy), engine: r.engine, model, real: real.pnl, entryGap });
  }
  const sum = (group, ps) => ({
    group, n: ps.length, model: mean(ps.map(p => p.model)), real: mean(ps.map(p => p.real)),
    diff: ci(ps.map(p => p.model - p.real)), entryGap: mean(ps.map(p => p.entryGap).filter(Number.isFinite)),
  });
  const groups = [...new Set(pairs.map(p => p.group))].sort();
  return pairs.length ? [sum('All', pairs), ...groups.map(g => sum(g, pairs.filter(p => p.group === g)))] : [];
}

/** Plain words for one model-vs-real row. */
export function modelVsRealRead(row, minN = 10) {
  if (!row || row.n < minN || row.diff.lo == null) return { tone: 'muted', text: `too few to tell (${row ? row.n : 0} with both, need ${minN})` };
  if (row.diff.lo > 0) return { tone: 'bad', text: `the model is too kind by about $${Math.round(row.diff.m)} a contract` };
  if (row.diff.hi < 0) return { tone: 'good', text: `the model is too harsh by about $${Math.round(-row.diff.m)} a contract` };
  return { tone: 'muted', text: 'model and real quotes agree within the noise' };
}
