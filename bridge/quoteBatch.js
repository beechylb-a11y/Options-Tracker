// Batch option quotes (Nov 2026, autotrack). One request prices many contracts: the
// legs of every scan result at the moment it is recorded, then every tracked leg once a
// minute, then the near-the-money chain tape every five minutes.
//
// Each quote is a short-lived market-data line (getSnapshot: subscribe, take the first
// bid/ask, cancel), so they run a fixed number at a time to stay well inside TWS's
// line limit next to the live feed (60 lines). Contracts the live book already streams
// answer at once without a line.

const MAX_CONTRACTS = 400;

/** Request body → clean, deduped [{ underlying, expiry, strike, right }] (max 400). */
export function normaliseContracts(list) {
  const out = [], seen = new Set();
  for (const c of Array.isArray(list) ? list : []) {
    if (!c) continue;
    const underlying = String(c.underlying || '').toUpperCase().trim();
    const expiry = String(c.expiry || '').trim();
    const strike = Number(c.strike);
    const r = String(c.right || '').toUpperCase();
    const right = r.startsWith('C') ? 'C' : r.startsWith('P') ? 'P' : null;
    if (!/^[A-Z][A-Z.]{0,5}$/.test(underlying) || !/^\d{8}$/.test(expiry) || !(strike > 0) || !right) continue;
    const k = `${underlying}|${expiry}|${strike}|${right}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({ underlying, expiry, strike, right });
    if (out.length >= MAX_CONTRACTS) break;
  }
  return out;
}

/** Run fn over items, at most n at a time; results in input order. */
export async function inBatches(items, n, fn) {
  const out = new Array(items.length);
  let i = 0;
  const worker = async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); } };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(n, items.length)) }, worker));
  return out;
}

/** A snapshot (getSnapshot's shape) → the quote the batch returns. */
export function quoteOut(c, snap) {
  const s = snap || {};
  const pos = v => (Number(v) > 0 ? Number(v) : null);
  const bid = Number(s.bid) >= 0 && s.bid != null ? Number(s.bid) : null;
  const ask = pos(s.ask);
  return {
    ...c,
    bid: ask != null && bid == null ? 0 : bid,     // an ask with no bid: a far wing nobody bids
    ask, last: pos(s.last),
    mid: ask != null ? Math.round(((bid || 0) + ask) / 2 * 100) / 100 : pos(s.last),
    delayed: !!s.delayed, frozen: !!s.frozen, noTicks: !!s.noTicks || (ask == null && bid == null && !pos(s.last)),
    ...(s.notSubscribed ? { notSubscribed: true } : {}),
  };
}
