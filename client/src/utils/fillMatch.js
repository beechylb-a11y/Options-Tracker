// Turn TWS executions into combo fills, and match them to the tickets that asked.
//
// WHY THIS EXISTS. The Fills table records what came back, but nothing was filling
// it in: typing five leg prices off a TWS screen into a per-contract net is exactly
// the arithmetic that goes wrong at 11pm. TWS already has the executions — one row
// per LEG per partial fill — so the work is grouping them back into the combo that
// was sent and signing the net the way the ticket signs it.
//
// Pure on purpose. Everything here is arithmetic over the bridge's /api/executions
// payload, so the matching can be tested without TWS, a bridge or a database.
// (Oct 2026.)

import { parseStrikes } from './positionMatch';
import { fillVsMarket } from '../engine/fills';

const num = v => { const n = parseFloat(String(v ?? '')); return Number.isFinite(n) ? n : null; };

// SPXW and SPX are the same underlying as far as a ticket is concerned.
const symOf = u => { const s = String(u || '').toUpperCase(); return s === 'SPXW' ? 'SPX' : s; };

const gcd = (a, b) => (b ? gcd(b, a % b) : a);

// IB hands back "20261008 09:31:02", sometimes "20261008-09:31:02", sometimes with a
// timezone suffix. Split it rather than parse it: the date is the TWS session date
// already, and inventing a timezone conversion here would be a guess dressed up as
// a fact. Labelled as TWS-reported wherever it is shown.
export function execWhen(time) {
  const s = String(time || '').trim();
  const m = /^(\d{4})(\d{2})(\d{2})[\s\-T]*(\d{2}:\d{2}(?::\d{2})?)?/.exec(s);
  if (!m) return { date: '', time: '', key: s.replace(/\s+/g, '') };
  const date = `${m[1]}-${m[2]}-${m[3]}`;
  const clock = m[4] || '';
  return { date, time: clock, key: `${m[1]}${m[2]}${m[3]}${clock.replace(/:/g, '')}` };
}

// One tranche = the leg executions of a single combo fill. IB reports the legs of
// one partial fill under the same order at the same moment, so order + time is the
// grouping key. Two tranches of the same order stay separate rows, which is the
// whole point of the Fills table.
//
// WHICH ORDER (Oct 2026). An order placed in TWS itself — not by this app — comes
// back to the bridge's API client with orderId 0. The old key then fell back to
// the execution id, which is unique per LEG, so a four-leg condor would arrive as
// four one-leg "tranches", none a full match for the ticket's strikes. The order's
// permanent id is the same on every leg whoever placed it; failing that, the
// contract (symbol + expiry) at that moment stands in for the order.
export function orderKeyOf(e) {
  const oid = Number(e && e.orderId);
  if (oid > 0) return String(oid);
  const pid = Number(e && e.permId);
  if (pid > 0) return 'P' + pid;
  return 'C' + String(e && e.symbol || '?').toUpperCase() + '-' + String(e && e.expiry || '').slice(0, 8);
}
export function trancheOf(e) {
  const w = execWhen(e.time);
  return `${orderKeyOf(e)}@${w.key}`;
}

// Seconds since an arbitrary origin, from the TWS stamp — only ever differenced.
const secsOf = time => {
  const m = /^(\d{4})(\d{2})(\d{2})[\s\-T]*(\d{2}):(\d{2})(?::(\d{2}))?/.exec(String(time || '').trim());
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0)) / 1000 : null;
};
// "00020057.6ae1e1c9.02.01" → "00020057.6ae1e1c9": the same on every leg of one fill.
const execGroupOf = e => { const m = /^([0-9a-f]+\.[0-9a-f]+)\.\d+\.\d+$/i.exec(String(e && e.execId || '')); return m ? m[1] : null; };
const legIdOf = e => `${e.strike}|${String(e.right || '').toUpperCase()}|${String(e.expiry || '').slice(0, 8)}`;
// Legs of one combo fill can straddle a second boundary. A leg joins the open
// tranche of its order when it is within this many seconds of it and that tranche
// does not already hold the same contract (a repeat means the next partial fill).
const TRANCHE_GAP_S = 2;

