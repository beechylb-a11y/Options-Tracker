// ── Shadow holds: what a 45DTE winner would have made if it had been kept (Dec 2026) ──
//
// Vasa, 11 Dec: the SPX 7460/7625 bear call closed at its 50% target on 9 Dec and kept
// decaying — "it would have doubled". One trade can't settle close-vs-run (research doc
// claude/45dte-early-profit-target-dec2026.md), so every 45DTE ticket closed in profit
// before its 21-DTE close-by keeps being priced from TWS by the Mac's autotrack (every
// 30 minutes, like the 45DTE verdicts) until it expires, and this module turns that path
// into the alternatives:
//
//   ext  Extended: the next target up (75% after a 50% rule, 50% after 25%) or the
//        21-DTE close-by, whichever came first — the opt-in mode in the research
//   t75  the extended target alone (null if never reached)
//   d21  held to the close-by (first mark on or after it, 15:30 ET or later)
//   exp  held to expiry (last mark on expiry day; cash-settled = mid, no closing fees)
//   worst / best  the lowest / highest open P&L after the close (mid)
//
// Money is per position in dollars (per contract × contracts), after commission, in the
// shadow sign convention: entryNet + credit / − debit per share, mark = what the holding
// is worth, so P&L = entryNet + mark. Exits fill at the touch (mark − spread/2); the
// trigger is judged on the mark, the same as realMarks.js.
//
// Pure and node-safe (explicit .js imports): the daemon runs it through autotrack/hook.mjs.

import { exitRuleFor, isCashSettled0 } from './data.js';
import { commissionPerCt, maxProfitPS } from './managed.js';
import { etStamp, stampYmd, stampMin } from './realMarks.js';

export const HOLD_V = 1;
const r2 = x => Math.round(x * 100) / 100;
const cents = x => Math.round(x * 100);
const LAST_MARK_MIN = 15 * 60 + 30;          // the 45DTE marks run to 15:45; 15:30+ counts as "the close"

/** "SPX - Credit spread - 1 contract" → "Credit spread". */
export function strategyName(s) {
  return String(s || '').replace(/^\s*[A-Z0-9.^]+\s+-\s+/, '').replace(/\s+-\s+\d+\s+contracts?\s*$/i, '').trim();
}

/** The next target up: 75% after a 50% rule, 50% after 25%. */
export function extendedTargetOf(rule) {
  const t = Number(rule && rule.target) || 50;
  return t >= 50 ? Math.min(90, t + 25) : t * 2;
}

/** "Legs: +1 269P 20261210 / -2 267P 20261210" → [{ qty, strike, right, expiry }] or null. */
export function parseLegsLine(notes) {
  const m = /Legs:\s*([^\n]+)/.exec(String(notes || ''));
  if (!m) return null;
  const legs = [];
  for (const part of m[1].split('/')) {
    const x = /([+-]\d+)\s+([\d.]+)([CP])\s+(\d{8})/.exec(part.trim());
    if (!x) return null;
    legs.push({ qty: Number(x[1]), strike: Number(x[2]), right: x[3], expiry: x[4] });
  }
  return legs.length ? legs : null;
}

/**
 * A ticket's legs. Rolled tickets carry no Legs line ("Rolled from TICKET-76 (7460 / 7625
 * …) … exp 2027-01-15"): they take the parent's rights and signs, the new strikes from
 * wing_strikes (low to high, as the parent's) and the new expiry.
 * @param d      decisions row (row_no, notes, wing_strikes)
 * @param byRow  Map row_no → decisions row, for the parent
 */
export function legsOfTicket(d, byRow) {
  const own = parseLegsLine(d && d.notes);
  if (own) return own;
  const roll = /Rolled from TICKET-(\d+)/.exec(String(d && d.notes || ''));
  const exp = /\bexp (\d{4})-(\d{2})-(\d{2})/.exec(String(d && d.notes || ''));
  if (!roll || !exp || !byRow) return null;
  const parent = legsOfTicket(byRow.get(Number(roll[1])), byRow);
  const ks = String(d.wing_strikes || '').split('/').map(s => Number(s.trim())).filter(Number.isFinite);
  if (!parent || ks.length !== parent.length) return null;
  const sorted = [...parent].sort((a, b) => a.strike - b.strike);
  ks.sort((a, b) => a - b);
  return sorted.map((l, i) => ({ ...l, strike: ks[i], expiry: `${exp[1]}${exp[2]}${exp[3]}` }));
}

