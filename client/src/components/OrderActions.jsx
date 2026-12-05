// A ticket's profit target in TWS: its status, and Amend / Cancel behind a one-tap
// confirm sheet (Dec 2026). Rule: opening orders are staged untransmitted; cancels,
// and amendments to working closing orders, are sent on an explicit confirm in the app.
// Only orders the bridge placed can be changed; anything typed in TWS is flag-only.
import React, { useState } from 'react';
import { useLiveOrders, useLivePositions, useLiveConnection } from '../live/useLive';
import { targetStatus, strayOrders, orderTicketOf } from '../engine/orderMatch';
import { getAccountsList } from '../utils/accountColors';
import { api } from '../utils/api';

const C = { green: 'var(--c-3fb950)', red: 'var(--c-f85149)', amber: 'var(--c-e3b341)', blue: 'var(--c-58a6ff)', grey: 'var(--c-8b949e)', text: 'var(--c-e6edf3)', line: 'var(--c-30363d)', bg: 'var(--c-0d1117)' };
const STATUS = {
  none: ['no target in TWS', C.grey], staged: ['staged — transmit in TWS', C.blue], working: ['working', C.green],
  'wrong-size': ['wrong size', C.amber], 'wrong-price': ['wrong price', C.amber], 'legs-not-held': ['legs not held', C.red],
  'no-account': ['TWS account not linked — set it in Settings › Accounts', C.grey],
};
const f2 = x => (Number.isFinite(Number(x)) ? Math.abs(Number(x)).toFixed(2) : '—');
const isPaper = acct => /^DU/i.test(String(acct || ''));

