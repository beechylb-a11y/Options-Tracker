// Account status (Dec 2026): active / hidden / archived, stored on the account as
// `status` (none = active). Mirrors client/src/utils/accountStatus.js.
//   hidden    counted everywhere, not offered in the app's account pickers.
//   archived  left out of "All accounts" totals; cannot be set while a position is open.

export const statusOf = a => (a && ['active', 'hidden', 'archived'].includes(a.status) ? a.status : 'active');
export const archivedIds = accounts => new Set((accounts || []).filter(a => statusOf(a) === 'archived').map(a => a.id));

/**
 * Open positions per account id: open engine tickets (`positions`, from
 * getOpenPositions) plus imported tracker rows still marked Open.
 */
export function openCounts(positions, trackerRows) {
  const out = {};
  const add = id => { if (id) out[id] = (out[id] || 0) + 1; };
  (positions || []).forEach(p => add(p.account));
  const rows = trackerRows || [];
  const h = rows[0] || [];
  const iStatus = h.indexOf('Status'), iAcct = h.indexOf('Account'), iOrder = h.indexOf('Order #');
  if (iStatus >= 0 && iAcct >= 0) {
    rows.slice(1).forEach(r => {
      if (String(r[iStatus] || '') !== 'Open') return;
      if (iOrder >= 0 && /^TICKET-\d+$/.test(String(r[iOrder] || '').trim())) return;   // an engine ticket, counted above
      add(r[iAcct]);
    });
  }
  return out;
}

/**
 * Accounts this save would newly archive while they hold an open position.
 * → [{ id, name, open }]; empty = the save may go ahead.
 */
export function archiveBlocks(prev, next, counts) {
  const was = new Map((prev || []).map(a => [a.id, statusOf(a)]));
  return (next || [])
    .filter(a => statusOf(a) === 'archived' && was.get(a.id) !== 'archived' && (counts[a.id] || 0) > 0)
    .map(a => ({ id: a.id, name: a.name || a.id, open: counts[a.id] }));
}

/**
 * The "leave archived out" fragment for a list query, or '' when there is nothing to
 * leave out. Pushes its parameter onto `args` and returns SQL that keeps a row with no
 * account. It lives here rather than in db.js so the client suite can test it: db.js
 * imports `pg`, which the client tests run without.
 */
export function excludeAccountsClause(args, excludeAccounts) {
  const ids = (excludeAccounts || []).filter(Boolean);
  if (!ids.length) return '';
  args.push(ids);
  return `(account is null or account <> all($${args.length}::text[]))`;
}
