/* Edge score weighting (Dec 2026): every priced verdict records the setup score and the
   five sizing parts, and the learning loop tests other weightings out of sample. */
import { describe, it, expect } from 'vitest';
import { compositeScoreOf, edgeParts, blendEdge, sizingOf, EDGE_SETUP_WEIGHT } from '../engine/edgeScore.js';
import { weightingTest, edgePartsOf, spearman, suggestions, WEIGHT_N } from '../engine/suggest.js';
import { computeScan } from '../utils/multiScan.js';
import { scanShadowRow } from '../engine/scanShadow.js';
import { calc0DTE } from '../engine/calc0dte.js';

// The formula as it stood before it moved (EnginePanel, Jul–Dec 2026).
function oldComposite(res) {
  const setupNorm = res.setupScore || 0;
  if (res.missingSize) return setupNorm;
  const kellyNorm = Math.min(100, ((res.adjustedKelly || 0) / 0.25) * 100);
  const volNorm = Math.min(100, (res.volFactor || 0) * 100);
  const sharpeNorm = Math.min(100, (res.sharpeFactor || 0) * 100);
  const popNorm = Math.min(100, ((res.popMargin || 0) / 2.0) * 100);
  const evRiskBase = res.evBasis?.maxLoss || 0;
  const evPerRisk = evRiskBase > 0 ? (res.ev || 0) / evRiskBase : 0;
  const evNorm = evRiskBase > 0 ? Math.max(0, Math.min(100, 40 + (evPerRisk / 0.08) * 60)) : (res.ev > 0 ? Math.min(100, (res.ev / 200) * 100) : 0);
  return Math.round(setupNorm * 0.40 + ((kellyNorm + volNorm + sharpeNorm + popNorm + evNorm) / 5) * 0.60);
}

const T = { underlying: 'SPX', price: 7410, high: 7421, low: 7398, vwap5: 7409, vwap5_30: 7409, vwapRoll30: 7410, vwapRoll30Prior: 7409, vwapAccept: 0.5, em: 38, atr5: 6.5, atr2h: 22, atr: 61, vix: 15.8, vix1d: 12.9, esOvernightHigh: 7430, esOvernightLow: 7388, esClose: 7415, priorDayClose: 7398, cashOpen: 7400, esEM: 40, hours: 3.5, theta: 250, delta: -4, emSource: 'straddle', straddleCall: 21.5, straddlePut: 20.8, straddleHaircut: 1.2533, bankroll: 25000, startBR: 25000, maxLoss: 600, maxOpen: 900, netCreditDebit: 6.36, gamma: -0.2, win: 636, risk: 3364, pop: 92 };

describe('the edge score and its parts', () => {
  it('scores exactly as before at 40% setup, 60% sizing', () => {
    expect(EDGE_SETUP_WEIGHT).toBe(0.4);
    for (const extra of [{}, { vix1d: 19 }, { pop: 70, netCreditDebit: 3 }, { win: null, risk: null, pop: null }]) {
      const r = calc0DTE({ ...T, ...extra });
      expect(compositeScoreOf(r)).toBe(oldComposite(r));
    }
  });
  it('parts: setup plus five sizing parts on 0–100; none when unpriced', () => {
    const p = edgeParts(calc0DTE(T));
    expect(Object.keys(p).sort()).toEqual(['ev', 'kelly', 'pop', 'setup', 'sharpe', 'vol']);
    Object.values(p).forEach(v => { expect(v).toBeGreaterThanOrEqual(0); expect(v).toBeLessThanOrEqual(100); });
    expect(Math.round(blendEdge(p))).toBeCloseTo(compositeScoreOf(calc0DTE(T)), 0);
    expect(sizingOf({ ev: 80, kelly: 40, vol: 0, sharpe: 0, pop: 0 }, 'ev-kelly')).toBe(60);
    expect(edgeParts(calc0DTE({ ...T, win: null, risk: null, pop: null }))).toBeNull();
  });
  it('scan verdicts record the priced score and parts', () => {
    const D0 = { price: 6800, high: 6812, low: 6788, cashOpen: 6795, em: 52, vix: 16, vix1d: 13.5, atr: 61, atr5: 6.5, atr2h: 22,
      vwap5: 6801, vwap5_30: 6800, vwapRoll30: 6800, vwapRoll30Prior: 6799, priorDayClose: 6790, esClose: 6805, esOvernightHigh: 6820, esOvernightLow: 6780, esEM: 50 };
    const [item] = computeScan('0dte', ['SPX'], { SPX: D0 });
    const row = scanShadowRow({ mode: '0dte', item, expiry: '20261130', session: { dateISO: '2026-11-30', hoursToBell: 5.5 },
      quote: null, source: 'scan-auto', scanAt: new Date('2026-11-30T15:30:00Z') });
    const c = row.inputs.confidence;
    expect(c.edge).toBeTruthy();
    expect(c.edge.setup).toBeCloseTo(row.edgeScore, 0);             // a scan's edge score is its setup score
    expect(c.composite).toBe(Math.round(blendEdge(c.edge)));
    expect(edgePartsOf(row)).toBe(c.edge);
  });
});

