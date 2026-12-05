import { describe, it, expect } from 'vitest';
import { targetStatus, strayOrders, orderRefFor } from '../engine/orderMatch';

const NEW = [{ key: '20270115|7460|C', qty: -1 }, { key: '20270115|7625|C', qty: 1 }];
const ticket = { ref: 83, account: 'DU1', underlying: 'SPX', legs: NEW, qtyOpen: 1, isCredit: true, targetPrice: 36.55, tick: 0.05 };
const held = (acct, keyQty) => keyQty.map(([key, qty]) => ({ account: acct, key, qty }));
const posNew = held('DU1', [['20270115|7460|C', -1], ['20270115|7625|C', 1]]);
// a closing order's legs = the position change if it fills (buys back the short)
const closeLegs = exp => [{ key: `${exp}|7460|C`, qty: 1 }, { key: `${exp}|7625|C`, qty: -1 }];
const order = o => ({ orderId: 41, symbol: 'SPX', account: 'DU1', clientId: 99, status: 'Submitted', action: 'BUY', totalQty: 1, lmtPrice: 36.55, legs: closeLegs('20270115'), ...o });

describe('target status of a ticket', () => {
  it('roll: the old 8 Jan target is not this ticket’s and is a stray to cancel', () => {
    const old = order({ orderId: 30, legs: closeLegs('20270108'), lmtPrice: 25.8, ref: 'SB T76 SPX 7460/7625 0108' });
    const env = { orders: [old], positions: posNew, clientId: 99 };
    expect(targetStatus(ticket, env)).toMatchObject({ status: 'none', order: null });
    const strays = strayOrders([ticket], env);
    expect(strays).toHaveLength(1);
    expect(strays[0]).toMatchObject({ order: { orderId: 30 }, fix: { kind: 'cancel' }, mine: true });
  });
  it('working with the right size and price', () => {
    expect(targetStatus(ticket, { orders: [order()], positions: posNew, clientId: 99 })).toMatchObject({ status: 'working', fix: null, mine: true });
  });
  it('wrong size after a partial close → amend the size to what is open', () => {
    const r = targetStatus(ticket, { orders: [order({ totalQty: 2 })], positions: posNew, clientId: 99 });
    expect(r).toMatchObject({ status: 'wrong-size', fix: { kind: 'amend', field: 'totalQuantity', to: 1 } });
  });
  it('price off by more than a tick → amend to the planned target', () => {
    expect(targetStatus(ticket, { orders: [order({ lmtPrice: 36.4 })], positions: posNew, clientId: 99 }))
      .toMatchObject({ status: 'wrong-price', fix: { kind: 'amend', field: 'lmtPrice', to: 36.55 } });
    expect(targetStatus(ticket, { orders: [order({ lmtPrice: 36.5 })], positions: posNew, clientId: 99 }).status).toBe('working');
  });
  it('staged in TWS, not transmitted', () => {
    expect(targetStatus(ticket, { orders: [order({ staged: true, status: 'Inactive' })], positions: posNew, clientId: 99 }).status).toBe('staged');
  });
  it('an order typed in TWS (another client) is reported but gets no fix', () => {
    expect(targetStatus(ticket, { orders: [order({ clientId: 0, lmtPrice: 30 })], positions: posNew, clientId: 99 }))
      .toMatchObject({ status: 'wrong-price', fix: null, mine: false });
  });
  it('the same legs in another account do not match', () => {
    expect(targetStatus(ticket, { orders: [order({ account: 'U9' })], positions: posNew, clientId: 99 }).status).toBe('none');
  });
  it('finished orders are ignored', () => {
    expect(targetStatus(ticket, { orders: [order({ status: 'Cancelled' })], positions: posNew, clientId: 99 }).status).toBe('none');
  });
});

describe('order ref', () => {
  it('carries the ticket, strikes and expiry', () => {
    expect(orderRefFor(83, 'SPX', [7625, 7460], '20270115')).toBe('SB T83 SPX 7460/7625 0115');
  });
});
