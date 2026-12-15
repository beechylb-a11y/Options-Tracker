/* Settlement split + risk on every verdict (Dec 2026, Vasa 15 Dec).
 *
 * The 11 Dec grid cards proposed "hold to expiry" off a test window where 46 of 58
 * looks were ETFs and single stocks — names the engine never holds through the bell.
 * The grid now runs once per settlement type, and hold is not even a candidate on the
 * share-settled side. Separately, "Not sized" verdicts stored no risk at all, so the
 * Engine verdicts table could only rank them in dollars per contract, where one SPX
 * contract (≈ $740k of notional) buries every ETF.
 */
import { describe, it, expect } from 'vitest';
import { learnFrom, learnSuggestions } from '../engine/learn';
import { shadowSummary, maxLossPerCt } from '../engine/shadow';

const barsFor = (day, S0, drift) => {
  const out = [];
  for (let m = 9 * 60 + 30; m <= 16 * 60; m += 5) {
    const S = S0 + drift * ((m - (9 * 60 + 30)) / 390);
    out.push({ date: `${day}  ${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}:00`, close: S, high: S + 1, low: S - 1 });
  }
  return out;
};
const daily = (endDay, c) => Array.from({ length: 60 }, (_, i) => {
  const d = new Date(Date.UTC(2026, 8, 1) + i * 86400000);
  return { date: d.toISOString().slice(0, 10).replace(/-/g, ''), close: c };
}).filter(b => b.date < endDay);

// SPX settles in cash; SPY settles in shares. Same shape, scaled 10:1.
const SHAPE = {
  SPX: { spot: 6600, sd: 45, net: 3.5, legs: [{ strike: 6560, right: 'P', qty: -1 }, { strike: 6540, right: 'P', qty: 1 }], drift: 20, prior: 6550 },
  SPY: { spot: 660, sd: 4.5, net: 0.35, legs: [{ strike: 656, right: 'P', qty: -1 }, { strike: 654, right: 'P', qty: 1 }], drift: 2, prior: 655 },
};
const learned = (under, day, id) => {
  const s = SHAPE[under];
  const r = { id, engine: '0DTE', underlying: under, strategy: 'Bull put spread',
    session_date: `${day.slice(0, 4)}-${day.slice(4, 6)}-${day.slice(6, 8)}`, expiry: day,
    first_seen: `${day.slice(0, 4)}-${day.slice(4, 6)}-${day.slice(6, 8)}T14:30:00Z`,
    spot: s.spot, entry_net: s.net, entry_half_spread: s.spot * 0.00002, legs: s.legs,
    inputs: { sdLeft: s.sd, hours: 5.5, vix1d: 15, vix: 17, emSource: 'straddle' } };
  r.learn = learnFrom(r, barsFor(day, s.spot, s.drift), daily(day, s.prior));
  r.managed_at = 'x'; r.pnl_managed = r.learn.exits.t25.pnl;
  return r;
};
const days = n => Array.from({ length: n }, (_, i) =>
  new Date(Date.UTC(2026, 6, 1) + i * 86400000).toISOString().slice(0, 10).replace(/-/g, ''));
const mix = (nCash, nShare) => [
  ...days(nCash).map((d, i) => learned('SPX', d, 100 + i)),
  ...days(nShare).map((d, i) => learned('SPY', d, 500 + i)),
];

describe('grid suggestions split by settlement', () => {
  const s = learnSuggestions(mix(36, 36));
  const ids = s.suggestions.map(x => x.id);

  it('makes a separate proposal for cash-settled and for share-settled', () => {
    expect(ids).toContain('learn-grid-put-cash');
    expect(ids).toContain('learn-grid-put-share');
    expect(ids).toContain('learn-grid-call-cash');
    expect(ids).toContain('learn-grid-call-share');
    expect(ids).not.toContain('learn-grid-put');          // the old undivided id is gone
  });

  it('names the settlement group in every title', () => {
    for (const x of s.suggestions.filter(x => x.id.startsWith('learn-grid-'))) {
      expect(x.title).toMatch(x.id.endsWith('-cash') ? /cash-settled indices/ : /share-settled names/);
    }
  });

  it('never proposes holding a share-settled name to expiry, and says why', () => {
    for (const x of s.suggestions.filter(x => x.id.endsWith('-share'))) {
      expect(x.title).not.toMatch(/hold to expiry/i);
      expect(x.evidence).toMatch(/Picked from 6 combinations/);
      expect(x.evidence).toMatch(/closes share-settled names before the bell/);
    }
    for (const x of s.suggestions.filter(x => x.id.startsWith('learn-grid-') && x.id.endsWith('-cash'))) {
      expect(x.evidence).toMatch(/Picked from 9 combinations/);
    }
  });

  it('no longer borrows share-settled looks to argue a hold rule', () => {
    for (const x of s.suggestions.filter(x => x.id.startsWith('learn-grid-'))) {
      expect(x.evidence).not.toMatch(/settle in shares/);
    }
  });

  it('waits on a settlement group that is too thin instead of merging it in', () => {
    const thin = learnSuggestions(mix(4, 36));
    expect(thin.suggestions.map(x => x.id)).toContain('learn-grid-put-share');
    expect(thin.suggestions.map(x => x.id)).not.toContain('learn-grid-put-cash');
    expect(thin.waiting.map(w => w.what).join(' ')).toMatch(/cash-settled indices/);
  });
});

describe('risk on every verdict', () => {
  const legs = [{ strike: 6560, right: 'P', qty: -1 }, { strike: 6540, right: 'P', qty: 1 }];

  it('works out the max loss from the legs when none was recorded', () => {
    expect(maxLossPerCt(legs, 3.5)).toBe(1650);                     // 20 wide less 3.50 credit
    expect(maxLossPerCt([{ strike: 100, right: 'C', qty: -1 }], 2)).toBeNull();   // uncovered short
  });

  it('summarises each verdict group in R as well as dollars', () => {
    const row = (category, pnl, risk) => ({ category, legs, entry_net: 3.5, risk, pnl_per_ct: pnl, settled_at: 'x' });
    const sum = shadowSummary([
      row('taken', 330, 1650), row('taken', -1650, 1650),
      row('unsized', 825, null),                                     // no risk stored: from the legs
    ]);
    expect(sum.taken.avg).toBe(-660);
    expect(sum.taken.avgR).toBeCloseTo(-0.4, 3);                     // (+0.2R − 1R) / 2
    expect(sum.unsized.avgR).toBeCloseTo(0.5, 3);                    // 825 / 1650, from the legs
    expect(sum.unsized.rN).toBe(1);
  });

  it('rounds a tiny R to flat rather than showing it as a loss', () => {
    // −0.004R across 319 verdicts is "0.00R", not "−0.00R" in red (Analytics.jsx).
    const row = (pnl) => ({ category: 'trade', legs, entry_net: 3.5, pnl_per_ct: pnl, settled_at: 'x' });
    const sum = shadowSummary([row(10), row(-16)]);
    expect(Math.abs(sum.trade.avgR)).toBeLessThan(0.005);
  });

  it('leaves R out when the structure has no defined max loss', () => {
    const sum = shadowSummary([{ category: 'unsized', legs: [{ strike: 100, right: 'C', qty: -1 }], entry_net: 2, pnl_per_ct: 50, settled_at: 'x' }]);
    expect(sum.unsized.avg).toBe(50);
    expect(sum.unsized.avgR).toBeNull();
    expect(sum.unsized.rN).toBe(0);
  });
});
