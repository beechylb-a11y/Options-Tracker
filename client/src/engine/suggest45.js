// ── 45DTE candidates for the shadow loop (16 Dec 2026) ──
//
// The 45DTE setup score did not rank outcomes on five years of real quotes, and three
// things it does not score did (claude/45dte-predictive-quality-research-dec2026.md):
//   1. what the fill costs: bid-ask spread as a share of max loss
//   2. implied minus realised vol, in points, for premium sellers
//   3. low IV rank, for calendars and diagonals
// A backtest on five index products is a reason to look, not a rule. Each is registered
// here as a CANDIDATE and judged on the book's own settled 45DTE verdicts, the way the
// 0DTE floor was: the limit is chosen on the earlier two-thirds, must beat "no limit"
// on the latest third, and must do so in 95% of resamples of the latest sessions. Until
// there is enough, each sits in "waiting" with its count. Nothing here changes a verdict.
//
// Outcomes are the real-mark track's, filled at the touch (engine/realMarks.js): a fill
// cost can only be judged on real fills, and calendars and diagonals have no other outcome.

import { outcomeOf } from './calibration.js';
import { isTimeSpreadLegs, isCollapsedLegs, maxLossPerCt } from './shadow.js';
import { WING_45 } from './calc45dte.js';

export const CAND45_N = 60;             // settled 45DTE verdicts a candidate needs
export const CAND45_TEST_DAYS = 8;      // trading days the latest third must span
export const CAND45_BOOT = 500;
export const CAND45_BOOT_SHARE = 0.95;
const MIN_SIDE = 10;

