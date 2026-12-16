/**
 * What crossing the spread costs, against what the trade can lose (16 Dec 2026).
 *
 * The ThetaData work kept landing on the same thing: these structures make roughly
 * nothing at mid and lose at natural fills, so the spread decides the result. On the
 * book's own recorded 45DTE scans the figure runs 2.0% on SPX and 2.7% on QQQ against
 * 29.3% on GDX and 41.8% on AMD, and an iron condor costs $345–410 a contract to cross
 * where a two-leg vertical costs $59–88. None of that was on the ticket, so this puts it
 * there before the order goes.
 *
 * The full bid-ask width is the round trip: half to get in, half to get out. The bands
 * are the ones the fill-cost candidate in `suggest45.js` tests against, so the chip and
 * the shadow loop speak the same language.
 */
export const FILL_OK = 4;        // % of max loss: at or under this, it is cheap
export const FILL_BAD = 8;       // over this, the spread is a large share of the risk

/**
 * @param {object} q  live combo: { natural, far } (crossing and the far side)
 * @param {number} risk  max loss per contract, in dollars
 * @returns {{dollars:number, pct:number|null, tone:'ok'|'warn'|'bad'}|null}
 */
export function fillCost(q, risk) {
  if (!q || !Number.isFinite(q.natural) || !Number.isFinite(q.far)) return null;
  const dollars = Math.round(Math.abs(q.natural - q.far) * 100 * 100) / 100;
  const pct = Number.isFinite(risk) && risk > 0 ? Math.round(dollars / risk * 1000) / 10 : null;
  return { dollars, pct, tone: pct == null ? 'ok' : pct > FILL_BAD ? 'bad' : pct > FILL_OK ? 'warn' : 'ok' };
}

/** The chip's words. Without a max loss to measure against, the dollars still say something. */
export function fillCostText(fc) {
  if (!fc) return '';
  const $ = '$' + fc.dollars.toLocaleString('en-US', { maximumFractionDigits: 2 });
  return fc.pct == null ? `${$} to cross` : `${$} to cross · ${fc.pct}% of max loss`;
}
