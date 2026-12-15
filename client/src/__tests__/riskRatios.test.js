import { describe, it, expect } from 'vitest';
import { weekdayCalendar, returnsFromBars, bookReturns, ratios, rolling, compare, monthsNeeded, ANN } from '../utils/riskRatios';
import { foldBars, durationFor, BENCHMARKS } from '../../../bridge/benchmarkBars.js';

const cal = weekdayCalendar('2026-06-01', '2026-06-30'); // 22 weekdays

describe('calendar and bars', () => {
  it('lists Mon–Fri only', () => {
    expect(cal).toHaveLength(22);
    expect(cal).not.toContain('2026-06-06');
    expect(cal[0]).toBe('2026-06-01');
  });
  it('turns closes into daily returns, first bar has none', () => {
    const m = returnsFromBars([{ date: 'a', close: 100 }, { date: 'b', close: 110 }, { date: 'c', close: 99 }]);
    expect(m.size).toBe(2);
    expect(m.get('b')).toBeCloseTo(0.10, 10);
    expect(m.get('c')).toBeCloseTo(-0.10, 10);
  });
});

describe('bookReturns', () => {
  it('counts flat days as zero and divides by the bankroll at the start of the day', () => {
    const r = bookReturns({ events: [{ date: '2026-06-02', pnl: 100 }, { date: '2026-06-04', pnl: -50 }], bankroll: 10000, calendar: cal });
    expect(r.base).toBe('bankroll');
    expect(r.dates[0]).toBe('2026-06-02');           // starts on the first close
    expect(r.rets).toHaveLength(21);
    expect(r.rets[0]).toBeCloseTo(100 / 10000, 12);
    expect(r.rets[1]).toBe(0);                        // 3 June: no close
    expect(r.rets[2]).toBeCloseTo(-50 / 10100, 12);   // bankroll grew by the win
  });
  it('moves a weekend close to the next trading day, and earlier P&L into the bankroll', () => {
    const r = bookReturns({ events: [{ date: '2026-05-20', pnl: 1000 }, { date: '2026-06-06', pnl: 220 }], bankroll: 10000, calendar: cal });
    expect(r.dates[0]).toBe('2026-06-01');
    expect(r.rets[cal.indexOf('2026-06-08')]).toBeCloseTo(220 / 11000, 12);
  });
  it('falls back to dollars a day without a bankroll', () => {
    const r = bookReturns({ events: [{ date: '2026-06-02', pnl: 100 }], bankroll: 0, calendar: cal });
    expect(r.base).toBe('dollars');
    expect(r.rets[0]).toBe(100);
  });
});

describe('ratios', () => {
  const rets = [0.01, -0.005, 0.004, 0, 0.012, -0.002, 0.003, 0, 0.006, -0.004, 0.002, 0.008];
  it('matches the formulas by hand', () => {
    const n = rets.length, mean = rets.reduce((s, v) => s + v, 0) / n;
    const sd = Math.sqrt(rets.reduce((s, v) => s + (v - mean) ** 2, 0) / (n - 1));
    const down = Math.sqrt(rets.reduce((s, v) => s + Math.min(0, v) ** 2, 0) / n);
    const q = ratios(rets);
    expect(q.sharpe).toBeCloseTo(mean / sd * Math.sqrt(ANN), 10);
    expect(q.sortino).toBeCloseTo(mean / down * Math.sqrt(ANN), 10);
    expect(q.sharpeRange[0]).toBeLessThan(q.sharpe);
    expect(q.sharpeRange[1]).toBeGreaterThan(q.sharpe);
    expect(q.sortinoRange[0]).toBeLessThan(q.sortino);
  });
  it('subtracting cash lowers both', () => {
    const cash = rets.map(() => 0.0002);
    expect(ratios(rets, cash).sharpe).toBeLessThan(ratios(rets).sharpe);
    expect(ratios(rets, cash).sortino).toBeLessThan(ratios(rets).sortino);
  });
  it('counting flat days lowers the Sharpe of the same P&L', () => {
    const padded = rets.flatMap(v => [v, 0]);
    expect(ratios(padded).sharpe).toBeLessThan(ratios(rets).sharpe);
  });
  it('gives nothing under 10 days, and no Sortino without a losing day', () => {
    expect(ratios([0.01, 0.02]).sharpe).toBeNull();
    const up = Array.from({ length: 12 }, (_, i) => 0.001 * (i + 1));
    expect(ratios(up).sharpe).not.toBeNull();
    expect(ratios(up).sortino).toBeNull();
  });
  it('gives the same Sortino range every time', () => {
    expect(ratios(rets).sortinoRange).toEqual(ratios(rets).sortinoRange);
  });
  it('rolls a window', () => {
    const dates = rets.map((_, i) => 'd' + i);
    const out = rolling(dates, rets, null, 10);
    expect(out).toHaveLength(3);
    expect(out[0].date).toBe('d9');
    expect(out[2].sharpe).toBeCloseTo(ratios(rets.slice(2)).sharpe, 10);
  });
});

