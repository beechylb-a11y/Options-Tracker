// The Vision header's tiles (Dec 2026): market, today, open P&L, risk and what
// needs you, always on screen. Market and today are the header's own figures; the
// other three come from the open board through utils/headerStore.
import React, { useEffect, useState } from 'react';
import { AlertTriangle } from 'lucide-react';
import { marketClock } from '../engine/marketClock';
import { useLiveQuote, useFreshness } from '../live/useLive';
import FreshDot from './FreshDot';
import { fmt$ } from '../utils/format';
import { useBoardSummary } from '../utils/headerStore';

const INK = { green: '#7ee2a0', red: '#ffa39a', amber: '#ffd479', blue: '#a9c4ff', grey: 'rgba(255,255,255,.72)', purple: '#c9a8ff' };
const money = v => `${v < 0 ? '−' : '+'}$${Math.abs(Math.round(v)).toLocaleString()}`;
const hhmm = t => new Date(t).toLocaleTimeString('en-AU', { hour: '2-digit', minute: '2-digit', hour12: false });

function Bar({ pct, col }) {
  return <span className="vis-tile-bar" aria-hidden="true"><span style={{ width: `${Math.min(100, Math.max(pct, 2))}%`, background: col }} /></span>;
}

export default function HeaderTiles({ authenticated, todayPnl = 0, maxDailyLoss = 0, lossUsedPct = 0, openCount = 0, working = 0 }) {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => { const id = setInterval(() => setNow(new Date()), 15000); return () => clearInterval(id); }, []);
  const c = marketClock(now);
  const q = useLiveQuote('SPX');
  const fresh = useFreshness(q);
  const px = q && (q.mark ?? q.last);
  const chg = px > 0 && q.close > 0 ? (px - q.close) / q.close * 100 : null;
  const local = now.toLocaleString([], { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false });
  const { summary: s, live } = useBoardSummary();
  const asOf = s && !live ? ` · as of ${hhmm(s.at)}` : '';
  const used = Math.round(lossUsedPct || 0);
  const riskPct = s && s.cap ? Math.round(s.risk / s.cap * 100) : null;
  const firstCol = s && s.first ? (INK[s.first.tone] || INK.amber) : INK.grey;
  return (
    <div className="vis-tiles" data-testid="header-row">
      <div className="vis-tile" data-testid="ny-clock" title={`New York ${c.date} ${c.time} · your time ${local}${c.detail ? ' · ' + c.detail : ''}`}>
        <div className="vis-tile-cap">New York <span data-testid="ny-status" className={`vis-delta ${c.tone === 'green' ? 'up' : c.tone === 'amber' ? 'warn' : ''}`}>{c.status}</span></div>
        <div className="vis-tile-big">{c.time}</div>
        <div className="vis-tile-sub" data-testid="live-price">
          {px > 0 ? <>SPX <b>{px.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</b>
            {chg != null && <span style={{ color: chg >= 0 ? INK.green : INK.red }}> {chg >= 0 ? '+' : '−'}{Math.abs(chg).toFixed(2)}%</span>} <FreshDot state={fresh} ts={q.ts} /></> : 'SPX no price'}
        </div>
      </div>
      {authenticated && (
        <>
          <div className="vis-tile" data-testid="hdr-pnl" title="Realised P&L today, after commission">
            <div className="vis-tile-cap">Today</div>
            <div className="vis-tile-big" style={{ color: !todayPnl ? '#fff' : todayPnl > 0 ? INK.green : INK.red }}>{fmt$(todayPnl || 0)}</div>
            {maxDailyLoss > 0 ? (
              <div className="vis-tile-sub" data-testid="hdr-losscap" title={`Daily loss used: ${fmt$(todayPnl < 0 ? Math.abs(todayPnl) : 0)} of ${fmt$(maxDailyLoss)} cap`}>
                <Bar pct={used} col={used >= 80 ? INK.red : used >= 50 ? INK.amber : '#fff'} /> loss cap {used}%
              </div>
            ) : <div className="vis-tile-sub">no daily loss cap</div>}
          </div>
          <div className="vis-tile" data-testid="hdr-open" title="Open P&L of the positions on the board, at the last check-up">
            <div className="vis-tile-cap">Open P&L</div>
            <div className="vis-tile-big" data-testid="hdr-open-pnl" style={{ color: !s || !s.priced ? INK.grey : s.pnl >= 0 ? INK.green : INK.red }}>{s && s.priced ? money(s.pnl) : '—'}</div>
            <div className="vis-tile-sub">
              <span data-testid="hdr-open-count">{openCount} open</span>{working > 0 && <span> · {working} working</span>}
              {s && s.priced > 0 && s.priced < s.held ? ` · ${s.priced} of ${s.held} priced` : ''}{asOf}
            </div>
          </div>
          <div className="vis-tile" data-testid="hdr-risk" title="Max loss still at risk on the open positions, against the open-risk cap">
            <div className="vis-tile-cap">Risk on</div>
            <div className="vis-tile-big">{s ? `$${Math.round(s.risk).toLocaleString()}` : '—'}</div>
            <div className="vis-tile-sub">
              {s && s.cap ? <><Bar pct={riskPct} col={riskPct > 100 ? INK.red : riskPct > 80 ? INK.amber : INK.blue} /> {riskPct}% of ${Number(s.cap).toLocaleString()}</> : s ? 'no cap set' : 'open the board to check'}
            </div>
          </div>
          <div className="vis-tile vis-tile--wide" data-testid="hdr-needs">
            <div className="vis-tile-cap">Needs you</div>
            {!s ? (
              <><div className="vis-tile-big" style={{ color: INK.grey }}>Not checked</div><div className="vis-tile-sub">open the Decision Engine or the Dashboard</div></>
            ) : s.first ? (
              <><div className="vis-tile-big" style={{ color: firstCol, display: 'flex', alignItems: 'center', gap: 6 }}><AlertTriangle size={15} /> {s.first.underlying} · {s.first.label}</div>
                <div className="vis-tile-sub">{s.act} need{s.act === 1 ? 's' : ''} a look{s.second ? ` · then ${s.second}` : ''}{asOf}</div></>
            ) : s.unjudged > 0 ? (
              <><div className="vis-tile-big" style={{ color: INK.grey }}>{s.checking ? 'Checking…' : 'Not checked'}</div><div className="vis-tile-sub">{s.unjudged} of {s.held} without a live verdict{asOf}</div></>
            ) : (
              <><div className="vis-tile-big" style={{ color: INK.green }}>Nothing</div><div className="vis-tile-sub">{s.held ? 'every position inside its plan' : 'no open positions'}{asOf}</div></>
            )}
          </div>
        </>
      )}
    </div>
  );
}
