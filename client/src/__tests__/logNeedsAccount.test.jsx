/* Log trade with no account picked (Dec 2026). The header defaults to "All accounts";
   the Log button stayed green and only raised a toast that was easy to miss, so at
   02:46 in the entry window the button looked broken. With no account it now says so
   on the button and offers the account picker beside it. */
import React from 'react';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import EnginePanel from '../components/EnginePanel';

const i45 = { underlying: 'QQQ', price: '758', ivr: '35', iv: '20', hv: '16', vix: '17', ivFront: '19', ivBack: '21', skew: '3',
  dte: '44', pop: '99', win: '603', risk: '1000', netCreditDebit: '5.81', theta: '12', vega: '-30', delta: '-2',
  bankroll: 25000, startBR: 25000, maxLoss: 6000, maxOpen: 9000 };
const accounts = [{ id: 'a1', name: 'Paper' }, { id: 'a2', name: 'Live' }];
const mount = (props) => render(<EnginePanel mode="45dte" onLogTrade={() => Promise.resolve(true)}
  strategyHistory={{}} toast={() => {}} initialState={{ i45, overrideStrat: 'Iron Condor - Normal' }} {...props} />);

describe('Log trade needs an account', () => {
  afterEach(() => cleanup());
  it('with no account the button says so and is disabled', () => {
    mount({ accountConfig: {}, accounts });
    const b = screen.getByTestId('log-trade');
    expect(b.disabled).toBe(true);
    expect(b.textContent).toMatch(/Pick an account first/);
  });
  it('offers the accounts beside it, and picking one calls back', () => {
    const onPick = vi.fn();
    mount({ accountConfig: {}, accounts, onPickAccount: onPick });
    const sel = screen.getByTestId('log-pick-account');
    expect([...sel.querySelectorAll('option')].map(o => o.textContent)).toEqual(expect.arrayContaining(['Paper', 'Live']));
    fireEvent.change(sel, { target: { value: 'a2' } });
    expect(onPick).toHaveBeenCalledWith('a2');
  });
  it('with an account picked the button is the normal Log trade', () => {
    mount({ accountConfig: { id: 'a1', bankroll: 25000 }, accounts });
    const b = screen.getByTestId('log-trade');
    expect(b.disabled).toBe(false);
    expect(b.textContent).toBe('Log trade');
    expect(screen.queryByTestId('log-pick-account')).toBeNull();
  });
});
