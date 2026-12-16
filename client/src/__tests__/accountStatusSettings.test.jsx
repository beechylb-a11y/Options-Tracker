/* Settings › account editor: the Status control (16 Dec 2026). Archived is refused
   while the account holds an open position; hidden and archived show on the card. */
import React from 'react';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';

const saveAccounts = vi.fn(() => Promise.resolve({ ok: true }));
let open = {};
vi.mock('../utils/api', () => ({ api: {
  saveAccounts: (...a) => saveAccounts(...a), getAccounts: () => Promise.reject(new Error('use the list saved')),
  getAccountOpenCounts: () => Promise.resolve(open),
} }));
import SettingsPage from '../pages/Settings';

const ACCTS = [
  { id: 'live-1', name: 'Live', startingBankroll: 40000, bankroll: 40000 },
  { id: 'mbt-1', name: 'MBT', startingBankroll: 3000, bankroll: 3000 },
  { id: 'old-1', name: 'Old one', startingBankroll: 3000, bankroll: 3000, status: 'archived' },
];
beforeEach(() => {
  open = {}; saveAccounts.mockClear();
  window.fetch = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({}), text: async () => '{}' }));
});
afterEach(() => { cleanup(); localStorage.clear(); });
const mount = (accounts = ACCTS) => render(<SettingsPage authenticated accounts={accounts} onAccountsChange={() => {}} userEmail="v@x" onLogin={() => {}} />);

describe('account status in Settings', () => {
  it('archived cards are marked and last, and get no risk row; the contents bar counts them apart', () => {
    mount();
    expect(screen.getByTestId('acct-status-old-1').textContent).toMatch(/archived · not in totals/);
    expect(screen.getByTestId('acct-card-old-1').getAttribute('data-status')).toBe('archived');
    const cards = [...document.querySelectorAll('[data-testid^="acct-card-"]')].map(c => c.getAttribute('data-testid'));
    expect(cards[cards.length - 1]).toBe('acct-card-old-1');
    expect(screen.queryByTestId('risk-preview-old-1')).toBeNull();
    expect(screen.getByTestId('risk-preview-live-1')).toBeTruthy();
    expect(screen.getByTestId('nav-accounts').textContent).toMatch(/2 · 1 archived/);
  });

  it('hiding an account saves status hidden', async () => {
    mount();
    fireEvent.click(screen.getByTestId('edit-mbt-1'));
    expect(screen.getByTestId('status-active').getAttribute('aria-checked')).toBe('true');
    fireEvent.click(screen.getByTestId('status-hidden'));
    expect(screen.getByTestId('status-help').textContent).toMatch(/not offered when you pick an account/);
    fireEvent.click(screen.getByTestId('panel-save'));
    await waitFor(() => expect(saveAccounts).toHaveBeenCalled());
    const saved = saveAccounts.mock.calls[0][0];
    expect(saved.find(a => a.id === 'mbt-1').status).toBe('hidden');
    expect(saved.find(a => a.id === 'old-1').status).toBe('archived');   // untouched
  });

  it('archiving is blocked while the account has open positions', async () => {
    open = { 'live-1': 2 };
    mount();
    await waitFor(() => {});
    fireEvent.click(screen.getByTestId('edit-live-1'));
    await waitFor(() => expect(screen.getByTestId('archive-block').textContent).toMatch(/Live has 2 open positions\. Close them before archiving/));
    expect(screen.getByTestId('status-archived').disabled).toBe(true);
    fireEvent.click(screen.getByTestId('status-archived'));
    fireEvent.click(screen.getByTestId('panel-save'));
    await waitFor(() => expect(saveAccounts).toHaveBeenCalled());
    expect(saveAccounts.mock.calls[0][0].find(a => a.id === 'live-1').status).toBe('active');
  });

  it('with nothing open it archives, and an archived account can be brought back', async () => {
    mount();
    fireEvent.click(screen.getByTestId('edit-mbt-1'));
    expect(screen.getByTestId('status-archived').disabled).toBe(false);
    fireEvent.click(screen.getByTestId('status-archived'));
    fireEvent.click(screen.getByTestId('panel-save'));
    await waitFor(() => expect(saveAccounts).toHaveBeenCalledTimes(1));
    expect(saveAccounts.mock.calls[0][0].find(a => a.id === 'mbt-1').status).toBe('archived');
    cleanup(); saveAccounts.mockClear();
    mount();
    fireEvent.click(screen.getByTestId('edit-old-1'));
    fireEvent.click(screen.getByTestId('status-active'));
    fireEvent.click(screen.getByTestId('panel-save'));
    await waitFor(() => expect(saveAccounts).toHaveBeenCalledTimes(1));
    expect(saveAccounts.mock.calls[0][0].find(a => a.id === 'old-1').status).toBe('active');
  });
});