// Synthetic verdicts: R driven by EV per risk (signal), while the other parts are noise.
function mulberry(a) { return () => { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
function synth({ days = 20, perDay = 20, signal = 0.4, seed = 97 } = {}) {
  const rnd = mulberry(seed), outs = [];
  for (let d = 0; d < days; d++) {
    const date = `2026-${String(10 + Math.floor(d / 28)).padStart(2, '0')}-${String(d % 28 + 1).padStart(2, '0')}`;
    for (let i = 0; i < perDay; i++) {
      const p = { setup: 30 + rnd() * 60, ev: rnd() * 100, kelly: rnd() * 60, vol: [25, 50, 75, 100][Math.floor(rnd() * 4)], sharpe: 25 + rnd() * 75, pop: rnd() * 100 };
      outs.push({ row: { session_date: date, inputs: { edgeParts: p } }, R: signal * (p.ev - 50) / 50 + (rnd() - 0.5) * 1.2 });
    }
  }
  return outs;
}

describe('the weighting test', () => {
  it('waits for 300 verdicts over 15 sessions, and says so on the panel', () => {
    expect(weightingTest(synth({ days: 10, perDay: 40 }))).toMatchObject({ ready: false, n: 400, sessions: 10 });
    const sg = suggestions([]);
    const w = sg.waiting.find(x => /Edge score weighting/.test(x.what));
    expect(w).toMatchObject({ n: 0, need: WEIGHT_N });
  });
  it('finds a weighting that ranks results better, out of sample and in both halves', () => {
    const t = weightingTest(synth());
    expect(t.ready).toBe(true);
    expect(t.best).toEqual({ w: expect.any(Number), variant: 'ev-kelly' });
    expect(t.best.w).toBeLessThanOrEqual(0.3);
    expect(t.late.best).toBeGreaterThan(t.late.current);
    expect(t.bootShare).toBeGreaterThanOrEqual(0.9);
    expect(t.holds).toBe(true);
    expect(t.floor).toBeTruthy();
  });
  it('keeps today’s weighting when nothing separates results', () => {
    let proposed = 0;
    for (let k = 1; k <= 20; k++) { const t = weightingTest(synth({ signal: 0, seed: k * 97 }), { boot: 200 }); expect(t.ready).toBe(true); if (t.holds) proposed++; }
    expect(proposed).toBeLessThanOrEqual(1);                        // about 1 in 80 on noise
  });
  it('rank correlation', () => {
    expect(spearman([1, 2, 3, 4], [10, 20, 30, 40])).toBeCloseTo(1, 6);
    expect(spearman([1, 2, 3, 4], [4, 3, 2, 1])).toBeCloseTo(-1, 6);
    expect(spearman([1, 2], [1, 2])).toBeNaN();
  });
});
