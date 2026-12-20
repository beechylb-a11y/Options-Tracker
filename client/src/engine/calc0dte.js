// ================================================================
//  0DTE CALCULATION ENGINE v2
//  Merged scoring: compression + move consumed + overnight + VWAP + VIX + gamma
// ================================================================
import { STRATS_0DTE, SQRT252, REGIME_CONDS, REGIME_COMMENTARY, VIX_GAP_RATINGS, MARKET_BEHAVIOUR_0DTE, PROFIT_LOCUS, isCashSettled0, computeFrictions, EXIT_RULES } from './data.js';
import { blendCapture, stopLossFrac } from './capture.js';
import { flyBand, BAND_THIN_PCT_OF_DAY } from './flyBand.js';
import { eventRisk0DTE, nowET } from './events.js';
import { earningsRisk0DTE } from './earnings.js';
import { unitsFromLegs, roundTripCommission, DEFAULT_COMMISSION } from '../utils/commission.js';
import { deltaCrossCheck, deltaStrikePlan, strikeGrid, typedStrikeStep, parseLeg } from './deltaStrikes.js';
import { fitToListed, normListed, unlistedLegs } from './listedStrikes.js';
import { legQty } from './legQty.js';
import { rangeLeft } from './creditSide';
import { cvar95, losingRun, sizeSteps } from './sizing.js';
import { consistency as greekConsistency, realVsImplied, thetaConvention, CONSISTENCY_BAND } from './gammaCheck.js';

// Index sets over the first seven entries of STRATS_0DTE (the non-spread block
// that `base` covers), keyed on profit locus. A 'pin' needs price to stop at the
// body; a 'range' needs it to stay inside a band. Neither is what a strong
// conviction continuation day delivers, so both degrade together.
const locusIdx = (...loci) => STRATS_0DTE.slice(0, 7)
  .map((s, i) => loci.includes(PROFIT_LOCUS[s]) ? i : -1).filter(i => i >= 0);
const PIN_IDX = locusIdx('pin');
const STILL_IDX = locusIdx('pin', 'range');

// The four two-leg directional structures. Named once so the strike builder, the
// pullback buffer and the spread test cannot drift apart.
const VERTICALS = ['Bull put spread', 'Bear call spread', 'Bull call spread', 'Bear put spread'];

// +1 bull put, -1 bear call, 0 anything else. Credit verticals are directional range
// bets: they want direction on their own side and fear it on the other. (Oct 2026)
// 0DTE credit vertical floors (Oct 2026): collect at least 10% of the width, and keep
// the short at least 0.8 × the remaining SD from spot (the EM sanity check on delta strikes).
export const MIN_CREDIT_FRAC_0DTE = 0.10;
export const SHORT_MIN_EM_0DTE = 0.8;

export function creditVerticalSide(strat) {
  const s = String(strat || '');
  if (s.includes('Bull put')) return 1;
  if (s.includes('Bear call')) return -1;
  return 0;
}

function degrade(rating, levels) {
  const order = ['EXCELLENT','GOOD','MARGINAL','POOR'];
  const idx = order.indexOf(rating);
  return order[Math.min(idx + levels, 3)];
}

export function getStrategyRatings(dirScore, gapBandIdx, rmRatio, isCompressing, moveConsumed, trendPattern, bodyFar = false) {
  const isBull = dirScore > 0, isBear = dirScore < 0, isNeutral = dirScore === 0;
  const isStrong = Math.abs(dirScore) >= 2;
  const isMild = Math.abs(dirScore) === 1;
  const butterflyZone = moveConsumed > 0.60 && isCompressing;
  const spreadZone = moveConsumed < 0.60 && !isCompressing;
  // A trend day is precisely the day that consumes a lot of EM and keeps going, so
  // a flat `moveConsumed >= 0.60 -> NO TRADE` blocked the aligned vertical exactly
  // when it was most likely to be right. trendPattern was already computed upstream;
  // it just never reached this function. (Jul 2026)
  const trendDay = isStrong && trendPattern === 'continuation';
  // ── Continuation ramp (Aug 2026) ──
  // trendDay required |dirScore| >= 2, so a MILD-direction continuation day got no lift
  // at all on any vertical — a cliff at exactly 2, on a score that VWAP acceptance
  // diverging from the trend clamps back to 1. A mild continuation is a weaker version of
  // the same read, not a different one, so it gets the same lift one notch lower.
  // ONE notch, not two. Gap band 0 (cheap short-term vol) and a mild dirScore are each
  // an argument for less conviction, but stacking them landed BELOW the branch the lift
  // replaces — the un-lifted fallback is MARGINAL up to 80% move consumed — so a
  // continuation day rated WORSE than a nothing day. Take the worse reason once.
  // Strong reads outside gap band 0 are numerically unchanged.
  const contDay = trendPattern === 'continuation' && Math.abs(dirScore) >= 1;
  const contWeak = !trendDay || gapBandIdx === 0;

  // Base ratings: [Chicken, BWB, Asymmetric, Standard, IronCondor, LongCondor, IronButterfly]
  let base;
  if (butterflyZone) {
    // High move consumed + compression: butterfly structures dominate
    // Direction determines which butterfly type leads
    if (isStrong) {
      // Strong direction: BWB leads (max asymmetry), Asymmetric good, Standard poor
      base = ['MARGINAL','EXCELLENT','GOOD','MARGINAL','MARGINAL','GOOD','MARGINAL'];
    } else if (isMild) {
      // Mild direction: Asymmetric leads (moderate asymmetry), BWB good, Standard marginal
      base = ['MARGINAL','GOOD','EXCELLENT','MARGINAL','MARGINAL','EXCELLENT','GOOD'];
    } else {
      // Neutral: Standard/Iron butterfly lead (symmetric), BWB/Asymmetric marginal
      base = ['MARGINAL','MARGINAL','MARGINAL','EXCELLENT','MARGINAL','GOOD','EXCELLENT'];
    }
  } else if (rmRatio < 0.25) {
    base = ['GOOD','MARGINAL','GOOD','POOR','EXCELLENT','POOR','MARGINAL'];
  } else if (rmRatio < 0.50) {
    if (isStrong) {
      base = ['EXCELLENT','MARGINAL','MARGINAL','POOR','GOOD','POOR','MARGINAL'];
    } else {
      base = ['EXCELLENT','MARGINAL','MARGINAL','POOR','EXCELLENT','GOOD','MARGINAL'];
    }
  } else if (rmRatio < 0.75) {
    if (isStrong) {
      // Strong direction + transition zone: BWB preferred over Asymmetric
      base = ['GOOD','EXCELLENT','GOOD','MARGINAL','GOOD','GOOD','MARGINAL'];
    } else if (isMild) {
      // Mild direction: Asymmetric slightly preferred
      base = ['GOOD','GOOD','EXCELLENT','MARGINAL','GOOD','EXCELLENT','MARGINAL'];
    } else {
      // Neutral: Long Condor preferred
      base = ['MARGINAL','MARGINAL','MARGINAL','GOOD','GOOD','EXCELLENT','GOOD'];
    }
  } else if (rmRatio < 1.00) {
    if (isStrong) {
      base = ['MARGINAL','EXCELLENT','GOOD','MARGINAL','MARGINAL','MARGINAL','MARGINAL'];
    } else if (isMild) {
      base = ['MARGINAL','GOOD','EXCELLENT','GOOD','MARGINAL','GOOD','GOOD'];
    } else {
      // Neutral: Standard butterfly and Iron butterfly lead
      base = ['MARGINAL','MARGINAL','MARGINAL','EXCELLENT','MARGINAL','GOOD','EXCELLENT'];
    }
  } else if (isCompressing) {
    if (isStrong) {
      base = ['MARGINAL','EXCELLENT','GOOD','MARGINAL','MARGINAL','MARGINAL','MARGINAL'];
    } else if (isMild) {
      base = ['MARGINAL','GOOD','EXCELLENT','GOOD','MARGINAL','GOOD','GOOD'];
    } else {
      base = ['MARGINAL','MARGINAL','MARGINAL','EXCELLENT','MARGINAL','GOOD','EXCELLENT'];
    }
  } else {
    // RM >100% expanding — dangerous, only directional structures
    if (isStrong) {
      base = ['GOOD','GOOD','MARGINAL','POOR','POOR','POOR','POOR'];
    } else {
      base = ['GOOD','MARGINAL','MARGINAL','POOR','POOR','POOR','POOR'];
    }
  }

  const ratings = base.slice();
  // ── Strong conviction downgrades everything that needs price to STOP or STAY ──
  // See PROFIT_LOCUS in data.js. History: the original list was the hand-written
  // [3,4,5,6] — it degraded the symmetric fly, the iron condor, the reversed condor
  // and the iron fly, but left the BWB and asymmetric fly untouched, because the
  // matrix promoted them *because* direction was strong, "for max asymmetry". That
  // answers "price will travel" with "price will stop right here". Jul 2026 moved
  // it to every PIN, which fixed the flies — but left index 0 (Chicken condor,
  // locus 'range') alone, so on a strong bull continuation the top pick was still a
  // condor: short call ~1 EM up, on the day the engine has just said price travels.
  // The list is now every 'pin' AND every 'range', plus 5 (reversed condor, 'move',
  // kept for its existing treatment below). On a conviction day the only structures
  // that do not degrade are the directional verticals, which is the point.
  if (isStrong) {
    [...STILL_IDX, 5].forEach(i => { if (ratings[i] !== 'POOR') ratings[i] = degrade(ratings[i], 1); });
  }
  // Reversed condor (idx 5) is an EXPANSION structure — its ~2-EM-wide central loss
  // band only pays on a >1-EM move by expiry. In compression / high move-consumed a
  // move that large is unlikely, so downgrade it hard there — it should not rate
  // EXCELLENT in a pinning tape. (Jul 2026)
  if (isCompressing || moveConsumed > 0.60) ratings[5] = degrade(ratings[5], 2);

  // ── A far-body fly is not a pin (Aug 2026) ──
  // See the bodyFar computation in calc0DTE. Indices 1 and 2 are the Broken wing and
  // Asymmetric butterfly — the two structures whose body the builder is free to move.
  // When it moves the body more than 0.5 x ATR from spot the structure has stopped
  // being a pin and become a target-price bet, so it loses a notch. Selection and
  // scoring now agree on what it is.
  if (bodyFar) [1, 2].forEach(i => { ratings[i] = degrade(ratings[i], 1); });

  // Spreads: enhanced logic using move consumed and direction
  // Bull Put Spread — prefer when bullish breakout + move < 60%
  let bps;
  if (isBull && spreadZone) bps = 'EXCELLENT';
  else if (isBull && moveConsumed < 0.60) bps = (gapBandIdx>=2)?'EXCELLENT':'GOOD';
  // ── Trend-day lift, credit side (Aug 2026) ──
  // The debit verticals got this in Jul 2026 and the credit verticals did not, which is
  // backwards. A bull put's profit locus is 'range': it needs NO further travel, only for
  // the trend not to reverse. A strong continuation day is precisely that, and it was the
  // one structure hard-POOR'd on exactly those days — see the 3 Aug SPX ticket, where the
  // engine warned about exhaustion and pullback risk and then bought a structure that
  // needed more upside. Worse, the move-consumed branch fired before gapBandIdx was ever
  // consulted, so the honest argument against selling here (cheap short-term vol) never
  // got a vote. Now it does: the lift lands a notch lower in band 0, where you would be
  // selling something the market has already marked down.
  else if (isBull && contDay) bps = contWeak ? 'MARGINAL' : 'GOOD';
  else if (isBull) bps = moveConsumed > 0.80 ? 'POOR' : 'MARGINAL';
  else if (isNeutral) bps = 'MARGINAL';
  else bps = 'POOR';
  ratings.push(bps);

  // Bear Call Spread
  let bcs;
  if (isBear && spreadZone) bcs = 'EXCELLENT';
  else if (isBear && moveConsumed < 0.60) bcs = (gapBandIdx>=2)?'EXCELLENT':'GOOD';
  else if (isBear && contDay) bcs = contWeak ? 'MARGINAL' : 'GOOD';   // mirror of the bull put lift above
  else if (isBear) bcs = moveConsumed > 0.80 ? 'POOR' : 'MARGINAL';
  else if (isNeutral) bcs = 'MARGINAL';
  else bcs = 'POOR';
  ratings.push(bcs);

  // Bull Call Spread (debit)
  let bullCall;
  if (isBull && moveConsumed < 0.40 && !isCompressing) bullCall = 'EXCELLENT';
  else if (isBull && moveConsumed < 0.50) bullCall = 'GOOD';
  else if (isBull && contDay) bullCall = trendDay ? 'GOOD' : 'MARGINAL';  // continuation day — exhaustion gate lifted
  else if (isBull && moveConsumed < 0.60) bullCall = 'MARGINAL';
  else bullCall = 'POOR';
  ratings.push(bullCall);

  // Bear Put Spread (debit)
  let bearPut;
  if (isBear && moveConsumed < 0.40 && !isCompressing) bearPut = 'EXCELLENT';
  else if (isBear && moveConsumed < 0.50) bearPut = 'GOOD';
  else if (isBear && contDay) bearPut = trendDay ? 'GOOD' : 'MARGINAL';   // continuation day — exhaustion gate lifted
  else if (isBear && moveConsumed < 0.60) bearPut = 'MARGINAL';
  else bearPut = 'POOR';
  ratings.push(bearPut);

  return ratings;
}

// Assumed capture fractions (share of max profit / max risk) before any measured
// history — exported so the capture tracker can show them. (Oct 2026.)
export function assumedCapture0(s) {
  if (s === 'Standard butterfly') return { winCap: 0.28, lossCap: 0.45 };
  // Split from Standard (Aug 2026). The 1.5x far wing means the payoff does NOT
  // return to zero beyond that wing — it settles at a constant −0.5 x D — so this is
  // a mild broken-wing fly, not a symmetric one. Its losing tail is wider and
  // one-sided, so losers give back more than a standard fly's. Sits between Standard
  // (0.45) and BWB (0.50); winCap matches BWB because the same tilt is what pays.
  if (s === 'Asymmetric butterfly') return { winCap: 0.30, lossCap: 0.48 };
  if (s === 'Broken wing butterfly' || s.includes('BWB')) return { winCap: 0.30, lossCap: 0.50 };
  if (s === 'Iron butterfly') return { winCap: 0.35, lossCap: 0.55 };
  if (s.includes('Iron Condor') || s === 'Chicken condor') return { winCap: 0.50, lossCap: 0.70 };
  if (s.includes('Bull put') || s.includes('Bear call')) return { winCap: 0.55, lossCap: 0.75 }; // credit spreads
  if (s.includes('Bull call') || s.includes('Bear put')) return { winCap: 0.50, lossCap: 0.60 }; // debit spreads
  if (s.includes('Reversed') || s === 'Long Condor - Reversed') return { winCap: 0.45, lossCap: 0.55 };
  return { winCap: 0.40, lossCap: 0.60 }; // sensible default
}

// ── Gamma move cost (Oct 2026) ─────────────────────────────────────────────
// Was |Γ|·ATR ÷ |Θ|. That ratio has units of 1/points, so it scaled with the price
// of the underlying: the same condor read 0.04 on SPX and 0.40 on XSP, and the block
// at 1.20 fired on QQQ, SPY and stocks while SPX could never reach it.
//
// The scale-free version is what a typical day's move actually costs a short-gamma
// position, in days of the decay it collects: ½·|Γ|·σ² ÷ |Θ|, with σ the realised
// one-day move in points. Θ itself is ½·σ_implied²·Γ, so this reads as
// (realised move ÷ implied move)². 1.0 is breakeven: price is moving exactly as
// much as the options are paying for. ATR is a high-low range: for a random walk the
// expected range is 2·√(2/π) ≈ 1.6 standard deviations, hence the divisor.
// Checked against logged TWS greeks (Sep–Oct 2026): ½·|Γ|·(implied daily move)² ÷ |Θ|
// ran 0.2–1.7 across SPX, SPY, XSP and QQQ — the same order on every underlying,
// where the old ratio read 0.12 on the SPX fly and 1.5 on the SPY one.
export const ATR_PER_SD = 1.6;
export const MOVE_COST_BANDS = { low: 0.8, moderate: 1.25, block: 2.0 };
// ── Measured against the hours exposed (Dec 2026, accepted suggestion "gamma-ruler") ──
// ATR is a full day's range, overnight gaps included, but a 0DTE opened at 11:35 is
// only exposed to the hours left before the bell. Cost goes as σ² and σ as √t, so the
// full-day figure is scaled by hours left ÷ 6.5, capped at 1. On the latest third of
// the settled short-gamma verdicts this ruler beat the full-day ATR out of sample
// (horizon −3.32R over 13 against atr −4.89R over 30). `costDay` keeps the full-day
// figure: it is what the shadow loop records as move_cost, so the learning loop's
// "atr" and "horizon" rulers stay comparable. The block level itself is unchanged.
export const FULL_SESSION_HOURS = 6.5;
/** The ruler the live gamma block uses, by the learning loop's name for it (suggest.js). */
export const GAMMA_RULER_LIVE = 'horizon';
export function gammaHorizonScale(hours) {
  const h = Number(hours);
  return Number.isFinite(h) && h > 0 ? Math.min(1, h / FULL_SESSION_HOURS) : 1;
}
export function gammaMoveCost(gamma, theta, atr, hoursExposed = null) {
  const th = Math.abs(Number(theta) || 0), g = Number(gamma) || 0, a = Number(atr) || 0;
  if (!(th > 0) || !(a > 0) || g === 0) return null;
  const sd = a / ATR_PER_SD;
  const costDay = 0.5 * Math.abs(g) * sd * sd / th;
  const scale = gammaHorizonScale(hoursExposed);
  return { cost: costDay * scale, costDay, scale, hours: scale < 1 ? Number(hoursExposed) : null, sd, short: g < 0 };
}

// What to do when short gamma costs more than the decay pays (Oct 2026). Honest
// about what does NOT help: moving strikes or trading smaller scales gamma and
// theta together, so the ratio stays put.
export const LONG_GAMMA_STRATS = ['Bull call spread', 'Bear put spread', 'Long Condor - Reversed'];
export function gammaFixFor({ cost, sd, atr, blocked, underlying, legStrat, hours = null, odd = false }) {
  const ratio = Math.sqrt(cost);
  // Already a long-gamma structure (a debit vertical that has run to its short strike
  // reads short gamma): "switch to a debit spread" was the advice on a debit spread.
  const isLongGamma = LONG_GAMMA_STRATS.includes(legStrat);
  const more = Math.round((ratio - 1) * 100);
  const pts = v => (v >= 10 ? v.toFixed(0) : v.toFixed(2));
  return {
    cost, ratio, blocked,
    headline: isLongGamma
      ? `This ${legStrat} reads short gamma here — price is near its short strike, so it is close to its max value`
      : hours > 0
        ? `A typical move over the ${(+hours).toFixed(1)}h left costs ${cost.toFixed(1)} days of the decay this ${legStrat || 'trade'} collects`
        : `A typical day's move costs ${cost.toFixed(1)} days of the decay this ${legStrat || 'trade'} collects`,
    why: `${underlying || 'Price'} has been moving about ${pts(sd)} pts a day (ATR ${pts(atr)} ÷ ${ATR_PER_SD}), `
      + (more > 0 ? `about ${more}% more than the options are pricing` : 'about what the options are pricing')
      + (isLongGamma
        ? '. A debit spread held to the close pays its payoff at settlement and can lose no more than the debit, so this is a warning, not a block. What matters is the price: near the short strike most of the width is already in the debit.'
        : '. Short gamma loses when price moves more than the premium pays for.'),
    // Far past any realistic ratio usually means greeks that do not belong together
    // (stale, single-leg, or typed), not a market moving 10x its implied range.
    // ...or greeks whose consistency is out of band (gammaCheck.js, Dec 2026).
    suspect: cost > 6 || !!odd,
    notFixes: isLongGamma ? '' : 'Moving the short strikes further out, or trading fewer contracts, does not change this — gamma and decay shrink together, so only the dollars at stake change.',
    steps: isLongGamma ? [
      { kind: 'rebuild', text: 'Check the strikes against live price: if the long leg is now deep in the money, rebuild the spread at the money.' },
      { kind: 'wait', text: 'Or Fetch Greeks again once price is back near the long strike.' },
    ] : [
      { kind: 'switch', text: 'Switch to a structure that gains from movement (long gamma): a debit spread or a reversed condor.' },
      { kind: 'wait', text: `Wait, then Fetch Greeks again — once IV lifts or the range settles, this falls back under ${MOVE_COST_BANDS.moderate}.` },
      { kind: 'manage', text: 'If you take it anyway: smaller size, bank the first profit target, and keep the stop — a normal day is working against you.' },
    ],
  };
}

