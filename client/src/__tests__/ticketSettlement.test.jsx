/* Expired cash-settled tickets pull their settlement from TWS (Dec 2026).

   RUT 2745/2760/2780 asymmetric fly, 1 Dec, 5.20 debit. TWS settled it at 8.94
   (RUT 2766.06: 2745C 21.06 − 2 × 2760C 6.06 + 2780C 0) for +$370; Shadowbook showed
   +$255 from frozen leg mids and asked for the value by hand. */
import React from 'react';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { settlementValue, settlementFill, settlementIndex, isThirdFriday, fetchSettlement } from '../utils/settlement';

const closed = [];
vi.mock('../utils/api', () => ({ api: {
  getAccounts: () => Promise.resolve([]),
  getFills: () => Promise.resolve([]),
  closeTicket: (ref, body) => { closed.push({ ref, ...body }); return Promise.resolve({ ok: true }); },
} }));
vi.mock('../utils/volSnapshot', () => ({ startCloseVolSnapshot: () => ({}) }));
import OrderTicket from '../components/OrderTicket';

const LEGS = [{ qty: 1, strike: 2745, right: 'C', expiry: '20261201' }, { qty: -2, strike: 2760, right: 'C', expiry: '20261201' },
  { qty: 1, strike: 2780, right: 'C', expiry: '20261201' }];
const RUT = { _rowIndex: 301, Timestamp: '2026-12-01T16:20:00.000Z', Engine: '0DTE', Underlying: 'RUT',
  Strategy: 'RUT - Asymmetric butterfly - 1 contract', Contracts: '1', 'Wing Strikes': '2745 / 2760 / 2780',
  'Net Debit/Credit': '-5.20', 'Max Profit': '980', 'Max Risk': '520', Account: 'papertrade-mqr9v3pt',
  Notes: 'Legs: +1 2745C 20261201 / -2 2760C 20261201 / +1 2780C 20261201' };
const bars = [{ date: '20261130', close: 2731.4 }, { date: '20261201', close: 2766.06 }];

describe('settlement maths', () => {
  it('values the RUT fly at 8.94 on a 2766.06 close', () => {
    const { value, parts } = settlementValue(LEGS, 2766.06);
    expect(value).toBeCloseTo(8.94, 2);
    expect(parts.map(p => p.intrinsic)).toEqual([21.06, 6.06, 0]);
    expect(settlementFill(value, false)).toBeCloseTo(8.94, 2);
  });
  it('a credit spread settled in the money is a debit to close', () => {
    const { value } = settlementValue([{ qty: -1, strike: 7400, right: 'P' }, { qty: 1, strike: 7380, right: 'P' }], 7390);
    expect(value).toBe(-10);
    expect(settlementFill(value, true)).toBe(10);
    expect(settlementFill(settlementValue([{ qty: -1, strike: 7400, right: 'P' }, { qty: 1, strike: 7380, right: 'P' }], 7450).value, true)).toBe(0);
  });
  it('knows which underlyings settle on a pullable close', () => {
    expect(settlementIndex('RUTW')).toBe('RUT');
    expect(settlementIndex('SPXW')).toBe('SPX');
    expect(settlementIndex('VIX')).toBeNull();
    expect(settlementIndex('SPY')).toBeNull();
    expect(isThirdFriday('20261218')).toBe(true);
    expect(isThirdFriday('20261201')).toBe(false);
  });
  it('falls back to TWS positions when the ticket has no Legs line', async () => {
    const get = async u => (u.includes('/api/positions')
      ? { raw: [{ underlying: 'RUT', expiry: '20261201', strike: 2745, right: 'C', qty: 1 },
        { underlying: 'RUT', expiry: '20261201', strike: 2760, right: 'C', qty: -2 },
        { underlying: 'RUT', expiry: '20261201', strike: 2780, right: 'C', qty: 1 }] }
      : { bars });
    const s = await fetchSettlement({ bridgeUrl: 'http://b', get, notes: '',
      pos: { underlying: 'RUT', legs: '2745 / 2760 / 2780', strategy: 'Asymmetric butterfly', qtyOpen: 1, isCredit: false } });
    expect(s.ok).toBe(true);
    expect(s.legSource).toBe('TWS');
    expect(s.fill).toBeCloseTo(8.94, 2);
  });
  it('says so when the close is not in yet', async () => {
    const s = await fetchSettlement({ bridgeUrl: 'http://b', get: async () => ({ bars: bars.slice(0, 1) }), notes: RUT.Notes,
      pos: { underlying: 'RUT', legs: '2745/2760/2780', qtyOpen: 1, isCredit: false } });
    expect(s.ok).toBe(false);
    expect(s.reason).toMatch(/no RUT close for 2026-12-01/);
  });
});

describe('the Sell ticket', () => {
  beforeEach(() => {
    localStorage.setItem('bridgeUrl', 'http://bridge');
    global.fetch = vi.fn(url => Promise.resolve({
      json: () => Promise.resolve(String(url).includes('/api/history') ? { bars } : String(url).includes('/api/executions') ? { fills: [] } : { raw: [] }),
      text: () => Promise.resolve('{}'),
    }));
  });
  afterEach(() => { closed.length = 0; cleanup(); localStorage.clear(); });

  it('turning Expired on pulls the settlement and records it with its source', async () => {
    render(<OrderTicket position={RUT} onClose={() => {}} onDone={() => {}} />);
    await waitFor(() => expect(screen.getByText('Expired')).toBeTruthy());
    fireEvent.click(screen.getByText('Expired'));
    await waitFor(() => expect(screen.getByTestId('settle-value').value).toBe('8.94'));
    expect(screen.getByTestId('tws-settle-note').textContent).toMatch(/RUT closed 2766\.06 on 2026-12-01/);
    expect(screen.getByTestId('tws-settlement')).toBeTruthy();
    fireEvent.click(screen.getByText(/Record expiry/));
    await waitFor(() => expect(closed.length).toBe(1));
    expect(closed[0].closePrice).toBeCloseTo(8.94, 2);
    expect(closed[0].grossPnl).toBeCloseTo(374, 0);
    expect(closed[0].notes).toMatch(/Expired — settlement value 8\.94 — TWS RUT close 2766\.06/);
  });
});
