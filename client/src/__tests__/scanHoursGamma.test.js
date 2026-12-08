/* Scans on the hours actually left, with a modelled gamma reading (Dec 2026, gamma
   gate review item 2). A 13:00 scan was scored as if the whole session were left, and
   no scan verdict carried greeks, so the gamma gate never ran on autotrack's sample. */
import { describe, it, expect } from 'vitest';
import { computeScan } from '../utils/multiScan.js';
import { scanCalcInputs } from '../engine/scanInputs.js';
import { scanShadowRow } from '../engine/scanShadow.js';
import { tradingSession } from '../engine/session.js';

const D0 = { price: 6800, high: 6812, low: 6788, cashOpen: 6795, em: 52, vix: 16, vix1d: 13.5, atr: 61, atr5: 6.5, atr2h: 22,
  vwap5: 6801, vwap5_30: 6800, vwapRoll30: 6800, vwapRoll30Prior: 6799, priorDayClose: 6790, esClose: 6805, esOvernightHigh: 6820, esOvernightLow: 6780, esEM: 50 };
const AT = new Date('2026-11-30T18:00:00Z');   // 13:00 ET

describe('scans on the hours left', () => {
  it('runs on the session clock when given one, as a whole session without', () => {
    const ses = tradingSession(AT);
    expect(ses.hoursLeft).toBe(2);
    expect(ses.hoursToBell).toBe(3);
    const [late] = computeScan('0dte', ['SPX'], { SPX: D0 }, { session: ses });
    expect(late.data.hours).toBe(2);
    expect(late.data.hoursToBell).toBe(3);
    expect(scanCalcInputs('0dte', 'SPX', late.data)).toMatchObject({ hours: 2, hoursToBell: 3 });
    const [open] = computeScan('0dte', ['SPX'], { SPX: D0 });
    expect(open.data.hours).toBeUndefined();
    expect(scanCalcInputs('0dte', 'SPX', open.data).hours).toBe(6.5);
    // Two hours left is a smaller remaining move than a whole session.
    expect(late.result.emRemaining).toBeLessThan(open.result.emRemaining);
  });

  it('records the hours it ran on and a modelled gamma check on the verdict', () => {
    const ses = tradingSession(AT);
    const [item] = computeScan('0dte', ['SPX'], { SPX: D0 }, { session: ses });
    const row = scanShadowRow({ mode: '0dte', item, expiry: '20261130', session: { dateISO: ses.dateISO, hoursToBell: ses.hoursToBell },
      quote: null, source: 'scan-auto', scanAt: AT });
    expect(row.inputs.hours).toBe(2);
    const g = row.inputs.gammaCheck;
    expect(g).toBeTruthy();
    expect(g.basis).toBe('model');
    expect(Number.isFinite(g.gamma)).toBe(true);
    expect(Number.isFinite(g.rvIv)).toBe(true);
    expect(row.moveCost).toBeNull();          // the move_cost column stays TWS-only
  });
});
