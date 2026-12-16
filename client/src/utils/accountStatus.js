// ── Account status (Dec 2026) ──
//
// Every account carries one of three states, stored on it as `status` in the accounts
// JSON (no status = active):
//   active    normal.
//   hidden    counted everywhere in the data, but not offered where an account is
//             picked to trade or log into (header picker, log-trade picker, uploads).
//   archived  kept, not deleted. Not pickable, and left out of "All accounts" totals
//             and analytics. Its trades show only behind "Show archived" on Trades.
//             An account with an open position cannot be archived.
import { getAccountsList } from './accountColors';

export const ACCOUNT_STATUSES = ['active', 'hidden', 'archived'];
export const STATUS_LABEL = { active: 'Active', hidden: 'Hidden', archived: 'Archived' };
export const STATUS_HELP = {
  active: 'Normal: counted everywhere and offered in every account picker.',
  hidden: 'Counted everywhere in the data, but not offered when you pick an account to trade or log into.',
  archived: 'Kept, not deleted. Not selectable, and left out of All accounts totals and analytics. Its trades stay behind "Show archived" on Trades.',
};

export const statusOf = a => (a && ACCOUNT_STATUSES.includes(a.status) ? a.status : 'active');
const listOf = accounts => (Array.isArray(accounts) && accounts.length ? accounts : getAccountsList());

/** Is this account id archived? */
export function isArchivedId(id, accounts) {
  if (!id) return false;
  return listOf(accounts).some(a => a.id === id && statusOf(a) === 'archived');
}
/** Accounts offered where one is picked to trade or log into: active ones only. */
export const pickableAccounts = accounts => (accounts || []).filter(a => statusOf(a) === 'active');
/** Accounts that take part in the app's views: everything but archived. */
export const liveAccounts = accounts => (accounts || []).filter(a => statusOf(a) !== 'archived');
export const archivedAccounts = accounts => (accounts || []).filter(a => statusOf(a) === 'archived');

/** Why an account cannot be archived, or '' when it can. `open` = its open position count. */
export function archiveBlock(a, open) {
  const n = Number(open) || 0;
  if (n <= 0) return '';
  return `${a && a.name ? a.name : 'This account'} has ${n} open position${n === 1 ? '' : 's'}. Close ${n === 1 ? 'it' : 'them'} before archiving.`;
}
