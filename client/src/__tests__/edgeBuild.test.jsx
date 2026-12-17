/* How the edge is made (Dec 2026): two gates behind the verdict, then the edge number. */
import React from 'react';
import { render, screen, cleanup } from '@testing-library/react';
import { describe, it, expect, afterEach } from 'vitest';
import EdgeBuild, { edgeBuildModel, priceLine, ratingOf } from '../components/EdgeBuild';
import { blendEdge } from '../engine/edgeScore';

const parts = { setup: 82, kelly: 36, vol: 75, sharpe: 75, pop: 58, ev: 71 };
const criteria = [{ label: 'Compression 0.34', pts: 12, max: 15 }, { label: 'Strategy fit (EXCELLENT)', pts: 15, max: 15 }, { label: 'Gamma distance --', pts: 2, max: 5 }];
const evBasis = { winP: 0.46, avgWin: 520, avgLoss: 380, commission: 5.2, maxLoss: 700, mode: 'estimated' };
const base = { setupScore: 82, floor: 75, criteria, ev: 29, evBasis, parts, edge: Math.round(blendEdge(parts)), missing: false };

describe('edge build card', () => {
  afterEach(cleanup);

  it('model: both gates cleared, the number is the live blend', () => {
    const m = edgeBuildModel(base);
    expect(m.g1).toMatchObject({ score: 82, floor: 75, cleared: true });
    expect(m.g1.criteria).toHaveLength(3);
    expect(m.g2).toMatchObject({ ev: 29, cleared: true, winP: 0.46 });
    expect(m.num).toMatchObject({ edge: 71, setup: 82, sizing: 63, wSetup: 40, wSizing: 60 });
    expect(m.num.parts.map(p => p.key)).toEqual(['ev', 'kelly', 'sharpe', 'vol', 'pop']);
    expect(m.num.parts.find(p => p.key === 'kelly').rating).toBe('Marginal');
  });

  it('model: a setup under the floor fails gate 1; EV at or under zero fails gate 2', () => {
    expect(edgeBuildModel({ ...base, setupScore: 74 }).g1.cleared).toBe(false);
    expect(edgeBuildModel({ ...base, floor: 50, setupScore: 55 }).g1.cleared).toBe(true);
    expect(edgeBuildModel({ ...base, ev: 0 }).g2.cleared).toBe(false);
    expect(edgeBuildModel({ ...base, ev: -40 }).g2.cleared).toBe(false);
  });

  it('model: an unpriced ticket waits on gate 2 and the number', () => {
    const m = edgeBuildModel({ ...base, missing: true, parts: null });
    expect(m.g2.waiting).toBe(true);
    expect(m.num.waiting).toBe(true);
    expect(m.g1.cleared).toBe(true);
  });

  it('price line: debit, credit and the no-answer cases', () => {
    expect(priceLine({ status: 'ok', net: -4.49 }, -4.2)).toBe('Debit on the ticket 4.20. Pays up to a 4.49 debit.');
    expect(priceLine({ status: 'ok', net: 1.6 }, 1.85)).toBe('Credit on the ticket 1.85. Pays from a 1.60 credit.');
    expect(priceLine({ status: 'none' }, 1)).toMatch(/No fill/);
    expect(priceLine({ status: 'any' }, 1)).toMatch(/any fill/);
    expect(priceLine(null, 1)).toBe(null);
  });

  it('ratings follow the banner bands', () => {
    expect([80, 60, 40, 10].map(ratingOf)).toEqual(['Strong', 'Decent', 'Marginal', 'Weak']);
  });

  it('renders the gates in order and names the pass', () => {
    render(<EdgeBuild {...base} ev={-12} breakeven={{ status: 'ok', net: -4.05 }} net="-4.2" />);
    const card = screen.getByTestId('edge-build');
    expect([...card.querySelectorAll('[data-testid^="edge-gate-"], [data-testid="edge-number"]')]
      .map(e => e.dataset.testid).filter(t => !/chip/.test(t))).toEqual(['edge-gate-setup', 'edge-gate-price', 'edge-number']);
    expect(screen.getByTestId('edge-gate-setup-chip').dataset.ok).toBe('1');
    expect(screen.getByTestId('edge-gate-price-chip').textContent).toMatch(/Pass at this price/);
    expect(screen.getByTestId('edge-price-line').textContent).toMatch(/Pays up to a 4\.05 debit/);
    expect(screen.getByTestId('edge-number').textContent).toMatch(/Setup quality82 × 40% = 32\.8/);
    expect(screen.getByTestId('edge-number').textContent).toMatch(/Kelly size · Marginal36 × 12% = 4\.3/);
    expect(screen.getByTestId('edge-total').textContent).toBe('Edge71');
  });
});

import EdgeDial, { dialRings } from '../components/EdgeDial';
describe('edge wheel', () => {
  afterEach(cleanup);
  it('rings: setup first at 40%, five sizing parts at 12% each, points add to the edge', () => {
    const rings = dialRings(parts, 82);
    expect(rings.map(x => x.key)).toEqual(['setup', 'ev', 'kelly', 'sharpe', 'vol', 'pop']);
    expect(rings[0]).toMatchObject({ score: 82, points: 32.8 });
    expect(Math.round(rings.reduce((a, x) => a + x.score * x.weight, 0))).toBe(71);
  });
  it('unpriced: the setup ring alone, centre reads the setup score', () => {
    render(<EdgeDial parts={null} setupScore={77} edge={77} floor={75} />);
    expect(screen.getByTestId('edge-dial-number').textContent).toBe('77');
    expect(screen.getByTestId('edge-dial').querySelectorAll('[data-ring]')).toHaveLength(1);
    expect(screen.getByTestId('edge-dial-legend').textContent).toMatch(/once the ticket is priced/);
  });
  it('priced: six rings and the edge in the centre', () => {
    render(<EdgeDial parts={parts} setupScore={82} edge={71} floor={75} />);
    expect(screen.getByTestId('edge-dial-number').textContent).toBe('71');
    expect(screen.getByTestId('edge-dial').querySelectorAll('[data-ring]')).toHaveLength(6);
  });
});
