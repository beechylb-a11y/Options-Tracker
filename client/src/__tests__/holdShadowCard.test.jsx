import React from 'react';
import { render, screen, cleanup } from '@testing-library/react';
import { describe, it, expect, afterEach } from 'vitest';
import HoldShadowCard, { holdRead, MIN_HITS } from '../components/HoldShadowCard';

const spx = { ticket_ref: 83, underlying: 'SPX', strategy: 'Credit spread', legs: [{ qty: -1, strike: 7460, right: 'C' }, { qty: 1, strike: 7625, right: 'C' }],
  expiry: '20270115', closed_at: '20261209', realised_pnl: '3650.49', close_reason: 'target', contracts: 1, done: false,
  outcome: { ext: { pnl: 5480, at: 202612150945, reason: '75% target' }, d21: null, exp: null, worst: { pnl: 3900, at: 202612110945 },
    now: { pnl: 6100, at: 202612180945 }, late: true, firstMark: 202612110945 } };
const doneRow = (ref, actual, ext, d21, exp) => ({ ticket_ref: ref, underlying: 'SPY', strategy: 'Iron Condor - Normal', legs: [], expiry: '20261120',
  closed_at: '20261101', realised_pnl: actual, close_reason: 'target', done: true,
  outcome: { actual, ext: { pnl: ext }, d21: { pnl: d21 }, exp: { pnl: exp }, worst: { pnl: -50 } } });

describe('After the target card', () => {
  afterEach(() => cleanup());
  it('shows a ticket still being priced, with what Extended would have closed at', () => {
    render(<HoldShadowCard rows={[spx]} />);
    const row = screen.getByTestId('hold-83');
    expect(row.textContent).toMatch(/SPX 7460\/7625/);
    expect(row.textContent).toMatch(/9 Dec at target/);
    expect(row.textContent).toMatch(/\+\$3,650/);
    expect(row.textContent).toMatch(/\+\$5,480/);
    expect(row.textContent).toMatch(/open \+\$6,100/);
    expect(row.textContent).toMatch(/priced from 11 Dec/);
    expect(screen.getByTestId('hold-read').textContent).toMatch(/1 being priced — nothing finished yet/);
  });
  it('sums finished target hits and says it is too early under 30', () => {
    render(<HoldShadowCard rows={[doneRow(1, 100, 150, 120, -300), doneRow(2, 200, 180, 260, 300)]} />);
    expect(screen.getByTestId('hold-summary').textContent).toMatch(/\+\$300.*\+\$330.*1 better.*\+\$380.*2 better.*\+\$0.*1 better/);
    expect(screen.getByTestId('hold-read').textContent).toMatch(new RegExp(`2 of ${MIN_HITS} target hits finished — too few to change the rule. So far letting them run to the next target would have made \\+\\$30 more`));
  });
  it('reads a full sample both ways', () => {
    expect(holdRead({ n: 30, watching: 0, actual: 1000, ext: 900, extBetter: 9 }).text).toMatch(/closing at the target made \+\$100 more/);
    expect(holdRead({ n: 30, watching: 0, actual: 1000, ext: 1400, extBetter: 18 }).tone).toBe('amber');
  });
});
