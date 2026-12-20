/* Suggested changes judged against what the engine does today (Dec 2026,
   suggestions-card-detail). The card used to compare the bull put grid against a fixed
   "IVX EM, close at 25%" after PR #27 had made it VIX1D EM + hold, and the setup-score
   floor against "no floor" with 75 live. It also asked again about rules already built,
   because decisions are keyed on the title. */
import React from 'react';
import { describe, it, expect, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor, within } from '@testing-library/react';
import { learnSuggestions, liveGridRule, liveExitOf, fmtTot } from '../engine/learn';
import { suggestions } from '../engine/suggest';
import { builtFor, placeSuggestions, CONFIG_KEY } from '../utils/suggestionDecisions';
import { SuggestionsCard } from '../pages/Analytics';

afterEach(cleanup);

// One grid look: put side cells at three anchors, each worth `r[anchor][exit]` R on a 100 risk.
const look = (day, und, r, i) => {
  const grid = [];
  const dist = { '½ VIX1D': 15, IVX: 20, VIX1D: 30 };
  for (const side of ['put', 'call']) for (const a of ['½ VIX1D', 'IVX', 'VIX1D']) {
    const v = (side === 'put' && r[a]) || {};
    grid.push({ side, anchor: a, dist: dist[a], risk: 100, t25: 100 * (v.t25 || 0), t50: 100 * (v.t50 || 0), hold: 100 * (v.hold || 0) });
  }
  return { id: i, session_date: day, first_seen: `${day}T14:30:00Z`, underlying: und, learn: { grid } };
};
const days = n => Array.from({ length: n }, (_, i) => new Date(Date.UTC(2026, 10, 2) + i * 864e5).toISOString().slice(0, 10));

describe('the live rule per grid look', () => {
  it('bull puts: VIX1D EM, hold on cash-settled, distance target elsewhere; bear calls: IVX EM, hold on cash-settled (accepted learn-grid-call), distance target elsewhere', () => {
    const l = look('2026-11-02', 'SPX', {}, 1);
    expect(liveGridRule('put', l)).toEqual(['VIX1D', 'hold']);
    expect(liveGridRule('put', { ...l, underlying: 'SPY' })).toEqual(['VIX1D', 't50']);   // 30 / 20 = 1.5 IVX EMs out
    expect(liveGridRule('call', l)).toEqual(['IVX', 'hold']);
    expect(liveGridRule('call', { ...l, underlying: 'SPY' })).toEqual(['IVX', 't25']);
    const noV1d = { ...l, learn: { grid: l.learn.grid.filter(g => g.anchor !== 'VIX1D') } };
    expect(liveGridRule('put', noV1d)).toEqual(['IVX', 't25']);
  });
  it('a verdict’s own exit comes from inputs.exitTarget', () => {
    expect(liveExitOf({ inputs: { exitTarget: { hold: true } } })).toBe('hold');
    expect(liveExitOf({ inputs: { exitTarget: { target: 50 } } })).toBe('t50');
    expect(liveExitOf({ inputs: {} })).toBe('t25');
  });
  it('totals carry a per-trade figure', () => {
    expect(fmtTot(-0.45, 53, 'setups')).toBe('−0.45R over 53 setups (−0.01R each)');
  });
});

describe('grid proposals against the live rule', () => {
  // Dec 2026: the grid runs once per settlement type, so SPX/XSP and SPY are judged apart.
  it('proposes separately for cash-settled and share-settled, and never holds a share name', () => {
    const rows = days(11).flatMap((d, k) => ['SPX', 'XSP', 'SPY'].map((u, j) => look(d, u, { '½ VIX1D': { hold: 0.2 } }, k * 3 + j)));
    const all = learnSuggestions(rows, { minN: 10 }).suggestions;
    const cash = all.find(x => x.id === 'learn-grid-put-cash');
    expect(cash.tone).toBe('change');
    expect(cash.title).toBe('0DTE bull put spreads on cash-settled indices: short at the ½ VIX1D EM, hold to expiry');
    expect(cash.evidence).toMatch(/for the live rule \(VIX1D EM, hold to expiry\)/);
    expect(cash.evidence).toMatch(/Picked from 9 combinations/);
    expect(cash.evidence).toMatch(/\+0\.20R each/);
    expect(cash.evidence).not.toMatch(/settle in shares/);
    const share = all.find(x => x.id === 'learn-grid-put-share');
    expect(share.title).not.toMatch(/hold to expiry/i);
    expect(share.evidence).toMatch(/Picked from 6 combinations/);
    expect(share.evidence).toMatch(/closes share-settled names before the bell/);
  });
  it('keeps the live bull put rule when it is what wins', () => {
    const rows = days(33).map((d, i) => look(d, 'SPX', { VIX1D: { hold: 0.2 } }, i));
    const s = learnSuggestions(rows).suggestions.find(x => x.id === 'learn-grid-put-cash');
    expect(s.tone).toBe('keep');
    expect(s.title).toBe('Keep 0DTE bull put spreads on cash-settled indices at the VIX1D EM');
    expect(s.evidence).not.toMatch(/Only \d+ trading days/);
  });
});

