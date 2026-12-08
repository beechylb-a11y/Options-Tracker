/* Autotrack steps C and D (30 Nov 2026): the exit rules run on real TWS marks, and
   calibration / model-vs-real read them. */
import { describe, it, expect } from 'vitest';
import { initTrack, stepTrack, finishTrack, realOutcome, trackState, etStamp, timeExitOf, modelVsReal, modelVsRealRead, structureGroup } from '../engine/realMarks.js';
import { outcomeOf, calibrate, DIMENSIONS, sourceOf } from '../engine/calibration.js';

// A 0DTE SPX put credit spread: short 6740P, long 6720P, quoted at the scan for 2.00 natural / 2.20 mid.
const legs = [{ strike: 6740, right: 'P', qty: -1 }, { strike: 6720, right: 'P', qty: 1 }];
const row0 = (extra = {}) => ({ id: 1, engine: '0DTE', underlying: 'SPX', strategy: 'Bull put spread', legs, expiry: '20261130', entry_net: 2.0,
  first_seen: '2026-11-30T15:30:00Z',
  inputs: { scan: { source: 'scan-auto', slot: '10:30', quote: { open: 2.0, mid: 2.2, close: 2.4, spread: 0.4, at: '2026-11-30T15:30:00Z' } } }, ...extra });
// New York 10:31 … on 30 Nov (EST, UTC−5)
const at = hhmm => { const [h, m] = hhmm.split(':').map(Number); return new Date(Date.UTC(2026, 10, 30, h + 5, m)); };
// mark = what the holding is worth (a short spread is worth minus its price); spread = natural width
const combo = (price, width = 0.4) => ({ ok: true, mark: -price, spread: width });

describe('realMarks — 0DTE', () => {
  it('starts from the scan quote and marks once a minute', () => {
    const r = row0();
    let tr = initTrack(r, null, at('10:31'));
    expect(tr.entry).toMatchObject({ open: 2.0, mid: 2.2, from: 'scan' });
    tr = stepTrack(tr, r, combo(2.1), at('10:31'));
    tr = stepTrack(tr, r, combo(2.1), at('10:31'));                 // same minute: ignored
    expect(tr.path).toHaveLength(1);
    expect(tr.path[0]).toEqual([202611301031, -210, 40]);
    expect(tr.mfe).toBeCloseTo(0.1, 6);
  });

  it('target on the mark (25% of the entry premium), filled at the touch and at mid', () => {
    const r = row0();
    let tr = initTrack(r, null, at('10:31'));
    tr = stepTrack(tr, r, combo(1.9), at('10:40'));
    expect(tr.exits.natural).toBeUndefined();
    tr = stepTrack(tr, r, combo(1.45, 0.3), at('11:05'));            // mark −1.45: +0.55 on 2.00, +0.75 on 2.20
    expect(tr.exits.natural).toMatchObject({ reason: 'target', at: 202611301105 });
    // natural: entry 2.00 + close (−1.45 − 0.15) = +0.40 → $40 − 2 legs × 2 sides × $0.65
    expect(tr.exits.natural.pnl).toBe(Math.round(40 - 2.6));        // whole dollars, as the managed model
    expect(tr.exits.mid).toMatchObject({ reason: 'target', pnl: Math.round(75 - 2.6) });
    expect(tr.done).toBe(false);                                    // 0DTE keeps marking to the bell
  });

  it('into shares: time exit at 15:45, then the 15:59 mark is the hold and closes the track', () => {
    const r = row0({ underlying: 'SPY' });
    let tr = initTrack(r, null, at('10:31'));
    tr = stepTrack(tr, r, combo(2.3), at('15:44'));
    expect(tr.exits.natural).toBeUndefined();
    tr = stepTrack(tr, r, combo(2.3), at('15:45'));
    expect(tr.exits.natural.reason).toBe('time');
    tr = stepTrack(tr, r, combo(0.05, 0.1), at('15:59'));
    expect(tr.done).toBe(true);
    expect(tr.hold.natural.reason).toBe('hold');
    expect(tr.hold.natural.pnl).toBe(Math.round((2.0 - 0.05 - 0.05) * 100 - 1.3));   // one side of commission
    expect(realOutcome({ track: tr }).reason).toBe('time');
    expect(trackState({ track: tr })).toBe('done');
  });

  it('time exits follow rules0.js: cash settled to the 16:00 settlement, into shares 15:45', () => {
    expect(timeExitOf({ engine: '0DTE', strategy: 'Iron butterfly', underlying: 'SPX', expiry: '20261130' }).min).toBe(16 * 60);
    expect(timeExitOf({ engine: '0DTE', strategy: 'Iron butterfly', underlying: 'QQQ', expiry: '20261130' }).min).toBe(15 * 60 + 45);
    expect(timeExitOf({ engine: '45DTE', strategy: 'Credit spread', expiry: '20270115' }).ymd).toBe('20261225');
  });

  it('a ticket verdict with no scan quote starts on its first mark, if soon enough', () => {
    const r = row0({ inputs: {}, first_seen: '2026-11-30T15:30:00Z' });
    expect(initTrack(r, combo(2.0), at('10:35')).entry.from).toBe('first mark');
    expect(initTrack(r, combo(2.0), at('11:30')).skipped).toMatch(/no entry quote/);
    expect(initTrack(r, { ok: false }, at('10:35'))).toBe(null);       // try again next minute
  });

  it('finishTrack closes what the bell left open', () => {
    const r = row0();
    let tr = initTrack(r, null, at('10:31'));
    tr = stepTrack(tr, r, combo(2.1), at('15:40'));
    tr = finishTrack(tr, r, at('16:02'));
    expect(tr.done).toBe(true);
    expect(tr.exits.natural.reason).toBe('time');
    expect(tr.hold.mid.reason).toBe('hold');
  });

  it('a minute with a leg missing is counted, not marked', () => {
    const r = row0();
    const tr = stepTrack(initTrack(r, null, at('10:31')), r, { ok: false, missing: ['6720P'] }, at('10:32'));
    expect(tr.missing).toBe(1);
    expect(tr.path).toHaveLength(0);
  });
});

