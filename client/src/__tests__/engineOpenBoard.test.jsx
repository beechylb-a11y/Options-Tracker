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