// A target close: "T1 50% target @ 3.05 db" or a TWS fill of the staged target, "T1 TWS fill @ 36.55 db (plan 50% @ 36.55 db)".
const TARGET_NOTE = /\btarget\b|\(plan \d+% @/i;
const ymdOf = s => String(s || '').slice(0, 10).replace(/-/g, '');

/**
 * Which closed 45DTE tickets get a shadow hold: closed in profit, not by a roll, before
 * their close-by, one expiry only, within the last `days`. Rolls are excluded — their
 * position lives on in the new ticket.
 * @param decisions  decisions rows (row_no, engine, status, underlying, strategy, contracts,
 *                   net_debit_credit, close_date, close_price, actual_pnl, account, notes, wing_strikes)
 * @param closes     closes rows (ticket_ref, notes, close_date)
 * @param closeByOf  ({ expiry: 'YYYYMMDD', strategy }) → { ymd } — the trading close-by (expiryTimeline.closeByFor)
 */
export function holdCandidates(decisions, closes, closeByOf, todayYmd, days = 45) {
  const byRow = new Map((decisions || []).map(d => [Number(d.row_no), d]));
  const notesOf = new Map();
  for (const c of closes || []) {
    const k = String(c.ticket_ref);
    notesOf.set(k, [notesOf.get(k), c.notes].filter(Boolean).join(' | '));
  }
  const out = [];
  for (const d of decisions || []) {
    if (!/45/.test(String(d.engine)) || String(d.status) !== 'Closed') continue;
    const pnl = Number(d.actual_pnl);
    if (!(pnl > 0)) continue;
    const cn = notesOf.get(String(d.row_no)) || '';
    if (/ROLLED/i.test(cn)) continue;
    const closed = ymdOf(d.close_date);
    if (!closed || closed > todayYmd) continue;
    if (daysBetween(closed, String(todayYmd)) > days) continue;
    const legs = legsOfTicket(d, byRow);
    if (!legs) continue;
    const expiries = [...new Set(legs.map(l => l.expiry))];
    if (expiries.length !== 1 || expiries[0] <= closed || expiries[0] < todayYmd) continue;   // nothing left to price
    const expiry = expiries[0];
    const strategy = strategyName(d.strategy);
    const cb = closeByOf({ expiry, strategy });
    const closeBy = cb && cb.ymd ? ymdOf(cb.ymd) : null;
    if (closeBy && closed >= closeBy) continue;
    const entryNet = Number(d.net_debit_credit);
    if (!Number.isFinite(entryNet) || entryNet === 0) continue;
    out.push({
      ticketRef: Number(d.row_no), account: d.account || null, engine: '45DTE', underlying: String(d.underlying || '').toUpperCase(),
      strategy, legs: legs.map(({ qty, strike, right }) => ({ qty, strike, right })), expiry, closeBy,
      entryNet, contracts: Math.max(1, Number(d.contracts) || 1), closedAt: closed,
      closePrice: Number(d.close_price), realisedPnl: pnl, closeReason: TARGET_NOTE.test(cn) ? 'target' : 'manual',
    });
  }
  return out;
}

function daysBetween(a, b) {
  const t = s => Date.UTC(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8));
  return Math.round((t(b) - t(a)) / 864e5);
}

/** Start a shadow hold's track. */
export function initHold(at = new Date()) {
  return { v: HOLD_V, path: [], startedAt: etStamp(at), ticks: 0, missing: 0 };
}

/** One mark (30-minute cadence). combo = comboFromQuotes() now. */
export function stepHold(track, combo, at = new Date()) {
  const t = etStamp(at);
  const tr = { ...(track || initHold(at)), path: [...((track && track.path) || [])], ticks: ((track && track.ticks) || 0) + 1, lastAt: t };
  if (!combo || !combo.ok) { tr.missing = (tr.missing || 0) + 1; return tr; }
  if (tr.path.length && tr.path[tr.path.length - 1][0] === t) return track;
  tr.path.push([t, cents(combo.mark), cents(combo.spread)]);
  return tr;
}

/** Done once expiry day's last mark is in, or the day has passed. */
export function holdDone(row, track, nowStamp) {
  const exp = String(row.expiry);
  const last = track && track.path && track.path[track.path.length - 1];
  if (last && stampYmd(last[0]) === exp && stampMin(last[0]) >= LAST_MARK_MIN) return true;
  return stampYmd(nowStamp) > exp;
}

