import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import React from 'react';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { liveStore } from '../live/liveStore';
import { api } from '../utils/api';
import OrderActions, { StrayOrders } from '../components/OrderActions';

const NEW = [{ key: 'SPX 20270115 7460 C', qty: -1 }, { key: 'SPX 20270115 7625 C', qty: 1 }];
const ticket = { ref: 83, account: 'DUQ739754', underlying: 'SPX', legs: NEW, qtyOpen: 1, isCredit: true, targetPrice: 36.55, tick: 0.05, entry: 73.1, width: 165 };
const closeLegs = exp => [{ key: `SPX ${exp} 7460 C`, qty: 1 }, { key: `SPX ${exp} 7625 C`, qty: -1 }];
const order = o => ({ orderId: 41, symbol: 'SPX', account: 'DUQ739754', clientId: 99, status: 'Submitted', action: 'BUY', totalQty: 1, lmtPrice: 36.4, legs: closeLegs('20270115'), ...o });
const positions = [{ account: 'DUQ739754', key: 'SPX 20270115 7460 C', qty: -1 }, { account: 'DUQ739754', key: 'SPX 20270115 7625 C', qty: 1 }];
const book = orders => liveStore.applySnapshot({ seq: 1, status: { connected: true, clientId: 99 }, quotes: {}, positions, orders });

describe('OrderActions', () => {
  afterEach(() => { cleanup(); vi.restoreAllMocks(); });
  let calls;
  beforeEach(() => {
    localStorage.setItem('bridgeUrl', 'http://bridge.test');
    calls = [];
    global.fetch = vi.fn(async (url, init) => { calls.push({ url, body: init && init.body ? JSON.parse(init.body) : null }); return { ok: true, json: async () => ({ ok: true, transmitted: true }) }; });
    vi.spyOn(api, 'updateTicketNotes').mockResolvedValue({ ok: true });
    vi.spyOn(api, 'getDecisions').mockResolvedValue([{ _rowIndex: 83, Notes: 'old notes' }]);
  });

  it('wrong price → Amend opens the sheet; Confirm sends it and notes it on the ticket', async () => {
    book([order()]);
    render(<OrderActions ticket={ticket} notes="old notes" rowIndex={83} />);
    expect(screen.getByTestId('order-status').textContent).toMatch(/wrong price/i);
    fireEvent.click(screen.getByTestId('order-amend'));
    const sheet = screen.getByTestId('order-sheet');
    expect(sheet.textContent).toMatch(/36\.40 → 36\.55/);
    expect(screen.getByTestId('order-row').textContent).toMatch(/BUY 1 SPX 15 Jan 7460\/7625 @ 36\.40/);
    expect(sheet.textContent).toMatch(/PAPER/);
    fireEvent.click(screen.getByTestId('order-confirm'));
    await waitFor(() => expect(api.updateTicketNotes).toHaveBeenCalled());
    expect(calls[0].url).toBe('http://bridge.test/api/amend-order');
    expect(calls[0].body).toMatchObject({ orderId: 41, account: 'DUQ739754', lmtPrice: 36.55, intent: 'close', bounds: { side: 'credit', entry: 73.1, width: 165 } });
    const [row, notes] = api.updateTicketNotes.mock.calls[0];
    expect(row).toBe(83);
    expect(notes).toMatch(/^old notes\nTWS order 41 amended lmtPrice 36\.40 → 36\.55 \d{4}-\d{2}-\d{2} \d{2}:\d{2} ET$/);
  });

  it('Back sends nothing', () => {
    book([order()]);
    render(<OrderActions ticket={ticket} notes="" rowIndex={83} />);
    fireEvent.click(screen.getByTestId('order-amend'));
    fireEvent.click(screen.getByTestId('order-back'));
    expect(calls).toHaveLength(0);
    expect(screen.queryByTestId('order-sheet')).toBeNull();
  });

  it('an order typed in TWS gets no buttons', () => {
    book([order({ clientId: 0 })]);
    render(<OrderActions ticket={ticket} notes="" rowIndex={83} />);
    expect(screen.queryByTestId('order-amend')).toBeNull();
    expect(screen.getByText(/placed outside the app/i)).toBeTruthy();
  });

  it('a stray on legs not held shows Cancel and no Amend; Cancel calls the cancel route', async () => {
    book([order({ orderId: 30, legs: closeLegs('20270108'), lmtPrice: 25.8, ref: 'SB T76 SPX 7460/7625 0108' })]);
    render(<StrayOrders tickets={[ticket]} />);
    expect(screen.getByTestId('order-status').textContent).toMatch(/legs not held/i);
    expect(screen.queryByTestId('order-amend')).toBeNull();
    fireEvent.click(screen.getByTestId('order-cancel'));
    fireEvent.click(screen.getByTestId('order-confirm'));
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]).toMatchObject({ url: 'http://bridge.test/api/cancel-order', body: { orderId: 30, account: 'DUQ739754' } });
  });
});