describe('realMarks — 45DTE', () => {
  it('done at the rule exit (50% of max profit)', () => {
    const r = { engine: '45DTE', strategy: 'Credit spread', legs: [{ strike: 600, right: 'P', qty: -1 }, { strike: 595, right: 'P', qty: 1 }],
      expiry: '20270115', inputs: { scan: { quote: { open: 1.5, mid: 1.6, spread: 0.2, at: '2026-11-30T16:00:00Z' } } } };
    let tr = initTrack(r, null, at('11:15'));
    tr = stepTrack(tr, r, combo(1.2, 0.1), at('11:15'));
    expect(tr.done).toBe(false);
    tr = stepTrack(tr, r, combo(0.7, 0.1), new Date('2026-12-10T16:15:00Z'));
    expect(tr.exits.natural.reason).toBe('target');
    expect(tr.done).toBe(true);
  });
});

describe('calibration reads real outcomes', () => {
  const done = t => {
    const r = row0();
    let tr = initTrack(r, null, at('10:31'));
    tr = stepTrack(tr, r, combo(t, 0.2), at('11:00'));
    return { ...r, track: finishTrack(tr, r, at('16:01')), category: 'trade', settled_at: null, managed_at: '2026-11-30', pnl_managed: 30 };
  };
  it("outcome 'real' uses the natural exit, 'real-mid' the mid one, R on the real entry", () => {
    const r = done(1.4);
    const o = outcomeOf(r, 'real');
    expect(o.pnl).toBe(r.track.exits.natural.pnl);
    expect(o.R).toBeCloseTo(o.pnl / 1800, 6);                       // max loss on 2.00 credit, 20 wide = $1,800
    expect(outcomeOf(r, 'real-mid').pnl).toBe(r.track.exits.mid.pnl);
    expect(outcomeOf({ ...r, track: null }, 'real')).toBe(null);
  });
  it('source and scan-time dimensions', () => {
    const rows = [done(1.4), { ...done(1.5), inputs: { scan: { source: 'scan-app', slot: '11:30', quote: done(1).inputs.scan.quote } } }, { ...done(1.5), inputs: {} }];
    expect(rows.map(sourceOf)).toEqual(['scan-auto', 'scan-app', 'ticket']);
    expect(calibrate(rows, 'source', { outcome: 'real' }).map(g => g.key)).toEqual(['Timed scan', 'App scan', 'Ticket']);
    expect(calibrate(rows, 'slot', { outcome: 'real' }).map(g => g.key).sort()).toEqual(['10:30', '11:30']);
    expect(calibrate(rows, 'category', { outcome: 'real', source: 'scan-auto' })[0].recorded).toBe(1);
    expect(DIMENSIONS.source.label).toBe('Source');
  });
  it('model vs real: model − real per contract, grouped by structure', () => {
    const rows = Array.from({ length: 12 }, (_, i) => ({ ...done(1.4 + (i % 3) * 0.01), pnl_managed: 80 }));
    const t = modelVsReal(rows);
    expect(t[0].group).toBe('All');
    expect(t[0].n).toBe(12);
    expect(t[0].diff.m).toBeGreaterThan(0);                         // the model said $80, the quotes paid less
    expect(modelVsRealRead(t[0]).tone).toBe('bad');
    expect(structureGroup('Bull put spread')).toBe('Credit spreads');
    expect(structureGroup('Iron butterfly')).toBe('Condors & iron flies');
    expect(modelVsRealRead({ n: 3, diff: { lo: null } }).text).toMatch(/too few/);
  });
});

describe('etStamp', () => {
  it('New York YYYYMMDDHHMM across DST', () => {
    expect(etStamp(new Date('2026-11-30T15:30:00Z'))).toBe(202611301030);
    expect(etStamp(new Date('2026-07-01T14:30:00Z'))).toBe(202607011030);
  });
});