/**
 * The alternatives from a track. Null until there is a mark. `final`: the hold is being
 * closed (expiry day is over), so expiry day's last mark counts whatever its time.
 * @param row { legs, entryNet, contracts, strategy, underlying, expiry, closeBy, closedAt, realisedPnl }
 */
export function holdOutcome(row, track, { final = false } = {}) {
  const path = (track && track.path) || [];
  if (!path.length) return null;
  const legs = row.legs || [], n = Math.max(1, Number(row.contracts) || 1), entry = Number(row.entryNet);
  const rule = exitRuleFor('45DTE', row.strategy);
  const extPct = extendedTargetOf(rule);
  const base = rule.basis === 'max' ? Math.max(0, maxProfitPS(legs, entry)) : Math.abs(entry);
  const goal = (extPct / 100) * base;
  const comm2 = commissionPerCt(legs, 2), comm1 = commissionPerCt(legs, 1);
  const money = (pnlPS, comm) => Math.round((pnlPS * 100 - comm) * n);
  const fill = (p, reason) => {
    const mark = p[1] / 100, spread = p[2] / 100;
    return { pnl: money(r2(entry + mark - spread / 2), comm2), pnlPS: r2(entry + mark - spread / 2), at: p[0], reason };
  };
  let t75 = null, d21 = null, worst = null, best = null;
  for (const p of path) {
    const mid = r2(entry + p[1] / 100);
    const pnl = money(mid, comm2);
    if (!worst || pnl < worst.pnl) worst = { pnl, at: p[0] };
    if (!best || pnl > best.pnl) best = { pnl, at: p[0] };
    if (!t75 && goal > 0 && mid >= goal) t75 = fill(p, `${extPct}% target`);
  }
  // The close-by: the last mark on or before it — settled once a later day's mark is in, or
  // its 15:30 mark (an early-close day like 24 Dec has its last mark around 12:45).
  if (row.closeBy) {
    const before = path.filter(p => stampYmd(p[0]) <= row.closeBy);
    const p = before[before.length - 1];
    const later = path.some(x => stampYmd(x[0]) > row.closeBy);
    if (p && (later || (stampYmd(p[0]) === row.closeBy && stampMin(p[0]) >= LAST_MARK_MIN))) d21 = fill(p, 'close-by');
    // Pricing that started after the close-by never saw it: left unknown, not guessed.
  }
  const ext = [t75, d21].filter(Boolean).sort((a, b) => a.at - b.at)[0] || null;
  let exp = null;
  const last = path[path.length - 1];
  if (stampYmd(last[0]) >= String(row.expiry) && (final || stampMin(last[0]) >= LAST_MARK_MIN)) {
    if (isCashSettled0(row.underlying)) {
      const mid = r2(entry + last[1] / 100);
      exp = { pnl: money(mid, comm1), pnlPS: mid, at: last[0], reason: 'expiry (settled, mid)' };
    } else exp = fill(last, 'expiry (closed at the last mark)');
  }
  const firstYmd = stampYmd(path[0][0]);
  const late = firstYmd > String(row.closedAt);
  return {
    v: HOLD_V, contracts: n, extPct, goalPS: r2(goal), actual: Math.round(Number(row.realisedPnl) || 0),
    ext, t75, d21, exp, worst, best, now: { pnl: money(r2(entry + last[1] / 100), comm2), at: last[0] }, marks: path.length, firstMark: path[0][0], lastMark: last[0],
    late, seenLate: !!(late && t75 && t75.at === path[0][0]),
  };
}

/**
 * Totals over finished holds for the review: actual vs each alternative, and how many
 * did better or worse than closing at the target.
 */
export function holdSummary(rows, { reason } = {}) {
  const done = (rows || []).filter(r => r.done && r.outcome && (!reason || r.close_reason === reason));
  const sum = k => done.reduce((a, r) => a + (k === 'actual' ? r.outcome.actual : (r.outcome[k] ? r.outcome[k].pnl : r.outcome.actual)), 0);
  const better = k => done.filter(r => r.outcome[k] && r.outcome[k].pnl > r.outcome.actual).length;
  return {
    n: done.length, watching: (rows || []).filter(r => !r.done && (!reason || r.close_reason === reason)).length,
    actual: sum('actual'), ext: sum('ext'), d21: sum('d21'), exp: sum('exp'),
    extBetter: better('ext'), d21Better: better('d21'), expBetter: better('exp'),
  };
}
