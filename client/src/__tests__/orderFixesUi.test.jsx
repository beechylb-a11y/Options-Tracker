/* Review fixes, app side (Dec 2026): bridge capability gate, accounts, fresh notes, unconfirmed amends, roll limit scale. */
import React from 'react';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { liveStore } from '../live/liveStore';
import { buildRollOrder, rollStageBody } from '../engine/rollOrder';
vi.mock('../utils/api', () => ({ api: { getDecisions: vi.fn(), updateTicketNotes: vi.fn() } }));
import { api } from '../utils/api';
import OrderActions, { StageTargetOffer } from '../components/OrderActions';

const status = s => liveStore.applySnapshot({ seq: 1, status: { connected: true, ...s }, session: { accounts: ['DU1'] }, quotes: {},
  positions: [{ account: 'DU1', key: 'SPX 20270115 7460 C', qty: -1 }, { account: 'DU1', key: 'SPX 20270115 7625 C', qty: 1 }],
  orders: [{ orderId: 41, symbol: 'SPX', account: 'DU1', clientId: 99, status: 'Submitted', action: 'BUY', totalQty: 1, lmtPrice: 36.4,
    legs: [{ key: 'SPX 20270115 7460 C', qty: 1 }, { key: 'SPX 20270115 7625 C', qty: -1 }] }] });
const body = { kind: 'target', underlying: 'SPX', lots: 1, side: 'credit', price: 36.55, entry: 73.1, tif: 'GTC', legs: [], account: 'DU1' };
const ticket = { ref: 83, account: 'DU1', underlying: 'SPX', legs: [{ key: 'SPX 20270115 7460 C', qty: -1 }, { key: 'SPX 20270115 7625 C', qty: 1 }],
  qtyOpen: 1, isCredit: true, targetPrice: 36.55, tick: 0.05, entry: 73.1, width: 165 };

describe('app-side review fixes', () => {
  let sent, reply;
  beforeEach(() => {
    localStorage.setItem('bridgeUrl', 'http://bridge');
    sent = []; reply = { ok: true, staged: true, kind: 'target', ids: [9] };
    global.fetch = vi.fn((url, init) => { sent.push({ url, body: JSON.parse(init.body) }); return Promise.resolve({ ok: true, json: () => Promise.resolve(reply) }); });
    api.getDecisions.mockResolvedValue([{ _rowIndex: 83, Notes: 'fresh notes' }]);
    api.updateTicketNotes.mockResolvedValue({ ok: true });
  });
  afterEach(() => { cleanup(); localStorage.clear(); vi.clearAllMocks(); });

  it('C4: an older bridge (no client id) gets no target staging', () => {
    status({});
    render(<StageTargetOffer body={body} onDone={() => {}} />);
    expect(screen.queryByTestId('target-stage')).toBeNull();
    expect(screen.getByTestId('target-offer').textContent).toMatch(/Update the bridge first/);
  });
  it('C4: a reply that does not say it staged a target is flagged, not called staged', async () => {
    status({ clientId: 99 }); reply = { ok: true, staged: true, ids: [9] };
    render(<StageTargetOffer body={body} onDone={() => {}} />);
    fireEvent.click(screen.getByTestId('target-stage'));
    await waitFor(() => expect(screen.getByTestId('target-offer').textContent).toMatch(/not as a target — delete order 9 in TWS/));
    expect(screen.getByTestId('target-offer').textContent).not.toMatch(/transmit it in TWS/);
  });
  it('I4: no linked TWS account → no staging', () => {
    status({ clientId: 99 });
    render(<StageTargetOffer body={{ ...body, account: undefined }} onDone={() => {}} />);
    expect(screen.queryByTestId('target-stage')).toBeNull();
    expect(screen.getByTestId('target-offer').textContent).toMatch(/isn't linked to a TWS account/);
  });
  it('notes are re-read before the line is added; an unconfirmed amend says so', async () => {
    status({ clientId: 99 }); reply = { ok: false, transmitted: true, note: 'sent — TWS has not confirmed yet' };
    render(<OrderActions ticket={ticket} notes="stale notes" rowIndex={83} />);
    fireEvent.click(screen.getByTestId('order-amend'));
    fireEvent.click(screen.getByTestId('order-confirm'));
    await waitFor(() => expect(api.updateTicketNotes).toHaveBeenCalled());
    const [row, notes] = api.updateTicketNotes.mock.calls[0];
    expect(row).toBe(83);
    expect(notes).toMatch(/^fresh notes\nTWS order 41 amended lmtPrice 36\.40 → 36\.55 .* ET \(unconfirmed\)$/);
    expect(screen.getByTestId('order-row').textContent).toMatch(/TWS has not confirmed yet/);
  });
  it('no linked account: the pill says so', () => {
    status({ clientId: 99 });
    render(<OrderActions ticket={{ ...ticket, account: '' }} notes="" rowIndex={83} />);
    expect(screen.getByTestId('order-status').textContent).toMatch(/TWS account not linked/);
  });
  it('M2: the staged limit is per combo, like the order text', () => {
    const OLD = [{ strike: 7460, right: 'C', qty: -2, expiry: '20270108' }, { strike: 7625, right: 'C', qty: 2, expiry: '20270108' }];
    const o = buildRollOrder({ oldLegs: OLD, oldStrikes: [7460, 7625], newStrikes: ['7460', '7625'], newExpiry: '2027-01-15', lots: 1 });
    expect(rollStageBody({ underlying: 'SPX', legs: o.legs, limit: 4.5, lots: 1 })).toMatchObject({ lots: 2, entry: 2.25 });
  });
});
