/* 45DTE iron condor and credit spread wings are half the expected move wide (16 Dec 2026,
   claude/45dte-strike-width-backtest-dec2026.md). The shorts do not move; the max loss per
   contract grows, so the sizing comes out smaller. */
import { describe, it, expect } from 'vitest';
import { calc45DTE, WING_45 } from '../engine/calc45dte.js';
import { scanCalcInputs } from '../engine/scanInputs.js';
import { deltaStrikePlan } from '../engine/deltaStrikes.js';

const run = (u, price, iv, extra = {}) => calc45DTE({ ...scanCalcInputs('45dte', u, { price, vix: 22, ivr: 50, iv, hv: iv - 3, ivFront: iv - 1, ivBack: iv + 1, outlook: 'neutral' }), ...extra });
const em = (price, iv) => price * iv / 100 * Math.sqrt(45 / 365);

describe('45DTE wings', () => {
  it('is half the expected move', () => { expect(WING_45).toBe(0.5); });

  it('iron condor: shorts stay 0.8 of the move out, each wing is half the move, both the same', () => {
    const r = run('SPY', 694, 20, { overrideStrategy: 'Iron Condor - Normal' });
    const [lp, sp, sc, lc] = r.legs.map(l => l.strike);
    const m = em(694, 20);
    expect(sp).toBe(Math.round(694 - 0.8 * m));
    expect(sc).toBe(Math.round(694 + 0.8 * m));
    expect(sp - lp).toBe(Math.round(0.5 * m));
    expect(lc - sc).toBe(sp - lp);
    expect(sp - lp).toBeGreaterThan(2 * Math.round(0.2 * m));           // it was a fifth of the move
  });

  it('credit spread: short half the move out, long one wing further, on either side', () => {
    const m = em(694, 20);
    const put = run('SPY', 694, 20, { overrideStrategy: 'Credit spread' });
    expect(put.legs.map(l => l.label)).toEqual(['Short put', 'Long put']);
    expect(put.legs[0].strike).toBe(Math.round(694 - 0.5 * m));
    expect(put.legs[0].strike - put.legs[1].strike).toBe(Math.round(0.5 * m));
    const call = run('SPY', 694, 20, { overrideStrategy: 'Credit spread', outlook: 'bearish' });
    expect(call.legs.map(l => l.label)).toEqual(['Short call', 'Long call']);
    expect(call.legs[1].strike - call.legs[0].strike).toBe(Math.round(0.5 * m));
  });

  it('SPX wings land on the 5-point grid', () => {
    const r = run('SPX', 6963, 20, { overrideStrategy: 'Iron Condor - Normal' });
    for (const l of r.legs) expect(l.strike % 5).toBe(0);
    expect(r.legs[1].strike - r.legs[0].strike).toBe(245);
  });

  it('the other structures keep their strikes', () => {
    const m = em(694, 20), R = Math.round;
    const jade = run('SPY', 694, 20, { overrideStrategy: 'Jade lizard' }).legs.map(l => l.strike);
    expect(jade).toEqual([R(694 - 0.5 * m), R(694 - 0.8 * m), R(694 + 0.8 * m), R(694 + m)]);
    const bull = run('SPY', 694, 20, { overrideStrategy: 'Bull call spread' }).legs.map(l => l.strike);
    expect(bull).toEqual([694, R(694 + 0.5 * m)]);
  });

  it('a further wing is reached less often, and the delta method keeps the width', () => {
    const r = run('SPY', 694, 20, { overrideStrategy: 'Iron Condor - Normal' });
    expect(r.pMaxLoss).toBeLessThan(0.12);                                // was about 17% on the narrow wings
    const w = r.legs[1].strike - r.legs[0].strike;
    const greeks = r.legs.map(l => ({ strike: l.strike, right: /put/i.test(l.label) ? 'P' : 'C', delta: /Short/.test(l.label) ? 0.25 : 0.06, iv: 20 }));
    const plan = deltaStrikePlan({ horizon: '45dte', strat: 'Iron Condor - Normal', legs: r.legs, legGreeks: greeks, price: 694, underlying: 'SPY', T: 45 / 365 });
    const k = plan.legs.map(l => l.strike);
    expect(k[1]).not.toBe(r.legs[1].strike);                              // the short moved to its delta
    expect(k[1] - k[0]).toBe(w);
    expect(k[3] - k[2]).toBe(w);
  });

  it('max loss per contract grows, so the size the engine gives falls', () => {
    // SPY condor: about $635 a contract on the old wings, about $1,680 on these.
    const size = risk => run('SPY', 694, 20, { overrideStrategy: 'Iron Condor - Normal', netCreditDebit: 7.16, win: 716, risk, pop: 80,
      bankroll: 100000, startBR: 100000, maxLoss: 20000, maxOpen: 40000 }).kellyContracts;
    expect(size(1684)).toBeLessThan(size(635));
  });
});