/**
 * Group leg executions into combo tranches.
 *
 * Sign convention matches the ticket: a leg BOUGHT is money out (negative), a leg
 * SOLD is money in (positive), so the net is negative for a debit and positive for
 * a credit — the same signing the Decisions row and the Fills table use.
 */
export function comboTranches(executions) {
  const clean = [];
  for (const e of executions || []) {
    if (e.secType && e.secType !== 'OPT') continue;
    const qty = Math.abs(num(e.qty) || 0);
    const price = num(e.price);
    if (!(qty > 0) || price == null) continue;
    clean.push({ ...e, qty, price, _ok: orderKeyOf(e), _s: secsOf(e.time) });
  }
  clean.sort((a, b) => a._ok.localeCompare(b._ok) || (a._s ?? 0) - (b._s ?? 0)
    || String(execGroupOf(a) || '').localeCompare(String(execGroupOf(b) || '')));
  // Group the legs of each combo fill. TWS gives every leg of one fill the same
  // execution-id stem ("00020057.6ae1e1c9.02.01" → "00020057.6ae1e1c9"), so that is the
  // grouping when it is there; the time-and-gap rule is the fallback for payloads
  // without ids. (Oct 2026: IWM 278/280/283 filled 1 and 5 lots in the SAME second —
  // the order+second key put both under one id, the second overwrote the first, and
  // the 1-lot vanished from the reconcile screen.)
  const groups = [];
  let cur = null;
  for (const e of clean) {
    const g = execGroupOf(e);
    const fits = cur && cur.ok === e._ok && (g && cur.g
      ? cur.g === g
      : (e._s != null && cur.s != null && e._s - cur.s <= TRANCHE_GAP_S && !cur.ids.has(legIdOf(e))));
    if (!fits) { cur = { ok: e._ok, s: e._s, g, ids: new Set(), legs: [] }; groups.push(cur); }
    cur.ids.add(legIdOf(e));
    cur.legs.push(e);
  }
  // The key (and so the Fills id) stays order@second, as before, so fills already
  // recorded are still recognised. Only when two fills share that second do the EARLIER
  // ones get a suffix — the last one keeps the plain key, because the last one is what
  // the old code kept and may already be recorded under it.
  const byBase = new Map();
  groups.forEach(gr => { const k = trancheOf(gr.legs[0]); (byBase.get(k) || byBase.set(k, []).get(k)).push(gr); });
  const byTranche = new Map();
  for (const [base, grs] of byBase) {
    grs.forEach((gr, i) => {
      const key = i === grs.length - 1 ? base : `${base}#${gr.g || i + 1}`;
      byTranche.set(key, gr.legs);
    });
  }
  const out = [];
  for (const [key, legs] of byTranche) {
    const w = execWhen(legs[0].time);
    // Lots: the greatest common factor of the leg quantities. A 1/−2/+1 fly for two
    // lots arrives as 2/4/2 — a count of legs or a sum of quantities would read it
    // as four contracts and halve the net.
    const lots = legs.map(l => Math.round(l.qty)).reduce((a, b) => gcd(a, b), 0) || 1;
    const perLot = legs.reduce((a, l) =>
      a + (String(l.side).toUpperCase() === 'SLD' ? 1 : -1) * l.price * l.qty, 0) / lots;
    const strikes = [...new Set(legs.map(l => num(l.strike)).filter(s => s > 0))].sort((a, b) => a - b);
    out.push({
      key,
      orderId: legs[0].orderId ?? null,
      permId: legs[0].permId ?? null,
      orderRef: legs[0].orderRef || '',
      account: legs[0].account || '',
      underlying: symOf(legs[0].symbol),
      date: w.date, time: w.time,
      lots,
      netPrice: +perLot.toFixed(4),
      fees: +legs.reduce((a, l) => a + (num(l.commission) || 0), 0).toFixed(2),
      strikes,
      // Kept so a mismatch can be shown rather than silently rounded away.
      legs: legs.map(l => ({
        strike: num(l.strike), right: l.right || '', expiry: String(l.expiry || '').slice(0, 8),
        side: String(l.side || '').toUpperCase(), qty: Math.round(l.qty), price: l.price,
        commission: num(l.commission) || 0,
      })).sort((a, b) => a.strike - b.strike),
      execIds: legs.map(l => l.execId).filter(Boolean),
      // The combo quote the bridge read when TWS reported this fill (staged orders
      // only; null for anything else). Same signing as netPrice.
      quoteAtFill: (legs.find(l => l.quoteAtFill && l.quoteAtFill.mid != null) || {}).quoteAtFill || null,
    });
  }
  return out.sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time));
}

