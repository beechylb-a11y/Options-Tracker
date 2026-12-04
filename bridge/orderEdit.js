// Amending a working order from the app (Dec 2026). Pure check — index.js does the IB call.
//
// Rule (Vasa, 5 Dec 2026): opening orders are staged untransmitted; cancels, and
// amendments to working closing orders, are sent on an explicit confirm in the app.
// The app checks the same things first; this is the guard any caller has to pass.

const heldOf = (positions, account, key) => (positions || [])
  .filter(p => p.key === key && (!account || String(p.account) === String(account)))
  .reduce((a, p) => a + Number(p.qty || 0), 0);

/**
 * @param p.order     live book order { orderId, account, clientId, status, staged, legs:[{key, qty}] (change if filled), totalQty }
 * @param p.raw       { contract, order } as TWS last reported it (null until it re-reports)
 * @param p.positions live book positions [{ account, key, qty }]
 * @param p.change    { lmtPrice?, totalQuantity? }
 * @param p.clientId  this bridge's client id
 * @param p.tick      price grid (0.05 SPX, else 0.01)
 * @param p.bounds    { side: 'credit'|'debit', entry, width } of the position the order closes
 * @param p.intent    'close' (a profit target) | 'open'
 * @returns { ok: true, transmit, next } | { error }
 */
export function amendCheck(p) {
  const { order, raw, positions, change = {}, clientId, tick = 0.01, bounds = {}, intent } = p || {};
  if (!order) return { error: 'No such order' };
  if (Number(order.clientId) !== Number(clientId)) return { error: 'This order was placed outside the app — change it in TWS' };
  if (!raw || !raw.order || !raw.contract) return { error: "TWS hasn't re-sent this order yet — try again in a few seconds" };
  const legs = Array.isArray(order.legs) ? order.legs : [];
  // Closing = every leg reduces a position held in this account.
  const caps = legs.map(l => { const h = heldOf(positions, order.account, l.key); return h && Math.sign(h) !== Math.sign(l.qty) ? Math.floor(Math.abs(h) / Math.abs(l.qty)) : 0; });
  const closing = legs.length > 0 && caps.every(n => n > 0);
  if (intent === 'close' && !closing) return { error: 'These legs are no longer held — cancel only' };
  const next = { ...raw.order };
  if (change.totalQuantity != null) {
    const q = Math.round(Number(change.totalQuantity));
    if (!(q >= 1)) return { error: 'Size must be at least 1' };
    if (closing && q > Math.min(...caps)) { const n = Math.min(...caps); return { error: `Only ${n} held — size capped at ${n}` }; }
    next.totalQuantity = q;
  }
  if (change.lmtPrice != null) {
    const px = Number(change.lmtPrice);
    if (!(px > 0)) return { error: 'Price must be above zero' };
    if (Math.abs(px / tick - Math.round(px / tick)) > 1e-6) return { error: `Price must be on the ${tick.toFixed(2)} grid` };
    if (closing && bounds.side === 'credit' && Number(bounds.entry) > 0 && px >= Number(bounds.entry)) return { error: `A target must cost less than the ${Number(bounds.entry).toFixed(2)} credit taken in` };
    if (closing && bounds.side === 'debit' && Number(bounds.width) > 0 && px >= Number(bounds.width)) return { error: `A target must sell for less than the ${Number(bounds.width).toFixed(2)} width` };
    next.lmtPrice = px;
  }
  if (next.totalQuantity == null) next.totalQuantity = Number(order.totalQty) || 1;
  // Only a working closing order is sent; anything opening or not yet transmitted stays staged.
  const transmit = closing && intent !== 'open' && !order.staged;
  next.transmit = transmit;
  return { ok: true, transmit, next };
}
