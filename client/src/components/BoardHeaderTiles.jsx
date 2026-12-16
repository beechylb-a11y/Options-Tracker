// The two tiles the open board takes over from the page header (Dec 2026): the
// market (New York clock, session, SPX) and today (realised P&L against the daily
// loss cap). Same sources as the header chips they replace.
import React, { useEffect, useState } from 'react';
import { marketClock } from '../engine/marketClock';
import { useLiveQuote, useFreshness } from '../live/useLive';
import FreshDot from './FreshDot';
import { C } from './CheckupVisual';
import { fmt$ } from '../utils/format';
import { useHeaderFigures } from '../utils/headerStore';

const TONE = { green: C.green, amber: C.amber, blue: C.blue };

export function MarketTile({ style, capStyle, bigStyle, subStyle }) {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => { const id = setInterval(() => setNow(new Date()), 15000); return () => clearInterval(id); }, []);
  const c = marketClock(now);
  const q = useLiveQuote('SPX');
  const fresh = useFreshness(q);
  const px = q && (q.mark ?? q.last);
  const chg = px > 0 && q.close > 0 ? (px - q.close) / q.close * 100 : null;
  const col = TONE[c.tone] || C.grey;
  const local = now.toLocaleString([], { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false });
  return (
    <div style={style} data-testid="board-tile-market" title={`New York ${c.date} ${c.time} · your time ${local}${c.detail ? ' · ' + c.detail : ''}`}>
      <div style={{ ...capStyle, display: 'flex', alignItems: 'center', gap: 8 }}>
        New York
        <span data-testid="board-ny-status" style={{ fontSize: 10.5, padding: '1px 7px', borderRadius: 999, color: col, border: `1px solid ${col}`, letterSpacing: '.04em' }}>{c.status}</span>
      </div>
      <div className="mono" style={{ ...bigStyle, color: C.text }}>{c.time}</div>
      <div className="mono" style={{ ...subStyle, display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }} data-testid="board-spx">
        {px > 0 ? (
          <>
            <span>SPX <b style={{ color: C.text }}>{px.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</b></span>
            {chg != null && <span style={{ color: chg >= 0 ? C.green : C.red }}>{chg >= 0 ? '+' : '−'}{Math.abs(chg).toFixed(2)}%</span>}
            <FreshDot state={fresh} ts={q.ts} />
          </>
        ) : <span>SPX no price</span>}
      </div>
    </div>
  );
}

export function TodayTile({ style, capStyle, bigStyle, subStyle }) {
  const f = useHeaderFigures();
  const used = Math.round(f.lossUsedPct || 0);
  const barCol = used >= 80 ? C.red : used >= 50 ? C.amber : C.green;
  return (
    <div style={style} data-testid="board-tile-today" title="Realised P&L today, after commission">
      <div style={capStyle}>Today</div>
      <div className="mono" style={{ ...bigStyle, color: !f.todayPnl ? C.text : f.todayPnl > 0 ? C.green : C.red }}>{fmt$(f.todayPnl || 0)}</div>
      {f.maxDailyLoss > 0 ? (
        <>
          <div aria-hidden="true" style={{ height: 6, borderRadius: 3, background: C.line, marginTop: 7 }}>
            <div style={{ width: `${Math.min(100, Math.max(used, 2))}%`, height: 6, borderRadius: 3, background: barCol }} />
          </div>
          <div style={{ ...subStyle, marginTop: 4 }} data-testid="board-losscap">loss cap {used}% of {fmt$(f.maxDailyLoss)} used</div>
        </>
      ) : <div style={subStyle}>no daily loss cap set</div>}
    </div>
  );
}
