import { describe, it, expect, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import RiskRatioPanel from '../components/RiskRatioPanel';
import { weekdayCalendar } from '../utils/riskRatios';

// recharts' ResponsiveContainer needs it; jsdom has none.
if (!globalThis.ResizeObserver) globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
afterEach(cleanup);

function bars(n, drift, amp) {
  const days = weekdayCalendar('2026-06-01', '2027-12-31').slice(0, n);
  let c = 100;
  return days.map((date, i) => { c *= 1 + drift + amp * Math.sin(i * 1.7); return { date, close: c }; });
}
const series = {
  shares: { via: 'SPY total return', bars: bars(61, 0.0006, 0.008) },
  bonds: { via: 'AGG total return', bars: bars(61, 0.0001, 0.002) },
  cash: { via: 'SGOV total return', bars: bars(61, 0.00018, 0) },
  putwrite: { via: 'PUTW fund (proxy)', bars: bars(61, 0.0004, 0.005) },
  managed: { bars: [], error: 'DBMF/ADJUSTED_LAST: no bars' },
};
const days = series.shares.bars.map(b => b.date);
const events = days.slice(3, 60).filter((_, i) => i % 2 === 0).map((date, i) => ({ date, pnl: i % 5 === 0 ? -120 : 90 }));

describe('RiskRatioPanel', () => {
  it('shows both ratios with a likely range, the benchmarks and what is missing', () => {
    render(<RiskRatioPanel events={events} bankroll={25000} bench={{ series, at: '2026-08-30T01:00:00Z' }} today="2026-08-30" />);
    expect(screen.getByTestId('sharpe-card').textContent).toMatch(/58 trading days/);
    expect(screen.getByTestId('sharpe-card-range').textContent).toMatch(/Early · likely range/);
    expect(screen.getByTestId('sortino-card-range')).toBeTruthy();
    expect(screen.getAllByTestId('ratio-ruler')).toHaveLength(2);
    const table = screen.getByTestId('ratio-table').textContent;
    expect(table).toMatch(/US shares · S&P 500 · SPY total return/);
    expect(table).toMatch(/PUTW fund \(proxy\)/);
    expect(table).toMatch(/60 \/ 40 shares and bonds/);
    expect(table).toMatch(/0\.51/);                                     // sourced long-run Sharpe
    expect(screen.getByTestId('risk-ratio-panel').textContent).toMatch(/No data for: .*Managed futures/);
    expect(screen.queryByTestId('ratio-notes')).toBeNull();
  });
  it('switches the trend between Sharpe and Sortino', () => {
    render(<RiskRatioPanel events={events} bankroll={25000} bench={{ series }} today="2026-08-30" />);
    const b = screen.getByRole('button', { name: 'Sortino' });
    expect(b.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(b);
    expect(b.getAttribute('aria-pressed')).toBe('true');
  });
  it('says so when there is no bankroll or no benchmark data', () => {
    render(<RiskRatioPanel events={events} bankroll={0} bench={{ series: null, error: 'Not connected to TWS' }} today="2026-08-30" />);
    const notes = screen.getByTestId('ratio-notes').textContent;
    expect(notes).toMatch(/No bankroll is set/);
    expect(notes).toMatch(/Benchmarks not loaded \(Not connected to TWS\)/);
    expect(screen.getByTestId('sharpe-card').textContent).not.toMatch(/--/);
  });
  it('asks for more days when there are too few', () => {
    render(<RiskRatioPanel events={events.slice(0, 2)} bankroll={25000} bench={{ series: null }} today={events[1].date} hasBridge={false} />);
    expect(screen.getByTestId('sharpe-card').textContent).toMatch(/Need 10\+ trading days/);
    expect(screen.getByTestId('ratio-notes').textContent).toMatch(/set its URL in Settings/);
  });
});
