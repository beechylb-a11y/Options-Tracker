/* 45DTE shadow-loop candidates (16 Dec 2026): fill cost, IV − HV for sellers, IV rank for
   calendars and diagonals. Registered, judged on the book's own real marks, and silent until
   there is enough. Nothing here changes a verdict. */
import { describe, it, expect } from 'vitest';
import { CANDIDATES_45, CAND45_N, candidates45, testCandidate, fillCostPct, vrpOf } from '../engine/suggest45.js';
import { suggestions } from '../engine/suggest.js';
import { scanCategory } from '../engine/scanShadow.js';

// A settled 45DTE scan verdict on a 5-wide put credit spread: credit 1.50 at the touch, max loss $350.
function row(i, { pnl, spread = 0.05, iv = 20, hv = 18, ivr = 40, strategy = 'Credit spread', legs } = {}) {
  const day = String(1 + Math.floor(i / 4)).padStart(2, '0');
  return { id: i, engine: '45DTE', session_date: `2026-${String(1 + Math.floor(i / 80)).padStart(2, '0')}-${day}`, first_seen: `t${String(i).padStart(4, '0')}`,
    underlying: 'SPY', strategy, legs: legs || [{ strike: 670, right: 'P', qty: -1 }, { strike: 665, right: 'P', qty: 1 }],
    inputs: { iv, hv, ivr, scan: { quote: { open: 1.5, mid: 1.5 + spread / 2, spread } } },
    track: { v: 1, done: true, entry: { open: 1.5, mid: 1.5 + spread / 2, spread }, exits: { natural: { pnl, reason: 'time' }, mid: { pnl, reason: 'time' } } } };
}
const CAL = [{ strike: 670, right: 'C', qty: 1, expiry: '20270219' }, { strike: 670, right: 'C', qty: -1 }];

describe('what a candidate reads off a verdict', () => {
  it('fill cost is the spread as a share of max loss at the touch', () => {
    expect(fillCostPct(row(0, { pnl: 10, spread: 0.07 }))).toBeCloseTo(2, 6);        // $7 on $350
    expect(fillCostPct({ legs: [], inputs: {} })).toBeNull();
    expect(vrpOf(row(0, { pnl: 1, iv: 22, hv: 17.5 }))).toBeCloseTo(4.5, 6);
    expect(vrpOf({ inputs: { iv: 22 } })).toBeNull();
  });
  it('each candidate picks only its own structures', () => {
    const [fill, vrp, ts] = CANDIDATES_45;
    const credit = { row: row(1, { pnl: 5 }), R: 0.01 }, cal = { row: row(2, { pnl: 5, strategy: 'Calendar spread', legs: CAL }), R: 0.01 };
    expect(fill.pick(credit)).toBe(true);
    expect(vrp.pick(credit)).toBe(true);
    expect(vrp.pick(cal)).toBe(false);
    expect(ts.pick(cal)).toBe(true);
    expect(ts.pick(credit)).toBe(false);
    // A calendar stored as the same contract twice (before 16 Dec) is not a time spread to judge.
    expect(ts.pick({ row: row(3, { pnl: 5, strategy: 'Calendar spread', legs: [{ strike: 670, right: 'C', qty: 1 }, { strike: 670, right: 'C', qty: -1 }] }), R: 0 })).toBe(false);
  });
});

describe('the test', () => {
  it('waits under the count, and says how many it has', () => {
    const rows = Array.from({ length: 20 }, (_, i) => row(i, { pnl: 30 }));
    const c = candidates45(rows);
    expect(c.suggestions).toEqual([]);
    expect(c.waiting.find(w => /fill-cost/.test(w.what))).toMatchObject({ n: 20, need: CAND45_N });
    // the three candidates, plus the wing-width reading (16 Dec 2026), which these rows carry none of
    expect(c.waiting.length).toBe(4);
    expect(c.waiting.find(w => /wing width/.test(w.what))).toMatchObject({ n: 0 });
  });
  it('proposes a fill-cost limit when wide spreads lose in both the earlier and the latest verdicts', () => {
    // Every second verdict has a wide spread (10% of max loss) and loses; the tight ones win.
    const rows = Array.from({ length: 160 }, (_, i) => (i % 2 ? row(i, { pnl: -90 + (i % 7) * 5, spread: 0.35 }) : row(i, { pnl: 40 + (i % 5) * 4, spread: 0.04 })));
    const s = candidates45(rows).suggestions.find(x => x.id === 'fill45');
    expect(s.tone).toBe('change');
    expect(s.title).toMatch(/over 8% of max loss/);
    expect(s.evidence).toMatch(/Latest third/);
    expect(s.evidence).toMatch(/Backtest/);
  });
  it('keeps "no limit" on noise', () => {
    let seed = 3; const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
    let changes = 0;
    for (let k = 0; k < 20; k++) {
      const rows = Array.from({ length: 160 }, (_, i) => row(i, { pnl: Math.round((rnd() - 0.5) * 300), spread: 0.02 + rnd() * 0.4, iv: 15 + rnd() * 10, hv: 15 + rnd() * 10 }));
      changes += candidates45(rows).suggestions.filter(x => x.tone === 'change').length;
    }
    expect(changes).toBeLessThanOrEqual(2);              // 40 tests on pure noise
  });
  it('a limit that only looked good on the earlier verdicts is not proposed', () => {
    const rows = Array.from({ length: 160 }, (_, i) => {
      const wide = i % 2 === 1, early = i < 106;
      return row(i, { pnl: wide ? (early ? -80 : 60) : (early ? 50 : -20), spread: wide ? 0.35 : 0.04 });
    });
    const t = testCandidate(CANDIDATES_45[0], rows.map(r => ({ row: r, R: r.track.exits.natural.pnl / 350 })));
    expect(t.best).toBe(8);
    expect(t.holds).toBe(false);
    expect(candidates45(rows).suggestions.find(x => x.id === 'fill45').tone).toBe('keep');
  });
  it('time spreads are judged on IV rank, sellers on IV − HV', () => {
    const cal = Array.from({ length: 120 }, (_, i) => row(i, { pnl: i % 2 ? -60 : 70, ivr: i % 2 ? 60 : 15, strategy: 'Calendar spread', legs: CAL }));
    // a calendar's risk is its debit: give it one
    for (const r of cal) { r.inputs.scan.quote.open = -3.5; r.track.entry.open = -3.5; }
    const sell = Array.from({ length: 120 }, (_, i) => row(200 + i, { pnl: i % 2 ? -70 : 60, iv: 20, hv: i % 2 ? 23 : 15 }));
    const out = candidates45([...cal, ...sell]).suggestions;
    expect(out.find(x => x.id === 'ts-ivr45').title).toMatch(/IV rank is under (25|35|50)/);
    expect(out.find(x => x.id === 'vrp45').title).toMatch(/implied vol is/);
  });
});

describe('in the suggestions list', () => {
  it('shows up as waiting items and never touches a verdict', () => {
    const rows = Array.from({ length: 12 }, (_, i) => row(i, { pnl: 30 }));
    const s = suggestions(rows);
    expect(s.waiting.filter(w => /45DTE/.test(w.what)).length).toBeGreaterThanOrEqual(3);
    // A wide spread is still a trade to the scan: the candidates only report.
    expect(scanCategory({ setup: 'B Setup', setupScore: 60, bestRating: 'GOOD', blockers: [], warnings: [] }, '45dte')).toBe('trade');
  });
});
