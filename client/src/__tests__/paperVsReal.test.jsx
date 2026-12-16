/* Paper against real money (16 Dec 2026). Vasa, going live: "i dont think they should be
   that different same engine same rules ... but want to track that". The expectation is
   that they read the same; the thing most likely to separate them is what a fill costs. */
import React from 'react';
import { render, screen, cleanup } from '@testing-library/react';
import { describe, it, expect, afterEach } from 'vitest';
import { splitPaperReal, sideStats, paperVsReal, paperVsRealRead, PVR_MIN } from '../utils/paperVsReal';
import PaperVsRealCard from '../components/PaperVsRealCard';

afterEach(cleanup);

const ACCTS = [
  { id: 'papertrade-1', name: 'PaperTrade' },
  { id: 'bsf-1', name: 'BSF' },
  { id: 'old-1', name: 'Closed one', status: 'archived' },
];
const row = (acct, ref, pnl, risk = 1000, extra = {}) => ({
  Status: 'Closed', Account: acct, 'Ticket Ref': String(ref), 'Realised P&L': String(pnl),
  'Max Risk': String(risk), 'Entry Date': '2026-12-01', 'Last Close': '2026-12-02',
  Underlying: 'SPY', Strategy: 'Credit spread', Engine: '45DTE', ...extra,
});

describe('splitting the two books', () => {
  it('puts paper one side and real money the other, and leaves archived out', () => {
    const rows = [row('papertrade-1', 1, 100), row('bsf-1', 2, 50), row('old-1', 3, 999)];
    const { paper, real } = splitPaperReal(rows, ACCTS);
    expect(paper.map(t => t.ref)).toEqual(['1']);
    expect(real.map(t => t.ref)).toEqual(['2']);
  });
});

describe('a ticket with no account', () => {
  // 16 Dec 2026: four June tickets had a blank Account. The per-account read lets a
  // blank through for every account, so each was counted once per real account
  // (4 x 3 = "12 real-money trades") and once more on paper.
  const rows = [row('papertrade-1', 1, 100), row('bsf-1', 2, 50), row('', 3, -62), row(null, 4, -445)];
  const accts = [...ACCTS, { id: 'mbt-1', name: 'MBT' }, { id: 'ibkr-1', name: 'IBKR' }];
  it('is counted on neither side, however many accounts there are', () => {
    const { paper, real, untagged } = splitPaperReal(rows, accts);
    expect(paper.map(t => t.ref)).toEqual(['1']);
    expect(real.map(t => t.ref)).toEqual(['2']);
    expect(untagged).toBe(2);
  });
  it('is named on the card rather than dropped silently', () => {
    expect(paperVsReal(rows, accts).untagged).toBe(2);
    render(<PaperVsRealCard tradeLog={rows} accounts={accts} />);
    expect(screen.getByTestId('pvr-untagged').textContent).toMatch(/2 closed trades have no account/);
  });
  it('says nothing when every ticket is tagged', () => {
    render(<PaperVsRealCard tradeLog={rows.slice(0, 2)} accounts={accts} />);
    expect(screen.queryByTestId('pvr-untagged')).toBeNull();
  });
});

describe('a side’s record', () => {
  const rows = [row('bsf-1', 1, 200), row('bsf-1', 2, -100), row('bsf-1', 3, 50, 1000, { 'Entry Slippage': '0.08' })];
  it('counts the trades the way the rest of the app does, and carries slippage across', () => {
    const s = sideStats(splitPaperReal(rows, ACCTS).real, rows);
    expect(s).toMatchObject({ n: 3, winPct: 67, avgWin: 125, avgLoss: -100, expectancy: 50, total: 150 });
    expect(s.profitFactor).toBe(2.5);          // 250 won against 100 lost
    expect(s.slippage).toBe(0.08);          // a price difference
    expect(s.slippageDollars).toBe(8);      // which is $8 on one contract
    expect(s.avgR).toBeCloseTo(0.05, 3);       // (0.2 − 0.1 + 0.05) / 3
  });
});

const many = (acct, n, pnl, from = 1) => Array.from({ length: n }, (_, i) => row(acct, from + i, pnl));

describe('the comparison', () => {
  it('waits until each side has enough, and names which one is short', () => {
    const rows = [...many('papertrade-1', 25, 100), ...many('bsf-1', 3, 100, 100)];
    const c = paperVsReal(rows, ACCTS);
    expect(c.ready).toBe(false);
    expect(c.need).toBe(PVR_MIN);
    expect(paperVsRealRead(c)).toMatch(/real money \(3 of 20\)/);
  });

  it('calls a small difference noise rather than a finding', () => {
    // identical books: the gap is zero and well inside its own range
    const rows = [...many('papertrade-1', 25, 100), ...many('bsf-1', 25, 100, 100)];
    const c = paperVsReal(rows, ACCTS);
    expect(c.ready).toBe(true);
    expect(c.gap.diff).toBe(0);
    expect(c.gap.real).toBe(false);
    expect(paperVsRealRead(c)).toMatch(/inside the noise/);
  });

  it('flags a real gap and points at the fills when real money is behind', () => {
    const rows = [...many('papertrade-1', 25, 300), ...many('bsf-1', 25, -200, 100)];
    const c = paperVsReal(rows, ACCTS);
    expect(c.gap.real).toBe(true);
    expect(c.gap.diff).toBeLessThan(0);
    expect(paperVsRealRead(c)).toMatch(/behind/);
    expect(paperVsRealRead(c)).toMatch(/Check the fills first/);
  });

  it('names a different mix of underlyings, which can move the numbers on its own', () => {
    const rows = [...many('papertrade-1', 2, 100), row('bsf-1', 50, 100, 1000, { Underlying: 'AMD' })];
    const c = paperVsReal(rows, ACCTS);
    expect(c.mix.onlyReal).toEqual(['AMD']);
    expect(c.mix.onlyPaper).toEqual(['SPY']);
  });
});

describe('the card', () => {
  it('shows both columns and what it is waiting for', () => {
    const rows = [...many('papertrade-1', 25, 100), ...many('bsf-1', 2, 100, 100)];
    render(<PaperVsRealCard tradeLog={rows} accounts={ACCTS} />);
    expect(screen.getByTestId('paper-vs-real').textContent).toContain('Paper against real money');
    expect(screen.getByTestId('pvr-read').textContent).toMatch(/Too few closed trades on real money/);
    expect(screen.getByTestId('paper-vs-real').textContent).toMatch(/Entry slippage \/ contract/);
  });

  it('reads the comparison once both sides are there', () => {
    const rows = [...many('papertrade-1', 25, 100), ...many('bsf-1', 25, 100, 100)];
    render(<PaperVsRealCard tradeLog={rows} accounts={ACCTS} />);
    expect(screen.getByTestId('pvr-read').textContent).toMatch(/reading the same so far/);
  });
});
