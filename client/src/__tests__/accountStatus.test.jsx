/* Account status (16 Dec 2026): active / hidden / archived.
   hidden   counted everywhere, not offered where an account is picked to trade or log into.
   archived not pickable, out of All accounts totals and analytics, its trades behind
            "Show archived" on Trades; blocked while the account holds an open position. */
import React from 'react';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { describe, it, expect, afterEach, vi } from 'vitest';

const h = vi.hoisted(() => ({ api: {} }));
vi.mock('../utils/api', () => ({ api: h.api }));
vi.mock('../components/OpenPositions', () => ({ default: () => null }));

import { statusOf, pickableAccounts, liveAccounts, isArchivedId, archiveBlock } from '../utils/accountStatus';
import { isAggExcluded, isPaperAccount, mergeClosedTrades, filterTracker } from '../utils/stats';
import { battingByAccount } from '../utils/batting';
import { matchAccount } from '../utils/capital';
import { storyTrades } from '../utils/tradeStory';
import { setAccountsList } from '../utils/accountColors';
import { openCounts, archiveBlocks, archivedIds } from '../../../server/accountStatus.js';
import Trades from '../pages/Trades';

afterEach(() => { cleanup(); setAccountsList([]); });

const ACCTS = [
  { id: 'live-1', name: 'Live' },
  { id: 'hid-1', name: 'Hidden one', status: 'hidden' },
  { id: 'old-1', name: 'Old one', status: 'archived', twsAccount: 'U111' },
  { id: 'papertrade-1', name: 'PaperTrade' },
];
let n = 0;
const dec = (account, pnl, date = '2026-12-01') => ({ Status: 'Closed', 'Actual P&L': String(pnl), Account: account, Timestamp: date + 'T15:00:00Z', 'Close Date': date, _rowIndex: ++n, Strategy: 'X - Put spread - 1 contract' });
const row = (account, pnl, status = 'Closed', und = 'SPY') => ({ 'Order #': 'O' + (++n), 'Entry Date': '2026-12-01', 'Close Date': '2026-12-02', Underlying: und, 'Strategy (OIC)': 'Put spread', Qty: 1, 'Net Credit ($)': '100', 'Total P&L ($)': String(pnl), 'W / L': pnl >= 0 ? 'Win' : 'Loss', Status: status, Account: account });

describe('the three states', () => {
  it('no status is active; an unknown one is active', () => {
    expect(ACCTS.map(statusOf)).toEqual(['active', 'hidden', 'archived', 'active']);
    expect(statusOf({ status: 'gone' })).toBe('active');
  });
  it('only active accounts are offered in pickers; hidden ones still take part in views', () => {
    expect(pickableAccounts(ACCTS).map(a => a.id)).toEqual(['live-1', 'papertrade-1']);
    expect(liveAccounts(ACCTS).map(a => a.id)).toEqual(['live-1', 'hid-1', 'papertrade-1']);
  });
});

describe('All accounts totals', () => {
  it('leave archived out, keep hidden in, and paper stays out as before', () => {
    expect(['live-1', 'hid-1', 'old-1', 'papertrade-1'].map(id => isAggExcluded(id, ACCTS))).toEqual([false, false, true, true]);
    expect(isPaperAccount('old-1', ACCTS)).toBe(false);   // archived is not relabelled as paper
    const decisions = [dec('live-1', 100), dec('hid-1', 50), dec('old-1', 1000), dec('papertrade-1', 7)];
    const all = mergeClosedTrades([], decisions, 'all', ACCTS);
    expect(all.map(t => t.Account).sort()).toEqual(['hid-1', 'live-1']);
    expect(filterTracker([row('old-1', 5), row('hid-1', 5)], 'all', ACCTS).map(t => t.Account)).toEqual(['hid-1']);
  });
  it('callers that pass no list read the app’s shared one', () => {
    expect(isArchivedId('old-1')).toBe(false);
    setAccountsList(ACCTS);
    expect(isArchivedId('old-1')).toBe(true);
    expect(isAggExcluded('old-1')).toBe(true);
  });
  it('the batting dial has a ring for hidden, none for archived', () => {
    const decisions = [dec('live-1', 100), dec('hid-1', 50), dec('old-1', 1000)];
    const b = battingByAccount({ tracker: [], decisions, accounts: ACCTS, todayISO: '2026-12-16', days: 90 });
    expect(b.rows.map(r => r.id)).toEqual(['live-1', 'hid-1', 'papertrade-1']);
    expect(b.overall.total).toBe(2);
  });
  it('the trade story drops archived closes from all accounts', () => {
    const log = [{ Status: 'Closed', Account: 'old-1', 'Realised P&L': '10', 'Ticket Ref': '1' }, { Status: 'Closed', Account: 'hid-1', 'Realised P&L': '20', 'Ticket Ref': '2' }];
    expect(storyTrades(log, 'all', ACCTS).map(t => t.account)).toEqual(['hid-1']);
  });
  it('a TWS account is never matched to an archived account', () => {
    expect(matchAccount('U111', ACCTS)).toBe(null);
    expect(matchAccount('U111', ACCTS.map(a => ({ ...a, status: 'active' }))).id).toBe('old-1');
  });
});

