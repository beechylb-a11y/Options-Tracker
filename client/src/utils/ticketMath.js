// Order-ticket arithmetic shared by the BUY side (profit-taker ladder on the engine)
// and the SELL side (tranche close / 45DTE roll). Pure functions, no React.
//
// Conventions — the one thing to get right:
//   ncd     per-share net as the app stores it: POSITIVE = credit received,
//           NEGATIVE = debit paid  (Decisions col AH "Net Debit/Credit").
//   price   what you type as a combo limit, always a positive magnitude, with
//           a side: a credit trade CLOSES for a debit, a debit trade for a credit.
//   IBKR    a combo you BUY carries a SIGNED price: debit positive, credit
//           negative (BUY SPX fly @ 1.50, BUY iron condor @ -3.40). The attached
//           profit taker is the opposite side at  entry + profit/share,  the stop at
//           entry − loss/share. One rule for both credit and debit, which is why it
//           makes a quick check against what TWS pre-fills.
//
// Targets are a % of MAX PROFIT (same basis as the engine's old ProfitScale), not a
// % of the entry price. For credit spreads the two coincide; for debit flies they
// diverge badly — 50% of a 1.50 debit is +0.75, 50% of a 3.50 max profit is +1.75.
// IBKR's percentage preset works off the parent price, so the ticket shows both.

import { exitRuleFor } from '../engine/data';

export const MULT = 100;

const num = v => { const n = parseFloat(String(v ?? '').replace(/[$,]/g, '')); return isFinite(n) ? n : null; };
export const round2 = x => Math.round(x * 100) / 100;

// Snap to a cent. Combos (the only way these tickets trade) price in $0.01 on
// SPX/XSP as well as ETFs — a 0.64 fly fill proves it — so snapping index combos
// to 0.05 turned a +50% target on 0.64 into 0.95 instead of 0.96 (Sep 2026).
export function snap(price, tick = 0.01) {
  if (!isFinite(price)) return price;
  return round2(Math.round(price / tick) * tick);
}

export function defaultTick() { return 0.01; }

// What was GOT, not what was asked (Oct 2026). A ticket logs the price it was sent
// at; once fills are recorded the position's entry is their average (avgEntry from
// /api/open-positions, or the caller's own average of the Fills rows). The QQQ
// 699/709/805/815 condor was logged at 5.81 and filled at 2.50 — the Sell ticket
// still priced its 50% target off 5.81 (buy back at 2.79, a LOSS shown as +52%).
//
// Max profit / max risk move with the fill too. For the shapes where they follow
// from the strikes and the net — credit condors and iron flies, verticals — they are
// recomputed; otherwise both shift one-for-one with the change in net (true of any
// single-expiry structure: its expiry payoff is intrinsic + net). Idempotent: a row
// already converted is returned as is.
export function withEntryFill(row, fill = null) {
  if (!row || row._entryFromFills) return row;
  const avg = num(fill && fill.avgEntry != null ? fill.avgEntry : row.avgEntry);
  const qf = num(fill && fill.qtyFilled != null ? fill.qtyFilled : row.qtyFilled);
  if (!(qf > 0) || avg == null || avg === 0) return row;
  const pick = (...ks) => { for (const k of ks) if (row[k] !== undefined && row[k] !== '' && row[k] !== null) return row[k]; return ''; };
  const asked = num(pick('entryPrice', 'Net Debit/Credit', 'netCreditDebit'));
  const qty = num(pick('qty', 'Contracts', 'Qty')) || qf;
  const strat = String(pick('strategy', 'Strategy'));
  const ks = [...new Set(String(pick('legs', 'Wing Strikes')).split(/[\/,]/).map(x => parseFloat(x)).filter(x => isFinite(x) && x > 0))].sort((a, b) => a - b);
  let mp = num(pick('maxProfit', 'Max Profit')), mr = num(pick('maxRisk', 'Max Risk'));
  const per = MULT * qty, c = Math.abs(avg);
  if (avg > 0 && ks.length === 4 && /iron condor|iron butterfly|iron fly|chicken condor/i.test(strat)) {
    const w = Math.max(ks[1] - ks[0], ks[3] - ks[2]);
    if (w > c) { mp = c * per; mr = (w - c) * per; }
  } else if (ks.length === 2 && /put spread|call spread|vertical/i.test(strat)) {
    const w = ks[1] - ks[0];
    if (w > c) { mp = (avg > 0 ? c : w - c) * per; mr = (avg > 0 ? w - c : c) * per; }
  } else if (asked != null && Math.sign(asked) === Math.sign(avg)) {
    const d = (avg - asked) * per;
    if (mp != null && mp + d > 0) mp = mp + d;
    if (mr != null && mr - d > 0) mr = mr - d;
  }
  const out = { ...row, entryPrice: avg, askedEntry: asked, _entryFromFills: true };
  if (mp != null) { out.maxProfit = +mp.toFixed(2); if ('Max Profit' in row) out['Max Profit'] = out.maxProfit; }
  if (mr != null) { out.maxRisk = +mr.toFixed(2); if ('Max Risk' in row) out['Max Risk'] = out.maxRisk; }
  if ('Net Debit/Credit' in row) out['Net Debit/Credit'] = avg;
  return out;
}

