// Benchmark daily closes for Analytics › Rolling stats (Dec 2026).
// The app compares its own Sharpe / Sortino with other risk assets over the SAME days,
// so it needs each benchmark's daily closes. This file is the plan only (no TWS, no
// packages), so the client tests can import it.
//
// Each benchmark has an ordered list of tries; the first that returns bars is used and
// the reply says which one, so a proxy is never passed off as the index.
//   ADJUSTED_LAST = closes adjusted for dividends and splits (total return). It matters:
//   most of a bond fund's return is its distributions. TRADES is the fallback.
export const BENCHMARKS = [
  { id: 'shares', label: 'US shares · S&P 500', tries: [
    { symbol: 'SPY', kind: 'STK', primaryExch: 'ARCA', what: 'ADJUSTED_LAST', via: 'SPY total return' },
    { symbol: 'SPY', kind: 'STK', primaryExch: 'ARCA', what: 'TRADES', via: 'SPY price only' }] },
  { id: 'bonds', label: 'US bonds · aggregate', tries: [
    { symbol: 'AGG', kind: 'STK', primaryExch: 'ARCA', what: 'ADJUSTED_LAST', via: 'AGG total return' },
    { symbol: 'AGG', kind: 'STK', primaryExch: 'ARCA', what: 'TRADES', via: 'AGG price only' }] },
  { id: 'putwrite', label: 'Option selling · Cboe PutWrite', tries: [
    { symbol: 'PUT', kind: 'IND', exchange: 'CBOE', what: 'TRADES', via: 'Cboe PUT index' },
    { symbol: 'PUTW', kind: 'STK', what: 'ADJUSTED_LAST', via: 'PUTW fund (proxy)' }] },
  { id: 'buywrite', label: 'Option selling · Cboe BuyWrite', tries: [
    { symbol: 'BXM', kind: 'IND', exchange: 'CBOE', what: 'TRADES', via: 'Cboe BXM index' },
    { symbol: 'PBP', kind: 'STK', what: 'ADJUSTED_LAST', via: 'PBP fund (proxy)' }] },
  { id: 'managed', label: 'Managed futures', tries: [
    { symbol: 'DBMF', kind: 'STK', what: 'ADJUSTED_LAST', via: 'DBMF fund (proxy for the SG CTA index)' },
    { symbol: 'DBMF', kind: 'STK', what: 'TRADES', via: 'DBMF price only (proxy)' }] },
  { id: 'es', label: 'Futures · long ES', tries: [
    { symbol: 'ES', kind: 'FUT', what: 'TRADES', via: 'front ES contract' }] },
  // Cash: what the money earns doing nothing. Subtracted from every series.
  { id: 'cash', label: 'Cash · T-bills', tries: [
    { symbol: 'SGOV', kind: 'STK', what: 'ADJUSTED_LAST', via: 'SGOV total return' },
    { symbol: 'BIL', kind: 'STK', what: 'ADJUSTED_LAST', via: 'BIL total return' }] },
];

// IBKR duration string for N months of daily bars (one request; a year at most).
export function durationFor(months) {
  const m = Math.max(1, Math.min(12, Math.round(Number(months) || 6)));
  return m >= 12 ? '1 Y' : `${m} M`;
}

// TWS daily bars ("yyyymmdd", sometimes with a time after it) → [{ date: 'YYYY-MM-DD', close }],
// oldest first, one per day, junk and non-positive closes dropped.
export function foldBars(bars) {
  const by = new Map();
  for (const b of bars || []) {
    const s = String((b && b.date) ?? '').trim();
    const m = /^(\d{4})(\d{2})(\d{2})/.exec(s);
    const c = Number(b && b.close);
    if (!m || !(c > 0)) continue;
    by.set(`${m[1]}-${m[2]}-${m[3]}`, c);
  }
  return [...by.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([date, close]) => ({ date, close }));
}
