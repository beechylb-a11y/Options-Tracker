// ── Shadow verdicts (Oct 2026) ──
//
// Every verdict the engine reaches is kept — taken, skipped, passed or blocked — and
// settled against what the underlying actually did. That is the only way to tell
// whether a gate earns its place: a blocker is right when what it blocks loses money,
// and nothing logged-only can show the trades it stopped.
//
// Pure functions here; the panel records, the settle pass prices outcomes.

import { bsPrice, RATE, divYieldOf } from './payoffCurve.js';
import { legQty } from './legQty.js';

const N = x => 0.5 * (1 + erf(x / Math.SQRT2));
function erf(x) {
  const s = x < 0 ? -1 : 1, z = Math.abs(x), t = 1 / (1 + 0.3275911 * z);
  return s * (1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-z * z));
}

/** Engine legs ({ label, strike }) → [{ strike, right, qty }] with qty signed (+ long). */
/**
 * Why a ticket cannot be recorded as a verdict — or '' when it can.
 *
 * WHY THIS EXISTS. Capture was silent in both directions: a ticket that did not
 * qualify said nothing, and a POST that failed was swallowed by a bare .catch. Three
 * tickets were left open on 12 Oct expecting to be recorded and none were, and there
 * was no way to find out why from inside the app. A reason string is the smallest
 * thing that makes the gap visible. (Oct 2026.)
 */
export function whyNoShadow({ hardBlocker, isTimeSpread, legs, price }) {
  if (hardBlocker) return `the ticket still has a blocker — ${hardBlocker}`;
  if (isTimeSpread) return 'calendars and diagonals are not recorded: settling them needs a second expiry the loop cannot price';
  if (!legs || !legs.length) return 'the ticket has no legs yet';
  if (!(price > 0)) return 'there is no underlying price on the ticket';
  return '';
}

export function shadowLegs(legs) {
  return (legs || []).map(l => {
    const lb = String(l.label || '').toLowerCase();
    const right = lb.includes('put') ? 'P' : lb.includes('call') ? 'C' : null;
    const mult = legQty(l);
    const qty = (/short|sell/.test(lb) ? -1 : 1) * mult;
    return { strike: Number(l.strike), right, qty };
  }).filter(l => l.right && Number.isFinite(l.strike));
}

// A leg on another expiry than its row (the back month of a calendar or diagonal)
// carries its own `expiry` (YYYYMMDD); every other leg trades the row's. (Dec 2026.)
export const legsKey = legs => legs.map(l => `${l.qty > 0 ? '+' : ''}${l.qty}${l.strike}${l.right}${l.expiry ? '@' + l.expiry : ''}`).join(' ');

/** Legs on more than one expiry: a calendar or diagonal. No single expiry payoff. */
export function isTimeSpreadLegs(legs, rowExpiry = null) {
  const set = new Set((legs || []).map(l => String(l.expiry || rowExpiry || '')));
  return set.size > 1;
}

/**
 * Legs that cancel to nothing: the same contract long and short. Until 16 Dec 2026 a
 * scan's calendar was stored this way (no per-leg expiry), so its mark was always 0
 * and its "outcome" was the bid-ask spread. Such rows are never settled or scored.
 */
export function isCollapsedLegs(legs) {
  const net = new Map();
  for (const l of legs || []) {
    const k = `${l.strike}|${l.right}|${l.expiry || ''}`;
    net.set(k, (net.get(k) || 0) + Number(l.qty || 0));
  }
  return net.size > 0 && [...net.values()].every(q => q === 0);
}

/** Give the back-month legs of a time spread their expiry. `engineLegs` are the engine's ({ label, strike }), in the same order as `legs`. */
export function withLegExpiries(legs, engineLegs, { near, far } = {}) {
  if (!far || !near || far === near) return legs;
  return legs.map((l, i) => {
    const lb = String((engineLegs[i] && engineLegs[i].label) || '').toLowerCase();
    return /back|far|long-dated/.test(lb) ? { ...l, expiry: String(far) } : l;
  });
}

/** Value of the legs at expiry for underlying S, per share (signed: what you hold). */
export function valueAtExpiry(legs, S) {
  return legs.reduce((a, l) => a + l.qty * Math.max(0, l.right === 'C' ? S - l.strike : l.strike - S), 0);
}

/** Held to expiry: per contract $, entry per share (+ credit / − debit), before commission. */
export function pnlAtExpiry(legs, entryNet, S) {
  return Math.round((valueAtExpiry(legs, S) + entryNet) * 100 * 100) / 100;
}

/** 0DTE fair entry, normal model on the move left (sd in points). + credit / − debit. */
export function fairNet0(legs, S, sd) {
  if (!(S > 0) || !(sd > 0) || !legs.length) return null;
  const v = legs.reduce((a, l) => {
    const d = (l.right === 'C' ? S - l.strike : l.strike - S) / sd;
    const intr = l.right === 'C' ? S - l.strike : l.strike - S;
    return a + l.qty * (intr * N(d) + sd * Math.exp(-d * d / 2) / Math.sqrt(2 * Math.PI));
  }, 0);
  return Math.round(-v * 100) / 100;
}