/** Quantity-weighted average of Fills rows (sheet headers), signed like the ticket. */
export function avgOfFills(fills) {
  let q = 0, v = 0;
  for (const f of fills || []) {
    const qq = num(f['Qty Filled'] ?? f.qtyFilled), p = num(f['Fill Price'] ?? f.fillPrice);
    if (qq > 0 && p != null) { q += qq; v += qq * p; }
  }
  return q > 0 ? { avgEntry: +(v / q).toFixed(4), qtyFilled: q } : null;
}

// Normalise whatever the caller holds — a Journal decision row (sheet headers), an
// OpenPositions row (camelCase), or the engine's live inputs — into one shape.
export function normalisePosition(src = {}) {
  const g = (...keys) => { for (const k of keys) if (src[k] !== undefined && src[k] !== '') return src[k]; return ''; };
  const qty = num(g('qty', 'Contracts', 'Qty')) || 1;
  const qtyClosedKnown = num(g('qtyClosed'));
  const qtyOpen = num(g('qtyOpen'));
  const ncd = num(g('entryPrice', 'Net Debit/Credit', 'netCreditDebit'));
  const maxProfitPos = num(g('maxProfit', 'Max Profit'));
  const maxRiskPos = num(g('maxRisk', 'Max Risk'));
  const rawStrat = String(g('strategy', 'Strategy'));
  const parts = rawStrat.split(' - ');
  const stratName = parts.length > 2 ? parts.slice(1, -1).join(' - ') : rawStrat;
  const ts = String(g('Timestamp', 'timestamp'));
  return {
    ticketRef: num(g('ticketRef', '_rowIndex')),
    timestamp: ts,
    entryDate: String(g('entryDate')) || ts.split('T')[0] || '',
    engine: String(g('engine', 'Engine')) || '',
    underlying: String(g('underlying', 'Underlying')).toUpperCase(),
    strategy: stratName,
    strategyRaw: rawStrat,
    legs: String(g('legs', 'Wing Strikes')),
    account: String(g('account', 'Account')),
    qty,
    qtyOpen: qtyOpen != null ? qtyOpen : Math.max(0, qty - (qtyClosedKnown || 0)),
    realised: num(g('realisedPnl')) || 0,
    ncd,                                           // per share, + credit / − debit
    isCredit: ncd != null ? ncd > 0 : null,
    // A rolled ticket's running credit across every roll so far ("cumulative basis
    // 4.72 cr" in its notes). Its own entry (ncd) is only the current legs' price, so
    // a second roll's cumulative basis builds on this, not on ncd.
    priorBasis: basisFromNotes(g('notes', 'Notes')),
    maxProfitPerContract: maxProfitPos != null && qty ? maxProfitPos / qty : null,
    maxRiskPerContract: maxRiskPos != null && qty ? maxRiskPos / qty : null,
    // What a "% target" is a percentage OF (Sep 2026):
    //   'entry' — return on the premium: bought at 0.64, +50% = sell at 0.96. The
    //             0DTE default, and exactly what a TWS % profit-taker preset does.
    //   'max'   — % of max profit, the 45DTE convention (manage winners at 50%).
    // For credit trades the two are the same number (max profit = the credit).
    // Per strategy since Oct 2026: a 45DTE calendar is managed on its DEBIT (tastylive
    // 25% of debit), every other 45DTE structure on max profit. See EXIT_RULES.
    basis: src.basis || exitRuleFor(String(g('engine', 'Engine')), stratName).basis,
  };
}

