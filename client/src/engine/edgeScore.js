// ── The edge score and its parts (Dec 2026) ──
//
// A priced ticket's edge score is a blend of the setup score (market conditions,
// before pricing) and a sizing score: the average of five parts, each on 0–100 —
//   kelly   adjusted Kelly fraction, 25% = 100
//   vol     the VIX1D (or VIX) volatility factor, 1.0 = 100
//   sharpe  the EV-per-risk step factor, 1.0 = 100
//   pop     win chance over break-even win chance, 2× = 100
//   ev      EV per dollar of max loss, 40 at break-even, 100 at +8%
// Until Dec 2026 the blend was fixed at 40% setup, 60% sizing with no evidence for
// either. Every verdict now records the parts (`edgeParts`), so the learning loop
// can test other weightings out of sample (engine/suggest.js, "Edge score
// weighting") and propose one for Lew to accept. The current weighting lives here.

export const EDGE_SETUP_WEIGHT = 0.40;
/** Which parts make the sizing score: 'all' (the five) or 'ev-kelly' (EV per risk and Kelly). */
export const EDGE_SIZING = 'all';
export const SIZING_VARIANTS = { all: ['kelly', 'vol', 'sharpe', 'pop', 'ev'], 'ev-kelly': ['ev', 'kelly'] };

/** The setup score and the five sizing parts of an engine result, or null when it isn't priced. */
export function edgeParts(res, { round = true } = {}) {
  if (!res || res.missingSize) return null;
  const setup = Number(res.setupScore) || 0;
  const r1 = round ? (v => Math.round(v * 10) / 10) : (v => v);
  const evRiskBase = (res.evBasis && res.evBasis.maxLoss) || 0;
  const evPerRisk = evRiskBase > 0 ? (res.ev || 0) / evRiskBase : 0;
  return {
    setup: r1(setup),
    kelly: r1(Math.min(100, ((res.adjustedKelly || 0) / 0.25) * 100)),
    vol: r1(Math.min(100, (res.volFactor || 0) * 100)),
    sharpe: r1(Math.min(100, (res.sharpeFactor || 0) * 100)),
    pop: r1(Math.min(100, ((res.popMargin || 0) / 2.0) * 100)),
    ev: r1(evRiskBase > 0
      ? Math.max(0, Math.min(100, 40 + (evPerRisk / 0.08) * 60))
      : (res.ev > 0 ? Math.min(100, (res.ev / 200) * 100) : 0)),   // fallback: the old $200 anchor
  };
}

/** The sizing score from the parts. */
export function sizingOf(parts, variant = EDGE_SIZING) {
  const keys = SIZING_VARIANTS[variant] || SIZING_VARIANTS.all;
  return keys.reduce((a, k) => a + (Number(parts[k]) || 0), 0) / keys.length;
}

/** Setup weight w, the rest sizing. */
export function blendEdge(parts, w = EDGE_SETUP_WEIGHT, variant = EDGE_SIZING) {
  return w * parts.setup + (1 - w) * sizingOf(parts, variant);
}

/**
 * The banner's edge score. Unpriced → the setup score alone. Pure function of a calc
 * result so the structure-comparison table scores alternatives with the same formula.
 */
export function compositeScoreOf(res) {
  const parts = edgeParts(res, { round: false });
  if (!parts) return (res && res.setupScore) || 0;
  return Math.round(blendEdge(parts));
}
