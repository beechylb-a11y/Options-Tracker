/* Gamma gate vs debit verticals, stale greeks and a drifted ticket (Dec 2026).

   The SPX 7370/7415 bull call of 1 Dec was blocked "Gamma risk too high" at 15:24: the
   ticket was built at 7382.77 from the 10:36 scan, SPX was 7411 (at the short strike),
   and the greeks in the boxes came from the strikes on the ticket before it. The fix
   told the trader to switch to a debit spread. */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { calc0DTE, gammaFixFor } from '../engine/calc0dte';
import { tickerDrift } from '../engine/tickerDrift';
import { review0, expiredBefore } from '../engine/review0';

const raw = {
  underlying: 'SPX', price: '7410', high: '7421', low: '7398', vwap5: '7409', vwap5_30: '7409',
  vwapRoll30: '7410', vwapRoll30Prior: '7409', vwapAccept: '0.5', em: '38', atr5: '6.5', atr2h: '22', atr: '61',
  vix: '15.8', vix1d: '12.9', esOvernightHigh: '7430', esOvernightLow: '7388', esClose: '7415',
  priorDayClose: '7398', cashOpen: '7400', esEM: '40', hours: '3.5',
  theta: '38', delta: '-4', lowerWingDelta: '0.08', upperWingDelta: '0.07',
  emSource: 'straddle', straddleCall: '21.5', straddlePut: '20.8', straddleHaircut: '1.2533',
  bankroll: 25000, startBR: 25000, maxLoss: 600, maxOpen: 900,
  netCreditDebit: '6.36', gamma: '-1.2', win: '636', risk: '3364', pop: '92',
};
const inp = Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, /^(underlying|emSource)$/.test(k) ? v : Number(v)]));

describe('the gamma gate', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date('2026-10-02T15:30:00Z')); });
  afterEach(() => vi.useRealTimers());

  it('still blocks a short-premium structure', () => {
    const r = calc0DTE(inp);
    expect(r.blockers).toContain('Gamma risk too high');
  });
  it('never blocks a debit vertical — a warning with debit-spread advice', () => {
    const r = calc0DTE({ ...inp, overrideStrategy: 'Bull call spread' });
    expect(r.blockers).not.toContain('Gamma risk too high');
    expect(r.gammaFix.blocked).toBe(false);
    expect(r.gammaFix.headline).toMatch(/reads short gamma here/);
    expect(r.gammaFix.steps.map(s => s.kind)).not.toContain('switch');
    expect(r.gammaFix.notFixes).toBe('');
  });
  it('turns the greek gates off when the greeks are for other strikes', () => {
    const r0 = calc0DTE(inp);
    const fetched = r0.legs.map(l => ({ strike: l.strike + 25, right: /put/i.test(l.label) ? 'P' : 'C', delta: 0.2 }));
    const r = calc0DTE({ ...inp, legGreeks: fetched });
    expect(r.blockers).not.toContain('Gamma risk too high');
    expect(r.greeks).toBeNull();
    expect(r.warnings.join(' ')).toMatch(/Greeks are for other strikes/);
    // ...and keeps them when the fetch covers every leg on the ticket.
    const same = r0.legs.map(l => ({ strike: l.strike, right: /put/i.test(l.label) ? 'P' : 'C', delta: 0.2 }));
    expect(calc0DTE({ ...inp, legGreeks: same }).blockers).toContain('Gamma risk too high');
  });
  it('keeps the short-gamma advice for everything else', () => {
    const f = gammaFixFor({ cost: 2.6, sd: 4.4, atr: 6.1, blocked: true, underlying: 'QQQ', legStrat: 'Iron Condor - Normal' });
    expect(f.steps[0].kind).toBe('switch');
  });
});

describe('ticket price vs live', () => {
  it('flags the 1 Dec SPX ticket (7382.77 vs 7411.28, EM left ±41)', () => {
    const d = tickerDrift({ ticketPx: 7382.77, livePx: 7411.28, emRem: 41 });
    expect(d.drift).toBeCloseTo(28.51, 2);
    expect(d.title).toMatch(/Ticket built at 7382\.77 — live is 7411\.28 \(\+28\.51\)/);
    expect(d.detail).toMatch(/0\.7× the expected move/);
  });
  it('stays quiet inside half the move left, or without a live price', () => {
    expect(tickerDrift({ ticketPx: 7400, livePx: 7415, emRem: 41 })).toBeNull();
    expect(tickerDrift({ ticketPx: 7400, livePx: null, emRem: 41 })).toBeNull();
    expect(tickerDrift({ ticketPx: 7400, livePx: 7408, emRem: 0 })).toBeNull();     // under 0.15%
    expect(tickerDrift({ ticketPx: 7400, livePx: 7415, emRem: 0 })).not.toBeNull();
  });
});

describe('open P&L after the bell', () => {
  const legs = [{ strike: 2745, right: 'C', qty: 1, expiry: '20261201' }, { strike: 2760, right: 'C', qty: -2, expiry: '20261201' },
    { strike: 2780, right: 'C', qty: 1, expiry: '20261201' }];
  const p = at => review0({ legs, qtyOpen: 1, entry: { ncd: -5.2, maxProfit: 980 }, underlying: 'RUT', strategy: 'Asymmetric butterfly',
    now: { mark: 7.75, spot: 2766.06, at } });
  it('is the payoff at the last price, not the frozen leg mids', () => {
    const r = p(new Date('2026-12-01T21:25:00Z'));        // 16:25 ET
    expect(r.metrics.pnl$).toBe(374);                       // (8.94 − 5.20) × 100, not +$255
    expect(r.metrics.pnlFrom).toBe('settlement');
    expect(r.action).toBe('record-expiry');
  });
  it('the next morning too', () => {
    const r = p(new Date('2026-12-02T14:00:00Z'));        // 09:00 ET next day
    expect(r.metrics.pnl$).toBe(374);
    expect(r.action).toBe('record-expiry');
    expect(expiredBefore(legs, new Date('2026-12-01T20:00:00Z'))).toBe(false);
  });
  it('uses the mids while the session is open', () => {
    const r = p(new Date('2026-12-01T19:00:00Z'));        // 14:00 ET
    expect(r.metrics.pnl$).toBe(255);
    expect(r.metrics.pnlFrom).toBe('mark');
  });
});