export function calc0DTE(inputs) {
  const { price, high, low, vwap5, vwap5_30, vwapRoll30, vwapRoll30Prior, vwapAccept, emaTrend,
    atr, em, atr5, atr2h, gamStrike,
    vix, vix1d, bankroll, startBR, risk, maxLoss, win, maxOpen, pop, netCreditDebit,
    emSource, straddleCall, straddlePut, straddleHaircut,
    theta, delta, gamma, hours, underlying,
    // Overnight inputs
    esOvernightHigh, esOvernightLow, esClose, priorDayClose, cashOpen, esEM,
    // True when the overnight numbers describe a session that is not the one this
    // ticket is for. Run after the close, the bridge reports the overnight that
    // preceded the session just traded — real data about the wrong night. Scoring it
    // as current is worse than not having it. (Sep 2026.)
    overnightStale,
    // Optional per-strategy realized history: { trades, winRate, avgWin, avgLoss }
    // (avgWin/avgLoss as positive dollar magnitudes per contract). When trades
    // >= EV_HISTORY_THRESHOLD, measured expectancy replaces estimates.
    // Pass either a resolved `history` object or a `historyByStrategy` map keyed
    // by strategy name (the engine indexes it by its own legStrat below).
    // wingDeltas: { lowerAbsDelta, upperAbsDelta } — |delta| of the outer wing
    // options from the live chain, for the skew-aware P(max loss) cross-check.
    history: historyInput, historyByStrategy, wingDeltas, captureByStrategy,
    // Quoted bid/ask of the WHOLE structure, from TWS or rebuilt from the per-leg
    // quotes the bridge returns. Optional: absent it the frictions gauge says so.
    comboBid, comboAsk } = inputs;

  const hasPrice = price > 0;
  const hasComp = atr5 > 0 && atr2h > 0;
  const hasGam = gamStrike > 0 && atr > 0;
  // Theta arrives signed: positive = the structure COLLECTS decay, negative = it
  // PAYS it. Both are real positions and both deserve the survivability read, so the
  // gate is on magnitude. thetaAbs is the dollars-per-day size, thetaPaid is the
  // direction. Every ratio below divides by the size; the interpretation branches on
  // the direction. Previously theta was absed twice upstream and this gate demanded
  // theta > 0, so a position paying decay was credited with decay earned. (Jul 2026.)
  const thetaAbs = Math.abs(theta);
  const thetaPaid = theta < 0;
  const hasGreeks = thetaAbs > 0 && Math.abs(delta) > 0;
  // Hours the position is exposed for, the gamma move cost's window (Dec 2026): the
  // clock's hours to the bell when the caller passes them, else the ticket's hours.
  const gammaHours = inputs.hoursToBell > 0 ? inputs.hoursToBell : (hours > 0 ? hours : null);
  const popFrac = pop / 100;
  const hasOvernight = esOvernightHigh > 0 && esOvernightLow > 0 && priorDayClose > 0;
  // Staleness is deliberately NOT folded into hasOvernight. That flag also feeds
  // totalDirConsumed and therefore move-consumed, the regime and half the scorecard —
  // hiding the overnight numbers there cost 13 setup points and 22 of Fair Value, which
  // is not what "we don't know about tonight" should mean. Only the two criteria that
  // read the overnight AS A FORECAST abstain. (Sep 2026.)
  const overnightScorable = hasOvernight && !overnightStale;

  // ── ES overnight High/Low validation (Jul 2026) ──
  // A swapped High/Low used to flow straight through the engine. It made
  // `overnightRange` NEGATIVE, which then (a) scored 5/5 on the "Overnight range"
  // criterion — a negative ratio passes every `pct < 0.30` test — and, far worse,
  // (b) SUBTRACTED from totalRangeConsumed, deflating moveConsumed, which selects
  // the regime and therefore the whole strategy matrix. A two-field data-entry slip
  // could pick the structure. Normalise by orientation so the maths is right, and
  // raise a warning so the input actually gets fixed.
  const onSwapped = esOvernightHigh > 0 && esOvernightLow > 0 && esOvernightHigh < esOvernightLow;
  const onHigh = Math.max(esOvernightHigh, esOvernightLow);
  const onLow  = Math.min(esOvernightHigh, esOvernightLow);
  const hasCashOpen = cashOpen > 0;
  const hasESEM = esEM > 0;

  // Use VWAP 5 as primary
  const vwap = vwap5;

  // ── Core derived metrics ──
  const rm = high - low;

  // ── Expected move: two rulers, named separately (Jul 2026) ──
  // One `em` used to serve two incompatible purposes, fed from three sources on
  // three different scales:
  //   emVIX / emV1D   price × vol/100 ÷ √252   = 1.0 SD of a FULL session
  //   ATM straddle    (C+P) × 0.85            = 0.68 SD of the time LEFT
  //   manual          whatever was typed
  //
  // Two errors were stacked in the straddle path. The Black-Scholes ATM identity
  // is straddle = 0.7979 × S·σ√T, so 1 SD = straddle × 1.2533 — the straddle
  // UNDERSTATES 1 SD by 20%, and the 0.85 "haircut" pushed it down to 0.68 SD.
  // Its time base also floats: at an 11:30 entry only 4.5 of 6.5 hours remain, so
  // it is already √(4.5/6.5) = 0.83× a full-day figure and keeps shrinking all
  // afternoon regardless of price. Combined: ~0.56× the VIX1D number.
  //
  // That mattered because EM is the DENOMINATOR of move-consumed. A short ruler
  // inflates it — a true 50% reads 74%, a true 60% reads 88% — pushing ordinary
  // days over the 0.60 line that opens `butterflyZone` and hard-gates every
  // vertical to NO TRADE. A units bug was biasing the engine into pin structures
  // and locking out directional ones.
  //
  //   emRemaining  how far price can still travel FROM HERE — strike placement,
  //                body displacement, breakeven bands. Market-priced.
  //   emSession    the size of the DAY's budget, stamped at the open so it does
  //                not shrink with the clock — move-consumed, regime, every
  //                "% EM" score.
  //
  // P(max loss) is deliberately untouched: it already ran on the session ruler
  // (emV1D) scaled by √(hours/5.5), which is the correct construction.
  const SD_PER_STRADDLE = 1.2533;                       // 1/√(2/π)
  const sessionFrac = Math.min(1, Math.max(0.02, (hours > 0 ? hours : 5.5) / 5.5));
  const emVIX = price > 0 ? Math.round(price * (vix / 100) / SQRT252) : 0;
  const emV1D = price > 0 ? Math.round(price * (vix1d / 100) / SQRT252) : 0;
  const emOpenRef = cashOpen > 0 ? cashOpen : price;    // stamp the session base at the open
  const emSessionModel = (emOpenRef > 0 && vix1d > 0) ? emOpenRef * (vix1d / 100) / SQRT252 : 0;
  const straddleTotal = (straddleCall > 0 && straddlePut > 0) ? straddleCall + straddlePut : 0;
  const emStraddleSD = straddleTotal > 0 ? straddleTotal * SD_PER_STRADDLE : 0;
  const emSession = (emSource === 'manual' && em > 0) ? em
    : emSessionModel > 0 ? emSessionModel
    : emStraddleSD > 0 ? emStraddleSD / Math.sqrt(sessionFrac)
    : (emVIX > 0 ? emVIX : em);
  const emRemaining = emStraddleSD > 0 ? emStraddleSD
    : (emSession > 0 ? emSession * Math.sqrt(sessionFrac) : 0);
  // Like-for-like agreement check. Put the straddle back on the SESSION ruler and
  // compare implied session vol against VIX1D. The old display compared a
  // remaining-session straddle with a full-session model and reported a pure
  // scale artefact as a 46% "disagreement".
  const emStraddleSessionVol = (emStraddleSD > 0 && price > 0)
    ? (emStraddleSD / Math.sqrt(sessionFrac)) / price * SQRT252 * 100 : null;
  const emVolGap = (emStraddleSessionVol != null && vix1d > 0)
    ? (emStraddleSessionVol - vix1d) / vix1d : null;
  const emManualGap = (emSource === 'manual' && em > 0 && emSessionModel > 0)
    ? (em - emSessionModel) / emSessionModel : null;
  const emDisagree = (emVolGap != null && Math.abs(emVolGap) > 0.15)
    || (emManualGap != null && Math.abs(emManualGap) > 0.15);
  // Old single-ruler EM — kept only so the UI can show what a score used to read.
  const emLegacy = em > 0 ? em : (emV1D > 0 ? emV1D : emVIX);
  const emScaleShift = emLegacy > 0 && emSession > 0 ? emLegacy / emSession : 1;

  const rmRatio = emSession > 0 ? rm / emSession : 0;
  const comp = hasComp ? atr5 / atr2h : null;
  const gamDist = hasGam ? Math.abs(price - gamStrike) / atr : null;
  const aboveVWAP = hasPrice && vwap > 0 && price >= vwap;
  const vwapDiff = vwap > 0 ? price - vwap : 0;
  const vwapDistPctEM = (emSession > 0 && vwap > 0) ? Math.abs(price - vwap) / emSession : 0;
  const vwapOverextended = vwapDistPctEM > 0.75;
  const vixGap = vix > 0 ? (vix1d - vix) / vix : 0;
  const gapBandIdx = vixGap < -0.10 ? 0 : vixGap <= 0.10 ? 1 : vixGap <= 0.25 ? 2 : 3;
  const vixHigh = vix > 25;
  // EM source: 'straddle' when the ATM straddle EM was fetched (em input is the
  // market-priced move), else 'vix' (annualised VIX1D/√252 model estimate).
  // The straddle is the market's own priced move (skew + events baked in) and is
  // preferred; the VIX method is the fallback when no option-data subscription.
  const emIsStraddle = emSource === 'straddle' && em > 0;
  const vixGrade = vixGap<-0.10?'Cheap short-term vol':vixGap<=0.10?'Neutral':vixGap<=0.25?'Rich short-term vol':'Extremely rich short-term vol';
  const vixImplic = vixGap<-0.10?'BWB, Asymmetric, Long Condor':vixGap<=0.10?'BWB, Asymmetric, Chicken Condor':vixGap<=0.25?'Iron Condor, Iron Butterfly, Chicken Condor':'Iron Condor, Iron Butterfly (check event risk)';
  const isCompressing = hasComp && comp < 0.50;
  const isExpanding = hasComp && comp > 0.80;

  // ═══════════════════════════════════════
  //  OVERNIGHT + MOVE CONSUMED (full model)
  // ═══════════════════════════════════════

  // Overnight directional move (signed)
  const overnightDirMove = hasOvernight ? esClose - priorDayClose : 0;
  const overnightMove = Math.abs(overnightDirMove);
  const overnightRange = hasOvernight ? Math.max(0, onHigh - onLow) : 0;
  const overnightDir = hasOvernight ? (overnightDirMove > 0 ? 'bullish' : overnightDirMove < 0 ? 'bearish' : 'flat') : 'unknown';

  // Overnight range consumed (vs ES EM if available, else vs cash EM)
  const overnightRangeEM = hasESEM ? esEM : emSession;
  const overnightRangePct = overnightRangeEM > 0 ? overnightRange / overnightRangeEM : 0;
  const overnightMovePct = overnightRangeEM > 0 ? overnightMove / overnightRangeEM : 0;

  // Cash session directional move (signed: price - open)
  const cashDirMove = (hasPrice && hasCashOpen) ? price - cashOpen : 0;
  const cashMove = Math.abs(cashDirMove);
  const cashRange = rm; // high - low

  // Gap: difference between cash open and ES pre-open (any slippage at open)
  const gapAtOpen = (hasCashOpen && esClose > 0) ? cashOpen - esClose : 0;

  // Total directional consumed: combine overnight and cash as % of their respective EMs
  // NOT cross-instrument (ES prior close vs SPX current price would be nonsensical)
  const overnightDirPct = overnightRangeEM > 0 ? overnightMove / overnightRangeEM : 0;
  const cashDirPct = emSession > 0 ? cashMove / emSession : 0;
  // Weighted blend: overnight dir + cash dir
  const totalDirConsumed = hasOvernight
    ? (overnightDirPct * 0.4 + cashDirPct * 0.6)  // cash session weighted more
    : cashDirPct;

  // Total range consumed: overnight range + cash range vs combined EM
  const combinedEM = (hasESEM ? esEM : emSession) + (emSession > 0 ? emSession : 0);
  const totalRangeConsumed = combinedEM > 0 ? (overnightRange + cashRange) / combinedEM : (emSession > 0 ? rmRatio : 0);

  // Primary move consumed metric
  const moveConsumedDir = Math.min(totalDirConsumed, 1.5);
  const moveConsumedRange = Math.min(totalRangeConsumed, 1.5);
  // Blended: 60% range + 40% directional — range matters more for premium sellers
  const moveConsumed = Math.min((moveConsumedRange * 0.6 + moveConsumedDir * 0.4), 1.5);
  const volRemaining = Math.max(0, 1 - moveConsumed);

  // ── Continuation vs Reversal detection ──
  // Continuation: overnight and cash session move in same direction
  // Reversal: overnight and cash session move in opposite directions
  const cashDir = cashDirMove > 0 ? 'bullish' : cashDirMove < 0 ? 'bearish' : 'flat';
  let trendPattern = 'unknown';
  if (overnightDir !== 'unknown' && overnightDir !== 'flat' && cashDir !== 'flat') {
    if (overnightDir === cashDir) {
      trendPattern = 'continuation'; // same direction — trend day likely
    } else {
      trendPattern = 'reversal'; // opposite — mean reversion / failed gap
    }
  } else if (overnightDir === 'flat' && cashDir === 'flat') {
    trendPattern = 'range'; // neither moved — range day
  } else if (overnightDir !== 'unknown' && cashDir === 'flat') {
    trendPattern = 'gap-and-hold'; // overnight moved, cash hasn't yet
  }

  // Trend strength score (0-10) for strategy selection
  let trendStrength = 0;
  if (trendPattern === 'continuation') {
    trendStrength = Math.min(10, Math.round(totalDirConsumed * 10));
  } else if (trendPattern === 'reversal') {
    trendStrength = -Math.min(5, Math.round(moveConsumedDir * 5)); // negative = reversal
  }

  // ── VWAP trend: rolling windows, not the anchored line (Aug 2026) ──
  //
  // WHAT WAS WRONG. The slope used to be taken on the CUMULATIVE session VWAP:
  // (vwap5 - vwap5_30) as a percentage, bucketed at fixed 0.02% / 0.08% cutoffs.
  // The rate of change of an anchored VWAP is
  //        (volume in the window / cumulative volume) x (window price - VWAP)
  // and that leading fraction collapses as the session's volume base grows: ~0.83
  // at 10:00, ~0.23 at 11:00, ~0.075 at 14:00. Price parked a steady 8 SPX points
  // above VWAP therefore read `strong` at 10:00, `mild` at 11:00 and `flat` from
  // 11:30 to the close. The criterion had quietly become a clock. Because flat
  // paid isCentred 10/10 and isSkewed 5/10, every afternoon tilted the engine
  // toward condors and flies on no evidence, and because trendDay needs
  // |dirScore| >= 2 which flat cannot reach, continuation days stopped being
  // detectable after lunch — the exact days the trend read exists to catch.
  //
  // Worse, it was barely independent: slope ~ k x (price - VWAP) means it was a
  // clock-scaled copy of vwapDistPctEM, which is scored separately. Two criteria,
  // one measurement. They are merged into one below.
  //
  // WHAT IT IS NOW. VWAP of the last 30 minutes vs VWAP of the 30 before it.
  // Neither window is anchored to the open, so the reading's distribution is
  // constant all day (measured through this engine: ~50/38/12 flat/mild/strong at
  // every hour from 11:00 to the close, against 21-46% flat for the old signal).
  // Magnitude is normalised by the expected move over the SAME 30 minutes rather
  // than by a fixed percentage of price, so it also stops meaning different things
  // at VIX 12 and VIX 30.
  //
  // HONEST LIMIT: a single 30-minute window is noise-dominated. Against a
  // random-walk null the separation is ~0.54 (0.50 = useless), and acceptance
  // below is the better of the two at ~0.57. This change removes a measurement
  // artefact; it does not manufacture edge. Validate against the trade log.
  const em30 = emSession > 0
    ? emSession * Math.sqrt(30 / 390)          // 1 SD of a 30-min move
    : (atr5 > 0 ? atr5 * 1.5 : 0);             // fallback: 5-min ATR ~ 1.6 SD, x sqrt(6)
  function calcSlope(now, prior) {
    if (!(now > 0 && prior > 0) || em30 <= 0) {
      return { strength: 'flat', direction: 'unknown', shift: 0, shiftEM: 0 };
    }
    const shift = now - prior;
    const shiftEM = shift / em30;
    const a = Math.abs(shiftEM);
    // Calibrated through this engine so the three buckets stay populated at every
    // hour: ~50% flat / 38% mild / 12% strong, constant from 11:00 to the close.
    // Tuned against REALIZED move ~0.7x the implied EM (the usual variance premium),
    // not against realized == implied, or `strong` would almost never print.
    const strength = a < 0.40 ? 'flat' : a < 0.90 ? 'mild' : 'strong';
    const direction = a < 0.40 ? 'flat' : (shift > 0 ? 'rising' : 'falling');
    return { strength, direction, shift, shiftEM };
  }
  // ── Short-term trend input (Nov 2026): the 5-minute EMA 8/21 when the bridge sends it ──
  // Tested on SPY 5-minute bars, 877 sessions (Apr 2023 – Nov 2026): the EMA at 10:00 called
  // the direction to 15:00 51.1% of the time; the 30-min VWAP windows did no better over the
  // last year. Neither knows where SPY closes, so the EMA is used for what it does have —
  // it reads from the open and never comes back empty — and the score it feeds is capped
  // at a tilt below. An EMA stack counts as a MILD slope (never strong); mixed = flat. The
  // VWAP windows remain the fallback for an old bridge or a hand-typed ticket.
  const emaOn = emaTrend === 'up' || emaTrend === 'down' || emaTrend === 'mixed';
  const slope5 = emaOn
    ? { strength: emaTrend === 'mixed' ? 'flat' : 'mild', direction: emaTrend === 'up' ? 'rising' : emaTrend === 'down' ? 'falling' : 'flat',
        shift: 0, shiftEM: null, source: 'ema' }
    : { ...calcSlope(vwapRoll30, vwapRoll30Prior), source: 'vwap' };
  const slope = slope5.strength;
  const slopeDirection = slope5.direction;

  // ── VWAP acceptance ──
  // Share of the last 12 bars (1 hour) that CLOSED above the session VWAP.
  // -1 / undefined = unavailable (an old bridge build, or a manual entry).
  // Aggregating the sign of twelve bars is markedly steadier than the magnitude
  // of one window shift, and it separates "flat because buyers and sellers are
  // balanced" (accept ~0.5) from "flat because the anchored line has gone inert
  // while price sits on one side" (accept ~0 or ~1) — a distinction no slope can
  // make, and the one the old signal was silently losing every afternoon.
  const hasAccept = typeof vwapAccept === 'number' && vwapAccept >= 0;
  const acceptLabel = !hasAccept ? 'n/a'
    : vwapAccept >= 0.80 ? 'bulls hold'
    : vwapAccept <= 0.20 ? 'bears hold'
    : vwapAccept >= 0.35 && vwapAccept <= 0.65 ? 'balanced'
    : vwapAccept > 0.5 ? 'bull lean' : 'bear lean';

  // Confirmation is now a genuine second opinion: the direction the average price
  // is travelling (slope) against the side price keeps closing on (acceptance).
  // Previously this compared the 5-min series with a literal copy of itself, so
  // `diverges` was unreachable dead code and `confirmed` was always true.
  const slopeDirectional = slope5.direction === 'rising' || slope5.direction === 'falling';
  const confirmed = slopeDirectional && hasAccept
    && ((slope5.direction === 'rising' && vwapAccept >= 0.65)
      || (slope5.direction === 'falling' && vwapAccept <= 0.35));
  const diverges = slopeDirectional && hasAccept
    && ((slope5.direction === 'rising' && vwapAccept <= 0.35)
      || (slope5.direction === 'falling' && vwapAccept >= 0.65));

  // ── Direction score ──
  let dirScore;
  if (!hasPrice || vwap <= 0) dirScore = 0;
  else if (aboveVWAP && slope === 'strong') dirScore = 2;
  else if (aboveVWAP && slope === 'mild') dirScore = 1;
  else if (!aboveVWAP && slope === 'strong') dirScore = -2;
  else if (!aboveVWAP && slope === 'mild') dirScore = -1;
  else dirScore = aboveVWAP ? 1 : (hasPrice ? -1 : 0);

  // Acceptance adjusts conviction (was: the self-comparing "15m confirmation").
  if (diverges && Math.abs(dirScore) >= 2) dirScore = dirScore > 0 ? 1 : -1;
  else if (confirmed && Math.abs(dirScore) === 1) dirScore = dirScore > 0 ? 2 : -2;
  // A flat slope with near-total one-sided acceptance is directional control, not
  // indecision: price is being held on one side of VWAP for a full hour. Without
  // this, a flat slope pinned |dirScore| at 1 via the fallback above, so trendDay
  // (|dirScore| >= 2) was unreachable on exactly those days. Gated hard at 0.90 /
  // 0.10 so it only fires on genuinely one-sided hours.
  else if (slope === 'flat' && hasAccept && Math.abs(dirScore) === 1) {
    if (aboveVWAP && vwapAccept >= 0.90) dirScore = 2;
    else if (!aboveVWAP && vwapAccept <= 0.10) dirScore = -2;
  }

  // Overnight alignment boost
  if (hasOvernight) {
    if (overnightDir === 'bullish' && dirScore >= 1) dirScore = Math.min(2, dirScore);
    if (overnightDir === 'bearish' && dirScore <= -1) dirScore = Math.max(-2, dirScore);
    // Overnight diverges from cash session
    if (overnightDir === 'bullish' && dirScore <= -1) dirScore = Math.max(-1, dirScore + 1);
    if (overnightDir === 'bearish' && dirScore >= 1) dirScore = Math.min(1, dirScore - 1);
  }

  // ── Tilt, not a switch (Nov 2026) ──
  // No intraday trend read tested predicts the move to 15:00 (VWAP slope, acceptance,
  // first hour, 5-min EMA: 46–52% over the samples), so on its own intraday evidence the
  // direction score stops at ±1 — a lean. ±2 (strong, trend-day structures) needs the
  // overnight move to agree as well as the short-term trend.
  const dSign = Math.sign(dirScore);
  const trendAgrees = dSign > 0 ? slopeDirection === 'rising' : dSign < 0 ? slopeDirection === 'falling' : false;
  const overnightAgrees = (overnightDir === 'bullish' && dSign > 0) || (overnightDir === 'bearish' && dSign < 0);
  const dirCapped = Math.abs(dirScore) >= 2 && !(trendAgrees && overnightAgrees);
  if (dirCapped) dirScore = dSign;

  const overextendedWarning = vwapOverextended && Math.abs(dirScore) >= 2;
  const dirLabel = dirScore>=2?'Strong bullish':dirScore===1?'Mild bullish':dirScore===0?'Neutral':dirScore===-1?'Mild bearish':'Strong bearish';

  // ── Regime ──
  let regime;
  if (moveConsumed > 0.80 && isCompressing) regime = 'Volatility exhausted + compression';
  else if (moveConsumed > 0.60 && isCompressing) regime = 'High move consumed + compression';
  else if (rmRatio < 0.25) regime = 'RM < 25%';
  else if (rmRatio < 0.50) regime = 'RM 25-50%';
  else if (rmRatio < 0.75) regime = 'RM 50-75%';
  else if (rmRatio < 1.00) regime = 'RM 75-100%';
  else regime = isCompressing ? 'RM >100% compress' : 'RM >100% expand';

  if (gamDist !== null && gamDist < 0.25 && comp < 0.35 && rmRatio >= 0.75) regime = 'RM 75-100%';

  const regimeConds = REGIME_CONDS[regime] || `Move consumed ${(moveConsumed*100).toFixed(0)}% — ${isCompressing ? 'compressing' : 'expanding'}`;
  const regimeCommentary = REGIME_COMMENTARY[regime] || (moveConsumed > 0.60 && isCompressing
    ? 'Butterfly zone: most expected move consumed with compression developing. Pin and decay favoured.'
    : moveConsumed < 0.40 && !isCompressing
    ? 'Spread zone: volatility budget remaining with expansion. Directional credit spreads if direction clear.'
    : 'Transition zone: assess compression and direction before committing.');

  // ── Strike engine (with directional gamma) ──
  // Wing base distance = 1 SD of the move still available FROM HERE, floored by
  // the model's own remaining-session estimate so a suspiciously cheap straddle
  // cannot produce dangerously tight wings.
  // Was: Math.max(em, emV1D) — a remaining-session straddle floored by a
  // FULL-session VIX1D number, i.e. two different rulers in one comparison. The
  // floor therefore bound on essentially every ticket: wings were placed on the
  // model while every "% EM" score divided by the straddle. Both sides of this
  // max() are now remaining-session quantities.
  let baseDistance;
  if (price <= 0) baseDistance = 0;
  else baseDistance = Math.max(emRemaining, emSession * Math.sqrt(sessionFrac));
  let distMult = 1.0;
  if (hasComp) { if (comp < 0.50) distMult = 0.8; else if (comp > 0.80) distMult = 1.25; }
  let D = baseDistance * distMult;
  // Shared with the delta plan and the panel (Oct 2026): stocks round to a strike
  // that exists ($5 above $25) rather than $0.50, until the listed chain refines it.
  const roundTo = strikeGrid(underlying, price);
  if (D > 0 && D < roundTo * 2) D = roundTo * 2;
  const R = n => roundTo > 0 ? Math.round(n / roundTo) * roundTo : Math.round(n * 2) / 2;
  const leg = (label, strike) => ({ label, strike: R(strike) });

  // ── Reversal-aware skew direction (hoisted — the body needs it) ──
  // Directionally-skewed structures (BWB, Chicken condor, Asymmetric/Standard fly)
  // place their body / wide side toward the EXPECTED move. On a CONTINUATION setup
  // that's the trend direction (dirScore). On a REVERSAL setup the move is expected
  // to fade and turn, so we FLIP: skew against the raw trend.
  // skewBull >= 0 → skew to the upside (call-side); < 0 → downside (put-side).
  const skewBull = trendPattern === 'reversal' ? -dirScore : dirScore;
  const skewUp = skewBull >= 0;

  // ── Body displacement on strong conviction (Jul 2026) ──
  // A pin structure used to plant its body at spot even on a Strong read — it
  // expressed "price will travel" as "price will stop right here", and only landed
  // off spot by luck, when a gamma strike happened to sit in the right place.
  // Displace the body toward the projected close by 0.40 × emRemaining whenever
  // conviction is Strong. Gamma still wins when a gamma strike is within reach.
  const bodyShift = (Math.abs(skewBull) >= 2 && emRemaining > 0)
    ? Math.sign(skewBull) * 0.40 * emRemaining : 0;

  // Gamma strike: use directionally. Bullish → look at gamma above price. Bearish → below.
  let gs = price + bodyShift;
  if (price > 0 && D > 0) {
    if (hasGam && gamStrike > 0) {
      const gamDelta = gamStrike - price;
      const maxMove = D * 0.8;
      // Directional gamma: if bullish and gamma is above, use it. If bearish and gamma below, use it.
      const dirAligned = (dirScore >= 1 && gamDelta > 0) || (dirScore <= -1 && gamDelta < 0) || dirScore === 0;
      if (dirAligned) {
        if (Math.abs(gamDelta) <= maxMove) gs = gamStrike;
        else gs = price + Math.sign(gamDelta) * maxMove;
      }
    }
    gs = R(gs);
  }

  // ── Where the fly BODY will actually land (Aug 2026) ──
  // One definition, two consumers. Selection read PROFIT_LOCUS, a name-keyed table that
  // calls every BWB and asymmetric fly a 'pin' whatever the strike builder does with it.
  // Scoring never believed that — it derived its own flag from the built body distance —
  // and the two disagreed. A fly whose body lands far from spot was rated EXCELLENT by
  // the butterfly branch and then scored as a directional structure, losing both the
  // compression and the move-consumed criteria: 25 of the 30 points that selected it.
  // The geometry is right and the table is wrong. A body more than 0.5 x ATR from spot
  // is a bet on a TARGET PRICE, not on price stopping where it already is. Computed
  // once, here, from the body the builder will actually use; read by the rating pass
  // below and by the scorecard further down.
  const bodyNearThresh = atr > 0 ? 0.5 * atr : roundTo * 2;
  const bodyFar = price > 0 && D > 0 && Math.abs(price - gs) > bodyNearThresh;

  // ── Strategy ratings ──
  const ratings = getStrategyRatings(dirScore, gapBandIdx, rmRatio, isCompressing, moveConsumed, trendPattern, bodyFar);
  const sorted = STRATS_0DTE.map((s, i) => ({ name: s, rating: ratings[i], idx: i }));
  const order = { EXCELLENT: 0, GOOD: 1, MARGINAL: 2, 'POOR': 3 };
  sorted.sort((a, b) => order[a.rating] - order[b.rating] || a.idx - b.idx);
  // ── Tiebreak (Jul 2026): when ≥2 structures share the TOP rating, the old code
  // took the first-listed (array order) — an arbitrary, containment-biased coin-flip
  // that decided ~59% of picks. Break it by DIRECTION-COHERENCE instead: a containment
  // structure (fly/condor/credit) is penalised in a strong directional regime; a MOVE
  // structure (reversed condor / debit directional) when direction is absent — so the
  // tie resolves toward the structure whose nature fits the read. Ties on coherence
  // fall back to array order. Uses the non-circular direction slice of Trade Confidence.
  const _skewedFly = s => s === 'Broken wing butterfly' || s === 'Asymmetric butterfly';
  const _reversal = trendPattern === 'reversal';
  const _isReversedCondor = s => s === 'Long Condor - Reversed';
  const _isDebitDir = s => s === 'Bull call spread' || s === 'Bear put spread';
  const dirCoherence = (s) => {
    // Credit vertical (Oct 2026): a bull put / bear call is a DIRECTIONAL range bet —
    // it needs price not to come back, so a strong read on its own side is what it
    // wants, not a conflict. It used to fall through to the containment branch below
    // and took 0.50 on exactly the trend days its ladder rates it EXCELLENT. Aligned:
    // 1.0 when short-dated vol is rich enough to sell (gap band 2-3), 0.90 otherwise so
    // the debit vertical still wins a tie in cheap vol. Opposed: the full penalty.
    const cvSide = creditVerticalSide(s);
    if (cvSide !== 0) {
      if (dirScore === 0) return 0.85;
      if (Math.sign(dirScore) === cvSide) return gapBandIdx >= 2 ? 1.0 : 0.90;
      return 0.50;
    }
    const ad = Math.abs(dirScore);
    // Reversed condor is a MAGNITUDE play — its ~2-EM-wide central loss band only pays
    // if price travels >1 EM by expiry. It needs ROOM (expansion / low move-consumed),
    // NOT a direction. Punish it in compression / high move-consumed where that move is
    // unlikely, so it can't win a tie against a fly in a pinning tape. (Jul 2026 — was
    // lumped with directional spreads at coherence 1.0 whenever dirScore ≠ 0.)
    if (_isReversedCondor(s)) {
      if (moveConsumed > 0.60 || isCompressing) return 0.45;
      if (isExpanding) return 1.0;
      return 0.72;
    }
    // Debit directional spread: genuinely wants a directional move — fine when present.
    if (_isDebitDir(s)) return dirScore === 0 ? 0.60 : 1.0;
    // Everything else is a containment structure: fears strong conviction unless a
    // skewed fly's skew already fades that direction (reversal setup).
    if (ad >= 2) return (_skewedFly(s) && _reversal) ? 0.70 : 0.50;
    if (ad === 1) return (_skewedFly(s) && _reversal) ? 0.92 : 0.85;
    return 1.0;
  };
  const tradeable = sorted.filter(s => s.rating === 'EXCELLENT' || s.rating === 'GOOD');
  let best = null, runnerUp = null, tiebreakApplied = false;
  if (tradeable.length) {
    const topTied = tradeable.filter(s => s.rating === tradeable[0].rating);
    const ranked = topTied.slice().sort((a, b) => dirCoherence(b.name) - dirCoherence(a.name) || a.idx - b.idx);
    best = ranked[0];
    if (ranked.length > 1) {
      runnerUp = { name: ranked[1].name, rating: ranked[1].rating };
      tiebreakApplied = ranked[0].name !== topTied[0].name; // coherence changed the array-order pick
    }
  }
  // ── A centred fly is built as an iron fly (Nov 2026) ──
  // The standard fly and the iron fly are the same payoff and rate the same in every
  // cell of the table, and as containment structures they score the same coherence —
  // so every tie fell to list order and the iron fly was never picked. The difference
  // is the fill: a call fly carries an in-the-money lower call (a put fly, an ITM upper
  // put), and ITM 0DTE options quote the widest markets. With the body at the money an
  // iron fly is all ATM/OTM options — the tightest on the board — and it can be closed
  // as one credit combo. So when the fly is centred (body within a quarter of the wing,
  // or one strike, of spot) and the two share the top rating, build the iron fly. A
  // body moved off spot by conviction or a gamma strike keeps the call/put fly: there
  // the iron fly's short on the far side would itself be in the money.
  const flyCentred = price > 0 && D > 0 && Math.abs(price - gs) <= Math.max(roundTo, 0.25 * D);
  let flyForm = null;
  if (best && best.name === 'Standard butterfly' && flyCentred) {
    const iron = sorted.find(s => s.name === 'Iron butterfly');
    if (iron && iron.rating === best.rating) {
      runnerUp = { name: 'Standard butterfly', rating: best.rating };
      best = iron;
      tiebreakApplied = false;
      flyForm = 'iron';
    }
  }
  const bestStrat = best ? best.name : 'No suitable structure';
  const bestRating = best ? best.rating : 'POOR';

  // Override: if caller specifies a strategy, use that for legs
  const overrideStrategy = inputs.overrideStrategy || null;
  const legStrat = overrideStrategy || bestStrat;


  // ── Vertical widths run on the REMAINING session, not the full one (Jul 2026) ──
  // emVIX / emV1D are 1 SD of a FULL session. Every other builder sizes off D,
  // which runs on emRemaining — the verticals were the one place the EM split did
  // not reach. At an 11:30 entry a full-session ruler is ~1.2x too wide: credit
  // spreads got short strikes so far OTM they collected almost no premium (3 pt on
  // a 70 pt width), and debit spreads got a short leg the day could not reach.
  // Same √(hours/5.5) scaling that produces emRemaining.
  const remScale = Math.sqrt(sessionFrac);
  const dVixRem = emVIX > 0 ? Math.max(emVIX * remScale, roundTo * 2) : D;
  const dV1dRem = emV1D > 0 ? Math.max(emV1D * remScale, roundTo * 2) : D;

  // ── Credit verticals: IVX anchor and a fixed width (Oct 2026) ──
  // tastylive's 3-year 0DTE SPX study ("We Tested Every Strike Distance", Mar 2026)
  // sold one $20-wide put spread a day at 10:00 ET with the short at ATM, ½ / 1 × the
  // VIX1D expected move, ½ / 1 × the VIX EM, or the IVX EM. The IVX (the 0DTE straddle
  // and near strangle, × 0.85 — tastytrade's brown bar) and ½ VIX1D anchors paid best;
  // a full VIX1D EM was "likely too far"; the VIX EM collected ~$13–15 a trade. Their
  // EMs are price × vol ÷ √365 (a 24h day). This engine's credit verticals sat at a full
  // VIX EM on the √252 ruler — past the study's farthest anchor — and were as wide as
  // that distance (60–80 SPX points), so a 1-lot risked several thousand dollars for a
  // credit of 1–3% of the width. Our own modelled replay (Jan 2024 – Oct 2026, 694
  // sessions; tools/odte-spread-bt.js) agreed on both counts.
  //   ivxEM      0.85 × the ATM straddle when the bridge has one; else 0.63 × the
  //              √365 VIX1D EM (the ratio read on the show at 10:00 ET), time-scaled.
  //   creditW    ~0.3% of spot on the strike grid: $20 SPX, $2 XSP / SPY / QQQ, $1 IWM.
  const SQRT365 = Math.sqrt(365);
  // Time scaling for the VIX1D-based anchors (Nov 2026): tastylive's measured 16Δ range
  // curve, relative to the study's 10:00 entry — it shrinks faster than √(hours left)
  // (−14% after the first hour, half by 13:00; √time says −8% and −32%).
  const tScale = Math.min(1.07, rangeLeft(6.5 - (hours > 0 ? hours : 6)) / rangeLeft(0.5));
  const em365V1D = price > 0 && vix1d > 0 ? price * vix1d / 100 / SQRT365 : 0;
  const em365VIX = price > 0 && vix > 0 ? price * vix / 100 / SQRT365 : 0;
  const ivxEM = straddleTotal > 0 ? 0.85 * straddleTotal
    : em365V1D > 0 ? 0.63 * em365V1D * tScale
    : dVixRem * 0.55;
  const gridStep = roundTo > 0 ? roundTo : 0.5;
  const creditW = Math.max(gridStep, Math.round(price * 0.003 / gridStep) * gridStep);
  // ── 0DTE bull put spreads: short at the VIX1D EM, hold to expiry (Dec 2026) ──
  // Accepted suggestion "learn-grid-put": picked from the learn grid's 9 anchor × exit
  // combinations on the earlier 54 sessions; on the latest 28 it made +2.38R against
  // +0.30R for the old default (IVX EM, close at 25%). Modelled marks on the real path.
  // The VIX1D EM is the same √365 figure, time-scaled, as the "VIX1D EM" strike choice.
  // Bear call spreads keep the IVX EM (accepted "keep"). Without VIX1D, the IVX EM.
  const putAtV1D = em365V1D > 0;

  // ── Pullback buffer on 0DTE verticals (Aug 2026) ──
  // A debit vertical put its long leg at spot, so its cliff was zero points away: one tick
  // of pullback and the structure is OTM and bleeding the whole debit. On a day the engine
  // has itself flagged as overextended that is the wrong place to stand — it is what made
  // the 3 Aug SPX ticket read "pullback risk" in its warnings and then place every strike
  // above spot. Slide the WHOLE structure against the trade direction, so the WIDTH is
  // unchanged. Ramp: nothing until 40% of the expected move is consumed, then linear to
  // 0.40 × EM remaining by 100% — a day that has not moved yet has nothing to give back.
  // 45DTE deliberately does not get this: there the move has weeks to arrive.
  //
  // CAP (Aug 2026, second pass). The ramp above is measured in EM, but the two structures
  // it feeds have DIFFERENT widths in EM: a credit vertical is dRem wide, a debit vertical
  // only 0.5 × dRem. Uncapped, the full ramp slid the debit spread 0.80 × its own width —
  // long leg 86% of the way through the structure, debit ≈ the full width, max profit
  // ≈ nothing (reward/risk fell from ~1.1 to ~0.13). Cap the slide at PULLBACK_CAP of the
  // structure's OWN width so both sides get the same proportional room. The credit pair is
  // already at exactly 0.40 × width, so this changes nothing there; it binds on the debit
  // pair whenever move-consumed exceeds ~70%.
  //
  // Max loss is NOT invariant under the slide and the note no longer claims it is:
  //   debit vertical  — max loss IS the debit; an ITM long leg raises it and cuts max profit.
  //   credit vertical — max loss is width − credit; a further-OTM short collects less, so it
  //                     rises slightly (~10% on a typical ticket, vs ~2× on the debit side).
  // What is bought is a lower breakeven and a smaller P(max loss); what is paid is premium.
  const PULLBACK_CAP = 0.40;   // of the structure's own width
  const pullbackFrac = 0.40 * Math.max(0, Math.min(1, (moveConsumed - 0.40) / 0.60));
  // ── Debit verticals at the credit width (Dec 2026) ──
  // Bull call / bear put spreads were 0.5 × EM remaining wide (VIX ruler), so a 1-lot SPX
  // spread risked $3,000+ on a wide day. They now use the credit spreads' fixed width,
  // creditW ($20 SPX, $2 XSP/SPY/QQQ, $1 IWM), with the long at the money, slid in the
  // money by the pullback buffer — capped at PULLBACK_CAP of that width (8 SPX points).
  // The six-year 0DTE replay (tools/theta-debit-backtest.mjs, 611k trades): an ATM long at
  // the credit width ('atm_fix') kept the engine's return and cut the worst SPX day from
  // about −$3,750 to −$1,100 a contract; moving the long out of the money to the IVX EM
  // (the credit-spread logic) was the worst placement on every symbol but SPX.
  const isDebitVertical = legStrat === 'Bull call spread' || legStrat === 'Bear put spread';
  // Credit pair: the buffer pushes the short out, a fraction of the IVX EM (≤ 0.40).
  // Debit pair: the buffer slides the long in, in POINTS, capped at 0.40 × creditW.
  const vBufFrac = pullbackFrac;
  const debitBuf = Math.min(dVixRem * pullbackFrac, PULLBACK_CAP * creditW);
  // The debit long's strike: spot slid `shift` toward the money, on the grid — but never
  // further in than the cap (on SPX's $5 grid 8 points would round to 10, half the width).
  const debitLong = shift => {
    const dir = legStrat === 'Bull call spread' ? 1 : -1;
    let lo = R(price - dir * shift);
    if (dir * (price - lo) > PULLBACK_CAP * creditW + 1e-9) lo += dir * (roundTo > 0 ? roundTo : 0.5);
    return lo;
  };

  // The card's plain-words line for a debit vertical: what it is and where the long sits.
  const debitNote = arr => {
    const lg = (arr || []).find(l => /long/i.test(l.label || ''));
    const sh = (arr || []).find(l => /short/i.test(l.label || ''));
    if (!lg || !sh || !(price > 0)) return '';
    const isCall = legStrat === 'Bull call spread', nm = isCall ? 'call' : 'put';
    const itm = isCall ? price - lg.strike : lg.strike - price;
    const w = Math.abs(sh.strike - lg.strike);
    const fmt = x => (Math.abs(x) < 10 ? Math.abs(x).toFixed(Math.abs(x) % 1 ? 2 : 0) : Math.abs(x).toFixed(0));
    const where = Math.abs(itm) < 1e-9 ? `long ${nm} at the money`
      : itm > 0 ? `long ${nm} ${fmt(itm)} in the money` : `long ${nm} ${fmt(itm)} out of the money`;
    let txt = `Debit spread, ${where}, ${fmt(w)} wide (the credit-spread width).`;
    if (debitBuf > 0) {
      const capped = dVixRem * pullbackFrac > PULLBACK_CAP * creditW + 1e-9;
      txt += ` Set toward the money by the pullback buffer — ${(moveConsumed * 100).toFixed(0)}% of the expected move already used`
        + `${capped ? `; the slide is capped at ${(PULLBACK_CAP * 100).toFixed(0)}% of the width` : ''}.`;
    }
    if (itm > 0) txt += ' The in-the-money long raises the debit, which is the max loss, and cuts max profit by the same amount.';
    return txt;
  };
  let legs = [];
  let skewNote = '';
  if (price > 0 && D > 0) {
    const p = price;
    // Human-readable note on WHY the structure skewed the way it did.
    if (['Broken wing butterfly','Chicken condor','Asymmetric butterfly','Standard butterfly'].includes(legStrat) && dirScore !== 0) {
      const side = skewUp ? 'upside' : 'downside';
      skewNote = trendPattern === 'reversal'
        ? `Skewed ${side} — reversal setup, flipped against ${dirScore<0?'down':'up'}trend`
        : `Skewed ${side} — ${trendPattern === 'continuation' ? 'continuation with' : 'aligned with'} ${dirScore<0?'down':'up'}trend`;
      if (bodyShift !== 0) skewNote += `; body displaced ${bodyShift>0?'+':''}${bodyShift.toFixed(0)} pt (0.40 × EM remaining) — strong conviction`;
    }
    if (legStrat === 'Iron butterfly') {
      // Built on gs, not raw spot (Aug 2026). It was the one pin structure centred on
      // spot while every other one centred on the gamma strike with the conviction
      // displacement. An iron fly is a short straddle: its whole value is an opinion
      // about WHERE price stops, so it of all structures should be built where the
      // rest of the engine thinks that is. In the neutral butterfly zone — the only
      // place this structure rates EXCELLENT — dirScore is 0 and gs is just the gamma
      // strike, so in practice this means selling the straddle where dealers are
      // pinned rather than wherever the last print happened to land. It also picks up
      // the conviction shift when one is taken on a directional tape (bodyShift is
      // non-zero from |dirScore| >= 2), which is the same displacement the standard
      // and broken-wing flies already get. Same body, same reasoning, all four.
      legs = [leg('Long put (wing)', gs-D), leg('Short put (body)', gs), leg('Short call (body)', gs), leg('Long call (wing)', gs+D)];
    } else if (legStrat === 'Standard butterfly') {
      legs = skewUp
        ? [leg('Long call (lower)', gs-D), leg('Short call x2 (mid)', gs), leg('Long call (upper)', gs+D)]
        : [leg('Long put (upper)', gs+D), leg('Short put x2 (mid)', gs), leg('Long put (lower)', gs-D)];
    } else if (legStrat === 'Broken wing butterfly') {
      const nearW = D, farW = Math.round(D * 1.75 / roundTo) * roundTo;
      legs = skewUp
        ? [leg('Long call (lower)', gs-nearW), leg('Short call x2 (body)', gs), leg(`Long call (broken ${farW.toFixed(0)}pt)`, gs+farW)]
        : [leg('Long put (upper)', gs+nearW), leg('Short put x2 (body)', gs), leg(`Long put (broken ${farW.toFixed(0)}pt)`, gs-farW)];
    } else if (legStrat === 'Asymmetric butterfly') {
      legs = skewUp
        ? [leg('Long call (lower)', gs-D), leg('Short call x2 (body)', gs), leg('Long call (1.5x upper)', gs+D*1.5)]
        : [leg('Long put (upper)', gs+D), leg('Short put x2 (body)', gs), leg('Long put (1.5x lower)', gs-D*1.5)];
    } else if (legStrat === 'Iron Condor - Normal') {
      // One wing width both sides, off the rounded shorts, so TWS reads it as an iron
      // condor (unequal wings list as a custom combo). (Oct 2026.)
      const sp = R(p - D), sc = R(p + D), w = Math.max(roundTo || 0.5, R(D));
      legs = [{ label: 'Long put', strike: sp - w }, { label: 'Short put', strike: sp }, { label: 'Short call', strike: sc }, { label: 'Long call', strike: sc + w }];
    } else if (legStrat === 'Long Condor - Reversed') {
      // Reversed iron condor: sell outer wings, buy inner strikes
      // Profits from large move — debit structure
      legs = [leg('Short put', p-2*D), leg('Long put', p-D), leg('Long call', p+D), leg('Short call', p+2*D)];
    } else if (legStrat === 'Chicken condor') {
      const tightW = D, wideW = D * 1.5;
      legs = skewUp
        ? [leg('Long put', p-wideW-D), leg('Short put', p-wideW), leg('Short call', p+tightW), leg('Long call', p+tightW+D)]
        : [leg('Long put', p-tightW-D), leg('Short put', p-tightW), leg('Short call', p+wideW), leg('Long call', p+wideW+D)];
    } else if (legStrat === 'Bull put spread' || legStrat === 'Bear call spread') {
      // Short at the side's default anchor (plus the pullback buffer, which pushes it
      // further out), long a fixed creditW beyond it. The other anchors are strike
      // choices below. Bear calls: the IVX EM. Bull puts: the VIX1D EM (Dec 2026).
      const isPut = legStrat === 'Bull put spread', dir = isPut ? -1 : 1, nm = isPut ? 'put' : 'call';
      const anchorDist = isPut && putAtV1D ? em365V1D * tScale : ivxEM;
      const sh = R(p + dir * (anchorDist + ivxEM * vBufFrac));
      legs = [{ label: `Short ${nm}`, strike: sh }, { label: `Long ${nm}`, strike: sh + dir * creditW }];
    } else if (isDebitVertical) {
      // Long at the money less the buffer; short a fixed creditW toward the trade.
      const isCall = legStrat === 'Bull call spread', nm = isCall ? 'call' : 'put', dir = isCall ? 1 : -1;
      const lo = debitLong(debitBuf);
      legs = [{ label: `Long ${nm}`, strike: lo }, { label: `Short ${nm}`, strike: lo + dir * creditW }];
    }
    if (isDebitVertical) {
      skewNote = debitNote(legs);
    } else if (VERTICALS.includes(legStrat) && vBufFrac > 0) {
      const bufSide = legStrat === 'Bull put spread' ? 'below' : 'above';
      skewNote = `Short strike pushed ${(vBufFrac * 100).toFixed(0)}% of the IVX EM further ${bufSide} spot — `
        + `${(moveConsumed * 100).toFixed(0)}% of the expected move already consumed. Width stays ${creditW}; the credit is smaller.`;
    }
  }
  // ── Max-profit strike may not cross spot (Aug 2026) ──
  //
  // A debit vertical earns its maximum at the SHORT strike and everywhere beyond it.
  // Slide the structure toward the money far enough and that strike passes through
  // spot, at which point the trade sits at max profit the moment it is opened: nothing
  // left to win, debit ≈ the whole width, a bond with downside. The 40% variant cap
  // below makes that unreachable arithmetically, but only BEFORE rounding — R() can
  // still drop the short strike onto or through spot on a coarse grid (SPX rounds to 5).
  // So enforce it as a property of the built legs rather than trusting the arithmetic.
  //
  // Applied to the engine's own legs and to every variant, but deliberately NOT to
  // hand-typed overrides further down: those are explicit intent, and silently moving
  // a strike someone typed is worse than letting the price-vs-structure check flag it.
  // Credit verticals are untouched — they collect maximum when price stays AWAY from
  // the strikes, so crossing spot gains nothing and their OTM logic already governs it.
  const clampMaxProfitStrike = (arr) => {
    const isDebitVert = legStrat === 'Bull call spread' || legStrat === 'Bear put spread';
    if (!isDebitVert || !Array.isArray(arr) || arr.length < 2 || price <= 0) return arr;
    const isCallSide = legStrat === 'Bull call spread';
    const step = roundTo || 1;
    return arr.map(l => {
      if (!/short/i.test(l.label || '')) return l;
      // Bull call: short call must stay ABOVE spot. Bear put: short put BELOW it.
      const floor = isCallSide ? R(price + step) : R(price - step);
      const bad = isCallSide ? l.strike < floor : l.strike > floor;
      return bad ? { ...l, strike: floor, clamped: true } : l;
    });
  };
  legs = clampMaxProfitStrike(legs);

  // ── ITM-shifted vertical variants (Aug 2026) ──
  //
  // The engine's own vertical sits with its breakeven OUTSIDE the money: a bull call
  // long leg starts at spot, so BE = spot + debit and the day has to move before the
  // trade is worth anything. These variants slide the WHOLE structure toward the money
  // by a full EM remaining — dV1dRem for the VIX1D variant, dVixRem for the VIX one —
  // which drags BE down through spot and raises P(profit).
  //
  // Width is untouched: both legs move by the same shift, so the structure keeps its
  // shape and only its position changes. The pullback ramp is NOT applied here — a
  // variant is an explicit position choice, and stacking the two would double-count
  // the same idea and land somewhere neither rule intended.
  //
  // WHAT THIS COSTS, stated plainly because the ticket cannot price it. A debit
  // vertical whose long leg is driven ITM pays for that in intrinsic value: the debit
  // (= max loss) rises toward the full width and max profit falls by the same amount.
  // Shifting a 0.5×EM-wide debit spread by a FULL EM puts the long leg two widths ITM,
  // at which point the spread is worth nearly its width, the debit is nearly the width,
  // and max profit is nearly nothing. `maxProfitCeil` and `rrCeil` below are computed
  // from the intrinsic floor so that outcome is visible BEFORE the trade is logged
  // rather than discovered at the fill. Credit verticals do not have this problem —
  // there the shift pushes the short further OTM, which is straightforwardly safer and
  // simply collects less premium.
  let vertVariants = null;
  const vertVariantId = (legStrat === 'Bull put spread' && putAtV1D && inputs.vertVariant === 'em1d')
    ? 'engine' : (inputs.vertVariant || 'engine');
  if (VERTICALS.includes(legStrat) && price > 0 && D > 0) {
    const p = price;
    const isCall = legStrat === 'Bull call spread' || legStrat === 'Bear call spread';
    const isDebitVert = legStrat === 'Bull call spread' || legStrat === 'Bear put spread';
    // Bull structures slide down, bear structures slide up — the same side the existing
    // pullback buffer moves toward, so "into the money" means one thing across all four.
    const dir = (legStrat === 'Bull put spread' || legStrat === 'Bull call spread') ? -1 : +1;
    const right = isCall ? 'call' : 'put';
    const build = (shift, dRem) => {
      if (isDebitVert) {
        const lo = debitLong(shift);                       // long leg, driven ITM (dir: −1 bull, +1 bear)
        return [{ label: `Long ${right}`, strike: lo }, { label: `Short ${right}`, strike: lo + (isCall ? 1 : -1) * creditW }];
      }
      const sh = p + dir * (dRem + shift);                 // credit: short leg, pushed further OTM
      return [leg(`Short ${right}`, sh), leg(`Long ${right}`, sh + dir * dRem)];
    };
    const economics = (pair, dRem) => {
      const a = pair[0].strike, b = pair[1].strike;
      const width = Math.abs(b - a);
      if (!isDebitVert) {
        return { width, otmEM: dRem > 0 ? Math.abs(pair[0].strike - p) / dRem : 0 };
      }
      // Debit floor = the long leg's intrinsic, capped at the width. The real fill is
      // higher (time value), so max profit is at BEST width − intrinsic.
      const intrinsic = Math.max(0, Math.min(width, isCall ? p - a : a - p));
      const maxProfitCeil = Math.max(0, width - intrinsic);
      return { width, intrinsic, maxProfitCeil, rrCeil: intrinsic > 0 ? maxProfitCeil / intrinsic : null };
    };
    // ── Debit-side cap (Aug 2026, Option A) ──
    // A debit vertical is only 0.5 × dRem wide, so an uncapped 1 × dRem shift drives
    // the long leg TWO widths in-the-money: the spread is then worth its full width,
    // the debit is the full width, and max profit is zero. Measured on a SPY bull call:
    // 3.00 wide, 3.00 intrinsic, 0.00 max profit, 0.00:1 — and setup score ROSE 62 → 68,
    // because tailPts rewards the lower P(max loss) and nothing in the scorecard notices
    // the upside has gone. The engine would have recommended a trade that cannot win.
    //
    // Cap the shift at PULLBACK_CAP of the structure's own width, the same 0.40 the
    // pullback ramp uses, which pins intrinsic at ≤ 0.40 × width and so holds
    // reward/risk at ≥ 1.5:1 whatever the ruler says. Credit verticals are NOT capped:
    // there the shift pushes the short further OTM, which is simply safer for less
    // premium, and the existing otmEM warning covers the point where it collects nothing.
    //
    // The cap scales with each ruler's own width, so VIX1D and VIX still differ
    // (0.20 × dRem each) — but on a $1 or $5 strike grid the two capped shifts often
    // round to the SAME strikes. That is the strike grid talking, not a bug, and the
    // `capped` flag below is what the UI uses to say so.
    const variant = (id, label, shift, dRem) => {
      const cap = isDebitVert ? PULLBACK_CAP * creditW : Infinity;
      const eff = Math.min(shift, cap);
      // Clamp BEFORE economics so intrinsic / maxProfitCeil / rrCeil describe the legs
      // that will actually be traded, not the pre-rounding ones.
      const pair = clampMaxProfitStrike(build(eff, dRem));
      return { id, label, shift: eff, wanted: shift, capped: eff < shift - 1e-9,
        clamped: pair.some(l => l.clamped),
        dRem, legs: pair, ...economics(pair, dRem) };
    };
    // ── One spread on the ticket, one list of strike choices (Oct 2026) ──
    // The builder makes two EM pairs — one from EM remaining by VIX, one by VIX1D —
    // and the ticket used to carry BOTH (four legs, two rows), trade the first, and
    // offer ITM variants on top: three overlapping strike systems. Now every choice is
    // a variant and the chosen one is the whole ticket: two legs, one payoff.
    //   engine — EM · VIX       (the VIX pair, pullback buffer included; the default)
    //   em1d   — EM · VIX1D     (the VIX1D pair, same rule)
    //   v1d    — shifted · VIX1D (debit: toward the money; credit: further OTM)
    //   vix    — shifted · VIX
    // Delta strikes are applied on top of whichever is chosen (panel, deltaStrikePlan).
    const untag = (l, tag) => ({ ...l, label: String(l.label || '').replace(` (${tag})`, '') });
    const pairVix = legs.length === 4 ? legs.slice(0, 2).map(l => untag(l, 'VIX')) : legs.slice(0, 2).map(l => ({ ...l }));
    const pair1d = legs.length === 4 ? legs.slice(2, 4).map(l => untag(l, 'VIX1D')) : null;
    const shiftWord = isDebitVert ? 'ITM' : 'Further OTM';
    vertVariants = [
      { id: 'engine', label: 'EM · VIX', basis: 'em', shift: 0, dRem: dVixRem, legs: pairVix, ...economics(pairVix, dVixRem) },
      pair1d ? { id: 'em1d', label: 'EM · VIX1D', basis: 'em', shift: 0, dRem: dV1dRem, legs: pair1d, ...economics(pair1d, dV1dRem) } : null,
      { ...variant('v1d', `${shiftWord} · VIX1D`, dV1dRem, dV1dRem), basis: 'shift' },
      { ...variant('vix', `${shiftWord} · VIX`, dVixRem, dVixRem), basis: 'shift' },
    ].filter(Boolean);
    if (isDebitVert) {
      // Debit verticals (Dec 2026): two choices at one fixed width — the long at the money
      // (pullback buffer included), or slid the most the cap allows into the money. The
      // VIX/VIX1D pairs and shifts it replaced only differed by the buffer once the width
      // stopped scaling with the EM. A ticket saved on an old id falls back to the first.
      const itmV = variant('itm', 'Slightly ITM', PULLBACK_CAP * creditW, dVixRem);
      vertVariants = [
        { id: 'engine', label: debitBuf > 0 ? 'ATM · buffered' : 'At the money', basis: 'em', shift: debitBuf, dRem: dVixRem,
          legs: pairVix, ...economics(pairVix, dVixRem) },
        { ...itmV, basis: 'shift' },
      ];
    } else {
      // Credit verticals (Oct 2026): every choice is a short-strike DISTANCE at the same
      // fixed width; the study's anchors, nearest first after the default.
      const buf = ivxEM * vBufFrac;
      const credit = (id, label, dist) => {
        const sh = R(p + dir * (dist + buf));
        const pair = [leg(`Short ${right}`, sh), { label: `Long ${right}`, strike: sh + dir * creditW }];
        return { id, label, basis: 'anchor', shift: 0, dRem: ivxEM, legs: pair, width: creditW,
          otmEM: ivxEM > 0 ? Math.abs(sh - p) / ivxEM : 0, otmRuler: 'IVX' };
      };
      // Bull puts default to the VIX1D EM (Dec 2026): 'engine' is that tile, the IVX EM
      // moves to 'ivx', and 'em1d' (what the credit-spread plan asks for in a weak tape)
      // is the same anchor, so it resolves to 'engine'.
      vertVariants = legStrat === 'Bull put spread' && putAtV1D ? [
        credit('engine', 'VIX1D EM', em365V1D * tScale),
        credit('ivx', 'IVX EM', ivxEM),
        credit('half1d', '½ VIX1D EM', 0.5 * em365V1D * tScale),
      ] : [
        credit('engine', 'IVX EM', ivxEM),
        em365V1D > 0 ? credit('half1d', '½ VIX1D EM', 0.5 * em365V1D * tScale) : null,
        em365V1D > 0 ? credit('em1d', 'VIX1D EM · further', em365V1D * tScale) : null,
        // The old default (a full VIX EM on the √252 ruler) was retired 14 Nov 2026: past
        // every anchor in the study, and the worst row in our replay. A ticket saved on
        // it falls back to the IVX tile.
      ].filter(Boolean);
    }
    const chosen = vertVariants.find(v => v.id === vertVariantId) || vertVariants[0];
    legs = chosen.legs.map(l => ({ ...l }));
  }

  // ── Profit target by distance (Oct 2026) ──
  // Same study: positions nearer the money (win rates in the 80s–low 90s) did better
  // taking 25%; the far-OTM, ~97–99% win-rate ones needed 50% to be worth the risk —
  // a small credit has to be mostly kept. Credit verticals only; everything else keeps
  // its EXIT_RULES default.
  let exitTarget = null;
  // Cash-settled debit verticals hold to expiry (Dec 2026): in the six-year replay holding
  // beat the +50% target and the 15:30 time exit on every symbol and placement. Cash
  // settlement makes it safe — an ITM leg settles to cash at the close, no shares. SPY,
  // QQQ and IWM settle in shares, so they keep the take-profit default (EXIT_RULES).
  if (isDebitVertical && isCashSettled0(underlying)) {
    exitTarget = { hold: true, target: null,
      why: 'cash-settled: hold to expiry, no profit-target order — beat +50% and the 15:30 exit in the 6-year replay' };
  }
  // Bull put spreads at the VIX1D EM hold to expiry (Dec 2026, accepted "learn-grid-put"),
  // where the underlying is cash-settled — the same line the debit verticals hold to: an
  // SPY/QQQ/IWM short put left to expire can be assigned 100 shares, so those keep the
  // distance target below. Another strike choice keeps the distance target too.
  const putHold = legStrat === 'Bull put spread' && putAtV1D && vertVariantId === 'engine' && isCashSettled0(underlying);
  // Bear call spreads at the IVX EM hold to expiry too (Dec 2026, accepted "learn-grid-call":
  // on the latest 45 sessions of the learn grid +3.08R against −1.32R for closing at 25%),
  // on the same cash-settled line; share-settled names and other strike choices keep the
  // distance target below.
  const callHold = legStrat === 'Bear call spread' && vertVariantId === 'engine' && isCashSettled0(underlying);
  if (putHold && price > 0 && legs.length) {
    const shortLeg = legs.find(l => /short/i.test(l.label || ''));
    exitTarget = { hold: true, target: null, otm: shortLeg && ivxEM > 0 ? Math.abs(shortLeg.strike - price) / ivxEM : null,
      why: 'short at the VIX1D EM, cash-settled: hold to expiry, no profit-target order — beat closing at 25% on the latest 28 sessions of our own learn grid' };
  } else if (callHold && price > 0 && legs.length) {
    const shortLeg = legs.find(l => /short/i.test(l.label || ''));
    exitTarget = { hold: true, target: null, otm: shortLeg && ivxEM > 0 ? Math.abs(shortLeg.strike - price) / ivxEM : null,
      why: 'short at the IVX EM, cash-settled: hold to expiry, no profit-target order — beat closing at 25% on the latest 45 sessions of our own learn grid' };
  } else if ((legStrat === 'Bull put spread' || legStrat === 'Bear call spread') && price > 0 && ivxEM > 0) {
    const shortLeg = legs.find(l => /short/i.test(l.label || ''));
    const otm = shortLeg ? Math.abs(shortLeg.strike - price) / ivxEM : null;
    if (otm != null) exitTarget = otm > 1.4
      ? { target: 50, otm, why: `short ${otm.toFixed(1)}× IVX EM out — far OTM, small credit: keep half of it (tastylive 0DTE strike-distance study)` }
      : { target: 25, otm, why: `short ${otm.toFixed(1)}× IVX EM out — near the expected move: take 25% (tastylive 0DTE strike-distance study)` };
  }

  // ── Max-profit strike may not cross spot (Aug 2026) ──
  //
  // A debit vertical earns its maximum at the SHORT strike and everywhere beyond it.
  // Slide the structure toward the money far enough and that strike passes through
  // spot, at which point the trade is already at max profit the moment it is opened:
  // there is nothing left to win, the debit is the whole width, and the position is a
  // bond with downside. The 40% cap above makes that unreachable arithmetically, but
  // only BEFORE rounding — R() can still drop the short strike onto or through spot on
  // a coarse grid (SPX rounds to 5), and a hand-typed strike bypasses the cap entirely.
  //
  // So enforce it on the built legs as a property rather than trusting the arithmetic:
  // the short strike stays at least one strike increment beyond spot, on the side the
  // structure needs it. Credit verticals are untouched — their max profit is collected
  // when price stays AWAY from the strikes, so nothing is gained by crossing spot and
  // the existing OTM logic already governs them.
  // ── Onto today's listed strikes (Oct 2026) ──
  // The builders round to a fixed grid ($5 SPX, $1 ETFs, $0.50 stocks). Today's
  // chain is coarser for most stocks — AAPL 0DTE lists every $2.50 — so the engine's
  // 334 / 2×335.5 / 338 fly asked for two strikes TWS does not have. With the
  // expiry's listed strikes (inputs.listedStrikes, from the bridge) every leg moves
  // onto a real one: condors keep one wing width, flies keep their shape, verticals
  // keep their legs apart. The verticals' alternative strike pairs are fitted too.
  const listed0 = normListed(inputs.listedStrikes);
  let listedFit = null;
  if (listed0 && legs.length) {
    const f = fitToListed(legs, listed0);
    if (f.changed) { legs = f.legs; listedFit = { moves: f.moves, equalWings: f.equalWings }; }
    else if (f.skipped) listedFit = { skipped: f.skipped };
    if (vertVariants) {
      vertVariants = vertVariants.map(v => {
        const fv = fitToListed(v.legs, listed0);
        return fv.changed ? { ...v, legs: fv.legs, width: Math.abs(fv.legs[1].strike - fv.legs[0].strike), listedMoved: true } : v;
      });
    }
  }

  // ── User strike overrides (Aug 2026) — pure substitution, no derivation math ──
  // inputs.overrideStrikes: { [legIndex]: strike }, keyed by index into the legs
  // array AS BUILT ABOVE (dual-EM verticals therefore key 0..3 across both pairs).
  // inputs.overrideStrikesStrat: the structure the overrides were typed against;
  // when present and different from legStrat the map is ignored, so a stale map
  // can never restrike a different structure. Substitution happens HERE — before
  // hold-to-expiry, P(max loss), the target-credit width, payoff/breakevens, the
  // EV moneyness band and the greeks-fetch legs read `legs` — so every consumer
  // downstream sees the SUBSTITUTED strikes. engineLegs preserves the engine's
  // own suggestion for the UI (show/reset) and dual logging.
  const engineLegs = legs.map(l => ({ ...l }));
  const ovStrikes = inputs.overrideStrikes || null;
  let strikeOrderWarning = null;
  if (ovStrikes && legs.length > 0
      && (!inputs.overrideStrikesStrat || inputs.overrideStrikesStrat === legStrat)) {
    legs = legs.map((l, i) => {
      const v = ovStrikes[i];
      // An absent/unparseable override falls back to the engine strike — never NaN.
      const tStep = typedStrikeStep(underlying, price);
      const k = (typeof v === 'number' && isFinite(v) && v > 0) ? Math.round(v / tStep) * tStep : null;
      return k != null ? { ...l, strike: k } : l;
    });
    // Structure-order check: edited strikes must keep the engine's relative
    // ordering (e.g. a body pushed above its upper wing breaks the shape). The
    // calc still runs on the substituted legs; this only FLAGS, for the UI.
    // Dual-EM verticals are two alternative strike PAIRS, so only compare
    // within each pair — the ordering between the pairs is not structural.
    const adjacents = (legs.length === 4 && /VIX/.test(legs[0].label || ''))
      ? [[0, 1], [2, 3]]
      : legs.slice(1).map((_, i) => [i, i + 1]);
    for (const [a, b] of adjacents) {
      const d0 = Math.sign(engineLegs[b].strike - engineLegs[a].strike);
      const d1 = Math.sign(legs[b].strike - legs[a].strike);
      if (d0 !== 0 && d1 !== d0) {
        strikeOrderWarning = `Edited strikes break the ${legStrat} ordering: `
          + `${legs[a].label} ${legs[a].strike} vs ${legs[b].label} ${legs[b].strike}`;
        break;
      }
    }
  }

  // Did an override actually change a strike? Gates the edited-width fallback
  // below: when false, every consumer reads the exact numbers it always did.
  const strikesEdited = legs.length === engineLegs.length
    && legs.some((l, i) => l.strike !== engineLegs[i].strike);
  // Effective wing width of the EDITED structure: the smallest positive gap
  // between adjacent (unique, sorted) strikes. For every fly/condor the builder
  // makes, this equals the near-wing width the target-credit block reads as D —
  // but unlike D it tracks hand edits. null when nothing was edited.
  const editedWingWidth = (() => {
    if (!strikesEdited || legs.length < 2) return null;
    const ks = [...new Set(legs.map(l => l.strike))].sort((x, y) => x - y);
    let m = Infinity;
    for (let i = 1; i < ks.length; i++) { const g = ks[i] - ks[i - 1]; if (g > 0 && g < m) m = g; }
    return isFinite(m) ? m : null;
  })();

  const isSpread = VERTICALS.includes(legStrat);
  // Hoisted out of the scorecard (Aug 2026) — hold-to-expiry needs it too, and one
  // structure should not have two locus lookups.
  const profitLocus = PROFIT_LOCUS[legStrat] || 'pin';

  // ── Hold to expiry (Aug 2026, 0DTE only) ──
  // Closing a 0DTE costs the exit spread plus commission on every leg, and on a structure
  // whose outcome is already decided that is pure leakage. Whether you can let it run is
  // two questions, not one.
  //   1. How far is the nearest strike in units of the move STILL AVAILABLE? That already
  //      carries the clock — emRemaining shrinks as the day burns down, so the same strike
  //      is "close" at 11am and "unreachable" at 2pm without any explicit time rule.
  //   2. What does an ITM finish actually do to you? On a cash-settled index it is a cash
  //      debit the width already caps. On anything physically settled it is 100 shares per
  //      contract — assigned on a short leg, auto-exercised on a long one — carried
  //      unhedged overnight. That is not a bounded loss, and it is not worth the
  //      commission you saved by not closing.
  // Gamma is largest into settlement, so a cushion that clears the bar still gets flagged
  // in the closing hour. Guidance only: this touches no score, no blocker, and not
  // P(max loss).
  let holdToExpiry = null;
  if (legs.length > 0 && price > 0 && emRemaining > 0) {
    const isCashSettled = isCashSettled0(underlying);
    const rightOf = l => (l.label && l.label.toLowerCase().includes('put')) ? 'put' : 'call';
    const itmLegs = legs.filter(l => rightOf(l) === 'call' ? l.strike < price : l.strike > price);
    // Not every strike decides the outcome. On a PIN structure the body is where you
    // WANT price to be — a fly sitting exactly on its body is at MAX PROFIT — and
    // measuring the cushion to it returned "Close it, expiry is close to a coin flip"
    // on the best outcome the trade has. Losses on a pin structure live outside the
    // WINGS, and outside them the structure is already worth zero, so a large distance
    // to the wings means "decided" in both directions. On a RANGE structure the first
    // strike that costs money is the near SHORT. On a MOVE structure every leg matters.
    // (Aug 2026 — was the nearest strike of any kind.)
    const _allK = legs.map(l => l.strike);
    const _shorts = legs.filter(l => /short/i.test(l.label || '')).map(l => l.strike);
    const lossStrikes =
      profitLocus === 'pin'   ? [Math.min(..._allK), Math.max(..._allK)] :
      profitLocus === 'range' ? (_shorts.length ? _shorts : _allK) : _allK;
    const boundaryLabel = profitLocus === 'pin' ? 'Nearest wing'
      : profitLocus === 'range' ? 'Nearest short strike' : 'Nearest strike';
    const nearestDist = Math.min(...lossStrikes.map(k => Math.abs(k - price)));
    const nearestAnyDist = Math.min(..._allK.map(k => Math.abs(k - price)));
    const cushionEM = nearestDist / emRemaining;
    // Physical settlement needs more room because the penalty for being wrong is a stock
    // position rather than a capped cash debit.
    const needed = isCashSettled ? 1.00 : 1.50;
    const closingHour = hours > 0 && hours <= 1.0;
    let verdict, label, note;
    if (itmLegs.length > 0 && !isCashSettled) {
      verdict = 'close'; label = 'Close before the bell';
      // The assignment exposure comes from holding THROUGH settlement, not from the hour
      // on the clock, and a pin structure inside its wings earns most of its value in the
      // last hour. Closing at 3:00 rather than 3:50 buys nothing on assignment and can
      // forfeit most of the convergence. (Aug 2026 — SPY 766/769/771 post-mortem: a 3pm
      // exit took $52 of a $144 settlement.) Guidance only; touches no score.
      const pinInBand = profitLocus === 'pin'
        && price > Math.min(..._allK) && price < Math.max(..._allK);
      note = `${underlying || 'This underlying'} settles into shares and ${itmLegs.length} leg`
        + `${itmLegs.length > 1 ? 's are' : ' is'} already ITM. Held to 4pm that is `
        + `${itmLegs.length * 100} shares per contract, unhedged overnight. The exposure comes `
        + `from holding THROUGH settlement, not from the clock \u2014 closing at 3:50 carries the `
        + `same (zero) assignment risk as closing at 3:00. What waiting costs you is cover `
        + `against a late move and a wider closing spread.`
        + (pinInBand ? ` Price is inside the wings, and a pin structure accrues most of its `
          + `value in the final hour \u2014 an early exit is a real cost, so pick the time on purpose.` : '');
    } else if (cushionEM >= needed && !closingHour) {
      verdict = 'hold'; label = 'Can run to expiry';
      note = `${boundaryLabel} is ${cushionEM.toFixed(2)} EM away with `
        + `${hours > 0 ? hours.toFixed(1) + 'h' : 'the session'} left — the outcome is effectively `
        + `decided. Letting it expire saves the exit spread and commission on ${legs.length} legs.`
        + (isCashSettled ? ' Cash settlement, so even a surprise finish is a capped cash debit.'
                         : ' Physically settled — re-check moneyness near the close.');
    } else if (cushionEM >= needed) {
      verdict = 'watch'; label = 'Runnable, but this is the gamma hour';
      note = `Cushion is ${cushionEM.toFixed(2)} EM, which clears the bar, but gamma is at its `
        + `largest into settlement and a small move now repositions the whole structure. Hold `
        + `only if you are actually watching it.`;
    } else if (cushionEM >= needed * 0.6) {
      verdict = 'watch'; label = 'Too close to leave alone';
      note = `${boundaryLabel} is ${cushionEM.toFixed(2)} EM away; ${needed.toFixed(2)}+ is the bar for `
        + `${isCashSettled ? 'cash' : 'physical'} settlement. Manage it rather than assuming it expires clean.`;
    } else {
      verdict = 'close'; label = 'Close it';
      note = `${boundaryLabel} is ${cushionEM.toFixed(2)} EM away — well inside the move still `
        + `available. Expiry is close to a coin flip from here, and the saved commission does `
        + `not pay for that.`;
    }
    holdToExpiry = { verdict, label, note, cushionEM, nearestDist, needed,
      isCashSettled, itmCount: itmLegs.length, closingHour, legCount: legs.length,
      boundaryLabel, nearestAnyDist, locus: profitLocus };
  }

  // ── P(max loss): probability price settles in a max-loss tail by close ──
  // Max loss on a defined-risk structure occurs OUTSIDE the outer wings. Using
  // the lognormal 0DTE approximation: remaining session sigma = EM × √(hours/5.5)
  // (EM shrinks as the day burns down). P(below lower wing) + P(above upper wing).
  // No Greeks needed. For spreads (one-sided risk) only the at-risk tail counts.
  function normCdf(z) { // standard normal CDF via erf approximation
    const t = 1 / (1 + 0.2316419 * Math.abs(z));
    const d = 0.3989423 * Math.exp(-z * z / 2);
    let p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))));
    return z > 0 ? 1 - p : p;
  }
  let pMaxLoss = null, pMaxLossLow = null, pMaxLossHigh = null;
  let pMaxLossModel = null, pMaxLossDelta = null, pMaxLossSource = null;
  // Which expected move this tail was priced on, and the sigma it produced. Display
  // only (Aug 2026). A ticket can score its "% EM" criteria on a MANUAL em while the
  // tail — and therefore EV, and therefore Trade Confidence — runs on emV1D. Both are
  // deliberate; the defect was that nothing on the ticket said they differed. Surfacing
  // the basis changes no number. (SPY 766/769/771 post-mortem, 6 Aug 2026.)
  let pMaxLossBasis = null;
  if (legs.length > 0 && price > 0 && em > 0) {
    const strikes = legs.map(l => l.strike);
    const lowerWing = Math.min(...strikes);
    const upperWing = Math.max(...strikes);
    // ── Broken-wing geometry: which side carries the TRUE max-loss tail ──
    // A BWB / asymmetric fly loses its full max loss only under the WIDER (broken)
    // wing; the narrow side loses just the debit, not the max loss. Compute the
    // risk side so both the model and delta tail methods can zero the non-risk
    // side. (Fix Jul 2026 — previously both tails were counted.)
    const uniqStrikes = [...new Set(strikes)].sort((a, b) => a - b);
    const bodyK = uniqStrikes.length >= 3 ? uniqStrikes[Math.floor(uniqStrikes.length / 2)] : null;
    const lowerWidth = bodyK != null ? bodyK - uniqStrikes[0] : null;
    const upperWidth = bodyK != null ? uniqStrikes[uniqStrikes.length - 1] - bodyK : null;
    const isBWB = legStrat === 'Broken wing butterfly' || legStrat === 'Asymmetric butterfly';
    // 'high' = full-max-loss tail is ABOVE the upper wing; 'low' = below the lower wing.
    const bwbRiskSide = (isBWB && lowerWidth != null && upperWidth != null && lowerWidth !== upperWidth)
      ? (upperWidth > lowerWidth ? 'high' : 'low') : null;
    // Right (call/put) of each OUTER wing, read from the leg labels — the delta
    // cross-check needs it because P(beyond a strike) differs for a call vs a put.
    const wingRightAt = (k) => {
      const lg = legs.find(l => l.strike === k);
      return (lg && lg.label && lg.label.toLowerCase().includes('put')) ? 'put' : 'call';
    };
    const hoursLeft = hours > 0 ? hours : 5.5;
    // Sigma from the best available 0DTE vol proxy. VIX1D (1-day vol index) is
    // closest to actual ATM 0DTE IV, so prefer its EM when present; else fall
    // back to the general EM input. Both are skew-free (see delta method below).
    const emBase = emV1D > 0 ? emV1D : em;
    const sigma = emBase * Math.sqrt(Math.min(1, hoursLeft / 5.5)); // remaining-session move
    if (sigma > 0) pMaxLossBasis = { em: emBase, emSrc: emV1D > 0 ? 'VIX1D' : 'manual',
      sigma, hoursLeft };
    if (sigma > 0) {
      // Reversed condor is a DEBIT structure — max loss is in the MIDDLE, not
      // the tails — so this tail method doesn't apply; leave null for it.
      if (legStrat !== 'Long Condor - Reversed') {
        pMaxLossLow = normCdf((lowerWing - price) / sigma);          // P(settle below lower wing)
        pMaxLossHigh = 1 - normCdf((upperWing - price) / sigma);     // P(settle above upper wing)
        if (legStrat === 'Bull put spread') { pMaxLossHigh = 0; }    // risk only on downside
        else if (legStrat === 'Bear call spread') { pMaxLossLow = 0; } // risk only on upside
        else if (legStrat === 'Bull call spread') { pMaxLossHigh = 0; pMaxLossLow = normCdf((Math.min(...strikes) - price) / sigma); }
        else if (legStrat === 'Bear put spread') { pMaxLossLow = 0; pMaxLossHigh = 1 - normCdf((Math.max(...strikes) - price) / sigma); }
        // Broken-wing / asymmetric fly: max loss is one-sided (the wider wing).
        else if (isBWB && bwbRiskSide === 'high') { pMaxLossLow = 0; }  // safe side is the downside
        else if (isBWB && bwbRiskSide === 'low')  { pMaxLossHigh = 0; } // safe side is the upside
        pMaxLossModel = Math.min(1, (pMaxLossLow || 0) + (pMaxLossHigh || 0));

        // ── Delta-proxy cross-check (embeds real IV level + skew) ──
        // Wing deltas come from the option chain via TWS or per-leg manual entry.
        // P(below lower wing) ≈ 1 − |delta of lower long call|  (or |delta| of a
        // long put wing directly); P(above upper wing) ≈ |delta of upper call|.
        // Only computed when wingDeltas provided: { lowerAbsDelta, upperAbsDelta }.
        if (wingDeltas && (wingDeltas.lowerAbsDelta != null || wingDeltas.upperAbsDelta != null)) {
          // Right-aware tail probabilities (Fix Jul 2026). An OTM PUT's |delta| gives
          // P(below its strike) directly; a CALL's |delta| gives P(ABOVE) — so P(below
          // a call strike) = 1 − |delta|. Convert by each wing's ACTUAL right instead
          // of assuming lower=put / upper=call. The old code assumed put-lower and fed
          // an all-call fly's deep-ITM lower call delta (~0.77) into the "P below" slot,
          // inflating P(max loss) to ~50%.
          const lowerRight = wingRightAt(lowerWing);
          const upperRight = wingRightAt(upperWing);
          const lowTail = wingDeltas.lowerAbsDelta != null
            ? (lowerRight === 'call'
                ? Math.max(0, 1 - Math.abs(wingDeltas.lowerAbsDelta))  // P(below a call strike)
                : Math.abs(wingDeltas.lowerAbsDelta))                  // P(below a put strike)
            : (pMaxLossLow || 0);
          const highTail = wingDeltas.upperAbsDelta != null
            ? (upperRight === 'put'
                ? Math.max(0, 1 - Math.abs(wingDeltas.upperAbsDelta))  // P(above a put strike)
                : Math.abs(wingDeltas.upperAbsDelta))                  // P(above a call strike)
            : (pMaxLossHigh || 0);
          // Respect one-sided-risk strategies (verticals + broken-wing flies).
          let dLow = lowTail, dHigh = highTail;
          if (legStrat === 'Bull put spread' || legStrat === 'Bull call spread') dHigh = 0;
          if (legStrat === 'Bear call spread' || legStrat === 'Bear put spread') dLow = 0;
          if (isBWB && bwbRiskSide === 'high') dLow = 0;
          if (isBWB && bwbRiskSide === 'low')  dHigh = 0;
          pMaxLossDelta = Math.min(1, dLow + dHigh);
        }

        // Blend: when both exist, average them (delta embeds skew, model is
        // smooth/stable). When only one exists, use it.
        if (pMaxLossModel != null && pMaxLossDelta != null) {
          // Divergence guardrail (Fix Jul 2026): a large gap between the two methods
          // means one input is malformed (e.g. a mis-entered / mis-slotted wing delta).
          // Prefer the smooth model rather than averaging a bad number into the score.
          if (Math.abs(pMaxLossModel - pMaxLossDelta) > 0.35) {
            pMaxLoss = pMaxLossModel; pMaxLossSource = 'model (delta rejected)';
          } else {
            pMaxLoss = (pMaxLossModel + pMaxLossDelta) / 2; pMaxLossSource = 'blend';
          }
        } else if (pMaxLossDelta != null) {
          pMaxLoss = pMaxLossDelta; pMaxLossSource = 'delta';
        } else {
          pMaxLoss = pMaxLossModel; pMaxLossSource = 'model';
        }
      }
    }
  }

  const wingTxt = D > 0
    ? isSpread
      ? ((legStrat === 'Bull put spread' || legStrat === 'Bear call spread')
        ? `IVX EM=${ivxEM.toFixed(1)}${straddleTotal > 0 ? ' (0DTE straddle × 0.85)' : ' (0.63 × VIX1D EM)'} · width ${creditW} · ${(sessionFrac*5.5).toFixed(1)}h left`
        : `EM rem(VIX)=${dVixRem.toFixed(1)} | EM rem(VIX1D)=${dV1dRem.toFixed(1)} · ${(sessionFrac*5.5).toFixed(1)}h left (session ${emVIX>0?emVIX.toFixed(0):'--'}/${emV1D>0?emV1D.toFixed(0):'--'})`)
      : (strikesEdited && editedWingWidth != null && Math.abs(editedWingWidth - D) >= 0.05)
        ? `D=${editedWingWidth.toFixed(1)} pts (edited · engine ${D.toFixed(1)}, base ${baseDistance.toFixed(1)} x ${distMult.toFixed(2)})`
        : `D=${D.toFixed(1)} pts (base ${baseDistance.toFixed(1)} x ${distMult.toFixed(2)})`
    : '';

  // EM method detail for the UI: show the straddle legs when the EM came from the
  // ATM straddle, else note it's the VIX1D model estimate.
  const emDetail = emIsStraddle
    ? `Straddle: ${straddleCall!=null?`${straddleCall.toFixed(2)}C`:'--'} + ${straddlePut!=null?`${straddlePut.toFixed(2)}P`:'--'} × 1.2533 = ${emRemaining.toFixed(1)} pts remaining`
    : emSource === 'manual'
      ? `Manual entry: ${em>0?em.toFixed(1):'--'} pts (read as a SESSION EM)`
      : (emSessionModel > 0 ? `VIX1D model: ${vix1d}% ÷ √252 = ${emSessionModel.toFixed(1)} pts session (no straddle — subscribe for market EM)` : 'VIX model estimate');

  // Both rulers, always, with the only comparison that means anything: the
  // straddle's IMPLIED SESSION VOL against VIX1D. Comparing a remaining-session
  // straddle with a full-session model is what made a 0.56× scale factor look like
  // a 46% disagreement about the market.
  const emRemainingDetail = `${emRemaining.toFixed(1)} pts · ${(sessionFrac*5.5).toFixed(1)}h left · ${emStraddleSD>0?'market (straddle × 1.2533)':'model'}`;
  const emSessionDetail = `${emSession.toFixed(1)} pts · full session${emSource==='manual'&&em>0?' · manual override':emSessionModel>0?` · VIX1D ${vix1d}% ÷ √252`:''}`;
  const emAgreeDetail = emStraddleSessionVol != null && vix1d > 0
    ? `straddle implies ${emStraddleSessionVol.toFixed(1)}% session vol vs VIX1D ${vix1d}% — ${Math.abs(emVolGap)<=0.15?'agree':'DISAGREE'} (${emVolGap>0?'+':''}${(emVolGap*100).toFixed(0)}%)`
    : emManualGap != null
      ? `manual ${em.toFixed(1)} vs VIX1D session ${emSessionModel.toFixed(1)} — ${Math.abs(emManualGap)<=0.15?'agree':'DISAGREE'} (${emManualGap>0?'+':''}${(emManualGap*100).toFixed(0)}%)`
      : 'single source — no cross-check available';

  // ═══════════════════════════════════════
  //  MERGED SCORING (100 pts)
  //  Compression(15) + MoveConsumed(15) + TailRisk(10) + StratFit(15) +
  //  VWAPstructure(15) + VIXgap(10) + Overnight(10) +
  //  OvernightRange(5) + GammaDist(5)
  //  (VWAPstructure = the former VWAPslope(10) + VWAPdist(5), which were two
  //   scores of one measurement. Weights above are the code's real maxima; the
  //   old header claimed 20/20 for the first two and omitted TailRisk.)
  // ═══════════════════════════════════════
  let setupScore = 0;
  const criteria = [];

  // 1. Compression signal (15)
  // Scoring keys off legStrat (= overrideStrategy || bestStrat) so a manual override
  // scores the structure the user actually chose, not the auto-pick. Identical to
  // bestStrat when there is no override. (Fix Jul 2026 — was bestStrat, making the
  // scorecard inconsistent with the legs/EV/P(max loss) whenever an override was set.)
  const scoreStrat = legStrat;
  const isCentred = ['Iron Condor - Normal','Iron butterfly','Standard butterfly'].includes(scoreStrat);
  // Renamed from `isDirectional` (Jul 2026). It never meant "profits from a move" —
  // it means NON-CENTRED: the structure is tilted to one side, so it tolerates price
  // sitting away from VWAP and rewards a slope. A BWB is on this list and is still a
  // PIN (see PROFIT_LOCUS in data.js); calling it directional is the conflation that
  // let a strong directional read promote a structure that needs price to stop. This
  // flag is scoring tolerance only — locus decides selection.
  const isSkewed = ['Chicken condor','Broken wing butterfly','Asymmetric butterfly','Bull put spread','Bear call spread','Bull call spread','Bear put spread'].includes(scoreStrat);
  // Reversed condor is a MAGNITUDE / breakout play — it wants EXPANSION (high comp)
  // and LOW move-consumed (room for a big move), the opposite of a pin. It was wrongly
  // in isCentred (which rewards low comp + high move-consumed). Score it explicitly.
  const wantsExpansion = scoreStrat === 'Long Condor - Reversed';
  // A narrow, near-the-money broken-wing / asymmetric fly behaves like a PINNING
  // (centred) structure for Compression + Move-consumed scoring, even though it keeps
  // a mild directional tilt in the VWAP/overnight logic. Gate on behaviour, not the
  // symmetric-vs-asymmetric label. This used to re-derive the body from the built legs
  // with its own threshold, which is how selection and scoring came to hold two
  // different opinions of the same structure; it now reads the single bodyFar flag the
  // rating pass was given. (Aug 2026 — flag hoisted; the test is unchanged.)
  const pinLike = ['Broken wing butterfly','Asymmetric butterfly'].includes(legStrat) && !bodyFar;
  let compPts;
  if (!hasComp) compPts = 5;
  else if (wantsExpansion) compPts = comp>0.80?15:comp>0.50?10:comp>0.35?6:3;  // reversed wants expansion
  else if (isCentred || pinLike) compPts = comp<0.35?15:comp<0.50?12:comp<0.80?6:2;
  else if (isSkewed) compPts = comp>0.80?14:comp>0.50?11:comp>0.35?8:5;
  else compPts = comp<0.50?11:comp<0.80?8:4;
  setupScore += compPts;
  criteria.push({ label: `Compression ${hasComp?comp.toFixed(2):'--'}`, pts: compPts, max: 15 });

  // 2. Expected move consumed (15)
  let movePts;
  if (em <= 0) movePts = 5;
  else if (isCentred || pinLike) {
    // Butterflies (incl. near-money broken-wing flies) want high move consumed
    // Exhaustion is a BAND, not a ray. Past roughly 1.25 EM the move has stopped
    // looking spent and started looking like a trend day, which is the one regime a
    // pin structure cannot survive — and the engine already says so in the advisory
    // ("continuation trend, avoid chasing") while this line handed the same ticket
    // full marks. The two now agree. (Sep 2026.)
    // Bands sit under the 1.5 ceiling moveConsumed is clamped to further up — a
    // threshold above it would be dead code.
    movePts = moveConsumed>1.35?8:moveConsumed>1.15?11
      :moveConsumed>0.80?15:moveConsumed>0.60?12:moveConsumed>0.40?8:moveConsumed>0.25?4:2;
  } else {
    // Spreads AND the reversed condor want low move consumed (room to run)
    movePts = moveConsumed<0.30?15:moveConsumed<0.50?12:moveConsumed<0.60?8:moveConsumed<0.80?4:0;
  }
  setupScore += movePts;
  criteria.push({ label: `Move consumed ${em>0?(moveConsumed*100).toFixed(0)+'%':'--'}`, pts: movePts, max: 15 });

  // 2b. Tail risk — P(max loss) (10). Lower probability of settling in a
  // max-loss tail = higher score. Rewards structures whose wings are far from
  // spot relative to the remaining expected move.
  let tailPts, tailLabel;
  if (pMaxLoss == null) {
    tailPts = 5; // unknown (missing EM/price, or reversed condor) → neutral
    tailLabel = 'Tail risk --';
  } else {
    tailPts = pMaxLoss < 0.05 ? 10 : pMaxLoss < 0.10 ? 8 : pMaxLoss < 0.15 ? 6 : pMaxLoss < 0.25 ? 3 : 0;
    const tags = [];
    if (pMaxLossSource === 'blend') tags.push('blend');
    else if (pMaxLossSource === 'delta') tags.push('delta');
    if (pMaxLossBasis) tags.push(`${pMaxLossBasis.emSrc} EM ${pMaxLossBasis.em.toFixed(1)}`
      + ` \u2192 \u03c3 ${pMaxLossBasis.sigma.toFixed(1)}`);
    tailLabel = `P(max loss) ${(pMaxLoss*100).toFixed(0)}%${tags.length ? ` (${tags.join(' \u00b7 ')})` : ''}`;
  }
  setupScore += tailPts;
  criteria.push({ label: tailLabel, pts: tailPts, max: 10 });

  // 3. Strategy fit (15) — use the scored structure's OWN rating (honours override).
  const scoreRating = (sorted.find(s => s.name === scoreStrat)?.rating) || bestRating;
  const stratFit = scoreRating==='EXCELLENT'?15:scoreRating==='GOOD'?10:scoreRating==='MARGINAL'?5:0;
  setupScore += stratFit;
  criteria.push({ label: `Strategy fit (${scoreRating})`, pts: stratFit, max: 15 });

  // 4. VWAP structure (15) — trend + position, scored ONCE.
  // Was two criteria: "VWAP slope" (10) and "VWAP distance" (5). Because the
  // anchored-VWAP slope was algebraically (volume fraction) x (price - VWAP), those
  // two were largely the same measurement and the setup score double-counted it,
  // once through a clock. Merged here at the same combined weight so totals and
  // the A+/A/B bands are unchanged. Trend carries 8, position carries 7.
  let trendPts;
  if (slope === 'flat') trendPts = isCentred?8:isSkewed?4:6;
  else if (slope === 'mild') trendPts = isSkewed?8:isCentred?4:6;
  else trendPts = isSkewed?6:isCentred?2:4;
  let posPts;
  if (emSession <= 0 || vwap <= 0) posPts = 4;
  else if (isSkewed) posPts = vwapDistPctEM<0.25?7:vwapDistPctEM<0.50?5:vwapDistPctEM<0.75?3:0;
  else posPts = vwapDistPctEM<0.15?7:vwapDistPctEM<0.30?4:1;
  let slopePts = trendPts + posPts;
  // Acceptance agreeing with the slope is real corroboration now, so it is worth
  // paying for; disagreement is a warning that the trend is not being held.
  if (confirmed && isSkewed) slopePts = Math.min(15, slopePts + 2);
  if (diverges && isSkewed) slopePts = Math.max(0, slopePts - 3);
  if (diverges && isCentred) slopePts = Math.min(15, slopePts + 1);
  if (vwapOverextended && isSkewed) slopePts = Math.max(0, slopePts - 2);
  setupScore += slopePts;
  const slopeLabel = (slope5.source === 'ema' ? `EMA ${emaTrend} · VWAP` : `VWAP ${slope}${slopeDirectional?` (${slopeDirection})`:''}`)
    + `${vwap>0&&emSession>0?` · ${(vwapDistPctEM*100).toFixed(0)}% EM out`:''}`
    + `${confirmed?' ✓accept':diverges?' ✗accept':''}`;
  criteria.push({ label: slopeLabel, pts: slopePts, max: 15 });

  // 5. VIX1D/VIX gap (10)
  const vixGapRatings = VIX_GAP_RATINGS[scoreStrat] || [3,5,7,10];
  let vixPts = vixGap===0&&vix===0 ? 5 : vixGapRatings[gapBandIdx];
  if (vixHigh) vixPts = Math.floor(vixPts * 0.5);
  setupScore += vixPts;
  criteria.push({ label: `VIX gap for ${scoreStrat}`, pts: vixPts, max: 10 });

  // 6. ES overnight trend alignment (10)
  let overnightPts;
  if (!overnightScorable) overnightPts = 5;
  else {
    const dirAligned = (overnightDir === 'bullish' && dirScore >= 1) || (overnightDir === 'bearish' && dirScore <= -1);
    const dirConflict = (overnightDir === 'bullish' && dirScore <= -1) || (overnightDir === 'bearish' && dirScore >= 1);
    if (dirAligned && isSkewed) overnightPts = 10;
    else if (dirAligned) overnightPts = 7;
    else if (overnightDir === 'flat' && isCentred) overnightPts = 8;
    else if (dirConflict) overnightPts = 2;
    else overnightPts = 5;
  }
  setupScore += overnightPts;
  criteria.push({ label: `ES overnight ${overnightScorable ? overnightDir : overnightStale ? 'prior session' : '--'}`, pts: overnightPts, max: 10 });

  // 7. Overnight range utilization (5)
  let rangePts;
  if (!overnightScorable || emSession <= 0) rangePts = 3;
  else if (isCentred) rangePts = overnightRangePct>0.60?5:overnightRangePct>0.30?3:1;
  else rangePts = overnightRangePct<0.30?5:overnightRangePct<0.60?3:1;
  setupScore += rangePts;
  criteria.push({ label: `Overnight range ${overnightScorable ? (overnightRangePct*100).toFixed(0)+'% EM' : overnightStale ? 'prior session' : '--'}`, pts: rangePts, max: 5 });

  // 8. VWAP distance — REMOVED (Aug 2026). Folded into criterion 4 above as the
  // `posPts` term; it was scoring the same measurement the slope already carried.

  // 9. Gamma distance (5)
  let gamPts;
  if (!hasGam) gamPts = 3;
  else if (rmRatio < 0.50) gamPts = gamDist>1.0?5:gamDist>0.50?4:gamDist>0.25?2:1;
  else gamPts = gamDist<0.25?5:gamDist<0.50?4:gamDist<1.0?2:1;
  setupScore += gamPts;
  criteria.push({ label: `Gamma distance ${hasGam?gamDist.toFixed(2)+'x ATR':'--'}`, pts: gamPts, max: 5 });

  const setup = setupScore>=85?'A+ Setup':setupScore>=70?'A Setup':setupScore>=50?'B Setup':'No setup';

  // ── Target credit/debit based on strategy type and wing width ──
  let targetCredit = null;
  let targetLabel = '';
  let targetLow = 0, targetHigh = 0, targetMax = 0;
  let targetIsCredit = true;
  if (D > 0) {
    // Verticals are built on dVixRem, not on D — those are different rulers (D floors an
    // emRemaining straddle against a scaled session model; dVixRem is the VIX EM scaled to
    // the remaining session). Using D here produced a debit band whose TOP END exceeded the
    // spread's own width, i.e. an unfillable target. Use the width actually constructed.
    // (Aug 2026. Flies/condors keep D — their wings genuinely are D wide.)
    const vertWidth = (isSpread && legs.length >= 2)
      ? Math.abs(legs[1].strike - legs[0].strike) : 0;
    // Hand-edited flies/condors price their target off the EDITED near-wing width
    // (editedWingWidth); untouched structures keep D exactly as before.
    const width = vertWidth > 0 ? vertWidth : (editedWingWidth ?? D);
    targetMax = width; // max possible credit/debit = wing width
    if (legStrat.includes('Iron Condor') || legStrat === 'Chicken condor') {
      targetLow = width * 0.25; targetHigh = width * 0.40;
      targetCredit = (targetLow + targetHigh) / 2;
      targetLabel = `Target credit: $${targetLow.toFixed(2)}–$${targetHigh.toFixed(2)}`;
      targetIsCredit = true;
    } else if (legStrat === 'Iron butterfly') {
      targetLow = width * 0.25; targetHigh = width * 0.35;
      targetCredit = (targetLow + targetHigh) / 2;
      targetLabel = `Target credit: $${targetLow.toFixed(2)}–$${targetHigh.toFixed(2)}`;
      targetIsCredit = true;
    } else if (legStrat === 'Standard butterfly') {
      targetLow = width * 0.10; targetHigh = width * 0.25;
      targetCredit = -(targetLow + targetHigh) / 2;
      targetLabel = `Target debit: $${targetLow.toFixed(2)}–$${targetHigh.toFixed(2)}`;
      targetIsCredit = false;
    } else if (legStrat === 'Broken wing butterfly') {
      // BWB: typically a debit trade. Near wing is tight, broken wing is wide.
      // Debit depends on how wide the broken wing is vs near wing.
      // Typical debit = 30-60% of near wing width
      const nearW = editedWingWidth ?? D; // near wing width (tracks hand edits)
      targetLow = nearW * 0.20; targetHigh = nearW * 0.60;
      targetCredit = -(targetLow + targetHigh) / 2;
      targetLabel = `Target debit: $${targetLow.toFixed(2)}–$${targetHigh.toFixed(2)} (or small credit)`;
      targetIsCredit = false;
    } else if (legStrat === 'Asymmetric butterfly') {
      targetLow = width * 0.05; targetHigh = width * 0.20;
      targetCredit = -(targetLow + targetHigh) / 2;
      targetLabel = `Target debit: $${targetLow.toFixed(2)}–$${targetHigh.toFixed(2)}`;
      targetIsCredit = false;
    } else if (legStrat.includes('Bull put') || legStrat.includes('Bear call') || legStrat.includes('Credit')) {
      // OTM at about the IVX EM a $20 SPX spread fetched $3.30–3.90 on the show
      // (16–20% of width); 25–40% is an at-the-money credit. (Oct 2026.)
      targetLow = width * 0.12; targetHigh = width * 0.25;
      targetCredit = (targetLow + targetHigh) / 2;
      targetLabel = `Target credit: $${targetLow.toFixed(2)}–$${targetHigh.toFixed(2)}`;
      targetIsCredit = true;
    } else if (legStrat.includes('Bull call') || legStrat.includes('Bear put') || legStrat.includes('Debit')) {
      targetLow = width * 0.50; targetHigh = width * 0.75;
      targetCredit = -(targetLow + targetHigh) / 2;
      targetLabel = `Target debit: $${targetLow.toFixed(2)}–$${targetHigh.toFixed(2)}`;
      targetIsCredit = false;
    } else if (legStrat === 'Long Condor' || legStrat === 'Long Condor - Reversed') {
      targetLow = width * 0.30; targetHigh = width * 0.60;
      targetCredit = -(targetLow + targetHigh) / 2;
      targetLabel = `Target debit: $${targetLow.toFixed(2)}–$${targetHigh.toFixed(2)}`;
      targetIsCredit = false;
    }
  }

  // ═══════════════════════════════════════
  //  FAIR VALUE SCORE (0-100)
  //  Strategy-specific: different strategies value different conditions
  // ═══════════════════════════════════════

  const ivHvRatio = (vix > 0 && atr > 0 && price > 0)
    ? (vix1d > 0 ? vix1d : vix) / ((atr / price) * 100 * SQRT252)
    : 1.0;
  const vixGapPct = vix > 0 ? (vix1d - vix) / vix : 0;

  // Classify strategy type for fair value
  const isCredit = legStrat.includes('Iron Condor') || legStrat === 'Chicken condor' || legStrat === 'Iron butterfly'
    || legStrat.includes('Bull put') || legStrat.includes('Bear call');
  const isDebitBfly = legStrat.includes('butterfly') || legStrat.includes('Butterfly') || legStrat.includes('BWB') || legStrat.includes('Broken');
  const isReversed = legStrat.includes('Reversed');
  const isDebitSpread = legStrat.includes('Bull call') || legStrat.includes('Bear put');

  // ── Volatility Score (0-100) ──
  // Credit sellers want rich vol. Debit buyers want cheap vol. Reversed wants cheap vol (buying gamma).
  let volScore = 50;
  if (isCredit) {
    // Credit strategies: rich vol = excellent (selling expensive options)
    if (ivHvRatio > 1.3) volScore = 95;
    else if (ivHvRatio > 1.1) volScore = 80;
    else if (ivHvRatio > 0.9) volScore = 60;
    else if (ivHvRatio > 0.8) volScore = 40;
    else volScore = 20;
    // Rich short-term vol bonus for credit sellers
    if (vixGapPct > 0.25) volScore = Math.min(100, volScore + 10);
    else if (vixGapPct > 0.10) volScore = Math.min(100, volScore + 5);
    else if (vixGapPct < -0.10) volScore = Math.max(0, volScore - 10);
  } else if (isReversed) {
    // Reversed condor: buying vol — want CHEAP vol (inverted scale)
    if (ivHvRatio < 0.8) volScore = 95;
    else if (ivHvRatio < 0.9) volScore = 80;
    else if (ivHvRatio < 1.1) volScore = 60;
    else if (ivHvRatio < 1.3) volScore = 40;
    else volScore = 20;
    // Cheap short-term vol bonus for vol buyers
    if (vixGapPct < -0.10) volScore = Math.min(100, volScore + 10);
    else if (vixGapPct > 0.10) volScore = Math.max(0, volScore - 10);
  } else if (isDebitBfly) {
    // Debit butterflies: want vol near fair (not too rich or cheap)
    // Sweet spot is IV/HV near 1.0 — paying fair for the structure
    if (ivHvRatio > 0.85 && ivHvRatio < 1.15) volScore = 90;
    else if (ivHvRatio > 0.75 && ivHvRatio < 1.25) volScore = 70;
    else if (ivHvRatio < 0.75) volScore = 55; // cheap vol — butterfly shape less defined
    else volScore = 40; // rich vol — paying too much
    // Cheap short-term helps (buying near-term options)
    if (vixGapPct < -0.10) volScore = Math.min(100, volScore + 10);
    else if (vixGapPct > 0.25) volScore = Math.max(0, volScore - 10);
  } else {
    // Debit spreads: want cheap vol (buying)
    if (ivHvRatio < 0.8) volScore = 90;
    else if (ivHvRatio < 0.9) volScore = 75;
    else if (ivHvRatio < 1.1) volScore = 60;
    else if (ivHvRatio < 1.3) volScore = 40;
    else volScore = 25;
  }
  const volGrade = volScore >= 80 ? 'Rich' : volScore >= 60 ? 'Fair' : 'Cheap';

  // ── Structure Score (0-100) ──
  let structScore = 50;
  if (D > 0 && netCreditDebit !== 0) {
    const absNCD = Math.abs(netCreditDebit);
    const ratio = absNCD / D;

    if (isCredit) {
      // Credit: higher credit = better
      if (ratio > 0.40) structScore = 95;
      else if (ratio > 0.30) structScore = 85;
      else if (ratio > 0.20) structScore = 70;
      else if (ratio > 0.10) structScore = 55;
      else structScore = 35;
    } else if (isDebitBfly) {
      // Debit butterfly: evaluate based on debit relative to wing width
      // <25% Excellent, 25-40% Good, 40-55% Marginal, >55% No Trade
      if (win > 0 && risk > 0) {
        const rr = win / risk;
        if (rr > 0.50) structScore = 95;
        else if (rr > 0.30) structScore = 80;
        else if (rr > 0.20) structScore = 65;
        else if (rr > 0.10) structScore = 50;
        else structScore = 30;
      } else if (ratio < 0.25) structScore = 95;      // Excellent
      else if (ratio < 0.40) structScore = 80;         // Good
      else if (ratio < 0.55) structScore = 55;         // Marginal
      else structScore = 25;                           // No Trade
    } else if (isReversed) {
      // Reversed condor: want low debit relative to potential payout
      if (ratio < 0.30) structScore = 95;
      else if (ratio < 0.45) structScore = 80;
      else if (ratio < 0.60) structScore = 65;
      else structScore = 35;
    } else {
      // Debit spreads: lower debit = better
      if (ratio < 0.50) structScore = 90;
      else if (ratio < 0.65) structScore = 75;
      else if (ratio < 0.80) structScore = 55;
      else structScore = 30;
    }
  }

  // Greeks adjustments (apply to all strategies)
  // Theta is a DAILY number, so the move it is measured against has to be a daily
  // one. Pairing it with the 5-minute ATR inflated tEdge by the ratio of the two and
  // deflated gRisk by the same factor, which pinned BOTH adjustments below at their
  // extreme band on every ticket — a knob that never moves is not a knob. Now the
  // same numbers the greeks panel displays. (Sep 2026.)
  if (hasGreeks && thetaAbs > 0 && Math.abs(delta) > 0 && atr > 0) {
    const tEdge = thetaAbs / (Math.abs(delta) * atr);
    if (thetaPaid) {
      // Decay runs against the position, so a large tEdge is a large BILL per unit of
      // directional risk - the same number the credit branch rewards, inverted.
      if (tEdge > 0.30) structScore = Math.max(0, structScore - 10);
      else if (tEdge > 0.15) structScore = Math.max(0, structScore - 5);
    } else if (isCredit) {
      // Credit sellers want high theta edge
      if (tEdge > 0.30) structScore = Math.min(100, structScore + 10);
      else if (tEdge > 0.15) structScore = Math.min(100, structScore + 5);
      else if (tEdge < 0.05) structScore = Math.max(0, structScore - 15);
    } else {
      // Debit buyers: theta edge less relevant, but very low is still bad
      if (tEdge < 0.03) structScore = Math.max(0, structScore - 5);
    }
  }
  // The `gamma > 0` gate meant this block was SKIPPED for every short-gamma
  // position — which is every long butterfly and condor at the body, the structures
  // that actually get hurt by gamma. They received no penalty at all, and the credit
  // branch was standing in for "short gamma" by proxy. Band on the magnitude and
  // branch on the SIGN, which is the thing that decides whether gamma is a bill or a
  // hedge. (Sep 2026 — same class as the Aug display fix a few hundred lines down.)
  if (hasGreeks && gamma !== 0 && thetaAbs > 0 && atr > 0) {
    const gMag = gammaMoveCost(gamma, thetaAbs, atr, gammaHours).cost;   // scale-free (Oct 2026), hours exposed (Dec 2026)
    const B = MOVE_COST_BANDS;
    if (gamma < 0) {
      // Short gamma: a move against the body costs more the further it goes.
      if (gMag > B.block) structScore = Math.max(0, structScore - 15);
      else if (gMag > B.moderate) structScore = Math.max(0, structScore - 5);
      else if (gMag < B.low) structScore = Math.min(100, structScore + 5);
    } else if (isReversed || thetaPaid) {
      // Long gamma, and paying for it: a typical move earning back more than a day's
      // decay is the point of owning convexity.
      if (gMag > B.block) structScore = Math.min(100, structScore + 10);
      else if (gMag > B.moderate) structScore = Math.min(100, structScore + 5);
    }
  }
  const structGrade = structScore >= 80 ? 'Excellent' : structScore >= 60 ? 'Good' : structScore >= 40 ? 'Fair' : 'Poor';

  // ── Regime Score (0-100) ──
  let regimeScore = 50;
  if (moveConsumed > 0) {
    if (isDebitBfly) {
      // Butterflies want high move consumed (exhaustion = pinning) — up to the point
      // where it is no longer exhaustion. Same taper as criterion 2 above.
      if (moveConsumed > 1.35) regimeScore = 65;
      else if (moveConsumed > 1.15) regimeScore = 82;
      else if (moveConsumed > 0.80) regimeScore = 95;
      else if (moveConsumed > 0.60) regimeScore = 80;
      else if (moveConsumed > 0.40) regimeScore = 55;
      else regimeScore = 30;
    } else if (isReversed) {
      // Reversed condor wants LOW move consumed (room for big move)
      if (moveConsumed < 0.20) regimeScore = 95;
      else if (moveConsumed < 0.35) regimeScore = 80;
      else if (moveConsumed < 0.50) regimeScore = 60;
      else regimeScore = 25; // too much already consumed — breakout less likely
    } else if (isCredit) {
      // Credit structures want moderate — not too much (gap risk) not too little (still moving)
      if (moveConsumed > 0.30 && moveConsumed < 0.60) regimeScore = 90;
      else if (moveConsumed < 0.30) regimeScore = 70;
      else if (moveConsumed < 0.80) regimeScore = 55;
      else regimeScore = 35;
    } else {
      // Debit spreads want low consumed (room for directional move)
      if (moveConsumed < 0.25) regimeScore = 90;
      else if (moveConsumed < 0.40) regimeScore = 75;
      else if (moveConsumed < 0.60) regimeScore = 55;
      else regimeScore = 30;
    }
  }

  // Compression adjustments (strategy-specific)
  if (comp !== null) {
    if (isDebitBfly && isCompressing) regimeScore = Math.min(100, regimeScore + 10);
    else if (isDebitBfly && isExpanding) regimeScore = Math.max(0, regimeScore - 15);
    else if (isReversed && isExpanding) regimeScore = Math.min(100, regimeScore + 10); // reversed wants expansion
    else if (isReversed && isCompressing) regimeScore = Math.max(0, regimeScore - 10);
    else if (isCredit && isCompressing) regimeScore = Math.min(100, regimeScore + 5);
    else if (isCredit && isExpanding) regimeScore = Math.max(0, regimeScore - 5);
  }

  // VWAP alignment
  if (confirmed) regimeScore = Math.min(100, regimeScore + 5);
  else if (diverges) regimeScore = Math.max(0, regimeScore - 5);

  // Gamma strike proximity (matters most for butterflies)
  if (gamDist !== null) {
    if (isDebitBfly) {
      if (gamDist < 0.5) regimeScore = Math.min(100, regimeScore + 15);
      else if (gamDist < 1.0) regimeScore = Math.min(100, regimeScore + 8);
      else if (gamDist > 2.0) regimeScore = Math.max(0, regimeScore - 10);
    } else {
      if (gamDist < 0.5) regimeScore = Math.min(100, regimeScore + 5);
      else if (gamDist < 1.0) regimeScore = Math.min(100, regimeScore + 3);
    }
  }

  // Trend pattern adjustments
  if (trendPattern === 'continuation' && (isCredit || isDebitBfly)) regimeScore = Math.max(0, regimeScore - 10); // trending = bad for range structures
  if (trendPattern === 'continuation' && (isReversed || isDebitSpread)) regimeScore = Math.min(100, regimeScore + 10); // trending = good for breakout/directional
  if (trendPattern === 'range' && (isCredit || isDebitBfly)) regimeScore = Math.min(100, regimeScore + 5);

  const regimeGrade = regimeScore >= 80 ? 'Excellent' : regimeScore >= 60 ? 'Good' : regimeScore >= 40 ? 'Fair' : 'Poor';

  // ── Composite Fair Value Score — strategy-specific weights ──
  let fvWeightVol, fvWeightStruct, fvWeightRegime;
  if (isCredit) {
    // Credit strategies: vol matters most (selling premium), regime second
    fvWeightVol = 0.35; fvWeightStruct = 0.25; fvWeightRegime = 0.40;
  } else if (isReversed) {
    // Reversed: vol critical (buying cheap), regime critical (need breakout)
    fvWeightVol = 0.35; fvWeightStruct = 0.20; fvWeightRegime = 0.45;
  } else if (isDebitBfly) {
    // Butterflies: regime most important (pinning conditions), structure second (good price)
    fvWeightVol = 0.20; fvWeightStruct = 0.30; fvWeightRegime = 0.50;
  } else {
    // Debit spreads: balanced
    fvWeightVol = 0.30; fvWeightStruct = 0.30; fvWeightRegime = 0.40;
  }

  const fairValueScore = Math.round(volScore * fvWeightVol + structScore * fvWeightStruct + regimeScore * fvWeightRegime);
  const fairValueGrade = fairValueScore >= 90 ? 'Excellent' : fairValueScore >= 80 ? 'Good' : fairValueScore >= 70 ? 'Marginal' : 'No Trade';

  // ═══════════════════════════════════════
  //  PAYOFF DIAGRAM — Generic engine
  //  Uses net credit/debit + leg intrinsic values
  // ═══════════════════════════════════════
  let payoff = null;
  const ncd = netCreditDebit; // per-share net credit (positive) or debit (negative)
  if (price > 0 && legs.length >= 2) {
    const strikes = legs.map(l => l.strike);
    const minStrike = Math.min(...strikes);
    const maxStrike = Math.max(...strikes);
    const range = maxStrike - minStrike || 10;
    const plotMin = Math.round(minStrike - range * 1.0);
    const plotMax = Math.round(maxStrike + range * 1.0);
    const step = roundTo || 1;

    // For spreads with dual EM suggestions (4 legs with VIX labels), use first pair
    const payoffLegs = (legs.length === 4 && legs[0]?.label?.includes('VIX')) ? legs.slice(0, 2) : legs;

    // Parse legs into structured format
    const parsedLegs = payoffLegs.map(l => {
      const label = l.label.toLowerCase();
      return {
        strike: l.strike,
        type: label.includes('call') ? 'call' : 'put',
        side: (label.includes('short') || label.includes('sell')) ? 'sell' : 'buy',
        qty: legQty(l)
      };
    });

    // Calculate payoff at each price point
    // P&L = sum of (intrinsic × side × qty) + net credit/debit
    // For SELL: you receive premium, lose on intrinsic
    // For BUY: you pay premium, gain on intrinsic
    const multiplier = 100; // options multiplier

    const points = [];
    for (let px = plotMin; px <= plotMax; px += step) {
      let pnl = 0;
      parsedLegs.forEach(leg => {
        let intrinsic = 0;
        if (leg.type === 'call') intrinsic = Math.max(0, px - leg.strike);
        else intrinsic = Math.max(0, leg.strike - px);
        // Sell = short = negative intrinsic (you pay out), Buy = long = positive intrinsic (you receive)
        const sign = leg.side === 'sell' ? -1 : 1;
        pnl += sign * leg.qty * intrinsic;
      });
      // Add net credit/debit (per share)
      // ncd > 0 means credit received (shifts curve up)
      // ncd < 0 means debit paid (shifts curve down)
      const totalPnl = (pnl + ncd) * multiplier;
      points.push({ price: px, pnl: totalPnl });
    }

    const pnls = points.map(p => p.pnl);
    const maxProfit = Math.max(...pnls);
    const maxLossCalc = Math.min(...pnls);

    // Find breakevens (where P&L crosses zero)
    const breakevens = [];
    for (let i = 1; i < points.length; i++) {
      const prev = points[i - 1];
      const curr = points[i];
      if ((prev.pnl <= 0 && curr.pnl > 0) || (prev.pnl > 0 && curr.pnl <= 0)) {
        const be = prev.price + (0 - prev.pnl) / (curr.pnl - prev.pnl) * (curr.price - prev.price);
        breakevens.push(Math.round(be * 10) / 10);
      }
    }

    // Profit band (price range where P&L > 0)
    const profitPrices = points.filter(p => p.pnl > 0).map(p => p.price);
    const profitBandLow = profitPrices.length > 0 ? Math.min(...profitPrices) : 0;
    const profitBandHigh = profitPrices.length > 0 ? Math.max(...profitPrices) : 0;
    const profitBandWidth = profitBandHigh - profitBandLow;

    payoff = {
      points, maxProfit, maxLoss: maxLossCalc, breakevens,
      profitBandLow, profitBandHigh, profitBandWidth,
      plotMin, plotMax, ncd,
      legs: parsedLegs
    };
  }

  // ── Price vs structure: is the typed net credit/debit even possible? (Aug 2026) ──
  //
  // Nothing used to reconcile `netCreditDebit` against the strikes it was typed
  // beside. Drag a bull call's long leg from 766 down to 760 with spot at 765.91 and
  // leave the debit at 1.00, and the engine reported max profit rising 200 → 800 with
  // max loss pinned at −100, setup climbing 62 → 68 and confidence following it up. A
  // 760/769 spread with 5.91 of intrinsic cannot be bought for 1.00. Every number
  // downstream — payoff curve, breakevens, EV, Kelly, P(max loss) — inherited the lie,
  // and `payoffGate` could not catch it because it reads the TYPED win/risk, which
  // nobody had re-typed either.
  //
  // The check prices the structure under the SAME normal approximation and the SAME
  // sigma the P(max loss) model already uses, so it cannot disagree with the rest of
  // the engine. For a strike K and spot S with S_T ~ N(S, sigma):
  //     E[max(S_T − K, 0)] = sigma·φ(d) + (S − K)·Φ(d),   d = (S − K)/sigma
  //     E[max(K − S_T, 0)] = sigma·φ(d') + (K − S)·Φ(d'), d' = (K − S)/sigma
  // Summing those over the legs with their signs gives what the combination is worth
  // right now. Two failures are separated because they mean different things:
  //   ARBITRAGE  — cost outside [min payoff, max payoff]. Impossible at any vol.
  //   MISMATCH   — cost inside those bounds but far from fair value. Possible only if
  //                the price and the strikes describe different trades.
  // Tolerance is 20% of the structure's width. It started at 35%, which caught gross
  // errors but let sloppy ones through: a live SPY ticket carried a 0.46 debit on
  // 766/769 against 0.95 fair at spot — roughly half price, and unfillable — and passed
  // because 0.49 sat under the 1.05 band. At 20% the band is 0.60 and that case flags.
  // The cost of the tighter number is the occasional nuisance flag on a genuinely good
  // fill in fast markets; that is the right way round, since the flag is a blocker you
  // can look at and dismiss, while the miss silently poisons EV, Kelly and the payoff.
  let priceCheck = null;
  if (payoff && price > 0 && netCreditDebit !== 0 && Array.isArray(payoff.legs) && payoff.legs.length >= 2) {
    const pcSigma = (pMaxLossBasis && pMaxLossBasis.sigma > 0) ? pMaxLossBasis.sigma : emRemaining;
    const ks = payoff.legs.map(l => l.strike);
    const pcWidth = Math.max(...ks) - Math.min(...ks);
    if (pcSigma > 0 && pcWidth > 0) {
      const normPdf = z => 0.3989422804 * Math.exp(-z * z / 2);
      const fair = payoff.legs.reduce((sum, l) => {
        const sign = (l.side === 'sell' ? -1 : 1) * (l.qty || 1);
        const d = (l.type === 'call' ? price - l.strike : l.strike - price) / pcSigma;
        const intrinsicNow = l.type === 'call' ? price - l.strike : l.strike - price;
        return sum + sign * (pcSigma * normPdf(d) + intrinsicNow * normCdf(d));
      }, 0);
      // Payoff bounds with the price stripped out — `payoff` already added ncd in.
      const bareMax = (payoff.maxProfit / 100) - netCreditDebit;
      const bareMin = (payoff.maxLoss / 100) - netCreditDebit;
      const cost = -netCreditDebit;                    // debit paid (+) or credit taken (−)
      // Tolerance used to be 20% of the STRIKE SPAN, which is the wrong ruler. On the
      // SPY 767/770/775 of 30 Sep the span is 8 points, so the band was 1.60 — against
      // a 1.11 debit and a 1.89 max profit. Any price from -0.49 to 2.71 passed, and a
      // debit of roughly twice fair value sailed through. The gap only means something
      // relative to what is being paid and what can be won, so band it on those: a
      // third of max profit, with a floor so a tiny structure is not flagged on noise.
      // (Oct 2026.)
      const maxProfitBare = Math.abs(bareMax);
      const tol = Math.max(0.10, 0.35 * maxProfitBare);
      // The number a human can act on: how many times fair value is being paid.
      const ratio = (fair > 0.01 && cost > 0) ? cost / fair : null;
      priceCheck = { cost, fair, bareMin, bareMax, maxProfitBare, ratio,
        width: pcWidth, sigma: pcSigma, tol,
        arb: cost < bareMin - 0.01 || cost > bareMax + 0.01,
        mismatch: Math.abs(cost - fair) > tol, gap: cost - fair };
    }
  }

  // ── EV calculation (tiered) ──
  // Old model used max profit × POP − max loss × (1−POP), which is too punitive:
  // you rarely capture max profit and rarely eat max loss. Instead:
  //   Tier 1 (estimate): scale max profit/loss by per-strategy capture fractions
  //                      to approximate the average winner / average loser.
  //   Tier 3 (measured): once >= 50 closed trades for this strategy exist, use
  //                      the realized winRate / avgWin / avgLoss directly.
  //   POP term: blend model POP early → realized win% as data accumulates.
  const EV_HISTORY_THRESHOLD = 50;

  // Moneyness band for the ticket in hand, mirroring the band that server/csvParser.js
  // stamps onto imported verticals. Net premium as a fraction of the strike width says
  // where the spread sits relative to spot: ~0.875 is deep ITM, ~0.15 is well OTM,
  // ~0.50 is ATM. Only 2-leg structures get a band; anything else looks up unbanded.
  const histBand = (() => {
    // Same leg selection the payoff uses: a 4-leg dual-EM suggestion is really two
    // alternative strike pairs, so band off the first pair rather than bailing out.
    const bl = (legs.length === 4 && legs[0]?.label?.includes('VIX')) ? legs.slice(0, 2) : legs;
    if (bl.length !== 2) return null;
    const w = Math.abs(bl[0].strike - bl[1].strike);
    if (!(w > 0) || !isFinite(ncd) || ncd === 0) return null;
    const f = Math.abs(ncd) / w;
    if (!isFinite(f) || f > 1.5) return null;
    return f < 0.35 ? 'OTM' : f < 0.65 ? 'ATM' : 'ITM';
  })();

  // Resolve the realized-history slice for this strategy (if a map was passed).
  // Prefer the banded bucket; fall back to the unbanded one so the history logged
  // before the split still counts rather than dropping the ticket to ESTIMATE.
  const history = historyInput || (historyByStrategy
    ? ((histBand && historyByStrategy[`${legStrat} (${histBand})`]) || historyByStrategy[legStrat] || null)
    : null);

  // Per-strategy capture fractions { winCap, lossCap } as a share of max.
  // winCap  = typical fraction of MAX PROFIT actually realized on winners.
  // lossCap = typical fraction of MAX LOSS actually given back on losers.
  // Butterflies: pin is rare, so winCap is low; managed exits keep lossCap < 1.
  // Condors/credit spreads: take-profit at ~50% credit, stops cap the loss.
  const captureFractions = assumedCapture0;

  const { winCap: baseWinCap, lossCap: baseLossCap } = captureFractions(legStrat);
  // Capture (Oct 2026). 0DTE premium-selling trades are closed at their tastylive
  // target (EXIT_RULES: 25%), which would make the average win ~0.25 of max profit,
  // not the historic 0.50-0.55. By the trader's call the engine does NOT score on
  // that yet: EV and Kelly keep the historic prior and move only on MEASURED
  // capture from closed tickets (capture tracker). The at-target figure is
  // reported alongside (evBasis.targetCapture) so it is visible, not applied.
  // inputs.useTargetCapture = true scores on it instead (the panel's what-if).
  const rule0 = EXIT_RULES['0DTE'][legStrat];
  const targetWinCap = rule0 && rule0.basis === 'entry' ? rule0.target / 100 : null;
  const priorWinCap = inputs.useTargetCapture && targetWinCap != null ? targetWinCap : baseWinCap;
  const capStat = captureByStrategy ? captureByStrategy[legStrat] : null;
  const winCapB = blendCapture(priorWinCap, capStat && capStat.winCap, capStat && capStat.winSamples);
  const winCapTargetB = targetWinCap != null
    ? blendCapture(targetWinCap, capStat && capStat.winCap, capStat && capStat.winSamples) : null;
  // Loss side starts at the stop guide — lose 100% of the entry premium — and moves
  // toward what your closed losers actually gave back (Oct 2026). Without an entry
  // price the old per-strategy prior and P(max loss) tail stand in.
  const stopFrac = stopLossFrac(netCreditDebit, risk);
  const lossCapB = blendCapture(stopFrac != null ? stopFrac : baseLossCap, capStat && capStat.lossCap, capStat && capStat.lossSamples);
  const winCap = winCapB.value, lossCap = lossCapB.value;

  // Estimated average winner / loser (dollars per contract) from the structure.
  const estAvgWin = win * winCap;
  const estAvgLoss = risk * lossCap;

  // Decide estimate vs measured, and blend the probability term.
  const histTrades = history?.trades || 0;
  const hasMeasured = histTrades >= EV_HISTORY_THRESHOLD
    && history?.avgWin > 0 && history?.avgLoss > 0;
  // Blend weight ramps 0→1 over the first threshold of trades.
  const wMeasured = Math.min(1, histTrades / EV_HISTORY_THRESHOLD);

  // Win probability: model POP blended toward realized win% as data grows.
  const modelWinP = popFrac;
  const realWinP = (history?.winRate > 0) ? history.winRate : modelWinP;
  const winP = (history?.winRate > 0)
    ? (1 - wMeasured) * modelWinP + wMeasured * realWinP
    : modelWinP;

  // Average win/loss magnitudes: measured if available, else estimate.
  const avgWinUsed = hasMeasured ? history.avgWin : estAvgWin;
  const avgLossUsed = hasMeasured ? history.avgLoss : estAvgLoss;

  // Loss side: when P(max loss) is known and we're estimating, split the loss
  // distribution into a MAX-LOSS component (probability pMaxLoss × full risk)
  // and a PARTIAL-LOSS component (the rest of the loss probability × estimated
  // partial loss). This is more accurate than a single average loss because a
  // butterfly's rare-but-large tail is priced explicitly rather than smeared in.
  let lossTerm, evMode2 = 'flat';
  const lossProb = 1 - winP;
  // Held to expiry with no stop: the old distribution model — P(max loss) × full
  // risk plus partial losers. Shown beside the stop-based EV, never scored.
  let lossTermHeld = null;
  if (pMaxLoss != null && lossProb > 0 && risk > 0) {
    const pT = Math.min(pMaxLoss, lossProb);
    lossTermHeld = pT * risk + Math.max(0, lossProb - pT) * risk * (baseLossCap * 0.6);
  }
  if (!hasMeasured && stopFrac != null && lossProb > 0 && risk > 0) {
    lossTerm = lossProb * risk * lossCap;                  // every loser stopped at the (blended) stop
    evMode2 = 'stop';
  } else if (!hasMeasured && pMaxLoss != null && lossProb > 0 && risk > 0) {
    const pTail = Math.min(pMaxLoss, lossProb);            // capped at total loss prob
    const pPartial = Math.max(0, lossProb - pTail);
    const partialLoss = risk * (lossCap * 0.6);            // partial losers give back less
    lossTerm = pTail * risk + pPartial * partialLoss;      // absolute expected loss $
    evMode2 = 'distribution';
  } else {
    lossTerm = lossProb * avgLossUsed;                     // original flat model
  }

  // Commission, round trip, per contract (Oct 2026). Only the ESTIMATED model pays
  // it here: measured history comes from logged P&L, which is already net of
  // commission, so charging it again would double count.
  const commUnits = unitsFromLegs(legs);
  const commRate = inputs.commissionPerContract != null ? Number(inputs.commissionPerContract) : DEFAULT_COMMISSION;
  const commRT = roundTripCommission(commUnits, 1, commRate);
  const commInEV = hasMeasured ? 0 : commRT;
  const evGross = (avgWinUsed > 0 && winP > 0)
    ? (winP * avgWinUsed) - lossTerm
    : 0;
  const ev = (avgWinUsed > 0 && winP > 0) ? evGross - commInEV : 0;
  // Informational: the same EV if winners bank the exit target (see above).
  const evAtTarget = (winCapTargetB && !hasMeasured && win > 0 && winP > 0)
    ? winP * win * winCapTargetB.value - lossTerm - commInEV : null;

  // Win amount ($ max profit) needed to reach EV = 0, holding winP, loss and
  // capture fraction fixed. EV=0 when winP × (winBE × winCap) = lossTerm + commission.
  const winBreakeven = (winP > 0 && winCap > 0)
    ? (lossTerm + commInEV) / (winP * winCap)
    : null;

  // Surface how EV was derived (for the UI to show "estimated" vs "measured").
  const evBasis = {
    mode: hasMeasured ? 'measured' : 'estimated',
    lossModel: evMode2,
    pMaxLoss: pMaxLoss != null ? +(pMaxLoss).toFixed(4) : null,
    pMaxLossSource: pMaxLossSource,
    winBreakeven: winBreakeven != null ? Math.round(winBreakeven) : null,
    historyTrades: histTrades,
    threshold: EV_HISTORY_THRESHOLD,
    evGross, commission: commInEV, commissionRoundTrip: commRT, commissionUnits: commUnits, commissionRate: commRate,
    winCap, lossCap,
    stopLoss: stopFrac != null ? { pct: 100, frac: stopFrac, perContract: Math.round(stopFrac * risk) } : null,
    evHeld: evMode2 === 'stop' && lossTermHeld != null && avgWinUsed > 0 && winP > 0
      ? (winP * avgWinUsed) - lossTermHeld - commInEV : null,
    capture: { win: winCapB, loss: lossCapB, closed: capStat ? capStat.closed : 0 },
    targetCapture: evAtTarget != null ? { target: rule0.target, winCap: winCapTargetB.value, ev: evAtTarget, applied: !!inputs.useTargetCapture } : null,
    winP, avgWin: avgWinUsed, avgLoss: avgLossUsed,
    maxWin: win, maxLoss: risk
  };

  // ═══════════════════════════════════════
  //  SHARPE-ADJUSTED KELLY SIZING
  // ═══════════════════════════════════════
  // EXPECTED-LOSS Kelly (Jul 2026): the old formula used win / (risk/2) — max
  // profit over a crude half-max-loss fudge, which over-penalised structures
  // whose max loss is large but improbable (butterflies, far-winged condors).
  // Now W/L ratio uses EXPECTED win vs EXPECTED loss, where expected loss is
  // driven by P(max loss). This varies naturally per strategy (no hand-tuning)
  // because P(max loss) and capture fractions already differ per structure.
  // Expected loss per LOSING trade = lossTerm / lossProb (falls back to the old
  // half-risk when P(max loss) / EV inputs aren't available).
  const lossProbK = 1 - winP;
  const expectedLossPerLoss = (lossProbK > 0 && lossTerm > 0)
    ? lossTerm / lossProbK           // avg $ lost on a losing trade (tail-weighted)
    : (risk / 2);                    // fallback: old half-risk behaviour
  const expectedWin = avgWinUsed > 0 ? avgWinUsed : win;
  const wlRatio = expectedLossPerLoss > 0 ? expectedWin / expectedLossPerLoss : 0;
  // Kelly on realised win probability (winP already blends POP → realised win%).
  const rawKelly = wlRatio > 0 ? Math.max(0, winP - (1 - winP) / wlRatio) : 0;
  // Breakeven POP / margin still reference the true structure economics.
  const halfRisk = risk / 2;
  const bePop = (win + risk) > 0 ? risk / (win + risk) : 0;
  const popMargin = bePop > 0 && popFrac > 0 ? popFrac / bePop : 0;

  // Volatility factor (from VIX1D)
  let volFactor = 1.0;
  if (vix1d > 0) {
    if (vix1d < 12) volFactor = 1.0;
    else if (vix1d < 18) volFactor = 0.75;
    else if (vix1d < 25) volFactor = 0.50;
    else volFactor = 0.25;
  } else if (vix > 0) {
    if (vix < 15) volFactor = 1.0;
    else if (vix < 20) volFactor = 0.75;
    else if (vix < 25) volFactor = 0.50;
    else volFactor = 0.25;
  }

  // Sharpe factor — EV per dollar risked
  // Sharpe proxy = EV / risk (positive = edge, negative = no edge)
  const sharpeProxy = risk > 0 ? ev / risk : 0;
  let sharpeFactor = 1.0;
  if (sharpeProxy > 0.30) sharpeFactor = 1.0;       // strong edge
  else if (sharpeProxy > 0.15) sharpeFactor = 0.75;  // decent edge
  else if (sharpeProxy > 0.05) sharpeFactor = 0.50;  // marginal edge
  else if (sharpeProxy > 0) sharpeFactor = 0.35;     // weak edge
  else sharpeFactor = 0.25;                           // negative EV

  // Strategy-specific sizing modifier — SHRUNK (Jul 2026).
  // Tail risk is now captured in the Kelly W/L ratio via expected loss (P(max
  // loss)), so this modifier no longer needs to penalise tails — doing so would
  // double-count. It now only handles RESIDUAL concerns Kelly doesn't see:
  // gamma/pin risk, fill quality, and behavioural discipline. Values moved
  // toward 1.0; the steepest (reversed condor) kept lowest for its low POP.
  let stratModifier = 1.0;
  let stratModReason = 'Standard';
  if (legStrat.includes('Iron Condor') || legStrat.includes('Chicken')) {
    stratModifier = 0.95; stratModReason = 'Credit condor — gamma near shorts';
  } else if (legStrat === 'Iron butterfly') {
    stratModifier = 0.95; stratModReason = 'Iron fly — pin/gamma risk';
  } else if (legStrat === 'Standard butterfly' || legStrat === 'Asymmetric butterfly') {
    stratModifier = 1.00; stratModReason = 'Butterfly — capped debit';
  } else if (legStrat === 'Broken wing butterfly') {
    stratModifier = 0.92; stratModReason = 'BWB — fill/gamma';
  } else if (legStrat === 'Long Condor - Reversed') {
    stratModifier = 0.80; stratModReason = 'Reversed condor — low POP, preserve capital';
  } else if (legStrat.includes('Bull put') || legStrat.includes('Bear call') || legStrat.includes('Credit')) {
    stratModifier = 0.95; stratModReason = 'Credit spread — gamma near short';
  } else if (legStrat.includes('Bull call') || legStrat.includes('Bear put') || legStrat.includes('Debit')) {
    stratModifier = 1.00; stratModReason = 'Debit spread — capped risk';
  }

  // Adjusted Kelly = raw Kelly × vol factor × Sharpe factor × strategy modifier
  const adjustedKelly = rawKelly * volFactor * sharpeFactor * stratModifier;
  const kelly = adjustedKelly;
  const kellyDollar = bankroll > 0 ? Math.min(kelly * bankroll, bankroll * 0.30) : 0;
  const kellyRisk = kelly * bankroll;
  // SAFETY RAIL: contracts are sized so total position risk at TRUE max loss
  // (contracts × risk, where risk = full max loss per contract) never exceeds
  // Kelly $, maxLoss, or maxOpen. Expected-loss Kelly can size larger, but this
  // cap guarantees solvency on the rare day price blows through a wing.
  const riskCap = maxOpen > 0 ? Math.min(kellyRisk, maxLoss, maxOpen) : Math.min(kellyRisk, maxLoss);
  const fullC = risk > 0 ? Math.max(1, Math.floor(riskCap / risk)) : 1;
  const halfC = Math.max(1, Math.floor(fullC / 2));
  const vixOvC = vixHigh ? Math.max(1, Math.floor(fullC * 0.5)) : fullC;
  // Caps beyond Kelly (Nov 2026): buying power under the VIX band and a CVaR cap
  // (one trade's bad day ≤ 2% of the bankroll); contracts = the smallest.
  const cvarEach0 = risk > 0 && winP > 0 && win > 0
    ? cvar95({ risk, winP, pMaxLoss, partialFrac: lossCap * 0.6, commission: commInEV }) : null;
  const sizing = cvarEach0 == null ? null : sizeSteps({ kellyFull: fullC, kellyHalf: setup === 'B Setup' ? halfC : vixOvC,
    useHalf: setup === 'B Setup' || vixHigh, riskEach: risk, capital: inputs.capital || null, cvarEach: cvarEach0, bankroll, cvarPct: inputs.cvarPct });
  const kellyContracts = sizing ? sizing.final : (setup === 'B Setup' ? halfC : (vixHigh ? vixOvC : fullC));
  // Your size, when typed on the ticket (Oct 2026); Kelly's stays alongside.
  const contractsOverride = inputs.contractsOverride > 0 ? Math.floor(inputs.contractsOverride) : null;
  const contracts = contractsOverride || kellyContracts;
  const maxRisk = contracts * risk;
  const kellyOverRisk = risk > 0 && kellyDollar > 0 && risk > kellyDollar;

  // ── Execution frictions ── what getting in and out costs, against max profit.
  // Display only: it feeds one warning at the prohibitive band and no gate.
  // (Sep 2026 — see FRICTION_DEFAULTS in data.js for why this earns a place.)
  // Leg count comes from the PAYOFF's legs, not the suggestion's. A 4-leg dual-EM
  // suggestion is two alternative 2-leg spreads, so `legs.length` there would bill
  // commission on a structure you are not going to trade.
  // Contracts, not legs: a 1x2x1 fly is billed for four. (Oct 2026.)
  const frictions = computeFrictions({
    comboBid, comboAsk, win,
    legCount: commUnits || legs.length,
    contracts, opts: { commissionPerContract: commRate }
  });

  // ── Greeks analysis ──
  // Net greeks from a fetch belong to the legs that were fetched. The boxes kept them
  // when the strikes changed afterwards, so the gauges and the gamma / theta-edge gates
  // ran on another structure's greeks (SPX 7370/7415 bull call, 1 Dec: blocked on the
  // greeks of the strikes on the ticket before it). When the fetch's per-leg rows don't
  // cover every leg now on the ticket, treat the greeks as missing. (Dec 2026.)
  const _lg = Array.isArray(inputs.legGreeks) ? inputs.legGreeks.filter(Boolean) : [];
  const _legsNow = (legs || []).map(parseLeg).filter(l => l.right && Number.isFinite(Number(l.strike)));
  const greeksOtherStrikes = hasGreeks && _lg.length > 0 && _legsNow.length > 0
    && !_legsNow.every(l => _lg.some(g => Math.abs(Number(g.strike) - Number(l.strike)) < 1e-6 && String(g.right || '').toUpperCase() === l.right));
  let greeks = null;
  if (hasGreeks && !greeksOtherStrikes && atr > 0) {
    const absDelta = Math.abs(delta);
    const tEdge = absDelta * atr > 0 ? thetaAbs / (absDelta * atr) : 0;
    // Signed move cost (Oct 2026): negative = short gamma. See gammaMoveCost above.
    const _mc = gammaMoveCost(gamma, thetaAbs, atr, gammaHours);
    const gRisk = _mc ? (gamma < 0 ? -_mc.cost : _mc.cost) : 0;
    // The full-day figure, for the shadow loop's move_cost (see gammaMoveCost).
    const gMagDay = _mc ? _mc.costDay : 0;
    const moveSD = _mc ? _mc.sd : atr / ATR_PER_SD;
    // Every band below reads gRisk as a magnitude, but gamma is SIGNED and a long fly
    // or condor is SHORT gamma at the body — exactly where whipsaw hurts. A negative
    // gRisk therefore sailed through `gRisk < 0.30` and came back "low — Safe to hold —
    // minimal whipsaw risk" on the one structure that is not. Band on the magnitude and
    // say which side of gamma you are on. (Aug 2026, same class as the Jul theta-sign
    // fix.) The blocker at the bottom of this file still keys off the SIGNED gRisk, so
    // no gate changes. Display only.
    const gShort = gamma < 0;
    const gMag = Math.abs(gRisk);
    // Max tolerable move: how far price can move before theta earned is consumed
    // theta is daily ($), hours is actual hours remaining to 4pm ET
    // Theta earned in remaining time = theta × (hours / 5.5)
    // 0DTE target close at 3pm ET = 5.5 trading hours from 9:30am
    // thetaRemaining is a MAGNITUDE - thetaPaid says whether it is a cushion or a bill.
    const hoursUsed = hours > 0 ? hours : 5.5; // fallback to full 0DTE session
    const thetaRemaining = thetaAbs * (hoursUsed / 5.5);
    // A max tolerable move only exists when decay is accumulating to absorb one. A
    // position paying decay has no cushion, so the gauge is not applicable, not zero-ish.
    const dsRaw = absDelta > 0 && !thetaPaid ? thetaRemaining / absDelta : 0;
    // theta/|delta| only measures a real tolerance while delta stays roughly constant.
    // A pin structure is delta-FLAT at the body by design, so the ratio divides by an
    // almost-zero and prints a cushion many times wider than the structure itself —
    // 20.7 pts on a fly whose breakevens are 1.6 pts away, called "strong". Past the
    // nearest breakeven the position is losing money no matter what theta is doing, so
    // that distance is the real ceiling. (Aug 2026 — SPY 766/769/771.) Display only.
    const _beDists = (payoff && Array.isArray(payoff.breakevens) && price > 0)
      ? payoff.breakevens.map(b => Math.abs(b - price)).filter(d => d > 0) : [];
    const beDist = _beDists.length ? Math.min(..._beDists) : 0;
    const dsCapped = beDist > 0 && dsRaw > beDist;
    const dsMax = dsCapped ? beDist : dsRaw;
    const dsATR = atr > 0 ? dsMax / atr : 0;

    // Theta edge interpretation.
    //
    // tEdge is decay per unit of LINEAR directional risk, and on a delta-flat pin
    // structure the denominator is a rounding error: the ratio runs away, every fly
    // reads 3-4 against a top band of 0.50, and the gauge has been stuck on "pinning"
    // for months while saying nothing. dsCapped is already the test for exactly this —
    // it is true when theta/|delta| implies a tolerance wider than the distance to the
    // nearest breakeven, i.e. when the linear model has stopped describing the trade.
    // Where that holds, refuse to grade it rather than grade it wrongly. (Sep 2026,
    // same reasoning as the Aug dsMax cap immediately above.)
    // Bands run past 0.50 now. They stopped there, so every pin structure read
    // "pinning" — 3.96 and 0.51 shared one label and one piece of advice, which is the
    // same as having no gauge. Above 1.00 the number is usually telling you that delta
    // is flat rather than that decay is enormous, and dsCapped is the existing test for
    // exactly that state, so the advice says which it is instead of guessing.
    const tEdgeFlat = tEdge >= 1.00 && dsCapped;
    let tEdgeSignal = tEdge < 0.05 ? 'weak' : tEdge < 0.15 ? 'marginal' : tEdge < 0.30 ? 'solid'
      : tEdge < 0.50 ? 'strong' : tEdge < 1.00 ? 'very strong'
      : tEdgeFlat ? 'extreme · delta-flat' : 'extreme';
    let tEdgeAction = tEdge < 0.05 ? 'Do not trade — one candle erases hours of theta'
      : tEdge < 0.15 ? 'Use only on A+ setup with low realised vol'
      : tEdge < 0.30 ? 'Preferred zone — good reward-to-gamma-risk'
      : tEdge < 0.50 ? 'Excellent if Gamma Risk < 0.7'
      : tEdge < 1.00 ? 'Check Gamma Risk — looks great until it explodes'
      : tEdgeFlat ? 'Delta is flat by design, so this ratio is near-unbounded and not a grade — read Max tolerable move instead'
      : 'Decay dwarfs the directional risk on offer — check delta and theta are for the same structure';

    // Gamma risk interpretation
    const MB = MOVE_COST_BANDS;
    let gRiskSignal = gMag < MB.low ? 'low' : gMag < MB.moderate ? 'near breakeven' : gMag < MB.block ? 'elevated' : 'high';
    let gRiskAction = gMag < MB.low ? 'A typical move costs less than a day of decay — safe to hold'
      : gMag < MB.moderate ? 'A typical move costs about a day of decay — watch if the range widens'
      : gMag < MB.block ? 'Price is moving more than the options pay for — reduce size or tighten the profit target'
      : 'A typical move costs two or more days of decay — avoid or exit';
    if (gShort) {
      gRiskSignal = `${gRiskSignal} · short gamma`;
      gRiskAction = gMag < MB.low ? 'Short gamma, but a typical move costs less than the decay collected — holdable'
        : gMag < MB.moderate ? 'Short gamma near breakeven — a normal day\'s move costs about what decay pays'
        : gMag < MB.block ? 'Short gamma is biting — price is moving more than the options are pricing'
        : 'Short gamma cliff — a typical move costs two or more days of decay';
    }

    // Max tolerable move interpretation
    let dsSignal = dsATR > 1.0 ? 'strong' : dsATR > 0.50 ? 'good' : dsATR > 0.25 ? 'marginal' : 'thin';
    let dsAction = dsATR > 1.0 ? 'Theta dominates under normal movement'
      : dsATR > 0.50 ? 'Theta holds unless vol expands significantly'
      : dsATR > 0.25 ? 'A+ setup only, low realised vol, tighten target'
      : 'Avoid or cut size sharply — theta cannot compensate';
    if (dsCapped) {
      dsSignal = dsATR > 0.50 ? 'capped' : 'thin';
      dsAction = `Capped at the nearest breakeven (${beDist.toFixed(1)} pts). Theta/delta `
        + `said ${dsRaw.toFixed(1)} pts, but this structure is delta-flat at the body — `
        + `past breakeven it loses whatever decay is doing.`;
    }

    // ── Sign-aware relabel ──
    // Every band above reads these ratios as decay COLLECTED. The arithmetic is
    // identical when theta is negative but the meaning inverts: tEdge becomes the
    // decay bill per unit of directional risk (small is good), gamma stops being the
    // enemy and becomes the compensation, and there is no max tolerable move at all.
    // Relabel rather than let the panel congratulate a position on a cost. (Jul 2026.)
    if (thetaPaid) {
      tEdgeSignal = tEdge < 0.05 ? 'cheap' : tEdge < 0.15 ? 'moderate' : tEdge < 0.30 ? 'expensive' : 'punitive';
      tEdgeAction = tEdge < 0.05 ? 'Time is nearly free — decay is small against directional risk'
        : tEdge < 0.15 ? 'Decay costs a modest share of the move you need'
        : tEdge < 0.30 ? 'Paying meaningfully for time — the move has to arrive soon'
        : 'Decay bill rivals the directional risk — this has to move now or not at all';
      gRiskSignal = gRisk < MB.low ? 'thin' : gRisk < MB.moderate ? 'moderate' : gRisk < MB.block ? 'strong' : 'very strong';
      gRiskAction = gRisk < MB.low ? 'A typical move earns back less than a day of the decay paid'
        : gRisk < MB.moderate ? 'A typical move roughly pays the day\'s decay'
        : 'Gamma is buying back the decay — this is what you paid for';
      dsSignal = 'n/a';
      dsAction = 'No theta cushion — the position pays decay, so there is no move it can absorb for free';
    }

    // Sweet spot check — defined for decay collection only.
    const sweetSpot = !thetaPaid && tEdge >= 0.15 && tEdge <= 0.40 && gMag < MOVE_COST_BANDS.low && Math.abs(delta) >= 5 && Math.abs(delta) <= 15;

    // ── Directional Edge Framework ──
    // Measures whether price movement or time decay will dominate
    const remainingMove = Math.max(0, em - (moveConsumed * em)); // Expected remaining move in points
    const directionalGain = Math.abs(delta) * remainingMove; // $ directional P&L potential
    const thetaPressure = thetaRemaining; // $ decay magnitude to planned exit — earned if collecting, owed if thetaPaid

    // Edge Ratio = Directional Gain / Theta Pressure
    const edgeRatio = thetaPressure > 0 ? directionalGain / thetaPressure : directionalGain > 0 ? 99 : 0;

    // Time-adjusted thresholds — tighten through the day
    let edgeThreshold = 2.0; // default
    if (hoursUsed <= 1) edgeThreshold = 1.0;
    else if (hoursUsed <= 2) edgeThreshold = 1.2;
    else if (hoursUsed <= 3) edgeThreshold = 1.5;
    else if (hoursUsed <= 4) edgeThreshold = 2.0;
    else edgeThreshold = 2.5;

    // Strategy-specific interpretation
    const isCreditStrat = legStrat.includes('Iron Condor') || legStrat === 'Iron butterfly'
      || legStrat.includes('Bull put') || legStrat.includes('Bear call') || legStrat === 'Chicken condor';
    const isDebitDir = legStrat.includes('Bull call') || legStrat.includes('Bear put');
    const isBflyCondor = legStrat.includes('butterfly') || legStrat.includes('Butterfly')
      || legStrat.includes('BWB') || legStrat.includes('Broken') || legStrat.includes('Reversed');

    let edgeSignal, edgeAction, edgePhase;
    if (thetaPaid) {
      // The position pays decay. Whatever the strategy label says, the only thing that
      // can cover the bill is the move, so a HIGH ratio is the requirement - the
      // credit-seller reading below would be exactly backwards here.
      if (edgeRatio > 2.0) { edgeSignal = 'excellent'; edgeAction = 'Remaining move comfortably covers the decay being paid'; }
      else if (edgeRatio > 1.3) { edgeSignal = 'good'; edgeAction = 'Move should outpace the decay bill'; }
      else if (edgeRatio > 1.0) { edgeSignal = 'marginal'; edgeAction = 'Move barely covers decay — it needs to arrive early'; }
      else { edgeSignal = 'poor'; edgeAction = 'Decay outruns the move still available — this bleeds'; }
      edgePhase = 'paying decay';
    } else if (isCreditStrat) {
      // Credit sellers WANT low ratio — theta should dominate
      if (edgeRatio < 0.7) { edgeSignal = 'excellent'; edgeAction = 'Theta dominates — ideal for premium selling'; }
      else if (edgeRatio < 1.0) { edgeSignal = 'good'; edgeAction = 'Theta still stronger — favourable'; }
      else if (edgeRatio < 1.5) { edgeSignal = 'marginal'; edgeAction = 'Directional risk rising — watch closely'; }
      else { edgeSignal = 'poor'; edgeAction = 'Move likely to overcome theta — avoid or hedge'; }
      edgePhase = 'theta-dominant';
    } else if (isDebitDir) {
      // Debit directional WANT high ratio — move should dominate
      if (edgeRatio > 2.5) { edgeSignal = 'excellent'; edgeAction = 'Strong remaining move vs decay — directional edge'; }
      else if (edgeRatio > 1.5) { edgeSignal = 'good'; edgeAction = 'Move still outpacing theta — proceed'; }
      else if (edgeRatio > 1.0) { edgeSignal = 'marginal'; edgeAction = 'Edge thinning — tighten profit target'; }
      else { edgeSignal = 'poor'; edgeAction = 'Theta consuming edge — close or roll'; }
      edgePhase = 'move-dominant';
    } else if (isBflyCondor) {
      // Butterflies/condors want TRANSITION: high ratio early (move to body) → low ratio late (theta collects)
      if (moveConsumed < 0.4) {
        // Early phase — need move toward body
        if (edgeRatio > 1.5) { edgeSignal = 'excellent'; edgeAction = 'Move toward body still likely — good entry'; }
        else if (edgeRatio > 1.0) { edgeSignal = 'good'; edgeAction = 'Moderate directional edge — acceptable'; }
        else { edgeSignal = 'marginal'; edgeAction = 'May not reach body — check if already near target'; }
        edgePhase = 'approach';
      } else if (moveConsumed < 0.7) {
        // Transition phase — near body
        if (edgeRatio >= 0.7 && edgeRatio <= 1.5) { edgeSignal = 'excellent'; edgeAction = 'Transition zone — price near body, theta building'; }
        else if (edgeRatio > 1.5) { edgeSignal = 'good'; edgeAction = 'Still moving — watch for overshoot'; }
        else { edgeSignal = 'good'; edgeAction = 'Theta taking over — body reached, hold for decay'; }
        edgePhase = 'transition';
      } else {
        // Late phase — want theta to dominate
        if (edgeRatio < 0.7) { edgeSignal = 'excellent'; edgeAction = 'Theta dominating — collect remaining value'; }
        else if (edgeRatio < 1.0) { edgeSignal = 'good'; edgeAction = 'Mostly theta now — hold to target'; }
        else { edgeSignal = 'marginal'; edgeAction = 'Unexpected movement — consider closing early'; }
        edgePhase = 'collection';
      }
    } else {
      // Default
      if (edgeRatio > 2.0) { edgeSignal = 'excellent'; edgeAction = 'Direction dominates'; }
      else if (edgeRatio > 1.0) { edgeSignal = 'good'; edgeAction = 'Balanced'; }
      else { edgeSignal = 'marginal'; edgeAction = 'Theta dominant'; }
      edgePhase = 'neutral';
    }

    // Gamma check (Dec 2026, gamma gate review items 1 and 4). Consistency is
    // ½·|Γ|·(implied move left)²÷|Θ|: stable when Γ and Θ come from one convention, far
    // off when they don't (TWS's undocumented 0DTE theta, a net mixing IB-model and
    // bridge-computed legs, wings cancelling the body). rvIv is the move cost with Γ and
    // Θ cancelled out: (realised move over the hours left ÷ implied move left)².
    // Logged and shown; the gate itself is unchanged.
    const gConsistency = greekConsistency(gamma, thetaAbs, emRemaining);
    const rvIv = realVsImplied(atr, gammaHours, emRemaining);
    const greeksOdd = gConsistency != null && (gConsistency < CONSISTENCY_BAND.lo || gConsistency > CONSISTENCY_BAND.hi);
    const legSrcs = new Set(_lg.map(r => (r.tickType === 'bs' ? 'bs' : r.tickType != null ? 'tws' : null)).filter(Boolean));
    const greeksMixed = legSrcs.size > 1;
    const thetaConv = _lg.length ? thetaConvention(_lg, { spot: price, hoursToBell: gammaHours }) : null;
    greeks = { tEdge, tEdgeFlat, gRisk, gMag, gMagDay, gHours: _mc ? _mc.hours : null, gShort, moveSD, dsMax, dsRaw, dsCapped, beDist, dsATR, tEdgeSignal, tEdgeAction, gRiskSignal, gRiskAction, dsSignal, dsAction, sweetSpot, thetaPaid, thetaAbs,
      gConsistency, rvIv, greeksOdd, greeksMixed, thetaConv: thetaConv ? thetaConv.label : null,
      // Directional Edge
      directionalGain, thetaPressure, edgeRatio, edgeThreshold, edgeSignal, edgeAction, edgePhase,
      remainingMove, isCreditStrat, isDebitDir, isBflyCondor
    };
  }

  // ── Warnings ──
  const blockers = [];
  const warnings = [];
  if (greeksOtherStrikes) warnings.push('Greeks are for other strikes — the strikes changed after the last fetch, so the greek gauges and gates are off until you Fetch Greeks again');
  if (greeks && greeks.greeksOdd) {
    warnings.push(`Greeks don't hang together — ½·gamma·(move left)² is ${greeks.gConsistency.toFixed(2)}× theta, outside ${CONSISTENCY_BAND.lo}–${CONSISTENCY_BAND.hi}. `
      + 'Fetch Greeks again before trusting the gamma gauge or gate');
  }
  if (greeks && greeks.greeksMixed) {
    warnings.push('Greeks mix TWS model legs with legs the bridge priced itself — two theta conventions in one net, so the gamma gauge is rough');
  }
  const missingSize = win <= 0 || risk <= 0 || popFrac <= 0;
  let hardBlocker = '';
  if (!hasPrice) hardBlocker = 'Enter underlying price to generate a decision';
  // No expiry today (Oct 2026): most single stocks list weeklies, not dailies, so a
  // "0DTE" TSLA ticket on a Thursday priced an option that does not exist. The panel
  // and the scan pass inputs.noExpiryToday from the listed chain.
  const noExp = inputs.noExpiryToday;
  if (noExp) {
    const nx = noExp.next ? String(noExp.next) : '';
    const nice = nx.length === 8 ? new Date(+nx.slice(0, 4), +nx.slice(4, 6) - 1, +nx.slice(6, 8))
      .toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' }) : '';
    hardBlocker = `No ${underlying} options expire today, so there is no 0DTE trade`
      + (nice ? ` — next expiry ${nice}` : '') + '. Use the 45DTE engine or wait for an expiry day.';
  }

  // Both of these read a collected-decay position. Inverted for a paying one - a low
  // tEdge means time is cheap, and high gamma is the compensation you bought.
  // A price the strikes cannot produce makes every number below it meaningless, so this
  // blocks rather than warns — there is nothing to weigh up until one of the two is fixed.
  if (priceCheck?.arb) {
    blockers.push(`Net ${netCreditDebit < 0 ? 'debit' : 'credit'} ${Math.abs(netCreditDebit).toFixed(2)} is outside `
      + `what these strikes can pay (${priceCheck.bareMin.toFixed(2)} to ${priceCheck.bareMax.toFixed(2)}) — impossible at any volatility. `
      + `Usually the strikes moved after the price was entered: enter the fill for these strikes`);
  } else if (priceCheck?.mismatch && inputs.netIsTarget) {
    // The Net box holds the engine's own target credit, not a quote: nothing was entered
    // for these strikes yet, so there is nothing to block — say what fair looks like.
    // (Nov 2026: every credit spread built from the panel opened Blocked on its target.)
    warnings.push(`Net ${Math.abs(netCreditDebit).toFixed(2)} is the engine's target, not a fill — about `
      + `${Math.abs(priceCheck.fair).toFixed(2)} ${priceCheck.fair < 0 ? 'credit' : 'debit'} is fair for these strikes at spot. Enter your broker's price.`);
  } else if (priceCheck?.mismatch && inputs.netIsLive) {
    // The Net box holds TWS's live mid for exactly these strikes — the market, not a stale
    // typed price. If it disagrees with the model's fair, the model is the suspect.
    warnings.push(`Net ${Math.abs(netCreditDebit).toFixed(2)} is TWS's live mid for these strikes; the model makes them about `
      + `${Math.abs(priceCheck.fair).toFixed(2)} ${priceCheck.fair < 0 ? 'credit' : 'debit'} at spot. The market price is what you trade — `
      + `a big gap usually means the model's vol or EM inputs are off.`);
  } else if (priceCheck?.mismatch) {
    blockers.push(`Net ${netCreditDebit < 0 ? 'debit' : 'credit'} ${Math.abs(netCreditDebit).toFixed(2)} vs `
      + `${priceCheck.fair.toFixed(2)} fair for these strikes at spot (${priceCheck.gap > 0 ? '+' : ''}${priceCheck.gap.toFixed(2)}) — `
      + `the price and the strikes describe different trades; EV, Kelly and the payoff all run off this number. `
      + `If the strikes changed after the price was entered, enter the fill for these strikes`);
  }
  // Both gated on the measurement actually meaning something. "Theta edge too weak"
  // off a delta-flat denominator would be arithmetic, not a finding.
  if (greeks && !greeks.thetaPaid && greeks.tEdge < 0.05) blockers.push('Theta edge too weak');
  // Was `greeks.gRisk > 1.20` on the SIGNED value, so on a short-gamma position — the
  // only kind where gamma is a threat — the comparison was against a negative number
  // and this blocker could never fire. The display was fixed in Aug and left a note
  // saying the gate still had it wrong; this is that note being paid off. (Sep 2026.)
  // ...and only when SHORT gamma. Long gamma of the same magnitude is the convexity
  // you bought, not a hazard, so blocking on it would refuse the trade for succeeding.
  // Scale-free since Oct 2026: blocks when a typical day's move costs two or more
  // days of the decay collected — realised movement running ~40% above implied.
  let gammaFix = null;
  if (greeks && !greeks.thetaPaid && greeks.gShort && greeks.gMag > MOVE_COST_BANDS.moderate) {
    // Never a block on a debit vertical or reversed condor (Dec 2026): defined risk,
    // bought for the move and (cash-settled) held to the close, so the payoff at
    // settlement is the P&L and the most it can lose is the debit. It reads short gamma
    // only once price has run to the short strike — the trade working, not a hazard.
    // The SPX 7370/7415 bull call of 1 Dec was blocked this way. Warning only.
    const blocked = greeks.gMag > MOVE_COST_BANDS.block && !LONG_GAMMA_STRATS.includes(legStrat);
    if (blocked) blockers.push('Gamma risk too high');
    gammaFix = gammaFixFor({ cost: greeks.gMag, sd: greeks.moveSD, atr, blocked, underlying, legStrat, hours: greeks.gHours, odd: greeks.greeksOdd });
  }
  if (frictions && frictions.signal === 'prohibitive') {
    warnings.push(`Frictions ${(frictions.pct * 100).toFixed(0)}% of max profit `
      + `($${Math.round(frictions.total)} to get in and out of $${Math.round(win)}) — the payoff is too thin `
      + `to survive its own execution`);
  }
  // Say it out loud rather than letting two criteria quietly read "--".
  if (overnightStale) {
    warnings.push('ES overnight is for a different session — the coming session\'s overnight has not happened yet, '
      + 'so overnight trend and range are scored as unknown rather than as current');
  }
  // Overpaying is not an arbitrage and not necessarily a mismatch of strikes and
  // price — it is simply a bad fill, and it is the one thing a ticket never said out
  // loud. 1.5x fair is a warning; the blocker above still handles the impossible.
  // Threshold set from the spread, not by feel. A three-leg fly is 4 contract-legs;
  // at 1-3c a leg the round trip is 0.08-0.24, so on a fair value near 0.75 crossing
  // the spread explains paying up to roughly 1.2x. Beyond 1.3x it does not: that is a
  // bad fill or a wrong vol input, and either way the trade starts underwater by more
  // than execution can account for. The 30 Sep SPY ticket sat at 1.48x.
  if (priceCheck && priceCheck.ratio != null && priceCheck.ratio >= 1.30 && !priceCheck.arb) {
    warnings.push(`Paying ${priceCheck.ratio.toFixed(1)}x fair value `
      + `(${priceCheck.cost.toFixed(2)} vs ${priceCheck.fair.toFixed(2)} modelled at spot) — `
      + `the structure has to appreciate ${(priceCheck.cost - priceCheck.fair).toFixed(2)} `
      + `before the trade is even`);
  }
  if (vixGap < -0.10) warnings.push('VIX1D cheap — favour long gamma (BWB, Long Condor)');
  if (vixGap > 0.25) warnings.push('VIX1D extremely rich — verify no event risk');
  if (vixHigh) warnings.push('VIX >25 — half-size override');
  if (setup === 'B Setup') warnings.push('B setup — half Kelly');
  if (sizing && sizing.capsAtZero.includes('cvar')) warnings.push(`CVaR cap: one contract's bad day ($${Math.round(sizing.cvar.each)}) is over ${sizing.cvar.pct}% of the bankroll — too big for this account`);
  if (sizing && sizing.capsAtZero.includes('bp')) warnings.push(`Buying power cap: ${sizing.bp.room > 0 ? 'less than one contract of room' : 'already over'} the ${sizing.bp.band.hi}% band at this VIX — new trades should wait`);
  if (!missingSize && kelly <= 0) warnings.push('Kelly negative — edge insufficient, minimum 1 contract');
  if (moveConsumed > 0.90 && isSkewed && !pinLike) warnings.push('Move >90% consumed — avoid chasing directional');
  if (moveConsumed > 0.80 && isCompressing) warnings.push('Vol exhausted + compression — butterfly/BWB territory');
  if (vwapOverextended) warnings.push(`Price ${(vwapDistPctEM*100).toFixed(0)}% EM from VWAP — pullback risk`);
  if (diverges) warnings.push(`${slope5.source === 'ema' ? '5-min EMA' : 'VWAP trend'} ${slopeDirection} but only ${(vwapAccept*100).toFixed(0)}% of the last hour closed above VWAP — trend not being held`);
  if (emDisagree && emVolGap != null) warnings.push(`EM sources disagree on a like-for-like basis: straddle implies ${emStraddleSessionVol.toFixed(1)}% session vol vs VIX1D ${vix1d}% (${emVolGap>0?'+':''}${(emVolGap*100).toFixed(0)}%) — check the feed or an event`);
  else if (emDisagree && emManualGap != null) warnings.push(`Manual EM ${em.toFixed(1)} is ${emManualGap>0?'+':''}${(emManualGap*100).toFixed(0)}% vs the VIX1D session EM ${emSessionModel.toFixed(1)} — move-consumed and every "% EM" score run off the manual number, but P(max loss) — and therefore EV and Trade Confidence — runs off the VIX1D ruler`);
  // An ITM-shifted debit vertical buys P(profit) with intrinsic value. Past a point
  // there is nothing left to win: the intrinsic floor alone tells you the ceiling on
  // max profit, so flag it here rather than letting the fill deliver the news.
  if (vertVariants && vertVariantId !== 'engine') {
    const v = vertVariants.find(x => x.id === vertVariantId);
    if (v && v.rrCeil != null && v.rrCeil < 0.25) {
      warnings.push(`${v.label}: long leg ${v.intrinsic.toFixed(2)} ITM on a ${v.width.toFixed(2)} wide spread `
        + `— max profit is at best ${v.maxProfitCeil.toFixed(2)} against ${v.intrinsic.toFixed(2)} at risk `
        + `(${v.rrCeil.toFixed(2)}:1 before time value). The shift has priced out the upside`);
    } else if (v && v.otmEM != null && v.otmEM > 2.5) {
      warnings.push(`${v.label}: short strike ${v.otmEM.toFixed(1)}× ${v.otmRuler === 'IVX' ? 'the IVX EM' : 'EM remaining'} OTM — credit will be negligible`);
    }
  }
  // ── Scheduled macro events (Aug 2026) ──
  // Warn-only by design: a release is a fact about the day, not a verdict on the
  // structure. Timing is the whole point — an 08:30 print is already out before a
  // 0DTE is ever traded, while a 14:00 FOMC lands mid-position. The module also
  // reports what it CANNOT see (no BLS dates, stale file), because on a ticket an
  // empty calendar and a clear calendar look identical.
  // Warnings gate the decision; notices never do. Coverage gaps (no BLS dates, a
  // stale file, a horizon short of expiry) are notices — routing them through
  // `warnings` pinned EVERY ticket at "Trade with caution" while the gap existed,
  // which is how a warning system gets ignored.
  const _et = nowET();
  const _ev0 = eventRisk0DTE(_et.dateISO, _et.minutes);
  _ev0.warnings.forEach(w => warnings.push(w));
  const notices = [..._ev0.notices];
  // Earnings (Oct 2026): a single stock's report, or a big index name's, reacting
  // today. inputs.earnings comes from the bridge (Nasdaq calendar); warn-only.
  const earningsRisk = earningsRisk0DTE({ underlying, todayISO: _et.dateISO, earnings: inputs.earnings });
  earningsRisk.warnings.forEach(w => warnings.push(w));
  earningsRisk.notices.forEach(n => notices.push(n));

  // ── Delta cross-check (R-49, Oct 2026) ──
  // The EM ruler has no skew; the short legs' live deltas do. A short outside its delta
  // band, or a typed POP more than 10 points from the delta-implied one, is a warning —
  // it is a statement about THIS trade. Needs the per-leg greeks from Fetch Greeks
  // (inputs.legGreeks); silent without them, and switched off in the final hour.
  const deltaCheck = deltaCrossCheck({ legs, strat: legStrat, horizon: '0dte',
    legGreeks: inputs.legGreeks || null, pop, hoursLeft: hours, price });
  deltaCheck.warnings.forEach(w => warnings.push(w));
  deltaCheck.notices.forEach(n => notices.push(n));
  // Listed strikes: what the fit did, and any hand-typed strike today's chain lacks.
  const unlisted0 = listed0 ? unlistedLegs(legs, listed0) : [];
  if (unlisted0.length) warnings.push(`Not listed for today's expiry: ${unlisted0.map(l => l.strike + (/put/i.test(l.label) ? 'P' : 'C')).join(', ')} — TWS cannot fill these strikes`);
  if (listedFit && listedFit.skipped) notices.push(`Listed strikes not used (${listedFit.skipped}) — strikes stay on the standard grid; check them in TWS`);
  else if (listedFit) notices.push(`Strikes fitted to today's listed chain (${listedFit.moves.map(m => m.from + '→' + m.to).join(', ')})${listedFit.equalWings ? ` — wings ${listedFit.equalWings} wide both sides` : ''}`);
  // The same structure with its shorts at the target delta — the alternative the panel
  // offers (Both) or applies (Delta). Estimated here; the panel confirms it against a
  // live bracket before applying. T only backs the IV fallback.
  const deltaPlan = deltaCheck.applicable && Array.isArray(inputs.legGreeks) && inputs.legGreeks.length
    ? deltaStrikePlan({ legs, strat: legStrat, horizon: '0dte', price, legGreeks: inputs.legGreeks,
        T: (inputs.hoursToBell > 0 ? inputs.hoursToBell : (hours > 0 ? hours + 1 : 6.5)) / 8760, underlying, listed: listed0 })
    : null;
  if (onSwapped) warnings.push(`ES overnight High/Low entered swapped (High ${esOvernightHigh} < Low ${esOvernightLow}) — corrected to a ${overnightRange.toFixed(1)} pt range for scoring; fix the inputs`);

  // ── Fly profit band in the market's units (F1, Oct 2026) ──
  // Band vs the move still to come (remaining SD) and vs the day's ±EM; warns when the
  // band is a sliver of the day — a late entry or a quiet-priced day.
  const flyBandR = (isDebitBfly && legs.length >= 3)
    ? flyBand({ legs, price, sdLeft: emRemaining, sdDay: emSession, net: netCreditDebit }) : null;
  if (flyBandR && flyBandR.lo != null && flyBandR.hi != null && flyBandR.pctOfDay != null && flyBandR.pctOfDay < BAND_THIN_PCT_OF_DAY) {
    warnings.push(`Profit band ${flyBandR.lo.toFixed(1)}–${flyBandR.hi.toFixed(1)} is only ${Math.round(flyBandR.pctOfDay * 100)}% of today's ±EM `
      + `(±${flyBandR.halfSD.toFixed(1)} SD of the move left, ${Math.round(flyBandR.pInside * 100)}% to finish inside) — late or quiet-priced; little room for the day to move`);
  }

  // ── 0DTE credit verticals: minimum credit and short-strike room (V3 / V1, Oct 2026) ──
  if (creditVerticalSide(legStrat) !== 0 && legs.length === 2 && price > 0) {
    const w = Math.abs(legs[0].strike - legs[1].strike);
    if (netCreditDebit > 0 && w > 0 && netCreditDebit / w < MIN_CREDIT_FRAC_0DTE) {
      warnings.push(`Credit ${netCreditDebit.toFixed(2)} is ${(netCreditDebit / w * 100).toFixed(1)}% of the ${w}-wide spread — under the `
        + `${Math.round(MIN_CREDIT_FRAC_0DTE * 100)}% floor ($${Math.round(netCreditDebit * 100)} to win, $${Math.round((w - netCreditDebit) * 100)} at risk). Move the short one strike closer, or pass`);
    }
    const sh = legs.find(l => /short/i.test(l.label || ''));
    if (sh && emRemaining > 0) {
      const room = Math.abs(sh.strike - price) / emRemaining;
      if (room < SHORT_MIN_EM_0DTE) warnings.push(`Short ${sh.strike} is ${room.toFixed(2)}× the move left from spot — closer than ${SHORT_MIN_EM_0DTE}×: an ordinary push reaches it`);
    }
  }

  // Debit/wing ratio check for butterflies
  if (isDebitBfly && D > 0 && netCreditDebit < 0) {
    const debitWingRatio = Math.abs(netCreditDebit) / (editedWingWidth ?? D);
    if (debitWingRatio > 0.55) {
      blockers.push(`Debit ${(debitWingRatio*100).toFixed(0)}% of wing width — too expensive (>55%)`);
    } else if (debitWingRatio > 0.40) {
      warnings.push(`Debit ${(debitWingRatio*100).toFixed(0)}% of wing width — marginal value (40-55%)`);
    }
  }
  if (overextendedWarning) warnings.push('Strong direction + overextended — consider pullback');
  if (hasOvernight && overnightMovePct > 0.60 && isSkewed) warnings.push(`Overnight consumed ${(overnightMovePct*100).toFixed(0)}% EM — limited room`);
  if (trendPattern === 'continuation' && totalDirConsumed > 0.80) warnings.push('Continuation trend — ' + (totalDirConsumed*100).toFixed(0) + '% consumed directionally — avoid chasing');
  if (trendPattern === 'reversal' && moveConsumedDir > 0.30) warnings.push('Reversal detected — overnight ' + overnightDir + ' but cash ' + cashDir + ' — confirm before directional');

  // ═══════════════════════════════════════
  //  TRADE CONFIDENCE (0-100) — gated, not additive
  //  Distinct from Setup Quality ("is this a clean pattern?") and from the
  //  additive composite Score in the panel. Confidence answers the different
  //  question: "should I risk money on this NOW?" It multiplies Setup Quality
  //  by three gates ∈ [0,1] so ONE fatal flaw (negative EV, a direction/
  //  structure conflict, or a catastrophic reward:risk) SINKS the number
  //  instead of being averaged away. The additive composite can't do this: a
  //  near-100 vol-sizing scalar props up a −$1000-EV trade to a middling 48.
  // ═══════════════════════════════════════
  const confConflicts = [];  // { tag, label, severity: 'high' | 'low' }

  // Does the structure need price CONTAINED (condors, butterflies) or does it
  // want a MOVE (reversed condor, debit directional spreads)?
  const wantsMove = isReversed || isDebitSpread;
  // A credit vertical is neither: it needs price to stay on ONE side of its short
  // strike, so direction is judged against that side, not against containment.
  const cvSide = creditVerticalSide(legStrat);
  const isCreditVertical = cvSide !== 0;
  const cvAligned = isCreditVertical && dirScore !== 0 && Math.sign(dirScore) === cvSide;
  const wantsContainment = !wantsMove && !isCreditVertical;

  // ── EdgeGate: positive expectancy, on a single continuous curve ──
  // EV is normalised by CAPITAL AT RISK, not by max profit (Jul 2026). The old
  // ev/win form amplified any bleed on structures with a small max profit — i.e.
  // every butterfly — so a −$40 EV on $403 of risk (a 10% bleed) read like −13.5%
  // and nearly halved confidence. risk is the invariant; win is not.
  // Also removes the cliff: the old form jumped 0.55 → 0.70 as EV crossed zero,
  // a 28% confidence swing on a $1 move in a number built from estimated capture
  // fractions. Now one straight line through 0.75 at EV = 0.
  //   EV = +16% of risk → 1.00 · EV = 0 → 0.75 · EV = −16% of risk → 0.50
  let edgeGate;
  if (missingSize || risk <= 0) {
    edgeGate = 0.5;                                              // unknown → neutral
  } else {
    const evRatio = ev / risk;                                   // + edge, − bleed
    edgeGate = Math.max(0.06, Math.min(1, 0.75 + evRatio * 1.6));
  }

  // ── PayoffGate: broken-geometry floor only (NOT a second edge charge) ──
  // EV — and therefore edgeGate — already prices reward:risk against probability;
  // that is the whole point of an expectancy number. The old ladder charged for
  // low reward:risk a second time, so a high-POP structure paid twice for the same
  // fact (edge 0.47 × payoff 0.78 = 0.37 before coherence). This now only bites
  // when the geometry is genuinely broken (rr < 0.20). (Jul 2026)
  // Reward:risk now comes from the STRUCTURE (payoff max profit / max loss), not from
  // the typed win/risk. Those two are sizing inputs: nothing forces them to describe
  // the strikes on screen, and when strikes are edited or a variant is picked they are
  // not re-typed, so the gate was scoring a trade nobody was placing — 150:1 on a
  // spread whose real geometry was 0.00:1. The typed pair stays as the fallback for
  // when the payoff cannot be built (no price, fewer than two legs).
  let payoffGate = 1;
  const structRR = (payoff && payoff.maxProfit > 0 && payoff.maxLoss < 0)
    ? payoff.maxProfit / Math.abs(payoff.maxLoss) : null;
  const rr = structRR != null ? structRR : (win > 0 && risk > 0 ? win / risk : null);
  if (rr != null) {
    payoffGate = rr >= 0.20 ? 1.00 : rr >= 0.12 ? 0.90 : rr >= 0.06 ? 0.72 : 0.55;
    if (rr < 0.12) confConflicts.push({ tag: 'Reward:Risk',
      label: `Reward:risk ${rr.toFixed(2)}${structRR != null ? ' from the strikes' : ' from typed win/risk'}`
        + ` — one loss erases ${Math.round(1 / rr)} wins`, severity: 'high' });
  }

  // ── CoherenceGate: do direction, vol regime and structure agree? ──
  // The layer the additive Score entirely lacks. Each contradiction the engine
  // is quietly carrying multiplies confidence down and is surfaced as a chip.
  let coherenceGate = 1;
  // A SKEWED fly (BWB / Asymmetric) puts its max-loss (broken/wide) wing on ONE
  // side. When the strong directional signal points at the fly's CHEAP side — i.e.
  // AWAY from the broken wing — the skew has ALREADY leaned to fade that move, so
  // the raw-direction containment penalty double-counts a risk the structure prices
  // in. Soften it. Full penalty still applies when the signal points AT the risk
  // wing (continuation) or for symmetric flies (both tails exposed). (Jul 2026)
  const isSkewedFly = ['Broken wing butterfly', 'Asymmetric butterfly'].includes(legStrat);
  let skewFadesSignal = false;
  if (isSkewedFly && dirScore !== 0 && legs.length >= 3) {
    const ks = [...new Set(legs.map(l => l.strike))].sort((a, b) => a - b);
    const bodyK = ks[Math.floor(ks.length / 2)];
    const riskWingUp = (ks[ks.length - 1] - bodyK) > (bodyK - ks[0]); // broken/wide wing up?
    skewFadesSignal = riskWingUp !== (dirScore > 0);                  // signal points away from it
  }
  // (a) Direction ↔ structure — a containment structure fears strong conviction,
  //     UNLESS the fly's skew already fades that direction (partial conflict only).
  if (wantsContainment && Math.abs(dirScore) >= 2) {
    coherenceGate *= skewFadesSignal ? 0.70 : 0.50;
    confConflicts.push({ tag: 'Direction↔Structure',
      label: skewFadesSignal
        ? `${dirLabel}, but ${legStrat} skews to fade it — partial conflict`
        : `${dirLabel} signal, but ${legStrat} needs price contained`,
      severity: skewFadesSignal ? 'low' : 'high' });
  } else if (wantsContainment && Math.abs(dirScore) === 1) {
    coherenceGate *= skewFadesSignal ? 0.92 : 0.85;             // mild bias on a pin — minor
  } else if (wantsMove && dirScore === 0) {
    coherenceGate *= 0.7;
    confConflicts.push({ tag: 'Direction↔Structure',
      label: `${legStrat} needs a move, but direction is neutral`, severity: 'low' });
  } else if (isCreditVertical && !cvAligned) {
    // Aligned credit verticals carry no direction penalty (Oct 2026). Against the
    // read, the signal points straight at the short strike.
    if (dirScore === 0) {
      coherenceGate *= 0.85;
      confConflicts.push({ tag: 'Direction↔Structure',
        label: `${legStrat} leans one way, but direction is neutral`, severity: 'low' });
    } else {
      coherenceGate *= Math.abs(dirScore) >= 2 ? 0.50 : 0.70;
      confConflicts.push({ tag: 'Direction↔Structure',
        label: `${dirLabel} signal points at the short strike of the ${legStrat}`, severity: 'high' });
    }
  }
  // (b) Vol ↔ structure — the engine's own "cheap VIX1D → favour long gamma"
  //     warning fires against SELLING premium into cheap short-term vol.
  if (vixGap < -0.10 && isCredit) {
    coherenceGate *= 0.6;
    confConflicts.push({ tag: 'Vol↔Structure',
      label: `Selling premium into cheap short-term vol (VIX1D ${(vixGap * 100).toFixed(0)}%)`, severity: 'high' });
  }
  // (c) Regime ↔ structure — a trend/continuation day undermines containment
  if (wantsContainment && trendPattern === 'continuation') {
    coherenceGate *= 0.8;
    confConflicts.push({ tag: 'Regime↔Structure',
      label: 'Continuation/trend day vs a containment structure', severity: 'low' });
  } else if (isCreditVertical && !cvAligned && dirScore !== 0 && trendPattern === 'continuation') {
    // A continuation day running against the short strike; aligned is what it wants.
    coherenceGate *= 0.8;
    confConflicts.push({ tag: 'Regime↔Structure',
      label: `Continuation day running toward the ${legStrat}'s short strike`, severity: 'low' });
  }

  // ── Composite (gated, multiplicative) ──
  const confRaw = setupScore * edgeGate * coherenceGate * payoffGate;
  const tradeConfidence = missingSize ? null : Math.max(0, Math.min(100, Math.round(confRaw)));
  const confidenceTier = tradeConfidence == null ? '--'
    : tradeConfidence >= 70 ? 'High'
    : tradeConfidence >= 50 ? 'Moderate'
    : tradeConfidence >= 30 ? 'Low'
    : tradeConfidence >= 15 ? 'Weak' : 'Avoid';

  // Binding gate → the single reason confidence is capped (for the UI one-liner).
  const confGates = [
    { v: edgeGate, msg: (win > 0 && ev < 0) ? `Negative EV ($${Math.round(ev)})` : 'Thin edge' },
    { v: coherenceGate, msg: confConflicts.find(c => c.tag.includes('↔'))?.label || 'Signal conflict' },
    { v: payoffGate, msg: rr != null ? `Reward:risk ${rr.toFixed(2)}` : 'Payoff' }
  ];
  const bindingGate = confGates.reduce((a, b) => (b.v < a.v ? b : a));
  const confidenceDriver = missingSize
    ? 'Enter sizing to score confidence'
    : tradeConfidence >= 50
      ? `Carried by ${ev > 0 ? `EV +$${Math.round(ev)}` : 'a clean setup'} · coherent signals`
      : `Limited by ${bindingGate.msg}`;

  // ── Decision ──
  let decision, decisionClass;
  if (hardBlocker) { decision = 'No trade'; decisionClass = 'nogo'; }
  else if (setup === 'No setup') { decision = 'No trade'; decisionClass = 'nogo'; }
  else if (missingSize || bestRating === 'POOR' || blockers.length) { decision = missingSize ? 'Enter sizing' : 'Review signals'; decisionClass = 'nogo'; }
  else if (warnings.length) { decision = 'Trade with caution'; decisionClass = 'warn'; }
  else { decision = 'Trade'; decisionClass = 'go'; }

  return {
    gammaFix,
    // Signals
    vixGap, vixGrade, vixImplic, emVIX, emV1D, gapBandIdx,
    dirScore, dirLabel, aboveVWAP, vwapDiff,
    slope, slopeDirection, slope5, emaTrend: emaOn ? emaTrend : null, dirCapped, vwapDistPctEM, vwapOverextended, confirmed, diverges,
    vwapAccept: hasAccept ? vwapAccept : null, acceptLabel, em30,
    rm, rmRatio, comp, isCompressing,
    gamDist, regime, regimeConds, regimeCommentary,
    // Overnight
    overnightMove, overnightDirMove, overnightRange, overnightDir, overnightRangePct, overnightMovePct,
    onSwapped, onHigh, onLow,
    cashMove, cashDirMove, cashDir, gapAtOpen,
    moveConsumed, moveConsumedDir, moveConsumedRange, volRemaining,
    totalDirConsumed, totalRangeConsumed,
    trendPattern, trendStrength,
    // Strategy
    ratings: sorted, bestStrat, bestRating, legStrat, overrideStrategy, runnerUp, tiebreakApplied, flyForm,
    // Strikes (legs = post-override; engineLegs = the engine's own suggestion)
    legs, engineLegs, strikeOrderWarning, listedFit, listedOk: !!listed0,
    vertVariants, vertVariant: vertVariantId, priceCheck, flyBand: flyBandR,
    deltaCheck, deltaPlan,
    eventsToday: _ev0.events, notices, earningsRisk,
    wingTxt, skewNote, emIsStraddle, emDetail, D, baseDistance, distMult, bodyShift,
    ivxEM, em365V1D, em365VIX, creditW, exitTarget,
    holdToExpiry, pullbackFrac, pullbackApplied: isSpread ? vBufFrac : 0,
    // Expected move — two rulers, presented separately (Jul 2026)
    emRemaining, emSession, emSessionModel, emStraddleSD, emStraddleSessionVol,
    emVolGap, emManualGap, emDisagree, emLegacy, emScaleShift, sessionFrac,
    emRemainingDetail, emSessionDetail, emAgreeDetail,
    // What move-consumed WOULD have read on the old single-ruler EM (approximate:
    // linear in 1/EM, and the ES leg of combinedEM is not rescaled).
    moveConsumedLegacy: Math.min(1.5, moveConsumed * emScaleShift),
    profitLocus,
    // Scoring
    setupScore, setup, criteria,
    pMaxLoss, pMaxLossLow, pMaxLossHigh, pMaxLossModel, pMaxLossDelta, pMaxLossSource,
    pMaxLossBasis,
    // Kelly (Sharpe-adjusted)
    frictions,
    kelly, rawKelly, adjustedKelly, kellyDollar, kellyOverRisk, popMargin, bePop, wlRatio, kellyContracts, contractsOverride, sizingModel: "adjusted", sizing, cvar95: cvarEach0,
    evPerCvar: cvarEach0 > 0 && Number.isFinite(ev) ? ev / cvarEach0 : null,
    losingRun: cvarEach0 == null ? null : losingRun({ lossEach: contracts * risk, capital: bankroll, pLoss: 1 - winP }),
    volFactor, sharpeFactor, sharpeProxy, stratModifier, stratModReason,
    fullC, halfC, vixOvC, contracts, maxRisk, vixHigh,
    // EV & Payoff
    ev, evBasis, payoff, targetCredit, targetLabel, targetLow, targetHigh, targetMax, targetIsCredit,
    // Fair Value
    fairValueScore, fairValueGrade, volScore, volGrade, structScore, structGrade,
    regimeScore, regimeGrade, ivHvRatio, fvWeightVol, fvWeightStruct, fvWeightRegime,
    // Greeks
    greeks,
    // Trade Confidence (gated — see block above)
    tradeConfidence, confidenceTier, confidenceDriver, confConflicts,
    edgeGate, coherenceGate, payoffGate,
    // Decision
    decision, decisionClass, hardBlocker, blockers, warnings, missingSize,
    behaviour: MARKET_BEHAVIOUR_0DTE[legStrat] || ''
  };
}
