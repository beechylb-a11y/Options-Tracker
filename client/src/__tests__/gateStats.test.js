/* Statistics for testing a gate on a few sessions (Dec 2026, gamma gate review item 3). */
import { describe, it, expect } from 'vitest';
import { sessionMeanTest, clusterOLS, wildClusterTest, sessionsNeeded, iccOf, walkForward, rng, bootShare } from '../engine/gateStats';
import { gammaEffect } from '../engine/suggest';

// Sessions of verdicts: R = effect·blocked + session shock + noise.
function sample({ G = 30, m = 6, effect = 0, shock = 0.2, noise = 0.6, seed = 3 }) {
  const r = rng(seed), gauss = () => { let s = 0; for (let i = 0; i < 12; i++) s += r(); return s - 6; };
  const rows = [];
  for (let g = 0; g < G; g++) {
    const sh = shock * gauss();
    for (let i = 0; i < m; i++) {
      const blocked = i % 2;
      rows.push({ session: `2026-${String(1 + Math.floor(g / 28)).padStart(2, '0')}-${String(1 + g % 28).padStart(2, '0')}`,
        blocked, R: effect * blocked + sh + noise * gauss() });
    }
  }
  return rows;
}

describe('gate statistics', () => {
  it('averages session means with a t range', () => {
    const t = sessionMeanTest([{ session: 'a', R: 1 }, { session: 'a', R: 3 }, { session: 'b', R: 0 }, { session: 'c', R: 1 }]);
    expect(t.G).toBe(3);
    expect(t.m).toBeCloseTo(1, 6);
    expect(t.lo).toBeLessThan(1); expect(t.hi).toBeGreaterThan(1);
  });

  it('fits OLS with session-clustered errors', () => {
    const rows = sample({ effect: 0.5 });
    const f = clusterOLS(rows.map(x => [1, x.blocked]), rows.map(x => x.R), rows.map(x => x.session));
    expect(f.beta[1]).toBeGreaterThan(0.3);
    expect(f.se[1]).toBeGreaterThan(0);
  });

  it('finds a clear effect and not a missing one (wild cluster bootstrap)', () => {
    const hit = sample({ effect: 0.6, seed: 5 });
    const w = wildClusterTest(hit.map(x => [1, x.blocked]), hit.map(x => x.R), hit.map(x => x.session), 1, { draws: 299 });
    expect(w.p).toBeLessThan(0.05);
    expect(w.lo).toBeGreaterThan(0);
    const none = sample({ effect: 0, seed: 9 });
    const w0 = wildClusterTest(none.map(x => [1, x.blocked]), none.map(x => x.R), none.map(x => x.session), 1, { draws: 299 });
    expect(w0.p).toBeGreaterThan(0.05);
    expect(w0.lo).toBeLessThan(0); expect(w0.hi).toBeGreaterThan(0);
  });

  it('uses Webb weights under 10 sessions', () => {
    const few = sample({ G: 8, effect: 0.6 });
    const w = wildClusterTest(few.map(x => [1, x.blocked]), few.map(x => x.R), few.map(x => x.session), 1, { draws: 199 });
    expect(w.webb).toBe(true);
  });

  it('sizes the sessions needed from spread and within-session correlation', () => {
    // 7.85 · 0.49 · (1 + 5·0.1) / (6 · 0.25 · 0.0625) ≈ 61.6
    expect(sessionsNeeded({ delta: 0.25, sd: 0.7, icc: 0.1, m: 6, p: 0.5 })).toBe(62);
    expect(sessionsNeeded({ delta: 0.1, sd: 0.7, icc: 0, m: 6, p: 0.5 })).toBeGreaterThan(250);
    expect(iccOf(sample({ shock: 0.8, noise: 0.2 }))).toBeGreaterThan(0.5);
  });

  it('walks forward: picks the level that works on earlier sessions and scores it on the next', () => {
    const r = rng(2);
    const rows = [];
    for (let g = 0; g < 30; g++) for (let i = 0; i < 6; i++) {
      const x = r() * 4;                                   // cost 0–4; above 2.5 loses
      rows.push({ session: `s${String(g).padStart(2, '0')}`, x, R: x > 2.5 ? -0.8 : 0.3 });
    }
    const wf = walkForward(rows, { candidates: [1, 2, 2.5, 3, 99], current: 99, allow: (x, t) => x <= t });
    expect(wf.picked).toBe(2.5);
    expect(wf.R).toBeGreaterThan(wf.Rcur);
    expect(wf.beatShare).toBeGreaterThan(0.95);
    expect(wf.folds).toBe(22);
    expect(bootShare([-1, -2, -1])).toBe(0);
  });
});

describe('does the gamma block help?', () => {
  const FLY = [{ strike: 5990, right: 'C', qty: 1 }, { strike: 6000, right: 'C', qty: -2 }, { strike: 6010, right: 'C', qty: 1 }];
  const row = (d, blocked, pnl) => ({
    session_date: d, first_seen: `${d}T15:00:00Z`, engine: '0DTE', strategy: 'Asymmetric butterfly',
    blockers: blocked ? 'Gamma risk too high' : null, legs: FLY, entry_net: -4,
    settled_at: `${d}T21:00:00Z`, pnl_per_ct: pnl, managed_at: `${d}T21:00:00Z`, pnl_managed: pnl / 2,
    inputs: { gamma: -3, theta: 300 },
  });
  const days = n => Array.from({ length: n }, (_, i) => `2026-${String(1 + Math.floor(i / 28)).padStart(2, '0')}-${String(1 + i % 28).padStart(2, '0')}`);

  it('waits, and says how many sessions it needs, on too few sessions', () => {
    const rows = days(12).flatMap((d, i) => [row(d, true, 150), row(d, false, (i % 2 ? 1 : -1) * 100)]);
    const e = gammaEffect(rows);
    expect(e.every(x => !x.ready)).toBe(true);
    expect(e[0].need).toBeGreaterThan(0);
    expect(e[0].G).toBe(12);
  });

  it('proposes letting held trades through when blocked held trades clearly make money', () => {
    const r = rng(4);
    const rows = days(26).flatMap(d => [
      row(d, true, 120 + 80 * r()), row(d, true, 100 + 80 * r()),
      row(d, false, -60 + 120 * r()), row(d, false, -80 + 120 * r()),
    ]);
    const held = gammaEffect(rows).find(x => x.id === 'gamma-hold');
    expect(held.ready).toBe(true);
    expect(held.tone).toBe('change');
    expect(held.title).toMatch(/hold-to-expiry/);
    expect(held.evidence).toMatch(/wild cluster bootstrap/);
  });

  it('keeps it, saying there is no clear effect, on noise', () => {
    const r = rng(8);
    const rows = days(26).flatMap(d => [row(d, true, -100 + 200 * r()), row(d, false, -100 + 200 * r()),
      row(d, true, -100 + 200 * r()), row(d, false, -100 + 200 * r())]);
    const held = gammaEffect(rows).find(x => x.id === 'gamma-hold');
    expect(held.tone).toBe('keep');
    expect(held.title).toMatch(/no clear effect/);
  });
});
