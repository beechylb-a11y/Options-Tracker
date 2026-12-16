// The Decision Engine shows the same open board as Dashboard › Open, and it can be
// put away. (Dec 2026.)
import React from 'react';
import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import fs from 'node:fs';
import path from 'node:path';
import PositionBoard, { pxLabel } from '../components/PositionBoard';
import { BOARD_HIDDEN_KEY } from '../pages/DecisionEngine';

const src = fs.readFileSync(path.resolve(__dirname, '../pages/DecisionEngine.jsx'), 'utf8');

describe('price label on the strike strip', () => {
  it('keeps two decimals at most', () => {
    expect(pxLabel(658.469970703125)).toBe('658.47');
    expect(pxLabel(716.8)).toBe('716.8');
    expect(pxLabel(480)).toBe('480.0');
    expect(pxLabel('x')).toBe('');
  });
});

describe('board header', () => {
  const row = (o) => ({ key: o.key, r: {}, action: o.action, tone: 'amber', label: o.label, underlying: o.u, strikes: [640, 670], strategy: 'Credit spread',
    qtyOpen: 1, qty: 1, is45: true, is0: false, banked: 0, posPnl: o.pnl, ticketPnl: o.pnl, risk: 500, shorts: [], events: [], account: '' });
  it('names the position to look at first and shows column heads', () => {
    render(<PositionBoard rows={[row({ key: 1, action: 'hold', label: 'Hold', u: 'AMD', pnl: -10 }), row({ key: 2, action: 'close', label: 'Close', u: 'META', pnl: -860 })]} on={() => {}} />);
    expect(screen.getByTestId('board-first').textContent).toMatch(/META · close/);
    expect(screen.getByTestId('board-heads').textContent).toMatch(/Price against strikes/);
  });
});

describe('Decision Engine', () => {
  it('mounts the shared board behind a hide switch kept in the browser', () => {
    expect(BOARD_HIDDEN_KEY).toBe('sb.engine.boardHidden');
    expect(src).toMatch(/<OpenPositions key=\{boardKey\}[^>]*compact \/>/);
    expect(src).toMatch(/\{!boardHidden && \(/);
    expect(src).toMatch(/data-testid="engine-board-toggle"/);
    expect(src).not.toMatch(/data-testid="strip-open"/);
  });
});

// The page header's chips and the board's tiles are one header. (Dec 2026.)
import { act } from '@testing-library/react';
import { setHeaderFigures, tilesShown, headerFigures, _resetHeaderStore } from '../utils/headerStore';
import { TodayTile } from '../components/BoardHeaderTiles';

describe('header figures shared with the board tiles', () => {
  it('today and the loss cap come from the header store', () => {
    _resetHeaderStore();
    render(<TodayTile style={{}} capStyle={{}} bigStyle={{}} subStyle={{}} />);
    act(() => setHeaderFigures({ todayPnl: -250, maxDailyLoss: 1000, lossUsedPct: 25 }));
    expect(screen.getByTestId('board-tile-today').textContent).toMatch(/250/);
    expect(screen.getByTestId('board-losscap').textContent).toMatch(/loss cap 25% of .*1,000/);
    expect(headerFigures().todayPnl).toBe(-250);
  });
  it('the header hides its chips only while a board is on screen', () => {
    const hs = fs.readFileSync(path.resolve(__dirname, '../components/HeaderStrip.jsx'), 'utf8');
    expect(hs).toMatch(/tabsHere \|\| tilesOn \? \{ display: 'none' \}/);
    _resetHeaderStore();
    const off = tilesShown();
    expect(typeof off).toBe('function');
    off();
  });
});

describe('needs you, before a check-up', () => {
  it('does not say Nothing for positions with no verdict', () => {
    const r = { key: 9, r: {}, action: 'open', tone: 'grey', label: 'Open', underlying: 'AMD', strikes: [480], strategy: 'Calendar spread', qtyOpen: 1, qty: 1,
      is45: true, is0: false, banked: 0, posPnl: null, ticketPnl: null, risk: 500, shorts: [], events: [], account: '' };
    render(<PositionBoard rows={[r]} on={() => {}} />);
    expect(screen.getByTestId('board-unjudged').textContent).toMatch(/Not checked/);
  });
});
