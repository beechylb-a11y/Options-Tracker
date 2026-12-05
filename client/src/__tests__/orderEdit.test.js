import { describe, it, expect } from 'vitest';
import { amendCheck } from '../../../bridge/orderEdit.js';

const legs = [{ key: '20270115|7460|C', qty: 1 }, { key: '20270115|7625|C', qty: -1 }];   // buys back the spread
const pos = n => [{ account: 'DU1', key: '20270115|7460|C', qty: -n }, { account: 'DU1', key: '20270115|7625|C', qty: n }];
const order = o => ({ orderId: 41, account: 'DU1', clientId: 99, status: 'Submitted', action: 'BUY', totalQty: 1, lmtPrice: 36.4, legs, ...o });
const raw = { contract: { secType: 'BAG', symbol: 'SPX' }, order: { orderId: 41, action: 'BUY', totalQuantity: 1, lmtPrice: 36.4, tif: 'GTC', transmit: true } };
const bounds = { side: 'credit', entry: 73.1, width: 165 };
const base = { raw, positions: pos(1), clientId: 99, tick: 0.05, bounds, intent: 'close' };

describe('amend guardrails', () => {
  it('a working closing order is amended and sent', () => {
    const r = amendCheck({ ...base, order: order(), change: { lmtPrice: 36.55 } });
    expect(r).toMatchObject({ ok: true, transmit: true });
    expect(r.next).toMatchObject({ lmtPrice: 36.55, totalQuantity: 1, tif: 'GTC', transmit: true });
  });
  it('an order placed outside the app is refused', () => {
    expect(amendCheck({ ...base, order: order({ clientId: 0 }), change: { lmtPrice: 36.55 } }).error).toBe('This order was placed outside the app — change it in TWS');
  });
  it('waits for TWS to re-send the order after a bridge restart', () => {
    expect(amendCheck({ ...base, raw: null, order: order(), change: { lmtPrice: 36.55 } }).error).toBe("TWS hasn't re-sent this order yet — try again in a few seconds");
  });
  it('legs no longer held: cancel only', () => {
    expect(amendCheck({ ...base, positions: [], order: order(), change: { lmtPrice: 36.55 } }).error).toBe('These legs are no longer held — cancel only');
  });
  it('size is capped at what is held', () => {
    expect(amendCheck({ ...base, order: order(), change: { totalQuantity: 2 } }).error).toBe('Only 1 held — size capped at 1');
  });
  it('a credit target must stay under the credit and above zero', () => {
    expect(amendCheck({ ...base, order: order(), change: { lmtPrice: 74 } }).error).toBe('A target must cost less than the 73.10 credit taken in');
    expect(amendCheck({ ...base, order: order(), change: { lmtPrice: 0 } }).error).toBe('Price must be above zero');
  });
  it('a debit target must stay under the spread width', () => {
    const r = amendCheck({ ...base, bounds: { side: 'debit', entry: 2, width: 5 }, order: order({ action: 'SELL' }), change: { lmtPrice: 5.5 } });
    expect(r.error).toBe('A target must sell for less than the 5.00 width');
  });
  it('price must be on the grid', () => {
    expect(amendCheck({ ...base, order: order(), change: { lmtPrice: 36.57 } }).error).toBe('Price must be on the 0.05 grid');
  });
  it('an order the app staged is changed in TWS, never re-placed (review, 5 Dec)', () => {
    expect(amendCheck({ ...base, order: order({ staged: true }), change: { lmtPrice: 36.55 } }).error).toBe('Staged by the app and not confirmed as transmitted — change it in TWS');
  });
  it('a working opening order is not changed from the app', () => {
    const open = order({ legs: [{ key: '20270219|7460|C', qty: -1 }, { key: '20270219|7625|C', qty: 1 }], action: 'SELL' });
    expect(amendCheck({ ...base, intent: 'open', order: open, change: { lmtPrice: 5 } }).error).toBe('A working entry can’t be changed from the app — cancel it and stage it again');
  });
});
