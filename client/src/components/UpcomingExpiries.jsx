import React, { useEffect, useState } from 'react';
import { api } from '../utils/api';
import { ticketExpiry, daysBetweenYmd } from '../utils/ticketExpiry';
import { strategyName } from '../utils/positionMatch';
import { tradingSession } from '../engine/session';
import { marketClock } from '../engine/marketClock';
import { exit0 } from '../engine/rules0';
import { closeByFor, buildExpiryModel } from '../utils/expiryTimeline';
import ExpiryTimeline from './ExpiryTimeline';
import ExpiryCalendar from './ExpiryCalendar';

// ── Upcoming expiries (Oct 2026) ──
// Every open and working ticket with its days to expiry, nearest first. It used to
// read the old TastyTrade tracker, which no engine trade is in, so it sat empty.
// Expiry comes from the ticket's Legs line, TWS (when the bridge answers), the
// ticket it was rolled from, or — for a 0DTE — its session.

const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const fmt = y => `${+y.slice(6, 8)} ${MON[+y.slice(4, 6) - 1]}`;
const TONE = { red: ['var(--c-2d0f11)', 'var(--c-f85149)'], amber: ['var(--c-1f1a0d)', 'var(--c-e3b341)'], blue: ['var(--c-0c1d36)', 'var(--c-58a6ff)'], grey: ['var(--c-161b22)', 'var(--c-a8b2be)'] };

/** One row's badge and note from its expiry, engine and the clock. */
export function expiryRow({ expiry, engine, strategy, underlying, todayYmd, clock }) {
  if (!expiry) return { dte: null, badge: '?', tone: 'grey', note: 'expiry not known — log the legs, or open it with the bridge on' };
  const dte = daysBetweenYmd(todayYmd, expiry);
  if (dte < 0) return { dte, badge: 'expired', tone: 'red', note: `expired ${fmt(expiry)} — record the close` };
  if (dte === 0) {
    // 0DTE exit times (rules0.js, 8 Dec 2026): cash settled held to the 16:00 settlement,
    // into shares closed 15:30–15:45.
    const ph = clock && clock.phase;
    const ex0 = exit0(underlying);
    if (ex0.hold) return { dte, badge: 'today', tone: 'red',
      note: ph === 'after' ? 'settled at the close — record it' : 'expires today — held to the 16:00 settlement' };
    return { dte, badge: 'today', tone: 'red',
      note: ph === 'late' ? `close window — out by ${ex0.exitEt}` : ph === 'after' ? 'past the 0DTE close — check for assignment'
        : ph === 'open' ? clock.detail.split(' · ')[0]
        : `expires today — close ${ex0.windowEt}–${ex0.exitEt} New York` };
  }
  if (/45/.test(engine || '')) {
    // The close-by is a trading day: 21 DTE before a 15 Jan expiry is Christmas (Dec 2026).
    const cb = closeByFor({ expiry, engine, strategy });
    const { closeDte, moved, earlyClose } = cb;
    const left = daysBetweenYmd(todayYmd, cb.ymd);
    if (left < 0) return { dte, badge: `${dte}d`, tone: 'red', note: `past the ${closeDte}-DTE close — manage or close now` };
    if (left === 0) return { dte, badge: `${dte}d`, tone: 'red', note: `close today (${closeDte} DTE)${earlyClose ? ` · ${earlyClose} close` : ''}` };
    const why = moved ? (moved.reason === 'weekend' ? `; ${fmt(moved.from)} is a weekend` : `; ${fmt(moved.from)} closed, ${moved.reason}`) : '';
    return { dte, badge: `${dte}d`, tone: left <= 5 ? 'amber' : 'blue',
      note: `close by ${fmt(cb.ymd)} (${closeDte} DTE${why}) — in ${left}d${earlyClose ? ` · ${earlyClose} close` : ''}` };
  }
  return { dte, badge: `${dte}d`, tone: dte <= 2 ? 'amber' : 'blue', note: `expires ${fmt(expiry)}` };
}

const VIEWS = ['Timeline', 'Calendar', 'List'];
const readView = () => { try { const v = localStorage.getItem('expiryView'); return VIEWS.map(x => x.toLowerCase()).includes(v) ? v : 'timeline'; } catch (e) { return 'timeline'; } };

/**
 * @param views   show the Timeline / Calendar / List switch (the Vision Expiring tab);
 *                without it, the list alone (the Solid dashboard's narrow card)
 * @param onOpen  a lane or day pill clicked: open the trade (Open tab)
 */
