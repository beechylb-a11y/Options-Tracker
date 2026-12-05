// Amending a working order from the app (Dec 2026). Pure check — index.js does the IB call.
//
// Rule (Vasa, 5 Dec 2026): opening orders are staged untransmitted; cancels, and
// amendments to working closing orders, are sent on an explicit confirm in the app.
// The app checks the same things first; this is the guard any caller has to pass.
// Everything here fails closed: no account, no bounds, an unknown parent → no send.

/** Held quantity of one leg in one account. No account → nothing held (never "any account"). */
const heldOf = (positions, account, key) => (!account ? 0 : (positions || [])
  .filter(p => p.key === key && String(p.account) === String(account))
  .reduce((a, p) => a + Number(p.qty || 0), 0));

/** Every order id the bridge staged untransmitted: bracket parents AND their children. */
export function stagedIdsOf(reg) {
  const ids = new Set();
  for (const e of Object.values(reg || {})) {
    if (e && e.parentId != null) ids.add(Number(e.parentId));
    for (const c of (e && e.childIds) || []) ids.add(Number(c));
  }
  return ids;
}

/** TWS messages that come with a good order: 399 (held until the open), 21xx farm notes. */
export function isOrderWarning(code) {
  const c = Number(code);
  return c === 399 || (c >= 2100 && c < 2200);
}

/**
 * @param p.order     live book order { orderId, account, clientId, status, staged, parentId, filled, totalQty, legs:[{key, qty}] (change if filled) }
 * @param p.parent    the live book order of `order.parentId`, when it is still in the book
 * @param p.raw       { contract, order } as TWS last reported it (null until it re-reports)
 * @param p.positions live book positions [{ account, key, qty }]
 * @param p.change    { lmtPrice?, totalQuantity? } — totalQuantity is the order's total (filled + remaining)
 * @param p.clientId  this bridge's client id
 * @param p.tick      price grid (0.05 SPX, else 0.01)
 * @param p.bounds    { side: 'credit'|'debit', entry, width } of the position the order closes
 * @param p.intent    'close' (a profit target) | 'open'
 * @returns { ok: true, transmit, next } | { error }
 */
export function amendCheck(p) {
  const { order, parent, raw, positions, change = {}, clientId, tick = 0.01, bounds = {}, intent } = p || {};
  if (!order) return { error: 'No such order' };
  if (Number(order.clientId) !== Number(clientId)) return { error: 'This order was placed outside the app — change it in TWS' };
  if (!raw || !raw.order || !raw.contract) return { error: "TWS hasn't re-sent this order yet — try again in a few seconds" };
  // A bracket child of an entry that has not filled: re-placing it with transmit on would
  // transmit the whole group, entry included.
  if (Number(order.parentId) > 0 && parent && parent.status !== 'Filled') return { error: 'Part of an order whose entry has not filled — change it in TWS' };
  // Staged by the app and maybe not transmitted (TWS may report that as PreSubmitted):
  // re-placing it could transmit it, or un-transmit it. Change it in TWS. (Review, 5 Dec.)
  if (order.staged) return { error: 'Staged by the app and not confirmed as transmitted — change it in TWS' };
  const legs = Array.isArray(order.legs) ? order.legs : [];
  // Closing = every leg reduces a position held in this order's account.
  const caps = legs.map(l => { const h = heldOf(positions, order.account, l.key); return h && Math.sign(h) !== Math.sign(l.qty) ? Math.floor(Math.abs(h) / Math.abs(l.qty)) : 0; });
  const closing = legs.length > 0 && caps.every(n => n > 0);
  if (intent === 'close' && !closing) return { error: 'These legs are no longer held — cancel only' };
  if (!closing) return { error: 'A working entry can’t be changed from the app — cancel it and stage it again' };
  const next = { ...raw.order };
  const filled = Math.max(0, Number(order.filled) || 0);
  const total = change.totalQuantity != null ? Math.round(Number(change.totalQuantity)) : Number(raw.order.totalQuantity || order.totalQty) || 1;
  const remaining = total - filled;
  if (!(remaining >= 1)) return { error: 'Size must be at least 1' };
  if (closing && remaining > Math.min(...caps)) { const n = Math.min(...caps); return { error: `Only ${n} held — size capped at ${n}` }; }
  next.totalQuantity = total;
  if (change.lmtPrice != null) {
    const px = Number(change.lmtPrice);
    if (!(px > 0)) return { error: 'Price must be above zero' };
    if (Math.abs(px / tick - Math.round(px / tick)) > 1e-6) return { error: `Price must be on the ${tick.toFixed(2)} grid` };
    if (closing && (!bounds.side || !(Number(bounds.entry) > 0 || Number(bounds.width) > 0))) return { error: "Missing the position's entry — reopen the card and try again" };
    if (closing && bounds.side === 'credit' && Number(bounds.entry) > 0 && px >= Number(bounds.entry)) return { error: `A target must cost less than the ${Number(bounds.entry).toFixed(2)} credit taken in` };
    if (closing && bounds.side === 'debit' && Number(bounds.width) > 0 && px >= Number(bounds.width)) return { error: `A target must sell for less than the ${Number(bounds.width).toFixed(2)} width` };
    next.lmtPrice = px;
  }
  // Only a working closing order gets here, and it is sent.
  const transmit = closing && intent !== 'open';
  next.transmit = transmit;
  return { ok: true, transmit, next };
}
