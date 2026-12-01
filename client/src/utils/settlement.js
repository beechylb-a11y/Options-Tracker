// ── Cash settlement from TWS (Dec 2026) ──
//
// An expired cash-settled ticket had to be recorded by hand: the Sell ticket asked
// for "the settlement value" and left the arithmetic to the trader. The RUT
// 2745/2760/2780 fly of 1 Dec showed +$255 open P&L (leg mids frozen at the bell)
// while TWS had settled it at 8.94 (+$370). The settlement is just the legs'
// intrinsic value at the index close, so the ticket can pull it the way it pulls
// TWS fills: legs from the ticket's "Legs:" line (or TWS's positions), the close
// from TWS's daily bar for the expiry date.
//
// PM-settled only: SPXW, XSP and RUTW weeklies settle on the 16:00 close. The
// third-Friday SPX / RUT monthlies (class SPX / RUT, not SPXW / RUTW) settle on the
// next morning's opening print instead (XSP has AM monthlies too) — the result says
// so when the expiry is a third Friday. VIX settles on its own opening quotation (VRO) and NDX isn't a
// bridge contract, so both stay hand-typed.
import { legsFromNotes, matchTicketLegs } from './positionMatch';
import { closeOn } from '../engine/shadow';

// Ticket underlying → the index the bridge asks history for.
const INDEX = { SPX: 'SPX', SPXW: 'SPX', XSP: 'XSP', RUT: 'RUT', RUTW: 'RUT' };
export const settlementIndex = u => INDEX[String(u || '').trim().toUpperCase()] || null;

/** Third Friday of its month (the AM-settled monthly expiry). ymd = 'YYYYMMDD'. */
export function isThirdFriday(ymd) {
  const s = String(ymd || '');
  const d = new Date(Date.UTC(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8)));
  return d.getUTCDay() === 5 && d.getUTCDate() >= 15 && d.getUTCDate() <= 21;
}

const r2 = v => Math.round(v * 100) / 100;

/**
 * Intrinsic value of the structure at `close`, per share, per lot.
 * @param legs [{ strike, right: 'C'|'P', qty (signed, per lot) }]
 * @returns { value (signed: + you'd receive, − you'd pay), parts: [{ strike, right, qty, intrinsic }] }
 */
export function settlementValue(legs, close) {
  const S = Number(close);
  const parts = (legs || []).map(l => {
    const k = Number(l.strike);
    const intrinsic = r2(Math.max(0, String(l.right).toUpperCase() === 'C' ? S - k : k - S));
    return { strike: k, right: String(l.right).toUpperCase(), qty: Number(l.qty), intrinsic };
  });
  const value = r2(parts.reduce((a, p) => a + p.qty * p.intrinsic, 0));
  return { value, parts };
}

/** The ticket's "Settled @" number: what closing would have been, as a positive price. */
export const settlementFill = (value, isCredit) => r2(Math.max(0, isCredit ? -value : value));

/** "+1 2745C 21.06 · −2 2760C 6.06 · +1 2780C 0 = 8.94" */
export function settlementLine(parts, fill) {
  const q = n => (n > 0 ? '+' : '−') + Math.abs(n);
  return parts.map(p => `${q(p.qty)} ${p.strike}${p.right} ${p.intrinsic.toFixed(2)}`).join(' · ') + ` = ${fill.toFixed(2)}`;
}

function getJson(url, ms) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  return fetch(url, { headers: { 'ngrok-skip-browser-warning': '1' }, signal: ctrl.signal })
    .then(r => r.json()).catch(() => null).finally(() => clearTimeout(t));
}

/**
 * Work out an expired cash-settled ticket's settlement from TWS.
 * @param p.bridgeUrl
 * @param p.pos    normalised position (underlying, legs = strike string, strategy, qtyOpen, isCredit)
 * @param p.notes  the ticket's notes (for the "Legs:" line)
 * @returns { ok: true, close, expiry, index, legs, legSource, value, fill, parts, line, amWarn }
 *        | { ok: false, reason }
 */
export async function fetchSettlement({ bridgeUrl, pos, notes, get = getJson }) {
  const index = settlementIndex(pos && pos.underlying);
  if (!index) return { ok: false, reason: `${(pos && pos.underlying) || 'This underlying'} isn't settled on a close TWS can pull — type the settlement value.` };
  if (!bridgeUrl) return { ok: false, reason: 'Set the IBKR Bridge URL in Settings first.' };

  let legs = legsFromNotes(notes), legSource = 'ticket';
  if (!legs) {
    const pz = await get(bridgeUrl + '/api/positions', 15000);
    const raw = pz && Array.isArray(pz.raw) ? pz.raw : [];
    const m = matchTicketLegs({ underlying: pos.underlying, strikes: pos.legs, strategy: pos.strategy,
      qtyOpen: pos.qtyOpen, todayYmd: '00000000' }, raw);
    legs = m.legs; legSource = 'TWS';
  }
  if (!legs || !legs.length) return { ok: false, reason: 'No leg detail on the ticket and TWS no longer holds the legs — type the settlement value.' };
  const expiries = [...new Set(legs.map(l => String(l.expiry || '').slice(0, 8)).filter(Boolean))];
  if (expiries.length !== 1) return { ok: false, reason: 'The legs have more than one expiry — type the settlement value.' };
  const expiry = expiries[0];

  const h = await get(`${bridgeUrl}/api/history?underlying=${index}&barSize=${encodeURIComponent('1 day')}&months=1`, 45000);
  const close = closeOn(h && h.bars, expiry);
  const day = `${expiry.slice(0, 4)}-${expiry.slice(4, 6)}-${expiry.slice(6, 8)}`;
  if (close == null) return { ok: false, reason: `TWS has no ${index} close for ${day} yet${h && h.error ? ` (${h.error})` : ''} — try again after 16:15 ET, or type it.` };

  const { value, parts } = settlementValue(legs, close);
  const fill = settlementFill(value, !!pos.isCredit);
  return { ok: true, close, expiry, day, index, legs, legSource, value, fill, parts, line: settlementLine(parts, fill),
    amWarn: isThirdFriday(expiry) };
}
