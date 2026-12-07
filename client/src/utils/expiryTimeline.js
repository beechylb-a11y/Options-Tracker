// ── Expiring tab: timeline and calendar model (Dec 2026) ──
//
// Turns the open tickets the Expiring tab already lists into what the timeline and
// the calendar draw: a window of whole weeks from today's week, each trade's hold
// window (entry → close-by), the stretch past the close (close-by → expiry), the
// macro events and market closures in the window, and what the event calendar
// cannot see (a source that stops before the window ends is shown as "not loaded",
// never as a clear week).
//
// The close-by is a TRADING day. 21 DTE before a 15 Jan expiry is Fri 25 Dec, when
// the market is shut; the list used to say "close by 25 Dec". `tradingCloseBy` steps
// back to the last session on or before it and says what it moved from.

import CALENDAR from '../engine/econ-calendar.js';
import { NYSE_HOLIDAYS, NYSE_EARLY_CLOSE } from '../engine/marketClock';
import { exitRuleFor } from '../engine/data';

const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

export const ymdOf = s => String(s || '').replace(/-/g, '').slice(0, 8);
export const isoOfYmd = y => `${y.slice(0, 4)}-${y.slice(4, 6)}-${y.slice(6, 8)}`;
const utc = y => Date.UTC(+y.slice(0, 4), +y.slice(4, 6) - 1, +y.slice(6, 8));
const fromUtc = ms => { const d = new Date(ms); return `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}`; };
export const addDaysYmd = (y, n) => fromUtc(utc(y) + n * 86400000);
export const daysApart = (a, b) => Math.round((utc(b) - utc(a)) / 86400000);
export const dowOf = y => new Date(utc(y)).getUTCDay();
export const fmtDay = y => `${+y.slice(6, 8)} ${MON[+y.slice(4, 6) - 1]}`;
export const fmtDow = y => `${DOW[dowOf(y)]} ${fmtDay(y)}`;
const hhmm = mins => `${String(Math.floor(mins / 60)).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')}`;

/** Holiday name, 'weekend', or null for a trading day. */
export function closedReason(ymd) {
  const d = dowOf(ymd);
  if (d === 0 || d === 6) return 'weekend';
  return NYSE_HOLIDAYS[isoOfYmd(ymd)] || null;
}
/** '13:00' on an early-close day, else null. */
export function earlyCloseOf(ymd) {
  const m = NYSE_EARLY_CLOSE[isoOfYmd(ymd)];
  return m ? hhmm(m) : null;
}

/**
 * The close-by as a trading day: `closeDte` calendar days before expiry, stepped
 * back to the last session on or before it.
 * @returns { ymd, raw, moved: null | { from, reason }, earlyClose }
 */
export function tradingCloseBy(expiry, closeDte) {
  const raw = addDaysYmd(expiry, -closeDte);
  let ymd = raw;
  for (let i = 0; i < 10 && closedReason(ymd); i++) ymd = addDaysYmd(ymd, -1);
  const reason = closedReason(raw);
  return { ymd, raw, moved: ymd !== raw ? { from: raw, reason } : null, earlyClose: earlyCloseOf(ymd) };
}

/** The close-by rule for a row: 45DTE per the exit rules, 0DTE the day itself. */
export function closeByFor({ expiry, engine, strategy }) {
  if (!expiry) return null;
  if (/45/.test(engine || '')) {
    const rule = exitRuleFor('45DTE', strategy);
    const closeDte = rule.closeDte || 21;
    return { ...tradingCloseBy(expiry, closeDte), closeDte };
  }
  if (/0/.test(engine || '')) return { ymd: expiry, raw: expiry, moved: null, earlyClose: earlyCloseOf(expiry), closeDte: 0 };
  return null;
}

const SOURCES = [
  ['blsThrough', 'CPI, PPI, payrolls'],
  ['fedThrough', 'FOMC'],
  ['beaThrough', 'PCE, GDP'],
];
const BIG = new Set(['high', 'medium']);

/**
 * @param rows      open tickets: { key, underlying, strategy, engine, status, expiry 'YYYYMMDD', entryDate, account }
 * @param todayYmd  the New York session date
 * @param opts.minWeeks / maxWeeks  window size (whole weeks from today's Monday)
 * @param opts.cal  event calendar (defaults to the app's)
 */