/** `2026-12-05 10:31` in New York time. */
export function etStamp(d = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })
    .formatToParts(d).map(x => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day} ${p.hour === '24' ? '00' : p.hour}:${p.minute}`;
}

/** The Notes line a change leaves on the ticket. */
export function noteLine(orderId, fix, order, d = new Date()) {
  if (fix.kind === 'cancel') return `TWS order ${orderId} cancelled ${etStamp(d)} ET`;
  const old = fix.field === 'lmtPrice' ? f2(order.lmtPrice) : String(order.totalQty);
  const to = fix.field === 'lmtPrice' ? f2(fix.to) : String(fix.to);
  return `TWS order ${orderId} amended ${fix.field} ${old} → ${to} ${etStamp(d)} ET`;
}

/** Add a line to a ticket's Notes, re-reading them first so nothing written since is lost. */
export async function appendTicketNote(rowIndex, line) {
  const ds = await Promise.resolve().then(() => api.getDecisions()).catch(() => null);
  const d = (ds || []).find(x => Number(x._rowIndex) === Number(rowIndex));
  if (!d) throw new Error(`ticket ${rowIndex} not found — note not saved`);
  const notes = String(d.Notes || '');
  return api.updateTicketNotes(rowIndex, notes ? `${notes}\n${line}` : line);
}

function orderText(o) {
  // Leg keys are the live book's: 'SPX 20270115 7460 C'.
  const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const parts = (o.legs || []).map(l => String(l.key).split(' '));
  const exps = [...new Set(parts.map(p => p[1]).filter(Boolean))].sort().map(y => `${+y.slice(6, 8)} ${MON[+y.slice(4, 6) - 1]}`).join('+');
  const ks = [...new Set(parts.map(p => Number(p[2])).filter(Number.isFinite))].sort((a, b) => a - b).join('/');
  return `${o.action || ''} ${o.totalQty || ''} ${o.symbol || ''} ${exps} ${ks} @ ${f2(o.lmtPrice)} ${o.tif || ''}`.replace(/\s+/g, ' ').trim();
}

/** One order: status pill, buttons, and the confirm sheet. */
export function OrderRow({ status, order, fix, mine, bounds, onLogged }) {
  const [sheet, setSheet] = useState(null);   // the fix being confirmed
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState(null);
  const [label, col] = STATUS[status] || STATUS.none;
  let bridgeUrl = '';
  try { bridgeUrl = (localStorage.getItem('bridgeUrl') || '').replace(/\/+$/, ''); } catch (e) { /* private mode */ }

  async function confirm() {
    const f = sheet;
    setBusy(true); setMsg(null);
    try {
      const route = f.kind === 'cancel' ? 'cancel-order' : 'amend-order';
      const body = { orderId: order.orderId, account: order.account };
      if (f.kind === 'amend') Object.assign(body, { [f.field]: f.to, intent: 'close', bounds });
      const r = await fetch(`${bridgeUrl}/api/${route}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'ngrok-skip-browser-warning': '1' }, body: JSON.stringify(body) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok || j.error) throw new Error(j.error || `bridge said ${r.status}`);
      // The bridge answers ok:false when TWS has not confirmed within 5 s: say so, and mark the note.
      const confirmed = j.ok !== false;
      const line = noteLine(order.orderId, f, order) + (confirmed ? '' : ' (unconfirmed)');
      if (onLogged) await onLogged(line);
      setMsg({ ok: confirmed, text: !confirmed ? 'Sent — TWS has not confirmed yet. Check the order in TWS.'
        : f.kind === 'cancel' ? (j.status || 'cancelled') : 'amended in TWS' });
      setSheet(null);
    } catch (e) {
      setMsg({ ok: false, text: e.message });
    }
    setBusy(false);
  }

  const btn = (tone) => ({ padding: '3px 11px', borderRadius: 999, border: `1.5px solid ${tone}`, color: tone, fontSize: 12, fontWeight: 600, background: 'transparent' });
  return (
    <div data-testid="order-row" style={{ padding: '6px 0', borderBottom: `1px solid ${C.line}` }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
        <span data-testid="order-status" style={{ fontSize: 11, fontWeight: 700, borderRadius: 999, padding: '2px 9px', color: col, border: `1px solid ${col}` }}>{label}</span>
        {order && <span className="mono" style={{ fontSize: 12.5, color: C.text }}>{orderText(order)}</span>}
        <span style={{ marginLeft: 'auto', display: 'flex', gap: 6 }}>
          {order && mine && fix && fix.kind === 'amend' && <button data-testid="order-amend" style={btn(C.blue)} onClick={() => setSheet(fix)}>Amend</button>}
          {order && mine && <button data-testid="order-cancel" style={btn(C.red)} onClick={() => setSheet({ kind: 'cancel' })}>Cancel</button>}
        </span>
      </div>
      {order && !mine && <div style={{ fontSize: 11.5, color: C.grey, marginTop: 3 }}>placed outside the app — change it in TWS</div>}
      {msg && <div style={{ fontSize: 12, marginTop: 4, color: msg.ok ? C.green : C.red }}>{msg.text}</div>}
      {sheet && (
        <div data-testid="order-sheet" style={{ marginTop: 8, padding: 12, borderRadius: 12, border: `1px solid ${C.line}`, background: C.bg }}>
          <div style={{ fontSize: 18, fontWeight: 800, color: isPaper(order.account) ? C.blue : C.red }}>
            {order.account || 'account ?'} · {isPaper(order.account) ? 'PAPER' : 'LIVE'}</div>
          <div className="mono" style={{ fontSize: 13, color: C.text, marginTop: 6 }}>
            {sheet.kind === 'cancel' ? `Cancel order ${order.orderId}: ${orderText(order)}`
              : `${orderText(order)} — ${sheet.field === 'lmtPrice' ? 'price' : 'size'} ${sheet.field === 'lmtPrice' ? f2(order.lmtPrice) : order.totalQty} → ${sheet.field === 'lmtPrice' ? f2(sheet.to) : sheet.to}`}
          </div>
          <div style={{ fontSize: 11.5, color: C.grey, marginTop: 4 }}>
            {sheet.kind === 'cancel' ? 'Cancels in TWS at once.' : order.staged ? 'Re-staged in TWS — you transmit it there.' : 'Sent to TWS at once.'}</div>
          <div style={{ display: 'flex', gap: 8, marginTop: 10 }}>
            <button data-testid="order-confirm" disabled={busy} onClick={confirm} style={{ ...btn(sheet.kind === 'cancel' ? C.red : C.blue), padding: '6px 16px' }}>{busy ? 'Sending…' : 'Confirm'}</button>
            <button data-testid="order-back" disabled={busy} onClick={() => setSheet(null)} style={{ ...btn(C.grey), padding: '6px 16px' }}>Back</button>
          </div>
        </div>
      )}
    </div>
  );
}

