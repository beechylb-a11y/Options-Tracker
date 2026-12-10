import { describe, it, expect } from 'vitest';
import { strategyName, extendedTargetOf, parseLegsLine, legsOfTicket, holdCandidates, initHold, stepHold, holdDone, holdOutcome, holdSummary } from '../engine/holdShadow';

// The 9 Dec example: SPX 7460/7625 bear call, rolled from ticket 76, 73.10 credit, exp 15 Jan 2027.
const t76 = { row_no: 76, engine: '45DTE', status: 'Closed', notes: 'Legs: -1 7460C 20270108 / +1 7625C 20270108\nmore', wing_strikes: '7460 / 7625' };
const t83 = { row_no: 83, engine: '45DTE', status: 'Closed', underlying: 'SPX', strategy: 'SPX - Credit spread - 1 contract', contracts: '1',
  net_debit_credit: '73.1', close_date: '2026-12-09', close_price: '36.55', actual_pnl: '3650.49', account: 'paper',
  wing_strikes: '7460 / 7625', notes: 'Rolled from TICKET-76 (7460 / 7625, entry 51.60 cr). Closed old @ 68.60 db. Opened new @ 73.10 cr, exp 2027-01-15. Net roll 4.50 cr.' };
const closeByOf = () => ({ ymd: '2026-12-24' });
// ET stamp → a Date at that New York wall time (EST, UTC−5 in December/January).
const at = s => new Date(Date.UTC(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8), +s.slice(8, 10) + 5, +s.slice(10, 12)));
const combo = (mark, spread = 1) => ({ ok: true, mark, spread });

describe('shadow holds', () => {
  it('reads the strategy and the next target up', () => {
    expect(strategyName('SPX - Credit spread - 1 contract')).toBe('Credit spread');
    expect(strategyName('SPY - Iron Condor - Normal - 5 contracts')).toBe('Iron Condor - Normal');
    expect(extendedTargetOf({ target: 50 })).toBe(75);
    expect(extendedTargetOf({ target: 25 })).toBe(50);
  });

  it('parses legs, and a roll takes the parent legs with the new strikes and expiry', () => {
    expect(parseLegsLine(t76.notes)).toEqual([{ qty: -1, strike: 7460, right: 'C', expiry: '20270108' }, { qty: 1, strike: 7625, right: 'C', expiry: '20270108' }]);
    const byRow = new Map([[76, t76], [83, t83]]);
    expect(legsOfTicket(t83, byRow)).toEqual([{ qty: -1, strike: 7460, right: 'C', expiry: '20270115' }, { qty: 1, strike: 7625, right: 'C', expiry: '20270115' }]);
  });

  it('picks profitable 45DTE closes before the close-by, never rolls or losers', () => {
    const rolled = { ...t76, underlying: 'SPX', strategy: 'SPX - Credit spread - 1 contract', net_debit_credit: '51.95', close_date: '2026-12-02', actual_pnl: '50' };
    const loser = { ...t83, row_no: 84, actual_pnl: '-100' };
    const closes = [{ ticket_ref: '83', notes: 'T1 TWS fill @ 36.55 db (plan 50% @ 36.55 db) · win' }, { ticket_ref: '76', notes: 'ROLLED → 7460 / 7625' }];
    const c = holdCandidates([t76, rolled, t83, loser], closes, closeByOf, '20261211');
    expect(c).toHaveLength(1);
    expect(c[0]).toMatchObject({ ticketRef: 83, underlying: 'SPX', strategy: 'Credit spread', expiry: '20270115', closeBy: '20261224',
      entryNet: 73.1, contracts: 1, closedAt: '20261209', closeReason: 'target' });
    expect(holdCandidates([t76, t83], closes, () => ({ ymd: '2026-12-08' }), '20261211')).toHaveLength(0);   // closed after the close-by
    expect(holdCandidates([t76, t83], closes, closeByOf, '20270118')).toHaveLength(0);                       // already expired
  });

  it('turns the marks into Extended (75% or close-by), close-by and expiry', () => {
    const row = { legs: [{ qty: -1, strike: 7460, right: 'C' }, { qty: 1, strike: 7625, right: 'C' }], entryNet: 73.1, contracts: 1,
      strategy: 'Credit spread', underlying: 'SPX', expiry: '20270115', closeBy: '20261224', closedAt: '20261209', realisedPnl: 3650.49 };
    let tr = initHold(at('202612100945'));
    tr = stepHold(tr, combo(-30), at('202612100945'));      // +43.10
    tr = stepHold(tr, combo(-17), at('202612150945'));      // +56.10 ≥ 75% of 73.10 (54.83): Extended fires here
    tr = stepHold(tr, combo(-40), at('202612180945'));      // gave some back
    tr = stepHold(tr, combo(-5), at('202612241530'));       // close-by
    tr = stepHold(tr, combo(-0.2, 0.1), at('202701151530'));
    const o = holdOutcome(row, tr);
    expect(o.extPct).toBe(75);
    expect(o.t75).toMatchObject({ at: 202612150945, reason: '75% target' });
    expect(o.ext.at).toBe(202612150945);
    expect(o.ext.pnl).toBe(Math.round((73.1 - 17 - 0.5) * 100 - 2.6));        // filled at the touch, both sides
    expect(o.d21).toMatchObject({ at: 202612241530, reason: 'close-by' });
    expect(o.exp).toMatchObject({ reason: 'expiry (settled, mid)' });
    expect(o.exp.pnl).toBe(Math.round((73.1 - 0.2) * 100 - 1.3));             // cash settled: mid, opening fees only
    expect(o.worst.at).toBe(202612180945);
    expect(o.late).toBe(true);                                                  // first mark the day after the close
    expect(holdDone(row, tr, 202701151530)).toBe(true);
    // 24 Dec closes at 13:00: its 12:45 mark is the close-by once a later day's mark is in
    let e = stepHold(stepHold(initHold(), combo(-30), at('202612241245')), combo(-25), at('202612281000'));
    expect(holdOutcome(row, { path: e.path.slice(0, 1) }).d21).toBeNull();
    expect(holdOutcome(row, e).d21.at).toBe(202612241245);
    // pricing that starts after the close-by never saw it
    expect(holdOutcome(row, stepHold(initHold(), combo(-10), at('202612281000'))).d21).toBeNull();
    expect(holdDone(row, { path: tr.path.slice(0, 3) }, 202612181000)).toBe(false);
  });

  it('sums finished holds against what closing at the target made', () => {
    const rows = [
      { done: true, close_reason: 'target', outcome: { actual: 100, ext: { pnl: 150 }, d21: { pnl: 120 }, exp: { pnl: -300 } } },
      { done: true, close_reason: 'target', outcome: { actual: 200, ext: { pnl: 180 }, d21: { pnl: 260 }, exp: { pnl: 300 } } },
      { done: false, close_reason: 'target', outcome: null },
    ];
    expect(holdSummary(rows)).toEqual({ n: 2, watching: 1, actual: 300, ext: 330, d21: 380, exp: 0, extBetter: 1, d21Better: 2, expBetter: 1 });
  });
});
