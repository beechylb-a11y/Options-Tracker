// ── Ticket price vs live (Dec 2026) ──
// A 0DTE ticket's strikes are placed for the price on the ticket. When live price has
// moved a large share of the expected move left today, the strikes belong to a price
// that is gone: SPX 7370/7415 bull call built at 7382.77 (10:36 scan) was still on
// screen at 15:24 with SPX 7411 — long leg 41 in the money, the 28.13 debit unfillable,
// and the gamma gate firing on a spread sitting at its short strike.

/** Warn past half the expected move left today, and never under 0.15% of price. */
export const DRIFT_SHARE = 0.5;
export const DRIFT_MIN_PCT = 0.0015;

/**
 * @param ticketPx  the ticket's underlying price
 * @param livePx    live price from the stream (null when stale / off)
 * @param emRem     expected move left today, points (optional)
 * @returns null | { drift, share, title, detail }
 */
export function tickerDrift({ ticketPx, livePx, emRem }) {
  const t = Number(ticketPx), l = Number(livePx), em = Number(emRem);
  if (!(t > 0) || !(l > 0)) return null;
  const drift = l - t;
  const floor = t * DRIFT_MIN_PCT;
  const limit = Math.max(em > 0 ? DRIFT_SHARE * em : 0, floor);
  if (Math.abs(drift) <= limit) return null;
  const share = em > 0 ? Math.abs(drift) / em : null;
  const f = v => v.toFixed(2);
  return {
    drift: +drift.toFixed(2), share: share != null ? +share.toFixed(2) : null,
    title: `Ticket built at ${f(t)} — live is ${f(l)} (${drift > 0 ? '+' : '−'}${f(Math.abs(drift))})`,
    detail: `The strikes, the debit/credit and every number below are for the old price`
      + (share != null ? `; price has moved ${share.toFixed(1)}× the expected move left today` : '')
      + '. Rebuild the strikes at the live price before you send anything.',
  };
}
