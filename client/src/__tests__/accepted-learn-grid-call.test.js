/* Accepted suggestion "learn-grid-call" (10 Dec 2026): 0DTE bear call spreads, short at
   the IVX EM, hold to expiry. Built on cash-settled indices only, the same line the bull
   puts hold to: a short call on SPY/QQQ/IWM left to expire can be assigned 100 shares. */
import { describe, it, expect } from 'vitest';
import { calc0DTE } from '../engine/calc0dte';
import { liveGridRule, liveGridText } from '../engine/learn';

const base = { price: 7410, high: 7421, low: 7398, vwap5: 7409, vwap5_30: 7409, vwapRoll30: 7410, vwapRoll30Prior: 7409,
  vwapAccept: 0.5, atr: 61, em: 38, atr5: 6.5, atr2h: 22, gamStrike: 0, vix: 15.8, vix1d: 12.9, esOvernightHigh: 7430,
  esOvernightLow: 7388, esClose: 7415, priorDayClose: 7398, cashOpen: 7400, esEM: 40, overnightStale: false,
  bankroll: 25000, startBR: 25000, maxLoss: 600, maxOpen: 900, theta: 38, delta: -4, gamma: -0.2, hours: 5.5,
  underlying: 'SPX', overrideStrategy: 'Bear call spread', overrideStrikes: null, vertVariant: 'engine', historyByStrategy: null,
  emSource: 'vix', straddleCall: 0, straddlePut: 0, straddleHaircut: 1.2533, netCreditDebit: 3.5, win: 350, risk: 1650, pop: 85,
  commissionPerContract: 0 };
const shortOf = r => r.legs.find(l => /short/i.test(l.label)).strike;

describe('0DTE bear call spreads at the IVX EM, hold to expiry', () => {
  it('keeps the short at the IVX EM above spot', () => {
    const c = calc0DTE(base);
    expect(Math.abs(shortOf(c) - 7410 - c.ivxEM)).toBeLessThanOrEqual(2.5);
    expect(c.vertVariants[0]).toMatchObject({ id: 'engine', label: 'IVX EM' });
  });

  it('holds to expiry on a cash-settled index: no profit target', () => {
    const c = calc0DTE(base);
    expect(c.exitTarget).toMatchObject({ hold: true, target: null });
    expect(c.exitTarget.why).toMatch(/IVX EM, cash-settled: hold to expiry/);
  });

  it('keeps a profit target where shares settle (assignment risk)', () => {
    const q = calc0DTE({ ...base, underlying: 'SPY', price: 741, high: 742.1, low: 739.8, vwap5: 740.9, vwap5_30: 740.9,
      vwapRoll30: 741, vwapRoll30Prior: 740.9, cashOpen: 740, priorDayClose: 739.8, atr: 6.1, em: 3.8, atr5: 0.65, atr2h: 2.2 });
    expect(q.exitTarget.hold).toBeFalsy();
    expect(q.exitTarget.target).toBeGreaterThan(0);
  });

  it('keeps the distance target on another strike choice', () => {
    const c = calc0DTE({ ...base, vertVariant: 'half1d' });
    expect(c.exitTarget.hold).toBeFalsy();
    expect(c.exitTarget.target).toBeGreaterThan(0);
  });

  it('the learn grid judges bear calls against the new live rule', () => {
    const grid = [{ side: 'call', anchor: 'IVX', dist: 30 }, { side: 'call', anchor: 'VIX1D', dist: 48 }];
    expect(liveGridRule('call', { underlying: 'SPX', learn: { grid } })).toEqual(['IVX', 'hold']);
    expect(liveGridRule('call', { underlying: 'SPY', learn: { grid } })[1]).not.toBe('hold');
    expect(liveGridText('call', 'cash')).toBe('IVX EM, hold to expiry');
    expect(liveGridText('call', 'share')).toMatch(/^IVX EM, close at 25%/);
  });
});
