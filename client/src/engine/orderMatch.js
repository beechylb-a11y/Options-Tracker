import { matchAccount } from '../utils/capital';
import { comboTick } from './ticks';
// TWS orders ↔ tickets (Dec 2026).
//
// A ticket's closing order is matched by LEGS and ACCOUNT, never by tag alone: a roll
// keeps the strikes and moves only the expiry, so the old target and the new one would
// share any strike-only tag. Order legs come from the bridge as the position change if
// the order fills (a closing order on a short call reads +1 there); ticket legs are the
// position held per lot (short −1). A closing order's legs are the ticket's, negated.

const DONE = /^(Filled|Cancelled|ApiCancelled)$/;
const live = o => o && !DONE.test(o.status || '') && Array.isArray(o.legs) && o.legs.length;
const sameLegs = (a, b) => {
  if (a.length !== b.length) return false;
  const m = new Map(a.map(l => [l.key, l.qty]));
  return b.every(l => m.get(l.key) === l.qty);
};
const negate = legs => legs.map(l => ({ key: l.key, qty: -l.qty }));
const acctOk = (o, acct) => !o.account || !acct || String(o.account) === String(acct);
const r2 = x => Math.round(x * 100) / 100;

/** The ticket's closing order, if one is resting in TWS. */
export function closingOrderOf(ticket, orders) {
  if (!ticket || !Array.isArray(ticket.legs) || !ticket.legs.length) return null;
  const want = negate(ticket.legs);
  return (orders || []).find(o => live(o) && acctOk(o, ticket.account) && sameLegs(o.legs, want)) || null;
}

/**
 * @param ticket { ref, account, underlying, legs:[{key, qty}], qtyOpen, isCredit, targetPrice, tick }
 * @returns { status: 'none'|'staged'|'working'|'wrong-size'|'wrong-price', order, fix, mine }
 */
export function targetStatus(ticket, { orders = [], clientId } = {}) {
  const order = closingOrderOf(ticket, orders);
  if (!order) return { status: 'none', order: null, fix: null, mine: false };
  const mine = clientId != null && Number(order.clientId) === Number(clientId);
  const tick = ticket.tick || 0.01;
  const size = Number(order.remaining) > 0 ? Number(order.remaining) : Number(order.totalQty);
  let status = order.staged ? 'staged' : 'working', fix = null;
  if (ticket.qtyOpen > 0 && size !== ticket.qtyOpen) {
    status = 'wrong-size'; fix = { kind: 'amend', field: 'totalQuantity', to: ticket.qtyOpen };
  } else if (ticket.targetPrice != null && Math.abs(Math.abs(Number(order.lmtPrice)) - ticket.targetPrice) > tick + 1e-9) {
    status = 'wrong-price'; fix = { kind: 'amend', field: 'lmtPrice', to: r2(Math.round(ticket.targetPrice / tick) * tick) };
  }
  return { status, order, fix: mine ? fix : null, mine };
}

/**
 * Working orders that would close legs nobody holds in that account — after a roll or a
 * hand close, the old target. Filling one would OPEN a position.
 */
export function strayOrders(tickets, { orders = [], positions = [], clientId } = {}) {
  const claimed = new Set((tickets || []).map(t => closingOrderOf(t, orders)).filter(Boolean).map(o => o.orderId));
  const heldQty = (acct, key) => (positions || [])
    .filter(p => p.key === key && (!acct || String(p.account) === String(acct))).reduce((a, p) => a + Number(p.qty || 0), 0);
  return (orders || [])
    .filter(o => live(o) && !claimed.has(o.orderId) && o.legs.every(l => heldQty(o.account, l.key) === 0))
    .map(o => {
      const mine = clientId != null && Number(o.clientId) === Number(clientId);
      return { order: o, fix: mine ? { kind: 'cancel' } : null, mine };
    });
}

/** `SB T83 SPX 7460/7625 0115` — unique per ticket and expiry, 40 characters at most. */
export function orderRefFor(ticketRef, underlying, strikes, expiry) {
  const ks = [...(strikes || [])].map(Number).sort((a, b) => a - b).join('/');
  const mmdd = String(expiry || '').slice(4, 8);
  return `SB T${ticketRef} ${String(underlying || '').toUpperCase()} ${ks}${mmdd ? ' ' + mmdd : ''}`.slice(0, 40);
}

/** The TWS account an app account trades in: the TWS login's account that maps back to it. '' when none does. */
export function twsAccountFor(appAccountId, accounts = [], sessionAccounts = []) {
  const hit = (sessionAccounts || []).find(id => { const a = matchAccount(id, accounts); return a && a.id === appAccountId; });
  return hit || '';
}

/**
 * A check-up row as the ticket `targetStatus` reads: legs as keys (per lot, short −),
 * the planned target as a close price per share on the tick grid, the spread width and
 * the TWS account. Null when the row has no legs.
 */
export function orderTicketOf(row, { accounts = [], sessionAccounts = [] } = {}) {
  if (!row || !Array.isArray(row.legs) || !row.legs.length || !row.t) return null;
  const m = (row.review && row.review.metrics) || {};
  const q = Number(row.t.qtyOpen) || 1;
  const tick = comboTick(row.t.underlying);
  const entry = m.ncd != null ? Math.abs(Number(m.ncd)) : null;
  let targetPrice = null;
  if (entry != null && m.target$ != null) {
    const raw = m.isCredit ? entry - m.target$ / (100 * q) : entry + m.target$ / (100 * q);
    targetPrice = raw > 0 ? Math.round((m.isCredit ? Math.floor(raw / tick + 1e-9) : Math.ceil(raw / tick - 1e-9)) * tick * 100) / 100 : null;
  }
  const byRight = {};
  for (const l of row.legs) (byRight[String(l.right).toUpperCase()[0]] = byRight[String(l.right).toUpperCase()[0]] || []).push(Number(l.strike));
  const width = Math.max(0, ...Object.values(byRight).map(ks => Math.max(...ks) - Math.min(...ks)));
  const or = row.openRow || {};
  return {
    ref: or.ticketRef != null ? or.ticketRef : null,
    account: twsAccountFor(or.account, accounts, sessionAccounts),
    underlying: String(row.t.underlying || '').toUpperCase(),
    legs: row.legs.map(l => ({ key: `${l.expiry}|${Number(l.strike)}|${String(l.right).toUpperCase()[0]}`, qty: Number(l.qty) })),
    qtyOpen: q, isCredit: !!m.isCredit, targetPrice, tick, entry, width,
  };
}