export function buildExpiryModel(rows, todayYmd, { minWeeks = 7, maxWeeks = 13, cal = CALENDAR } = {}) {
  const start = addDaysYmd(todayYmd, -((dowOf(todayYmd) + 6) % 7));       // Monday of today's week
  const withExp = (rows || []).filter(r => r.expiry);
  const far = withExp.reduce((m, r) => (r.expiry > m ? r.expiry : m), todayYmd);
  const weeks = Math.min(maxWeeks, Math.max(minWeeks, Math.ceil((daysApart(start, far) + 3) / 7)));
  const span = weeks * 7;
  const end = addDaysYmd(start, span);
  const pos = y => Math.max(0, Math.min(1, daysApart(start, y) / span));

  const severity = cal.severity || {};
  const events = (cal.events || [])
    .filter(e => e.date >= isoOfYmd(start) && e.date < isoOfYmd(end))
    .map(e => {
      const ymd = ymdOf(e.date);
      const sev = severity[e.kind] || 'low';
      return { ymd, at: pos(ymd), kind: e.kind, label: e.label || e.kind, short: e.kind === 'FOMC_MINUTES' ? 'FOMC minutes' : (e.kind || e.label), time: e.time || '', big: BIG.has(sev), past: ymd < todayYmd };
    })
    .sort((a, b) => (a.ymd < b.ymd ? -1 : a.ymd > b.ymd ? 1 : 0));

  const closed = [];
  for (let y = start; y < end; y = addDaysYmd(y, 1)) {
    const why = closedReason(y);
    if (why && why !== 'weekend') closed.push({ ymd: y, at: pos(y), name: why });
  }

  // What the event calendar can't see in this window: a source that stops early.
  const gaps = SOURCES.map(([f, name]) => (cal[f] && ymdOf(cal[f]) < addDaysYmd(end, -1) ? { name, after: ymdOf(cal[f]) } : null)).filter(Boolean);
  const blindFrom = gaps.length ? gaps.map(g => g.after).sort()[0] : null;

  const lanes = (rows || []).map(r => {
    const cb = closeByFor(r);
    const entry = ymdOf(r.entryDate) || null;
    const expiry = r.expiry || null;
    const closeBy = cb ? cb.ymd : null;
    const ref = closeBy || expiry;
    const eventsBefore = ref ? events.filter(e => e.big && e.ymd >= todayYmd && e.ymd <= ref) : [];
    const pastClose = !!(closeBy && closeBy < todayYmd && expiry && expiry >= todayYmd);
    const expired = !!(expiry && expiry < todayYmd);
    return {
      ...r, entry, expiry, closeBy, closeDte: cb ? cb.closeDte : null, moved: cb ? cb.moved : null, earlyClose: cb ? cb.earlyClose : null,
      working: r.status === 'Working',
      timeSpread: /calendar|diagonal/i.test(r.strategy || ''),
      daysToClose: closeBy ? daysApart(todayYmd, closeBy) : null,
      daysToExpiry: expiry ? daysApart(todayYmd, expiry) : null,
      eventsBefore, blindBefore: !!(blindFrom && ref && ref > blindFrom),
      pastClose, expired,
      x: {
        from: pos(entry && entry > start ? entry : start), cutLeft: !entry || entry < start,
        today: pos(todayYmd), close: closeBy ? pos(closeBy) : null, expiry: expiry ? pos(expiry) : null,
        cutRight: !!(expiry && expiry >= end),
      },
    };
  }).sort((a, b) => (a.expiry == null) - (b.expiry == null) || ((a.closeBy || a.expiry || '') < (b.closeBy || b.expiry || '') ? -1 : 1));

  const upcomingClose = lanes.filter(l => l.closeBy && l.closeBy >= todayYmd).map(l => l.closeBy).sort()[0] || null;
  const upcomingExp = lanes.filter(l => l.expiry && l.expiry >= todayYmd).map(l => l.expiry).sort()[0] || null;
  const kpis = {
    nextClose: upcomingClose ? { ymd: upcomingClose, n: lanes.filter(l => l.closeBy === upcomingClose).length, days: daysApart(todayYmd, upcomingClose), earlyClose: earlyCloseOf(upcomingClose) } : null,
    nextExpiry: upcomingExp ? { ymd: upcomingExp, n: lanes.filter(l => l.expiry === upcomingExp).length, days: daysApart(todayYmd, upcomingExp) } : null,
    eventsBeforeClose: upcomingClose ? events.filter(e => e.big && e.ymd >= todayYmd && e.ymd <= upcomingClose) : [],
    look: lanes.filter(l => l.moved || l.pastClose || l.expired || !l.expiry),
  };

  // Calendar: one row per week, Monday to Friday.
  const days = [];
  for (let w = 0; w < weeks; w++) {
    const week = [];
    for (let d = 0; d < 5; d++) {
      const ymd = addDaysYmd(start, w * 7 + d);
      const why = closedReason(ymd);
      week.push({
        ymd, today: ymd === todayYmd, past: ymd < todayYmd,
        closed: why && why !== 'weekend' ? why : null, earlyClose: earlyCloseOf(ymd),
        events: events.filter(e => e.ymd === ymd),
        closes: lanes.filter(l => l.closeBy === ymd && l.closeBy !== l.expiry),
        expiries: lanes.filter(l => l.expiry === ymd),
        movedHere: lanes.filter(l => l.moved && l.moved.from === ymd),
        blind: !!(blindFrom && ymd > blindFrom),
      });
    }
    days.push(week);
  }

  const ticks = Array.from({ length: weeks + 1 }, (_, i) => { const y = addDaysYmd(start, i * 7); return { ymd: y, at: i / weeks, label: fmtDay(y) }; });
  return { start, end, span, weeks, todayYmd, today: pos(todayYmd), ticks, events, closed, gaps, blindFrom, blindAt: blindFrom ? pos(addDaysYmd(blindFrom, 1)) : null, lanes, kpis, days };
}
