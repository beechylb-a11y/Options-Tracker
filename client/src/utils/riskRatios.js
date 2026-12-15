// Sharpe and Sortino measured the way benchmarks are (Dec 2026).
//
// Before: the ratios were taken on dollar P&L, on the days a trade closed only, with no
// cash rate. That reads high (flat days are missing) and can't be set beside shares or
// bonds, whose ratios are daily % returns on every trading day above cash.
//
// Now, for the book and for every benchmark alike:
//   daily return  = that day's closed P&L ÷ the bankroll at the start of the day
//                   (starting bankroll + everything realised before it); a trading day
//                   with no close is a 0% day
//   excess return = daily return − that day's cash return (T-bill fund)
//   Sharpe        = mean(excess) ÷ stdev(excess) × √252
//   Sortino       = mean(excess) ÷ √(mean of squared losing-day excess) × √252
// The trading-day calendar is the S&P 500 fund's own bars, so holidays need no table.

export const ANN = 252;
export const MIN_DAYS = 10;
export const ROLL_WINDOW = 30;

// Published long-run Sharpe ratios, shown so a good few months is not read as normal.
// Only figures with a source are listed; the rest stay blank.
export const LONG_RUN = {
  shares: { sharpe: 0.51, note: 'S&P 500 total return, since Jan 2000, monthly returns (CFM)' },
  managed: { sharpe: 0.56, note: 'SG CTA index, since Jan 2000, monthly returns (CFM)' },
  buywrite: { sharpe: 0.55, note: 'Cboe BXM, since 1989' },
  putwrite: { sharpe: 0.51, note: 'Cboe PUT, since 2007' },
};

const iso = d => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;

