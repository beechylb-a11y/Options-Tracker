/* Calibration keeps the setup score and the priced edge apart, and bands EV by distance from zero (Dec 2026). */
import { describe, it, expect } from 'vitest';
import { setupScoreOf, compositeEdgeOf, evPerRiskOf } from '../engine/scoreScale';
import { DIMENSIONS } from '../engine/calibration';

const scan = { edge_score: 82, inputs: { scan: { slot: '10:30' }, confidence: { composite: 61, ev: 30, risk: 600 } } };
const oldScan = { edge_score: 78, inputs: { scan: { slot: '10:30' } } };
const priced = { edge_score: 58, win: 185, risk: 1815, ev: -40, inputs: { setupScore: 71, edgeParts: { setup: 71 } } };
const oldPriced = { edge_score: 55, win: 200, risk: 800, ev: 40, inputs: {} };
const unpriced = { edge_score: 77, win: null, risk: null, inputs: {} };

describe('score scales', () => {
  it('setup score: from the row wherever it is kept, never the composite', () => {
    expect(setupScoreOf(scan)).toBe(82);
    expect(setupScoreOf(priced)).toBe(71);
    expect(setupScoreOf(unpriced)).toBe(77);
    expect(setupScoreOf(oldPriced)).toBeNaN();
  });
  it('composite edge: priced rows only', () => {
    expect(compositeEdgeOf(scan)).toBe(61);
    expect(compositeEdgeOf(oldScan)).toBeNaN();
    expect(compositeEdgeOf(priced)).toBe(58);
    expect(compositeEdgeOf(oldPriced)).toBe(55);
    expect(compositeEdgeOf(unpriced)).toBeNaN();
  });
  it('EV per risk', () => {
    expect(evPerRiskOf(scan)).toBeCloseTo(0.05);
    expect(evPerRiskOf(priced)).toBeCloseTo(-40 / 1815);
    expect(evPerRiskOf(unpriced)).toBeNaN();
  });
  it('calibration groupings: one scale each', () => {
    expect(DIMENSIONS.setup.keys(scan)).toEqual(['75–85']);
    expect(DIMENSIONS.edge.keys(scan)).toEqual(['55–70']);
    expect(DIMENSIONS.edge.keys(oldScan)).toEqual([]);
    expect(DIMENSIONS.setup.keys(priced)).toEqual(['65–75']);
    expect(DIMENSIONS.edge.keys(priced)).toEqual(['55–70']);
    expect(DIMENSIONS.setup.keys(oldPriced)).toEqual([]);
    expect(DIMENSIONS.evRisk.keys(scan)).toEqual(['4 to 8%']);
    expect(DIMENSIONS.evRisk.keys(priced)).toEqual(['−5 to 0%']);
    expect(DIMENSIONS.evRisk.keys(unpriced)).toEqual([]);
    expect(DIMENSIONS.ev.keys(priced)).toEqual(['EV ≤ 0']);
  });
});