const SELLER = /condor|credit spread|jade|iron butterfly|bull put|bear call/i;
const TIME = /calendar|diagonal/i;
const num = v => { const n = Number(v); return Number.isFinite(n) ? n : null; };
const fmtR = v => (v >= 0 ? '+' : '−') + Math.abs(v).toFixed(2) + 'R';
const sum = xs => xs.reduce((a, b) => a + b, 0);
const chrono = os => [...os].sort((a, b) => String(a.row.session_date + (a.row.first_seen || '')).localeCompare(String(b.row.session_date + (b.row.first_seen || ''))));
function rng(seed) { let s = seed >>> 0; return () => { s = (s + 0x6D2B79F5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

/** Bid-ask spread of the entry as % of the structure's max loss at the touch, or null. */
export function fillCostPct(row) {
  const tr = row && row.track, q = row && row.inputs && row.inputs.scan && row.inputs.scan.quote;
  const spread = num(q && q.spread) ?? num(tr && tr.entry && tr.entry.spread);
  const open = num(q && q.open) ?? num(tr && tr.entry && tr.entry.open);
  if (spread == null || open == null) return null;
  const risk = maxLossPerCt(Array.isArray(row.legs) ? row.legs : [], open);
  return risk > 0 ? spread * 100 / risk * 100 : null;
}
/** Implied minus 30-day realised vol at the scan, in points, or null. */
export function vrpOf(row) {
  const iv = num((row.inputs || {}).iv), hv = num((row.inputs || {}).hv);
  return iv > 0 && hv > 0 ? iv - hv : null;
}

export const CANDIDATES_45 = [
  { id: 'fill45', what: '45DTE fill-cost limit (spread ÷ max loss)',
    pick: o => fillCostPct(o.row) != null, value: o => fillCostPct(o.row),
    limits: [Infinity, 8, 4, 2], allow: (v, t) => v <= t,
    change: t => `Pass on 45DTE ideas whose bid-ask spread is over ${t}% of max loss`,
    keep: 'No 45DTE fill-cost limit is earning its place yet',
    prior: 'Backtest, Dec 2021–Nov 2026: spread under 1% of max loss averaged +0.02R at the touch, 8% or more −0.19R.' },
  { id: 'vrp45', what: '45DTE premium sellers: minimum IV − HV',
    pick: o => SELLER.test(String(o.row.strategy || '')) && !isTimeSpreadLegs(o.row.legs) && vrpOf(o.row) != null, value: o => vrpOf(o.row),
    limits: [-Infinity, 0, 2, 4], allow: (v, t) => v >= t,
    change: t => `Sell 45DTE premium only when implied vol is ${t === 0 ? 'above' : `${t}+ points above`} realised`,
    keep: 'No IV − HV floor for 45DTE sellers is earning its place yet',
    prior: 'Backtest: sellers at IV − HV of 4+ points beat those under 0 by +0.07R (95% +0.01R to +0.13R), in both halves.' },
  { id: 'ts-ivr45', what: '45DTE calendars and diagonals: maximum IV rank',
    pick: o => TIME.test(String(o.row.strategy || '')) && isTimeSpreadLegs(o.row.legs) && num((o.row.inputs || {}).ivr) != null, value: o => num((o.row.inputs || {}).ivr),
    limits: [Infinity, 50, 35, 25], allow: (v, t) => v < t,
    change: t => `Calendars and diagonals only when IV rank is under ${t}`,
    keep: 'No IV rank ceiling for calendars and diagonals is earning its place yet',
    prior: 'Backtest: time spreads at IV rank under 25 beat the rest by +0.10R (95% +0.02R to +0.17R), in both halves.' },
];

/**
 * One candidate on settled outcomes [{ row, R }].
 * @returns { ready: false, n, days } or { ready, best, train, test, bootShare, holds }
 */
export function testCandidate(c, outs, { boot = CAND45_BOOT, seed = 45 } = {}) {
  const data = chrono(outs.filter(o => Number.isFinite(o.R) && c.pick(o))).map(o => ({ ...o, v: c.value(o) }));
  const cut = Math.floor(data.length * 2 / 3);
  const train = data.slice(0, cut), test = data.slice(cut);
  const days = new Set(test.map(o => String(o.row.session_date))).size;
  if (data.length < CAND45_N || days < CAND45_TEST_DAYS) return { ready: false, n: data.length, days };
  const none = c.limits[0];
  const score = (set, t) => { const k = set.filter(o => c.allow(o.v, t)); return { n: k.length, R: sum(k.map(o => o.R)), avg: k.length ? sum(k.map(o => o.R)) / k.length : null }; };
  let best = none, bestR = score(train, none).R;
  for (const t of c.limits.slice(1)) {
    const s = score(train, t);
    if (s.n >= MIN_SIDE && train.length - s.n >= MIN_SIDE && s.R > bestR + 1e-9) { best = t; bestR = s.R; }
  }
  const res = { ready: true, n: data.length, days, best, none, train: { best: score(train, best), all: score(train, none) }, test: { best: score(test, best), all: score(test, none) } };
  if (best === none) return { ...res, holds: false, bootShare: 0 };
  // The kept trades must average better than the dropped ones in resamples of whole sessions.
  const by = new Map();
  for (const o of test) { const d = String(o.row.session_date); if (!by.has(d)) by.set(d, []); by.get(d).push(o); }
  const ds = [...by.keys()], rand = rng(seed);
  let wins = 0, valid = 0;
  for (let b = 0; b < boot; b++) {
    let ks = 0, kn = 0, xs = 0, xn = 0;
    for (let i = 0; i < ds.length; i++) for (const o of by.get(ds[Math.floor(rand() * ds.length)])) {
      if (c.allow(o.v, best)) { ks += o.R; kn++; } else { xs += o.R; xn++; }
    }
    if (kn && xn) { valid++; if (ks / kn > xs / xn) wins++; }
  }
  res.bootShare = valid ? wins / valid : 0;
  const dropped = { n: res.test.all.n - res.test.best.n, R: res.test.all.R - res.test.best.R };
  res.test.dropped = { ...dropped, avg: dropped.n ? dropped.R / dropped.n : null };
  res.holds = res.test.best.n >= MIN_SIDE && dropped.n >= MIN_SIDE && res.test.best.avg > res.test.dropped.avg && res.bootShare >= CAND45_BOOT_SHARE;
  return res;
}

// ── Wing width, measured in dollars (16 Dec 2026) ──
//
// The strike study reported R, and R = result ÷ max loss, so a wider wing improves the
// ratio by growing its denominator. On the study's own 20Δ condor rows the dollar result
// barely moved — −$91 a contract at 0.2 wings, −$104 at 0.5, −$82 at 1.0 — while the
// capital at risk went from $1,304 to $6,989 and the fill cost fell only $68 → $58. So
// this is judged in dollars per contract, never in R, and it proposes nothing until the
// outcome says so: a cheaper fill is not a reason to risk five times the capital.
export const WING_PAIRS_N = 40;        // paired fill-cost readings before it reports
export const WING_PAIR_DAYS = 8;

/** Paired wing readings on rows that carry them, one entry per arm. A delayed or frozen
 *  quote is dropped: its market is wider and staler than the one an order would meet. */
export function wingPairs(rows) {
  const out = [];
  for (const r of rows || []) {
    const w = r && r.inputs && r.inputs.wingTest;
    if (!w || !w.base || w.base.delayed || w.base.frozen) continue;
    const arms = Array.isArray(w.arms) ? w.arms : w.alt ? [{ ...w.alt, dSpread: w.dSpread, dRisk: w.dRisk }] : [];
    for (const a of arms) {
      if (!a || a.delayed || a.frozen || !Number.isFinite(a.dSpread)) continue;
      out.push({ row: r, factor: a.factor, dSpread: a.dSpread, dRisk: Number.isFinite(a.dRisk) ? a.dRisk : null,
        basePct: w.base.spreadPct, armPct: a.spreadPct });
    }
  }
  return out;
}

const med = xs => { const s = [...xs].sort((a, b) => a - b); return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : null; };

/** Each shadowed wing against the one the engine trades, in dollars per contract. */
export function wingReport(rows) {
  const all = wingPairs(rows);
  const byFactor = new Map();
  for (const p of all) { const k = p.factor; if (!byFactor.has(k)) byFactor.set(k, []); byFactor.get(k).push(p); }
  const arms = [...byFactor.entries()].sort((a, b) => a[0] - b[0]).map(([factor, ps]) => {
    const days = new Set(ps.map(p => String(p.row.session_date))).size;
    const extra = med(ps.filter(p => p.dRisk != null).map(p => p.dRisk));
    return { factor, n: ps.length, days, ready: ps.length >= WING_PAIRS_N && days >= WING_PAIR_DAYS,
      saving: +(-med(ps.map(p => p.dSpread))).toFixed(2), extra: extra == null ? null : Math.round(extra),
      settled: ps.map(p => outcomeOf(p.row, 'real')).filter(o => o && Number.isFinite(o.R)).length };
  });
  const n = new Set(all.map(p => p.row)).size;
  const days = new Set(all.map(p => String(p.row.session_date))).size;
  return { ready: arms.length > 0 && arms.every(a => a.ready), n, days, arms, need: WING_PAIRS_N };
}

/** "0.2 of the move" for a factor against the engine's own 0.5. */
export const wingName = factor => `${+(WING_45 * factor).toFixed(2)} of the move`;

/** The three candidates on the book's settled 45DTE verdicts → { suggestions, waiting }. */
export function candidates45(rows) {
  const outs = (rows || []).filter(r => r && r.engine === '45DTE' && !isCollapsedLegs(r.legs)).map(r => outcomeOf(r, 'real')).filter(o => o && Number.isFinite(o.R));
  const suggestions = [], waiting = [];
  for (const c of CANDIDATES_45) {
    const t = testCandidate(c, outs);
    if (!t.ready) { waiting.push({ what: c.what, n: t.n, need: CAND45_N }); continue; }
    if (t.holds) suggestions.push({ id: c.id, tone: 'change', title: c.change(t.best),
      evidence: `Latest third, ${t.days} trading days, real marks at the touch: the ${t.test.best.n} it keeps averaged ${fmtR(t.test.best.avg)} a trade against ${fmtR(t.test.dropped.avg)} for the ${t.test.dropped.n} it drops; `
        + `better in ${Math.round(t.bootShare * 100)}% of ${CAND45_BOOT} resamples of those sessions. Chosen on the earlier ${t.train.all.n}. ${c.prior}` });
    else suggestions.push({ id: c.id, tone: 'keep', title: c.keep,
      evidence: (t.best === t.none ? `On the earlier ${t.train.all.n} settled 45DTE verdicts no limit beat taking them all.`
        : `The limit that looked best on the earlier ${t.train.all.n} did not hold on the latest ${t.test.all.n} (${Math.round(t.bootShare * 100)}% of resamples; 95% needed).`) + ` ${c.prior}` });
  }
  // Wing width: reported as a reading, not a proposal. The dollar outcome decides, and
  // no 45DTE track has finished long enough to give one yet.
  const w = wingReport(rows);
  const armText = a => `${wingName(a.factor)} ${a.saving >= 0 ? 'saved' : 'cost'} $${Math.abs(a.saving).toFixed(2)} a contract to fill`
    + (a.extra != null ? ` for $${Math.abs(a.extra).toLocaleString('en-US')} ${a.extra >= 0 ? 'more' : 'less'} at risk` : '');
  if (!w.ready) waiting.push({ what: `45DTE wing width, ${wingName(0.4)} and ${wingName(2)} beside the engine's ${wingName(1)}`, n: w.n, need: WING_PAIRS_N });
  else suggestions.push({ id: 'wing45', tone: 'keep',
    title: `Keep 45DTE wings at ${wingName(1)} until another width earns its capital`,
    evidence: `${w.n} structures over ${w.days} trading days, every width quoted in the same minute on the same name, delayed quotes dropped: `
      + `${w.arms.map(armText).join('; ')}. `
      + `${w.arms.some(a => a.settled) ? `${Math.max(...w.arms.map(a => a.settled))} have a finished track; ` : 'None has a finished track yet; '}`
      + `the dollar result decides this, not R — R divides by max loss, so a wider wing flatters it by growing the denominator. `
      + `Backtest, Dec 2021–Nov 2026, 20Δ condor: −$91 a contract at 0.2 wings, −$104 at 0.5, −$82 at 1.0, on $1,304 to $6,989 of capital.` });
  return { suggestions, waiting };
}
