/* Check-up card direction B (Dec 2026): four tiles over Story / Risk / Payoff / Orders. SPX 7460/7625 after its 2 Dec roll. */
import React from 'react';
import { render, screen, fireEvent, cleanup, within } from '@testing-library/react';
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { CheckupCard } from '../components/Checkup45';
import { liveStore } from '../live/liveStore';
import { setAccountsList } from '../utils/accountColors';

const link = { ref: 76, strikes: '7460 / 7625', entry: 51.6, closePx: 68.6, entryYmd: '20261124', rollYmd: '20261202', closeYmd: '20261203', expiry: '20270108', realised: -1702.6, net: 4.5, qty: 1, found: true };
const chain = { links: [link], banked: -1702.6, rolls: 1, startYmd: '20261124', basis: 56.1 };
const metrics = {
  pnl$: 1625, plan$: 229, target$: 3655, stop$: -7310, stopPrice: 146.2, stopPct: 100, targetLabel: '50% of max profit', ncd: 73.1, isCredit: true,
  pace: 'ahead', nearExp: '20270115', closeDte: 21, daysToClose: 20, dte: 41, daysHeld: 4, planDays: 22, entryYmd: '20261202', ivChange: 2.1,
  planCurve: [{ day: 0, pnl$: 0 }, { day: 22, pnl$: 1693 }], events: [],
  attribution: { time: 229, price: 2193, vol: -619, other: -178 },
  shorts: [{ strike: 7460, right: 'C', absDelta: 0.38, tested: true, cushion: 162.9, cushionSd: 0.5 }],
};
const review = { action: 'roll-out', tone: 'amber', headline: 'Tested at 7460C — roll out in time',
  reasons: ['The short 7460C is tested (38Δ) with 39 days left.'], steps: ['Roll the spread to the next ~45-DTE expiry at the same strikes, only for a net credit.'],
  warnings: ['IV up 2.1 pts since entry — hurting a short-vega position.'], rule: { why: '50% of max profit; roll out for a credit if tested', target: 50 }, metrics };
const row = { t: { underlying: 'SPX', strikes: '7460 / 7625', strategy: 'Credit spread', qtyOpen: 1, notes: '', chain }, review, legs: null, spot: 7297.07 };

