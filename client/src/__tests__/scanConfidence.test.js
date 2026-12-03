/* Confidence on every scan verdict (Dec 2026): the engine re-run sized at the verdict's
   own entry, so autotrack verdicts can be grouped by the score. */
import { describe, it, expect } from 'vitest';
import { winRiskOf, popAtExpiryNormal, scanConfidence } from '../engine/scanConfidence.js';
import { computeScan } from '../utils/multiScan.js';
import { scanShadowRow } from '../engine/scanShadow.js';

const condor = [{ strike: 6700, right: 'P', qty: 1 }, { strike: 6740, right: 'P', qty: -1 }, { strike: 6860, right: 'C', qty: -1 }, { strike: 6900, right: 'C', qty: 1 }];

describe('sizing a structure at a net', () => {
  it('win and risk per contract; null when a leg is uncovered', () => {
    expect(winRiskOf(condor, 2.2)).toEqual({ win: 220, risk: 3780 })   // 40-wide wings less 2.20;
    expect(winRiskOf([{ strike: 100, right: 'C', qty: 1 }, { strike: 110, right: 'C', qty: -1 }], -4)).toEqual({ win: 600, risk: 400 });
    expect(winRiskOf([{ strike: 6860, right: 'C', qty: -1 }], 5)).toBeNull();
    expect(winRiskOf(condor, NaN)).toBeNull();
  });
  it('model win chance at expiry: a condor wide of the move wins most of the time', () => {
    const p = popAtExpiryNormal(condor, 2.2, 6800, 40);
    expect(p).toBeCloseTo(0.879, 2);                     // break-evens 6737.8 / 6862.2, ±1.55 sd
    expect(popAtExpiryNormal(condor, 2.2, 6800, 200)).toBeLessThan(p);
    expect(popAtExpiryNormal(condor, 2.2, 6800, 0)).toBeNull();
  });
});

const D0 = { price: 6800, high: 6812, low: 6788, cashOpen: 6795, em: 52, vix: 16, vix1d: 13.5, atr: 61, atr5: 6.5, atr2h: 22,
  vwap5: 6801, vwap5_30: 6800, vwapRoll30: 6800, vwapRoll30Prior: 6799, priorDayClose: 6790, esClose: 6805, esOvernightHigh: 6820, esOvernightLow: 6780, esEM: 50 };

describe('every scan verdict carries a confidence score', () => {
  it('0DTE: scored at the model entry when there is no quote, and the scan itself is unchanged', () => {
    const [item] = computeScan('0dte', ['SPX'], { SPX: D0 });
    expect(item.result.tradeConfidence).toBeNull();                 // the scan has no sizing
    const row = scanShadowRow({ mode: '0dte', item, expiry: '20261130', session: { dateISO: '2026-11-30', hoursToBell: 5.5 },
      quote: null, source: 'scan-auto', scanAt: new Date('2026-11-30T15:30:00Z') });
    const c = row.inputs.confidence;
    expect(c).toBeTruthy();
    expect(c.basis).toBe('scan-model');
    expect(c.score).toBeGreaterThanOrEqual(0);
    expect(c.score).toBeLessThanOrEqual(100);
    expect(c.win).toBeGreaterThan(0);
    expect(c.risk).toBeGreaterThan(0);
    expect(c.pop).toBeGreaterThan(0);
    expect(c.pop).toBeLessThan(1);
    expect(row.edgeScore).toBe(item.result.setupScore);              // the setup score still goes in edge_score
  });
  it('45DTE: scored on the IV to expiry', () => {
    const [item] = computeScan('45dte', ['SPY'], { SPY: { price: 680, vix: 16, iv: 18, ivr: 45, hv: 15, ivFront: 18, ivBack: 19, skew: 4, termBias: 'contango' } });
    if (!item.result || !item.result.legs || !item.result.legs.length) return;   // no structure for these inputs
    const row = scanShadowRow({ mode: '45dte', item, expiry: '20270115', dte: 42, session: { dateISO: '2026-12-04', hoursToBell: 5 },
      quote: null, source: 'scan-auto', scanAt: new Date('2026-12-04T16:00:00Z') });
    if (row.inputs.confidence) {
      expect(row.inputs.confidence.score).toBeGreaterThanOrEqual(0);
      expect(row.inputs.confidence.basis).toBe('scan-model');
    }
  });
  it('a quoted entry is marked as such, and a failure never stops the verdict being recorded', () => {
    const [item] = computeScan('0dte', ['SPX'], { SPX: D0 });
    expect(scanConfidence({ mode: '0dte', item, legs: condor, net: 2.2, strategy: 'Iron Condor - Normal', quoted: true }).basis).toBe('scan-quote');
    expect(scanConfidence({ mode: '0dte', item, legs: condor, net: 0, strategy: 'x' })).toBeNull();
    expect(scanConfidence({ mode: '45dte', item, legs: condor, net: 2, strategy: 'Calendar' })).toBeNull();
    const broken = { ...item, result: { ...item.result, pMaxLossBasis: null, emRemaining: 0 } };
    const row = scanShadowRow({ mode: '0dte', item: broken, expiry: '20261130', session: { dateISO: '2026-11-30', hoursToBell: 5.5 },
      quote: null, source: 'scan-auto', scanAt: new Date('2026-11-30T15:30:00Z') });
    expect(row).toBeTruthy();
    expect(row.inputs.confidence).toBeNull();
  });
});
