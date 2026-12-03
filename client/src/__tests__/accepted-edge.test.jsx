/* Accepted suggestion "edge" (Dec 2026): pass on tickets with an edge score under 75.
   A pass, through the existing pass path — never a blocker. Tickets and scans alike. */
import React from 'react';
import { render, screen, cleanup } from '@testing-library/react';
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import EnginePanel from '../components/EnginePanel';
import { EDGE_PASS_BELOW, edgeTooLow, edgePassVerdict } from '../engine/edgeGate';
import { scanCategory, scanVerdict } from '../engine/scanShadow';
import { categoryOf } from '../engine/shadow';

describe('the edge floor', () => {
  it('is 75, and only a known score under it passes', () => {
    expect(EDGE_PASS_BELOW).toBe(75);
    expect(edgeTooLow(74)).toBe(true);
    expect(edgeTooLow(75)).toBe(false);
    expect(edgeTooLow(null)).toBe(false);
    expect(edgeTooLow(undefined)).toBe(false);
  });
  it('turns a low score into a pass verdict the shadow loop files as a pass', () => {
    const v = edgePassVerdict(62);
    expect(v.word).toBe('Pass on this one');
    expect(categoryOf({ blockers: [], verdictWord: v.word })).toBe('pass');
    expect(edgePassVerdict(80)).toBeNull();
  });
  it('passes a scan whose setup score is under 75, and keeps one at 75+', () => {
    const low = { setup: 'Pinning', setupScore: 68, bestRating: 'GOOD', blockers: [], warnings: [] };
    expect(scanCategory(low)).toBe('pass');
    expect(scanVerdict(low)).toBe('Pass on this one');
    expect(scanCategory({ ...low, setupScore: 82 })).toBe('trade');
    expect(scanCategory({ ...low, setupScore: 60, blockers: ['Gamma risk too high'] })).toBe('blocked');
  });
});

const base = {
  underlying: 'SPX', price: '7410', high: '7421', low: '7398', vwap5: '7409', vwap5_30: '7409',
  vwapRoll30: '7410', vwapRoll30Prior: '7409', vwapAccept: '0.5', em: '38', atr5: '6.5', atr2h: '22', atr: '61',
  vix: '15.8', vix1d: '12.9', esOvernightHigh: '7430', esOvernightLow: '7388', esClose: '7415',
  priorDayClose: '7398', cashOpen: '7400', esEM: '40', hours: '3.5',
  theta: '250', delta: '-4', lowerWingDelta: '0.08', upperWingDelta: '0.07',
  emSource: 'straddle', straddleCall: '21.5', straddlePut: '20.8', straddleHaircut: '1.2533',
  bankroll: 25000, startBR: 25000, maxLoss: 600, maxOpen: 900,
};

describe('the ticket verdict', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date('2026-10-02T15:30:00Z')); });
  afterEach(() => { cleanup(); vi.useRealTimers(); });

  it('says pass on an unblocked, positive-EV ticket whose edge is under 75', () => {
    render(<EnginePanel mode="0dte" onLogTrade={() => true} accountConfig={{ id: 'acct', bankroll: 25000 }}
      strategyHistory={{}} toast={() => {}}
      initialState={{ i0: { ...base, netCreditDebit: '6.36', gamma: '-0.2', win: '636', risk: '3364', pop: '92' } }} />);
    // This ticket scores edge 71: "Take the trade" before the floor.
    expect(screen.getByTestId('verdict').textContent).toBe('Pass on this one');
    expect(screen.getByTestId('log-trade').disabled).toBe(false);     // a pass, not a block
  });
});
