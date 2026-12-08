/* Gamma check (Dec 2026, gamma gate review items 1, 2 and 4): which convention a leg's
   theta is in, whether a position's greeks hang together, the greek-free
   real-vs-implied ratio, and modelled greeks for scans. */
import { describe, it, expect } from 'vitest';
import { bsLeg, legTheta, thetaConvention, consistency, realVsImplied, modelledGreeks, gammaCheckOf, CONSISTENCY_BAND } from '../engine/gammaCheck';
import { gammaMoveCost, calc0DTE } from '../engine/calc0dte';

const S = 6000, H = 4;                        // 4 h to the bell
const T = H / (24 * 365);
const IV = 0.15;

describe('leg theta convention', () => {
  const leg = bsLeg(S, 6010, T, IV, 'C');
  const base = { strike: 6010, right: 'C', iv: IV * 100, optPrice: +leg.price.toFixed(2) };
  it('reads a Black–Scholes rate per calendar day as bs-calendar', () => {
    const c = legTheta({ ...base, theta: leg.thetaYr / 365 }, { spot: S, hoursToBell: H });
    expect(c.best).toBe('bs-calendar');
    expect(c.ratio).toBeCloseTo(1, 2);
  });
  it('reads minus the extrinsic value as extrinsic', () => {
    const c = legTheta({ ...base, theta: -(leg.price - leg.intrinsic) }, { spot: S, hoursToBell: H });
    expect(c.best).toBe('extrinsic');
  });
  it('takes the convention most legs agree on', () => {
    const rows = [6000, 6010, 6020].map(k => {
      const l = bsLeg(S, k, T, IV, 'C');
      return { strike: k, right: 'C', iv: 15, optPrice: l.price, theta: -(l.price - l.intrinsic) };
    });
    expect(thetaConvention(rows, { spot: S, hoursToBell: H }).label).toBe('extrinsic');
  });
  it('gives nothing without an IV or a theta', () => {
    expect(legTheta({ strike: 6010, right: 'C', theta: -1 }, { spot: S, hoursToBell: H })).toBeNull();
  });
});

describe('consistency and the greek-free ratio', () => {
  it('is 0.5 at the money when theta is minus the extrinsic value', () => {
    const l = bsLeg(S, S, T, IV, 'C');
    const sdLeft = S * IV * Math.sqrt(T);
    expect(consistency(l.gamma, l.price - l.intrinsic, sdLeft)).toBeCloseTo(0.5, 1);
  });
  it('equals move cost divided by consistency, so it needs no greeks', () => {
    const g = -1.2, th = 290, atr = 61, sd = 30, h = 3.5;
    const mc = gammaMoveCost(g, th, atr, h).cost;
    expect(realVsImplied(atr, h, sd)).toBeCloseTo(mc / consistency(g, th, sd), 6);
  });
  it('is null without the inputs', () => {
    expect(consistency(0, 100, 20)).toBeNull();
    expect(realVsImplied(0, 3, 20)).toBeNull();
  });
});

describe('modelled greeks for scans', () => {
  const fly = [{ qty: 1, strike: 5980, right: 'C' }, { qty: -2, strike: 6000, right: 'C' }, { qty: 1, strike: 6020, right: 'C' }];
  it('reads a fly at its body as short gamma that collects decay', () => {
    const m = modelledGreeks(fly, { spot: 6000, sdLeft: 25, hoursToBell: 4 });
    expect(m.gamma).toBeLessThan(0);
    expect(m.theta).toBeGreaterThan(0);
    expect(m.basis).toBe('model');
  });
  it('bundles a modelled check with its move cost kept apart from TWS readings', () => {
    const c = gammaCheckOf({ legs: fly, atr: 60, hoursLeft: 4, sdLeft: 25, spot: 6000, hoursToBell: 4 });
    expect(c.basis).toBe('model');
    expect(c.short).toBe(true);
    expect(c.moveCost).toBeGreaterThan(0);
    expect(c.rvIv).toBeCloseTo(realVsImplied(60, 4, 25), 3);
  });
  it('flags a net mixing TWS model legs with bridge-priced legs', () => {
    const c = gammaCheckOf({ gamma: -1, theta: 200, atr: 60, hoursLeft: 4, sdLeft: 25, spot: 6000, hoursToBell: 4,
      legRows: [{ strike: 5980, right: 'C', tickType: 13 }, { strike: 6000, right: 'C', tickType: 'bs' }] });
    expect(c.basis).toBe('tws');
    expect(c.mixed).toBe(true);
    expect(c.legs).toHaveLength(2);
  });
});

describe('the 0DTE engine reads the check', () => {
  const raw = {
    underlying: 'SPX', price: '7410', high: '7421', low: '7398', vwap5: '7409', vwap5_30: '7409',
    vwapRoll30: '7410', vwapRoll30Prior: '7409', vwapAccept: '0.5', em: '38', atr5: '6.5', atr2h: '22', atr: '61',
    vix: '15.8', vix1d: '12.9', esOvernightHigh: '7430', esOvernightLow: '7388', esClose: '7415',
    priorDayClose: '7398', cashOpen: '7400', esEM: '40', hours: '3.5', hoursToBell: '4.5',
    delta: '-4', emSource: 'straddle', straddleCall: '21.5', straddlePut: '20.8', straddleHaircut: '1.2533',
    bankroll: 25000, startBR: 25000, maxLoss: 600, maxOpen: 900,
    netCreditDebit: '6.36', win: '636', risk: '3364', pop: '92',
  };
  const inp = Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, /^(underlying|emSource)$/.test(k) ? v : Number(v)]));
  it('warns when gamma and theta do not hang together, and says so on the fix', () => {
    const r = calc0DTE({ ...inp, gamma: -12, theta: 40 });
    expect(r.greeks.greeksOdd).toBe(true);
    expect(r.greeks.gConsistency).toBeGreaterThan(CONSISTENCY_BAND.hi);
    expect(r.warnings.join(' ')).toMatch(/don't hang together/);
    if (r.gammaFix) expect(r.gammaFix.suspect).toBe(true);
  });
  it('stays quiet when they do', () => {
    // consistency ½·Γ·sd²/Θ inside the band
    const probe = calc0DTE({ ...inp, gamma: -1, theta: 500 });
    const sd = probe.emRemaining;
    const theta = 0.5 * 1 * sd * sd / 0.6;
    const r = calc0DTE({ ...inp, gamma: -1, theta });
    expect(r.greeks.gConsistency).toBeCloseTo(0.6, 2);
    expect(r.greeks.greeksOdd).toBe(false);
    expect(r.warnings.join(' ')).not.toMatch(/don't hang together/);
    expect(r.greeks.rvIv).toBeGreaterThan(0);
  });
});

describe('calibration grouping', async () => {
  const { DIMENSIONS } = await import('../engine/calibration');
  it('groups verdicts by realised ÷ implied move', () => {
    expect(DIMENSIONS.rvIv.keys({ inputs: { gammaCheck: { rvIv: 1.44 } } })).toEqual(['1–1.25×']);
    expect(DIMENSIONS.rvIv.keys({ inputs: { gammaCheck: { rvIv: 0.36 } } })).toEqual(['< 0.8×']);
    expect(DIMENSIONS.rvIv.keys({ inputs: {} })).toEqual([]);
  });
});
