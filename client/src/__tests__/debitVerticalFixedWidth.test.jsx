/* 0DTE debit verticals at the credit width, held to expiry when cash-settled (Dec 2026).
   From the six-year replay (tools/theta-debit-backtest.mjs): an ATM long at the fixed
   credit-spread width kept the engine's return and capped the dollar risk; holding beat
   the +50% target and the 15:30 exit everywhere. */
import React from 'react';
import { describe, it, expect, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { calc0DTE } from '../engine/calc0dte';
import { isCashSettled0 } from '../engine/data';
import { planText, normalisePosition } from '../utils/ticketMath';
import ProfitTaker from '../components/ProfitTaker';
import ExitPlanCard, { exitNumbers } from '../components/ExitPlanCard';

afterEach(cleanup);

const base = { price: 7410, high: 7421, low: 7398, vwap5: 7409, vwap5_30: 7409, vwapRoll30: 7410, vwapRoll30Prior: 7409,
  vwapAccept: 0.5, atr: 61, em: 38, atr5: 6.5, atr2h: 22, gamStrike: 0, vix: 15.8, vix1d: 12.9, esOvernightHigh: 7430,
  esOvernightLow: 7388, esClose: 7415, priorDayClose: 7398, cashOpen: 7400, esEM: 40, overnightStale: false,
  bankroll: 25000, startBR: 25000, maxLoss: 600, maxOpen: 900, theta: 38, delta: 4, gamma: 0.2, hours: 5.5,
  underlying: 'SPX', overrideStrategy: 'Bull call spread', overrideStrikes: null, vertVariant: 'engine', historyByStrategy: null,
  emSource: 'vix', straddleCall: 0, straddlePut: 0, straddleHaircut: 1.2533, netCreditDebit: -9, win: 1100, risk: 900, pop: 50,
  commissionPerContract: 0 };
const K = r => r.legs.map(l => l.strike);
const QQQ = { underlying: 'QQQ', price: 708, high: 709, low: 706, vwap5: 708, vwap5_30: 708, vwapRoll30: 708, vwapRoll30Prior: 708,
  cashOpen: 707, priorDayClose: 706, atr: 7, em: 5, atr5: 0.7, atr2h: 2.2, netCreditDebit: -0.9, win: 110, risk: 90 };

describe('engine: debit verticals at the credit width', () => {
  it('SPX bull call: two legs, long at the money, short $20 above; cash-settled → hold to expiry', () => {
    const r = calc0DTE(base);
    expect(r.legs).toHaveLength(2);
    const [lo, sh] = K(r);
    expect(r.creditW).toBe(20);
    expect(sh - lo).toBe(20);
    expect(7410 - lo).toBeGreaterThanOrEqual(0);              // half the move used: a small buffer
    expect(7410 - lo).toBeLessThanOrEqual(8);
    expect(r.legs[0].label).toBe('Long call');
    expect(r.exitTarget).toMatchObject({ hold: true, target: null });
    expect(r.skewNote).toMatch(/^Debit spread, long call (at the money|\d+ in the money), 20 wide/);
    const quiet = calc0DTE({ ...base, price: 7400, high: 7405, low: 7397, vwap5: 7400, vwap5_30: 7400, vwapRoll30: 7400 });
    expect(K(quiet)).toEqual([7400, 7420]);
    expect(quiet.skewNote).toMatch(/^Debit spread, long call at the money, 20 wide/);
  });

  it('QQQ bear put: $2 wide, below spot; settles in shares → keeps the take-profit default', () => {
    const r = calc0DTE({ ...base, ...QQQ, overrideStrategy: 'Bear put spread' });
    const [lo, sh] = K(r);
    expect(lo - sh).toBe(2);
    expect(lo).toBeGreaterThanOrEqual(708);
    expect(r.exitTarget).toBeNull();
  });

  it('a stretched day slides the long into the money, never more than 40% of the width', () => {
    const r = calc0DTE({ ...base, price: 7460, high: 7462, low: 7398, vwap5: 7455, vwap5_30: 7450, vwapRoll30: 7448, em: 38 });
    const [lo, sh] = K(r);
    expect(sh - lo).toBe(20);
    expect(7460 - lo).toBeGreaterThan(0);
    expect(7460 - lo).toBeLessThanOrEqual(8);               // 8 pts cap — not rounded past it on the $5 grid
    expect(r.skewNote).toMatch(/in the money/);
    expect(r.skewNote).toMatch(/pullback buffer/);
  });

  it('two choices at one width: at the money and slightly ITM', () => {
    const r = calc0DTE(base);
    expect(r.vertVariants.map(v => v.id)).toEqual(['engine', 'itm']);
    const itm = r.vertVariants[1];
    expect(itm.width).toBe(20);
    expect(itm.intrinsic).toBeGreaterThan(0);
    expect(itm.intrinsic).toBeLessThanOrEqual(8);
    const picked = calc0DTE({ ...base, vertVariant: 'itm' });
    expect(K(picked)).toEqual(itm.legs.map(l => l.strike));
    // an old saved id falls back to the first choice
    expect(K(calc0DTE({ ...base, vertVariant: 'v1d' }))).toEqual(K(r));
  });

  it('cash-settled roots', () => {
    expect(['SPX', 'SPXW', 'XSP', 'NDX', 'NDXP', 'RUT', 'RUTW'].every(isCashSettled0)).toBe(true);
    expect(['SPY', 'QQQ', 'IWM', '', null].some(isCashSettled0)).toBe(false);
  });
});

describe('profit taker: hold to expiry', () => {
  const HOLD = { hold: true, target: null, why: 'cash-settled: hold to expiry' };
  it('holds by default — no target rows — and a % chip sets a target again', () => {
    let plan = null;
    render(<ProfitTaker variant="card" ncd={-9} win={1100} contracts={2} underlying="SPX" engine="0DTE" strategy="Bull call spread"
      legs={[{ label: 'Long call', strike: 7410 }, { label: 'Short call', strike: 7430 }]} onPlan={p => { plan = p; }} targetOverride={HOLD} />);
    expect(plan).toMatchObject({ hold: true, rows: [], priced: [] });
    expect(screen.getByTestId('pt-hold').textContent).toBe('Hold to expiry');
    expect(screen.queryByTestId('pt-tranches-2')).toBeNull();
    fireEvent.click(screen.getByTestId('pt-chip-50'));
    expect(plan.hold).toBe(false);
    expect(plan.rows).toEqual([{ qty: 2, pct: 50 }]);
    fireEvent.click(screen.getByTestId('pt-hold'));
    expect(plan.hold).toBe(true);
  });
  it('no hold offered without the override', () => {
    let plan = null;
    render(<ProfitTaker variant="card" ncd={-0.9} win={110} contracts={1} underlying="QQQ" engine="0DTE" strategy="Bear put spread"
      legs={[]} onPlan={p => { plan = p; }} />);
    expect(screen.queryByTestId('pt-hold')).toBeNull();
    expect(plan.rows).toHaveLength(1);
  });
});

describe('exit plan card and notes: hold to expiry', () => {
  const plan = { hold: true, rows: [], priced: [], stopPct: 100, stopPrice: null, commRoundTrip: 2.6, basis: 'entry' };
  it('reward is the max at settlement less one-way commission', () => {
    const N = exitNumbers({ net: -9, win: 1100, qty: 2, plan, maxRisk: 1800 });
    expect(N.hold).toBe(true);
    expect(N.targets).toEqual([]);
    expect(N.reward).toBeCloseTo(2200 - 2.6, 6);
    expect(N.maxPrice).toBe(20);
  });
  it('the TWS ticket says hold, and staging sends the entry alone', () => {
    try { localStorage.setItem('bridgeUrl', 'http://b'); } catch (e) { /* jsdom */ }
    render(<ExitPlanCard head={{ underlying: 'SPX', strikes: [7410, 7430], strategy: 'Bull call spread' }} net={-9} win={1100} qty={2}
      plan={plan} maxRisk={1800} stageLegs={[{ strike: 7410, right: 'C', qty: 1, expiry: '20261201' }, { strike: 7430, right: 'C', qty: -1, expiry: '20261201' }]} />);
    expect(screen.getByTestId('tws-row-hold').textContent).toMatch(/no profit-target order/);
    expect(screen.getByTestId('stage-btn')).toBeTruthy();
    expect(screen.getByTestId('stage-bar').textContent).toMatch(/on its own \(held to expiry/);
    expect(screen.getByTestId('exit-out-target').textContent).toMatch(/held to expiry/);
    try { localStorage.removeItem('bridgeUrl'); } catch (e) { /* jsdom */ }
  });
  it('the logged plan says hold', () => {
    const pos = normalisePosition({ qty: 1, qtyOpen: 1, entryPrice: -9, maxProfit: 1100, basis: 'entry' });
    expect(planText(pos, [], 100, null, true)).toMatch(/Hold to expiry: no profit-target order/);
  });
});
