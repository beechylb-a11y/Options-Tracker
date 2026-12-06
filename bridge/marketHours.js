// NYSE regular sessions (Dec 2026): when TWS is expected to be up, so the capture can
// tell "TWS closed because the market is closed" (normal) from "TWS down during a
// session" (a real gap). No date library; New York time via Intl.
//
//   import { marketState, isTradingDay, sessionFor } from './marketHours.js'
//   node marketHours.js                  JSON: state now, today's session, next open
//   node marketHours.js --trading-today  exit 0 if today (New York date) has a session, else 1
//
// Holidays and early closes are NYSE's published calendar for 2026 to 2028
// (nyse.com/markets/hours-calendars). Add 2029 when NYSE publishes it: a year missing
// from HOLIDAYS is treated as weekdays only, and calendarKnown() says so.

const NY = 'America/New_York';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const HOLIDAYS = {
  2026: ['2026-01-01', '2026-01-19', '2026-02-16', '2026-04-03', '2026-05-25', '2026-06-19',
         '2026-07-03', '2026-09-07', '2026-11-26', '2026-12-25'],
  2027: ['2027-01-01', '2027-01-18', '2027-02-15', '2027-03-26', '2027-05-31', '2027-06-18',
         '2027-07-05', '2027-09-06', '2027-11-25', '2027-12-24'],
  2028: ['2028-01-17', '2028-02-21', '2028-04-14', '2028-05-29', '2028-06-19', '2028-07-04',
         '2028-09-04', '2028-11-23', '2028-12-25'],   // 1 Jan 2028 is a Saturday: not observed
};
// 13:00 ET close.
export const EARLY_CLOSES = ['2026-11-27', '2026-12-24', '2027-11-26', '2028-07-03', '2028-11-24'];

const HOLIDAY_SET = new Set(Object.values(HOLIDAYS).flat());
const EARLY_SET = new Set(EARLY_CLOSES);

// Date → { ymd 'YYYY-MM-DD', mins (minutes since New York midnight), dow 1..7 (Mon..Sun) }
export function nyParts(at = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: NY, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', weekday: 'short'
  }).formatToParts(at).map(x => [x.type, x.value]));
  const dow = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 }[p.weekday];
  return { ymd: `${p.year}-${p.month}-${p.day}`, mins: +p.hour * 60 + +p.minute, dow };
}

const dowOf = ymd => { const d = new Date(ymd + 'T12:00:00Z').getUTCDay(); return d === 0 ? 7 : d; };
const addDays = (ymd, n) => new Date(Date.parse(ymd + 'T12:00:00Z') + n * 864e5).toISOString().slice(0, 10);

export const calendarKnown = ymd => Object.prototype.hasOwnProperty.call(HOLIDAYS, ymd.slice(0, 4));

export function closedReason(ymd) {
  if (dowOf(ymd) >= 6) return 'weekend';
  if (HOLIDAY_SET.has(ymd)) return 'holiday';
  return null;
}
export const isTradingDay = ymd => closedReason(ymd) === null;

// Regular session in New York minutes, or null on a closed day.
export function sessionFor(ymd) {
  if (!isTradingDay(ymd)) return null;
  return { open: 9 * 60 + 30, close: EARLY_SET.has(ymd) ? 13 * 60 : 16 * 60, early: EARLY_SET.has(ymd) };
}

export function nextTradingDay(ymd, inclusive = false) {
  let d = inclusive ? ymd : addDays(ymd, 1);
  for (let i = 0; i < 14 && !isTradingDay(d); i++) d = addDays(d, 1);
  return d;
}

// state: 'open' (regular session) | 'pre' (trading day, before 09:30) |
// 'post' (trading day, after the close) | 'closed' (weekend or holiday).
export function marketState(at = new Date()) {
  const { ymd, mins } = nyParts(at);
  const s = sessionFor(ymd);
  let state, reason = null;
  if (!s) { state = 'closed'; reason = closedReason(ymd); }
  else if (mins < s.open) state = 'pre';
  else if (mins < s.close) state = 'open';
  else state = 'post';
  const nextOpenDay = state === 'pre' || state === 'open' ? ymd : nextTradingDay(ymd);
  return { state, reason, nyDate: ymd, nyTime: `${String(Math.floor(mins / 60)).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')}`,
           session: s ? { open: '09:30', close: s.early ? '13:00' : '16:00', early: s.early } : null,
           nextOpenDay, calendarKnown: calendarKnown(ymd) };
}

// Short label written to options.tws_capture_runs.market.
export const marketLabel = st => st.state === 'closed' ? (st.reason || 'closed') : st.state;

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const st = marketState();
  if (process.argv.includes('--trading-today')) process.exit(isTradingDay(st.nyDate) ? 0 : 1);
  console.log(JSON.stringify(st));
}
