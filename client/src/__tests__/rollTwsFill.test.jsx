/* The Roll tab pulls the roll TWS traded (Dec 2026).

   SPX 7460/7625 bear call, 8 Jan, entered 24 Nov at 51.95 cr, rolled in TWS on 2 Dec to
   15 Jan as one four-leg combo: closed 68.60 db, opened 73.10 cr (net 4.50 cr). */
import React from 'react';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';

const closed = [], logged = [];
vi.mock('../utils/api', () => ({ api: {
  getAccounts: () => Promise.resolve([]),
  getFills: () => Promise.resolve([]),
  getDecisions: () => Promise.resolve([]),
  getCloses: () => Promise.resolve([]),
  closeTicket: (ref, body) => { closed.push({ ref, ...body }); return Promise.resolve({ ok: true }); },
  logDecision: body => { logged.push(body); return Promise.resolve({ ok: true }); },
} }));
vi.mock('../utils/volSnapshot', () => ({ startCloseVolSnapshot: () => ({}) }));
import OrderTicket from '../components/OrderTicket';

const SPX = { _rowIndex: 76, Timestamp: '2026-11-24T15:23:09.540Z', Engine: '45DTE', Underlying: 'SPX',
  Strategy: 'SPX - Credit spread - 1 contract', Contracts: '1', 'Wing Strikes': '7460 / 7625',
  'Net Debit/Credit': '51.95', 'Max Profit': '5195', 'Max Risk': '11305', Account: 'papertrade-mqr9v3pt',
  'Entry Date': '2026-11-24', avgEntry: 51.95,
  Notes: 'Legs: -1 7460C 20270108 / +1 7625C 20270108' };
const leg = (strike, expiry, side, price) => ({ execId: `0002.abc.${strike}.${expiry}`, orderId: 0, permId: 926955702,
  time: '20261202 16:23:13', symbol: 'SPX', secType: 'OPT', side, qty: 1, price, strike, right: 'C', expiry, commission: 1.60528 });
const FILLS = [leg(7460, '20270115', 'SLD', 134.3), leg(7625, '20270108', 'SLD', 48.7),
  leg(7460, '20270108', 'BOT', 117.3), leg(7625, '20270115', 'BOT', 61.2)];

describe('Roll tab · TWS fill', () => {
  beforeEach(() => {
    localStorage.setItem('bridgeUrl', 'http://bridge');
    global.fetch = vi.fn(url => Promise.resolve({
      json: () => Promise.resolve(String(url).includes('/api/executions') ? { fills: FILLS } : { raw: [] }),
      text: () => Promise.resolve('{}'),
    }));
  });
  afterEach(() => { closed.length = 0; logged.length = 0; cleanup(); localStorage.clear(); });

  it('fills the roll from TWS and records it with the fill key and the new Legs line', async () => {
    render(<OrderTicket position={SPX} initialTab="roll" onClose={() => {}} onDone={() => {}} />);
    fireEvent.click(await screen.findByTestId('roll-tws-fill'));
    const msg = await screen.findByTestId('roll-tws-msg');
    await waitFor(() => expect(msg.textContent).toMatch(/closed 8 Jan @ 68\.60 db, opened 15 Jan @ 73\.10 cr/));
    expect(screen.getByDisplayValue('68.60')).toBeTruthy();
    expect(screen.getByDisplayValue('73.10')).toBeTruthy();
    expect(screen.getByDisplayValue('2027-01-15')).toBeTruthy();

    const btn = await screen.findByText(/^Roll 1 · bank/);
    fireEvent.click(btn);
    await waitFor(() => expect(logged.length).toBe(1));
    expect(closed[0].closePrice).toBe(68.6);
    expect(closed[0].notes).toMatch(/TWS roll fill 2026-12-02 16:23:13 ET, IBKR commission \[P926955702@20261202162313/);
    expect(logged[0].notes.startsWith('Legs: -1 7460C 20270115 / +1 7625C 20270115\n')).toBe(true);
    expect(logged[0].netCreditDebit).toBe(73.1);
    expect(logged[0].expiryDate).toBe('2027-01-15');
    expect(logged[0].notes).toMatch(/Net roll 4\.50 cr; cumulative basis 56\.45 cr/);
  });
});
