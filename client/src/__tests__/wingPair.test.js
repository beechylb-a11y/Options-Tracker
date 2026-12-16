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

const pairRow = (day, dSpread, dRisk) => ({
  engine: '45DTE', session_date: day, legs: condor(690, 680, 720, 730), strategy: 'Iron Condor',
  inputs: { wingTest: { v: 1, dSpread, dRisk,
    base: { factor: 1, spreadDollars: 60, risk: 1000, spreadPct: 6 },
    alt: { factor: 2, spreadDollars: 60 + dSpread, risk: 1000 + dRisk, spreadPct: 3 } } },
});

describe('wingReport', () => {
  it('waits until there are enough pairs over enough days', () => {
    const few = Array.from({ length: 10 }, (_, i) => pairRow(`2026-12-${10 + (i % 3)}`, -8, 2000));
    const r = wingReport(few);
    expect(r.ready).toBe(false);
    expect(r.n).toBe(10);
    expect(r.need).toBe(WING_PAIRS_N);
  });

  it('reports the saving and the extra capital in dollars, per contract', () => {
    const rows = Array.from({ length: 48 }, (_, i) => pairRow(`2026-12-${(i % 12) + 1}`.padStart(10, '2026-12-0'), -8, 2000));
    const r = wingReport(rows);
    expect(r.ready).toBe(true);
    expect(r.n).toBe(48);
    expect(r.saving).toBe(8);        // the spread fell $8 a contract
    expect(r.extra).toBe(2000);      // for $2,000 more at risk
    expect(r.factor).toBe(2);
  });

  it('ignores rows with no pair on them', () => {
    expect(wingPairs([{ engine: '45DTE', inputs: {} }, { engine: '45DTE' }, null])).toEqual([]);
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
    expect(w.evidence).toContain('$8.00 a contract');
    expect(w.evidence).toContain('$2,000 more at risk');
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

  it('quotes both widths in the one request and records the pair in dollars', async () => {
    const { fetchImpl, asked } = fakeBridge();
    const r = await recordScanResults({ mode: '45dte', results, bridgeUrl: 'http://b', source: 'scan-auto', now: AT, scanAt: AT, fetchImpl });
    const row = r.rows.find(x => x.inputs && x.inputs.wingTest);
    expect(row).toBeTruthy();
    const w = row.inputs.wingTest;
    expect(w.alt.factor).toBe(2);
    expect(w.alt.width).toBeCloseTo(w.base.width * 2, 5);
    // the wider wing is further from the money, so it is cheaper and tighter to fill
    expect(w.alt.spreadDollars).toBeLessThan(w.base.spreadDollars);
    expect(w.dSpread).toBeLessThan(0);
    // and it puts more capital at risk, which is the point of recording both
    expect(w.alt.risk).toBeGreaterThan(w.base.risk);
    expect(w.dRisk).toBeGreaterThan(0);
    expect(w.alt.spreadPct).toBeLessThan(w.base.spreadPct);
    // both widths went into the same quote request: the real longs and the widened ones
    const longs = row.legs.filter(l => l.qty > 0).map(l => `${l.strike}${l.right}`);
    expect(longs.every(k => asked.includes(k))).toBe(true);
    const wide = widenWings(row.legs, 2).filter(l => l.qty > 0).map(l => `${l.strike}${l.right}`);
    expect(wide.every(k => asked.includes(k))).toBe(true);
    expect(wide.some(k => !longs.includes(k))).toBe(true);   // genuinely further out
  });

  it('leaves the real row untouched — the pair is a reading, not a verdict', async () => {
    const { fetchImpl } = fakeBridge();
    const r = await recordScanResults({ mode: '45dte', results, bridgeUrl: 'http://b', source: 'scan-auto', now: AT, scanAt: AT, fetchImpl });
    const row = r.rows.find(x => x.inputs && x.inputs.wingTest);
    const plain = await recordScanResults({ mode: '45dte', results, bridgeUrl: 'http://b', source: 'scan-auto', now: AT, scanAt: AT, fetchImpl, wingFactor: 1 });
    const same = plain.rows.find(x => x.underlying === row.underlying && x.strategy === row.strategy);
    expect(same.inputs.wingTest).toBeUndefined();
    expect(same.legs).toEqual(row.legs);
    expect(same.entry_net).toBe(row.entry_net);
    expect(same.category).toBe(row.category);
  });
});