function useOrderEnv() {
  const orders = useLiveOrders();
  const positions = useLivePositions();
  const { status } = useLiveConnection();
  return { orders, positions, clientId: status && status.clientId != null ? status.clientId : null };
}

/**
 * The ticket's profit target in TWS.
 * @param ticket { ref, account, underlying, legs:[{key, qty}], qtyOpen, isCredit, targetPrice, tick, entry, width }
 * @param notes, rowIndex  the ticket's Notes and row, for the line a change leaves
 */
export default function OrderActions({ ticket, notes = '', rowIndex }) {
  const env = useOrderEnv();
  const r = targetStatus(ticket, env);
  const bounds = { side: ticket.isCredit ? 'credit' : 'debit', entry: ticket.entry, width: ticket.width };
  const onLogged = rowIndex != null ? line => appendTicketNote(rowIndex, line) : null;
  return <OrderRow status={r.status} order={r.order} fix={r.fix} mine={r.mine} bounds={bounds} onLogged={onLogged} />;
}

/** Orders that would close legs nobody holds — Cancel only. `onlyKeys` limits them to some legs. */
export function StrayOrders({ tickets, onlyKeys = null, notes = '', rowIndex }) {
  const env = useOrderEnv();
  let strays = strayOrders(tickets, env);
  if (onlyKeys) strays = strays.filter(s => s.order.legs.some(l => onlyKeys.includes(l.key)));
  if (!strays.length) return null;
  const onLogged = rowIndex != null ? line => appendTicketNote(rowIndex, line) : null;
  return (
    <div data-testid="stray-orders">
      {strays.map(s => <OrderRow key={s.order.orderId} status="legs-not-held" order={s.order} fix={s.fix} mine={s.mine} onLogged={onLogged} />)}
    </div>
  );
}

/** After a roll is logged: offer to stage the new ticket's profit target (GTC, not transmitted). */
export function StageTargetOffer({ body, onDone }) {
  const [st, setSt] = useState(null);
  const { status } = useLiveConnection();
  // Only a bridge that knows kind 'target' may stage it: an older one would stage it as an
  // ENTRY (a sell to open). The new bridge reports its client id; the old one does not.
  const capable = status && status.clientId != null;
  const why = !capable ? 'Update the bridge first (git pull on the Mac and restart it) — then stage the target from the card.'
    : !body.account ? "This ticket's account isn't linked to a TWS account in this login — set it in Settings › Accounts." : null;
  let bridgeUrl = '';
  try { bridgeUrl = (localStorage.getItem('bridgeUrl') || '').replace(/\/+$/, ''); } catch (e) { /* private mode */ }
  async function send() {
    setSt({ busy: true });
    try {
      const r = await fetch(`${bridgeUrl}/api/stage-order`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'ngrok-skip-browser-warning': '1' }, body: JSON.stringify(body) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok || !j.staged) throw new Error(j.error || `bridge said ${r.status}`);
      if (j.kind !== 'target') throw new Error(`The bridge staged this, but not as a target — delete order ${(j.ids || []).join(', ')} in TWS, then update the bridge`);
      setSt({ ok: `Staged, not transmitted (order ${(j.ids || []).join(', ')}) — transmit it in TWS.` });
    } catch (e) { setSt({ err: e.message }); }
  }
  const btn = tone => ({ padding: '6px 14px', borderRadius: 999, border: `1.5px solid ${tone}`, color: tone, fontSize: 12.5, fontWeight: 600, background: 'transparent' });
  return (
    <div data-testid="target-offer" style={{ padding: 14, borderRadius: 12, border: `1px solid ${C.line}`, background: C.bg }}>
      <div style={{ fontWeight: 700, color: C.green }}>Roll logged.</div>
      <div style={{ marginTop: 6, color: C.text, fontSize: 13 }}>
        Stage the new target · <span className="mono">{body.side === 'credit' ? 'BUY' : 'SELL'} {body.lots} @ {f2(body.price)} GTC</span>
        {body.account ? <span style={{ color: C.grey }}> · {body.account}</span> : null}</div>
      <div style={{ display: 'flex', gap: 8, marginTop: 10 }}>
        {bridgeUrl && !why && !(st && st.ok) && <button data-testid="target-stage" style={btn(C.blue)} disabled={st && st.busy} onClick={send}>{st && st.busy ? 'Staging…' : 'Stage in TWS'}</button>}
        <button data-testid="target-done" style={btn(C.grey)} onClick={onDone}>Done</button>
      </div>
      {why && <div style={{ fontSize: 12, color: C.amber, marginTop: 6 }}>{why}</div>}
      {st && st.ok && <div style={{ fontSize: 12, color: C.green, marginTop: 6 }}>{st.ok}</div>}
      {st && st.err && <div style={{ fontSize: 12, color: C.red, marginTop: 6 }}>Not staged: {st.err}</div>}
    </div>
  );
}