/** 45DTE fair entry, Black-Scholes at the ticket IV. + credit / − debit. */
export function fairNet45(legs, S, ivPct, dte, underlying, rowExpiry = null) {
  if (!(S > 0) || !(ivPct > 0) || !(dte > 0) || !legs.length) return null;
  // A back-month leg runs its own days: the row's DTE plus the gap between the expiries.
  const utc = e => Date.UTC(+String(e).slice(0, 4), +String(e).slice(4, 6) - 1, +String(e).slice(6, 8));
  const daysOf = l => (l.expiry && rowExpiry ? dte + Math.round((utc(l.expiry) - utc(rowExpiry)) / 86400000) : dte);
  const v = legs.reduce((a, l) => a + l.qty * bsPrice(S, l.strike, Math.max(1, daysOf(l)) / 365, ivPct / 100, l.right, RATE, divYieldOf(underlying)), 0);
  return Math.round(-v * 100) / 100;
}

/** Which bucket a verdict falls in. taken wins over anything once logged. */
export function categoryOf({ blockers, verdictWord, missingInputs, logged }) {
  if (logged) return 'taken';
  if (blockers && blockers.length) return 'blocked';
  if (missingInputs) return 'unsized';
  if (/^Pass/i.test(verdictWord || '')) return 'pass';
  return 'trade';
}

export function shadowSig({ sessionDate, engine, underlying, strategy, legs, expiry, account }) {
  return [sessionDate, engine, underlying, strategy, legsKey(legs), expiry, account || ''].join('|');
}

/** Bars [{ date, close }] (daily) → close on YYYYMMDD, or null when that day has none. */
export function closeOn(bars, ymd) {
  const hit = (bars || []).find(b => String(b.date || '').replace(/-/g, '').slice(0, 8) === ymd);
  const c = hit ? Number(hit.close) : NaN;
  return Number.isFinite(c) && c > 0 ? c : null;
}

/** Is this expiry over? After 16:15 New York on the day, or any later day. */
export function expiryPassed(expiry, now = new Date()) {
  const f = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
  const p = Object.fromEntries(f.formatToParts(now).map(x => [x.type, x.value]));
  const today = `${p.year}${p.month}${p.day}`;
  if (expiry < today) return true;
  if (expiry > today) return false;
  const hm = Number(p.hour === '24' ? 0 : p.hour) * 60 + Number(p.minute);
  return hm >= 16 * 60 + 15;
}

/** Worst case per contract held to expiry, from the legs and entry; null if unbounded. */
export function maxLossPerCt(legs, entryNet) {
  if (!Array.isArray(legs) || !legs.length || !Number.isFinite(entryNet)) return null;
  if (isCollapsedLegs(legs)) return null;
  // Two expiries: a long calendar or diagonal can lose its debit and no more (the long
  // back-month leg always covers the short). A credit one has no simple floor.
  if (isTimeSpreadLegs(legs)) return entryNet < 0 ? Math.round(-entryNet * 100 * 100) / 100 : null;
  const ks = legs.map(l => l.strike);
  const hi = Math.max(...ks), lo = Math.min(...ks);
  const pts = [0, lo, ...ks, hi, hi * 2, hi * 4];
  const pnl = S => (valueAtExpiry(legs, S) + entryNet) * 100;
  const vals = pts.map(pnl);
  // Still falling past 2x the top strike means an uncovered short: no defined max loss.
  if (pnl(hi * 4) < pnl(hi * 2) - 1e-6) return null;
  const worst = Math.min(...vals);
  return worst < 0 ? -worst : null;
}

/**
 * What a verdict had at risk per contract: the figure recorded with it, else the
 * structural max loss from its own legs (Dec 2026). Max loss is a property of the
 * structure — it needs no bankroll — so an UNSIZED verdict, which by definition has
 * no sizing, still has a risk, and without one it can only be ranked in dollars,
 * where a single SPX contract buries every ETF.
 */
export function riskPerCt(row) {
  const stored = Number(row.risk ?? row.maxRisk);
  if (Number.isFinite(stored) && stored > 0) return stored;
  return maxLossPerCt(Array.isArray(row.legs) ? row.legs : [], Number(row.entry_net ?? row.entryNet));
}

/** Summary per category: n, settled, win rate, mean P&L per contract and mean R. */
export function shadowSummary(rows) {
  const out = {};
  for (const r of rows || []) {
    const c = r.category || 'unknown';
    const s = out[c] || (out[c] = { n: 0, settled: 0, wins: 0, pnl: 0, rN: 0, rSum: 0 });
    s.n++;
    const p = Number(r.pnl_per_ct ?? r.pnlPerCt);
    if (r.settled_at || r.settledAt) {
      if (Number.isFinite(p)) {
        s.settled++; s.pnl += p; if (p > 0) s.wins++;
        const risk = riskPerCt(r);
        if (risk > 0) { s.rN++; s.rSum += p / risk; }
      }
    }
  }
  for (const s of Object.values(out)) {
    s.winRate = s.settled ? s.wins / s.settled : null;
    s.avg = s.settled ? s.pnl / s.settled : null;
    s.avgR = s.rN ? s.rSum / s.rN : null;
  }
  return out;
}
