/* The edge floor reads the SETUP score, before pricing (fixed 4 Dec 2026, the day it
   shipped). edge_score is a scan's setup score but a priced ticket's composite, and the
   floor of 75 was found on setup scores: a priced composite reached 75 once in 132
   settled verdicts, so a floor on it passed nearly every priced ticket. */
import React from 'react';
import { render, screen, cleanup } from '@testing-library/react';
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';

let setupOverride = null;
vi.mock('../engine/calc0dte', async () => {
  const actual = await vi.importActual('../engine/calc0dte');
  return { ...actual, calc0DTE: (inputs) => { const r = actual.calc0DTE(inputs); return setupOverride != null ? { ...r, setupScore: setupOverride } : r; } };
});
import EnginePanel from '../components/EnginePanel';
import { setupScoreOf } from '../engine/suggest';

const base = {
  underlying: 'SPX', price: '7410', high: '7421', low: '7398', vwap5: '7409', vwap5_30: '7409',
  vwapRoll30: '7410', vwapRoll30Prior: '7409', vwapAccept: '0.5', em: '38', atr5: '6.5', atr2h: '22', atr: '61',
  vix: '15.8', vix1d: '12.9', esOvernightHigh: '7430', esOvernightLow: '7388', esClose: '7415',
  priorDayClose: '7398', cashOpen: '7400', esEM: '40', hours: '3.5',
  theta: '250', delta: '-4', lowerWingDelta: '0.08', upperWingDelta: '0.07',
  emSource: 'straddle', straddleCall: '21.5', straddlePut: '20.8', straddleHaircut: '1.2533',
  netCreditDebit: '6.36', gamma: '-0.2', win: '636', risk: '3364', pop: '92',
};
const panel = () => render(<EnginePanel mode="0dte" onLogTrade={() => true} accountConfig={{ id: 'acct', bankroll: 25000 }}
  strategyHistory={{}} toast={() => {}} initialState={{ i0: { ...base } }} />);

describe('ticket verdict: the floor is on the setup score', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date('2026-10-02T15:30:00Z')); });
  afterEach(() => { cleanup(); vi.useRealTimers(); setupOverride = null; });

  it('setup 76 with a priced composite under 75 is a trade, not a pass', () => {
    setupOverride = 76;   // composite ≈ 0.4 × 76 + 0.6 × sizing ≈ 74
    panel();
    expect(screen.getByTestId('verdict').textContent).toBe('Take the trade');
  });
  it('setup 74 is a pass', () => {
    setupOverride = 74;
    panel();
    expect(screen.getByTestId('verdict').textContent).toBe('Pass on this one');
  });
});

describe('the suggestion tests the setup score only', () => {
  it('reads scans, unpriced tickets and tickets that record it; skips priced composites', () => {
    expect(setupScoreOf({ edge_score: 81, inputs: { scan: { setupScore: 81 } } })).toBe(81);
    expect(setupScoreOf({ edge_score: 66, win: null, risk: null, inputs: {} })).toBe(66);
    expect(setupScoreOf({ edge_score: 58, win: 600, risk: 1400, inputs: { setupScore: 79, scoreKind: 'composite' } })).toBe(79);
    expect(setupScoreOf({ edge_score: 58, win: 600, risk: 1400, inputs: {} })).toBeNaN();
  });
});
