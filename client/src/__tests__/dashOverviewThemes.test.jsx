/* Dashboard overview by theme (Dec 2026): Now / Open / Results / Analytics. */
import React from 'react';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { exitClock, ruleExitEt, riskByAccount, recentStory, winLoss, avgR, drawdownPath } from '../utils/visionDash';
import { requestAnalyticsSection, takeAnalyticsSection } from '../utils/analyticsJump';

const LOG = [
  { Status: 'Closed', 'Realised P&L': '120', 'Max Risk': '400', 'Entry Date': '2026-11-20', 'Last Close': '2026-11-20', Account: 'a1', Strategy: 'Iron condor' },
  { Status: 'Closed', 'Realised P&L': '-200', 'Max Risk': '400', 'Entry Date': '2026-11-24', 'Last Close': '2026-11-25', Account: 'a1', Strategy: 'Iron condor' },
  { Status: 'Closed', 'Realised P&L': '300', 'Max Risk': '600', 'Entry Date': '2026-12-01', 'Last Close': '2026-12-02', Account: 'a1', Strategy: 'Credit spread' },
];
vi.mock('../utils/api', () => ({ api: {
  getTradeLog: () => Promise.resolve(LOG),
  getShadow: () => Promise.resolve([]),
} }));
import { OpenRiskCard, AnalyticsTiles, CountdownRing } from '../components/VisionDashboard';

afterEach(cleanup);

describe('exit clock', () => {
  it('0DTE counts down to the check-up exit time, else the rule time', () => {
    const row = { is0: true, underlying: 'XSP', strategy: 'Iron condor', r: { entryTime: '10:30' } };
    // rules0.js (8 Dec 2026): cash settled held to the 16:00 settlement, the rest out by 15:45.
    expect(ruleExitEt(row)).toBe('16:00');
    expect(ruleExitEt({ underlying: 'SPY', strategy: 'Credit spread' })).toBe('15:45');
    expect(ruleExitEt({ underlying: 'SPX', strategy: 'Iron fly' })).toBe('16:00');
    const c = exitClock(row, { nowMin: 13 * 60 + 16, todayYmd: '20261203' });
    expect(c).toMatchObject({ big: '2h 44', sub: 'to 16:00', due: false, sortKey: 164 });
    expect(c.frac).toBeCloseTo(166 / 330, 3);
    expect(exitClock({ ...row, exitEt: '15:00', minutesToExit: 20 }, { nowMin: 0, todayYmd: '20261203' })).toMatchObject({ big: '20m', sub: 'to 15:00', due: true });
    expect(exitClock(row, { nowMin: 16 * 60 + 1, todayYmd: '20261203' })).toMatchObject({ big: 'Now', due: true });
  });
  it('45DTE counts days to the 21 DTE close (the check-up close day, else expiry less 21)', () => {
    const spx = { is0: false, expiry: '20270115', startYmd: '20261202' };
    expect(exitClock(spx, { nowMin: 0, todayYmd: '20261203' })).toMatchObject({ big: '22d', sub: 'to 21 DTE' });
    expect(exitClock({ ...spx, closeYmd: '20261224' }, { nowMin: 0, todayYmd: '20261203' })).toMatchObject({ big: '21d' });
    expect(exitClock({ ...spx, closeYmd: '20261203' }, { nowMin: 0, todayYmd: '20261203' })).toMatchObject({ big: 'Now', due: true });
  });
});

describe('open risk by account', () => {
  it('sums what is still open, per account, largest first', () => {
    const rows = [{ account: 'a1', qtyOpen: 1, risk: 500 }, { account: 'a2', qtyOpen: 2, risk: 900 }, { account: 'a1', qtyOpen: 1, risk: 300 }, { account: 'a3', qtyOpen: 0, risk: 999 }];
    const r = riskByAccount(rows, x => x.risk);
    expect(r).toEqual({ parts: [{ id: 'a2', risk: 900 }, { id: 'a1', risk: 800 }], total: 1700 });
  });
  it('draws the ring against the cap with a line per account', () => {
    const rows = [{ account: 'a1', qtyOpen: 1, qty: 1, maxRisk: 6700 }, { account: 'a2', qtyOpen: 1, qty: 1, maxRisk: 7200 }];
    render(<OpenRiskCard rows={rows} cap={16000} accounts={[{ id: 'a1', name: 'IBKR' }, { id: 'a2', name: 'MBT' }]} />);
    expect(screen.getByTestId('vd-risk-pct').textContent).toBe('87%');
    expect(screen.getAllByTestId('vd-risk-acct').map(e => e.textContent)).toEqual(['MBT$7,200', 'IBKR$6,700']);
  });
});

describe('analytics summaries', () => {
  const trades = [{ pnl: 120, r: 0.3, closeDate: '2026-11-20' }, { pnl: -200, r: -0.5, closeDate: '2026-11-25' }, { pnl: 300, r: 0.5, closeDate: '2026-12-02' }];
  it('average win and loss, profit factor, average R, drawdown', () => {
    expect(winLoss(trades)).toMatchObject({ avgWin: 210, avgLoss: 200, pf: 2.1 });
    expect(avgR(trades)).toBeCloseTo(0.1, 5);
    expect(drawdownPath(trades)).toEqual({ path: [0, 0, -200, 0], worst: -200 });
    expect(recentStory([{ closeDate: '2026-08-01' }, ...trades], '2026-12-03', 90)).toHaveLength(3);
  });
  it('tiles open their Analytics section', async () => {
    const onOpen = vi.fn();
    render(<AnalyticsTiles authenticated account="all" accounts={[]} onOpen={onOpen} />);
    await waitFor(() => expect(screen.getByTestId('vd-a-winloss').textContent).toMatch(/profit factor/));
    fireEvent.click(screen.getByTestId('vd-a-winloss'));
    fireEvent.click(screen.getByTestId('vd-a-dd'));
    fireEvent.click(screen.getByTestId('vd-a-honesty'));
    expect(onOpen.mock.calls.map(c => c[0])).toEqual(['edge', 'rolling', 'verdicts']);
  });
  it('the page takes the requested section once', () => {
    requestAnalyticsSection('rolling');
    expect(takeAnalyticsSection()).toBe('rolling');
    expect(takeAnalyticsSection()).toBeNull();
  });
});

describe('countdown ring', () => {
  it('shows the time left and what it counts to', () => {
    render(<CountdownRing clock={{ big: '11d', sub: 'to 21 DTE', frac: 0.6 }} color="#ffd479" />);
    expect(screen.getByTestId('vd-countdown').getAttribute('aria-label')).toBe('11d to 21 DTE');
  });
});
