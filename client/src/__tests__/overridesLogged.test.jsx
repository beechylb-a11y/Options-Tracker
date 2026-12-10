/* Overrides are tracked (Dec 2026): a 0DTE logged after the 11:00 ET cut-off, or with
   "Log anyway" over a blocker, writes an "Overrides:" line into the logged notes and
   inputs.overrides into the shadow verdict that settles against the close. */
import React from 'react';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import EnginePanel from '../components/EnginePanel';
import { api } from '../utils/api';

const base = {
  underlying: 'SPX', price: '7410', high: '7421', low: '7398', vwap5: '7409', vwap5_30: '7409',
  vwapRoll30: '7410', vwapRoll30Prior: '7409', vwapAccept: '0.5', em: '38', atr5: '6.5', atr2h: '22', atr: '61',
  vix: '15.8', vix1d: '12.9', esOvernightHigh: '7430', esOvernightLow: '7388', esClose: '7415',
  priorDayClose: '7398', cashOpen: '7400', esEM: '40', hours: '3.5',
  theta: '250', delta: '-4', lowerWingDelta: '0.08', upperWingDelta: '0.07',
  emSource: 'straddle', straddleCall: '21.5', straddlePut: '20.8', straddleHaircut: '1.2533',
  bankroll: 25000, startBR: 25000, maxLoss: 600, maxOpen: 900,
};
const mount = (i0, onLog) => render(
  <EnginePanel mode="0dte" onLogTrade={onLog} accountConfig={{ id: 'acct', bankroll: 25000 }}
    strategyHistory={{}} initialState={{ i0: { ...base, ...i0 } }} toast={() => {}} />);
const logIt = () => fireEvent.click(screen.getByRole('button', { name: 'Log' }));

describe('overrides on the logged trade', () => {
  afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });

  it('a 0DTE logged at 11:20 ET records a late-entry override', async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date('2026-12-11T16:20:00Z'));   // 11:20 New York
    const rec = vi.spyOn(api, 'recordShadow').mockResolvedValue({});
    const onLog = vi.fn(() => Promise.resolve(true));
    mount({ netCreditDebit: '6.36', gamma: '-0.2', win: '636', risk: '3364', pop: '92' }, onLog);
    // Fewer hours left can raise a blocker at 11:20; either button logs it.
    fireEvent.click(screen.queryByTestId('log-anyway') || screen.getByTestId('log-trade'));
    logIt();
    expect(onLog.mock.calls[0][0].notes).toMatch(/Overrides: late entry — 11:20 ET, past the 11:00 cut-off \(logged\)/);
    await vi.waitFor(() => expect(rec.mock.calls.some(c => c[0].inputs.overrides && c[0].inputs.overrides[0].kind === 'late-entry')).toBe(true));
  });

  it('inside the window no late entry is recorded', () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date('2026-12-11T15:50:00Z'));   // 10:50 New York
    vi.spyOn(api, 'recordShadow').mockResolvedValue({});
    const onLog = vi.fn(() => Promise.resolve(true));
    mount({ netCreditDebit: '6.36', gamma: '-0.2', win: '636', risk: '3364', pop: '92' }, onLog);
    const anyway = screen.queryByTestId('log-anyway');
    fireEvent.click(anyway || screen.getByTestId('log-trade'));
    logIt();
    expect(onLog.mock.calls[0][0].notes).not.toMatch(/late entry/);
    if (!anyway) expect(onLog.mock.calls[0][0].notes).not.toMatch(/Overrides:/);
  });

  it('"Log anyway" over a blocker records a blocker override', () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date('2026-12-11T15:50:00Z'));
    vi.spyOn(api, 'recordShadow').mockResolvedValue({});
    const onLog = vi.fn(() => Promise.resolve(true));
    mount({ netCreditDebit: '1.45', gamma: '-1.2', win: '210', risk: '290', pop: '62' }, onLog);
    fireEvent.click(screen.getByTestId('log-anyway'));
    logIt();
    expect(onLog.mock.calls[0][0].notes).toMatch(/Overrides: logged over blocker — .*Gamma risk too high/);
  });
});
