/* Accepted suggestion "learn-grid-put" (Dec 2026): 0DTE bull put spreads, short at the
   VIX1D EM, hold to expiry. Bear call spreads stay at the IVX EM; since the accepted "learn-grid-call" they hold to expiry on cash-settled indices. */
import { describe, it, expect } from 'vitest';
import { calc0DTE } from '../engine/calc0dte';

const base = { price: 7410, high: 7421, low: 7398, vwap5: 7409, vwap5_30: 7409, vwapRoll30: 7410, vwapRoll30Prior: 7409,
  vwapAccept: 0.5, atr: 61, em: 38, atr5: 6.5, atr2h: 22, gamStrike: 0, vix: 15.8, vix1d: 12.9, esOvernightHigh: 7430,
  esOvernightLow: 7388, esClose: 7415, priorDayClose: 7398, cashOpen: 7400, esEM: 40, overnightStale: false,
  bankroll: 25000, startBR: 25000, maxLoss: 600, maxOpen: 900, theta: 38, delta: -4, gamma: -0.2, hours: 5.5,
  underlying: 'SPX', overrideStrategy: 'Bull put spread', overrideStrikes: null, vertVariant: 'engine', historyByStrategy: null,
  emSource: 'vix', straddleCall: 0, straddlePut: 0, straddleHaircut: 1.2533, netCreditDebit: 3.5, win: 350, risk: 1650, pop: 85,
  commissionPerContract: 0 };
const shortOf = r => r.legs.find(l => /short/i.test(l.label)).strike;
const longOf = r => r.legs.find(l => /long/i.test(l.label)).strike;

describe('0DTE bull put spreads at the VIX1D EM', () => {
  it('puts the short at the time-scaled VIX1D EM below spot, a fixed width', () => {
    const r = calc0DTE(base);
    const v1d = r.ivxEM / 0.63;                                        // no straddle: IVX is 0.63 × the time-scaled VIX1D EM
    const buf = r.ivxEM * (r.pullbackFrac || 0);                       // the pullback buffer, unchanged
    expect(Math.abs(7410 - v1d - buf - shortOf(r))).toBeLessThanOrEqual(2.5);
    expect(shortOf(r)).toBe(7360);
    expect(shortOf(r) - longOf(r)).toBe(20);
    expect(r.vertVariants[0]).toMatchObject({ id: 'engine', label: 'VIX1D EM' });
    expect(r.vertVariants.map(v => v.id)).toEqual(['engine', 'ivx', 'half1d']);
  });

  it('is further out than the IVX EM, which stays one tap away', () => {
    const def = calc0DTE(base), ivx = calc0DTE({ ...base, vertVariant: 'ivx' });
    expect(shortOf(def)).toBeLessThan(shortOf(ivx));
    expect(shortOf(ivx)).toBe(7380);
    expect(ivx.exitTarget).toMatchObject({ target: 25 });          // the old default keeps its target
  });

  it('holds to expiry on a cash-settled index: no profit target', () => {
    const r = calc0DTE(base);
    expect(r.exitTarget).toMatchObject({ hold: true, target: null });
    expect(r.exitTarget.why).toMatch(/VIX1D EM, cash-settled: hold to expiry/);
  });

  it('keeps a profit target where shares settle (assignment risk)', () => {
    const q = calc0DTE({ ...base, underlying: 'SPY', price: 741, high: 742.1, low: 739.8, vwap5: 740.9, vwap5_30: 740.9,
      vwapRoll30: 741, vwapRoll30Prior: 740.9, cashOpen: 740, priorDayClose: 739.8, atr: 6.1, em: 3.8, atr5: 0.65, atr2h: 2.2 });
    expect(q.exitTarget.hold).toBeFalsy();
    expect(q.exitTarget.target).toBeGreaterThan(0);
  });

  it('reads the plan’s "em1d" as the same anchor', () => {
    const r = calc0DTE({ ...base, vertVariant: 'em1d' });
    expect(r.vertVariant).toBe('engine');
    expect(shortOf(r)).toBe(shortOf(calc0DTE(base)));
  });

  it('leaves bear call spreads at the IVX EM (held on a cash-settled index, accepted learn-grid-call)', () => {
    const c = calc0DTE({ ...base, overrideStrategy: 'Bear call spread' });
    expect(Math.abs(shortOf(c) - 7410 - c.ivxEM)).toBeLessThanOrEqual(2.5);
    expect(c.vertVariants[0]).toMatchObject({ id: 'engine', label: 'IVX EM' });
    expect(c.exitTarget).toMatchObject({ hold: true, target: null });
  });
});
