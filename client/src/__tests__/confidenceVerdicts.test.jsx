/* Confidence bands on every autotrack verdict (Dec 2026). */
import React from 'react';
import { describe, it, expect, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor, fireEvent } from '@testing-library/react';
import { verdictTrades, verdictConf, calibration } from '../utils/tradeStory';
import { calibrate, DIMENSIONS } from '../engine/calibration';
import { ConfidenceBandsCard } from '../pages/Analytics';

afterEach(cleanup);

// A 2.20-credit 6736/6740 put spread: risk 180 a contract at the touch, 160 at mid (2.40).
const legs = [{ strike: 6736, right: 'P', qty: 1 }, { strike: 6740, right: 'P', qty: -1 }];
const row = (score, pnl, { done = true, source = 'scan-auto', mid = pnl } = {}) => ({
  engine: '0DTE', underlying: 'SPX', strategy: 'Bull put spread', legs, entry_net: 2.2,
  inputs: { confidence: score == null ? null : { score, basis: 'scan-quote' }, scan: source ? { source } : undefined },
  track: { done, entry: { open: 2.2, mid: 2.4 }, exits: { natural: { pnl }, mid: { pnl: mid } } },
});

describe('verdicts → confidence bands', () => {
  it('reads the recorded score and the real outcome in R', () => {
    expect(verdictConf(row(42, 100))).toBe(42);
    expect(verdictConf(row(null, 100))).toBeNull();
    const t = verdictTrades([row(42, 90), row(10, -180), row(null, 50), row(60, 100, { done: false })]);
    expect(t).toHaveLength(2);
    expect(t[0]).toMatchObject({ conf: 42, r: 0.5, source: 'scan-auto' });
    expect(t[1].r).toBe(-1);
    expect(verdictTrades([row(42, 90, { mid: 80 })], 'real-mid')[0].r).toBe(0.5);   // mid entry 2.40 → risk 160
  });
  it('bands the same way as your trades', () => {
    const b = calibration(verdictTrades([row(10, 100), row(30, -100), row(45, 50), row(70, 80)]));
    expect(b.map(x => x.n)).toEqual([1, 1, 1, 1]);
  });
  it('Calibration can group every verdict by confidence', () => {
    expect(DIMENSIONS.confidence.label).toBe('Confidence');
    expect(DIMENSIONS.confidence.keys(row(44, 1))).toEqual(['40–49']);
    expect(DIMENSIONS.confidence.keys(row(null, 1))).toEqual([]);
    expect(typeof calibrate).toBe('function');
  });
});

describe('the card', () => {
  const trades = [{ conf: 30, r: 0.2 }, { conf: 45, r: -0.1 }, { conf: 10, r: 0.4 }, { conf: 55, r: 0.1 }];
  it('opens on verdicts once 40 are scored; switches to your trades and to mid fills', async () => {
    const many = Array.from({ length: 48 }, (_, i) => row([10, 30, 45, 60][i % 4], i % 3 ? 120 : -200));
    render(<ConfidenceBandsCard trades={trades} account="all" fetchShadow={async () => many} />);
    await waitFor(() => expect(screen.getByTestId('conf-src-verdicts').textContent).toMatch(/All verdicts · 48/));
    expect(screen.getByTestId('cal-band-50+').getAttribute('title')).toMatch(/12 verdicts/);
    fireEvent.click(screen.getByText('At mid'));
    expect(screen.getByTestId('cal-band-50+')).toBeTruthy();
    fireEvent.click(screen.getByTestId('conf-src-trades'));
    expect(screen.getByTestId('cal-band-50+').getAttribute('title')).toMatch(/1 trades/);
  });
  it('few verdicts yet: stays on your trades and says how many are recorded', async () => {
    render(<ConfidenceBandsCard trades={trades} account="all" fetchShadow={async () => [row(30, 50), row(40, null, { done: false })]} />);
    await waitFor(() => expect(screen.getByTestId('conf-src-verdicts').textContent).toMatch(/· 1/));
    fireEvent.click(screen.getByTestId('conf-src-verdicts'));
    expect(screen.getByText(/2 verdicts recorded with a confidence score so far, 1 with a finished real-mark track/)).toBeTruthy();
  });
});
