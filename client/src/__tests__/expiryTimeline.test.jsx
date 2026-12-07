/* Expiring tab timeline / calendar (Dec 2026): trading-day close-by, the model the two
   views draw, and the switch. Trades as on PaperTrade on 8 Dec 2026. */
import React from 'react';
import { render, screen, cleanup, waitFor, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { tradingCloseBy, closeByFor, buildExpiryModel } from '../utils/expiryTimeline';
import { expiryRow } from '../components/UpcomingExpiries';

const CAL = {
  severity: { FOMC: 'high', CPI: 'high', PPI: 'medium', PCE: 'high', FOMC_MINUTES: 'medium', CLAIMS: 'low' },
  blsThrough: '2026-12-15', fedThrough: '2026-12-30', beaThrough: '2026-12-23',
  events: [
    { date: '2026-12-03', kind: 'CLAIMS', label: 'Claims' },
    { date: '2026-12-09', time: '14:00', kind: 'FOMC', label: 'FOMC statement' },
    { date: '2026-12-10', time: '08:30', kind: 'CPI', label: 'CPI' },
    { date: '2026-12-15', time: '08:30', kind: 'PPI', label: 'PPI' },
    { date: '2026-12-23', time: '08:30', kind: 'PCE', label: 'PCE' },
    { date: '2026-12-30', time: '14:00', kind: 'FOMC_MINUTES', label: 'FOMC minutes' },
  ],
};
const ROWS = [
  { key: 1, underlying: 'META', strategy: 'Credit spread', engine: '45DTE', status: 'Open', expiry: '20270115', entryDate: '2026-12-01', account: 'paper' },
  { key: 2, underlying: 'SPX', strategy: 'Credit spread', engine: '45DTE', status: 'Open', expiry: '20270115', entryDate: '2026-11-30', account: 'paper' },
  { key: 3, underlying: 'AMD', strategy: 'Calendar spread', engine: '45DTE', status: 'Open', expiry: '20270115', entryDate: '2026-12-02', account: 'paper' },
  { key: 4, underlying: 'XSP', strategy: 'Diagonal spread', engine: '45DTE', status: 'Working', expiry: '20270122', entryDate: '2026-12-07', account: 'paper' },
  { key: 5, underlying: 'QQQ', strategy: 'Iron Condor', engine: '45DTE', status: 'Open', expiry: null, account: 'paper' },
];

describe('close-by on a trading day', () => {
  it('21 DTE before 15 Jan is Christmas: moved back to Thu 24 Dec, a 13:00 close', () => {
    expect(tradingCloseBy('20270115', 21)).toEqual({ ymd: '20261224', raw: '20261225', moved: { from: '20261225', reason: 'Christmas' }, earlyClose: '13:00' });
  });
  it('a holiday or weekend close-by steps back to the session before; a trading day stays', () => {
    expect(tradingCloseBy('20270122', 21)).toMatchObject({ ymd: '20261231', moved: { from: '20270101', reason: 'New Year’s Day' }, earlyClose: null });
    expect(tradingCloseBy('20270130', 21)).toMatchObject({ ymd: '20270108', moved: { from: '20270109', reason: 'weekend' } });
    expect(tradingCloseBy('20261218', 21)).toMatchObject({ ymd: '20261127', moved: null, earlyClose: '13:00' });
  });
  it('the time-spread rule closes 7 DTE on the front leg', () => {
    expect(closeByFor({ expiry: '20270115', engine: '45DTE', strategy: 'Calendar spread' })).toMatchObject({ ymd: '20270108', closeDte: 7, moved: null });
  });
  it('the list row says the trading day and why it moved', () => {
    expect(expiryRow({ expiry: '20270115', engine: '45DTE', strategy: 'Credit spread', todayYmd: '20261208' }))
      .toMatchObject({ dte: 38, tone: 'blue', note: 'close by 24 Dec (21 DTE; 25 Dec closed, Christmas) — in 16d · 13:00 close' });
  });
});

describe('model', () => {
  const m = buildExpiryModel(ROWS, '20261208', { cal: CAL });
  it('seven weeks from today\'s Monday, ticks every week', () => {
    expect(m.start).toBe('20261207');
    expect(m.weeks).toBe(7);
    expect(m.ticks.map(t => t.label).slice(0, 3)).toEqual(['7 Dec', '14 Dec', '21 Dec']);
    expect(m.today).toBeCloseTo(1 / 49);
  });
  it('events in the window, the big ones flagged; closures; what the calendar cannot see', () => {
    expect(m.events.map(e => e.short)).toEqual(['FOMC', 'CPI', 'PPI', 'PCE', 'FOMC minutes']);
    expect(m.events.every(e => e.big)).toBe(true);
    expect(m.closed.map(c => c.ymd)).toEqual(['20261225', '20270101', '20270118']);
    expect(m.gaps).toEqual([{ name: 'CPI, PPI, payrolls', after: '20261215' }, { name: 'FOMC', after: '20261230' }, { name: 'PCE, GDP', after: '20261223' }]);
    expect(m.blindFrom).toBe('20261215');
  });
  it('lanes: close-by soonest first, events to sit through, unknown expiry last', () => {
    expect(m.lanes.map(l => l.underlying)).toEqual(['META', 'SPX', 'AMD', 'XSP', 'QQQ']);
    const meta = m.lanes[0];
    expect(meta).toMatchObject({ closeBy: '20261224', daysToClose: 16, daysToExpiry: 38, earlyClose: '13:00', blindBefore: true });
    expect(meta.eventsBefore.map(e => e.short)).toEqual(['FOMC', 'CPI', 'PPI', 'PCE']);
    expect(meta.x.cutLeft).toBe(true);   // opened before the window
    expect(m.lanes[3]).toMatchObject({ working: true, closeBy: '20270115', timeSpread: true });
    expect(m.lanes[4].expiry).toBe(null);
  });
  it('headline: next close-by, next expiry, events before it, what needs a look', () => {
    expect(m.kpis.nextClose).toEqual({ ymd: '20261224', n: 2, days: 16, earlyClose: '13:00' });
    expect(m.kpis.nextExpiry).toEqual({ ymd: '20270115', n: 3, days: 38 });
    expect(m.kpis.eventsBeforeClose.length).toBe(4);
    expect(m.kpis.look.map(l => l.underlying)).toEqual(['META', 'SPX', 'QQQ']);
  });
  it('calendar days: close-bys, expiries, the closure that moved them, blind after BLS ends', () => {
    const day = y => m.days.flat().find(d => d.ymd === y);
    expect(day('20261224').closes.map(l => l.underlying)).toEqual(['META', 'SPX']);
    expect(day('20261225')).toMatchObject({ closed: 'Christmas' });
    expect(day('20261225').movedHere.length).toBe(2);
    expect(day('20270115').expiries.map(l => l.underlying)).toEqual(['META', 'SPX', 'AMD']);
    expect(day('20270115').closes.map(l => l.underlying)).toEqual(['XSP']);
    expect(day('20261215').blind).toBe(false);
    expect(day('20261216').blind).toBe(true);
    expect(day('20261207').past).toBe(true);
  });
  it('the window grows to the farthest expiry, up to 13 weeks', () => {
    expect(buildExpiryModel([{ ...ROWS[0], expiry: '20270219' }], '20261208', { cal: CAL }).weeks).toBe(11);
    expect(buildExpiryModel([{ ...ROWS[0], expiry: '20270618' }], '20261208', { cal: CAL }).weeks).toBe(13);
  });
});

// ── The switch on the Expiring tab ──
const OPEN = ROWS.slice(0, 4).map(r => ({ ticketRef: r.key, timestamp: `t${r.key}`, entryDate: r.entryDate, engine: r.engine, underlying: r.underlying,
  strategy: r.strategy, legs: '', qtyOpen: 1, status: r.status, account: 'paper' }));
const DEC = ROWS.slice(0, 4).map(r => ({ _rowIndex: r.key, Timestamp: `t${r.key}`, Engine: r.engine, Underlying: r.underlying, Strategy: r.strategy,
  Notes: `Legs: -1 100P ${r.expiry} / +1 95P ${r.expiry}` }));
vi.mock('../utils/api', () => ({ api: { getOpenPositions: () => Promise.resolve(OPEN), getDecisions: () => Promise.resolve(DEC) } }));
import UpcomingExpiries from '../components/UpcomingExpiries';

describe('Expiring tab views', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date('2026-12-07T21:28:00Z')); localStorage.clear(); });
  afterEach(() => { cleanup(); vi.useRealTimers(); });

  it('opens on the timeline, a lane per trade; switches to calendar and list and remembers', async () => {
    const onOpen = vi.fn();
    render(<UpcomingExpiries authenticated account="all" views onOpen={onOpen} />);
    await waitFor(() => expect(screen.getAllByTestId('xt-lane').length).toBe(4));
    expect(screen.getByTestId('xt-kpi-close').textContent).toMatch(/Thu 24 Dec.*2 trades.*16d.*13:00 close/);
    expect(screen.getByTestId('xt-look').textContent).toMatch(/25 Dec.*Christmas.*24 Dec/);
    const meta = screen.getAllByTestId('xt-lane')[0];
    expect(meta.textContent).toMatch(/META.*close 24 Dec/);
    fireEvent.click(meta);
    expect(onOpen).toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Calendar' }));
    await waitFor(() => expect(screen.getAllByTestId('xc-day').length).toBe(35));
    expect(screen.getByTestId('xc-20261224').textContent).toMatch(/META close.*SPX close/);
    expect(screen.getByTestId('xc-20261225').textContent).toMatch(/Closed/);
    expect(localStorage.getItem('expiryView')).toBe('calendar');

    fireEvent.click(screen.getByRole('button', { name: 'List' }));
    expect(screen.getAllByTestId('expiry-row').length).toBe(4);
  });

  it('without views it stays the list (Solid dashboard card)', async () => {
    render(<UpcomingExpiries authenticated account="all" />);
    await waitFor(() => expect(screen.getAllByTestId('expiry-row').length).toBe(4));
    expect(screen.queryByRole('button', { name: 'Calendar' })).toBe(null);
  });
});