export default function UpcomingExpiries({ authenticated, account, views = false, onOpen = null }) {
  const [view, setViewState] = useState(readView);
  const setView = v => { setViewState(v); try { localStorage.setItem('expiryView', v); } catch (e) { /* private mode */ } };
  const [rows, setRows] = useState(null);
  const [now, setNow] = useState(() => new Date());
  useEffect(() => { const id = setInterval(() => setNow(new Date()), 60000); return () => clearInterval(id); }, []);

  useEffect(() => {
    if (!authenticated) return;
    let dead = false;
    (async () => {
      const [open, decisions] = await Promise.all([
        Promise.resolve().then(() => api.getOpenPositions(account)).catch(() => []),
        Promise.resolve().then(() => api.getDecisions()).catch(() => []),
      ]);
      // TWS legs, when the bridge answers quickly: the expiry of a ticket logged
      // without a Legs line. Never waited on for long.
      let raw = null;
      let bridgeUrl = '';
      try { bridgeUrl = localStorage.getItem('bridgeUrl') || ''; } catch (e) { /* private mode */ }
      if (bridgeUrl) {
        try {
          const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), 8000);
          const r = await fetch(bridgeUrl + '/api/positions', { headers: { 'ngrok-skip-browser-warning': '1' }, signal: ctrl.signal });
          clearTimeout(t);
          const d = JSON.parse(await r.text());
          raw = Array.isArray(d.raw) ? d.raw : null;
        } catch (e) { raw = null; }
      }
      const todayYmd = tradingSession().yyyymmdd;
      const list = (Array.isArray(open) ? open : []).map(o => {
        const d = (decisions || []).find(x => (o.timestamp && x.Timestamp === o.timestamp) || Number(x._rowIndex) === Number(o.ticketRef));
        const e = d ? ticketExpiry(d, decisions, { raw, todayYmd, qtyOpen: Number(o.qtyOpen) || 1 }) : null;
        return { key: o.ticketRef, underlying: o.underlying, strategy: strategyName(o.strategy) || o.strategy, engine: o.engine,
          legs: o.legs, qtyOpen: o.qtyOpen, status: o.status, entryDate: o.entryDate, account: o.account, expiry: e ? e.expiry : null, source: e ? e.source : null };
      });
      if (!dead) setRows(list);
    })();
    return () => { dead = true; };
  }, [authenticated, account]);

  const todayYmd = tradingSession(now).yyyymmdd;
  const clock = marketClock(now);
  const shown = (rows || []).map(r => ({ ...r, ...expiryRow({ ...r, todayYmd, clock }) }))
    .sort((a, b) => (a.dte == null) - (b.dte == null) || (a.dte ?? 0) - (b.dte ?? 0));

  const mode = views ? view : 'list';
  const model = mode !== 'list' && rows && rows.length ? buildExpiryModel(rows, todayYmd) : null;

  const list = !shown.length ? <div className="text-text-faint text-sm py-6 text-center">No open trades</div> : (
    <div className="space-y-2">
      {shown.map(r => {
        const [bg, fg] = TONE[r.tone] || TONE.grey;
        return (
          <div key={r.key} data-testid="expiry-row" className="flex items-center gap-2"
            title={`${r.underlying} ${r.strategy} · ${r.legs || ''}${r.expiry ? ` · expiry from ${r.source === 'legs' ? 'the logged legs' : r.source === 'tws' ? 'TWS' : r.source === 'roll' ? 'the ticket it was rolled from' : 'its session'}` : ''}`}>
            <span className="mono text-[12px] font-bold rounded px-1.5 py-0.5 text-center" style={{ background: bg, color: fg, minWidth: 52 }}>{r.badge}</span>
            <div className="min-w-0 flex-1">
              <div className="text-[13px] truncate"><b>{r.underlying}</b> <span className="text-text-muted">{r.strategy}</span>
                {r.status === 'Working' && <span className="text-[11px] ml-1" style={{ color: 'var(--c-bc8cff)' }}>working</span>}</div>
              <div className="text-[11.5px]" style={{ color: r.tone === 'red' || r.tone === 'amber' ? fg : 'var(--c-8b949e)' }}>
                {r.expiry ? `${fmt(r.expiry)} · ` : ''}{r.note}</div>
            </div>
          </div>
        );
      })}
    </div>
  );

  return (
    <div className="card" data-testid="upcoming-expiries">
      <div className="flex items-center gap-3 mb-3 flex-wrap">
        <h3 className="text-sm font-medium text-text-muted" style={{ margin: 0 }}>{views ? 'Open trades' : 'Upcoming Expiries'}</h3>
        {model && <span className="text-[12px] text-text-faint">next {model.weeks} weeks · New York sessions</span>}
        {views && (
          <div className="xt-seg vd-seg" role="group" aria-label="View" style={{ marginLeft: 'auto' }}>
            {VIEWS.map(v => (
              <button key={v} type="button" className={mode === v.toLowerCase() ? 'on' : ''} aria-pressed={mode === v.toLowerCase()}
                onClick={() => setView(v.toLowerCase())}>{v}</button>
            ))}
          </div>
        )}
      </div>
      {rows == null ? <div className="text-text-faint text-sm">Loading…</div>
        : mode === 'list' || !model ? list
        : mode === 'calendar' ? <ExpiryCalendar model={model} onOpen={onOpen} />
        : <ExpiryTimeline model={model} onOpen={onOpen} />}
      <div className="text-[11px] text-text-faint mt-3">New York {clock.time} {clock.date} · {clock.status.toLowerCase()}</div>
    </div>
  );
}