// The id the fill is written under. Built from the execution, not from the clock, so
// running reconcile twice over the same TWS day cannot double-count the entry — the
// second write is rejected by the Fills unique index.
export const fillIdFor = t => `TWS-${t.key}`;

/**
 * Match tranches to tickets.
 *
 * A ticket is matched on underlying plus strikes. `full` means every strike on the
 * ticket was in this tranche — the combo as sent. `partial` means some were, which
 * is either a legged-in entry or another ticket's order at overlapping strikes, and
 * is offered but never pre-ticked.
 *
 * @param tickets  [{ ticketRef, underlying, legs (strike string), qty, qtyFilled, limitPrice, ... }]
 * @param tranches comboTranches(...) output
 * @param seen     ids already in the Fills table, so a second run shows them as done
 */
export function matchTranches(tickets, tranches, seen = []) {
  const done = new Set(seen.map(String));
  const claimed = new Set();
  const rows = (tickets || []).map(t => {
    const ks = parseStrikes(t.legs ?? t.strikes);
    const want = new Set(ks);
    const cands = [];
    for (const tr of tranches) {
      if (symOf(tr.underlying) !== symOf(t.underlying)) continue;
      const hit = tr.strikes.filter(s => want.has(s));
      if (!hit.length) continue;
      const full = want.size > 0 && hit.length === want.size && tr.strikes.length === want.size;
      cands.push({
        ...tr,
        match: full ? 'full' : 'partial',
        recorded: done.has(fillIdFor(tr)),
        // Ask vs got, signed so worse is always less money to you.
        vsLimit: num(t.limitPrice) == null ? null : +(num(t.limitPrice) - tr.netPrice).toFixed(4),
        // More contracts than the ticket is still waiting on. Reported rather than
        // clamped: it means the lots were read wrong, or this fill belongs to a
        // different ticket, and both want a human rather than a round-down.
        overOutstanding: tr.lots > Math.max(0, (num(t.qty) || 0) - (num(t.qtyFilled) || 0)),
      });
    }
    // A full match wins over a partial one, and the earliest tranche first.
    cands.sort((a, b) => (a.match === b.match ? 0 : a.match === 'full' ? -1 : 1)
      || (a.date + a.time).localeCompare(b.date + b.time));
    cands.forEach(c => { if (c.match === 'full') claimed.add(c.key); });
    const filled = num(t.qtyFilled) || 0;
    return {
      ticket: t,
      outstanding: Math.max(0, (num(t.qty) || 0) - filled),
      candidates: cands,
    };
  });
  // Anything TWS reported that no ticket wanted. Shown, not hidden: an entry with no
  // ticket is either a trade logged nowhere or a close, and both are worth knowing.
  const unmatched = tranches.filter(tr =>
    !claimed.has(tr.key) && !rows.some(r => r.candidates.some(c => c.key === tr.key)));
  return { rows, unmatched };
}

