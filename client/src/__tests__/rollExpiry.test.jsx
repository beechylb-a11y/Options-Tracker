/* Where to roll out to (Dec 2026): the Roll tab offers the two listed monthlies nearest
   ~45 DTE after the expiry held, prices the whole roll to each from TWS at the strikes
   in the legs box, and puts the chosen date in the expiry box. The case: SPX 7460/7625
   bear call spread, 8 Jan 27, entry 51.60 cr, on 30 Nov 26. */
import React from 'react';
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { render, screen, cleanup, waitFor, fireEvent, within } from '@testing-library/react';
import { rollExpiryChoices, isMonthly, breakEvens, daysBetween, isoOf } from '../engine/rollExpiry';
import RollExpiryChooser, { priceChoice } from '../components/RollExpiryChooser';

afterEach(cleanup);
const TODAY = '20261130';
// SPXW lists dailies; only some are monthly.
const EXP = ['20261201', '20261218', '20261231', '20270108', '20270114', '20270115', '20270122', '20270129', '20270219', '20270319', '20270331'];

describe('which expiries', () => {
  it('third Fridays are monthly; the Thursday only when its Friday is a holiday', () => {
    expect(isMonthly('20270115')).toBe(true);
    expect(isMonthly('20270108')).toBe(false);
    expect(isMonthly('20270219')).toBe(true);
    expect(isMonthly('2026-12-18')).toBe(true);
    expect(isMonthly('20260618')).toBe(true);        // Thu 18 Jun 2026: the third Friday is Juneteenth
  });
  it('the two monthlies after the held expiry nearest 45 days', () => {
    const c = rollExpiryChoices({ expirations: EXP, currentExpiry: '20270108', today: TODAY });
    expect(c.map(x => x.expiry)).toEqual(['20270115', '20270219']);
    expect(c[0]).toMatchObject({ dte: 46, monthly: true, extraDays: 7 });
    expect(c[1]).toMatchObject({ dte: 81, extraDays: 42 });
  });
  it('a Thursday listed beside its Friday counts once; weeklies fill in when monthlies run out', () => {
    expect(rollExpiryChoices({ expirations: ['20270114', '20270115'], currentExpiry: '20270108', today: TODAY, n: 2 }).map(x => x.expiry))
      .toEqual(['20270114', '20270115']);
    expect(rollExpiryChoices({ expirations: ['20270122', '20270129'], currentExpiry: '20270108', today: TODAY }).map(x => x.monthly)).toEqual([false, false]);
    expect(rollExpiryChoices({ expirations: EXP, currentExpiry: '20270319', today: TODAY }).map(x => x.expiry)).toEqual(['20270331']);
  });
  it('helpers: days, iso, break-evens of the spread after the roll', () => {
    expect(daysBetween('20261130', '20270115')).toBe(46);
    expect(isoOf('20270115')).toBe('2027-01-15');
    const bear = [{ strike: 7460, right: 'C', qty: -1 }, { strike: 7625, right: 'C', qty: 1 }];
    expect(breakEvens(bear, 55.6)).toEqual([7515.6]);
    const condor = [{ strike: 6600, right: 'P', qty: 1 }, { strike: 6700, right: 'P', qty: -1 }, { strike: 7000, right: 'C', qty: -1 }, { strike: 7100, right: 'C', qty: 1 }];
    expect(breakEvens(condor, 20)).toEqual([6680, 7020]);
    expect(breakEvens([], 1)).toEqual([]);
  });
});

// A fake bridge: chain, listed strikes, and quotes by strike + expiry.
const Q = {
  '20270108:7460C': [40, 41], '20270108:7625C': [3, 3.4],
  '20270115:7460C': [44, 45], '20270115:7625C': [5, 5.4],
  '20270219:7460C': [60, 61], '20270219:7625C': [12, 12.6],
};
function fakeFetch({ listed = [7460, 7625] } = {}) {
  const calls = [];
  const f = async url => {
    calls.push(url);
    const u = new URL(url);
    let body;
    if (u.pathname === '/api/option-chain') body = { expirations: EXP };
    else if (u.pathname === '/api/listed-strikes') body = { calls: listed, puts: listed };
    else if (u.pathname === '/api/option-greeks') {
      const legs = JSON.parse(u.searchParams.get('legs'));
      body = { legs: legs.map(l => { const q = Q[`${l.expiry}:${l.strike}${l.right}`]; return { greeks: q ? { bid: q[0], ask: q[1] } : {} }; }) };
    } else body = { error: 'unknown' };
    return { text: async () => JSON.stringify(body) };
  };
  f.calls = calls;
  return f;
}
const LEGS = [{ strike: 7460, right: 'C', qty: -1, expiry: '20270108' }, { strike: 7625, right: 'C', qty: 1, expiry: '20270108' }];