// Base every % target is taken of, per share.
export function targetBase(pos) {
  return pos.basis === 'entry' ? Math.abs(pos.ncd || 0) : maxProfitPerShare(pos);
}

// Realised or prospective P&L as a % of the ENTRY premium, whatever the target
// basis: bought 0.64, sold 0.96 = +50%; sold 3.40 cr, bought back 1.70 = +50%.
export function pnlPct(pos, price) {
  const e = Math.abs(pos.ncd || 0);
  if (!e || !isFinite(price)) return null;
  return ((pos.isCredit ? e - price : price - e) / e) * 100;
}

// Largest % target the structure can reach (debit fly: max profit / debit).
export function maxTargetPct(pos) {
  const base = targetBase(pos), mp = maxProfitPerShare(pos);
  return base > 0 ? (mp / base) * 100 : null;
}

// Max profit per SHARE — the base every % target is taken of. Falls back to the
// entry magnitude when the ticket carries no Max Profit (manual / legacy tickets):
// right for credit spreads, conservative for debit flies.
export function maxProfitPerShare(pos) {
  if (pos.maxProfitPerContract != null && pos.maxProfitPerContract > 0) return pos.maxProfitPerContract / MULT;
  return Math.abs(pos.ncd || 0);
}

// % of max profit → closing limit (positive magnitude). Negative % = a loss exit.
export function targetToPrice(pos, pct) {
  const e = Math.abs(pos.ncd || 0), mp = targetBase(pos);
  const profit = mp * (pct / 100);
  return pos.isCredit ? e - profit : e + profit;
}

// Stop: loss as a % of the ENTRY price, not of max profit. Credit: 100% = close for
// 2x the credit. Debit: 50% = close for half the debit. Measuring a debit fly's stop
// against max profit produced negative closing prices (Sep 2026).
export function stopToPrice(pos, lossPct) {
  const e = Math.abs(pos.ncd || 0), l = e * Math.abs(lossPct) / 100;
  return pos.isCredit ? e + l : Math.max(0, e - l);
}

// Closing limit → % of max profit (inverse of the above).
export function priceToTarget(pos, price) {
  const e = Math.abs(pos.ncd || 0), mp = targetBase(pos);
  if (!mp) return null;
  const profit = pos.isCredit ? e - price : price - e;
  return (profit / mp) * 100;
}

// Gross P&L in $ for closing `qty` contracts at `price` (positive magnitude).
export function pnlAt(pos, price, qty) {
  const e = Math.abs(pos.ncd || 0);
  const perShare = pos.isCredit ? e - price : price - e;
  return round2(perShare * MULT * qty);
}

// Round-trip-free: fees for ONE side of the trade (this close), per contract per leg.
export function legCount(legs) {
  const n = String(legs || '').split(/[\/|,\s]+/).map(Number).filter(x => x > 0).length;
  return n || 1;
}
export function feesFor(qty, legs, perLegContract) {
  return round2((Number(qty) || 0) * legCount(legs) * (Number(perLegContract) || 0));
}

