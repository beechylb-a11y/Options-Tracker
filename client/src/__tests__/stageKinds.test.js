import { describe, it, expect } from 'vitest';
import { buildStage, heldCheck } from '../../../bridge/stageOrder.js';

const rollLegs = [
  { strike: 7460, right: 'C', qty: 1, expiry: '20270108' },    // buy back the short
  { strike: 7625, right: 'C', qty: -1, expiry: '20270108' },   // sell the long
  { strike: 7460, right: 'C', qty: -1, expiry: '20270115' },   // sell the new short
  { strike: 7625, right: 'C', qty: 1, expiry: '20270115' },    // buy the new long
];

describe('stage a roll', () => {
  it('a credit roll is one SELL combo across two expiries, DAY, never transmitted', () => {
    const p = buildStage({ kind: 'roll', underlying: 'SPX', legs: rollLegs, lots: 1, side: 'credit', entry: 4.5, entryTif: 'GTC' });
    expect(p.error).toBeUndefined();
    expect(p.parent).toMatchObject({ action: 'SELL', lmtPrice: 4.5, tif: 'DAY', transmit: false, totalQuantity: 1 });
    expect(p.children).toEqual([]);
    expect(p.comboLegs.map(l => l.legKey)).toEqual(['20270108|7460|C', '20270108|7625|C', '20270115|7460|C', '20270115|7625|C']);
    // sold combo: each leg's action is flipped, so selling it buys back the old short
    expect(p.comboLegs[0].action).toBe('SELL');
    expect(p.summary[0]).toMatch(/^ROLL SPX 8 Jan→15 Jan/);
  });
  it('more than 4 legs: roll each side or key it by hand', () => {
    const eight = [...rollLegs, ...rollLegs.map(l => ({ ...l, right: 'P', strike: l.strike - 1000 }))];
    expect(buildStage({ kind: 'roll', underlying: 'SPX', legs: eight, lots: 1, side: 'credit', entry: 4.5 }).error)
      .toBe('TWS combos take up to 4 legs — roll each side, or key it by hand');
  });
  it('an even roll needs a limit of at least one tick', () => {
    expect(buildStage({ kind: 'roll', underlying: 'SPX', legs: rollLegs, lots: 1, side: 'credit', entry: 0 }).error)
      .toBe('Even roll — set a limit of at least one tick');
  });
});

describe('stage a stand-alone target', () => {
  const held = [{ strike: 7460, right: 'C', qty: -1, expiry: '20270115' }, { strike: 7625, right: 'C', qty: 1, expiry: '20270115' }];
  it('a credit position closes with a BUY GTC on the 0.05 grid, no parent', () => {
    const p = buildStage({ kind: 'target', underlying: 'SPX', legs: held, lots: 1, side: 'credit', price: 36.57, entry: 73.1 });
    expect(p.error).toBeUndefined();
    expect(p.parent).toMatchObject({ action: 'BUY', lmtPrice: 36.55, tif: 'GTC', transmit: false });
    expect(p.children).toEqual([]);
    expect(p.summary[0]).toBe('BUY 1 SPX 7460/7625 15 Jan @ 36.55 (profit target) GTC');
  });
  it('a target past the credit taken in is refused', () => {
    expect(buildStage({ kind: 'target', underlying: 'SPX', legs: held, lots: 1, side: 'credit', price: 80, entry: 73.1 }).error)
      .toBe('A credit trade’s profit target must cost less than the credit taken in');
  });
});

describe('held check', () => {
  const legs = [{ strike: 7460, right: 'C', qty: -1, expiry: '20270115' }, { strike: 7625, right: 'C', qty: 1, expiry: '20270115' }];
  const pos = acct => [{ account: acct, key: 'SPX 20270115 7460 C', qty: -1 }, { account: acct, key: 'SPX 20270115 7625 C', qty: 1 }];
  it('passes when the account holds enough', () => expect(heldCheck(legs, pos('DU1'), 'DU1', 1, 'SPX')).toBeNull());
  it('names how many are held when short', () => expect(heldCheck(legs, pos('DU1'), 'DU1', 2, 'SPX')).toBe('Only 1 held on these legs in DU1'));
  it('another account holding the legs does not count', () => expect(heldCheck(legs, pos('U9'), 'DU1', 1, 'SPX')).toBe('Only 0 held on these legs in DU1'));
});
