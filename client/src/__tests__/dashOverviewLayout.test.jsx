/* Dashboard overview, second pass (Dec 2026): an open trade as one row. */
import React from 'react';
import { render, screen, cleanup } from '@testing-library/react';
import { describe, it, expect, afterEach } from 'vitest';
import { PositionRow } from '../components/VisionDashboard';

afterEach(cleanup);

describe('open trade row', () => {
  it('shows what it is, time to exit, P&L, the meter and status in one row', () => {
    const row = { key: 7, r: {}, is0: false, tone: 'green', label: 'Hold', account: 'a1', underlying: 'SPX', strategy: 'Bear call spread',
      strikes: [7460, 7625], qtyOpen: 1, posPnl: 420, stop: -2000, target: 1000, expiry: '20270115', startYmd: '20261128', closeYmd: '20261224' };
    render(<PositionRow row={row} accounts={[{ id: 'a1', name: 'IBKR' }]} />);
    expect(screen.getByTestId('vd-position').getAttribute('data-tone')).toBe('green');
    expect(screen.getByTestId('vd-position-pnl').textContent).toBe('+$420');
    expect(screen.getByTestId('vd-position-account').textContent).toBe('IBKR');
    expect(screen.getByTestId('vd-position-status').textContent).toBe('Hold');
    expect(screen.getByTestId('vd-countdown').getAttribute('aria-label')).toMatch(/d to 21 DTE|Now/);
    expect(screen.getByTestId('vd-meter')).toBeTruthy();
  });
  it('no exit date and no price still draw', () => {
    render(<PositionRow row={{ key: 8, r: {}, is0: false, tone: 'grey', label: 'Open', account: '', underlying: 'QQQ', strategy: 'Iron condor', strikes: [], qtyOpen: 2, posPnl: null }} accounts={[]} />);
    expect(screen.getByTestId('vd-countdown').textContent).toMatch(/no exit date/);
    expect(screen.getByTestId('vd-position-pnl').textContent).toBe('—');
  });
});
