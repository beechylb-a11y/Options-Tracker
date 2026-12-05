/* TWS target status on the check-up card and the Open board (Dec 2026). */
import React from 'react';
import { render, screen, cleanup } from '@testing-library/react';
import { describe, it, expect, afterEach } from 'vitest';
import { liveStore } from '../live/liveStore';
import { orderTicketOf } from '../engine/orderMatch';
import { TicketOrderStatus, BoardStrays } from '../components/OrderActions';
import { setAccountsList } from '../utils/accountColors';

// A check-up row: the 15 Jan spread after the roll, 1 contract, credit 73.10, 50% target.
const row = {
  t: { underlying: 'SPX', qtyOpen: 1, notes: 'Rolled from TICKET-76', strikes: '7460 / 7625' },
  legs: [{ strike: 7460, right: 'C', qty: -1, expiry: '20270115' }, { strike: 7625, right: 'C', qty: 1, expiry: '20270115' }],
  review: { metrics: { isCredit: true, ncd: 73.1, target$: 3655 } },
  openRow: { ticketRef: 83, account: 'p1' },
};
const accounts = [{ id: 'p1', name: 'PaperTrade' }];
setAccountsList(accounts);
const stray = { orderId: 30, symbol: 'SPX', account: 'DUQ739754', clientId: 99, status: 'Submitted', action: 'BUY', totalQty: 1, lmtPrice: 25.8, ref: 'SB T76 SPX 7460/7625 0108',
  legs: [{ key: 'SPX 20270108 7460 C', qty: 1 }, { key: 'SPX 20270108 7625 C', qty: -1 }] };
const book = orders => liveStore.applySnapshot({ seq: 1, status: { connected: true, clientId: 99 }, session: { accounts: ['DUQ739754'] }, quotes: {},
  positions: [{ account: 'DUQ739754', key: 'SPX 20270115 7460 C', qty: -1 }, { account: 'DUQ739754', key: 'SPX 20270115 7625 C', qty: 1 }], orders });

describe('ticket orders', () => {
  afterEach(() => cleanup());
  it('a check-up row becomes an order ticket: legs as keys, target close price, width, TWS account', () => {
    expect(orderTicketOf(row, { accounts, sessionAccounts: ['DUQ739754'] })).toEqual({
      ref: 83, account: 'DUQ739754', underlying: 'SPX', legs: [{ key: 'SPX 20270115 7460 C', qty: -1 }, { key: 'SPX 20270115 7625 C', qty: 1 }],
      qtyOpen: 1, isCredit: true, targetPrice: 36.55, tick: 0.05, entry: 73.1, width: 165 });
    expect(orderTicketOf({ ...row, legs: null }, { accounts })).toBeNull();
  });
  it('the card says there is no target in TWS, and the board head lists the old 8 Jan target to cancel', () => {
    book([stray]);
    render(<TicketOrderStatus row={row} />);
    expect(screen.getByTestId('order-status').textContent).toMatch(/no target in TWS/);
    cleanup();
    render(<BoardStrays rows={[{ check: row }]} />);
    expect(screen.getByTestId('order-status').textContent).toMatch(/legs not held/);
    expect(screen.getByTestId('order-cancel')).toBeTruthy();
  });
});
