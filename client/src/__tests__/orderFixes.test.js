/* Review fixes (Dec 2026): real live-book keys, fail-closed accounts, bracket children, remaining size. */
import { describe, it, expect } from 'vitest';
import { createLiveBook, liveKey } from '../../../bridge/liveBook.js';
import { comboLegsOf, orderLegsSigned, legKeyOfContract } from '../../../bridge/orderLegs.js';
import { heldCheck } from '../../../bridge/stageOrder.js';
import { amendCheck, stagedIdsOf, isOrderWarning } from '../../../bridge/orderEdit.js';
import { targetStatus, strayOrders, orderTicketOf } from '../engine/orderMatch';

const C = (strike, exp = '20270115', symbol = 'SPX') => ({ symbol, lastTradeDateOrContractMonth: exp, strike, right: 'C' });
const book = () => { const b = createLiveBook(); b.setPosition('DU1', liveKey('SPX', '20270115', 7460, 'C'), -1, 0); b.setPosition('DU1', liveKey('SPX', '20270115', 7625, 'C'), 1, 0); return b; };
const conMap = new Map([[1, legKeyOfContract(C(7460))], [2, legKeyOfContract(C(7625))]]);
const bag = { secType: 'BAG', comboLegs: [{ conId: 1, ratio: 1, action: 'BUY' }, { conId: 2, ratio: 1, action: 'SELL' }] };
const legs = orderLegsSigned(comboLegsOf(bag, conMap), 'BUY');
const raw = { contract: bag, order: { orderId: 41, action: 'BUY', totalQuantity: 1, lmtPrice: 36.4, tif: 'GTC' } };
const bounds = { side: 'credit', entry: 73.1, width: 165 };
const order = o => ({ orderId: 41, symbol: 'SPX', account: 'DU1', clientId: 99, status: 'Submitted', action: 'BUY', totalQty: 1, filled: 0, lmtPrice: 36.4, parentId: 0, legs, ...o });
const row = { t: { underlying: 'SPX', qtyOpen: 1, notes: '' }, legs: [{ strike: 7460, right: 'C', qty: -1, expiry: '20270115' }, { strike: 7625, right: 'C', qty: 1, expiry: '20270115' }],
  review: { metrics: { isCredit: true, ncd: 73.1, target$: 3655 } }, openRow: { ticketRef: 83, account: 'a1' } };
const accounts = [{ id: 'a1', twsAccount: 'DU1' }];

describe('C1: the live book’s own keys, underlying included', () => {
  it('order legs, positions and tickets share liveKey', () => {
    expect(legKeyOfContract(C(7460))).toBe('SPX 20270115 7460 C');
    const positions = book().snapshot().positions;
    const ticket = orderTicketOf(row, { accounts, sessionAccounts: ['DU1'] });
    expect(ticket.legs[0].key).toBe('SPX 20270115 7460 C');
    expect(targetStatus(ticket, { orders: [order()], positions, clientId: 99 }).status).toBe('wrong-price');
    expect(strayOrders([ticket], { orders: [order()], positions, clientId: 99 })).toEqual([]);
    expect(heldCheck(row.legs, positions, 'DU1', 1, 'SPX')).toBeNull();
    expect(amendCheck({ order: order(), raw, positions, change: { lmtPrice: 36.55 }, clientId: 99, tick: 0.05, bounds, intent: 'close' })).toMatchObject({ ok: true, transmit: true });
  });
  it('a QQQ ticket never matches a SPY order at the same strike and expiry', () => {
    const q = orderTicketOf({ ...row, t: { ...row.t, underlying: 'QQQ' } }, { accounts, sessionAccounts: ['DU1'] });
    const spy = order({ symbol: 'SPY', legs: [{ key: 'SPY 20270115 7460 C', qty: 1 }, { key: 'SPY 20270115 7625 C', qty: -1 }] });
    expect(targetStatus(q, { orders: [spy], positions: [], clientId: 99 }).status).toBe('none');
  });
});

describe('C2: bracket children', () => {
  it('a staged bracket’s children count as staged', () => {
    const ids = stagedIdsOf({ 500: { parentId: 500, childIds: [501, 502] } });
    expect([...ids].sort()).toEqual([500, 501, 502]);
  });
  it('a child of an unfilled parent is never amended (re-placing it would transmit the parent)', () => {
    const r = amendCheck({ order: order({ parentId: 500 }), parent: { orderId: 500, status: 'PreSubmitted' }, raw, positions: book().snapshot().positions,
      change: { lmtPrice: 36.55 }, clientId: 99, tick: 0.05, bounds, intent: 'close' });
    expect(r.error).toBe('Part of an order whose entry has not filled — change it in TWS');
    const ok = amendCheck({ order: order({ parentId: 500 }), parent: { orderId: 500, status: 'Filled' }, raw, positions: book().snapshot().positions,
      change: { lmtPrice: 36.55 }, clientId: 99, tick: 0.05, bounds, intent: 'close' });
    expect(ok.ok).toBe(true);
  });
});

describe('C3: accounts fail closed', () => {
  it('a ticket with no linked TWS account matches nothing', () => {
    const t = orderTicketOf(row, { accounts: [{ id: 'a1' }], sessionAccounts: ['U9'] });
    expect(t.account).toBe('');
    expect(targetStatus(t, { orders: [order({ account: 'U9' })], positions: [], clientId: 99 })).toMatchObject({ status: 'no-account', fix: null });
  });
  it('an order with no account is never closing', () => {
    expect(amendCheck({ order: order({ account: '' }), raw, positions: book().snapshot().positions, change: { lmtPrice: 36.55 }, clientId: 99, tick: 0.05, bounds, intent: 'close' }).error)
      .toBe('These legs are no longer held — cancel only');
    expect(heldCheck(row.legs, book().snapshot().positions, '', 1, 'SPX')).toBe('No TWS account for this ticket');
  });
});