// IBKR combo lines for an entry + a closing target. Returned as display strings so
// the ticket and the log notes say the same thing.
export function ibkrLines(pos, closePrice) {
  const e = Math.abs(pos.ncd || 0);
  const signedEntry = pos.isCredit ? -e : e;            // BUY-combo convention
  const signedClose = pos.isCredit ? -closePrice : closePrice;
  const f = x => (x < 0 ? '−' : '') + Math.abs(x).toFixed(2);
  return {
    buyConv: `BUY combo @ ${f(signedEntry)}  →  SELL LMT @ ${f(signedClose)}`,
    sellConv: pos.isCredit
      ? `SELL combo @ ${e.toFixed(2)} cr  →  BUY LMT @ ${closePrice.toFixed(2)} db`
      : `BUY combo @ ${e.toFixed(2)} db  →  SELL LMT @ ${closePrice.toFixed(2)} cr`,
    offset: round2(signedClose - signedEntry),          // what TWS's offset field needs
    offsetPctOfEntry: e ? ((Math.abs(closePrice - e)) / e) * 100 : null,
  };
}

// Split `qty` contracts across target %s as evenly as possible, remainder to the
// FIRST tranches (bank early, let the runner be the small one).
export function ladder(qty, pcts) {
  const n = Math.max(1, Math.min(pcts.length, qty));
  const use = pcts.slice(0, n);
  const base = Math.floor(qty / n), extra = qty % n;
  return use.map((pct, i) => ({ qty: base + (i < extra ? 1 : 0), pct }));
}

// Two-tranche default from a strategy's exit rule: its target and the next chip
// above it (or below, when the target is the top chip). Iron condor 50/75,
// calendar 15/25, iron fly 25/50. No rule chips → the caller's fallback.
export function ruleLadderPcts(rule, fallback) {
  const chips = rule && Array.isArray(rule.chips) ? rule.chips : null;
  if (!chips || !chips.length) return fallback;
  const i = chips.indexOf(rule.target);
  if (i < 0) return [rule.target];
  return i < chips.length - 1 ? [chips[i], chips[i + 1]] : (i > 0 ? [chips[i - 1], chips[i]] : [chips[i]]);
}

export const LADDER_PRESETS = {
  '0DTE':  { label: 'Thirds — 25 / 50 / 75', pcts: [25, 50, 75] },
  '45DTE': { label: '45DTE — half @ 50, runner @ 75', pcts: [50, 75] },
  single50:{ label: 'Single — 50%', pcts: [50] },
  fly:     { label: 'Fly — 30 / 50 / 70', pcts: [30, 50, 70] },
};

// Roll arithmetic. closeAt = debit/credit to take the old legs off (magnitude, same
// side rules as a close); openAt = the new structure's per-share net in ncd sign
// (+ credit / − debit). Net roll is what the IBKR roll combo prices at.
//
// In a partial roll (some legs carry across untouched) closeAt / openNcd are what TWS
// actually traded — the MOVED legs only; the roll combo never touches the carried
// ones. carriedNcd is the carried legs' own entry price (per share, + credit / −
// debit). They are booked as if closed and re-opened at that same price, so the old
// ticket realises only what the moved legs made (closeFull) and the new ticket's
// basis carries their entry (openFull); the net roll is unchanged.
//
// Without it, a QQQ 699/709/805/815 condor (2.44 cr) rolled 805/815 → 755/765
// (0.22 db / 2.49 cr) banked 2.22 a lot on the old ticket and opened the new
// four-leg condor at 2.49 — so the check-up read −$1,250 and "stop hit" against a
// TWS P&L of −$620. With the puts' 1.28 cr carried: old closes at 1.50 (+0.94 a lot,
// TWS realised $472), new opens at 3.77 (TWS avg 3.745). (Oct 2026.)
export function basisFromNotes(notes) {
  const m = /cumulative basis ([\d.]+) (cr|db)/i.exec(String(notes || ''));
  return m ? (m[2].toLowerCase() === 'cr' ? 1 : -1) * Number(m[1]) : null;
}

