/* Wing width measured as a pair (16 Dec 2026).
   The strike study reported R, and R divides by max loss, so a wider wing improves the
   ratio by growing its denominator: on the study's own 20Δ condor rows the dollar result
   barely moved (−$91 at 0.2 wings, −$104 at 0.5, −$82 at 1.0) while capital at risk went
   $1,304 → $6,989. So the pair is recorded and read in dollars, and it proposes nothing. */
import { describe, it, expect } from 'vitest';
import { widenWings } from '../engine/scanShadow';
import { wingPairs, wingReport, candidates45, WING_PAIRS_N } from '../engine/suggest45';
import { computeScan } from '../utils/multiScan.js';
import { recordScanResults } from '../utils/scanRecord.js';

const condor = (sp, lp, sc, lc) => [
  { strike: lp, right: 'P', qty: 1 }, { strike: sp, right: 'P', qty: -1 },
  { strike: sc, right: 'C', qty: -1 }, { strike: lc, right: 'C', qty: 1 }];

describe('widenWings', () => {
  it('pushes both longs out by the factor and leaves the shorts alone', () => {
    const w = widenWings(condor(690, 680, 720, 730), 2);
    expect(w.map(l => l.strike)).toEqual([670, 690, 720, 740]);
    expect(w.filter(l => l.qty < 0).map(l => l.strike)).toEqual([690, 720]);
  });

  it('widens a two-leg vertical on the side it has', () => {
    const put = [{ strike: 680, right: 'P', qty: 1 }, { strike: 695, right: 'P', qty: -1 }];
    expect(widenWings(put, 2).map(l => l.strike)).toEqual([665, 695]);
    const call = [{ strike: 720, right: 'C', qty: -1 }, { strike: 735, right: 'C', qty: 1 }];
    expect(widenWings(call, 3).map(l => l.strike)).toEqual([720, 765]);
  });

  it('refuses anything that is not a clean wing shape', () => {
    expect(widenWings([{ strike: 700, right: 'C', qty: -1 }], 2)).toBe(null);           // naked
    expect(widenWings(condor(690, 680, 720, 730), 1)).toBe(null);                        // no widening
    // a calendar carries its own expiry per leg: no wing to widen
    expect(widenWings([{ strike: 700, right: 'C', qty: -1, expiry: '20270115' },
      { strike: 700, right: 'C', qty: 1, expiry: '20270219' }], 2)).toBe(null);
    const fly = [{ strike: 690, right: 'C', qty: 1 }, { strike: 700, right: 'C', qty: -2 }, { strike: 710, right: 'C', qty: 1 }];
    expect(widenWings(fly, 2)).toBe(null);                                               // three legs one side
  });
});

const pairRow = (day, dSpread, dRisk, extra = {}) => ({
  engine: '45DTE', session_date: day, legs: condor(690, 680, 720, 730), strategy: 'Iron Condor',
  inputs: { wingTest: { v: 2,
    base: { factor: 1, spreadDollars: 60, risk: 1000, spreadPct: 6, ...(extra.base || {}) },
    arms: [
      { factor: 0.4, spreadDollars: 60 - dSpread * 0.4, risk: 1000 + dRisk * -0.3, spreadPct: 9, dSpread: -dSpread * 0.4, dRisk: dRisk * -0.3 },
      { factor: 2, spreadDollars: 60 + dSpread, risk: 1000 + dRisk, spreadPct: 3, dSpread, dRisk, ...(extra.wide || {}) },
    ] } },
});

describe('wingReport', () => {
  it('waits until there are enough pairs over enough days', () => {
    const few = Array.from({ length: 10 }, (_, i) => pairRow(`2026-12-${10 + (i % 3)}`, -8, 2000));
    const r = wingReport(few);
    expect(r.ready).toBe(false);
    expect(r.n).toBe(10);
    expect(r.need).toBe(WING_PAIRS_N);
    expect(r.arms.map(a => a.factor)).toEqual([0.4, 2]);
  });

  it('reports the saving and the extra capital in dollars, per contract', () => {
    const rows = Array.from({ length: 48 }, (_, i) => pairRow(`2026-12-${String((i % 12) + 1).padStart(2, '0')}`, -8, 2000));
    const r = wingReport(rows);
    expect(r.ready).toBe(true);
    expect(r.n).toBe(48);
    const wide = r.arms.find(a => a.factor === 2), narrow = r.arms.find(a => a.factor === 0.4);
    expect(wide.saving).toBe(8);         // the wide wing's spread fell $8 a contract
    expect(wide.extra).toBe(2000);       // for $2,000 more at risk
    expect(narrow.saving).toBe(-3.2);    // the narrow one costs more to fill
    expect(narrow.extra).toBe(-600);     // and ties up less
  });

  it('ignores rows with no pair on them', () => {
    expect(wingPairs([{ engine: '45DTE', inputs: {} }, { engine: '45DTE' }, null])).toEqual([]);
  });

  it('drops a reading taken off delayed or frozen quotes', () => {
    expect(wingPairs([pairRow('2026-12-01', -8, 2000, { base: { delayed: true } })])).toEqual([]);
    const oneArm = wingPairs([pairRow('2026-12-01', -8, 2000, { wide: { frozen: true } })]);
    expect(oneArm.map(p => p.factor)).toEqual([0.4]);
  });
});