// A fill outside the market at the moment it printed is written into the fill's notes,
// so the review can leave it out without anyone remembering to.
function marketNote(price, q) {
  const v = fillVsMarket(price, q);
  return v && v.suspect ? `PAPER-FILL SUSPECT: ${v.suspect} than the market (mid ${num(q.mid).toFixed(2)}, spread ${num(q.spread).toFixed(2)})` : '';
}

/** The Fills row a confirmed tranche becomes. */
export function fillPayload(ticket, tr, { qty, price, notes } = {}) {
  const q = num(qty) != null ? num(qty) : tr.lots;
  const p = num(price) != null ? num(price) : tr.netPrice;
  return {
    fillId: fillIdFor(tr),
    ticketRef: ticket.ticketRef,
    ticketTimestamp: ticket.timestamp || '',
    engine: ticket.engine || '',
    underlying: ticket.underlying || '',
    strategy: ticket.strategy || '',
    fillDate: tr.date,
    fillTime: tr.time,
    qtyFilled: q,
    qtyOrdered: num(ticket.qty) || 0,
    fillPrice: p,
    limitPrice: ticket.limitPrice ?? '',
    midAtSend: ticket.midAtSend ?? '',
    spreadAtSend: ticket.spreadAtSend ?? '',
    midAtFill: tr.quoteAtFill && tr.quoteAtFill.mid != null ? tr.quoteAtFill.mid : '',
    spreadAtFill: tr.quoteAtFill && tr.quoteAtFill.spread != null ? tr.quoteAtFill.spread : '',
    feesUsd: tr.fees || '',
    orderRef: tr.orderRef || (tr.orderId != null ? String(tr.orderId) : ''),
    account: ticket.account || tr.account || '',
    notes: [notes || (tr.match === 'partial' ? 'Partial strike match — confirmed by hand' : ''), marketNote(p, tr.quoteAtFill)].filter(Boolean).join(' · '),
  };
}

// A fill typed by hand (Oct 2026): for an order that filled on a day the app never
// pulled TWS (the executions call only sees today's), or one filled away from TWS.
// Same row as a reconciled fill. The id is unique per entry, so it can never collide
// with a TWS fill id; the note says it was typed, so a review can tell the two apart.
// price is per contract and unsigned; side ('cr' | 'db') signs it like the ticket.
export function ticketSide(ticket) {
  const lim = num(ticket && ticket.limitPrice);
  const ent = num(ticket && (ticket.entryPrice ?? ticket.netCreditDebit));
  const v = lim != null && lim !== 0 ? lim : ent;
  return v != null && v < 0 ? 'db' : 'cr';
}
export function manualFillPayload(ticket, { qty, price, side, date, time, notes } = {}, now = Date.now()) {
  const q = num(qty), p = num(price);
  if (!(q > 0) || p == null || !(Math.abs(p) > 0)) return null;
  const sd = side === 'db' || side === 'cr' ? side : ticketSide(ticket);
  return {
    fillId: `MANUAL-${ticket.ticketRef}-${now}`,
    ticketRef: ticket.ticketRef,
    ticketTimestamp: ticket.timestamp || '',
    engine: ticket.engine || '',
    underlying: ticket.underlying || '',
    strategy: ticket.strategy || '',
    fillDate: date || '',
    fillTime: time || '',
    qtyFilled: q,
    qtyOrdered: num(ticket.qty) || 0,
    fillPrice: +(sd === 'db' ? -Math.abs(p) : Math.abs(p)).toFixed(4),
    limitPrice: ticket.limitPrice ?? '',
    midAtSend: ticket.midAtSend ?? '',
    spreadAtSend: ticket.spreadAtSend ?? '',
    feesUsd: '',
    orderRef: '',
    account: ticket.account || '',
    notes: notes || 'Entered by hand',
  };
}

