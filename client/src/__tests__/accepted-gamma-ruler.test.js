/* Accepted suggestion "gamma-ruler" (Dec 2026): measure gamma cost against the hours
   the trade is actually exposed, not a full day's ATR. The block level stays at 2. */
import { describe, it, expect } from 'vitest';
import { calc0DTE, gammaMoveCost, gammaFixFor, MOVE_COST_BANDS } from '../engine/calc0dte';

const raw = {
  underlying: 'SPX', price: '7410', high: '7421', low: '7398', vwap5: '7409', vwap5_30: '7409',
  vwapRoll30: '7410', vwapRoll30Prior: '7409', vwapAccept: '0.5', em: '38', atr5: '6.5', atr2h: '22', atr: '61',
  vix: '15.8', vix1d: '12.9', esOvernightHigh: '7430', esOvernightLow: '7388', esClose: '7415',
  priorDayClose: '7398', cashOpen: '7400', esEM: '40', hours: '3.5',
  theta: '290', delta: '-4', lowerWingDelta: '0.08', upperWingDelta: '0.07',
  emSource: 'straddle', straddleCall: '21.5', straddlePut: '20.8', straddleHaircut: '1.2533',
  bankroll: 25000, startBR: 25000, maxLoss: 600, maxOpen: 900,
  netCreditDebit: '6.36', gamma: '-1.2', win: '636', risk: '3364', pop: '92',
};
const inp = Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, /^(underlying|emSource)$/.test(k) ? v : Number(v)]));

describe('gamma move cost over the hours exposed', () => {
  it('scales the full-day cost by hours left ÷ 6.5, capped at a full day', () => {
    const full = gammaMoveCost(-1.2, 290, 61);
    const two = gammaMoveCost(-1.2, 290, 61, 2);
    expect(full.cost).toBeCloseTo(3.007, 2);
    expect(two.cost).toBeCloseTo(full.cost * 2 / 6.5, 6);
    expect(two.costDay).toBeCloseTo(full.cost, 6);
    expect(gammaMoveCost(-1.2, 290, 61, 9).cost).toBeCloseTo(full.cost, 6);
  });

  it('lets a short-gamma ticket through with two hours left that a full day would block', () => {
    expect(MOVE_COST_BANDS.block).toBe(2.0);
    const late = calc0DTE({ ...inp, hoursToBell: 2 });
    expect(late.blockers).not.toContain('Gamma risk too high');
    expect(late.greeks.gMag).toBeCloseTo(3.007 * 2 / 6.5, 2);
    expect(late.greeks.gMagDay).toBeCloseTo(3.007, 2);     // what the shadow loop records
    const open = calc0DTE({ ...inp, hoursToBell: 6.5 });
    expect(open.blockers).toContain('Gamma risk too high');
  });

  it('falls back to the ticket hours when no clock is passed', () => {
    const r = calc0DTE({ ...inp, hours: 1.5 });
    expect(r.greeks.gMag).toBeCloseTo(3.007 * 1.5 / 6.5, 2);
  });

  it('says which window the cost is measured over', () => {
    const f = gammaFixFor({ cost: 2.4, sd: 30, atr: 48, blocked: true, underlying: 'SPX', legStrat: 'Iron Condor - Normal', hours: 4.5 });
    expect(f.headline).toMatch(/over the 4\.5h left costs 2\.4 days/);
  });
});