// 60 weekdays of bars from a start date; closes from a deterministic wobble.
function bars(start, n, drift, amp) {
  const days = weekdayCalendar(start, '2027-12-31').slice(0, n);
  let c = 100;
  return days.map((date, i) => { c *= 1 + drift + amp * Math.sin(i * 1.7); return { date, close: c }; });
}

describe('compare', () => {
  const series = {
    shares: { via: 'SPY total return', bars: bars('2026-06-01', 61, 0.0006, 0.008) },
    bonds: { via: 'AGG total return', bars: bars('2026-06-01', 61, 0.0001, 0.002) },
    cash: { via: 'SGOV total return', bars: bars('2026-06-01', 61, 0.00018, 0) },
    es: { via: 'front ES contract', bars: bars('2026-06-01', 61, 0.0005, 0.009) },
    putwrite: { bars: [], error: 'PUT/TRADES: no bars' },
  };
  const days = series.shares.bars.map(b => b.date);
  const events = days.slice(3, 60).filter((_, i) => i % 2 === 0).map((date, i) => ({ date, pnl: i % 5 === 0 ? -120 : 90 }));

  it('measures the book and each benchmark on the same days, above cash', () => {
    const r = compare({ events, bankroll: 25000, series, today: '2026-08-30' });
    expect(r.haveBench).toBe(true);
    expect(r.cashUsed).toBe(true);
    expect(r.base).toBe('bankroll');
    expect(r.from).toBe(days[3]);
    expect(r.days).toBe(58);
    expect(r.activeDays).toBe(events.length);
    const by = Object.fromEntries(r.rows.map(x => [x.id, x]));
    expect(by.shares.n).toBe(58);
    expect(by.shares.longRun.sharpe).toBe(0.51);
    expect(by.mix.sharpe).not.toBeNull();            // 60/40 built from shares and bonds
    expect(by.es.via).toBe('front ES contract');
    expect(by.putwrite.missing).toBe(true);           // a failed series is named, not dropped
    expect(by.managed.missing).toBe(true);
    expect(r.trend).toHaveLength(58 - 29);
    expect(r.trend[0]).toHaveProperty('sharesSharpe');
    expect(r.trend[0]).toHaveProperty('youSortino');
  });
  it('still reads without the bridge, on a weekday calendar', () => {
    const r = compare({ events, bankroll: 25000, series: null, today: '2026-08-30' });
    expect(r.haveBench).toBe(false);
    expect(r.rows).toHaveLength(0);
    expect(r.cashUsed).toBe(false);
    expect(r.you.sharpe).not.toBeNull();
  });
  it('asks for enough months, a year at most', () => {
    expect(monthsNeeded('2026-06-04', '2026-12-15')).toBe(8);
    expect(monthsNeeded('2024-01-01', '2026-12-15')).toBe(12);
    expect(monthsNeeded('', '2026-12-15')).toBe(6);
  });
});

describe('bridge benchmark plan', () => {
  it('folds TWS daily bars to dated closes', () => {
    const out = foldBars([{ date: '20261202', close: 2 }, { date: '20261201', close: 1 }, { date: 'finished-x', close: 5 }, { date: '20261203', close: 0 }, { date: '20261202  16:00:00', close: 3 }]);
    expect(out).toEqual([{ date: '2026-12-01', close: 1 }, { date: '2026-12-02', close: 3 }]);
  });
  it('asks IBKR for one duration', () => {
    expect(durationFor(8)).toBe('8 M');
    expect(durationFor(12)).toBe('1 Y');
    expect(durationFor(40)).toBe('1 Y');
  });
  it('covers shares, bonds, both option-selling indexes, managed futures, ES and cash', () => {
    expect(BENCHMARKS.map(b => b.id)).toEqual(['shares', 'bonds', 'putwrite', 'buywrite', 'managed', 'es', 'cash']);
    BENCHMARKS.forEach(b => expect(b.tries.length).toBeGreaterThan(0));
  });
});