function useTicketOf(row) {
  const accounts = getAccountsList();
  const { session } = useLiveConnection();
  return orderTicketOf(row, { accounts, sessionAccounts: (session && session.accounts) || [] });
}

/** The TWS target of one check-up row (card and board). */
export function TicketOrderStatus({ row }) {
  const ticket = useTicketOf(row);
  if (!ticket) return null;
  return <OrderActions ticket={ticket} notes={(row.t && row.t.notes) || ''} rowIndex={ticket.ref != null ? ticket.ref : undefined} />;
}

/** The Open board's head: orders on legs no open ticket holds (the old target after a roll). */
export function BoardStrays({ rows }) {
  const accounts = getAccountsList();
  const { session } = useLiveConnection();
  const tickets = (rows || []).map(r => orderTicketOf(r.check, { accounts, sessionAccounts: (session && session.accounts) || [] })).filter(Boolean);
  return <StrayOrders tickets={tickets} />;
}

/** A small pill for a board row: the ticket's TWS target status, nothing to click. */
export function TargetPill({ row }) {
  const ticket = useTicketOf(row);
  const env = useOrderEnv();
  if (!ticket) return null;
  const r = targetStatus(ticket, env);
  const [label, col] = STATUS[r.status] || STATUS.none;
  return <span data-testid="board-target" style={{ marginLeft: 8, padding: '1px 7px', whiteSpace: 'nowrap', display: 'inline-block', borderRadius: 5, fontSize: 11, fontWeight: 700, color: col, border: `1px solid ${col}` }}>{label}</span>;
}

/**
 * This ticket's orders: its target's status, and strays on the same underlying and
 * strikes (after a roll, the old expiry's target). `fixes` counts what needs a click.
 */
export function useTicketOrders(row) {
  const ticket = useTicketOf(row);
  const env = useOrderEnv();
  if (!ticket) return { ticket: null, status: null, strays: [], fixes: 0 };
  const status = targetStatus(ticket, env);
  const ks = new Set(ticket.legs.map(l => String(l.key).split(' ')[2]));
  const strays = strayOrders([ticket], env).filter(s => String(s.order.account) === String(ticket.account) && s.order.legs.every(l => {
    const [u, , k] = String(l.key).split(' ');
    return u === ticket.underlying && ks.has(k);
  }));
  return { ticket, status, strays, fixes: (status.fix ? 1 : 0) + strays.length };
}

/** The check-up card's Orders tab. */
export function TicketOrdersPanel({ row }) {
  const { ticket, strays } = useTicketOrders(row);
  if (!ticket) return <div style={{ fontSize: 12.5, color: C.grey }}>Legs not known yet — the orders show once the check-up finds them.</div>;
  return (
    <div data-testid="ticket-orders">
      <TicketOrderStatus row={row} />
      {strays.map(s => <OrderRow key={s.order.orderId} status="legs-not-held" order={s.order} fix={s.fix} mine={s.mine}
        onLogged={ticket.ref != null ? line => appendTicketNote(ticket.ref, line) : null} />)}
    </div>
  );
}