// The ticket's position as TWS holds it now (Oct 2026). TWS keeps only the current
// session's executions, so an order that filled yesterday has nothing to reconcile
// against — but the position is still there, with IB's average cost per leg. Same
// underlying and the same strike set as the ticket = this ticket's fill. The price is
// IB's average cost, which includes commission, so it reads a cent or so worse than
// the fill itself; it is offered as a hand entry the user confirms, never written
// on its own. structures: /api/positions' structures.
export function positionForTicket(ticket, structures) {
  const want = [...new Set(parseStrikes(ticket && (ticket.legs ?? ticket.strikes)))].sort((a, b) => a - b);
  if (!want.length) return null;
  for (const st of structures || []) {
    if (symOf(st.underlying) !== symOf(ticket.underlying)) continue;
    const ks = [...new Set((st.strikes || []).map(Number))].sort((a, b) => a - b);
    if (ks.length !== want.length || ks.some((k, i) => Math.abs(k - want[i]) > 1e-6)) continue;
    const net = num(st.netCreditDebit);
    const qty = num(st.contracts);
    if (net == null || !(Math.abs(net) > 0) || !(qty > 0)) continue;
    return { qty, price: Math.abs(net), side: net >= 0 ? 'cr' : 'db', expiry: (st.expiries || [st.expiry]).filter(Boolean).join('/') };
  }
  return null;
}

/**
 * The TWS fills that CLOSED a ticket (Oct 2026). The Sell ticket used to record the
 * close at the tranche's target price and an estimated commission — IWM 278/280/283
 * was recorded sold at 0.54 when TWS sold it at 0.52. These are the combo fills on the
 * ticket's strikes, on the other side from the entry, on or after the entry date, and
 * not already recorded (their key is written into the close's notes).
 *
 * @param tranches  comboTranches() output
 * @param t         { underlying, strikes:[], isCredit, entryDate 'YYYY-MM-DD', recordedNotes:[] }
 * @returns { tranches, qty, avgPrice (per share, close side, positive), exitFees, time, keys } | null
 */
export function closingFills(tranches, { underlying, strikes = [], isCredit, entryDate = '', recordedNotes = [] } = {}) {
  const want = [...new Set((strikes || []).map(Number).filter(x => x > 0))].sort((a, b) => a - b).join('/');
  // Exact keys only: the last fill in a second has the plain key, which is a prefix of
  // the others' suffixed keys, so a substring test would skip the wrong ones.
  const done = new Set((recordedNotes || []).join(' ').split(/[\s\[\],]+/).filter(Boolean));
  const mine = (tranches || []).filter(tr =>
    symOf(tr.underlying) === symOf(underlying)
    && tr.strikes.join('/') === want
    // A fill with legs on two expiries is a roll, not a close (Dec 2026): a roll out in
    // time keeps the strikes, so on a net debit it would pass as a close at the roll's net.
    && expiriesOf(tr).length < 2
    // Entry was a credit (+): the close is a debit (−). Entry a debit: the close is a credit.
    && (isCredit ? tr.netPrice < 0 : tr.netPrice > 0)
    && (!entryDate || tr.date >= entryDate)
    && !done.has(tr.key));
  if (!mine.length) return null;
  const qty = mine.reduce((a, tr) => a + tr.lots, 0);
  const avg = mine.reduce((a, tr) => a + Math.abs(tr.netPrice) * tr.lots, 0) / qty;
  return {
    tranches: mine, qty, avgPrice: +avg.toFixed(4),
    exitFees: +mine.reduce((a, tr) => a + (tr.fees || 0), 0).toFixed(2),
    time: mine[mine.length - 1].time, date: mine[mine.length - 1].date,
    keys: mine.map(tr => tr.key),
  };
}

/**
 * Last resort for a close whose fills TWS no longer hands out (Nov 2026): a FILLED
 * completed order (bridge /api/completed-orders, up to 7 days) on the same strikes,
 * on or after the entry date, in the closing direction. A credit position closes for
 * a debit: BUY at a positive limit (or SELL at a negative one); a debit position the
 * other way. The price is the order's LIMIT — what TWS filled it at may have been
 * better — so the ticket asks for confirmation.
 */