export function rollSummary(pos, qty, closeAt, openNcd, carriedNcd = 0) {
  const c = Number(carriedNcd) || 0;
  const closeFull = round2(pos.isCredit ? closeAt + c : closeAt - c);  // close-side units, like closeAt
  const openFull = round2(openNcd + c);
  const realised = pnlAt(pos, closeFull, qty);
  const closeSigned = pos.isCredit ? -closeAt : closeAt;  // cash in (+) / out (−) per share
  const net = round2(closeSigned + openNcd);              // + = roll for a credit
  const prior = pos.priorBasis != null ? pos.priorBasis : (pos.ncd || 0);
  const cumulative = round2(prior + net);                  // running basis across every roll
  return { realised, net, cumulative, closeFull, openFull };
}

// Net entry price, per share per ONE unit (+ credit / − debit), of the TWS legs at
// the given strikes — what a partial roll carries across. Reads the bridge's
// /api/positions raw legs (perShare = avgCost ÷ multiplier, which includes IBKR's
// commission: a 709P sold at 6.62 shows 6.614). null when any strike is missing.
export function carriedFromTws(rawLegs, underlying, strikes, expiry = '') {
  const want = (strikes || []).map(Number).filter(x => x > 0);
  if (!want.length) return null;
  const exp = String(expiry || '').replace(/-/g, '');
  const pool = (rawLegs || []).filter(l => String(l.underlying).toUpperCase() === String(underlying).toUpperCase()
    && (!exp || String(l.expiry) === exp));
  const picked = [];
  for (const s of want) {
    const l = pool.find(x => Number(x.strike) === s && !picked.includes(x));
    if (!l) return null;
    picked.push(l);
  }
  const lots = Math.min(...picked.map(l => Math.abs(Number(l.qty)) || 0)) || 1;
  const net = picked.reduce((a, l) => a + -Math.sign(l.qty) * (Number(l.perShare) || 0) * Math.abs(l.qty), 0) / lots;
  return round2(net);
}

// Exit plans persisted per ticket (keyed by the Decisions Timestamp — present on the
// engine at log time AND on the row afterwards), so a ladder set at entry is the
// ladder the sell ticket opens with.
const PLAN_KEY = ts => `exitPlan:${ts}`;
export function savePlan(ts, plan) {
  if (!ts) return;
  try { localStorage.setItem(PLAN_KEY(ts), JSON.stringify(plan)); } catch (e) { /* storage off */ }
}
export function loadPlan(ts) {
  if (!ts) return null;
  try { const s = localStorage.getItem(PLAN_KEY(ts)); return s ? JSON.parse(s) : null; } catch (e) { return null; }
}

export function planText(pos, rows, stopPct, closeBy = null, hold = false) {
  const lines = hold ? ['  Hold to expiry: no profit-target order (cash-settled at the close)'] : [];
  lines.push(...rows.map((r, i) => {
    const p = targetToPrice(pos, r.pct);
    return `  T${i + 1}: ${r.qty}x @ ${p.toFixed(2)} ${pos.isCredit ? 'db' : 'cr'} (+${r.pct}% ${pos.basis === 'entry' ? 'on entry' : 'of max profit'}, +$${pnlAt(pos, p, r.qty).toFixed(0)})`;
  }));
  if (stopPct) {
    const sp = stopToPrice(pos, stopPct);
    lines.push(`  Stop: all @ ${sp.toFixed(2)} ${pos.isCredit ? 'db' : 'cr'} (lose ${Math.abs(stopPct)}% of entry, ${pnlAt(pos, sp, 1).toFixed(0)}/ct)`);
  }
  if (closeBy && closeBy.closeDte) {
    lines.push(`  Close by: ${closeBy.closeDte} DTE${closeBy.closeLeg ? ' on the ' + closeBy.closeLeg : ''}${closeBy.date ? ` (${closeBy.date})` : ''}, whatever the P&L`);
  }
  if (closeBy && closeBy.closeEt) {
    lines.push(`  Close by: ${closeBy.closeEt} ET, whatever the P&L (time exit)`);
  }
  return '--- Exit plan ---\n' + lines.join('\n');
}