describe('I1: remaining size, not the order total', () => {
  const positions = book().snapshot().positions;
  it('a price-only amend still checks size against what is held', () => {
    expect(amendCheck({ order: order({ totalQty: 3 }), raw: { ...raw, order: { ...raw.order, totalQuantity: 3 } }, positions, change: { lmtPrice: 36.55 }, clientId: 99, tick: 0.05, bounds, intent: 'close' }).error)
      .toBe('Only 1 held — size capped at 1');
  });
  it('after a partial fill the remaining is what counts', () => {
    const r = amendCheck({ order: order({ totalQty: 2, filled: 1 }), raw: { ...raw, order: { ...raw.order, totalQuantity: 2 } }, positions, change: { lmtPrice: 36.55 }, clientId: 99, tick: 0.05, bounds, intent: 'close' });
    expect(r).toMatchObject({ ok: true }); expect(r.next.totalQuantity).toBe(2);
  });
  it('target status sizes the remaining against the open quantity', () => {
    const ticket = { ...orderTicketOf(row, { accounts, sessionAccounts: ['DU1'] }), qtyOpen: 1 };
    expect(targetStatus(ticket, { orders: [order({ totalQty: 3, filled: 1, remaining: 2, lmtPrice: 36.55 })], positions, clientId: 99 }))
      .toMatchObject({ status: 'wrong-size', fix: { kind: 'amend', field: 'totalQuantity', to: 2 } });
  });
});

describe('I2: strays are closing orders only', () => {
  const t = orderTicketOf(row, { accounts, sessionAccounts: ['DU1'] });
  const other = [{ key: 'SPX 20270219 7460 C', qty: -1 }, { key: 'SPX 20270219 7625 C', qty: 1 }];
  it('a resting entry and its unfilled bracket child are not strays', () => {
    const entry = order({ orderId: 600, action: 'SELL', legs: other, ref: 'SB SPX 7460/7625 0219' });
    const child = order({ orderId: 601, parentId: 600, legs: other.map(l => ({ ...l, qty: -l.qty })), ref: 'SB SPX 7460/7625 0219' });
    expect(strayOrders([t], { orders: [entry, child], positions: book().snapshot().positions, clientId: 99 })).toEqual([]);
  });
  it('an old target whose entry filled, and an app-staged target, are', () => {
    const old = [{ key: 'SPX 20270108 7460 C', qty: 1 }, { key: 'SPX 20270108 7625 C', qty: -1 }];
    const child = order({ orderId: 31, parentId: 30, legs: old });
    const parentFilled = { orderId: 30, status: 'Filled', legs: old.map(l => ({ ...l, qty: -l.qty })), account: 'DU1' };
    const appT = order({ orderId: 40, legs: old, ref: 'SB T76 SPX 7460/7625 0108' });
    expect(strayOrders([t], { orders: [child, parentFilled], positions: book().snapshot().positions, clientId: 99 }).map(s => s.order.orderId)).toEqual([31]);
    expect(strayOrders([t], { orders: [appT], positions: book().snapshot().positions, clientId: 99 }).map(s => s.order.orderId)).toEqual([40]);
  });
});

describe('I5 and the rest', () => {
  const positions = book().snapshot().positions;
  it('a closing price amend without the position’s bounds is refused', () => {
    expect(amendCheck({ order: order(), raw, positions, change: { lmtPrice: 36.55 }, clientId: 99, tick: 0.05, bounds: {}, intent: 'close' }).error)
      .toBe("Missing the position's entry — reopen the card and try again");
  });
  it('a working entry is not changed from the app; nor is anything staged and not confirmed transmitted', () => {
    const entry = order({ action: 'SELL', legs: [{ key: 'SPX 20270219 7460 C', qty: -1 }, { key: 'SPX 20270219 7625 C', qty: 1 }] });
    expect(amendCheck({ order: entry, raw, positions, change: { lmtPrice: 5 }, clientId: 99, tick: 0.05, bounds, intent: 'open' }).error)
      .toBe('A working entry can’t be changed from the app — cancel it and stage it again');
    expect(amendCheck({ order: { ...entry, staged: true }, raw, positions, change: { lmtPrice: 5 }, clientId: 99, tick: 0.05, bounds, intent: 'open' }).error)
      .toBe('Staged by the app and not confirmed as transmitted — change it in TWS');
    expect(amendCheck({ order: order({ staged: true }), raw, positions, change: { lmtPrice: 36.55 }, clientId: 99, tick: 0.05, bounds, intent: 'close' }).error)
      .toBe('Staged by the app and not confirmed as transmitted — change it in TWS');
  });
  it('TWS warnings (399, 2100s) are not failures', () => {
    expect(isOrderWarning(399)).toBe(true); expect(isOrderWarning(2109)).toBe(true); expect(isOrderWarning(201)).toBe(false);
  });
  it('rejected and cancelling orders are not live', () => {
    const t = orderTicketOf(row, { accounts, sessionAccounts: ['DU1'] });
    expect(targetStatus(t, { orders: [order({ status: 'Inactive' })], positions, clientId: 99 }).status).toBe('none');
    expect(targetStatus(t, { orders: [order({ status: 'PendingCancel' })], positions, clientId: 99 }).status).toBe('none');
    expect(targetStatus(t, { orders: [order({ status: 'Inactive', staged: true, lmtPrice: 36.55 })], positions, clientId: 99 }).status).toBe('staged');
  });
});
