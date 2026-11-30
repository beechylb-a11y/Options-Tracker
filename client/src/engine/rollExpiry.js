// ── Where to roll out to (Dec 2026) ──
//
// The Roll tab asked for a new expiry as a blank date box, and the reader had to know
// which dates are listed and which one is "about 45 days". This picks the listed
// expiries worth pricing — the monthly cycles after the one held, nearest to ~45 DTE —
// so the panel can quote the roll to each and show what it pays. Pure: the panel
// fetches the chain and the quotes.

const ymd = s => String(s || '').replace(/-/g, '');
const toDate = s => { const y = ymd(s); return new Date(Date.UTC(+y.slice(0, 4), +y.slice(4, 6) - 1, +y.slice(6, 8))); };
export const daysBetween = (a, b) => Math.round((toDate(b) - toDate(a)) / 86400000);
/** 'YYYYMMDD' → 'YYYY-MM-DD' (the date box's format). */
export const isoOf = s => { const y = ymd(s); return `${y.slice(0, 4)}-${y.slice(4, 6)}-${y.slice(6, 8)}`; };

/** The monthly cycle: the third Friday, or the Thursday before it when that Friday is a holiday (Good Friday, Juneteenth). */
export function isMonthly(s) {
  const d = toDate(s), day = d.getUTCDate(), wd = d.getUTCDay();
  if (wd === 5) return day >= 15 && day <= 21;
  if (wd === 4) return day >= 14 && day <= 20;      // the Thursday is listed only when the Friday isn't
  return false;
}

/**
 * Expiries worth rolling to.
 * @param expirations   listed 'YYYYMMDD' (the bridge's /api/option-chain)
 * @param currentExpiry the position's expiry; only later ones count
 * @param today         'YYYYMMDD' (New York)
 * @param targetDte     45 by default — the 45DTE playbook's entry window
 * @param n             how many to offer
 * @returns [{ expiry, dte, monthly, extraDays }] sorted by date: the monthlies nearest
 *   targetDte; weeklies fill in only when fewer than n monthlies are listed.
 */
export function rollExpiryChoices({ expirations, currentExpiry, today, targetDte = 45, n = 2 }) {
  const cur = ymd(currentExpiry);
  const later = [...new Set((expirations || []).map(ymd))].filter(e => /^\d{8}$/.test(e) && e > cur && e > ymd(today)).sort();
  const rank = list => list.map(e => ({ e, d: daysBetween(today, e) }))
    .sort((a, b) => Math.abs(a.d - targetDte) - Math.abs(b.d - targetDte) || a.d - b.d);
  // A monthly with a Thursday listed beside a Friday counts once (the Friday).
  const monthlies = later.filter(isMonthly).filter((e, i, a) => !(toDate(e).getUTCDay() === 4 && a.includes(ymd(addDay(e)))));
  const picked = rank(monthlies).slice(0, n).map(x => x.e);
  if (picked.length < n) picked.push(...rank(later.filter(e => !picked.includes(e))).slice(0, n - picked.length).map(x => x.e));
  return picked.sort().map(e => ({ expiry: e, dte: daysBetween(today, e), monthly: isMonthly(e), extraDays: cur ? daysBetween(cur, e) : null }));
}
function addDay(s) { const d = toDate(s); d.setUTCDate(d.getUTCDate() + 1); return d.toISOString().slice(0, 10); }

/**
 * Break-evens at expiry of the legs after the roll, given the running credit (+) or
 * debit (−) per share. legs: [{ strike, right, qty }] per lot, signed. Scans between
 * strikes; returns the prices where P&L crosses zero, rounded to cents.
 */
export function breakEvens(legs, basis) {
  if (!Array.isArray(legs) || !legs.length || !Number.isFinite(basis)) return [];
  const pnl = s => basis + legs.reduce((a, l) => a + l.qty * (l.right === 'C' ? Math.max(0, s - l.strike) : Math.max(0, l.strike - s)), 0);
  const ks = [...new Set(legs.map(l => Number(l.strike)))].sort((a, b) => a - b);
  const pad = Math.max(1, (ks[ks.length - 1] - ks[0]) || ks[0] * 0.05);
  const pts = [ks[0] - pad * 4, ...ks, ks[ks.length - 1] + pad * 4];
  const out = [];
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i], b = pts[i + 1], pa = pnl(a), pb = pnl(b);
    if (pa === 0) out.push(a);
    if ((pa < 0 && pb > 0) || (pa > 0 && pb < 0)) out.push(a + (b - a) * (-pa / (pb - pa)));   // payoff is linear between strikes
  }
  return [...new Set(out.map(x => Math.round(x * 100) / 100))];
}
