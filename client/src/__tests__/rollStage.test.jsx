/* Staging a roll in TWS and the new target after it (Dec 2026). SPX 7460/7625 bear call, 8 Jan → 15 Jan. */
import React from 'react';
import { render, screen, cleanup, waitFor, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { buildRollOrder, rollStageBody, legsAfterRoll, newTargetAfterRoll } from '../engine/rollOrder';
import { twsAccountFor } from '../engine/orderMatch';

const OLD = [{ strike: 7460, right: 'C', qty: -1, expiry: '20270108' }, { strike: 7625, right: 'C', qty: 1, expiry: '20270108' }];
const order = buildRollOrder({ oldLegs: OLD, oldStrikes: [7460, 7625], newStrikes: ['7460', '7625'], newExpiry: '2027-01-15', lots: 1 });

describe('roll staging helpers', () => {
  it('the roll order becomes one stage body: per-lot legs on both expiries, credit at the limit', () => {
    const b = rollStageBody({ underlying: 'SPX', legs: order.legs, limit: 4.5, account: 'DU1', orderRef: 'SB T76 SPX 7460/7625 0115' });
    expect(b).toMatchObject({ kind: 'roll', underlying: 'SPX', lots: 1, side: 'credit', entry: 4.5, account: 'DU1', orderRef: 'SB T76 SPX 7460/7625 0115' });
    expect(b.legs).toEqual([
      { strike: 7460, right: 'C', qty: 1, expiry: '20270108' }, { strike: 7625, right: 'C', qty: -1, expiry: '20270108' },
      { strike: 7460, right: 'C', qty: -1, expiry: '20270115' }, { strike: 7625, right: 'C', qty: 1, expiry: '20270115' }]);
  });
  it('3 lots stage as ratio 1 × 3; a debit limit stages as a debit', () => {
    const o3 = buildRollOrder({ oldLegs: OLD, oldStrikes: [7460, 7625], newStrikes: ['7460', '7625'], newExpiry: '2027-01-15', lots: 3 });
    const b = rollStageBody({ underlying: 'SPX', legs: o3.legs, limit: -1.2 });
    expect(b).toMatchObject({ lots: 3, side: 'debit', entry: 1.2 });
    expect(b.legs.every(l => Math.abs(l.qty) === 1)).toBe(true);
  });
  it('more than 4 legs after netting: roll each side or key it by hand', () => {
    const condor = [...OLD, { strike: 6000, right: 'P', qty: 1, expiry: '20270108' }, { strike: 6100, right: 'P', qty: -1, expiry: '20270108' }];
    const o = buildRollOrder({ oldLegs: condor, oldStrikes: [6000, 6100, 7460, 7625], newStrikes: ['6000', '6100', '7460', '7625'], newExpiry: '2027-01-15', lots: 1 });
    expect(rollStageBody({ underlying: 'SPX', legs: o.legs, limit: 4.5 }).error).toBe('TWS combos take up to 4 legs — roll each side, or key it by hand');
  });
  it('the legs held after the roll, and the new 50% target', () => {
    expect(legsAfterRoll(OLD, [7460, 7625], ['7460', '7625'], '2027-01-15')).toEqual([
      { strike: 7460, right: 'C', qty: -1, expiry: '20270115' }, { strike: 7625, right: 'C', qty: 1, expiry: '20270115' }]);
    expect(newTargetAfterRoll({ isCredit: true, openPx: 73.1, strategy: 'Credit spread', tick: 0.05 })).toBe(36.55);
    expect(newTargetAfterRoll({ isCredit: false, openPx: 3, strategy: 'Calendar spread', tick: 0.01 })).toBeNull();
  });
  it('the TWS account of an app account', () => {
    expect(twsAccountFor('a1', [{ id: 'a1', twsAccount: 'U123' }], ['DU9', 'U123'])).toBe('U123');
    expect(twsAccountFor('p1', [{ id: 'p1', name: 'PaperTrade', paper: true }], ['DUQ739754'])).toBe('DUQ739754');
    expect(twsAccountFor('a1', [{ id: 'a1' }], ['U123'])).toBe('');
  });
});

const T76 = { _rowIndex: 76, Timestamp: '2026-11-24T16:00:00Z', Notes: 'Legs: -1 7460C 20270108 / +1 7625C 20270108' };
vi.mock('../utils/api', () => ({ api: { getDecisions: vi.fn(() => Promise.resolve([T76])), updateTicketNotes: vi.fn(() => Promise.resolve({ ok: true })) } }));
import { api } from '../utils/api';
import { setAccountsList } from '../utils/accountColors';
setAccountsList([{ id: 'p1', name: 'PaperTrade' }]);
import RollOrderPanel from '../components/RollOrderPanel';

describe('roll panel stages the roll', () => {
  let posts;
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date('2026-12-04T16:00:00Z'));
    localStorage.setItem('bridgeUrl', 'http://bridge');
    posts = [];
    const MID = { '7460C20270108': [68, 69], '7625C20270108': [0.3, 0.5], '7460C20270115': [72.5, 73.5], '7625C20270115': [0.4, 0.6] };
    global.fetch = vi.fn((url, init) => {
      const u = String(url);
      let body = {};
      if (init && init.method === 'POST') { posts.push({ url: u, body: JSON.parse(init.body) }); body = { ok: true, staged: true, transmitted: false, ids: [7], summary: ['ROLL SPX'] }; }
      else if (u.includes('/api/option-greeks')) {
        const ls = JSON.parse(new URL(u).searchParams.get('legs'));
        body = { legs: ls.map(l => { const m = MID[l.strike + l.right + l.expiry] || [1, 1.1]; return { ...l, greeks: { bid: m[0], ask: m[1] } }; }) };
      }
      return Promise.resolve({ ok: true, text: () => Promise.resolve(JSON.stringify(body)), json: () => Promise.resolve(body) });
    });
  });
  afterEach(() => { cleanup(); localStorage.clear(); vi.useRealTimers(); });

  it('no linked TWS account: the roll is not staged, and orders in other accounts are not listed', async () => {
    liveStore.applySnapshot({ seq: 1, status: { connected: true, clientId: 99 }, session: { accounts: ['U9'] }, quotes: {}, positions: [],
      orders: [{ orderId: 30, symbol: 'SPX', account: 'U9', clientId: 99, status: 'Submitted', action: 'BUY', totalQty: 1, lmtPrice: 25.8,
        legs: [{ key: 'SPX 20270108 7460 C', qty: 1 }, { key: 'SPX 20270108 7625 C', qty: -1 }] }] });
    const pos = { ticketRef: 76, timestamp: T76.Timestamp, underlying: 'SPX', legs: '7460 / 7625', strategy: 'Credit spread', qtyOpen: 1, isCredit: true, account: 'p1' };
    render(<RollOrderPanel pos={pos} roll={{ strikes: ['7460', '7625'], expiry: '2027-01-15' }} oldStrikes={[7460, 7625]} lots={1} tick={0.05} />);
    await waitFor(() => expect(screen.getByTestId('roll-limit').value).not.toBe(''), { timeout: 3000 });
    expect(screen.queryByTestId('roll-stage')).toBeNull();
    expect(screen.getByTestId('roll-stage-off').textContent).toMatch(/isn't linked to a TWS account/);
    expect(screen.queryByTestId('order-row')).toBeNull();
  });

  it('the old target in the ticket’s account is listed; cancelling it notes the ticket being rolled', async () => {
    liveStore.applySnapshot({ seq: 1, status: { connected: true, clientId: 99 }, session: { accounts: ['DUQ739754'] }, quotes: {}, positions: [],
      orders: [{ orderId: 30, symbol: 'SPX', account: 'DUQ739754', clientId: 99, status: 'Submitted', action: 'BUY', totalQty: 1, lmtPrice: 25.8,
        legs: [{ key: 'SPX 20270108 7460 C', qty: 1 }, { key: 'SPX 20270108 7625 C', qty: -1 }] }] });
    const pos = { ticketRef: 76, timestamp: T76.Timestamp, underlying: 'SPX', legs: '7460 / 7625', strategy: 'Credit spread', qtyOpen: 1, isCredit: true, account: 'p1' };
    render(<RollOrderPanel pos={pos} roll={{ strikes: ['7460', '7625'], expiry: '2027-01-15' }} oldStrikes={[7460, 7625]} lots={1} tick={0.05} />);
    await waitFor(() => expect(screen.getByTestId('order-row')).toBeTruthy(), { timeout: 3000 });
    fireEvent.click(screen.getByTestId('order-cancel'));
    fireEvent.click(screen.getByTestId('order-confirm'));
    await waitFor(() => expect(api.updateTicketNotes).toHaveBeenCalled());
    expect(api.updateTicketNotes.mock.calls[0][0]).toBe(76);
    expect(api.updateTicketNotes.mock.calls[0][1]).toMatch(/TWS order 30 cancelled/);
  });

  it('Stage roll in TWS posts the roll combo at the limit, untransmitted', async () => {
    liveStore.applySnapshot({ seq: 1, status: { connected: true, clientId: 99 }, session: { accounts: ['DUQ739754'] }, quotes: {}, positions: [], orders: [] });
    const pos = { ticketRef: 76, timestamp: T76.Timestamp, underlying: 'SPX', legs: '7460 / 7625', strategy: 'Credit spread', qtyOpen: 1, isCredit: true, account: 'p1' };
    render(<RollOrderPanel pos={pos} roll={{ strikes: ['7460', '7625'], expiry: '2027-01-15' }} oldStrikes={[7460, 7625]} lots={1} tick={0.05} />);
    await waitFor(() => expect(screen.getByTestId('roll-limit').value).not.toBe(''), { timeout: 3000 });
    fireEvent.change(screen.getByTestId('roll-limit'), { target: { value: '4.50' } });
    fireEvent.click(screen.getByTestId('roll-stage'));
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0].url).toBe('http://bridge/api/stage-order');
    expect(posts[0].body).toMatchObject({ kind: 'roll', side: 'credit', entry: 4.5, lots: 1, account: 'DUQ739754', orderRef: 'SB T76 SPX 7460/7625 0115' });
    expect(posts[0].body.legs.map(l => l.expiry)).toEqual(['20270108', '20270108', '20270115', '20270115']);
    await waitFor(() => expect(screen.getByTestId('roll-staged').textContent).toMatch(/transmit it in TWS/));
  });
});

