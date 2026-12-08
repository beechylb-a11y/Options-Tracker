// ── Gamma check: do the greeks hang together, and what convention is TWS's theta? ──
// (Dec 2026, gamma gate review — claude/gamma-gate-review-dec2026.md, items 1, 2, 4.)
//
// The move cost ½·|Γ|·σ²÷|Θ| is meant to read (realised move ÷ implied move)². That
// only holds when Γ and Θ come from one convention. On 116 settled short-gamma tickets
// the "consistency" ½·|Γ|·(implied move left)²÷|Θ| — which should be a stable number —
// ran 0.0 to 30.5 (median 0.45). Three causes:
//   • IBKR doesn't document its theta for an option expiring today (per calendar day?
//     capped at the extrinsic?);
//   • the bridge sums IB's model greeks with greeks it computes itself (tickType 'bs',
//     Black–Scholes rate ÷ 365) for legs TWS sent only a quote for — two conventions in
//     one net theta;
//   • the long wings of a fly or condor cancel the short body, so net Γ can pass near
//     zero while net Θ doesn't.
//
// What is here:
//   • legTheta         per leg: TWS's theta against three candidates (BS rate per
//                      calendar day, per trading day, and −extrinsic), so the logs
//                      settle which one TWS uses
//   • consistency      ½·|Γ|·sdLeft²÷|Θ| for the position
//   • realVsImplied    (realised move over the hours left ÷ implied move left)² — the
//                      move cost with Γ and Θ cancelled out (move cost ÷ consistency)
//   • modelledGreeks   flat-vol Black–Scholes net greeks for a scan's legs, so autotrack
//                      verdicts carry a gamma reading (labelled modelled)
//   • gammaCheckOf     the bundle the shadow loop stores in inputs.gammaCheck

import { ATR_PER_SD, gammaHorizonScale } from './calc0dte.js';

const MIN_YEARS = 60000 / (365 * 24 * 3600 * 1000);   // a minute, as the bridge floors it

/** Out of this range the greeks most likely don't belong together. */
export const CONSISTENCY_BAND = { lo: 0.1, hi: 3 };

const pdf = x => Math.exp(-0.5 * x * x) / Math.sqrt(2 * Math.PI);
function cdf(x) {
  const t = 1 / (1 + 0.2316419 * Math.abs(x));
  const d = 0.3989422804 * Math.exp(-x * x / 2);
  const p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))));
  return x > 0 ? 1 - p : p;
}

/** Black–Scholes per share: price, gamma, theta per year (no rates: 0DTE). */
export function bsLeg(S, K, T, sigma, right) {
  const R = String(right || '').toUpperCase().startsWith('P') ? 'P' : 'C';
  const intrinsic = R === 'C' ? Math.max(0, S - K) : Math.max(0, K - S);
  if (!(S > 0) || !(K > 0) || !(T > 0) || !(sigma > 0)) return { price: intrinsic, gamma: 0, thetaYr: 0, delta: R === 'C' ? (S > K ? 1 : 0) : (K > S ? -1 : 0), intrinsic };
  const v = sigma * Math.sqrt(T);
  const d1 = (Math.log(S / K) + 0.5 * sigma * sigma * T) / v, d2 = d1 - v;
  const price = R === 'C' ? S * cdf(d1) - K * cdf(d2) : K * cdf(-d2) - S * cdf(-d1);
  return {
    price, intrinsic,
    delta: R === 'C' ? cdf(d1) : cdf(d1) - 1,
    gamma: pdf(d1) / (S * v),
    thetaYr: -S * pdf(d1) * sigma / (2 * Math.sqrt(T)),
  };
}

const yearsLeft = hoursToBell => Math.max(MIN_YEARS, (Number(hoursToBell) || 0) / (24 * 365));

/**
 * Which convention one leg's TWS theta matches. row: { strike, right, iv (%), theta,
 * optPrice | bid/ask }. Returns the candidates (per share, per day, negative = decays)
 * and the closest by log distance, or null without enough to compare.
 */
export function legTheta(row, { spot, hoursToBell }) {
  const S = Number(spot), K = Number(row && row.strike), th = Number(row && row.theta), iv = Number(row && row.iv) / 100;
  if (!(S > 0) || !(K > 0) || !Number.isFinite(th) || th === 0 || !(iv > 0)) return null;
  const T = yearsLeft(hoursToBell);
  const leg = bsLeg(S, K, T, iv, row.right);
  const mid = Number(row.optPrice) > 0 ? Number(row.optPrice)
    : (Number(row.bid) >= 0 && Number(row.ask) > 0 ? (Number(row.bid) + Number(row.ask)) / 2 : leg.price);
  const cand = {
    'bs-calendar': leg.thetaYr / 365,
    'bs-trading': leg.thetaYr / 252,
    extrinsic: -Math.max(0, mid - leg.intrinsic),
  };
  let best = null;
  for (const [k, v] of Object.entries(cand)) {
    if (!(v < 0)) continue;
    const d = Math.abs(Math.log(Math.abs(th) / Math.abs(v)));
    if (!best || d < best.d) best = { k, d };
  }
  return { cand, best: best ? best.k : null, ratio: best ? +(Math.abs(th) / Math.abs(cand[best.k])).toFixed(3) : null };
}