export function closingFromCompleted(orders, { underlying, strikes = [], isCredit, entryDate = '' } = {}) {
  const want = [...new Set((strikes || []).map(Number).filter(x => x > 0))].sort((a, b) => a - b).join('/');
  const since = String(entryDate || '').slice(0, 10).replace(/-/g, '');
  const filled = o => /^filled$/i.test(o.status || '') || /^filled/i.test(o.completedStatus || '');
  const ymd = o => (/^(\d{8})/.exec(String(o.completedTime || '').trim()) || [])[1] || '';
  const mine = (orders || []).filter(o => {
    if (!filled(o) || symOf(o.symbol) !== symOf(underlying) || o.lmtPrice == null || !o.resolved) return false;
    const ks = [...new Set((o.legs || []).map(l => Number(l.strike)).filter(x => x > 0))].sort((a, b) => a - b).join('/');
    if (ks !== want) return false;
    if (since && ymd(o) < since) return false;
    const debit = (o.action === 'BUY' && o.lmtPrice > 0) || (o.action === 'SELL' && o.lmtPrice < 0);
    return isCredit ? debit : !debit;
  }).sort((a, b) => String(a.completedTime).localeCompare(String(b.completedTime)));
  if (!mine.length) return null;
  const last = mine[mine.length - 1];
  const qty = mine.reduce((a, o) => a + (Number(o.filledQuantity) || Number(o.totalQuantity) || 0), 0);
  const avg = mine.reduce((a, o) => a + Math.abs(o.lmtPrice) * (Number(o.filledQuantity) || Number(o.totalQuantity) || 0), 0) / (qty || 1);
  const t = String(last.completedTime || '').trim();
  return {
    qty, avgPrice: +avg.toFixed(4), fromCompleted: true,
    date: t.slice(0, 4) && `${t.slice(0, 4)}-${t.slice(4, 6)}-${t.slice(6, 8)}`, time: (/\d{2}:\d{2}(:\d{2})?/.exec(t) || [''])[0].slice(0, 5),
    keys: mine.map(o => `co:${o.permId}`), action: last.action,
  };
}

