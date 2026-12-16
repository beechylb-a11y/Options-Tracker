// The Decision Engine shows the same open board as Dashboard › Open, and it can be
// put away. (Dec 2026.)
import React from 'react';
import { describe, it, expect, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import fs from 'node:fs';
import path from 'node:path';
import PositionBoard, { pxLabel } from '../components/PositionBoard';
import { BOARD_HIDDEN_KEY } from '../pages/DecisionEngine';

afterEach(cleanup);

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

// The summary tiles are the page header's; the board hands it the figures. (Dec 2026.)
import { act } from '@testing-library/react';
import { setBoardSummary, boardShown, boardSummary, _resetHeaderStore } from '../utils/headerStore';
import HeaderTiles from '../components/HeaderTiles';

const brow = (o) => ({ key: o.key, r: {}, action: o.action, tone: o.tone || 'amber', label: o.label, underlying: o.u, strikes: [640, 670], strategy: 'Credit spread',
  qtyOpen: 1, qty: 1, is45: true, is0: false, banked: 0, posPnl: o.pnl, ticketPnl: o.pnl, risk: 500, shorts: [], events: [], account: '' });

describe('header tiles', () => {
  it('the board publishes its summary and the header shows it', () => {
    _resetHeaderStore();
    render(<><HeaderTiles authenticated todayPnl={-250} maxDailyLoss={1000} lossUsedPct={25} openCount={2} working={1} />
      <PositionBoard rows={[brow({ key: 1, action: 'hold', label: 'Hold', u: 'AMD', pnl: -10 }), brow({ key: 2, action: 'close', label: 'Close', tone: 'red', u: 'META', pnl: -860 })]} on={() => {}} cap={4000} /></>);
    expect(boardSummary().live).toBe(true);
    expect(screen.getByTestId('hdr-open-pnl').textContent).toMatch(/870/);
    expect(screen.getByTestId('hdr-risk').textContent).toMatch(/\$1,000.*25% of \$4,000/);
    expect(screen.getByTestId('hdr-needs').textContent).toMatch(/META · close/);
    expect(screen.getByTestId('hdr-pnl').textContent).toMatch(/250/);
    expect(screen.getByTestId('hdr-losscap').textContent).toMatch(/loss cap 25%/);
    expect(screen.getByTestId('hdr-open-count').textContent).toBe('2 open');
  });
  it('says so when no board has reported, and when the summary is no longer live', () => {
    _resetHeaderStore();
    render(<HeaderTiles authenticated openCount={3} />);
    expect(screen.getByTestId('hdr-needs').textContent).toMatch(/Not checked/);
    expect(screen.getByTestId('hdr-open-pnl').textContent).toBe('—');
    const off = boardShown();
    act(() => setBoardSummary({ rows: 1, held: 1, working: 0, priced: 1, pnl: 40, risk: 300, cap: null, act: 0, first: null, second: null, unjudged: 0, checking: false }));
    expect(screen.getByTestId('hdr-needs').textContent).toMatch(/Nothing/);
    act(() => off());
    expect(screen.getByTestId('hdr-needs').textContent).toMatch(/as of \d\d:\d\d/);
  });
  it('a position with no verdict is not "inside its plan"', () => {
    _resetHeaderStore();
    render(<><HeaderTiles authenticated openCount={1} /><PositionBoard rows={[brow({ key: 9, action: 'open', label: 'Open', tone: 'grey', u: 'AMD', pnl: null })]} on={() => {}} /></>);
    expect(screen.getByTestId('hdr-needs').textContent).toMatch(/Not checked.*1 of 1 without a live verdict/);
  });
});
