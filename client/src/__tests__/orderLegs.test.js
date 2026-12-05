import { describe, it, expect } from 'vitest';
import { comboLegsOf, orderLegsSigned, legKeyOfContract } from '../../../bridge/orderLegs.js';

const map = new Map([[1, '20270108|7460|C'], [2, '20270108|7625|C']]);

describe('order legs from a TWS contract', () => {
  it('reads a combo: BUY → +ratio, SELL → −ratio', () => {
    const bag = { secType: 'BAG', comboLegs: [{ conId: 1, ratio: 1, action: 'BUY' }, { conId: 2, ratio: 1, action: 'SELL' }] };
    expect(comboLegsOf(bag, map)).toEqual([{ key: '20270108|7460|C', qty: 1 }, { key: '20270108|7625|C', qty: -1 }]);
  });
  it('is null while a leg conId is not yet known', () => {
    const bag = { secType: 'BAG', comboLegs: [{ conId: 1, ratio: 1, action: 'BUY' }, { conId: 9, ratio: 1, action: 'SELL' }] };
    expect(comboLegsOf(bag, map)).toBeNull();
  });
  it('reads a single option as one leg', () => {
    const opt = { secType: 'OPT', symbol: 'SPX', lastTradeDateOrContractMonth: '20270115', strike: 7460, right: 'C' };
    expect(comboLegsOf(opt, map)).toEqual([{ key: 'SPX 20270115 7460 C', qty: 1 }]);
    expect(legKeyOfContract({ symbol: 'SPX', lastTradeDateOrContractMonth: '20270115', strike: 7460, right: 'CALL' })).toBe('SPX 20270115 7460 C');
  });
  it('a SELL order flips the legs into the position change if it fills', () => {
    const legs = [{ key: 'a', qty: 1 }, { key: 'b', qty: -1 }];
    expect(orderLegsSigned(legs, 'SELL')).toEqual([{ key: 'a', qty: -1 }, { key: 'b', qty: 1 }]);
    expect(orderLegsSigned(legs, 'BUY')).toEqual(legs);
    expect(orderLegsSigned(null, 'BUY')).toBeNull();
  });
});
