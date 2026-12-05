import { describe, it, expect } from 'vitest';
import { storySteps, storyTotals, kpiTiles } from '../engine/checkupStory';

// SPX 7460/7625 bear call: sold 8 Jan 24 Nov at 51.60, rolled 2 Dec (68.60 db out, 73.10 cr in), worth 56.85 now.
const link = { ref: 76, strikes: '7460 / 7625', entry: 51.6, closePx: 68.6, entryYmd: '20261124', rollYmd: '20261202', closeYmd: '20261203', expiry: '20270108', realised: -1702.6, net: 4.5, qty: 1, found: true };
const chain = { links: [link], banked: -1702.6, rolls: 1, startYmd: '20261124', basis: 56.1 };
const m = { pnl$: 1625, ncd: 73.1, isCredit: true, entryYmd: '20261202', nearExp: '20270115', closeDte: 21, daysToClose: 20, pace: 'ahead' };

describe('check-up story', () => {
  it('steps: each ticket opened and closed, the roll net, today’s worth', () => {
    expect(storySteps(chain, m, 1)).toEqual([
      { ymd: '20261124', verb: 'Sold', what: '8 Jan', px: 51.6, side: 'cr', pnl: null, note: null },
      { ymd: '20261202', verb: 'Closed', what: '8 Jan', px: 68.6, side: 'db', pnl: -1702.6, note: 'roll 4.50 cr' },
      { ymd: '20261202', verb: 'Sold', what: '15 Jan', px: 73.1, side: 'cr', pnl: null, note: null },
      { ymd: null, verb: 'Worth', what: '15 Jan', px: 56.85, side: null, pnl: 1625, note: null },
    ]);
  });
  it('totals: credit taken, cost to close, position', () => {
    const t = storyTotals(chain, m, 1);
    // net credit per share after the roll and fees: 73.10 − 1,702.60/100 = 56.074; in − out = position
    expect(t.inPx).toBeCloseTo(56.074, 6); expect(t.inSide).toBe('cr'); expect(t.outPx).toBeCloseTo(56.85, 6); expect(t.position).toBeCloseTo(-77.6, 6);
    expect(t.outLabel).toBe('cost to close');
  });
  it('tiles: position, this spread, banked, manage by', () => {
    expect(kpiTiles(chain, m, 1, 162.9)).toEqual([
      { id: 'position', label: 'Position', value: '−$78', sub: 'ahead of plan', tone: 'neg' },
      { id: 'spread', label: 'This spread', value: '+$1,625', sub: '73.10 → 56.85', tone: 'pos' },
      { id: 'banked', label: 'Banked in roll', value: '−$1,703', sub: '8 Jan, 51.60 → 68.60', tone: 'neg' },
      { id: 'manage', label: 'Manage by', value: '25 Dec', sub: '20 days · 163 pts cushion', tone: null },
    ]);
  });
  it('two rolls: every link oldest first, banked summed', () => {
    const l0 = { ...link, ref: 70, entry: 40, closePx: 50, entryYmd: '20261101', rollYmd: '20261110', expiry: '20261218', realised: -1000, net: 2 };
    const two = { links: [l0, link], banked: -2702.6, rolls: 2, basis: null };
    const s = storySteps(two, m, 1);
    expect(s.map(x => `${x.verb} ${x.what}`)).toEqual(['Sold 18 Dec', 'Closed 18 Dec', 'Sold 8 Jan', 'Closed 8 Jan', 'Sold 15 Jan', 'Worth 15 Jan']);
    expect(kpiTiles(two, m, 1, 100).find(t => t.id === 'banked')).toMatchObject({ label: 'Banked in 2 rolls', value: '−$2,703' });
    expect(storyTotals(two, m, 1).inPx).toBeCloseTo(73.1 - 27.026, 6);
  });
  it('a debit calendar: bought, value now; totals say debit', () => {
    const d = { pnl$: -50, ncd: -3, isCredit: false, entryYmd: '20261201', nearExp: '20261219', closeDte: 7, daysToClose: 7, pace: 'behind' };
    expect(storySteps(null, d, 1)).toEqual([
      { ymd: '20261201', verb: 'Bought', what: '19 Dec', px: 3, side: 'db', pnl: null, note: null },
      { ymd: null, verb: 'Worth', what: '19 Dec', px: 2.5, side: null, pnl: -50, note: null }]);
    expect(storyTotals(null, d, 1)).toMatchObject({ inPx: 3, inSide: 'db', outPx: 2.5, position: -50, outLabel: 'value now' });
  });
  it('an old ticket missing from Decisions: TICKET-n, realised only', () => {
    const lost = { ...link, found: false, entry: null, closePx: null, expiry: null, entryYmd: null };
    const s = storySteps({ ...chain, links: [lost] }, m, 1);
    expect(s[0]).toEqual({ ymd: '20261202', verb: 'Closed', what: 'TICKET-76', px: null, side: null, pnl: -1702.6, note: 'roll 4.50 cr' });
    expect(s).toHaveLength(3);
  });
  it('never rolled: max profit tile, no banked; no marks: dashes, no NaN', () => {
    const plain = kpiTiles(null, { ...m, pnl$: null }, 1, null, 7310);
    expect(plain.map(t => t.id)).toEqual(['position', 'spread', 'maxProfit', 'manage']);
    expect(plain[0].value).toBe('—'); expect(plain[1].sub).toBe('73.10 → —');
    expect(plain[2].value).toBe('$7,310');
    expect(JSON.stringify(plain)).not.toMatch(/NaN/);
    expect(storySteps(null, { ...m, pnl$: null }, 1).map(s => s.verb)).toEqual(['Sold']);
  });
});

describe('review fixes: totals add up, no-data cards, overdue, missing prices', () => {
  const sum = (t, q = 1) => Math.round(((t.inSide === 'cr' ? t.inPx : -t.inPx) - t.outPx) * 100 * q * 100) / 100;
  it('a credit spread rolled into a net debit says net debit, and in − out = position', () => {
    const lk = { ...link, entry: 1.2, closePx: 2.9, realised: -170, net: -1.5 };
    const mm = { ...m, ncd: 1.4, pnl$: -60 };   // new ticket sold at 1.40, now 2.00
    const t = storyTotals({ links: [lk], banked: -170, rolls: 1, basis: -0.3 }, mm, 1);
    expect(t.inSide).toBe('db'); expect(t.inPx).toBeCloseTo(0.3, 6);
    expect(sum(t)).toBeCloseTo(t.position, 6);
  });
  it('an incomplete chain (old ticket missing, no basis note) still adds up', () => {
    const t = storyTotals({ links: [{ ...link, found: false, entry: null, net: null }], banked: -1702.6, rolls: 1, basis: null }, m, 1);
    expect(sum(t)).toBeCloseTo(t.position, 6);
  });
  it('no marks: no empty Worth step', () => {
    const s = storySteps(null, { ...m, pnl$: null, ncd: 73.1, isCredit: true }, 1);
    expect(s.map(x => x.verb)).toEqual(['Sold']);
  });
  it('a passed manage date says how far past; a missing old ticket’s banked tile has no empty prices', () => {
    expect(kpiTiles(chain, { ...m, daysToClose: -3 }, 1, 50).find(t => t.id === 'manage').sub).toBe('3 days past · 50 pts cushion');
    const lost = { ...chain, links: [{ ...link, found: false, entry: null, closePx: null, expiry: null }] };
    expect(kpiTiles(lost, m, 1, 50).find(t => t.id === 'banked').sub).toBe('TICKET-76');
  });
});