describe('archiving is blocked while a position is open', () => {
  it('the reason names the count', () => {
    expect(archiveBlock({ name: 'Live' }, 0)).toBe('');
    expect(archiveBlock({ name: 'Live' }, 1)).toMatch(/Live has 1 open position\. Close it before archiving/);
    expect(archiveBlock({ name: 'Live' }, 3)).toMatch(/3 open positions\. Close them/);
  });
  it('server: open tickets and open imported rows are counted per account', () => {
    const tracker = [['Order #', 'Status', 'Account'], ['A1', 'Open', 'live-1'], ['A2', 'Closed', 'live-1'], ['TICKET-9', 'Open', 'live-1'], ['A3', 'Open', 'hid-1']];
    expect(openCounts([{ account: 'live-1' }, { account: '' }], tracker)).toEqual({ 'live-1': 2, 'hid-1': 1 });
  });
  it('server: a save that newly archives an account with open positions is refused; one already archived passes', () => {
    const next = ACCTS.map(a => (a.id === 'live-1' || a.id === 'hid-1' ? { ...a, status: 'archived' } : a));
    expect(archiveBlocks(ACCTS, next, { 'live-1': 2, 'old-1': 4 })).toEqual([{ id: 'live-1', name: 'Live', open: 2 }]);
    expect(archiveBlocks(ACCTS, next, {})).toEqual([]);
    expect([...archivedIds(next)].sort()).toEqual(['hid-1', 'live-1', 'old-1']);
  });
});

describe('Trades page', () => {
  const mount = async (accounts = ACCTS) => {
    localStorage.setItem('ot_trades_view', 'table');
    Object.assign(h.api, {
      getTracker: async () => [row('live-1', 10, 'Closed', 'AAA'), row('hid-1', 20, 'Closed', 'BBB'), row('old-1', 30, 'Closed', 'CCC')],
      getTrades: async () => [], getUncategorised: async () => [], getTradeLog: async () => [], getDecisions: async () => [], getCloses: async () => [],
      getOpenPositions: async () => [], getConfig: async () => ({}),
    });
    const r = render(<Trades authenticated account="all" accounts={accounts} />);
    await waitFor(() => expect(screen.queryByText('AAA')).toBeTruthy());
    return r;
  };
  it('hides an archived account’s trades until Show archived is switched on', async () => {
    await mount();
    expect(screen.queryByText('BBB')).toBeTruthy();
    expect(screen.queryByText('CCC')).toBeNull();
    fireEvent.click(screen.getByTestId('show-archived').querySelector('input'));
    expect(screen.queryByText('CCC')).toBeTruthy();
  });
  it('shows no switch when nothing is archived, and uploads only offer active accounts', async () => {
    await mount(ACCTS.filter(a => a.status !== 'archived'));
    expect(screen.queryByTestId('show-archived')).toBeNull();
    const upload = screen.getByTitle('Account for uploaded trades');
    expect([...upload.querySelectorAll('option')].map(o => o.textContent)).toEqual(['Live', 'PaperTrade']);
  });
});