/** Mon–Fri dates from..to inclusive ('YYYY-MM-DD'): the calendar when no bars are to hand. */
export function weekdayCalendar(from, to) {
  const out = [];
  if (!from || !to || from > to) return out;
  const d = new Date(from + 'T12:00:00Z');
  for (let i = 0; i < 4000; i++) {
    const s = iso(d);
    if (s > to) break;
    const wd = d.getUTCDay();
    if (wd !== 0 && wd !== 6) out.push(s);
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
}

/** [{ date, close }] oldest first → Map(date → simple return on the day before's close). */
export function returnsFromBars(bars) {
  const m = new Map();
  for (let i = 1; i < (bars || []).length; i++) {
    const a = Number(bars[i - 1].close), b = Number(bars[i].close);
    if (a > 0 && b > 0) m.set(bars[i].date, b / a - 1);
  }
  return m;
}

/**
 * The book's daily returns over a calendar.
 * events: [{ date:'YYYY-MM-DD', pnl }]; a close on a day that isn't in the calendar
 * (weekend, holiday) counts on the next calendar day. P&L before the calendar starts
 * only grows the bankroll. bankroll <= 0 → dollars per day instead (base: 'dollars').
 * The series starts on the first day with a close.
 */
export function bookReturns({ events = [], bankroll = 0, calendar = [] }) {
  const ev = events.filter(e => e && e.date && Number.isFinite(Number(e.pnl))).sort((a, b) => (a.date < b.date ? -1 : 1));
  if (!ev.length || !calendar.length) return { dates: [], rets: [], base: bankroll > 0 ? 'bankroll' : 'dollars' };
  const byDay = new Map();
  let before = 0;
  const last = calendar[calendar.length - 1];
  for (const e of ev) {
    if (e.date < calendar[0]) { before += Number(e.pnl); continue; }
    let lo = 0, hi = calendar.length - 1;
    if (e.date > last) lo = hi;
    else while (lo < hi) { const mid = (lo + hi) >> 1; if (calendar[mid] < e.date) lo = mid + 1; else hi = mid; }
    byDay.set(calendar[lo], (byDay.get(calendar[lo]) || 0) + Number(e.pnl));
  }
  const first = ev[0].date < calendar[0] ? 0 : calendar.findIndex(d => byDay.has(d));
  if (first < 0) return { dates: [], rets: [], base: bankroll > 0 ? 'bankroll' : 'dollars' };
  const useBank = bankroll > 0;
  const dates = [], rets = [];
  let cum = before;
  for (let i = first; i < calendar.length; i++) {
    const pnl = byDay.get(calendar[i]) || 0;
    const start = bankroll + cum;
    dates.push(calendar[i]);
    rets.push(useBank ? pnl / (start > 0 ? start : bankroll) : pnl);
    cum += pnl;
  }
  return { dates, rets, base: useBank ? 'bankroll' : 'dollars' };
}

// Small seeded generator, so the Sortino range is the same on every render.
function rng(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

function core(ex) {
  const n = ex.length;
  const mean = ex.reduce((s, v) => s + v, 0) / n;
  const sd = Math.sqrt(ex.reduce((s, v) => s + (v - mean) ** 2, 0) / (n - 1));
  const down = Math.sqrt(ex.reduce((s, v) => s + Math.min(0, v) ** 2, 0) / n);
  return { mean, sd, down };
}

/**
 * Annualised Sharpe and Sortino of daily returns over daily cash returns.
 * rets, cash: arrays of the same length (cash may be omitted = 0).
 * sharpeRange: 95% range from the standard error of a Sharpe ratio on n days.
 * sortinoRange: 95% range from 1,000 seeded resamples of the days; hi is null when
 * more than 2.5% of resamples have no losing day at all (no upper bound to give).
 */
export function ratios(rets = [], cash = null) {
  const ex = rets.map((r, i) => r - (cash ? (cash[i] || 0) : 0));
  const n = ex.length;
  const out = { n, sharpe: null, sortino: null, sharpeRange: null, sortinoRange: null };
  if (n < MIN_DAYS) return out;
  const { mean, sd, down } = core(ex);
  if (sd > 0) {
    const daily = mean / sd;
    out.sharpe = daily * Math.sqrt(ANN);
    const se = Math.sqrt((1 + 0.5 * daily * daily) / n) * Math.sqrt(ANN);
    out.sharpeRange = [out.sharpe - 1.96 * se, out.sharpe + 1.96 * se];
  }
  if (down > 0) {
    out.sortino = mean / down * Math.sqrt(ANN);
    const rand = rng(n * 7919 + 17);
    const draws = [];
    let open = 0;
    const B = 1000;
    for (let b = 0; b < B; b++) {
      let s = 0, d2 = 0;
      for (let i = 0; i < n; i++) { const v = ex[(rand() * n) | 0]; s += v; if (v < 0) d2 += v * v; }
      if (d2 > 0) draws.push((s / n) / Math.sqrt(d2 / n) * Math.sqrt(ANN)); else open++;
    }
    draws.sort((a, b) => a - b);
    const lo = draws[Math.min(draws.length - 1, Math.floor(0.025 * B))];
    const hiIdx = Math.floor(0.975 * B);
    out.sortinoRange = [lo, hiIdx < draws.length ? draws[hiIdx] : null];
    out.openDraws = open;
  }
  return out;
}

/** Rolling-window ratios: one point per day once `win` days are in. */
export function rolling(dates, rets, cash = null, win = ROLL_WINDOW) {
  const out = [];
  for (let i = win - 1; i < rets.length; i++) {
    const ex = [];
    for (let j = i - win + 1; j <= i; j++) ex.push(rets[j] - (cash ? (cash[j] || 0) : 0));
    const { mean, sd, down } = core(ex);
    out.push({ date: dates[i], sharpe: sd > 0 ? mean / sd * Math.sqrt(ANN) : null, sortino: down > 0 ? mean / down * Math.sqrt(ANN) : null });
  }
  return out;
}

// A benchmark's returns on the book's dates; null when it covers under 90% of them.
function onDates(map, dates) {
  if (!map || !map.size) return null;
  let have = 0;
  const r = dates.map(d => { const v = map.get(d); if (v == null) return 0; have++; return v; });
  return have >= dates.length * 0.9 ? r : null;
}

const ROWS = [
  { id: 'shares', label: 'US shares · S&P 500', color: '#9cc2ff' },
  { id: 'putwrite', label: 'Option selling · Cboe PutWrite', color: '#f0d37c' },
  { id: 'buywrite', label: 'Option selling · Cboe BuyWrite', color: '#e8b45a' },
  { id: 'mix', label: '60 / 40 shares and bonds', color: '#d7b8ff' },
  { id: 'managed', label: 'Managed futures', color: '#ffb48a' },
  { id: 'es', label: 'Futures · long ES', color: '#8fd6d0' },
  { id: 'bonds', label: 'US bonds · aggregate', color: '#e6e6e6' },
];
export const BOOK_COLOR = '#9be8b4';

/**
 * Everything the panel shows.
 * events: the book's closed P&L by close date; bankroll: starting bankroll ($);
 * series: the bridge's /api/benchmarks `series` (or null); today: 'YYYY-MM-DD'.
 */
export function compare({ events = [], bankroll = 0, series = null, today }) {
  const ev = events.filter(e => e && e.date);
  const firstDay = ev.reduce((m, e) => (!m || e.date < m ? e.date : m), '');
  const lastDay = ev.reduce((m, e) => (e.date > m ? e.date : m), '');
  const maps = {};
  const via = {};
  Object.entries(series || {}).forEach(([id, s]) => { if (s && Array.isArray(s.bars) && s.bars.length > 1) { maps[id] = returnsFromBars(s.bars); via[id] = s.via || s.symbol || ''; } });
  const haveBench = !!(maps.shares && maps.shares.size);
  const calendar = haveBench
    ? [...maps.shares.keys()].sort()
    : weekdayCalendar(firstDay, today && today > lastDay ? today : lastDay);
  const book = bookReturns({ events: ev, bankroll, calendar });
  const cash = book.base === 'bankroll' ? onDates(maps.cash, book.dates) : null;
  const you = ratios(book.rets, cash);
  const rows = [];
  const rollBy = {};
  if (haveBench && book.dates.length) {
    if (maps.shares && maps.bonds) {
      const mix = new Map();
      for (const [d, r] of maps.shares) { const b = maps.bonds.get(d); if (b != null) mix.set(d, 0.6 * r + 0.4 * b); }
      maps.mix = mix; via.mix = 'rebalanced daily';
    }
    for (const row of ROWS) {
      const r = onDates(maps[row.id], book.dates);
      const err = series && series[row.id] && series[row.id].error;
      if (!r) { rows.push({ ...row, missing: true, error: err || (maps[row.id] ? 'too few days' : 'no bars from TWS'), longRun: LONG_RUN[row.id] || null }); continue; }
      // Benchmarks always sit above cash, also when the book has no bankroll to do the same.
      const c = onDates(maps.cash, book.dates);
      const q = ratios(r, c);
      rows.push({ ...row, via: via[row.id], sharpe: q.sharpe, sortino: q.sortino, n: q.n, longRun: LONG_RUN[row.id] || null });
      rollBy[row.id] = rolling(book.dates, r, c);
    }
  }
  const mine = rolling(book.dates, book.rets, cash);
  const trend = mine.map((p, i) => {
    const o = { date: p.date, youSharpe: p.sharpe, youSortino: p.sortino };
    for (const id of Object.keys(rollBy)) { o[id + 'Sharpe'] = rollBy[id][i].sharpe; o[id + 'Sortino'] = rollBy[id][i].sortino; }
    return o;
  });
  return {
    you, rows, trend,
    days: book.dates.length,
    activeDays: book.rets.filter(v => v !== 0).length,
    from: book.dates[0] || null, to: book.dates[book.dates.length - 1] || null,
    base: book.base, cashUsed: !!cash, haveBench,
    cashVia: via.cash || null,
  };
}

/** Months of daily bars to ask for: back past the first close, a year at most. */
export function monthsNeeded(firstDay, today) {
  if (!firstDay || !today) return 6;
  const days = (new Date(today + 'T12:00:00Z') - new Date(firstDay + 'T12:00:00Z')) / 86400000;
  return Math.max(2, Math.min(12, Math.ceil(days / 30) + 1));
}