// A settled 0DTE verdict with a setup score; a 10-wide fly risks 400.
const FLY = [{ strike: 5990, right: 'C', qty: 1 }, { strike: 6000, right: 'C', qty: -2 }, { strike: 6010, right: 'C', qty: 1 }];
const verdict = (i, setup, pnl) => {
  const d = new Date(Date.UTC(2026, 9, 1) + Math.floor(i / 3) * 864e5).toISOString().slice(0, 10);
  return { session_date: d, first_seen: `${d}T15:${String(i % 60).padStart(2, '0')}:00Z`, engine: '0DTE', underlying: 'SPX',
    strategy: 'Standard butterfly', legs: FLY, entry_net: -4, managed_at: `${d}T20:00:00Z`, pnl_managed: pnl,
    inputs: { setupScore: setup } };
};

describe('setup-score floor against the live 75', () => {
  it('keeps the live floor when nothing beats it, with the no-floor total beside it', () => {
    const rows = Array.from({ length: 45 }, (_, i) => (i % 2 ? verdict(i, 80, 40) : verdict(i, 50, -40)));
    const s = suggestions(rows).suggestions.find(x => x.id === 'edge');
    expect(s.tone).toBe('keep');
    expect(s.title).toBe('Keep passing on setups scoring under 75');
    expect(s.evidence).toMatch(/At 75\+ \(live\) \+\d\.\d\dR over \d+ setups \(\+0\.10R each\)/);
    expect(s.evidence).toMatch(/all of them .* over 15 setups/);
    expect(s.evidence).toMatch(/trading days/);
  });
});

describe('rules already built', () => {
  const builtEdge = { decision: 'accepted', id: 'edge', title: 'Pass on tickets with an edge score under 75', tone: 'change',
    at: '2026-12-04T11:00:00Z', built: true, builtAt: '2026-12-04T12:00:00Z', builtIn: 'PR #27 641492c' };
  const builtPut = { decision: 'accepted', id: 'learn-grid-put', title: '0DTE bull put spreads: short at the VIX1D EM, hold to expiry', tone: 'change',
    at: '2026-12-04T11:00:00Z', built: true, builtAt: '2026-12-04T12:00:00Z', builtIn: 'PR #27 641492c' };
  const D = { [`edge|${builtEdge.title}`]: builtEdge, [`learn-grid-put|${builtPut.title}`]: builtPut };
  const S = [
    { id: 'edge', tone: 'keep', title: 'Keep passing on setups scoring under 75', evidence: 'ev' },
    { id: 'learn-grid-put', tone: 'change', title: '0DTE bull put spreads: short at the ½ VIX1D EM, hold to expiry', evidence: 'ev' },
  ];
  it('finds the built decision by id and places a keep as live, a change as open with what it replaces', () => {
    expect(builtFor(D, 'edge')).toBe(builtEdge);
    expect(builtFor(D, 'gamma')).toBe(null);
    const p = placeSuggestions(S, D);
    expect(p.accepted.map(x => x.s.id)).toEqual(['edge']);
    expect(p.accepted[0].d.confirms).toBe(true);
    expect(p.open.map(x => x.s.id)).toEqual(['learn-grid-put']);
    expect(p.open[0].prior).toBe(builtPut);
  });
  it('the card says so, with no buttons on the live one', async () => {
    render(<SuggestionsCard sg={{ suggestions: S, settled: 400, waiting: [] }} now={new Date('2026-12-10T08:00:00Z')}
      load={async () => ({ [CONFIG_KEY]: JSON.stringify(D) })} save={async () => {}} />);
    await waitFor(() => expect(screen.getAllByTestId('suggestion')).toHaveLength(2));
    const [put, edge] = ['learn-grid-put', 'edge'].map(id => screen.getAllByTestId('suggestion').find(r => r.dataset.id === id));
    expect(within(edge).getByTestId('suggestion-status').textContent).toMatch(/Live since 4 Dec \(PR #27 641492c\).*nothing to decide/);
    expect(within(edge).queryByTestId('suggestion-accept')).toBeNull();
    expect(within(edge).queryByTestId('suggestion-undo')).toBeNull();
    expect(within(put).getByTestId('suggestion-replaces').textContent).toMatch(/Would replace what you accepted 4 Dec and had built in PR #27 641492c: “0DTE bull put spreads: short at the VIX1D EM, hold to expiry”/);
    expect(within(put).getByTestId('suggestion-accept')).toBeTruthy();
    expect(screen.getByTestId('suggestions-legend').textContent).toMatch(/A look = one underlying on one day/);
    expect(screen.queryByText(/changes? queued/)).toBeNull();
  });
});
