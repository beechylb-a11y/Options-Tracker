import React, { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { Target, Layers, Activity, X, ArrowUp, ArrowDown, Plus, Pencil } from 'lucide-react';
import { api } from '../utils/api';
import { fmt$ } from '../utils/format';
import { nyISODate } from '../utils/stats';
import { closedPnlEvents, journalSummary, benchmarkOf } from '../utils/benchmark';
import { accountColor } from '../utils/accountColors';
import { boardRow, exitProgress } from './PositionBoard';
import { runCheckup, bridgeUrlOf } from './Checkup45';
import { marksFor, recordMarks } from '../live/markLog';
import { DEFAULT_WATCHLIST, loadWatchlist } from '../utils/watchlist';
import { useLiveQuote, useLiveConnection, useFreshness } from '../live/useLive';
import { liveRiskTotal, liveRiskOf } from '../utils/positionLines';
import { ticketExpiry } from '../utils/ticketExpiry';
import { tradingSession, sessionDateOf } from '../engine/session';
import { nyMinutes } from '../engine/review0';
import { watchSymbols } from './VisionDashHero';
import { periodSeries, weekCounts, realisedBars, winRateWindow, monthActivity, needsYou, paceForMonth,
  exitClock, riskByAccount, recentStory, winLoss, avgR, drawdownPath } from '../utils/visionDash';
import { bareStrategy, storyTrades, rHistogram } from '../utils/tradeStory';
import { honesty } from '../engine/reliability';
import BattingDial from './BattingDial';
import { battingByAccount, baZone, BA_COLOURS } from '../utils/batting';

// The Vision Dashboard, laid out as the design (Nov 2026): Watching and the monthly
// target ring on the left; P&L with its line, this week's trades, what needs you and
// realised P&L in the middle; win rate, this month, SPX live and open risk as tiles on
// the right, with the open positions under them. White ink, one blue; green and red
// only inside the small pills.

const BUBBLE = ['#f1e4d6', '#e8cfc4', '#e3d6ee', '#d6e4f2', '#dfe9d8'];
const money = v => { const r = Math.round(v); return (r < 0 ? '−' : r > 0 ? '+' : '') + '$' + Math.abs(r).toLocaleString('en-US'); };
const lab = { fontSize: 14, color: 'rgba(255,255,255,0.72)' };

function Seg({ options, value, onChange, testid }) {
  return (
    <div className="vd-seg" data-testid={testid}>
      {options.map(([id, label]) => (
        <button key={id} type="button" aria-pressed={value === id} className={value === id ? 'on' : ''} onClick={() => onChange(id)}>{label}</button>
      ))}
    </div>
  );
}
function Delta({ v, suffix = '', invert = false }) {
  if (v == null || !isFinite(v)) return null;
  const up = invert ? v < 0 : v >= 0;
  return <span className={`vd-delta ${up ? 'up' : 'down'}`}>{v >= 0 ? <ArrowUp size={12} /> : <ArrowDown size={12} />}{Math.abs(v)}{suffix}</span>;
}

// ── Watching ──
function Bubble({ sym, i, on, onPick }) {
  const q = useLiveQuote(sym);
  const fresh = useFreshness(q);
  return (
    <button type="button" className={`vd-bubble ${on ? 'on' : ''}`} style={{ background: BUBBLE[i % BUBBLE.length], zIndex: 10 - i }} onClick={onPick}
      title={sym} data-testid={`vd-bubble-${sym}`}>
      {sym.slice(0, 4)}
      {q && (q.last ?? q.mark) != null && <span className="vd-live" style={{ background: fresh === 'live' || fresh === 'fresh' ? '#7ee2a0' : '#ffd479' }} />}
    </button>
  );
}
function PickedQuote({ sym }) {
  const q = useLiveQuote(sym);
  const px = q && (q.last ?? q.mark);
  const chg = px != null && q.close ? (px / q.close - 1) * 100 : null;
  return (
    <div className="flex items-baseline gap-3 mt-4" data-testid="vd-picked">
      <span style={{ fontSize: 15, fontWeight: 600 }}>{sym}</span>
      <span className="num" style={{ fontSize: 22, fontWeight: 600 }}>{px != null ? Number(px).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : '—'}</span>
      {chg != null ? <span className={`vd-delta ${chg >= 0 ? 'up' : 'down'}`}>{chg >= 0 ? '+' : '−'}{Math.abs(chg).toFixed(2)}%</span> : <span style={lab}>no quote</span>}
    </div>
  );
}
function WatchingCard({ onOpenEngine }) {
  const [watch, setWatch] = useState(DEFAULT_WATCHLIST);
  useEffect(() => { let live = true; loadWatchlist().then(r => { if (live && r && r.list) setWatch(r.list); }).catch(() => {}); return () => { live = false; }; }, []);
  const all = watchSymbols(watch, 12);
  const shown = all.slice(0, 4);
  const [pick, setPick] = useState(null);
  const sym = pick || shown[0];
  const live = useLiveConnection();
  const lines = live.connection === 'open' ? (live.status && live.status.lines) || 0 : null;
  const mode = live.connection === 'open' ? (live.status && live.status.mode) || '' : '';
  return (
    <section className="card vd-card" data-testid="vd-watching">
      <div className="flex items-center justify-between">
        <h3 className="vd-h">Watching</h3>
        {onOpenEngine && <button type="button" className="vd-icon" onClick={onOpenEngine} aria-label="Edit the watchlist in the Decision Engine"><Plus size={22} /></button>}
      </div>
      <div className="flex items-center gap-2 mt-1" style={lab}>
        <span style={{ width: 8, height: 8, borderRadius: 4, background: lines != null ? '#7ee2a0' : 'rgba(255,255,255,0.35)' }} />
        {lines != null ? `TWS ${mode || 'stream'} · ${lines} lines live` : 'TWS stream off'}
      </div>
      <div className="vd-bubbles mt-4">
        {shown.map((s, i) => <Bubble key={s} sym={s} i={i} on={s === sym} onPick={() => setPick(s)} />)}
        {all.length > shown.length && <span className="vd-bubble vd-bubble-more">+{all.length - shown.length}</span>}
      </div>
      {sym && <PickedQuote sym={sym} />}
    </section>
  );
}

// ── Monthly target (Nov 2026) ──
// One account: a compact row — ring, $ of target, pace — about a quarter of the old
// tile. All accounts with more than one: a ring per account in its colour, the
// combined share in the middle, a line per account beside it. The pencil edits the
// account's target (the same number as the Journal benchmark).
function Rings({ items, size, stroke = 9, gap = 14, children }) {
  const c = size / 2;
  return (
    <div style={{ position: 'relative', width: size, height: size, flex: 'none' }}>
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden="true">
        {items.map((it, i) => {
          const r = c - stroke / 2 - 2 - i * gap, C = 2 * Math.PI * r, f = Math.max(0, Math.min(1, it.frac || 0));
          return (
            <g key={i}>
              <circle cx={c} cy={c} r={r} fill="none" stroke="rgba(255,255,255,0.14)" strokeWidth={stroke} />
              {f > 0 && <circle cx={c} cy={c} r={r} fill="none" stroke={it.color} strokeWidth={stroke} strokeLinecap="round"
                strokeDasharray={`${C * f} ${C}`} transform={`rotate(-90 ${c} ${c})`} />}
            </g>
          );
        })}
      </svg>
      <div style={{ position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', textAlign: 'center' }}>{children}</div>
    </div>
  );
}
function PencilBtn({ label, onClick, testid }) {
  return (
    <button type="button" className="vd-round" data-testid={testid} aria-label={label} title={label} onClick={onClick}
      style={{ width: 40, height: 40, flex: 'none' }}><Pencil size={16} /></button>
  );
}
const pctOf = m => (m.targetAmt > 0 ? Math.max(0, m.pnl / m.targetAmt) : 0);
function PaceLine({ m, back, todayISO }) {
  const pace = back === 0 ? paceForMonth(m.pnl, m.start, todayISO) : (m.start > 0 ? Math.round(m.pnl / m.start * 1000) / 10 : null);
  if (pace == null) return null;
  const ahead = pace >= Number(m.targetPct);
  return <span data-testid="vd-target-pace" style={{ fontSize: 13, color: ahead ? '#7ee2a0' : '#ffd479' }}>
    {back === 0 ? `on pace for ${pace}% · ${ahead ? 'ahead' : 'behind'}` : `made ${pace}% · ${ahead ? 'hit' : 'missed'}`}</span>;
}
export function TargetEditor({ acct, start, accounts, onSaved, onCancel }) {
  const [mode, setMode] = useState('pct');
  const cur = benchmarkOf(acct).targetPct;
  const [val, setVal] = useState(String(+Number(cur).toFixed(2)));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const v = parseFloat(val);
  const pct = !isFinite(v) || v < 0 ? null : mode === 'pct' ? v : start > 0 ? v / start * 100 : null;
  const amt = pct != null && start > 0 ? start * pct / 100 : null;
  const switchMode = m => {
    if (m === mode) return;
    if (m === 'usd' && pct != null && start > 0) setVal(String(Math.round(start * pct / 100)));
    if (m === 'pct' && isFinite(v) && start > 0) setVal(String(+(v / start * 100).toFixed(2)));
    setMode(m);
  };
  async function save() {
    if (pct == null) { setErr('Enter a number'); return; }
    setBusy(true); setErr('');
    const updated = (accounts || []).map(a => (a.id === acct.id ? { ...a, journalTargetPct: Math.round(pct * 100) / 100 } : a));
    try { await api.saveAccounts(updated); onSaved(updated); }
    catch (e) { setErr('Could not save' + (e.message ? `: ${e.message}` : '')); setBusy(false); }
  }
  const seg = on => ({ border: 'none', borderRadius: 999, padding: '7px 14px', font: 'inherit', fontSize: 13.5, cursor: 'pointer',
    background: on ? 'rgba(255,255,255,0.26)' : 'transparent', color: on ? '#fff' : 'rgba(255,255,255,0.84)' });
  return (
    <div data-testid="vd-target-editor" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 15, fontWeight: 500 }}>
        <span aria-hidden="true" style={{ width: 10, height: 10, borderRadius: 5, background: accountColor(acct.id, accounts) }} />{acct.name} · monthly target
      </div>
      <div role="group" aria-label="Target as" style={{ display: 'inline-flex', alignSelf: 'flex-start', gap: 2, padding: 4, borderRadius: 999, background: 'rgba(0,0,0,0.16)' }}>
        <button type="button" aria-pressed={mode === 'pct'} style={seg(mode === 'pct')} onClick={() => switchMode('pct')}>% of bank</button>
        <button type="button" aria-pressed={mode === 'usd'} style={seg(mode === 'usd')} onClick={() => switchMode('usd')} disabled={!(start > 0)}>$ a month</button>
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
        <label htmlFor={`tg-${acct.id}`} style={{ fontSize: 14, color: 'rgba(255,255,255,0.86)' }}>Target</label>
        {mode === 'usd' && <span style={{ fontSize: 18 }}>$</span>}
        <input id={`tg-${acct.id}`} data-testid="vd-target-input" inputMode="decimal" value={val} onChange={e => setVal(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter') save(); if (e.key === 'Escape') onCancel(); }}
          style={{ width: mode === 'usd' ? 110 : 80, fontSize: 18, fontWeight: 600 }} className="num" />
        {mode === 'pct' && <span style={{ fontSize: 18 }}>%</span>}
        <span className="num" style={{ fontSize: 13.5, color: 'rgba(255,255,255,0.86)' }}>
          {mode === 'pct' ? (amt != null ? `= ${fmt$(amt)} a month on ${fmt$(start)}` : '') : (pct != null ? `= ${+pct.toFixed(2)}% of ${fmt$(start)}` : '')}
        </span>
      </div>
      <span style={{ fontSize: 12.5, color: 'rgba(255,255,255,0.8)' }}>The Journal benchmark uses the same number.</span>
      {err && <span style={{ fontSize: 13, color: '#ffa39a' }}>{err}</span>}
      <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end' }}>
        <button type="button" onClick={onCancel} style={{ height: 40, padding: '0 18px', borderRadius: 20, border: 'none', font: 'inherit', fontSize: 14, color: '#fff', background: 'transparent', cursor: 'pointer' }}>Cancel</button>
        <button type="button" data-testid="vd-target-save" onClick={save} disabled={busy}
          style={{ height: 40, padding: '0 20px', borderRadius: 20, border: 'none', font: 'inherit', fontSize: 14, fontWeight: 600, color: '#24221f', background: '#fff', cursor: 'pointer' }}>{busy ? 'Saving…' : 'Save'}</button>
      </div>
    </div>
  );
}
export function MonthlyTargetCard({ account, accounts, tracker, decisions, onAccountsChange }) {
  const [back, setBack] = useState(0);
  const [editing, setEditing] = useState(null);   // account id
  const now = new Date();
  const d = new Date(now.getFullYear(), now.getMonth() - back, 1);
  const Y = d.getFullYear(), M = d.getMonth();
  const events = useMemo(() => closedPnlEvents(tracker, decisions), [tracker, decisions]);
  const s = useMemo(() => journalSummary(account, accounts, events, Y, M), [account, accounts, events, Y, M]);
  const members = s.members || [];
  const per = useMemo(() => (account === 'all' && members.length > 1
    ? members.map(a => ({ a, m: journalSummary(a.id, accounts, events, Y, M).month })) : null), [account, accounts, events, Y, M, members]);
  const m = s.month;
  const frac = pctOf(m);
  const todayISO = nyISODate();
  const monthLbl = d.toLocaleDateString('en-AU', { month: 'short', year: 'numeric' });
  const single = !per ? (members[0] || accounts.find(a => a.id === account) || null) : null;
  const arrows = (
    <span style={{ display: 'inline-flex', gap: 6 }}>
      <button type="button" className="vd-round" style={{ width: 28, height: 28 }} onClick={() => setBack(b => b + 1)} aria-label="Previous month"><ArrowDown size={15} /></button>
      <button type="button" className="vd-round" style={{ width: 28, height: 28 }} onClick={() => setBack(b => Math.max(0, b - 1))} disabled={back === 0} aria-label="Next month"><ArrowUp size={15} /></button>
    </span>
  );
  const saved = updated => { setEditing(null); onAccountsChange && onAccountsChange(updated); };
  const editAcct = editing ? accounts.find(a => a.id === editing) : null;
  const editStart = editAcct ? (per ? (per.find(x => x.a.id === editing) || {}).m?.start : m.start) || 0 : 0;

  return (
    <section className="card vd-card vd-target vd-compact" data-testid="vd-target" data-layout={per ? 'rings' : 'compact'}>
      <div className="flex items-center gap-3" style={{ marginBottom: 8 }}>
        <div className="flex-1 min-w-0">
          <span style={lab}>Monthly target · {monthLbl}</span>
          {per && <div className="num" style={{ ...lab, fontSize: 12.5 }}>{fmt$(m.pnl)} of {fmt$(m.targetAmt)}</div>}
        </div>
        {arrows}
      </div>
      {editAcct ? (
        <TargetEditor acct={editAcct} start={editStart} accounts={accounts} onSaved={saved} onCancel={() => setEditing(null)} />
      ) : per ? (
        <div className="flex items-center gap-4">
          <Rings size={118} stroke={8} gap={12} items={per.slice(0, 4).map(x => ({ color: accountColor(x.a.id, accounts), frac: pctOf(x.m) }))}>
            <span className="num" data-testid="vd-target-pct" style={{ fontSize: 26, fontWeight: 600, lineHeight: 1 }}>{m.targetAmt > 0 ? Math.round(frac * 100) : '—'}%</span>
            <span style={{ fontSize: 11.5, color: 'rgba(255,255,255,0.86)', marginTop: 3 }}>all accounts</span>
          </Rings>
          <div className="flex-1 min-w-0" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            {per.map(({ a, m: am }) => (
              <div key={a.id} data-testid="vd-target-acct" className="flex items-center gap-2">
                <span aria-hidden="true" style={{ width: 10, height: 10, borderRadius: 5, background: accountColor(a.id, accounts), flex: 'none' }} />
                <div className="flex-1 min-w-0" style={{ lineHeight: 1.3 }}>
                  <div style={{ fontSize: 14, fontWeight: 600 }}>{a.name} <span style={{ fontWeight: 500, color: 'rgba(255,255,255,0.86)' }}>{am.targetAmt > 0 ? `${Math.round(pctOf(am) * 100)}%` : '—'}</span></div>
                  <div className="num" title={`${+Number(am.targetPct).toFixed(1)}% of bank`} style={{ fontSize: 12.5, color: 'rgba(255,255,255,0.86)' }}>{fmt$(am.pnl)} of {fmt$(am.targetAmt)}</div>
                </div>
                <PencilBtn label={`Edit ${a.name}'s target`} testid="vd-target-edit" onClick={() => setEditing(a.id)} />
              </div>
            ))}
          </div>
        </div>
      ) : (
        <div className="flex items-center gap-4">
          <Rings size={92} stroke={8} items={[{ color: single ? accountColor(single.id, accounts) : '#6aa8ff', frac }]}>
            <span className="num" data-testid="vd-target-pct" style={{ fontSize: 24, fontWeight: 600, lineHeight: 1 }}>{m.targetAmt > 0 ? Math.round(frac * 100) : '—'}%</span>
          </Rings>
          <div className="flex-1 min-w-0" style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
            <span className="num" style={{ fontSize: 15 }}><b style={{ fontWeight: 600 }}>{fmt$(m.pnl)}</b> <span style={{ color: 'rgba(255,255,255,0.8)' }}>of {fmt$(m.targetAmt)}</span></span>
            <span style={{ fontSize: 13, color: 'rgba(255,255,255,0.8)' }}>{+Number(m.targetPct).toFixed(1)}% of bank{single ? ` · ${single.name}` : ''}</span>
            <PaceLine m={m} back={back} todayISO={todayISO} />
          </div>
          {single && <PencilBtn label="Edit target" testid="vd-target-edit" onClick={() => setEditing(single.id)} />}
        </div>
      )}
    </section>
  );
}

// ── P&L with its line ──
function AreaLine({ points, height = 150 }) {
  const W = 600;
  if (points.length < 2) return <div style={{ height }} />;
  const ys = points.map(p => p.cum), lo = Math.min(0, ...ys), hi = Math.max(0, ...ys);
  const X = i => i / (points.length - 1) * W, Y = v => height - 8 - (v - lo) / ((hi - lo) || 1) * (height - 24);
  // A smooth line: midpoint quadratic curves through the points.
  let d = `M0 ${Y(points[0].cum)}`;
  for (let i = 1; i < points.length; i++) {
    const x0 = X(i - 1), y0 = Y(points[i - 1].cum), x1 = X(i), y1 = Y(points[i].cum), mx = (x0 + x1) / 2;
    d += ` C${mx} ${y0} ${mx} ${y1} ${x1} ${y1}`;
  }
  return (
    <svg width="100%" height={height} viewBox={`0 0 ${W} ${height}`} preserveAspectRatio="none" aria-hidden="true" data-testid="vd-line">
      <defs><linearGradient id="vd-fill" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="rgba(255,255,255,0.28)" /><stop offset="1" stopColor="rgba(255,255,255,0)" /></linearGradient></defs>
      <line x1="0" x2={W} y1={Y(0)} y2={Y(0)} stroke="rgba(255,255,255,0.3)" strokeDasharray="4 6" vectorEffect="non-scaling-stroke" />
      <path d={`${d} L${W} ${height} L0 ${height} Z`} fill="url(#vd-fill)" />
      <path d={d} fill="none" stroke="#fff" strokeWidth="3" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}
function PnlCard({ trades, config, bank, compact = false }) {
  const todayISO = nyISODate();
  const hasToday = useMemo(() => trades.some(t => String(t['Close Date'] || '').slice(0, 10) === todayISO), [trades, todayISO]);
  const [period, setPeriod] = useState(hasToday ? 'today' : 'week');
  const s = useMemo(() => periodSeries(trades, period, todayISO), [trades, period, todayISO]);
  const cap = Number(config?.maxDailyLoss) || 0;
  const pctBank = bank > 0 ? Math.round(s.total / bank * 1000) / 10 : null;
  const title = { today: 'P&L today', week: 'P&L this week', month: 'P&L this month' }[period];
  if (compact) {
    // Layer 1 (Dec 2026): the number first, the line as a strip, the last closes as one row.
    return (
      <section className="card vd-card vd-pnl vd-compact" data-testid="vd-pnl">
        <div className="flex items-center justify-between gap-2">
          <span style={lab}>{title}</span>
          <Seg options={[['today', 'Day'], ['week', 'Wk'], ['month', 'Mo']]} value={period} onChange={setPeriod} testid="vd-pnl-period" />
        </div>
        <div className="flex items-baseline gap-2 mt-1" style={{ flexWrap: 'wrap' }}>
          <span className="num vd-big" data-testid="vd-pnl-value" style={{ color: s.total < 0 ? VTONE.red : '#fff' }}>{money(s.total)}</span>
          {period === 'today' && cap > 0 && <span style={{ ...lab, fontSize: 13 }}>/ {fmt$(cap)} loss cap</span>}
        </div>
        <div style={{ ...lab, fontSize: 12.5 }}>
          {pctBank != null && <>{pctBank >= 0 ? '+' : ''}{pctBank}% of bank · </>}{s.count} closed
        </div>
        <div className="vd-pnl-line"><AreaLine points={s.points} height={56} /></div>
        <div className="vd-steps-mini" data-testid="vd-pnl-steps">
          {s.steps.length ? s.steps.slice(-4).map((p, i) => (
            <span key={i} className="num"><b style={{ color: p.pnl < 0 ? VTONE.red : VTONE.green }}>{money(p.pnl)}</b> {p.label}</span>
          )) : <span>{period === 'today' ? 'Nothing closed yet today' : 'Nothing closed yet'}</span>}
        </div>
      </section>
    );
  }
  return (
    <section className="card vd-card vd-pnl" data-testid="vd-pnl">
      <div className="flex items-start justify-between gap-4">
        <div>
          <div style={lab}>{title}</div>
          <div className="flex items-end gap-3 mt-1">
            <span className="num vd-huge" data-testid="vd-pnl-value">{money(s.total)}</span>
            {period === 'today' && cap > 0 && <span style={{ ...lab, fontSize: 17, lineHeight: 1.2, paddingBottom: 10 }}>/ {fmt$(cap)}<br />loss cap</span>}
          </div>
          <div style={{ ...lab, marginTop: 4 }}>
            {pctBank != null && <>{s.total >= 0 ? '↑' : '↓'} {pctBank >= 0 ? '+' : ''}{pctBank}% of bank · </>}{s.count} trade{s.count === 1 ? '' : 's'} closed
          </div>
        </div>
        <Seg options={[['today', 'Today'], ['week', 'Week'], ['month', 'Month']]} value={period} onChange={setPeriod} testid="vd-pnl-period" />
      </div>
      <div className="mt-3 -mx-6"><AreaLine points={s.points} /></div>
      {s.steps.length > 0 ? (
        <div className="vd-steps">
          {s.steps.map((p, i) => (
            <div key={i} className="text-center">
              <div className={`num vd-step ${p.pnl < 0 ? 'down' : ''}`}>{p.pnl >= 0 ? '↑' : '↓'} {money(p.pnl)}</div>
              <div style={{ ...lab, fontSize: 13 }}>{p.label}</div>
            </div>
          ))}
        </div>
      ) : <div style={{ ...lab, textAlign: 'center' }}>{period === 'today' ? 'Nothing closed yet today' : 'Nothing closed yet'}</div>}
    </section>
  );
}

// ── This week · trades ──
function WeekTradesCard({ trades }) {
  const w = useMemo(() => weekCounts(trades, nyISODate(), 8), [trades]);
  const mx = Math.max(1, ...w.counts);
  return (
    <section className="card vd-card vd-compact" data-testid="vd-week">
      <div style={lab}>Trades this week</div>
      <div className="flex items-end justify-between mt-2 gap-3" style={{ flex: 1 }}>
        <div style={{ flex: 'none' }}>
          <div className="num vd-big">{w.now}</div>
          {w.change != null && <div className="mt-1"><Delta v={w.change} suffix="%" /></div>}
          <div style={{ ...lab, fontSize: 12.5, marginTop: 4, whiteSpace: 'nowrap' }}>last week {w.prev}</div>
        </div>
        <div className="flex items-end justify-end gap-1.5" style={{ height: 96, flex: 1, minWidth: 0 }} title="Trades closed per week, last 8 weeks">
          {w.counts.map((c, i) => (
            <span key={i} style={{ flex: '0 1 12px', minWidth: 5, height: Math.max(6, c / mx * 92), borderRadius: 6,
              background: i === w.counts.length - 1 ? 'linear-gradient(180deg,#6aa8ff,#3d82f0)' : 'linear-gradient(180deg, rgba(255,255,255,0.55), rgba(255,255,255,0.12))' }} />
          ))}
        </div>
      </div>
    </section>
  );
}

// ── What needs you ──
function NeedsYouCard({ rows, expiries, onReview }) {
  const ny = useMemo(() => needsYou(rows, expiries, { todayYmd: tradingSession().yyyymmdd, nyMinutes: nyMinutes(new Date()) }), [rows, expiries]);
  const [hide, setHide] = useState(false);
  const open = (rows || []).filter(r => Number(r.qtyOpen) > 0);
  const first = ny[0];
  if (!first || hide) {
    return (
      <section className="card vd-card vd-compact" data-testid="vd-needs">
        <span style={lab}>Needs you</span>
        <div style={{ fontSize: 19, fontWeight: 600, marginTop: 4 }}>Nothing due</div>
        <p style={{ ...lab, fontSize: 13, marginTop: 6, lineHeight: 1.45, flex: 1 }}>{open.length ? `${open.length} open, all inside their plan: no roll or time exit due.` : 'No open positions.'}</p>
        {open.length > 0 && <button type="button" className="vd-pill-btn mt-2" style={{ alignSelf: 'flex-start', padding: '7px 14px' }} onClick={onReview}>Open ›</button>}
      </section>
    );
  }
  // Dec 2026: up to three, one line each, so the card says everything due at once.
  return (
    <section className="card vd-card vd-compact" data-testid="vd-needs">
      <div className="flex items-center justify-between gap-2">
        <span style={{ ...lab, color: VTONE.amber, fontWeight: 600 }}>{ny.length} need{ny.length === 1 ? 's' : ''} you</span>
        <button type="button" className="vd-round" style={{ width: 30, height: 30 }} onClick={() => setHide(true)} aria-label="Hide"><X size={14} /></button>
      </div>
      <div className="flex flex-col gap-2 mt-2" style={{ flex: 1 }}>
        {ny.slice(0, 3).map((it, i) => (
          <div key={i} className="flex items-center gap-2" data-testid="vd-needs-item" style={{ fontSize: 13.5, minWidth: 0 }}>
            <span className="vd-badge" style={{ flex: 'none', padding: '2px 8px', fontSize: 11.5 }}>{it.badge}</span>
            <span style={{ fontWeight: 600, flex: 'none' }}>{it.title}</span>
            <span style={{ ...lab, fontSize: 12.5, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{it.row.underlying} {bareStrategy(it.row.strategy).toLowerCase()}</span>
          </div>
        ))}
        {ny.length > 3 && <span style={{ ...lab, fontSize: 12.5 }}>+{ny.length - 3} more</span>}
      </div>
      <button type="button" className="vd-pill-btn mt-2" style={{ alignSelf: 'flex-start', padding: '7px 14px' }} onClick={onReview} data-testid="vd-needs-review">Review in Open ›</button>
    </section>
  );
}

// ── Realised P&L bars ──
// A year is twelve columns in a card about 220px wide, so (Dec 2026) the labels go to
// initials, the gap narrows, and the value tag is taken out of the flow and pinned inside
// the card. Left in the flow, the tag's ~70px set the column's minimum width and the whole
// row grew past the card: the last months and the current month's tag drew over the tile beside it.
const TAG_COLS = 4;   // a tag is about four columns wide, so two any closer would touch
function tagSide(i, n) {
  if (i <= 1) return { left: 0 };
  if (i >= n - 2) return { right: 0 };
  return { left: '50%', transform: 'translateX(-50%)' };
}
export function RealisedCard({ trades }) {
  const [mode, setMode] = useState('week');
  const bars = useMemo(() => realisedBars(trades, mode, nyISODate()), [trades, mode]);
  const mx = Math.max(1, ...bars.map(b => Math.abs(b.pnl)));
  const tight = bars.length > 5;   // a year, and the six-week months
  const nowI = bars.findIndex(b => b.now);
  const maxI = bars.findIndex(b => b.pnl !== 0 && Math.abs(b.pnl) === mx);
  const apart = tight ? TAG_COLS : 2;   // wide columns hold the two tags apart by themselves
  const tagged = i => bars[i].pnl !== 0 && (i === nowI || (i === maxI && (nowI < 0 || Math.abs(maxI - nowI) >= apart)));
  return (
    <section className="card vd-card vd-compact" data-testid="vd-realised">
      <div className="flex items-center justify-between gap-2">
        <span style={lab}>Realised P&amp;L</span>
        <Seg options={[['week', 'Wk'], ['month', 'Mo'], ['year', 'Yr']]} value={mode} onChange={setMode} testid="vd-realised-mode" />
      </div>
      <div className="flex items-end mt-2" style={{ height: 128, gap: tight ? 3 : 8, overflow: 'hidden' }}>
        {bars.map((b, i) => (
          <div key={i} className="flex-1 flex flex-col items-center justify-end h-full" data-testid="vd-realised-bar"
            style={{ minWidth: 0, position: 'relative', gap: tight ? 6 : 8 }} title={`${b.label}: ${fmt$(b.pnl)}`}>
            {tagged(i) && <span className="vd-tag" data-testid="vd-realised-tag" style={{ position: 'absolute', top: 0, ...tagSide(i, bars.length), pointerEvents: 'none' }}>{money(b.pnl)}</span>}
            <span style={{ width: '100%', maxWidth: 34, height: Math.max(b.pnl ? 5 : 3, Math.abs(b.pnl) / mx * 78), borderRadius: 9, opacity: b.future ? 0.35 : 1,
              background: b.now ? 'linear-gradient(180deg,#6aa8ff,#3d82f0)' : b.pnl < 0 ? 'linear-gradient(180deg, rgba(255,163,154,0.85), rgba(255,163,154,0.35))' : 'linear-gradient(180deg, rgba(255,255,255,0.6), rgba(255,255,255,0.14))' }} />
            <span style={{ ...lab, fontSize: tight ? 11 : 12, color: b.now ? '#fff' : lab.color, fontWeight: b.now ? 700 : 400 }}>{(tight && b.short) || b.label}</span>
          </div>
        ))}
      </div>
    </section>
  );
}

// ── Right-hand tiles ──
const history = new Map();      // symbol → recent prices, kept across page changes
const histSubs = new Set();
function useHistory(sym) {
  const q = useLiveQuote(sym);
  const px = q && (q.last ?? q.mark);
  useEffect(() => {
    if (!(px > 0)) return;
    const a = history.get(sym) || [];
    if (a[a.length - 1] !== px) { a.push(px); if (a.length > 240) a.shift(); history.set(sym, a); histSubs.forEach(f => f()); }
  }, [sym, px]);
  useSyncExternalStore(f => { histSubs.add(f); return () => histSubs.delete(f); }, () => (history.get(sym) || []).length);
  return { q, px, series: history.get(sym) || [] };
}
function Spark({ series, H = 120 }) {
  if (series.length < 2) return <div style={{ height: H }} />;
  const lo = Math.min(...series), hi = Math.max(...series), W = 200;
  const pts = series.map((v, i) => `${(i / (series.length - 1)) * W},${H - 10 - (v - lo) / ((hi - lo) || 1) * (H - 30)}`).join(' ');
  return (
    <svg width="100%" height={H} viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" aria-hidden="true">
      <polyline points={`0,${H} ${pts} ${W},${H}`} fill="rgba(106,168,255,0.16)" stroke="none" />
      <polyline points={pts} fill="none" stroke="#6aa8ff" strokeWidth="2.5" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}
function SpxTile({ wide = false, card = false, compact = false }) {
  const { q, px, series } = useHistory('SPX');
  const chg = px > 0 && q.close ? (px / q.close - 1) * 100 : null;
  if (compact) {
    return (
      <section className="card vd-card vd-compact" data-testid="vd-spx">
        <div className="flex items-center gap-2"><span style={lab}>SPX</span><span className="vd-live-pill" style={{ marginLeft: 'auto' }}>{q && q.ts ? 'LIVE' : 'NO FEED'}</span></div>
        <div className="flex items-baseline gap-2 mt-1" style={{ flexWrap: 'wrap' }}>
          <span className="num vd-big">{px > 0 ? px.toLocaleString('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 }) : '—'}</span>
          {chg != null && <span className={`vd-delta ${chg >= 0 ? 'up' : 'down'}`}>{chg >= 0 ? '+' : '−'}{Math.abs(chg).toFixed(2)}%</span>}
        </div>
        <div style={{ flex: 1, minHeight: 40, marginTop: 6 }} className="-mx-2"><Spark series={series} H={64} /></div>
      </section>
    );
  }
  return (
    <div className={`card vd-tile${wide ? ' vd-tile-wide' : ''}${card ? ' vd-solo' : ''}`} data-testid="vd-spx">
      <div className="flex items-center gap-2"><Activity size={22} /><span className="vd-live-pill">{q && q.ts ? 'LIVE' : 'NO FEED'}</span></div>
      <div className="-mx-4 mt-1"><Spark series={series} /></div>
      <div className="flex items-baseline gap-2 flex-wrap">
        <span className="num vd-tile-num" style={{ fontSize: 36, fontWeight: 600, letterSpacing: '-0.02em' }}>{px > 0 ? px.toLocaleString('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 }) : '—'}</span>
        {chg != null && <span className={`vd-delta ${chg >= 0 ? 'up' : 'down'}`}>{chg >= 0 ? '+' : '−'}{Math.abs(chg).toFixed(2)}%</span>}
      </div>
      <div style={{ fontSize: 18 }}>SPX</div>
    </div>
  );
}
// Batting average (Nov 2026): a dial with a ring per real-money account and the
// overall number in the centre, red under 65, amber 65–75, green 75+. Paper is listed
// but not counted. One account picked → just that account.
export function BattingTile({ tracker, decisions, accounts = [], account, dial = 190 }) {
  const [days, setDays] = useState(90);
  const b = useMemo(() => battingByAccount({ tracker, decisions, accounts, todayISO: nyISODate(), days }), [tracker, decisions, accounts, days]);
  const one = account && account !== 'all' ? b.rows.find(r => r.id === account) : null;
  const rows = one ? [one] : b.rows;
  const rings = one ? [one] : b.rows.filter(r => !r.paper && r.total > 0);
  const overall = one ? { ba: one.ba, total: one.total } : b.overall;
  const seg = (v, t) => (
    <button type="button" key={t} onClick={() => setDays(v)} data-testid={`ba-window-${t}`}
      style={{ padding: '3px 10px', borderRadius: 999, border: 'none', fontSize: 12.5, cursor: 'pointer',
        background: days === v ? 'rgba(255,255,255,0.9)' : 'transparent', color: days === v ? '#2a2622' : 'rgba(255,255,255,0.85)' }}>{t}</button>
  );
  return (
    <div className={`card vd-tile vd-tile-wide vd-solo${dial < 190 ? ' vd-compact' : ''}`} data-testid="vd-win">
      <div className="flex items-center gap-2">
        <Target size={22} />
        <span style={{ fontSize: 16 }}>Batting average</span>
        {!one && <Delta v={b.overall.change} suffix=" pts" />}
        <span className="ml-auto" style={{ display: 'inline-flex', gap: 2, padding: 2, borderRadius: 999, background: 'rgba(0,0,0,0.18)' }}>{seg(90, '90d')}{seg(null, 'All')}</span>
      </div>
      <div className="flex items-center gap-4 mt-2" style={{ flexWrap: 'wrap' }}>
        <div style={{ flex: '0 0 auto', width: `min(${dial}px, 100%)` }}>
          <BattingDial rings={rings} overall={overall} size={dial} label={one ? one.name : 'all real accounts'} />
        </div>
        <div style={{ flex: '1 1 140px', minWidth: 0, display: 'flex', flexDirection: 'column', gap: 6 }} data-testid="ba-rows">
          {rows.map(r => {
            const z = baZone(r.ba);
            return (
              <div key={r.id} className="flex items-center gap-2" style={{ fontSize: 13.5, opacity: r.paper && !one ? 0.6 : 1 }} data-testid={`ba-row-${r.id}`}>
                <span aria-hidden="true" style={{ width: 9, height: 9, borderRadius: 5, background: r.color, flex: '0 0 auto' }} />
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{r.name}</span>
                <span className="ml-auto num" style={{ fontWeight: 600, color: r.paper && !one ? 'rgba(255,255,255,0.75)' : z ? BA_COLOURS[z] : 'rgba(255,255,255,0.6)' }}>{r.ba != null ? Math.round(r.ba) + '%' : '—'}</span>
                <span className="num" style={{ ...lab, fontSize: 12, minWidth: 40, textAlign: 'right', whiteSpace: 'nowrap' }} title={r.paper && !one ? 'Paper: not counted in the overall' : undefined}>{r.paper && !one ? 'excluded' : `${r.wins}/${r.total}`}</span>
              </div>
            );
          })}
          {!one && <div style={{ ...lab, fontSize: 11.5 }}>red &lt; 65 · amber 65–75 · green 75+</div>}
        </div>
      </div>
    </div>
  );
}
function MonthTile({ trades, decisions }) {
  const a = useMemo(() => monthActivity(trades, decisions, nyISODate(), sessionDateOf), [trades, decisions]);
  const mx = Math.max(1, a.opened, a.closed);
  const row = (label, n, blue) => (
    <div className="mt-3" key={label}>
      <div className="flex justify-between" style={{ fontSize: 13.5, color: 'rgba(255,255,255,0.8)' }}><span>{label}</span><span className="num">{n}</span></div>
      <div className="vd-bar mt-1.5"><span style={{ width: `${n / mx * 100}%`, background: blue ? 'linear-gradient(90deg,#6aa8ff,#3d82f0)' : 'rgba(255,255,255,0.75)' }} /></div>
    </div>
  );
  return (
    <div className="card vd-tile" data-testid="vd-month">
      <Layers size={24} />
      <div style={{ fontSize: 13.5, color: 'rgba(255,255,255,0.72)', marginTop: 10 }}>This month</div>
      {row('Opened', a.opened)}{row('Closed', a.closed)}{row('Won', a.won)}{row('Lost', a.lost, true)}
    </div>
  );
}
function RiskTile({ risk, cap }) {
  const pct = cap > 0 ? Math.min(100, risk / cap * 100) : null;
  return (
    <div className="card vd-tile" data-testid="vd-risk">
      <div style={{ ...lab, fontSize: 13.5 }}>{pct != null ? `${Math.round(pct)}% of the cap` : 'no cap set'}</div>
      <div className="vd-bar mt-2"><span style={{ width: `${pct || 0}%`, background: pct >= 80 ? '#ffa39a' : 'linear-gradient(90deg,#6aa8ff,#3d82f0)' }} /></div>
      <div style={{ flex: 1 }} />
      <div className="num vd-tile-num" style={{ fontSize: 40, fontWeight: 600, letterSpacing: '-0.02em' }}>{fmt$(risk)}</div>
      <div style={{ fontSize: 18 }}>Open risk</div>
      {cap > 0 && <div style={{ ...lab, fontSize: 12.5 }}>of {fmt$(cap)}</div>}
    </div>
  );
}

// ── An open position, as the design's "player" card ──
// Nov 2026: the bars say how the trade is tracking, not just where in time it is.
// 45DTE: one bar per trading day, open → expiry. A day this browser saw a mark for is
// green (up) or red (under water), as tall as the P&L against the exit lines; a day
// without one is drawn in the status colour; days to come are faint. The white bar is
// the 21 DTE manage day, a diamond an event inside the trade. 0DTE: bars across the
// session to the exit, lit in the status colour.
const VTONE = { green: '#7ee2a0', amber: '#ffd479', red: '#ffa39a', grey: 'rgba(255,255,255,0.55)', purple: '#d4b0ff', blue: '#8fc0ff' };
export function tradingDays(startYmd, endYmd) {
  const out = [];
  if (!startYmd || !endYmd) return out;
  const p = y => Date.UTC(+y.slice(0, 4), +y.slice(4, 6) - 1, +y.slice(6, 8));
  for (let t = p(startYmd); t <= p(endYmd) && out.length < 400; t += 864e5) {
    const d = new Date(t), dow = d.getUTCDay();
    if (dow !== 0 && dow !== 6) out.push(`${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}`);
  }
  return out;
}
export function dayBars(row, marks, todayYmd) {
  const days = tradingDays(row.startYmd, row.expiry);
  const scale = Math.max(1, Math.abs(row.stop || 0), Math.abs(row.target || 0));
  const status = VTONE[row.tone] || VTONE.grey;
  const evDays = new Set((row.events || []).map(e => String(e.date || '').slice(0, 10).replace(/-/g, '')));
  return days.map(y => {
    const past = y <= todayYmd;
    const mark = y === todayYmd && row.posPnl != null ? row.posPnl : marks[y];
    if (row.closeYmd && y === row.closeYmd && !past) return { y, h: 44, color: '#ffffff', manage: true, event: evDays.has(y) };
    if (!past) return { y, h: 14, color: 'rgba(255,255,255,0.30)', event: evDays.has(y), manage: y === row.closeYmd };
    if (mark == null) return { y, h: 16, color: status, dim: true, event: evDays.has(y), manage: y === row.closeYmd };
    return { y, h: 12 + Math.min(1, Math.abs(mark) / scale) * 32, color: mark >= 0 ? VTONE.green : VTONE.red, mark, event: evDays.has(y), manage: y === row.closeYmd };
  });
}
// The ring: how much of the hold is used, the time left in the middle (Dec 2026).
export function CountdownRing({ clock, color, size = 128 }) {
  const st = 11, r = (size - st) / 2, c = 2 * Math.PI * r, f = clock ? clock.frac : 0;
  return (
    <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} role="img" aria-label={clock ? `${clock.big} ${clock.sub}` : 'no exit date'} data-testid="vd-countdown" style={{ flex: '0 0 auto' }}>
      <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="rgba(255,255,255,0.14)" strokeWidth={st} />
      {f > 0 && <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke={color} strokeWidth={st} strokeLinecap="round"
        strokeDasharray={`${c * f} ${c}`} transform={`rotate(-90 ${size / 2} ${size / 2})`} />}
      <text x="50%" y="47%" textAnchor="middle" dominantBaseline="middle" fill="#fff" fontSize={size * 0.24} fontWeight="600" className="num">{clock ? clock.big : '—'}</text>
      <text x="50%" y="67%" textAnchor="middle" fill="rgba(255,255,255,0.7)" fontSize={size * 0.105}>{clock ? clock.sub : 'no exit date'}</text>
    </svg>
  );
}
// Stop ← 0 → target, the dot where the P&L sits.
function StopTargetMeter({ row }) {
  const pg = exitProgress(row.posPnl, row.stop, row.target);
  const f = pg ? (pg.side === 'target' ? pg.frac : -pg.frac) : 0;
  const x = 50 + f * 50;
  return (
    <div data-testid="vd-meter" title={pg ? `${Math.round(pg.frac * 100)}% to the ${pg.side}` : 'no live price'}>
      <div style={{ position: 'relative', height: 16 }}>
        <span style={{ position: 'absolute', left: 0, right: 0, top: 5, height: 6, borderRadius: 3, background: 'rgba(255,255,255,0.14)' }} />
        {pg && <span style={{ position: 'absolute', top: 5, height: 6, borderRadius: 3, left: `${Math.min(50, x)}%`, width: `${Math.abs(x - 50)}%`, background: f >= 0 ? VTONE.green : VTONE.red }} />}
        <span style={{ position: 'absolute', left: 'calc(50% - 1px)', top: 1, width: 2, height: 14, background: 'rgba(255,255,255,0.5)' }} />
        {pg && <span style={{ position: 'absolute', top: 1, left: `calc(${x}% - 7px)`, width: 14, height: 14, borderRadius: 7, background: '#fff' }} />}
      </div>
      <div className="flex justify-between" style={{ fontSize: 11.5, color: 'rgba(255,255,255,0.55)', marginTop: 2 }}><span>stop</span><span>target</span></div>
    </div>
  );
}
// An open trade (Dec 2026): what it is, the time left to its exit as a ring, the P&L,
// where it sits between stop and target, and the day strip. Only what the Open tab shows.
export function PositionCard({ row, accounts }) {
  const r = row.r;
  const is0 = row.is0;
  const todayYmd = tradingSession().yyyymmdd;
  const stCol = VTONE[row.tone] || VTONE.grey;
  const acctCol = accountColor(row.account, accounts);
  const acctName = (accounts || []).find(a => a.id === row.account)?.name || '';
  const clock = exitClock(row, { nowMin: nyMinutes(new Date()), todayYmd });
  let bars = [], nowFrac = 0;
  if (is0) {
    nowFrac = clock ? clock.frac : 0;
    const N = 40;
    bars = Array.from({ length: N }, (_, i) => (i / N <= nowFrac ? { h: 18 + (i % 3) * 6, color: stCol } : { h: 12, color: 'rgba(255,255,255,0.28)' }));
  } else if (row.expiry && row.startYmd) {
    bars = dayBars(row, marksFor(row.key), todayYmd);
    const done = bars.filter(b => b.y <= todayYmd).length;
    nowFrac = bars.length ? done / bars.length : 0;
  }
  const qty = row.qtyOpen;
  return (
    <section className="card vd-card vd-player" data-testid="vd-position" data-tone={row.tone}>
      <div className="flex items-center gap-3">
        <div className="vd-bubble" style={{ background: BUBBLE[0], cursor: 'default', boxShadow: `0 0 0 3px ${acctCol}`, width: 46, height: 46, fontSize: 12.5, flex: '0 0 auto', marginRight: 4 }}>{String(row.underlying || '').slice(0, 4)}</div>
        <div className="flex-1 min-w-0">
          <div style={{ fontSize: 16.5, fontWeight: 600, lineHeight: 1.2, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{bareStrategy(row.strategy)}{row.chain ? ' · rolled' : ''}</div>
          <div className="num" style={{ fontSize: 12.5, color: 'rgba(255,255,255,0.7)', marginTop: 2, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {row.strikes.join('/')} · {qty} ct{acctName ? <> · <span data-testid="vd-position-account" style={{ color: acctCol, fontWeight: 600 }}>{acctName}</span></> : null}</div>
        </div>
        <span data-testid="vd-position-status" style={{ padding: '4px 11px', borderRadius: 999, background: stCol, color: '#24221f', fontSize: 12.5, fontWeight: 600, whiteSpace: 'nowrap' }}>{row.label}</span>
      </div>
      <div className="flex items-center gap-4 mt-4">
        <CountdownRing clock={clock} color={clock && clock.due ? VTONE.amber : stCol} />
        <span className="num" data-testid="vd-position-pnl" style={{ fontSize: 34, fontWeight: 600, letterSpacing: '-0.02em', color: row.posPnl == null ? '#fff' : row.posPnl >= 0 ? VTONE.green : VTONE.red }}>{row.posPnl == null ? '—' : fmtSigned(row.posPnl)}</span>
      </div>
      <div className="mt-4"><StopTargetMeter row={row} /></div>
      <div className="vd-wave mt-3" aria-hidden="true" style={{ height: 52 }}>
        {bars.map((b, i) => (
          <span key={i} style={{ position: 'relative', height: b.h, background: b.color, opacity: b.dim ? 0.55 : 1, width: bars.length > 50 ? 3 : 4 }}>
            {b.event && <i style={{ position: 'absolute', left: '50%', top: -14, width: 7, height: 7, marginLeft: -3.5, background: '#ffd479', transform: 'rotate(45deg)' }} />}
          </span>
        ))}
        <span className="vd-wave-now" style={{ left: `${nowFrac * 100}%` }} />
      </div>
    </section>
  );
}

function MiniRing({ frac, color, size = 30 }) {
  const st = 4, r = (size - st) / 2, c = 2 * Math.PI * r;
  return (
    <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden="true" style={{ flex: 'none' }}>
      <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="rgba(255,255,255,0.16)" strokeWidth={st} />
      {frac > 0 && <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke={color} strokeWidth={st} strokeLinecap="round"
        strokeDasharray={`${c * Math.min(1, frac)} ${c}`} transform={`rotate(-90 ${size / 2} ${size / 2})`} />}
    </svg>
  );
}
// One open trade as a row (Dec 2026, second pass): the same facts as the card — what it
// is, time to exit, P&L, stop–target, the day strip — in one line, so four trades take
// a quarter of the height and read down a column.
export function PositionRow({ row, accounts }) {
  const is0 = row.is0;
  const todayYmd = tradingSession().yyyymmdd;
  const stCol = VTONE[row.tone] || VTONE.grey;
  const acctCol = accountColor(row.account, accounts);
  const acctName = (accounts || []).find(a => a.id === row.account)?.name || '';
  const clock = exitClock(row, { nowMin: nyMinutes(new Date()), todayYmd });
  let bars = [], nowFrac = 0;
  if (is0) {
    nowFrac = clock ? clock.frac : 0;
    const N = 32;
    bars = Array.from({ length: N }, (_, i) => (i / N <= nowFrac ? { h: 12 + (i % 3) * 4, color: stCol } : { h: 8, color: 'rgba(255,255,255,0.28)' }));
  } else if (row.expiry && row.startYmd) {
    bars = dayBars(row, marksFor(row.key), todayYmd).map(b => ({ ...b, h: Math.round(b.h * 0.6) }));
    const done = bars.filter(b => b.y <= todayYmd).length;
    nowFrac = bars.length ? done / bars.length : 0;
  }
  const pnlCol = row.posPnl == null ? '#fff' : row.posPnl >= 0 ? VTONE.green : VTONE.red;
  return (
    <div className="vd-prow" data-testid="vd-position" data-tone={row.tone}>
      <div className="vd-prow-id">
        <div className="vd-bubble" style={{ background: BUBBLE[0], cursor: 'default', boxShadow: `0 0 0 2.5px ${acctCol}`, width: 38, height: 38, fontSize: 11, flex: '0 0 auto', margin: 0 }}>{String(row.underlying || '').slice(0, 4)}</div>
        <div className="min-w-0">
          <div style={{ fontSize: 14.5, fontWeight: 600, lineHeight: 1.2, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{bareStrategy(row.strategy)}{row.chain ? ' · rolled' : ''}</div>
          <div className="num" style={{ fontSize: 12, color: 'rgba(255,255,255,0.7)', marginTop: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {row.strikes.join('/')} · {row.qtyOpen} ct{acctName ? <> · <span data-testid="vd-position-account" style={{ color: acctCol, fontWeight: 600 }}>{acctName}</span></> : null}</div>
        </div>
      </div>
      <div className="vd-prow-clock" data-testid="vd-countdown" aria-label={clock ? `${clock.big} ${clock.sub}` : 'no exit date'}>
        <MiniRing frac={clock ? clock.frac : 0} color={clock && clock.due ? VTONE.amber : stCol} />
        <div style={{ lineHeight: 1.15, minWidth: 0 }}>
          <div className="num" style={{ fontSize: 16, fontWeight: 600, color: clock && clock.due ? VTONE.amber : '#fff', whiteSpace: 'nowrap' }}>{clock ? clock.big : '—'}</div>
          <div style={{ fontSize: 11.5, color: 'rgba(255,255,255,0.65)', whiteSpace: 'nowrap' }}>{clock ? clock.sub : 'no exit date'}</div>
        </div>
      </div>
      <span className="num vd-prow-pnl" data-testid="vd-position-pnl" style={{ color: pnlCol }}>{row.posPnl == null ? '—' : fmtSigned(row.posPnl)}</span>
      <div className="vd-prow-meter"><StopTargetMeter row={row} /></div>
      <div className="vd-wave vd-prow-wave" aria-hidden="true">
        {bars.map((b, i) => (
          <span key={i} style={{ position: 'relative', height: b.h, background: b.color, opacity: b.dim ? 0.55 : 1, width: bars.length > 40 ? 2 : 3 }}>
            {b.event && <i style={{ position: 'absolute', left: '50%', top: -9, width: 5, height: 5, marginLeft: -2.5, background: '#ffd479', transform: 'rotate(45deg)' }} />}
          </span>
        ))}
        <span className="vd-wave-now" style={{ left: `${nowFrac * 100}%` }} />
      </div>
      <span className="vd-prow-status" data-testid="vd-position-status" style={{ background: stCol }}>{row.label}</span>
    </div>
  );
}

// Open risk (Dec 2026): a ring of risk against the cap, one arc per account in its colour.
export function OpenRiskCard({ rows, cap, accounts }) {
  const { parts, total } = useMemo(() => riskByAccount(rows, liveRiskOf), [rows]);
  const size = 108, st = 11, cx = size / 2, R = (size - st) / 2, C = 2 * Math.PI * R;
  const pct = cap > 0 ? total / cap : null;
  const fill = pct != null ? Math.min(1, pct) : (total > 0 ? 1 : 0);
  let off = 0;
  const arcs = parts.map(p => {
    const len = total > 0 ? p.risk / total * fill * C : 0;
    const a = { id: p.id, len, off, color: accountColor(p.id, accounts) };
    off += len;
    return a;
  });
  const name = id => (accounts || []).find(a => a.id === id)?.name || id || 'Unassigned';
  const tone = pct == null ? '#fff' : pct >= 1 ? VTONE.red : pct >= 0.8 ? VTONE.amber : '#fff';
  return (
    <section className="card vd-card vd-compact" data-testid="vd-risk">
      <div className="flex items-baseline justify-between gap-2"><span style={lab}>Open risk</span>
        {cap > 0 && <span className="num" style={{ fontSize: 12.5, fontWeight: 600, color: tone === '#fff' ? 'rgba(255,255,255,0.75)' : tone }}>{fmt$(total)} of {fmt$(cap)}</span>}</div>
      <div className="flex items-center gap-4 mt-2" style={{ flex: 1 }}>
        <svg style={{ flex: 'none' }} width={size} height={size} viewBox={`0 0 ${size} ${size}`} role="img" aria-label={`Open risk ${fmt$(total)}${cap > 0 ? ` of ${fmt$(cap)}` : ''}`}>
          <circle cx={cx} cy={cx} r={R} fill="none" stroke="rgba(255,255,255,0.14)" strokeWidth={st} />
          {arcs.map(a => a.len > 0 && (
            <circle key={a.id} cx={cx} cy={cx} r={R} fill="none" stroke={a.color} strokeWidth={st}
              strokeDasharray={`${Math.max(0.1, a.len - (arcs.length > 1 ? 3 : 0))} ${C}`} strokeDashoffset={-a.off} transform={`rotate(-90 ${cx} ${cx})`} />
          ))}
          <text x="50%" y="47%" textAnchor="middle" dominantBaseline="middle" fill={tone} fontSize={pct != null ? 25 : 17} fontWeight="600" className="num" data-testid="vd-risk-pct">{pct != null ? `${Math.round(pct * 100)}%` : fmt$(total)}</text>
          <text x="50%" y="67%" textAnchor="middle" fill="rgba(255,255,255,0.65)" fontSize="11">{pct != null ? 'of cap' : 'no cap set'}</text>
        </svg>
      <div className="flex flex-col gap-1.5" style={{ fontSize: 13.5, flex: 1, minWidth: 0 }}>
        {parts.map(p => (
          <div key={p.id} className="flex items-center gap-2" data-testid="vd-risk-acct">
            <span aria-hidden="true" style={{ width: 9, height: 9, borderRadius: 5, background: accountColor(p.id, accounts) }} />
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{name(p.id)}</span>
            <span className="ml-auto num" style={{ fontWeight: 600 }}>{fmt$(p.risk)}</span>
          </div>
        ))}
        {!parts.length && <div style={lab}>Nothing at risk.</div>}
      </div>
      </div>
    </section>
  );
}

// ── Analytics tiles (Dec 2026): the Analytics page's answers as pictures, last 90 days.
// Each opens its section on the Analytics page.
function ATile({ title, right, onOpen, testid, children }) {
  return (
    <section className="card vd-card vd-atile vd-compact" data-testid={testid} role={onOpen ? 'button' : undefined} tabIndex={onOpen ? 0 : undefined}
      onClick={onOpen || undefined} onKeyDown={onOpen ? e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onOpen(); } } : undefined}
      style={{ cursor: onOpen ? 'pointer' : 'default' }}>
      <div className="flex items-baseline justify-between gap-2"><span style={{ ...lab, fontSize: 13 }}>{title}</span>{right}</div>
      <div className="mt-2">{children}</div>
    </section>
  );
}
export function AnalyticsTiles({ authenticated, account, accounts, onOpen }) {
  const [log, setLog] = useState(null);
  const [shadow, setShadow] = useState(null);
  useEffect(() => {
    if (!authenticated) return undefined;
    let live = true;
    Promise.resolve().then(() => api.getTradeLog()).then(d => { if (live) setLog(Array.isArray(d) ? d : []); }).catch(() => { if (live) setLog([]); });
    Promise.resolve().then(() => (api.getShadow ? api.getShadow(account) : [])).then(d => { if (live) setShadow(Array.isArray(d) ? d : []); }).catch(() => { if (live) setShadow([]); });
    return () => { live = false; };
  }, [authenticated, account]);
  const trades = useMemo(() => recentStory(storyTrades(log || [], account, accounts), nyISODate(), 90), [log, account, accounts]);
  const wl = useMemo(() => winLoss(trades), [trades]);
  const bins = useMemo(() => rHistogram(trades), [trades]);
  const ar = useMemo(() => avgR(trades), [trades]);
  const dd = useMemo(() => drawdownPath(trades), [trades]);
  const hon = useMemo(() => {
    const rows = shadow || [];
    const eng = ['0DTE', '45DTE'].map(e => [e, rows.filter(r => r.engine === e).length]).sort((a, b) => b[1] - a[1])[0];
    if (!eng || !eng[1]) return null;
    const h = honesty(rows, eng[0]);
    return h.win ? { engine: eng[0], ...h.win } : null;
  }, [shadow]);
  const go = id => (onOpen ? () => onOpen(id) : null);
  const none = <div style={lab}>{log == null ? 'Loading…' : 'No closed tickets in 90 days.'}</div>;

  const mxWL = Math.max(wl.avgWin || 0, wl.avgLoss || 0) || 1;
  const bar = (v, col, ink) => (
    <div style={{ position: 'relative', height: 26, marginTop: 10 }}>
      <span style={{ position: 'absolute', left: 0, top: 0, bottom: 0, width: `${Math.max(14, (v || 0) / mxWL * 82)}%`, borderRadius: 13, background: col }} />
      <span className="num" style={{ position: 'absolute', left: `calc(${Math.max(14, (v || 0) / mxWL * 82)}% + 8px)`, top: 4, fontWeight: 600, fontSize: 14.5, color: ink }}>{v != null ? fmt$(v) : '—'}</span>
    </div>
  );
  const mxB = Math.max(1, ...bins.map(b => b.n));
  const ddMin = Math.min(-1, ...dd.path);
  const ddPts = dd.path.map((v, i) => `${(i / Math.max(1, dd.path.length - 1)) * 300},${4 + (v / ddMin) * 80}`).join(' ');
  return (
    <div className="vd-row vd-row-analytics" data-testid="vd-analytics">
      <ATile title="Average win vs loss" testid="vd-a-winloss" onOpen={go('edge')}
        right={wl.pf != null ? <span className="num" style={{ fontSize: 13 }}>profit factor <b>{wl.pf.toFixed(2)}×</b></span> : null}>
        {trades.length ? <>{bar(wl.avgWin, VTONE.green, '#fff')}{bar(wl.avgLoss, VTONE.red, '#fff')}</> : none}
      </ATile>
      <ATile title="Results in R" testid="vd-a-r" onOpen={go('edge')}
        right={ar != null ? <span className="num" style={{ fontWeight: 600, color: ar >= 0 ? VTONE.green : VTONE.red }}>{ar >= 0 ? '+' : '−'}{Math.abs(ar).toFixed(2)}R</span> : null}>
        {bins.some(b => b.n) ? (
          <>
            <div className="flex items-end gap-1.5" style={{ height: 72 }}>
              {bins.map((b, i) => <span key={i} title={`${b.n}`} style={{ flex: 1, height: `${Math.max(b.n ? 6 : 2, b.n / mxB * 72)}px`, borderRadius: 5, background: b.lo < 0 ? VTONE.red : VTONE.green, opacity: b.n ? 0.9 : 0.25 }} />)}
            </div>
            <div className="flex justify-between" style={{ fontSize: 11.5, color: 'rgba(255,255,255,0.55)', marginTop: 4 }}><span>loss</span><span>0</span><span>win</span></div>
          </>
        ) : none}
      </ATile>
      <ATile title="Drawdown" testid="vd-a-dd" onOpen={go('rolling')}
        right={dd.worst < 0 ? <span className="num" style={{ fontWeight: 600, color: VTONE.red }}>{fmt$(dd.worst)}</span> : null}>
        {trades.length ? (
          <svg viewBox="0 0 300 88" width="100%" height="88" preserveAspectRatio="none" aria-label={`Worst drawdown ${fmt$(dd.worst)}`}>
            <polygon points={`0,4 ${ddPts} 300,4`} fill="rgba(255,163,154,0.28)" />
            <polyline points={ddPts} fill="none" stroke={VTONE.red} strokeWidth="2.5" vectorEffect="non-scaling-stroke" />
          </svg>
        ) : none}
      </ATile>
      <ATile title="Engine said vs won" testid="vd-a-honesty" onOpen={go('verdicts')}
        right={hon ? <span style={{ fontSize: 12, color: 'rgba(255,255,255,0.6)' }}>{hon.engine}</span> : null}>
        {hon ? (
          <>
            {[['win chance said', hon.said, VTONE.blue], ['won', hon.rate, VTONE.green]].map(([t, v, col]) => (
              <div key={t} style={{ marginTop: 6 }}>
                <div className="flex justify-between" style={{ fontSize: 12.5, color: 'rgba(255,255,255,0.7)' }}><span>{t}</span><span className="num" style={{ color: '#fff', fontWeight: 600 }}>{Math.round(v * 100)}%</span></div>
                <div style={{ height: 10, borderRadius: 5, background: 'rgba(255,255,255,0.14)', marginTop: 4 }}><div style={{ width: `${Math.round(v * 100)}%`, height: '100%', borderRadius: 5, background: col }} /></div>
              </div>
            ))}
            <div data-testid="vd-a-honesty-read" style={{ fontSize: 12.5, fontWeight: 600, marginTop: 8, color: !hon.enough ? 'rgba(255,255,255,0.6)' : hon.read && hon.read.tone === 'good' ? VTONE.green : VTONE.amber }}>
              {!hon.enough ? `too few to read · ${hon.n}` : hon.read && hon.read.tone === 'good' ? `in range · ${hon.n} trades` : `off · ${hon.n} trades`}</div>
          </>
        ) : <div style={lab}>{shadow == null ? 'Loading…' : 'No settled verdicts yet.'}</div>}
      </ATile>
    </div>
  );
}
const fmtSigned = v => (v >= 0 ? '+' : '−') + fmt$(Math.abs(v)).replace('-', '');

export default function VisionDashboard({ authenticated, account, accounts, onAccountsChange, closedTrades, tracker, decisions, config, onTab, onOpenEngine, onOpenAnalytics }) {
  const [rows, setRows] = useState([]);
  const [expiries, setExpiries] = useState({});
  useEffect(() => {
    if (!authenticated) return undefined;
    let live = true;
    Promise.resolve().then(() => api.getOpenPositions(account)).then(r => {
      if (!live) return;
      const list = Array.isArray(r) ? r : [];
      setRows(list);
      const todayYmd = tradingSession().yyyymmdd, ex = {};
      for (const p of list) {
        const d = (decisions || []).find(x => (p.timestamp && x.Timestamp === p.timestamp) || Number(x._rowIndex) === Number(p.ticketRef));
        const e = d ? ticketExpiry(d, decisions, { todayYmd }) : null;
        if (e) ex[p.ticketRef] = e;
      }
      setExpiries(ex);
    }).catch(() => {});
    return () => { live = false; };
  }, [authenticated, account, decisions]);
  // The same shared check-up the Open tab runs (cached a minute), for status and P&L.
  const [checks, setChecks] = useState({});
  useEffect(() => {
    if (!authenticated || !rows.length || !Array.isArray(decisions) || !bridgeUrlOf()) return undefined;
    const live0 = rows.filter(r => Number(r.qtyOpen) > 0 && /45|0DTE/i.test(r.engine || ''));
    const tickets = live0.map(r => decisions.find(x => (r.timestamp && x.Timestamp === r.timestamp) || Number(x._rowIndex) === Number(r.ticketRef))).filter(Boolean);
    if (!tickets.length) return undefined;
    let alive = true;
    runCheckup({ tickets, openPositions: rows }).then(res => {
      if (!alive) return;
      const by = {};
      (res.list || []).forEach((x, i) => { if (tickets[i]) by[Number(tickets[i]._rowIndex)] = x; });
      setChecks(by);
    }).catch(() => {});
    return () => { alive = false; };
  }, [authenticated, rows, decisions]);
  const open = rows.filter(r => Number(r.qtyOpen) > 0);
  const board = open.map(r => boardRow(r, { expiry: expiries[r.ticketRef] || null, check: checks[Number(r.ticketRef)] || null }));
  const markSig = board.map(b => `${b.key}:${b.posPnl == null ? '' : Math.round(b.posPnl)}`).join('|');
  useEffect(() => { recordMarks(board, tradingSession().yyyymmdd); }, [markSig]);   // eslint-disable-line react-hooks/exhaustive-deps
  const risk = liveRiskTotal(rows);
  const cap = Number(config?.maxOpenRisk) || 0;
  const bank = Number(config?.currentBankroll) || 0;

  // Open trades, soonest exit first (Dec 2026): 0DTE by minutes left, then 45DTE by days.
  const nowMin = nyMinutes(new Date()), todayYmd = tradingSession().yyyymmdd;
  const sorted = [...board].sort((x, y) => ((exitClock(x, { nowMin, todayYmd }) || {}).sortKey ?? 1e9) - ((exitClock(y, { nowMin, todayYmd }) || {}).sortKey ?? 1e9));
  const band = (t, sub) => <div className="vd-band"><b>{t}</b>{sub ? <span>{sub}</span> : null}</div>;

  // Second pass (Dec 2026), in layers of importance: Now (one row of equal cards: P&L,
  // risk, what's due, SPX), the open trades as rows soonest exit first, then results
  // and the 90-day analytics as compact tiles of one height.
  return (
    <div className="vd-bands" data-testid="vision-dashboard">
      {band('Now')}
      <div className="vd-row vd-row-now">
        <PnlCard trades={closedTrades} config={config} bank={bank} compact />
        <OpenRiskCard rows={rows} cap={cap} accounts={accounts || []} />
        <NeedsYouCard rows={rows} expiries={expiries} onReview={() => onTab && onTab('open')} />
        <SpxTile compact />
      </div>
      {band('Open trades', open.length ? `${open.length} · soonest exit first` : null)}
      <section className="card vd-card vd-open-list" data-testid="vd-open">
        {sorted.map(b => <PositionRow key={b.key} row={b} accounts={accounts || []} />)}
        {!open.length && (
          <div data-testid="vd-position-none" className="flex items-center gap-4" style={{ flexWrap: 'wrap' }}>
            <span style={{ fontSize: 15, fontWeight: 600 }}>No open positions</span>
            <span style={{ ...lab, fontSize: 13 }}>Open one from the Decision Engine; it shows here with its time to exit.</span>
            {onOpenEngine && <button type="button" className="vd-pill-btn" style={{ marginLeft: 'auto', padding: '7px 14px' }} onClick={onOpenEngine}>Decision Engine ›</button>}
          </div>
        )}
      </section>
      {band('Results')}
      <div className="vd-row vd-row-results">
        <MonthlyTargetCard account={account} accounts={accounts || []} tracker={tracker} decisions={decisions} onAccountsChange={onAccountsChange} />
        <BattingTile tracker={tracker} decisions={decisions} accounts={accounts || []} account={account} dial={152} />
        <RealisedCard trades={closedTrades} />
        <WeekTradesCard trades={closedTrades} />
      </div>
      {band('Analytics', '90 days')}
      <AnalyticsTiles authenticated={authenticated} account={account} accounts={accounts || []} onOpen={onOpenAnalytics} />
    </div>
  );
}