describe('the wing reading in the shadow loop', () => {
  const rows = Array.from({ length: 48 }, (_, i) => pairRow(`2026-12-${String((i % 12) + 1).padStart(2, '0')}`, -8, 2000));

  it('never proposes a change — the dollar outcome has to decide that', () => {
    const { suggestions } = candidates45(rows);
    const w = suggestions.find(s => s.id === 'wing45');
    expect(w).toBeTruthy();
    expect(w.tone).toBe('keep');
  });

  it('says what the wider wing saves, what it costs, and why R is not the test', () => {
    const w = candidates45(rows).suggestions.find(s => s.id === 'wing45');
    expect(w.evidence).toContain('1 of the move saved $8.00 a contract');
    expect(w.evidence).toContain('$2,000 more at risk');
    expect(w.evidence).toContain('0.2 of the move cost $3.20 a contract');
    expect(w.evidence).toContain('R divides by max loss');
    expect(w.evidence).toContain('None has a finished track yet');
  });

  it('is a waiting item while the pairs are thin', () => {
    const { waiting } = candidates45([pairRow('2026-12-01', -8, 2000)]);
    expect(waiting.some(x => /wing width/i.test(x.what) && x.n === 1)).toBe(true);
  });
});

// ── the scan records the pair ──
const AT = new Date('2026-12-08T16:03:00Z');            // 11:03 ET Tuesday
const RICH = { price: 700, vix: 18, ivr: 65, iv: 22, hv: 16, ivFront: 20, ivBack: 23, outlook: 'neutral' };

function fakeBridge() {
  const asked = [];
  const exps = ['20261218', '20270115', '20270122', '20270219'];
  const fetchImpl = async (url, init = {}) => {
    const ok = j => ({ ok: true, status: 200, json: async () => j });
    if (url.includes('/api/option-chain')) return ok({ expirations: exps });
    if (url.includes('/api/listed-strikes')) {
      const ks = Array.from({ length: 321 }, (_, i) => 200 + i * 5);
      return ok({ calls: ks, puts: ks });
    }
    if (url.includes('/api/quotes')) {
      const { contracts } = JSON.parse(init.body);
      for (const c of contracts) asked.push(`${c.strike}${c.right}`);
      // Nearer the money is dearer and its spread wider; a far wing is cheap and tight.
      return ok({ quotes: contracts.map(c => {
        const d = Math.abs(c.strike - 700);
        const mid = Math.max(0.2, 20 - d * 0.18), half = Math.max(0.05, 0.6 - d * 0.004);
        return { ...c, bid: +(mid - half).toFixed(2), ask: +(mid + half).toFixed(2) };
      }) });
    }
    return ok({});
  };
  return { fetchImpl, asked };
}

describe('autotrack records the wing pair', () => {
  const results = computeScan('45dte', ['SPY'], { SPY: RICH }, {});

  it('quotes every width in the one request and records each arm in dollars', async () => {
    const { fetchImpl, asked } = fakeBridge();
    const r = await recordScanResults({ mode: '45dte', results, bridgeUrl: 'http://b', source: 'scan-auto', now: AT, scanAt: AT, fetchImpl });
    const row = r.rows.find(x => x.inputs && x.inputs.wingTest);
    expect(row).toBeTruthy();
    const w = row.inputs.wingTest;
    expect(w.arms.map(a => a.factor).sort()).toEqual([0.4, 2]);
    const wide = w.arms.find(a => a.factor === 2), narrow = w.arms.find(a => a.factor === 0.4);
    expect(wide.width).toBeCloseTo(w.base.width * 2, 5);
    expect(narrow.width).toBeLessThan(w.base.width);
    // further from the money is cheaper and tighter to fill, and risks more
    expect(wide.spreadDollars).toBeLessThan(w.base.spreadDollars);
    expect(wide.dSpread).toBeLessThan(0);
    expect(wide.dRisk).toBeGreaterThan(0);
    expect(wide.spreadPct).toBeLessThan(w.base.spreadPct);
    // the narrow one is the opposite on both counts: that is the trade-off being measured
    expect(narrow.dSpread).toBeGreaterThan(0);
    expect(narrow.dRisk).toBeLessThan(0);
    // every width went into the same quote request
    for (const legs of [row.legs, widenWings(row.legs, 2), widenWings(row.legs, 0.4)])
      expect(legs.filter(l => l.qty > 0).every(l => asked.includes(`${l.strike}${l.right}`))).toBe(true);
  });

  it('leaves the real row untouched — the arms are a reading, not a verdict', async () => {
    const { fetchImpl } = fakeBridge();
    const r = await recordScanResults({ mode: '45dte', results, bridgeUrl: 'http://b', source: 'scan-auto', now: AT, scanAt: AT, fetchImpl });
    const row = r.rows.find(x => x.inputs && x.inputs.wingTest);
    const plain = await recordScanResults({ mode: '45dte', results, bridgeUrl: 'http://b', source: 'scan-auto', now: AT, scanAt: AT, fetchImpl, wingFactors: [] });
    const same = plain.rows.find(x => x.underlying === row.underlying && x.strategy === row.strategy);
    expect(same.inputs.wingTest).toBeUndefined();
    expect(same.legs).toEqual(row.legs);
    expect(same.entry_net).toBe(row.entry_net);
    expect(same.category).toBe(row.category);
  });
});
