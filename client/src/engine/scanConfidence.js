// ── Confidence on every scan verdict (Dec 2026) ──
//
// A scan runs the engine with no price, win or risk, and the engine leaves its
// confidence score blank without them (missingSize). So the autotrack verdicts — every
// scan result, taken or not — carried no confidence, and "does a higher score do
// better?" could only be asked of the few trades actually logged.
//
// This re-runs the engine on the scan's own inputs, sized the way a ticket is: the
// net is the entry the verdict records (the real TWS quote at the scan when there is
// one), win and risk are the structure's max profit and max loss at that net, and the
// win chance is the model's — the chance the position finishes in profit at expiry
// on the engine's own expected move (0DTE: the move left in the session; 45DTE: the
// IV to expiry). A ticket's win chance comes from TWS deltas instead, so the two can
// differ by a few points; `basis` says which one a score was built on.

import { calc0DTE } from './calc0dte.js';
import { calc45DTE } from './calc45dte.js';
import { valueAtExpiry } from './shadow.js';
import { scanCalcInputs } from './scanInputs.js';
import { edgeParts, compositeScoreOf } from './edgeScore.js';

/** Max profit and max loss per contract at this net (per share, + credit / − debit); null if unbounded. */
export function winRiskOf(legs, net) {
  if (!Array.isArray(legs) || !legs.length || !Number.isFinite(net)) return null;
  const ks = legs.map(l => l.strike);
  const hi = Math.max(...ks);
  const pnl = S => (valueAtExpiry(legs, S) + net) * 100;
  // Still moving past twice the top strike: an uncovered leg, so max profit or loss isn't defined.
  if (Math.abs(pnl(hi * 4) - pnl(hi * 2)) > 1e-6) return null;
  // Legs on two expiries (calendars, diagonals) have no single expiry payoff.
  if (new Set(legs.map(l => l.expiry).filter(Boolean)).size > 1) return null;
  const vals = [0, ...ks, hi * 2].map(pnl);
  const win = Math.max(...vals), risk = -Math.min(...vals);
  return win > 0 && risk > 0 ? { win: Math.round(win * 100) / 100, risk: Math.round(risk * 100) / 100 } : null;
}

/** P(position in profit at expiry), price ~ Normal(S, sd). */
export function popAtExpiryNormal(legs, net, S, sd) {
  if (!(S > 0) || !(sd > 0)) return null;
  const N = 600, lo = S - 6 * sd, step = 12 * sd / N;
  let p = 0, tot = 0;
  for (let i = 0; i <= N; i++) {
    const x = lo + i * step;
    if (x <= 0) continue;
    const w = Math.exp(-0.5 * ((x - S) / sd) ** 2);
    tot += w;
    if (valueAtExpiry(legs, x) + net > 0) p += w;
  }
  return tot > 0 ? p / tot : null;
}

/**
 * @param mode    '0dte' | '45dte'
 * @param item    computeScan row { underlying, result, data }
 * @param legs    shadow-shape legs the verdict records
 * @param net     entry per share the verdict records (+ credit / − debit)
 * @param strategy the structure the verdict records
 * @param dte     45DTE days to expiry
 * @param quoted  true when net is a real TWS quote
 * @returns { score, tier, ev, pop, win, risk, basis } or null
 */
export function scanConfidence({ mode, item, legs, net, strategy, dte = 45, quoted = false }) {
  const is0 = mode === '0dte';
  const result = item && item.result;
  const data = (item && item.data) || {};
  const S = parseFloat(data.price);
  if (!result || !(S > 0) || !Number.isFinite(net) || net === 0) return null;
  if (/calendar|diagonal/i.test(String(strategy || ''))) return null;   // two expiries: no single payoff
  const wr = winRiskOf(legs, net);
  if (!wr) return null;
  const sd = is0
    ? (result.pMaxLossBasis && result.pMaxLossBasis.sigma > 0 ? result.pMaxLossBasis.sigma : result.emRemaining)
    : S * (parseFloat(data.iv) || 0) / 100 * Math.sqrt(Math.max(1, dte) / 365);
  const pop = popAtExpiryNormal(legs, net, S, sd);
  if (!(pop > 0)) return null;
  const ci = {
    ...scanCalcInputs(mode, item.underlying, data),
    netCreditDebit: net, win: wr.win, risk: wr.risk, pop: Math.round(pop * 1000) / 10,
    overrideStrategy: strategy || null,
    ...(is0 ? {} : { dte: Math.max(1, Math.round(dte)) }),
  };
  const r = is0 ? calc0DTE(ci) : calc45DTE(ci);
  if (!r || r.tradeConfidence == null) return null;
  return {
    score: r.tradeConfidence, tier: r.confidenceTier || null,
    ev: Number.isFinite(r.ev) ? Math.round(r.ev) : null,
    pop: Math.round(pop * 1000) / 1000, win: wr.win, risk: wr.risk,
    basis: quoted ? 'scan-quote' : 'scan-model',
    // The priced edge score and its parts, the same as a ticket's (Dec 2026), so the
    // weighting test has autotrack's verdicts as well as logged tickets.
    composite: compositeScoreOf(r), edge: edgeParts(r),
  };
}
