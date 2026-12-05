// The check-up card's story, totals and tiles as plain data (Dec 2026).
// Card direction B: four tiles over Story / Risk / Payoff / Orders tabs. Everything
// here comes from the roll chain and the review45 metrics the card already has.

const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const day = y => (y && String(y).length === 8 ? `${+String(y).slice(6, 8)} ${MON[+String(y).slice(4, 6) - 1]}` : null);
const money = v => (v == null || !Number.isFinite(v) ? '—' : (v >= 0 ? '+$' : '−$') + Math.abs(Math.round(v)).toLocaleString('en-US'));
const f2 = v => (v == null || !Number.isFinite(v) ? '—' : Math.abs(v).toFixed(2));
const tone = v => (v == null || !Number.isFinite(v) ? null : v >= 0 ? 'pos' : 'neg');
const PACE = { target: 'at target', ahead: 'ahead of plan', 'on plan': 'on plan', behind: 'behind plan', 'off plan': 'off plan' };

function ymdAdd(y, n) {
  const d = new Date(Date.UTC(+String(y).slice(0, 4), +String(y).slice(4, 6) - 1, +String(y).slice(6, 8) + n));
  return `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}`;
}

/** The open ticket's value per share now, from its entry and P&L. */
function markNow(m, q) {
  if (m.pnl$ == null || m.ncd == null) return null;
  const e = Math.abs(m.ncd), k = m.pnl$ / (100 * (q || 1));
  return Math.round((m.isCredit ? e - k : e + k) * 100) / 100;
}

/** Money in and out, step by step: each earlier ticket opened and closed (with its roll net), the open ticket, today. */
export function storySteps(chain, m, q) {
  const out = [];
  for (const l of (chain && chain.links) || []) {
    const what = l.found && day(l.expiry) ? day(l.expiry) : l.found ? String(l.strikes || '').replace(/\s/g, '') || `TICKET-${l.ref}` : `TICKET-${l.ref}`;
    const credit = l.entry != null ? l.entry > 0 : null;
    if (l.found && l.entry != null) out.push({ ymd: l.entryYmd || null, verb: credit ? 'Sold' : 'Bought', what, px: Math.abs(l.entry), side: credit ? 'cr' : 'db', pnl: null, note: null });
    out.push({ ymd: l.rollYmd || l.closeYmd || null, verb: 'Closed', what, px: l.found && l.closePx != null ? l.closePx : null,
      side: l.found && l.closePx != null && credit != null ? (credit ? 'db' : 'cr') : null, pnl: l.realised,
      note: l.net != null ? `roll ${Math.abs(l.net).toFixed(2)} ${l.net >= 0 ? 'cr' : 'db'}` : null });
  }
  const what = day(m.nearExp) || '';
  if (m.ncd != null) out.push({ ymd: m.entryYmd || null, verb: m.isCredit ? 'Sold' : 'Bought', what, px: Math.abs(m.ncd), side: m.isCredit ? 'cr' : 'db', pnl: null, note: null });
  const now = markNow(m, q);
  if (now != null || m.pnl$ != null) out.push({ ymd: null, verb: 'Worth', what, px: now, side: null, pnl: m.pnl$ != null ? m.pnl$ : null, note: null });
  return out;
}

/**
 * The position's net entry per share across the rolls (fees included), what it is worth
 * now, and the position. Built from this ticket's entry plus what the rolls banked — the
 * same figure the card's break-evens use — so in and out always add up to the position,
 * also when a roll note is missing or the rolls turned a credit into a net debit.
 */
export function storyTotals(chain, m, q) {
  const banked = chain ? chain.banked || 0 : 0;
  const entryPos = m.ncd != null ? Number(m.ncd) + banked / (100 * (q || 1)) : null;   // + credit, − debit
  return {
    inPx: entryPos != null ? Math.abs(entryPos) : null, inSide: entryPos == null ? null : entryPos >= 0 ? 'cr' : 'db',
    outPx: markNow(m, q), outLabel: m.isCredit ? 'cost to close' : 'value now',
    position: m.pnl$ != null ? m.pnl$ + banked : null,
  };
}

/** The four tiles: Position · This spread · Banked (or Max profit) · Manage by. */
export function kpiTiles(chain, m, q, cushionPts, maxProfit$ = null) {
  const banked = chain ? chain.banked || 0 : 0;
  const pos = m.pnl$ != null ? m.pnl$ + banked : null;
  const tiles = [
    { id: 'position', label: 'Position', value: money(pos), sub: PACE[m.pace] || '', tone: tone(pos) },
    { id: 'spread', label: 'This spread', value: money(m.pnl$), sub: `${f2(m.ncd)} → ${f2(markNow(m, q))}`, tone: tone(m.pnl$) },
  ];
  if (chain && chain.links && chain.links.length) {
    const last = chain.links[chain.links.length - 1];
    tiles.push({ id: 'banked', label: chain.rolls > 1 ? `Banked in ${chain.rolls} rolls` : 'Banked in roll', value: money(banked),
      sub: chain.rolls > 1 ? `${chain.rolls} earlier tickets`
        : [day(last.expiry) || `TICKET-${last.ref}`, last.entry != null || last.closePx != null ? `${f2(last.entry)} → ${f2(last.closePx)}` : null].filter(Boolean).join(', '), tone: tone(banked) });
  } else {
    tiles.push({ id: 'maxProfit', label: 'Max profit', value: maxProfit$ != null && Number.isFinite(maxProfit$) ? `$${Math.round(maxProfit$).toLocaleString('en-US')}` : '—', sub: '', tone: null });
  }
  const manageYmd = m.nearExp && m.closeDte != null ? ymdAdd(m.nearExp, -m.closeDte) : null;
  const parts = [];
  if (m.daysToClose != null && Number.isFinite(m.daysToClose)) { const d = Math.round(m.daysToClose); parts.push(d < 0 ? `${-d} days past` : `${d} days`); }
  if (cushionPts != null && Number.isFinite(cushionPts)) parts.push(`${Math.round(Math.abs(cushionPts))} pts cushion`);
  tiles.push({ id: 'manage', label: 'Manage by', value: day(manageYmd) || '—', sub: parts.join(' · '), tone: null });
  return tiles;
}