describe('pricing a choice', () => {
  it('the roll to 15 Jan at the same strikes: 2.00 credit at mid, the spread after it', async () => {
    const r = await priceChoice({ fetchImpl: fakeFetch(), bridgeUrl: 'http://b', underlying: 'SPX', legs: LEGS, oldStrikes: [7460, 7625],
      strikes: ['7460', '7625'], choice: { expiry: '20270115' } });
    expect(r.price).toMatchObject({ complete: true, closeMid: -37.3, openMid: 39.3, mid: 2 });
    expect(r.price.natural).toBe(0.6);   // buy 41, sell 3; sell 44, buy 5.4
    expect(r.after).toEqual([{ strike: 7460, right: 'C', qty: -1 }, { strike: 7625, right: 'C', qty: 1 }]);
  });
  it('a strike not listed on that expiry is named, not priced', async () => {
    const r = await priceChoice({ fetchImpl: fakeFetch({ listed: [7450, 7625] }), bridgeUrl: 'http://b', underlying: 'SPX', legs: LEGS,
      oldStrikes: [7460, 7625], strikes: ['7460', '7625'], choice: { expiry: '20270115' } });
    expect(r.error).toBe('7460C not listed on 15 JAN 27');
    expect(r.price).toBeUndefined();
  });
});

describe('the chooser on the Roll tab', () => {
  beforeEach(() => { try { localStorage.setItem('bridgeUrl', 'http://b'); } catch (e) { /* jsdom */ } });
  it('shows both expiries with what each pays, the running credit and break-even; Use puts the date in the box', async () => {
    let picked = null;
    render(<RollExpiryChooser underlying="SPX" legs={LEGS} oldStrikes={[7460, 7625]} strikes={['7460', '7625']} isCredit basis={51.6}
      selected="" onPick={d => { picked = d; }} fetchImpl={fakeFetch()} today={TODAY} />);
    await waitFor(() => expect(screen.getAllByTestId('roll-expiry-row')).toHaveLength(2));
    await waitFor(() => expect(screen.getAllByTestId('roll-expiry-net')[1].textContent).toMatch(/10\.90 CREDIT/), { timeout: 3000 });
    const [jan, feb] = screen.getAllByTestId('roll-expiry-row');
    expect(jan.textContent).toMatch(/15 JAN 27/);
    expect(jan.textContent).toMatch(/46 days · 7 more than 08 JAN 27/);
    expect(jan.textContent).toMatch(/2\.00 CREDIT/);
    expect(jan.textContent).toMatch(/Running credit 53\.60 · break-even 7513\.60/);
    expect(feb.textContent).toMatch(/Running credit 62\.50 · break-even 7522\.50/);
    fireEvent.click(within(feb).getByTestId('roll-expiry-use'));
    expect(picked).toBe('2027-02-19');
  });
  it('a roll that costs a debit on a credit spread says close instead', async () => {
    Q['20270115:7460C'] = [36, 37];
    render(<RollExpiryChooser underlying="SPX" legs={LEGS} oldStrikes={[7460, 7625]} strikes={['7460', '7625']} isCredit basis={51.6}
      selected="2027-01-15" onPick={() => {}} fetchImpl={fakeFetch()} today={TODAY} />);
    await waitFor(() => expect(screen.getAllByTestId('roll-expiry-row')[0].textContent).toMatch(/DEBIT/), { timeout: 3000 });
    const jan = screen.getAllByTestId('roll-expiry-row')[0];
    expect(jan.textContent).toMatch(/Costs a debit.*Close instead/);
    expect(within(jan).getByTestId('roll-expiry-use').textContent).toBe('Chosen');
    Q['20270115:7460C'] = [44, 45];
  });
  it('no bridge or no legs → nothing drawn', () => {
    const { container } = render(<RollExpiryChooser underlying="SPX" legs={[]} oldStrikes={[]} strikes={[]} fetchImpl={fakeFetch()} today={TODAY} />);
    expect(container.innerHTML).toBe('');
  });
});