/** The convention most legs match (null when none can be read). */
export function thetaConvention(rows, ctx) {
  const votes = {};
  for (const r of rows || []) { const c = legTheta(r, ctx); if (c && c.best) votes[c.best] = (votes[c.best] || 0) + 1; }
  const top = Object.entries(votes).sort((a, b) => b[1] - a[1])[0];
  return top ? { label: top[0], votes } : null;
}

/** ½·|Γ|·sdLeft²÷|Θ|, position units (Γ per $1 × 100, Θ in $). */
export function consistency(gamma, theta, sdLeft) {
  const g = Math.abs(Number(gamma) || 0), th = Math.abs(Number(theta) || 0), sd = Number(sdLeft) || 0;
  return g > 0 && th > 0 && sd > 0 ? 0.5 * g * sd * sd / th : null;
}

/**
 * (realised move over the hours left ÷ implied move left)²: the engine's own realised
 * forecast (ATR ÷ 1.6, √time to the hours left) against the market's remaining move.
 * Needs no greeks, so no theta convention: it is move cost ÷ consistency.
 */
export function realVsImplied(atr, hoursLeft, sdLeft) {
  const a = Number(atr) || 0, sd = Number(sdLeft) || 0;
  if (!(a > 0) || !(sd > 0)) return null;
  const real = (a / ATR_PER_SD) * Math.sqrt(gammaHorizonScale(hoursLeft));
  return (real / sd) ** 2;
}

/**
 * Flat-vol Black–Scholes net greeks for a structure, position units (× 100): gamma per
 * $1, theta $ per calendar day (the bridge's own 'bs' convention), extrinsic $. σ comes
 * from the remaining implied move: sdLeft = S·σ·√T.
 */
export function modelledGreeks(legs, { spot, sdLeft, hoursToBell }) {
  const S = Number(spot), sd = Number(sdLeft);
  if (!(S > 0) || !(sd > 0) || !Array.isArray(legs) || !legs.length) return null;
  const T = yearsLeft(hoursToBell);
  const sigma = sd / (S * Math.sqrt(T));
  let gamma = 0, theta = 0, extrinsic = 0, delta = 0;
  for (const l of legs) {
    const q = Number(l.qty) || 0, K = Number(l.strike);
    if (!q || !(K > 0)) continue;
    const b = bsLeg(S, K, T, sigma, l.right);
    gamma += q * b.gamma * 100; theta += q * (b.thetaYr / 365) * 100;
    extrinsic += q * (b.price - b.intrinsic) * 100; delta += q * b.delta * 100;
  }
  // Engine sign, as the bridge sums it: q × per-contract theta, POSITIVE = the
  // structure collects decay (Jul 2026).
  return { gamma: +gamma.toFixed(4), theta: +theta.toFixed(2), extrinsic: +extrinsic.toFixed(2), delta: +delta.toFixed(2), sigma: +sigma.toFixed(4), basis: 'model' };
}

const r3 = v => (v == null || !Number.isFinite(v) ? null : +v.toFixed(3));

/**
 * What the shadow loop stores as inputs.gammaCheck.
 *   ticket: { gamma, theta, atr, hoursLeft, sdLeft, spot, hoursToBell, legRows }
 *   scan:   { legs, atr, hoursLeft, sdLeft, spot, hoursToBell } → modelled greeks
 * moveCost here is over the hours left (what the gate reads); scans' is on modelled
 * greeks, so it is kept apart from the move_cost column the ticket gate writes.
 */
export function gammaCheckOf({ gamma, theta, atr, hoursLeft, sdLeft, spot, hoursToBell, legRows, legs }) {
  let g = Number(gamma), th = Number(theta), basis = 'tws', extrinsic = null, model = null;
  if (legs && !(Number.isFinite(g) && g !== 0)) {
    model = modelledGreeks(legs, { spot, sdLeft, hoursToBell });
    if (!model) return null;
    g = model.gamma; th = model.theta; basis = 'model'; extrinsic = model.extrinsic;
  }
  const a = Number(atr) || 0;
  const moveCost = g && th && a > 0 ? 0.5 * Math.abs(g) * (a / ATR_PER_SD) ** 2 / Math.abs(th) * gammaHorizonScale(hoursLeft) : null;
  const out = {
    basis, gamma: Number.isFinite(g) ? +g.toFixed(4) : null, theta: Number.isFinite(th) ? +th.toFixed(2) : null,
    short: g < 0, moveCost: r3(moveCost), consistency: r3(consistency(g, th, sdLeft)),
    rvIv: r3(realVsImplied(a, hoursLeft, sdLeft)), hoursLeft: Number(hoursLeft) || null,
  };
  if (extrinsic != null) out.extrinsic = extrinsic;
  if (Array.isArray(legRows) && legRows.length) {
    const ctx = { spot, hoursToBell };
    out.legs = legRows.map(r => {
      const c = legTheta(r, ctx);
      return { k: Number(r.strike), r: String(r.right || '').toUpperCase(), q: r.qty ?? null,
        iv: r.iv ?? null, g: r.gamma ?? null, th: r.theta ?? null, px: r.optPrice ?? null,
        src: r.tickType ?? null, conv: c ? c.best : null };
    });
    const conv = thetaConvention(legRows, ctx);
    out.thetaConv = conv ? conv.label : null;
    const srcs = new Set(legRows.map(r => (r.tickType === 'bs' ? 'bs' : r.tickType != null ? 'tws' : null)).filter(Boolean));
    out.mixed = srcs.size > 1;
  }
  return out;
}