// ── Rolls (Dec 2026) ──
const expiriesOf = tr => [...new Set((tr.legs || []).map(l => l.expiry).filter(Boolean))].sort();
const legNet = (legs, lots) => legs.reduce((a, l) => a + (l.side === 'SLD' ? 1 : -1) * l.price * l.qty, 0) / (lots || 1);
const legFees = legs => legs.reduce((a, l) => a + (Number(l.commission) || 0), 0);
const isoOf = ymd => (/^\d{8}$/.test(ymd) ? `${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6, 8)}` : '');
const daysApart = (a, b) => Math.abs(Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 864e5;
// "-1 7460C 20270115 / +1 7625C 20270115": the ticket's Legs line, per lot.
const legsLine = (legs, lots) => legs.slice().sort((a, b) => a.strike - b.strike)
  .map(l => `${l.side === 'SLD' ? '-' : '+'}${Math.round(l.qty / (lots || 1))} ${l.strike}${l.right} ${l.expiry}`).join(' / ');
const strikeSet = legs => [...new Set(legs.map(l => l.strike).filter(s => s > 0))].sort((a, b) => a - b);

/**
 * The TWS fill(s) that ROLLED a ticket out in time (Dec 2026). SPX 7460/7625 was rolled
 * 8 Jan → 15 Jan as one four-leg combo in TWS; the Roll tab only had live quotes to fill
 * its prices from, so the record would have been a mid, not what TWS traded.
 *
 * Two shapes are recognised, both on or after the entry date and not yet recorded:
 *   1. one combo with legs on two expiries — the ticket's strikes on the old expiry,
 *      on the closing side, and the new legs on the other expiry;
 *   2. two orders — a close on the ticket's strikes (one expiry), then an opening fill
 *      on the same side as the entry, on a later expiry, the same day or after.
 *
 * @param tranches  comboTranches() output
 * @param t         { underlying, strikes:[], isCredit, entryDate 'YYYY-MM-DD', recordedNotes:[] }
 * @returns { shape: 'combo'|'two', qty, closeAt (close side, positive), openAt (positive),
 *            openSide 'cr'|'db', oldExpiry, expiry 'YYYY-MM-DD', newStrikes:[], closeFees,
 *            openFees, legsLine (the new ticket's Legs line), date, time, keys:[] } | null — the latest roll found.
 */
export function rollFills(tranches, { underlying, strikes = [], isCredit, entryDate = '', recordedNotes = [] } = {}) {
  const want = [...new Set((strikes || []).map(Number).filter(x => x > 0))].sort((a, b) => a - b).join('/');
  const done = new Set((recordedNotes || []).join(' ').split(/[\s\[\],]+/).filter(Boolean));
  const pool = (tranches || []).filter(tr => symOf(tr.underlying) === symOf(underlying)
    && (!entryDate || tr.date >= entryDate) && !done.has(tr.key) && Array.isArray(tr.legs) && tr.legs.length);
  const closes = net => (isCredit ? net < 0 : net > 0);
  const found = [];
  // 1. one combo across two expiries
  for (const tr of pool) {
    const ex = expiriesOf(tr);
    if (ex.length !== 2) continue;
    for (const oldEx of ex) {
      const oldLegs = tr.legs.filter(l => l.expiry === oldEx);
      const newLegs = tr.legs.filter(l => l.expiry !== oldEx);
      if (strikeSet(oldLegs).join('/') !== want) continue;
      const closeNet = legNet(oldLegs, tr.lots), openNet = legNet(newLegs, tr.lots);
      if (!closes(closeNet)) continue;
      found.push({ shape: 'combo', qty: tr.lots, closeAt: +Math.abs(closeNet).toFixed(2), openAt: +Math.abs(openNet).toFixed(2),
        openSide: openNet >= 0 ? 'cr' : 'db', oldExpiry: oldEx, expiry: isoOf(newLegs[0].expiry), newStrikes: strikeSet(newLegs),
        closeFees: +legFees(oldLegs).toFixed(2), openFees: +legFees(newLegs).toFixed(2), legsLine: legsLine(newLegs, tr.lots),
        date: tr.date, time: tr.time, keys: [tr.key] });
      break;
    }
  }
  // 2. a close, then an opening fill on a later expiry
  for (const c of pool) {
    const ex = expiriesOf(c);
    if (ex.length !== 1 || c.strikes.join('/') !== want || !closes(c.netPrice)) continue;
    const o = pool.find(tr => tr !== c && expiriesOf(tr).length === 1 && expiriesOf(tr)[0] > ex[0]
      && (tr.date + tr.time) >= (c.date + c.time) && daysApart(c.date, tr.date) <= 7
      && (isCredit ? tr.netPrice > 0 : tr.netPrice < 0) && tr.lots === c.lots && tr.legs.length === c.legs.length);
    if (!o) continue;
    found.push({ shape: 'two', qty: c.lots, closeAt: +Math.abs(c.netPrice).toFixed(2), openAt: +Math.abs(o.netPrice).toFixed(2),
      openSide: o.netPrice >= 0 ? 'cr' : 'db', oldExpiry: ex[0], expiry: isoOf(expiriesOf(o)[0]), newStrikes: o.strikes,
      closeFees: +legFees(c.legs).toFixed(2), openFees: +legFees(o.legs).toFixed(2), legsLine: legsLine(o.legs, o.lots),
      date: o.date, time: o.time, keys: [c.key, o.key] });
  }
  if (!found.length) return null;
  return found.sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time))[found.length - 1];
}
