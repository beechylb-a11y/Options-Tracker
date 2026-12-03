import { describe, it, expect } from 'vitest';
import { comboTranches, closingFills, rollFills } from '../utils/fillMatch';

// SPX 7460/7625 bear call, entered 24 Nov at 51.60 cr (8 Jan), rolled in TWS on 2 Dec
// to 15 Jan as one four-leg combo (orderId 0, permId 926955702). The executions as
// tws_executions holds them.
const ex = (strike, expiry, side, price, extra = {}) => ({
  execId: `0002.abc.${strike}.${expiry}`, orderId: 0, permId: 926955702, time: '20261202 16:23:13',
  symbol: 'SPX', secType: 'OPT', side, qty: 1, price, strike, right: 'C', expiry, commission: 1.60528, ...extra,
});
const entry = [
  { execId: 'e1', orderId: 72, permId: 1725585053, time: '20261124 10:32:14', symbol: 'SPX', secType: 'OPT', side: 'SLD', qty: 1, price: 95.8, strike: 7460, right: 'C', expiry: '20270108', commission: 1.63 },
  { execId: 'e2', orderId: 72, permId: 1725585053, time: '20261124 10:32:14', symbol: 'SPX', secType: 'OPT', side: 'BOT', qty: 1, price: 44.2, strike: 7625, right: 'C', expiry: '20270108', commission: 1.63 },
];
const roll = [
  ex(7460, '20270115', 'SLD', 134.3), ex(7625, '20270108', 'SLD', 48.7),
  ex(7460, '20270108', 'BOT', 117.3), ex(7625, '20270115', 'BOT', 61.2),
];
const ticket = { underlying: 'SPX', strikes: [7460, 7625], isCredit: true, entryDate: '2026-11-24' };

describe('rollFills', () => {
  it('splits the 2 Dec SPX combo into the close of 8 Jan and the open of 15 Jan', () => {
    const r = rollFills(comboTranches([...entry, ...roll]), ticket);
    expect(r).toMatchObject({ shape: 'combo', qty: 1, closeAt: 68.6, openAt: 73.1, openSide: 'cr',
      oldExpiry: '20270108', expiry: '2027-01-15', newStrikes: [7460, 7625], date: '2026-12-02' });
    expect(r.closeFees).toBeCloseTo(3.21, 2);
    expect(r.openFees).toBeCloseTo(3.21, 2);
    expect(r.legsLine).toBe('-1 7460C 20270115 / +1 7625C 20270115');
  });

  it('skips a roll already recorded', () => {
    const tr = comboTranches(roll);
    expect(rollFills(tr, { ...ticket, recordedNotes: [`TWS roll [${tr[0].key}]`] })).toBeNull();
  });

  it('finds a roll done as two orders: close, then open later on a later expiry', () => {
    const close = [
      { execId: 'c1', orderId: 80, time: '20261202 11:00:00', symbol: 'SPX', secType: 'OPT', side: 'BOT', qty: 1, price: 117.3, strike: 7460, right: 'C', expiry: '20270108' },
      { execId: 'c2', orderId: 80, time: '20261202 11:00:00', symbol: 'SPX', secType: 'OPT', side: 'SLD', qty: 1, price: 48.7, strike: 7625, right: 'C', expiry: '20270108' },
    ];
    const open = [
      { execId: 'o1', orderId: 81, time: '20261202 11:02:00', symbol: 'SPX', secType: 'OPT', side: 'SLD', qty: 1, price: 134.3, strike: 7460, right: 'C', expiry: '20270115' },
      { execId: 'o2', orderId: 81, time: '20261202 11:02:00', symbol: 'SPX', secType: 'OPT', side: 'BOT', qty: 1, price: 61.2, strike: 7625, right: 'C', expiry: '20270115' },
    ];
    const r = rollFills(comboTranches([...close, ...open]), ticket);
    expect(r).toMatchObject({ shape: 'two', qty: 1, closeAt: 68.6, openAt: 73.1, openSide: 'cr', expiry: '2027-01-15' });
    expect(r.keys).toHaveLength(2);
  });

  it('returns null with no roll in the fills', () => {
    expect(rollFills(comboTranches(entry), ticket)).toBeNull();
  });
});

describe('closingFills and rolls', () => {
  it('never reads a debit roll out in time as a close', () => {
    // Same strikes, net debit: close 68.60 db, open 127.30 − 61.20 = 66.10 cr → 2.50 db.
    const debitRoll = roll.map(l => (l.strike === 7460 && l.expiry === '20270115' ? { ...l, price: 127.3 } : l));
    expect(closingFills(comboTranches(debitRoll), ticket)).toBeNull();
    expect(rollFills(comboTranches(debitRoll), ticket)).toMatchObject({ closeAt: 68.6, openAt: 66.1, openSide: 'cr' });
  });
});