describe('check-up card B', () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => cleanup());

  it('header reason, four tiles, Story open by default', () => {
    render(<CheckupCard row={row} />);
    expect(screen.getByTestId('checkup-reason').textContent).toMatch(/38Δ/);
    expect(screen.getByTestId('checkup-reason').textContent).not.toMatch(/days left/);
    expect(screen.getByTestId('kpi-position').textContent).toMatch(/Position−\$78ahead of plan/);
    expect(screen.getByTestId('kpi-spread').textContent).toMatch(/\+\$1,62573\.10 → 56\.85/);
    expect(screen.getByTestId('kpi-banked').textContent).toMatch(/−\$1,7038 Jan, 51\.60 → 68\.60/);
    expect(screen.getByTestId('kpi-manage').textContent).toMatch(/25 Dec20 days · 163 pts cushion/);
    expect(screen.getByTestId('checkup-panel-story').style.display).not.toBe('none');
    expect(screen.getByTestId('story-steps').textContent).toMatch(/Sold 8 Jan[\s\S]*51\.60 cr[\s\S]*2 Dec · roll 4\.50 cr[\s\S]*Closed 8 Jan[\s\S]*68\.60 db[\s\S]*−\$1,703[\s\S]*Sold 15 Jan[\s\S]*73\.10 cr[\s\S]*Worth[\s\S]*56\.85[\s\S]*\+\$1,625/);
    expect(screen.getByTestId('story-totals').textContent).toMatch(/Net credit after rolls and fees 56\.07[\s\S]*cost to close 56\.85[\s\S]*−\$78/);
    expect(screen.getByTestId('story-moved').textContent).toMatch(/Price[\s\S]*\+\$2,193[\s\S]*Time[\s\S]*\+\$229[\s\S]*IV[\s\S]*−\$619[\s\S]*Not explained[\s\S]*−\$178/);
  });

  it('Risk: one stop and one target (the position’s), today’s plan only', () => {
    render(<CheckupCard row={row} />);
    fireEvent.click(screen.getByTestId('checkup-tab-risk'));
    const risk = screen.getByTestId('checkup-panel-risk');
    expect(risk.style.display).not.toBe('none');
    expect(risk.textContent.match(/−\$9,013/g)).toHaveLength(1);
    expect(risk.textContent.match(/\+\$1,952/g)).toHaveLength(1);
    expect(risk.textContent.match(/−\$1,474/g)).toHaveLength(1);
    expect(screen.getByTestId('checkup-card').textContent).not.toMatch(/−\$10\b/);
    expect(screen.getByTestId('checkup-card').textContent).not.toMatch(/of 22 days|Day 4 of/);
  });

  it('the chosen tab’s text is a fixed dark colour (Vision turns --c-0d1117 into a see-through wash)', () => {
    render(<CheckupCard row={row} />);
    expect(screen.getByTestId('checkup-tab-story').style.color).toBe('rgb(13, 17, 23)');
  });
  it('remembers the tab', () => {
    const { unmount } = render(<CheckupCard row={row} />);
    fireEvent.click(screen.getByTestId('checkup-tab-payoff'));
    unmount();
    render(<CheckupCard row={row} />);
    expect(screen.getByTestId('checkup-panel-payoff').style.display).not.toBe('none');
    expect(screen.getByTestId('checkup-panel-story').style.display).toBe('none');
  });

  it('never rolled: a Max profit tile, no Banked', () => {
    render(<CheckupCard row={{ ...row, t: { ...row.t, chain: null, entry: { maxProfit: 7310 } } }} />);
    expect(screen.queryByTestId('kpi-banked')).toBeNull();
    expect(screen.getByTestId('kpi-maxProfit').textContent).toMatch(/\$7,310/);
  });

  it('no live marks (the engine returns metrics: {}): the ticket’s own entry, credit kept, dashes, never NaN', () => {
    render(<CheckupCard row={{ ...row, t: { ...row.t, entry: { ncd: 73.1 }, notes: 'Legs: -1 7460C 20270115 / +1 7625C 20270115' }, review: { ...review, action: 'unknown', metrics: {} } }} />);
    expect(screen.getByTestId('story-steps').textContent).toMatch(/Sold 15 Jan[\s\S]*73\.10 cr/);
    expect(screen.getByTestId('story-totals').textContent).toMatch(/Net credit/);
    expect(screen.getByTestId('story-totals').textContent).not.toMatch(/Debit/);
    expect(screen.getByTestId('kpi-position').textContent).toMatch(/—/);
    expect(screen.getByTestId('checkup-card').textContent).not.toMatch(/NaN/);
  });
  it('Orders tab: the old 8 Jan target to cancel, counted on the tab', () => {
    setAccountsList([{ id: 'p1', name: 'PaperTrade' }]);
    liveStore.applySnapshot({ seq: 1, status: { connected: true, clientId: 99 }, session: { accounts: ['DUQ739754'] }, quotes: {},
      positions: [{ account: 'DUQ739754', key: 'SPX 20270115 7460 C', qty: -1 }, { account: 'DUQ739754', key: 'SPX 20270115 7625 C', qty: 1 }],
      orders: [{ orderId: 30, symbol: 'SPX', account: 'DUQ739754', clientId: 99, status: 'Submitted', action: 'BUY', totalQty: 1, lmtPrice: 25.8, ref: 'SB T76 SPX 7460/7625 0108',
        legs: [{ key: 'SPX 20270108 7460 C', qty: 1 }, { key: 'SPX 20270108 7625 C', qty: -1 }] }] });
    const r = { ...row, legs: [{ strike: 7460, right: 'C', qty: -1, expiry: '20270115' }, { strike: 7625, right: 'C', qty: 1, expiry: '20270115' }], openRow: { ticketRef: 83, account: 'p1' } };
    render(<CheckupCard row={r} />);
    expect(screen.getByTestId('checkup-tab-orders').textContent).toBe('Orders · 1 to fix');
    const orders = screen.getByTestId('checkup-panel-orders');
    expect(within(orders).getAllByTestId('order-status').map(e => e.textContent).join('|')).toMatch(/no target in TWS\|legs not held/);
    expect(within(orders).getByTestId('order-cancel')).toBeTruthy();
    cleanup();
    // the same stray seen from a card in another account is not this card's to fix
    setAccountsList([{ id: 'p1', name: 'PaperTrade' }, { id: 'a2', twsAccount: 'U555' }]);
    liveStore.applySnapshot({ ...liveStore.getState(), session: { accounts: ['DUQ739754', 'U555'] } });
    render(<CheckupCard row={{ ...r, openRow: { ticketRef: 90, account: 'a2' } }} />);
    expect(screen.getByTestId('checkup-tab-orders').textContent).toBe('Orders');
  });
});