import { newTargetBody } from '../engine/rollOrder';
import { StageTargetOffer } from '../components/OrderActions';
import { liveStore } from '../live/liveStore';

describe('after a roll is logged: stage the new target', () => {
  it('builds a GTC closing order on the new legs at the 50% target', () => {
    const b = newTargetBody({ underlying: 'SPX', oldLegs: OLD, oldStrikes: [7460, 7625], newStrikes: ['7460', '7625'], newExpiry: '2027-01-15',
      openFull: 73.1, strategy: 'Credit spread', lots: 1, tick: 0.05, account: 'DU1', ticketRef: 83 });
    expect(b).toMatchObject({ kind: 'target', underlying: 'SPX', lots: 1, side: 'credit', price: 36.55, entry: 73.1, tif: 'GTC', account: 'DU1', orderRef: 'SB T83 SPX 7460/7625 0115' });
    expect(b.legs).toEqual([{ strike: 7460, right: 'C', qty: -1, expiry: '20270115' }, { strike: 7625, right: 'C', qty: 1, expiry: '20270115' }]);
    expect(newTargetBody({ underlying: 'SPX', oldLegs: OLD, oldStrikes: [7460, 7625], newStrikes: ['7460', '7625'], newExpiry: '2027-01-15', openFull: -2, strategy: 'Calendar spread', lots: 1 })).toBeNull();
  });
  it('the offer posts the target when asked, and Done closes without sending', async () => {
    localStorage.setItem('bridgeUrl', 'http://bridge');
    const sent = [];
    global.fetch = vi.fn((url, init) => { sent.push({ url, body: JSON.parse(init.body) }); return Promise.resolve({ ok: true, json: () => Promise.resolve({ ok: true, staged: true, kind: 'target', ids: [9] }) }); });
    liveStore.applySnapshot({ seq: 1, status: { connected: true, clientId: 99 }, session: { accounts: ['DU1'] }, quotes: {}, positions: [], orders: [] });
    const body = { kind: 'target', underlying: 'SPX', lots: 1, side: 'credit', price: 36.55, entry: 73.1, tif: 'GTC', legs: [], account: 'DU1' };
    const onDone = vi.fn();
    render(<StageTargetOffer body={body} onDone={onDone} />);
    expect(screen.getByTestId('target-offer').textContent).toMatch(/BUY 1 @ 36\.55 GTC/);
    fireEvent.click(screen.getByTestId('target-stage'));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ url: 'http://bridge/api/stage-order', body: { kind: 'target', price: 36.55, tif: 'GTC' } });
    fireEvent.click(screen.getByTestId('target-done'));
    expect(onDone).toHaveBeenCalled();
    cleanup(); localStorage.clear();
  });
});
