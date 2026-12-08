/* 0DTE entry and exit times (8 Dec 2026, ThetaData test claude/0dte-entry-exit-window-dec2026.md). */
import { describe, it, expect } from 'vitest';
import { ENTRY0, CLOSE0, exit0 } from '../engine/rules0';

describe('0DTE times', () => {
  it('enters 10:45–11:00 New York', () => {
    expect(ENTRY0).toMatchObject({ from: '10:45', to: '11:00', fromMin: 645, toMin: 660 });
  });
  it('holds cash-settled to the 16:00 settlement', () => {
    for (const u of ['SPX', 'SPXW', 'XSP', 'NDX', 'RUT']) expect(exit0(u)).toMatchObject({ hold: true, exitEt: '16:00', exitMin: 960, windowEt: '15:30' });
  });
  it('closes share-settled between 15:30 and 15:45', () => {
    for (const u of ['SPY', 'QQQ', 'IWM', 'AAPL', '']) expect(exit0(u)).toMatchObject({ hold: false, exitEt: '15:45', exitMin: 945, windowEt: '15:30' });
    expect(CLOSE0).toMatchObject({ from: '15:30', to: '15:45' });
  });
});
