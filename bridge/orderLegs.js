// Order legs (Dec 2026). The live book keeps each working order's legs as `key`
// (the live book's key, `SPX 20270115 7460 C`) and a signed quantity per lot, so the app can match an order
// to the ticket it belongs to — by legs, not by tag: a roll keeps the strikes and only
// the expiry moves, so the old and new targets share any strike-only tag.

import { liveKey } from './liveBook.js';

const rightOf = r => String(r || '').toUpperCase()[0];

/** TWS option contract → the live book's key, `SPX 20270115 7460 C` (underlying included). */
export function legKeyOfContract(c) {
  if (!c) return null;
  const exp = String(c.lastTradeDateOrContractMonth || '').slice(0, 8);
  const k = Number(c.strike);
  const r = rightOf(c.right);
  return c.symbol && exp && k > 0 && (r === 'C' || r === 'P') ? liveKey(c.symbol, exp, k, r) : null;
}

/**
 * The legs of an order's contract, as written in the combo (BUY → +ratio, SELL → −ratio).
 * @param conIdToKey Map<conId, key> — null is returned while any leg is unknown.
 */
export function comboLegsOf(contract, conIdToKey) {
  if (!contract) return null;
  if (contract.secType === 'OPT') { const key = legKeyOfContract(contract); return key ? [{ key, qty: 1 }] : null; }
  const cl = Array.isArray(contract.comboLegs) ? contract.comboLegs : [];
  if (!cl.length) return null;
  const out = [];
  for (const l of cl) {
    const key = conIdToKey && conIdToKey.get(Number(l.conId));
    if (!key) return null;
    const ratio = Math.abs(Number(l.ratio) || 1);
    out.push({ key, qty: String(l.action).toUpperCase() === 'SELL' ? -ratio : ratio });
  }
  return out;
}

/** What the position becomes if the order fills: a BUY keeps the combo's signs, a SELL flips them. */
export function orderLegsSigned(legs, action) {
  if (!Array.isArray(legs)) return null;
  return String(action).toUpperCase() === 'SELL' ? legs.map(l => ({ key: l.key, qty: -l.qty })) : legs.map(l => ({ ...l }));
}
