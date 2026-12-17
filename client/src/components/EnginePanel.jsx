import { compositeScoreOf, edgeParts } from '../engine/edgeScore';
import { pickableAccounts } from '../utils/accountStatus';
import React, { useState, useMemo, useEffect, useRef } from 'react';
import ProfitTaker from './ProfitTaker';
import { VerdictTitle, EdgeRow, MoreMenu, METRIC, fmtYmd } from './EngineVisual';
import ExitPlanCard from './ExitPlanCard';
import { normalisePosition, planText, savePlan } from '../utils/ticketMath';
import ReactDOM from 'react-dom';
import { edgePassVerdict, edgeFloorOf } from '../engine/edgeGate';
import EdgeBuild from './EdgeBuild';
import { pmlBlank } from '../engine/pmlBlank';
import { calc0DTE } from '../engine/calc0dte';
import { exit0 } from '../engine/rules0';
import { gammaCheckOf } from '../engine/gammaCheck';
import { calc45DTE } from '../engine/calc45dte';
import { UNDERLYING_LIST, resolveCashType, exitRuleFor, EXIT_RULES } from '../engine/data';
import { tradingSession, ticketSession, fmtSessionDate } from '../engine/session';
import { earningsSymbols, earningsWindow, isSingleStock } from '../engine/earnings';
import { DEFAULT_STRIKE_METHOD, DELTA_TARGETS, deltaStrikePlan, bracketStrikes, pickByDelta, shortDeltaSummary, strikeGrid, typedStrikeStep } from '../engine/deltaStrikes';
import { listedLadder } from '../engine/listedStrikes';
import { shadowLegs, fairNet0, fairNet45, categoryOf, shadowSig, whyNoShadow, maxLossPerCt } from '../engine/shadow';
import { ENGINE_COMMIT, RULES_HASH, versionLine } from '../utils/engineVersion';
import { defaultHalfSpread } from '../engine/managed';
import { api } from '../utils/api';
import { accrualTable, windowShare, sessionsToExpiry } from '../engine/accrual';
import { fetchSpreadProfile } from '../utils/replay';
import { commissionRate, unitsFromLegs, roundTripCommission } from '../utils/commission';
import { fridaysFrom, timeSpreadDefaults, nearestExpiry, addDaysYmd, nearChoices, farChoices, dteBetween, fmtExpiry, legRole, isoFromYmd } from '../utils/expiries';
import { curveLegs, priceRange, entryNet, curveAt, probProfit, closeDay as closeDayOf, nearDte as nearDteOf, ivAtDte, divYieldOf, simulateExit, RATE, positionValue } from '../engine/payoffCurve';
import { solveBreakevenNet, winRiskAtNet } from '../engine/breakeven';
import PayoffChart, { INTRADAY_DAYS_PER_HOUR } from './PayoffChart';
import GlassSurface from './GlassSurface';
import MarketCard from './MarketCard';
import { VCard, VisionChoices, DecisionBar, NumbersCard, LegTable, TwsCard, DataInChip, SourceTag, NetFlash } from './VisionTicket';
import { useLiveConnection, useLiveQuote, useLiveQuotes, useLegKeys } from '../live/useLive';
import { inboundStatus, sourceTag } from '../utils/inbound';
import { marketClock } from '../engine/marketClock';
import { useVisionOn } from './ThemeToggle';
import { computeTrend, trendLabel } from '../engine/trend';
import { legQty } from '../engine/legQty.js';
import { livePrice, yearsToExpiry } from '../engine/livePrice.js';
import { quoteStale } from '../live/streamQuotes';
import { tickerDrift } from '../engine/tickerDrift.js';
import { RATIO_CHOICES, DEFAULT_RATIO_SPEC, ratioChoice, isProtected, ratioShape } from '../engine/ratioSpread.js';
import { alpha, themeVarsCss } from '../utils/theme';
import CreditSpreadPanel from './CreditSpreadPanel';
import { nyMinutes } from '../engine/review0';
import { lateEntry0, lateEntryOverride, blockerOverride, addOverride, overridesLine } from '../engine/overrides';

const OUTLOOKS = ['neutral', 'bullish', 'bearish'];
// '' = unknown. Only used when IV Front/Back are absent — with both present the
// engine derives the bias from them and the dropdown is replaced by a readout.
const TERM_BIASES = [{ value: '', label: '— unknown' }, 'contango', 'flat', 'backwardation'];

// ── Fields the TWS auto-fill owns (Aug 2026) ──
// Anything here can arrive from the bridge, so it is also something you can
// override by hand and expect the override to SURVIVE the next pull. Sizing
// fields (bankroll, max loss, win/risk, net credit) are never fed and so are
// deliberately absent: typing one of those is not an override of anything.
const MKT_0 = ['price','high','low','vwap5','vwap5_30','vwapRoll30','vwapRoll30Prior','vwapAccept','emaTrend','em',
  'atr','atr5','atr2h','vix','vix1d','esOvernightHigh','esOvernightLow','esClose',
  'priorDayClose','cashOpen','esEM'];
const MKT_45 = ['price','vix'];
// 45DTE fields Fetch Greeks can fill from the bridge's per-leg model IVs.
// Same override contract as MKT_45: type one by hand and later fetches skip it.
const GREEKS_45 = ['iv','skew'];
// 45DTE vol-surface fields the bridge's /api/vol-surface fills (Oct 2026). Same
// override contract again: type one and later pulls leave it alone.
const VOL_45 = ['iv','ivr','hv','ivFront','ivBack','skew'];

const clockOf = ts => {
  if (!ts) return '';
  const d = new Date(ts);
  return isNaN(d.getTime()) ? '' : d.toLocaleTimeString('en-AU', { hour:'2-digit', minute:'2-digit', second:'2-digit', hour12:false });
};
const agoOf = (ts, now) => {
  if (!ts) return '';
  const t = new Date(ts).getTime();
  if (!isFinite(t)) return '';
  const s = Math.max(0, Math.round((now - t) / 1000));
  return s < 60 ? s + 's ago' : s < 3600 ? Math.round(s / 60) + 'm ago' : Math.round(s / 3600) + 'h ago';
};

// ── Composite score ──
// Blends setup quality (market conditions) with sizing metrics (trade edge).
// Each metric normalized to 0-100, then averaged: 40% setup quality + 60% sizing
// (Kelly, Vol, Sharpe, POP, EV). EV is normalised by CAPITAL AT RISK, not
// absolute dollars (Jul 2026): +8% of risk = 100, 0 = 40, −5.3% = 0; falls back
// to the old "$200 = perfect" anchor when no risk base exists. Pure function of
// a calc result so the structure-comparison table scores alternative strategies
// with EXACTLY the formula the banner uses.
// compositeScoreOf, the formula, now lives in engine/edgeScore.js with its parts (Dec 2026).

// Seed a fresh input bag from a multi-scan row. Only the market fields the scan
// actually resolved are taken; sizing and defaults are left as they are.
function applySeed(base, seed, keys) {
  if (!seed) return base;
  const out = { ...base };
  if (seed.underlying) out.underlying = seed.underlying;
  keys.forEach(k => {
    const v = seed[k];
    if (v != null && v !== '' && v !== 0) out[k] = String(v);
  });
  if (seed.emSource) out.emSource = seed.emSource;
  if (seed.straddleCall) out.straddleCall = String(seed.straddleCall);
  if (seed.straddlePut) out.straddlePut = String(seed.straddlePut);
  return out;
}

// ── Phase-2 strike ladder cache ──
// One ladder fetch (7 strikes × greeks) cached for 60s, keyed by
// (underlying, expiry, right, centerStrike). Module scope so reopening the same
// chip's ladder inside a minute is instant, across re-renders and across tabs.
const LADDER_CACHE = new Map();
const LADDER_TTL_MS = 60000;

// The ladder popover itself: compact mono table of 7 strikes around the leg.
// Pure presentation — the parent owns fetch/loading/error and the strike list.
// The 7 rows render even while loading or after a bridge failure, so a strike
// can still be picked with no greeks at all; only the Δ/θ/γ cells wait for data.
function LadderPopover({ ladder, current, engineStrike, onPick, onRetry, outcomes, isShort }) {
  const fmt = (v, dp, signed) => (v == null || !isFinite(v)) ? '--'
    : (signed && v > 0 ? '+' : '') + v.toFixed(dp);
  // Rows worth pointing at: the most decay, the lowest chance of max loss and the
  // best reward:risk — each tagged once, and only from real numbers.
  const bestOf = (get, better) => {
    let best = null, bestV = null;
    ladder.strikes.forEach(s => {
      const v = get(s);
      if (v == null || !isFinite(v)) return;
      if (bestV == null || better(v, bestV)) { bestV = v; best = s; }
    });
    return best;
  };
  const maxThetaStrike = ladder.rows ? bestOf(s => ladder.rows[s] && ladder.rows[s].theta != null ? Math.abs(ladder.rows[s].theta) : null, (a, b) => a > b) : null;
  const safest = outcomes ? bestOf(s => outcomes[s] ? outcomes[s].pml : null, (a, b) => a < b) : null;
  const bestRR = outcomes ? bestOf(s => outcomes[s] ? outcomes[s].rr : null, (a, b) => a > b) : null;
  const pmlClr = v => v == null ? 'var(--c-8b949e)' : v <= 0.15 ? 'var(--c-3fb950)' : v <= 0.30 ? 'var(--c-d29922)' : 'var(--c-f85149)';
  const cols = { display:'grid', gridTemplateColumns:'54px 46px 50px 60px 54px minmax(64px,auto)', alignItems:'center', columnGap:2 };
  const num = { textAlign:'right', paddingRight:6 };
  const noGreeks = !ladder.loading && !ladder.rows;
  return (
    <div onClick={e => e.stopPropagation()} data-testid="ladder"
      style={{position:'absolute', top:'calc(100% + 6px)', left:0, zIndex:120,
        background:'var(--c-161b22)', border:'1px solid var(--c-30363d)', borderRadius:8,
        padding:'8px 6px', minWidth:356, boxShadow:'0 8px 24px rgba(0,0,0,0.55)',
        cursor:'default', fontFamily:'JetBrains Mono,monospace', fontWeight:400}}>
      <div style={{fontSize:12,color:'var(--c-c9d1d9)',padding:'0 6px 6px',fontFamily:'DM Sans,system-ui,sans-serif',lineHeight:1.4}}>
        Move this {isShort ? 'short' : 'long'} leg — each row re-runs the engine with the leg at that strike.
      </div>
      {ladder.loading && (
        <div style={{fontSize:12,color:'var(--c-a8b2be)',padding:'0 6px 5px'}}>fetching greeks…</div>
      )}
      {!ladder.loading && ladder.error && (
        <div style={{fontSize:12,color:'var(--c-d29922)',padding:'0 6px 5px',fontFamily:'DM Sans,system-ui,sans-serif'}}>
          Greeks: {ladder.error} ·{' '}
          <span onClick={onRetry} style={{color:'var(--c-58a6ff)',textDecoration:'underline',cursor:'pointer'}}>retry</span>
          <span style={{color:'var(--c-8b949e)'}}> — the outcome columns still work</span>
        </div>
      )}
      <div style={{...cols, fontSize:10.5, color:'var(--c-a8b2be)', letterSpacing:'0.04em', padding:'0 4px 3px'}}>
        <span>STRIKE</span>
        <span style={num} title="Delta — roughly the chance this strike finishes in the money">Δ</span>
        <span style={num} title="Theta per day for one contract of this strike">θ/day</span>
        <span style={num} title="Chance the whole trade loses its maximum with the leg here">MAX LOSS</span>
        <span style={num} title="Max profit over max loss, priced at the model's fair value for these strikes">R:R</span>
        <span />
      </div>
      {ladder.strikes.map(s => {
        const g = ladder.rows ? ladder.rows[s] : null;
        const o = outcomes ? outcomes[s] : null;
        const isCur = s === current;
        const isEng = engineStrike != null && s === engineStrike;
        const tags = [];
        if (isEng) tags.push(['engine', 'var(--c-58a6ff)']);
        if (s === safest && !isCur) tags.push(['safest', 'var(--c-3fb950)']);
        if (s === bestRR && !isCur) tags.push(['best R:R', 'var(--c-79c0ff)']);
        if (s === maxThetaStrike) tags.push(['max θ', 'var(--c-3fb950)']);
        return (
          <div key={s} onClick={() => onPick(s)} data-testid="ladder-row"
            title={`Set this leg to ${s}` + (g && g.gamma != null ? ` · γ ${fmt(g.gamma, 3)}` : '') + (o && o.fair != null ? ` · fair ${o.fair >= 0 ? 'cr' : 'dr'} ${Math.abs(o.fair).toFixed(2)}` : '')}
            style={{...cols, fontSize:12.5, color:'var(--c-c9d1d9)', padding:'3px 4px', borderRadius:4,
              cursor:'pointer', background:isCur ? 'color-mix(in srgb, var(--c-2f81f7) 16%, transparent)' : 'transparent'}}>
            <span style={{fontWeight:isCur?700:400, color:isCur?'var(--c-ffffff)':'var(--c-c9d1d9)'}}>{s}</span>
            <span style={num}>{g ? fmt(g.delta, 2, true) : '--'}</span>
            <span style={num}>{g ? fmt(g.theta, 2, false) : '--'}</span>
            <span style={{...num, color: pmlClr(o ? o.pml : null)}}>{o && o.pml != null ? (o.pml * 100).toFixed(1) + '%' : '--'}</span>
            <span style={{...num, color:'var(--c-79c0ff)'}}>{o && o.rr != null ? o.rr.toFixed(2) : '--'}</span>
            <span style={{fontSize:10.5, display:'flex', gap:4, flexWrap:'wrap', fontFamily:'DM Sans,system-ui,sans-serif'}}>
              {tags.map(([t, c]) => <span key={t} style={{color:c}}>{t}</span>)}
            </span>
          </div>
        );
      })}
      <div style={{marginTop:6, fontSize:11.5, color:'var(--c-a8b2be)', padding:'0 4px', lineHeight:1.45, fontFamily:'DM Sans,system-ui,sans-serif', maxWidth:340}}>
        {isShort
          ? 'Short legs: closer to price collects more but lifts max-loss chance. Pick the row whose max-loss and R:R you can live with.'
          : 'Wings: further out cheapens protection and widens max loss. Closer in costs more but cuts the tail.'}
        {noGreeks ? '' : ' Δ ≈ chance the strike finishes in the money.'} Click a row to set it.
      </div>
    </div>
  );
}

// ── One banner strike chip (Zone 1b) ──
// Click swaps the chip for a compact mono input of the same footprint. Enter or
// blur commits (the parent rounds to the underlying's increment), Escape cancels,
// ArrowUp/Down steps one increment. An edited chip carries the app's manual-field
// convention: amber border + ✎. onCommit(idx, rawText) is the single seam both
// the inline input and the phase-2 ladder popover call — the chip knows nothing
// about how overrides are stored. The '≡' affordance at the right edge opens the
// ladder (parent-owned data via the ladder* props); the chip body still opens the
// inline input.
function StrikeChip({ leg, idx, engineStrike, step, onCommit, stripLabel, compact, fill, outcomes, expiryTag,
  ladderOpen, ladder, onOpenLadder, onCloseLadder, onRetryLadder }) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState('');
  const escRef = useRef(false); // Escape pressed → the unmount blur must not commit
  const wrapRef = useRef(null); // chip + popover, for the click-outside guard
  const isShort = leg.label.toLowerCase().includes('short');
  const edited = engineStrike != null && leg.strike !== engineStrike;
  const label = stripLabel ? stripLabel(leg.label) : leg.label;
  // Compact, order-ticket form: +751P · −2×754P. The full label is the tooltip.
  const lbl = leg.label.toLowerCase();
  const qtyX = legQty(leg);
  // Words, not letters: "+772 Call", "−2×775 Put". (Oct 2026.)
  const ticketTxt = `${isShort ? '\u2212' : '+'}${qtyX > 1 ? qtyX + '\u00d7' : ''}${leg.strike} ${lbl.includes('call') ? 'Call' : 'Put'}`;

  // Ladder dismissal: Escape or click outside. Listeners exist only while THIS
  // chip's ladder is open (the parent opens one at a time, so at most one pair
  // of document listeners exists app-wide) and are removed on close/unmount.
  useEffect(() => {
    if (!ladderOpen) return;
    const onKey = e => { if (e.key === 'Escape') onCloseLadder && onCloseLadder(); };
    const onDown = e => {
      if (wrapRef.current && !wrapRef.current.contains(e.target)) onCloseLadder && onCloseLadder();
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('mousedown', onDown);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('mousedown', onDown);
    };
  }, [ladderOpen]);

  const box = {
    padding: fill ? (expiryTag ? '6px 10px' : '9px 12px') : compact ? '3px 8px' : '3px 10px', borderRadius:8, fontSize: fill ? 16 : 13, fontWeight:700, whiteSpace:'nowrap',
    overflow:'hidden', textOverflow:'ellipsis',
    ...(fill ? { textAlign:'center', boxSizing:'border-box', width:'100%' } : {}),
    // TWS convention: sell red, buy blue.
    background:isShort?'var(--c-8b2025)':'var(--c-0c2d6b)', color:isShort?'var(--c-ff7b72)':'var(--c-79c0ff)',
    fontFamily:'JetBrains Mono,monospace',
    border: edited || editing ? '1px solid var(--c-d29922)' : '1px solid transparent'
  };
  const chip = editing ? (
    <div style={{...box, cursor:'text'}}>
      <input autoFocus type="text" inputMode="decimal" value={text}
        onChange={e=>setText(e.target.value)}
        onKeyDown={e=>{
          if (e.key === 'Enter') { e.preventDefault(); setEditing(false); onCommit(idx, text); }
          else if (e.key === 'Escape') { escRef.current = true; setEditing(false); }
          else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
            e.preventDefault();
            const v = parseFloat(text);
            const base = isFinite(v) ? v : leg.strike;
            setText(String(+(base + (e.key === 'ArrowUp' ? step : -step)).toFixed(2)));
          }
        }}
        onBlur={()=>{ if (escRef.current) { escRef.current = false; return; } setEditing(false); onCommit(idx, text); }}
        style={{width:(String(leg.strike).length + 2) + 'ch', background:'transparent', border:'none',
          outline:'none', color:'inherit', font:'inherit', padding:0}} />
      {!compact && <span style={{fontSize:12,fontWeight:400,opacity:0.8}}> {label}</span>}
    </div>
  ) : (
    <div onClick={()=>{ if (ladderOpen && onCloseLadder) onCloseLadder(); setText(String(leg.strike)); setEditing(true); }}
      title={(compact ? label + ' — ' : '') + (edited ? `Edited by hand — engine suggested ${engineStrike}. Click to change.` : 'Click to edit this strike')}
      style={{...box, cursor:'pointer'}}>
      {/* The expiry sits on its own small line under the strike, so four legs with a
          date each still fit their tiles (it ran past the edge inline). (Oct 2026.) */}
      <div style={{overflow:'hidden',textOverflow:'ellipsis'}}>
        {compact ? ticketTxt : leg.strike}{edited && <span style={{fontSize:11,marginLeft:3,color:'var(--c-d29922)'}}>✎</span>}{!compact && <> <span style={{fontSize:12,fontWeight:400,opacity:0.8}}>{label}</span></>}
        {onOpenLadder && (
          <span onClick={e=>{ e.stopPropagation(); onOpenLadder(idx); }}
            title="Strike ladder — what moving this leg does to the trade"
            style={{fontSize:12,marginLeft:5,opacity:0.6,cursor:'pointer'}}>≡</span>
        )}
      </div>
      {expiryTag && (
        <div data-testid="leg-expiry" style={{fontSize:11.5,fontWeight:600,opacity:0.8,lineHeight:1.2,marginTop:1,
          overflow:'hidden',textOverflow:'ellipsis'}}>{expiryTag}</div>
      )}
    </div>
  );
  return (
    <div ref={wrapRef} style={fill ? {position:'relative', flex:'1 1 0', minWidth:0} : {position:'relative', display:'inline-block'}}>
      {chip}
      {ladderOpen && ladder && !editing && (
        <LadderPopover ladder={ladder} current={leg.strike} engineStrike={engineStrike} outcomes={outcomes} isShort={isShort}
          onPick={s => { onCommit(idx, String(s)); onCloseLadder && onCloseLadder(); }}
          onRetry={onRetryLadder} />
      )}
    </div>
  );
}

// ── Fly profit band in the market's units (F1, Oct 2026) ──
function FlyBandLine({ band }) {
  const thin = band.pctOfDay != null && band.pctOfDay < 0.30;
  const col = thin ? 'var(--c-d29922)' : 'var(--c-a8b2be)';
  const f = x => (x == null ? '∞' : x.toFixed(x >= 100 ? 0 : 1));
  return (
    <div data-testid="fly-band" data-thin={thin ? '1' : '0'} style={{marginTop:8,fontSize:12.5,color:col,display:'flex',gap:10,flexWrap:'wrap',alignItems:'baseline'}}
      title="The price range where the fly makes money at expiry, measured against the move still to come (the straddle's SD) and against today's whole ±EM.">
      <span style={{fontSize:11,letterSpacing:'0.06em',textTransform:'uppercase',color:'var(--c-8b949e)'}}>Profit band</span>
      <span className="mono" style={{color:'var(--c-e6edf3)'}}>{f(band.lo)}–{f(band.hi)}</span>
      {band.halfSD != null && <span>±{band.halfSD.toFixed(1)} SD of the move left (±{band.sdLeft.toFixed(1)})</span>}
      <span><b style={{color: band.pInside >= 0.45 ? 'var(--c-3fb950)' : band.pInside >= 0.30 ? 'var(--c-e6edf3)' : 'var(--c-f85149)'}}>{Math.round(band.pInside * 100)}%</b> to finish inside</span>
      {band.pctOfDay != null && <span>{Math.round(band.pctOfDay * 100)}% of today's ±EM{thin ? ' — thin' : ''}</span>}
      {!band.typed && <span style={{color:'var(--c-8b949e)'}}>(at model fair price — enter your fill)</span>}
    </div>
  );
}

// ── Vertical strike choices (Oct 2026) ──
// One row, one choice, one spread on the ticket. Replaces the old stack of variant
// cards over two strike rows (VIX pair and VIX1D pair) under an EM/Delta/Both toggle,
// where picking things often changed nothing visible. Each tile says where its strikes
// sit; the chosen one IS the trade — payoff, price map, EV all follow it.
function StrikeChoices({ variants, active, strat, plan, check, emRem, onPick, fetching, deltaDefault }) {
  const isDebit = /Bull call|Bear put/.test(strat || '');
  const spec = (DELTA_TARGETS['0dte'] || {})[strat];
  const tgt = spec ? Object.values(spec.shorts)[0].t : null;
  const shortOf = legs => (legs || []).find(l => /short/i.test(l.label || ''));
  const tip = isDebit ? {
    // Debit spreads (Dec 2026): one fixed width (the credit-spread width); the choice is where the long sits.
    engine: 'Long at the money, short one credit-spread width toward the trade ($20 SPX, $2 XSP/SPY/QQQ, $1 IWM). When much of the expected move is already used, the pullback buffer slides it into the money, at most 40% of the width.',
    itm: 'Long slid 40% of the width into the money — the most the buffer allows. Break-even comes down through spot; the debit (your max loss) rises and max profit falls by the same amount.',
  } : {
    // Credit spreads (Oct 2026): every choice is a short-strike distance at one fixed width.
    engine: 'Short at the IVX expected move — the 0DTE straddle × 0.85, tastytrade\u2019s brown bar. The anchor tastylive\u2019s 3-year 0DTE study found paid best. Fixed width.',
    half1d: 'Short at half the VIX1D expected move (VIX1D ÷ √365). The other anchor that paid best in the study; usually a little nearer the money than IVX.',
    em1d: 'Short at a full VIX1D expected move — further out, higher win rate, much smaller credit. The study called this "likely too far" in normal markets; it held up best on down-trend days in our replay.',
  };
  // Bull put spreads default to the VIX1D EM (Dec 2026, accepted from the learn grid):
  // 'engine' is that tile there and the IVX EM is 'ivx'.
  if (/Bull put/.test(strat || '')) Object.assign(tip, {
    engine: 'Short at a full VIX1D expected move (VIX1D ÷ √365), held to expiry where cash-settled. The engine\u2019s default for bull puts since Dec 2026: on our own learn grid it beat the IVX EM closed at 25% out of sample (+2.38R against +0.30R over 28 sessions). Fixed width.',
    ivx: 'Short at the IVX expected move — the 0DTE straddle × 0.85, tastytrade\u2019s brown bar, closed at 25–50% by distance. The bull-put default until Dec 2026. Fixed width.',
  });
  const tile = (id, label, strikes, sub, title, disabled) => {
    const on = active === id;
    return (
      <button key={id} data-testid={'strike-choice-' + id} data-on={on ? '1' : '0'} disabled={disabled}
        onClick={() => onPick(id)} title={title}
        style={{textAlign:'left',padding:'6px 10px',borderRadius:8,cursor: disabled ? 'wait' : 'pointer',minWidth:118,
          background: on ? 'var(--c-0d1a2b)' : 'var(--c-0d1117)', border:`1px solid ${on ? 'var(--c-58a6ff)' : 'var(--c-30363d)'}`,
          boxShadow: on ? '0 0 0 1px var(--c-58a6ff) inset' : 'none'}}>
        <div style={{fontSize:11.5,fontWeight:700,letterSpacing:'0.03em',color: on ? 'var(--c-58a6ff)' : 'var(--c-a8b2be)'}}>{on ? '● ' : ''}{label}</div>
        <div className="mono" style={{fontSize:13.5,fontWeight:700,color:'var(--c-e6edf3)'}}>{strikes}</div>
        <div className="mono" style={{fontSize:11.5,color:'var(--c-8b949e)'}}>{sub}</div>
      </button>
    );
  };
  const subOf = v => {
    if (isDebit) return v.intrinsic > 0 ? `long ${+v.intrinsic.toFixed(2)} ITM · ${v.width} wide` : `long at the money · ${v.width} wide`;
    return v.otmEM != null ? `short ${v.otmEM.toFixed(1)}× ${v.otmRuler === 'IVX' ? 'IVX' : 'EM'} OTM${v.width ? ` · ${v.width} wide` : ''}` : '';
  };
  const ds = plan && plan.moves && plan.moves[0];
  return (
    <div data-testid="strike-choices" style={{marginBottom:8}}>
      <div style={{fontSize:11,letterSpacing:'0.06em',textTransform:'uppercase',color:'var(--c-8b949e)',marginBottom:4}}>
        Strikes — pick one{emRem > 0 ? <span style={{textTransform:'none',letterSpacing:0}}> · EM left today ±{emRem.toFixed(emRem < 10 ? 1 : 0)}</span> : null}
      </div>
      <div style={{display:'flex',gap:6,flexWrap:'wrap'}}>
        {/* Two anchors that land on the same strikes are one choice, not two (Nov 2026:
            IVX and ½ VIX1D are ~13% of an EM apart and often round to the same strike).
            The merged tile keeps the active id if either is on the ticket. */}
        {(() => {
          const groups = [];
          for (const v of variants) {
            const key = v.legs.map(l => l.strike).join(' / ');
            const g = groups.find(x => x.key === key);
            if (g) g.vs.push(v); else groups.push({ key, vs: [v] });
          }
          return groups.map(g => {
            const v = g.vs.find(x => x.id === active) || g.vs[0];
            const label = g.vs.map(x => x.label.replace(/ · further$/, '')).join(' = ');
            const title = g.vs.length > 1 ? `Same strikes from ${g.vs.map(x => x.label).join(' and ')} today.\n\n` + g.vs.map(x => tip[x.id]).filter(Boolean).join('\n\n') : tip[v.id];
            return tile(v.id, label, g.key, subOf(v), title);
          });
        })()}
        {tgt != null && tile('delta', `Delta · short ${tgt}Δ${deltaDefault ? ' · default' : ''}`,
          plan ? plan.legs.map(l => l.strike).join(' / ') : (check && check.suspended ? 'off — final hour' : 'fetch greeks'),
          ds ? `short ~${ds.estDelta.toFixed(0)}Δ (now ${ds.curDelta.toFixed(0)}Δ)`
            : deltaDefault ? 'goes on with Fetch Greeks' : 'solved from live deltas',
          `Short strike moved to ${tgt}Δ (the market\u2019s own probability, skew included); the wing moves with it so the width stays the same.`,
          fetching || (check && check.suspended))}
      </div>
      {active == null && (
        <div style={{marginTop:4,fontSize:12,color:'var(--c-d29922)'}}>Strikes edited by hand — none of the choices is on the ticket. Pick one to replace your edits.</div>
      )}
    </div>
  );
}

// ── Strike method + delta cross-check strip (R-49, Oct 2026) ──
// Sits under the strike chips. One line chooses how strikes are built (EM | Delta |
// Both); one line shows each short's live delta against its band and the POP those
// deltas imply; and, when the delta method would place the shorts differently, one
// line shows where — with the button that applies it or goes back to EM.
// ── Ratio spread construction (R-54, Oct 2026) ──
// Ratio 1:2 / 2:3 / 3:4 (long : short) and the protective long. With protection on
// the engine suggests the zero-risk strike — the furthest out at which nothing is
// lost above it before premium; with it off the trade is undefined risk (R-56) and
// the engine will not size it.
function RatioPicker({ spec, legs, onChange, outlook }) {
  const seg = on => ({ padding:'2px 10px', fontSize:12, fontWeight:600, cursor:'pointer',
    border:'1px solid ' + (on ? 'var(--c-58a6ff)' : 'var(--c-30363d)'), background: on ? 'var(--c-0d1a2b)' : 'var(--c-0d1117)',
    color: on ? 'var(--c-58a6ff)' : 'var(--c-a8b2be)' });
  const cur = ratioChoice(spec);
  const prot = isProtected(spec);
  const sh = ratioShape(legs || []);
  const pLeg = sh && sh.pi != null ? legs[sh.pi] : null;
  const right = pLeg ? (/put/i.test(pLeg.label) ? 'P' : 'C') : (outlook === 'bearish' ? 'P' : 'C');
  const beyond = right === 'P' ? 'below' : 'above';
  return (
    <div data-testid="ratio-picker" style={{marginTop:8,display:'flex',alignItems:'center',gap:10,flexWrap:'wrap',fontSize:12.5,color:'var(--c-a8b2be)'}}>
      <span style={{fontSize:11,letterSpacing:'0.06em',textTransform:'uppercase'}}>Ratio</span>
      <span style={{display:'inline-flex'}} role="group" aria-label="Ratio, long to short">
        {RATIO_CHOICES.map((c, i) => (
          <button key={c.id} type="button" data-testid={'ratio-' + c.id} aria-pressed={c.id === cur.id}
            onClick={() => c.id !== cur.id && onChange({ ratio: c.id, protect: prot })}
            title={`${c.L} long : ${c.S} short`}
            style={{...seg(c.id === cur.id), borderRadius: i === 0 ? '6px 0 0 6px' : i === RATIO_CHOICES.length - 1 ? '0 6px 6px 0' : 0,
              marginLeft: i ? -1 : 0}}>{c.id}</button>
        ))}
      </span>
      <label style={{display:'inline-flex',alignItems:'center',gap:6,cursor:'pointer'}}>
        <input type="checkbox" data-testid="ratio-protect" checked={prot}
          onChange={e => onChange({ ratio: cur.id, protect: e.target.checked })} />
        Protective long
      </label>
      {prot && pLeg && (
        <span data-testid="ratio-protect-note">
          {cur.S - cur.L}× {pLeg.strike}{right} suggested — no loss {beyond} it before premium
        </span>
      )}
      {!prot && (
        <span data-testid="ratio-unprotected-note" style={{color:'var(--c-f85149)'}}>
          Unprotected — {cur.S - cur.L} short has no maximum loss {beyond} the short strike (R-56); the engine will not size it
        </span>
      )}
    </div>
  );
}

function DeltaStrip({ strat, check, plan, method, onMethod, builtBy, confirmed, pop, legs,
  onFetch, fetching, onApply, applying, onBack, hideMethod }) {
  const seg = on => ({ padding:'2px 10px', fontSize:12, fontWeight:600, cursor:'pointer',
    border:'1px solid ' + (on ? 'var(--c-58a6ff)' : 'var(--c-30363d)'), background: on ? 'var(--c-0d1a2b)' : 'var(--c-0d1117)',
    color: on ? 'var(--c-58a6ff)' : 'var(--c-a8b2be)' });
  const link = { color:'var(--c-58a6ff)', textDecoration:'underline', cursor:'pointer' };
  const methods = [['em','EM'], ['delta','Delta']];
  const ip = check.impliedPop != null ? check.impliedPop * 100 : null;
  const gapBad = check.popGap != null && Math.abs(check.popGap) > 10;
  const planStrikes = plan ? plan.legs.map(l => l.strike).join(' / ') : '';
  // The delta alternative shows whenever it differs and isn't already on the ticket.
  const showPlan = !hideMethod && plan && plan.changed && builtBy !== 'Delta';
  // Always on screen, so the control can be found; structures with no delta band say
  // why instead of showing an empty check. (Oct 2026.)
  if (!check.applicable) {
    return (
      <div data-testid="delta-strip" style={{marginTop:8,fontSize:12.5,color:'var(--c-8b949e)'}}>
        <span style={{fontSize:11,letterSpacing:'0.06em',textTransform:'uppercase'}}>Strikes by</span>{' '}
        <span style={{color:'var(--c-a8b2be)'}}>EM</span> — the delta check doesn't apply to {strat || 'this structure'}: its
        strikes are placed at the pin or by time, not by probability. Delta strikes cover condors, credit and debit
        verticals, jade lizards and ratio spreads.
      </div>
    );
  }
  return (
    <div data-testid="delta-strip" style={{marginTop:8,display:'flex',flexDirection:'column',gap:5,fontSize:12.5,color:'var(--c-a8b2be)'}}>
      {!hideMethod && <div style={{display:'flex',alignItems:'center',gap:10,flexWrap:'wrap'}}>
        <span style={{fontSize:11,letterSpacing:'0.06em',textTransform:'uppercase'}}>Strikes by</span>
        <span style={{display:'inline-flex'}}>
          {methods.map(([id, lbl], i) => (
            <button key={id} onClick={() => onMethod(id)} data-testid={'method-' + id}
              title={id === 'em' ? 'Put the engine\u2019s expected-move strikes on the ticket (clears hand edits)'
                : 'Move the short strikes to their target delta (fetches greeks first if needed)'}
              style={{...seg(builtBy === 'Delta' ? id === 'delta' : builtBy === 'EM' ? id === 'em' : false), borderRadius: i === 0 ? '6px 0 0 6px' : '0 6px 6px 0',
                marginLeft: i ? -1 : 0}}>{lbl}</button>
          ))}
        </span>
        <span>on ticket: <span style={{color:'var(--c-c9d1d9)'}}>{builtBy}</span>
          {builtBy === 'Delta' && <span style={{color: confirmed ? 'var(--c-3fb950)' : 'var(--c-d29922)'}}>{confirmed ? ' ✓ confirmed' : ' · estimated'}</span>}
          {builtBy === 'Manual' && <span style={{color:'var(--c-d29922)'}}> — hand-edited; EM or Delta replaces your edits</span>}</span>
      </div>}
      <div style={{display:'flex',alignItems:'center',gap:8,flexWrap:'wrap'}}>
        {!check.haveGreeks ? (
          <span>{check.stale ? 'Strikes changed since the last fetch — ' : 'No live deltas yet — '}
            <span onClick={onFetch} style={link}>{fetching ? 'fetching…' : 'fetch greeks'}</span>
            {' '}to check the short strikes{method !== 'em' ? ' and solve delta strikes' : ''}.</span>
        ) : check.suspended ? (
          <span>Delta check off — final hour (0DTE deltas collapse toward zero).</span>
        ) : (<>
          {check.rows.filter((x, i, a) => x.target != null && a.findIndex(y => y.strike === x.strike && y.right === x.right) === i).map(x => (
            <span key={x.strike + x.right} className="mono"
              title={`Band ${x.lo}–${x.hi}Δ, target ${x.target}Δ`}
              style={{padding:'1px 7px',borderRadius:5,background: x.inBand ? 'var(--c-0d2818)' : 'var(--c-2d1f0a)',
                color: x.inBand ? 'var(--c-3fb950)' : 'var(--c-e3a008)'}}>
              {x.strike}{x.right} {x.delta.toFixed(0)}Δ <span style={{opacity:0.7}}>({x.lo}–{x.hi})</span>
            </span>
          ))}
          {ip != null && (
            <span className="mono" style={{color: gapBad ? 'var(--c-e3a008)' : 'var(--c-a8b2be)'}}
              title="POP ≈ 1 − the short deltas (one per side): the chance both shorts expire out of the money">
              POP by delta ~{ip.toFixed(0)}%{pop > 0 ? ` · entered ${pop.toFixed(0)}%` : ''}
              {check.popGap != null ? ` (${check.popGap > 0 ? '+' : ''}${check.popGap.toFixed(0)})` : ''}
            </span>
          )}
        </>)}
      </div>
      {showPlan && (
        <div data-testid="delta-plan" style={{display:'flex',alignItems:'center',gap:8,flexWrap:'wrap',
          padding:'5px 9px',borderRadius:6,border:'1px solid var(--c-21262d)',background:'var(--c-0d1117)'}}>
          <span style={{color:'var(--c-c9d1d9)',fontWeight:600}}>Delta strikes</span>
          <span className="mono" style={{color:'var(--c-c9d1d9)'}}>{planStrikes}</span>
          <span>{plan.moves.map(m => `${m.right === 'P' ? 'put' : 'call'} ${m.from}→${m.to} (~${m.estDelta.toFixed(0)}Δ)`).join(' · ')}</span>
          <button onClick={onApply} disabled={applying}
            style={{marginLeft:'auto',padding:'3px 10px',borderRadius:6,fontSize:12,fontWeight:600,cursor:'pointer',
              background:'var(--c-1f6feb)',color:'#fff',border:'none',opacity: applying ? 0.6 : 1}}>
            {applying ? 'Confirming…' : 'Use delta strikes'}</button>
        </div>
      )}
      {plan && !plan.changed && builtBy !== 'Delta' && check.haveGreeks && (
        <span>The EM strikes already sit at the target delta.</span>
      )}
    </div>
  );
}

export default function EnginePanel({ mode, onLogTrade, accountConfig, accounts, onPickAccount, strategyHistory, captureStats, seed, initialState, onStateChange, onSummary, toast, onOpenInTab, createdAt, book45, capital }) {
  const is0 = mode === '0dte';
  const acfg = accountConfig || {};
  // Notices go through the parent's toast (top-right, auto-dismiss). Falls back
  // to alert only if no toast prop was wired, so the panel never fails silently.
  const notify = (msg, type) => { if (toast) toast(msg, type || 'error'); else window.alert(msg); };
  const defBankroll = acfg.bankroll || 3000;
  const defMaxLoss = acfg.maxDailyLoss || 300;
  const defMaxOpen = acfg.maxOpenRisk || 450;
  // Commission per contract per side, from the account (Settings). Oct 2026.
  const commRateAcct = commissionRate(acfg);
  const init = initialState || null;
  const [overrideStrat, setOverrideStrat] = useState(init?.overrideStrat ?? null);
  // Measured spread by ET half-hour for this exact structure. Not persisted with
  // the tab: it is a research result about the market, not part of the ticket.
  const [spreadProfile, setSpreadProfile] = useState(null);
  const [spreadBusy, setSpreadBusy] = useState(false);
  const [spreadErr, setSpreadErr] = useState(null);
  // Whole sessions AFTER today's before the structure expires. 0 = a true 0DTE;
  // 1 = tomorrow's expiry, which is what gets traded late in the session and which
  // the engine otherwise has no way to express. Feeds the accrual table ONLY — every
  // score still runs on today's clock, and the table says so.
  const [expirySessions, setExpirySessions] = useState(init?.expirySessions ?? 0);
  const [autoFilling, setAutoFilling] = useState(false);
  const [dataFresh, setDataFresh] = useState(init?.dataFresh ?? (seed?._meta || null)); // market-data freshness (live vs last close) + when it was pulled
  const [esContract, setEsContract] = useState(init?.esContract ?? ''); // ES front-month label from bridge
  // What time each ES value actually is, from the bridge (Sep 2026). Empty when the
  // bridge fell back to the live snapshot — the labels then say so.
  const [esMeta, setEsMeta] = useState(init?.esMeta ?? null);
  const [fetchingGreeks, setFetchingGreeks] = useState(false);
  const [greeksFresh, setGreeksFresh] = useState(init?.greeksFresh ?? null); // option-feed freshness (real-time/delayed) + asOf
  // Market fields you have typed by hand. Auto-fill will not overwrite these;
  // they render amber with the feed's value alongside so the override is visible.
  const [held, setHeld] = useState(init?.held ?? {});
  // Where each Sizing number came from — { 'bag:key': { kind: 'typed'|'tws'|'target'|'model', v, at } } —
  // kept with the tab, so a reload still knows a TWS price from one you typed (Nov 2026).
  const [sizeSrc, setSizeSrc] = useState(init?.sizeSrc ?? {});
  const sizeSrcRef = useRef(sizeSrc); sizeSrcRef.current = sizeSrc;
  const noteSrc = (b, k, kind, v, at) => setSizeSrc(s => {
    const cur = s[b + ':' + k], val = String(v);
    if (cur && cur.kind === kind && cur.v === val && (cur.at || null) === (at || null)) return s;
    return { ...s, [b + ':' + k]: { kind, v: val, ...(at ? { at } : {}) } };
  });
  // Per-leg strike overrides, keyed by engine bag ('0' | '45') and TAGGED with the
  // structure they were typed against: { '0': { strat, map: { legIndex: strike } } }.
  // The calc ignores a map whose strat tag no longer matches, so switching
  // structures can never restrike the wrong shape. Persisted with the tab state
  // exactly like held / overrideStrat.
  const [overrideStrikes, setOverrideStrikes] = useState(init?.overrideStrikes ?? {});
  // Which vertical variant is being traded: 'engine' | 'v1d' | 'vix'. Persisted with
  // the tab like overrideStrat so a tab reopens on the structure you chose, and read
  // by Log trade and Print summary so the record says which one actually went on.
  const [vertVariant, setVertVariant] = useState(init?.vertVariant ?? 'engine');
  // V1 (Oct 2026): on a vertical, Delta is the default once greeks are in — the shorts
  // move to their target delta on Fetch Greeks unless an EM tile was picked by hand.
  // 'auto' (default) | 'em' (an EM tile was chosen) | 'delta' (the Delta tile was chosen).
  const [vertPick, setVertPick] = useState(init?.vertPick ?? 'auto');
  // Contracts typed on the ticket, per horizon ({ '0': n, '45': n }); unset = Kelly's size.
  const [sizeOv, setSizeOv] = useState(init?.sizeOv ?? {});
  // ── Strike method (R-49, Oct 2026) ──
  // 'em'    — expected-move strikes; deltas are only a cross-check.
  // 'delta' — short strikes placed at their target delta (applied after Fetch Greeks).
  // 'both'  — EM strikes on the ticket, delta strikes alongside to compare or switch to.
  // Defaults: EM for 0DTE (it tracks the time left in the session exactly), Delta for
  // 45DTE (it carries skew and is stable over days). The last choice per engine is
  // remembered in this browser; a tab keeps its own.
  const [strikeMethod, setStrikeMethodState] = useState(() => {
    // 'both' was retired in Oct 2026 — the alternative is always shown beside EM now.
    const fix = m => (m === 'both' ? 'em' : m);
    if (init?.strikeMethod) return { '0': fix(init.strikeMethod['0']), '45': fix(init.strikeMethod['45']) };
    let saved = {};
    try { saved = JSON.parse(localStorage.getItem('ot_strike_method')) || {}; } catch (e) { /* private mode */ }
    return { '0': fix(saved['0']) || DEFAULT_STRIKE_METHOD['0dte'], '45': fix(saved['45']) || DEFAULT_STRIKE_METHOD['45dte'] };
  });
  // Per-leg greeks from the last Fetch Greeks: { bag, asOf, rows: [{ strike, right, delta, iv }] }.
  // The delta check matches them to legs by strike, so a strike edited afterwards simply
  // reads as "not fetched" rather than borrowing another strike's delta.
  const [legGreeks, setLegGreeks] = useState(init?.legGreeks ?? null);
  // Live price (Nov 2026): what the last Fetch from TWS made of the combo quote —
  // Net (mid), Win, Risk and POP — and the values it wrote into the Sizing fields, so a
  // later fetch or a new net can update them without touching anything typed by hand.
  // { bag, sig, asOf, dataType, label, qLegs, spot, T, underlying, live, written }
  const [livePx, setLivePx] = useState(null);
  const liveRef = useRef({});
  const legsSig = legs => (legs || []).map(l => `${l.strike}:${l.label || ''}:${l.expiry || ''}`).join('|');
  // Ratio spread construction (R-54): { ratio: '1:2'|'2:3'|'3:4', protect }. A tab
  // keeps its own; protection is on unless switched off.
  const [ratioSpec, setRatioSpec] = useState(init?.ratioSpec ?? DEFAULT_RATIO_SPEC);
  // The strikes the delta method last applied: { bag, strat, map }. Log trade compares the
  // live overrides with it to record which method actually built the ticket.
  const [deltaApplied, setDeltaApplied] = useState(init?.deltaApplied ?? null);
  const [applyingDelta, setApplyingDelta] = useState(false);
  // The last raw bridge pull: what it gave us, what it did not, and when. This is
  // what lets a re-fill say "these three did not come back" instead of quietly
  // leaving stale numbers behind a LIVE badge.
  const [feed, setFeed] = useState(init?.feed ?? null);
  // Last /api/vol-surface pull: expiries used, IVR basis, 25Δ legs, notes. Display only.
  // A 45DTE scan pick carries the trend it read, so the ticket opens with it.
  const [volMeta, setVolMeta] = useState(init?.volMeta ?? (seed && seed._scanMode === '45dte' && seed._trend
    ? { und: seed.underlying, trend: seed._trend, vixTermRatio: seed.vixTermRatio || null, dailySource: seed._dailySource || null } : null));
  const [fetchingVol, setFetchingVol] = useState(false);
  const [justRefreshed, setJustRefreshed] = useState(false);
  const [tick, setTick] = useState(() => Date.now());

  // One slow clock for every relative age on the panel, so "2m ago" is true
  // rather than however old the last keystroke was.
  useEffect(() => {
    const t = setInterval(() => setTick(Date.now()), 15000);
    return () => clearInterval(t);
  }, []);
  const [showWhatIf, setShowWhatIf] = useState(false);
  const visionOn = useVisionOn();
  const [showRiskBudget, setShowRiskBudget] = useState(false);
  // Exit plan from the BUY ticket's profit-taker ladder; written into the notes and
  // saved under the log timestamp so the Sell ticket opens with it.
  const [exitPlan, setExitPlan] = useState(null);
  // tastylive long-fly targets (25–50% of MAX PROFIT) instead of the 0DTE default of
  // % return on the debit. One switch shared by the payoff card and the Profit Taker
  // so the two always show the same target. (Oct 2026.)
  const [tastyFly, setTastyFly] = useState(false);
  // Calendar/diagonal close: null = the rule's default (7 DTE on the front leg);
  // the chart and Profit Taker can switch it to 21. Persisted with the tab.
  const [tsClose, setTsClose] = useState(init?.tsClose ?? null);
  // Payoff-curve model of the managed trade (time spreads): POP, avg win, avg loss
  // from simulating target-or-time-stop exits. Fed to the 45DTE engine, which has no
  // TWS POP for a two-expiry trade. (Oct 2026.)
  const [curveModel, setCurveModel] = useState(null);
  // Inline log-note input (replaces the old window.prompt on Log trade).
  const [logNoteOpen, setLogNoteOpen] = useState(false);
  // Set only after the write is CONFIRMED (onLogTrade resolves true). `loggedSig` is a
  // fingerprint of the ticket at that moment — strategy, strikes, size, net — so that
  // editing the ticket afterwards drops the badge and brings the button back rather
  // than leaving "Logged" sitting over a trade that is no longer the one on the sheet.
  const [loggedAt, setLoggedAt] = useState(init?.loggedAt ?? null);
  // Calendar / diagonal expiries chosen on the ticket: { near, far } as YYYYMMDD.
  const [calExp, setCalExp] = useState(init?.calExp ?? null);
  // Listed expiries from the bridge's /api/option-chain, per underlying.
  const [chainExp, setChainExp] = useState(null);
  // Strikes listed for the ticket's 45DTE expiry, calls and puts apart: { key, C, P, err }.
  const [listedChain, setListedChain] = useState(null);
  // Earnings dates for the ticket's underlying (or an index's biggest names), from the
  // bridge's Nasdaq calendar (Oct 2026). { und, status, events, failed, error }
  const [earningsCal, setEarningsCal] = useState(null);
  const [loggedSig, setLoggedSig] = useState(init?.loggedSig ?? null);
  const [logging, setLogging] = useState(false);
  const [logNote, setLogNote] = useState('');
  // Logging a trade used to mean asserting it was filled. A 45DTE multi-leg order
  // rests — sometimes all day, sometimes never — so the ticket can be written as a
  // WORKING order instead: the limit that was sent, and nothing claimed about the
  // fill until the fills come back. Deliberately off by default, because the
  // overwhelming case is a trade that already went on. (Oct 2026.)
  const [workingOrder, setWorkingOrder] = useState(false);
  // The TWS order ref of an entry staged from the exit-plan card (Nov 2026): logged with
  // the trade so its fills map back, and it pre-ticks "Order sent, not filled yet".
  const [stagedRef, setStagedRef] = useState('');
  // Rules set aside on this ticket (Dec 2026, engine/overrides.js): a late 0DTE entry,
  // "Log anyway" over a blocker. Kept per strikes, so a new structure starts clean.
  const [ovr, setOvr] = useState({ key: '', list: [] });
  // The combo quote the bridge read when it staged the order (Nov 2026) — the market
  // the fill is judged against. { mid, spread } ticket-signed, credit +.
  const [stagedQuote, setStagedQuote] = useState(null);
  const [loadingTws, setLoadingTws] = useState(false);
  const [twsStructures, setTwsStructures] = useState(null); // picker list when >1
  const [twsLegs, setTwsLegs] = useState(null); // exact legs from a loaded TWS position

  const [i0, setI0] = useState(() => {
    const base = {
    underlying:'SPX', price:'', high:'', low:'', vwap5:'', vwap5_30:'',
    vwapRoll30:'', vwapRoll30Prior:'', vwapAccept:'', emaTrend:'',
    em:'', atr5:'', atr2h:'', atr:'',
    vix:'', vix1d:'', ivx:'',
    esOvernightHigh:'', esOvernightLow:'', esClose:'', priorDayClose:'', cashOpen:'', esEM:'',
    win:'', risk:'', pop:'', hours:'', netCreditDebit:'', comboBid:'', comboAsk:'',
    theta:'', delta:'', gamma:'', gamStrike:'',
    lowerWingDelta:'', upperWingDelta:'',
    emSource:'', straddleCall:'', straddlePut:'', straddleHaircut:'1.2533',
    bankroll:defBankroll, startBR:defBankroll, maxLoss:defMaxLoss, maxOpen:defMaxOpen
    };
    if (init?.i0) return { ...base, ...init.i0 };
    return applySeed(base, seed, MKT_0);
  });

  // Auto-calculate hours remaining on mount
  useEffect(() => {
    if (!is0) return;
    // Always overwrite. The old `!i0.hours` guard meant a structure-comparison tab,
    // which is seeded from the ticket it was opened from, kept the hours figure
    // computed when THAT ticket was created — a print made hours later still claimed
    // the original time remaining. Session data is meant to be recomputed per tab.
    const { hoursLeft } = tradingSession();
    if (hoursLeft > 0) setI0(prev => ({ ...prev, hours: hoursLeft }));
  }, [is0]);

  // A multi-scan pick no longer merges into whatever ticket happens to be open —
  // it opens its own tab, and this panel is seeded at mount (see applySeed above).

  const [i45, setI45] = useState(() => {
    const base = {
    underlying:'SPX', price:'', ivr:'', iv:'', hv:'', vix:'', ivx:'',
    ivFront:'', ivBack:'', skew:'', termBias:'', dte:'45',
    outlook:'neutral', pop:'', win:'', risk:'', netCreditDebit:'',
    bankroll:defBankroll, startBR:defBankroll, maxLoss:defMaxLoss, maxOpen:defMaxOpen,
    bpr:'', theta:'', vega:'', delta:'', lowerWingDelta:'', upperWingDelta:''
    };
    if (init?.i45) return { ...base, ...init.i45 };
    // A 45DTE scan also carries the vol surface it pulled; a 0DTE scan never seeds 45DTE vol.
    const out = applySeed(base, seed, seed && seed._scanMode === '45dte' ? [...MKT_45, ...VOL_45] : MKT_45);
    if (seed && seed._scanMode === '45dte' && seed.termBias) out.termBias = seed.termBias;
    if (seed && seed._scanMode === '45dte' && seed.outlook) out.outlook = seed.outlook;
    return out;
  });

  // ── Manual holds ──
  // Typing into a market field marks it held for THIS engine (0DTE and 45DTE keep
  // separate holds — they share field names but not meaning). Held fields survive
  // auto-fill; everything else is genuinely refetched.
  const bag = is0 ? '0' : '45';
  const markHeld = (b, k) => setHeld(h => (h[b + ':' + k] ? h : { ...h, [b + ':' + k]: true }));
  const SRC_KEYS = ['netCreditDebit', 'win', 'risk', 'pop'];
  const set0 = (k,v) => { setI0(p => ({...p,[k]:v})); if (MKT_0.includes(k)) markHeld('0', k); if (SRC_KEYS.includes(k)) noteSrc('0', k, 'typed', v); };
  // Outlook is held too (Oct 2026): the daily trend sets it on every vol-surface
  // pull until you choose one yourself.
  // Typing POP replaces a model-filled one (popSource 'model' → '').
  const set45 = (k,v) => { setI45(p => ({...p,[k]:v, ...(k === 'pop' ? { popSource: '' } : {}),
    ...(k === 'win' ? { winSource: '' } : {}), ...(k === 'risk' ? { riskSource: '' } : {})})); if (SRC_KEYS.includes(k)) noteSrc('45', k, 'typed', v); if (MKT_45.includes(k) || GREEKS_45.includes(k) || VOL_45.includes(k) || k === 'outlook') markHeld('45', k); };
  const fv = (o,k) => parseFloat(o[k]) || 0;

  const isHeld = k => !!held[bag + ':' + k];
  const feedValOf = k => (feed && feed.values ? feed.values[k] : undefined);
  const notFed = k => !!feed && Array.isArray(feed.missing) && feed.missing.indexOf(k) >= 0;
  const heldKeys = Object.keys(held).filter(x => x.indexOf(bag + ':') === 0);
  // Render props for one market input.
  const mk = k => ({ field: k, manual: isHeld(k), feedVal: feedValOf(k), stale: notFed(k) && !isHeld(k) });

  // ── Collapsible input sections ──
  // Collapse state per mode, persisted. Default: everything expanded (an absent
  // key reads as expanded, so a fresh browser shows the full column).
  const [collapsedSections, setCollapsedSections] = useState(() => {
    try { return JSON.parse(localStorage.getItem('ot_engine_sections')) || {}; } catch (e) { return {}; }
  });
  const isCollapsed = id => !!(collapsedSections[mode] && collapsedSections[mode][id]);
  const setSectionCollapsed = (id, val) => setCollapsedSections(prev => {
    const next = { ...prev, [mode]: { ...(prev[mode] || {}), [id]: val } };
    try { localStorage.setItem('ot_engine_sections', JSON.stringify(next)); } catch (e) { /* private mode */ }
    return next;
  });
  const toggleSection = id => setSectionCollapsed(id, !isCollapsed(id));
  const expandSection = id => { if (isCollapsed(id)) setSectionCollapsed(id, false); };

  // Banner zone-4 warning chips: which chip's "why" explanation is expanded (key or null)
  const [expandedWarning, setExpandedWarning] = useState(null);
  // Advisories collapse by default. They were made visible in Aug 2026 after
  // spending months reaching only the Print summary, so nothing is hidden
  // silently: the collapsed row carries the counts, and events are counted
  // separately because they are the ones that are time-critical rather than
  // structural. Blockers never collapse — they stop the trade. (Sep 2026.)
  const [showAdvisories, setShowAdvisories] = useState(false);
  const [whyOpen, setWhyOpen] = useState(false);     // Vision: "Why this ticket" fold
  // Evidence drawer (Oct 2026): which tab is open, or null for closed. Closed by
  // default — the verdict, the choices and the Needs-you queue carry the decision.
  const [drawerTab, setDrawerTab] = useState(null);
  // The Needs-you row the cursor is in. A row whose last missing input you are
  // typing would otherwise vanish on the first keystroke (sizing complete →
  // the row is gone), dropping focus to the page, where the next digit hit the
  // 1–9 page shortcuts and opened another page. (Oct 2026.)
  const [needsFocus, setNeedsFocus] = useState(null);
  const lastNeedsRef = useRef({});
  const panelRef = useRef(null);
  const tabShow = id => ({ display: drawerTab === id ? undefined : 'none' });
  // The proposed trade used to scroll away long before the market data you are
  // checking it against, so the two numbers you wanted to compare were never on
  // screen together. A condensed bar takes over once the full block clears the
  // top. HeaderStrip is 48px tall and z-20, so this sits just under it.
  const decisionRef = useRef(null);
  const [ticketStuck, setTicketStuck] = useState(false);
  useEffect(() => {
    const el = decisionRef.current;
    if (!el || typeof IntersectionObserver === 'undefined') return;
    const io = new IntersectionObserver(
      ([e]) => setTicketStuck(!e.isIntersecting && e.boundingClientRect.top < 0),
      { rootMargin: '-48px 0px 0px 0px', threshold: 0 }
    );
    io.observe(el);
    return () => io.disconnect();
  }, []);

  // ── Section completeness ──
  // "Required" mirrors the exact gates behind the banner's incomplete states:
  // calc0dte sets hardBlocker ('Enter underlying price…') when price <= 0 and
  // missingSize → the 'Enter sizing' banner when win/risk/pop <= 0; calc45dte
  // sets hardBlocker ('Enter IV…', hasVol = iv > 0) when iv <= 0 plus the same
  // missingSize gate. Nothing else blanks the banner, so nothing else counts.
  const secBag = is0 ? i0 : i45;
  // ── Data in from TWS (24 Nov 2026) ── the live stream, the underlying's last tick, and
  // when each pull last came back, for the chip at the top of the Vision ticket.
  const liveConn = useLiveConnection();
  const undQuote = useLiveQuote(String(secBag.underlying || '').toUpperCase());
  const liveQuotesAll = useLiveQuotes();
  const [whatIfState, setWhatIfState] = useState('idle');
  const inAtRef = useRef({});
  const [, setInTick] = useState(0);
  // A pull's time is recorded only when it brought data back — a failed pull (TWS not
  // running) used to stamp the moment it gave up. Market and greeks carry their own asOf.
  const volSeenRef = useRef(volMeta);   // the scan's vol at open is not a pull from this ticket
  useEffect(() => { if (volMeta && volMeta !== volSeenRef.current) inAtRef.current.vol = Date.now(); volSeenRef.current = volMeta; }, [volMeta]);
  useEffect(() => {
    if (!visionOn) return undefined;
    const h = setInterval(() => setInTick(t => t + 1), 2000);   // ages on the chip move on
    return () => clearInterval(h);
  }, [visionOn]);
  const missingOf = keys => keys.reduce((n, k) => n + (fv(secBag, k) > 0 ? 0 : 1), 0);
  const secMissing = {
    market: missingOf(['price']),
    vol: is0 ? null : missingOf(['iv']),
    sizing: missingOf(['win', 'risk', 'pop'])
  };

  // Drop every hold on this engine and take the feed's value back where we have
  // one. The escape hatch for "I typed that by mistake" — without it a held field
  // could never return to the feed short of reloading the page.
  function releaseHolds() {
    if (!heldKeys.length) return;
    setHeld(h => { const o = { ...h }; heldKeys.forEach(k => { delete o[k]; }); return o; });
    if (feed && feed.values) {
      const apply = prev => {
        const out = { ...prev };
        heldKeys.forEach(x => {
          const k = x.slice(bag.length + 1);
          if (feed.values[k] !== undefined) out[k] = feed.values[k];
        });
        return out;
      };
      if (is0) setI0(apply); else setI45(apply);
    }
  }

  // Hand the whole candidate up so the parent can label its tab and persist it.
  // Through a ref so an unstable parent callback cannot re-trigger the effect.
  const oscRef = useRef(onStateChange);
  oscRef.current = onStateChange;
  useEffect(() => {
    if (oscRef.current) oscRef.current({ i0, i45, overrideStrat, overrideStrikes, vertVariant, dataFresh, esContract, esMeta, greeksFresh, held, feed, volMeta, loggedAt, loggedSig, strikeMethod, legGreeks, deltaApplied, calExp, tsClose, vertPick, sizeOv, ratioSpec, sizeSrc });
  }, [sizeSrc, i0, i45, overrideStrat, overrideStrikes, vertVariant, dataFresh, esContract, esMeta, greeksFresh, held, feed, volMeta, loggedAt, loggedSig, strikeMethod, legGreeks, deltaApplied, calExp, tsClose, vertPick, sizeOv, ratioSpec]);

  // Does the ES overnight block describe the session this ticket is for? The bridge
  // reports its own session date, so prefer comparing the two; without one (snapshot
  // source, or a bridge that predates the field) fall back to the only thing we can
  // know locally — that we are past the close, so the coming session's overnight has
  // not happened yet. (Sep 2026.)
  const overnightStale = (() => {
    const ses = tradingSession();
    if (esMeta && esMeta.session) return esMeta.session !== ses.dateISO;
    return ses.isNextSession;
  })();

  // SPX VWAP fix: if underlying is SPX and values look like SPY, scale x10
  function scaleVWAP(val) {
    const price = fv(i0, 'price');
    const v = parseFloat(val) || 0;
    if (i0.underlying === 'SPX' && price > 1000 && v > 0 && v < price * 0.3) return v * 10;
    return v;
  }
  const vwapScaled = is0 && i0.underlying === 'SPX';
  const vwapFromIWM = is0 && i0.underlying === 'RUT';

  // Does anything expire today? (Oct 2026.) From the listed chain: true, false, or
  // null when unknown (no bridge, or an older bridge on the same New York day, whose
  // list leaves today out). Only a definite false blocks the 0DTE ticket.
  const today0 = tradingSession().yyyymmdd;
  const chain0 = is0 && chainExp && chainExp.underlying === i0.underlying && Array.isArray(chainExp.list) ? chainExp : null;
  const expiryToday = !chain0 ? null
    : (chain0.all || chain0.list).includes(today0) ? true
    : (chain0.all || (chain0.today && today0 > chain0.today)) ? false : null;
  const nextExpiry0 = expiryToday === false ? ((chain0.all || chain0.list).find(e => e > today0) || null) : null;

  // The 0DTE argument object, built once so the what-if toggle can re-run the whole
  // engine at the OTHER vol estimate without duplicating twenty input mappings.
  // The engine's own target credit is written into an empty Net box (see netTarget
  // below). The price check must know when the number is that target rather than a fill:
  // a target is not a price anyone was quoted, so it cannot "describe a different trade".
  const netAutoRef = useRef({ key: null, value: '' });
  const mk0 = (over) => ({
          netIsTarget: i0.netCreditDebit !== '' && i0.netCreditDebit != null && netAutoRef.current.value === String(i0.netCreditDebit),
          // TWS's own mid for these strikes (Nov 2026): a market quote can't "describe a
          // different trade", so a gap to the model's fair is a warning, not a block.
          netIsLive: i0.netCreditDebit !== '' && i0.netCreditDebit != null
            && !!(liveRef.current['0'] && liveRef.current['0'].written && String(liveRef.current['0'].written.netCreditDebit) === String(i0.netCreditDebit)),
          price:fv(i0,'price'), high:fv(i0,'high'), low:fv(i0,'low'),
          vwap5:scaleVWAP(i0.vwap5), vwap5_30:scaleVWAP(i0.vwap5_30),
          // Rolling windows are prices and scale like the rest. Acceptance is a
          // 0..1 ratio — it must NEVER go through scaleVWAP. Blank = unavailable,
          // which the engine reads as "no acceptance data" rather than "0%".
          vwapRoll30:scaleVWAP(i0.vwapRoll30), vwapRoll30Prior:scaleVWAP(i0.vwapRoll30Prior),
          emaTrend: /^(up|down|mixed)$/.test(String(i0.emaTrend || '')) ? i0.emaTrend : '',
          vwapAccept: i0.vwapAccept === '' || i0.vwapAccept == null ? null : (parseFloat(i0.vwapAccept) || 0),
          atr:fv(i0,'atr'), em:fv(i0,'em'), atr5:fv(i0,'atr5'), atr2h:fv(i0,'atr2h'),
          gamStrike:fv(i0,'gamStrike'), vix:fv(i0,'vix'), vix1d:fv(i0,'vix1d'),
          esOvernightHigh:fv(i0,'esOvernightHigh'), esOvernightLow:fv(i0,'esOvernightLow'),
          esClose:fv(i0,'esClose'), priorDayClose:fv(i0,'priorDayClose'), cashOpen:fv(i0,'cashOpen'), esEM:fv(i0,'esEM'),
          overnightStale,
          bankroll:fv(i0,'bankroll'), startBR:fv(i0,'startBR'),
          risk:fv(i0,'risk'), maxLoss:fv(i0,'maxLoss'), win:fv(i0,'win'),
        netCreditDebit:fv(i0,'netCreditDebit'),
          comboBid: i0.comboBid !== '' ? parseFloat(i0.comboBid) : null,
          comboAsk: i0.comboAsk !== '' ? parseFloat(i0.comboAsk) : null,
          maxOpen:fv(i0,'maxOpen'), pop:fv(i0,'pop'), theta:fv(i0,'theta'),
          delta:fv(i0,'delta'), gamma:fv(i0,'gamma'), hours:fv(i0,'hours'),
          underlying:i0.underlying,
          overrideStrategy: overrideStrat,
          overrideStrikes: overrideStrikes['0']?.map || null,
          overrideStrikesStrat: overrideStrikes['0']?.strat || null,
          vertVariant,
          legGreeks: legGreeks && legGreeks.bag === '0' ? legGreeks.rows : null,
          earnings: earningsCal && earningsCal.und === String(i0.underlying || '').toUpperCase() ? earningsCal : null,
          hoursToBell: tradingSession().hoursToBell,
          historyByStrategy: strategyHistory || null,
          captureByStrategy: captureStats ? captureStats['0DTE'] || null : null,
          wingDeltas: (i0.lowerWingDelta !== '' || i0.upperWingDelta !== '') ? {
            lowerAbsDelta: i0.lowerWingDelta !== '' ? Math.abs(parseFloat(i0.lowerWingDelta)) : null,
            upperAbsDelta: i0.upperWingDelta !== '' ? Math.abs(parseFloat(i0.upperWingDelta)) : null
          } : null,
          emSource: i0.emSource || '',
          straddleCall: i0.straddleCall !== '' ? parseFloat(i0.straddleCall) : null,
          straddlePut: i0.straddlePut !== '' ? parseFloat(i0.straddlePut) : null,
          straddleHaircut: i0.straddleHaircut !== '' ? parseFloat(i0.straddleHaircut) : 1.2533,
          commissionPerContract: commRateAcct,
          contractsOverride: sizeOv['0'] || null,
          capital: capital || null,
          cvarPct: accountConfig && accountConfig.cvarPct,
          noExpiryToday: expiryToday === false ? { next: nextExpiry0 } : null,
          listedStrikes: listedNow,
          ...(over || {})
  });

  // The 45DTE argument object, same shape/purpose as mk0: built once so the
  // structure-comparison table can re-run the engine at a different strategy
  // without duplicating the input mapping.
  const trendNow = volMeta && volMeta.trend && (!volMeta.und || volMeta.und === i45.underlying) ? volMeta.trend : null;
  // Listed strikes only while they are for this underlying (the expiry is checked
  // when they are fetched; a DTE change refetches).
  // 0DTE (Oct 2026): today's expiry, same fit — stock chains are coarse (AAPL $2.50).
  const listedNow = listedChain && listedChain.mode === (is0 ? '0' : '45')
    && listedChain.u === (is0 ? i0.underlying : i45.underlying)
    && (!is0 || listedChain.exp === tradingSession().yyyymmdd) && (listedChain.C || listedChain.P)
    ? { C: listedChain.C || [], P: listedChain.P || [] } : null;
  const mk45 = (over) => ({
          price:fv(i45,'price'), ivr:fv(i45,'ivr'), iv:fv(i45,'iv'),
          hv:fv(i45,'hv'), vix:fv(i45,'vix'), ivFront:fv(i45,'ivFront'),
          ivBack:fv(i45,'ivBack'), skew:fv(i45,'skew'), dte:fv(i45,'dte')||45,
          pop:fv(i45,'pop'), win:fv(i45,'win'), risk:fv(i45,'risk'),
          netCreditDebit:fv(i45,'netCreditDebit'),   // the stop-guide loss prior needs the premium
          bankroll:fv(i45,'bankroll'), startBR:fv(i45,'startBR'),
          maxLoss:fv(i45,'maxLoss'), maxOpen:fv(i45,'maxOpen'), bpr:fv(i45,'bpr'),
          theta:fv(i45,'theta'), vega:fv(i45,'vega'), delta:fv(i45,'delta'),
          underlying:i45.underlying, termBias:i45.termBias, outlook:i45.outlook,
          // the trend read only while it is for this underlying
          trend: trendNow, vixTermRatio: trendNow ? (volMeta.vixTermRatio || null) : null,
          overrideStrategy: overrideStrat,
          overrideStrikes: overrideStrikes['45']?.map || null,
          overrideStrikesStrat: overrideStrikes['45']?.strat || null,
          listedStrikes: listedNow,
          legGreeks: legGreeks && legGreeks.bag === '45' ? legGreeks.rows : null,
          earnings: earningsCal && earningsCal.und === String(i45.underlying || '').toUpperCase() ? earningsCal : null,
          closeDte: tsClose || null,
          curveModel,
          historyByStrategy: strategyHistory || null,
          captureByStrategy: captureStats ? captureStats['45DTE'] || null : null,
          wingDeltas: (i45.lowerWingDelta !== '' || i45.upperWingDelta !== '') ? {
            lowerAbsDelta: i45.lowerWingDelta !== '' ? Math.abs(parseFloat(i45.lowerWingDelta)) : null,
            upperAbsDelta: i45.upperWingDelta !== '' ? Math.abs(parseFloat(i45.upperWingDelta)) : null
          } : null,
          commissionPerContract: commRateAcct,
          contractsOverride: sizeOv['45'] || null,
          ratioSpec,
          book45: book45 || null,   // open 45DTE book greeks + bankroll → limit warnings
          capital: capital || null, // TWS net liq + margin for the account → buying power cap
          cvarPct: accountConfig && accountConfig.cvarPct, // bad-day cap, % of bankroll (Settings)
          ...(over || {})
  });

  const r = useMemo(() => {
    try {
      if (is0) {
        return calc0DTE(mk0());
      } else {
        return calc45DTE(mk45());
      }
    } catch (e) {
      console.error('Calc engine error:', e);
      return { decision:'Error', decisionClass:'nogo', hardBlocker:'Calculation error: ' + e.message,
        setup:'No setup', setupScore:0, criteria:[], ratings:[], legs:[], engineLegs:[], strikeOrderWarning:null, warnings:[], notices:[], blockers:[],
        bestStrat:'', bestRating:'POOR', legStrat:'', kelly:0, rawKelly:0, adjustedKelly:0,
        kellyDollar:0, contracts:1, maxRisk:0, popMargin:0, bePop:0, wlRatio:0, ev:0,
        volFactor:1, sharpeFactor:1, sharpeProxy:0, kellyOverRisk:false, missingSize:true,
        vixGap:0, vixGrade:'', dirScore:0, dirLabel:'', regime:'', behaviour:'',
        comp:null, rmRatio:0, moveConsumed:0, volRemaining:1, payoff:null, greeks:null,
        vwapDistPctEM:0, vwapOverextended:false, confirmed:false, diverges:false,
        slope5:{}, slope:'flat', slopeDirection:'unknown', vwapAccept:null, acceptLabel:'n/a',
        overnightDir:'unknown', trendPattern:'unknown', wingTxt:'',
        targetCredit:null, targetLabel:'', targetLow:0, targetHigh:0, targetMax:0, targetIsCredit:true,
        fairValueScore:0, fairValueGrade:'', volScore:0, volGrade:'', structScore:0, structGrade:'',
        regimeScore:0, regimeGrade:'', ivHvRatio:0,
        vertVariants:null, vertVariant:'engine' };
    }
  }, [is0, i0, i45, overrideStrat, overrideStrikes, vertVariant, strategyHistory, captureStats, commRateAcct, legGreeks, tsClose, trendNow, volMeta, curveModel, listedChain, sizeOv, expiryToday, nextExpiry0, ratioSpec, earningsCal, book45, capital]);

  // What-if vol: re-run the engine on the other vol estimate and show the delta.
  // Which "other" depends on what is driving EM now. Straddle -> the VIX1D model;
  // manual -> the VIX1D model; model-only -> plain VIX (the 30-day number) instead
  // of VIX1D. Nothing here changes the live result; it is a second, parallel run.
  const altVol = useMemo(() => {
    if (!is0 || r.decision === 'Error') return null;
    let over = null, label = '', short = '';
    if (r.emIsStraddle) {
      over = { straddleCall: null, straddlePut: null, emSource: 'vix', em: 0 };
      label = 'the VIX1D model'; short = 'VIX1D';
    } else if (i0.emSource === 'manual') {
      over = { em: 0, emSource: 'vix', straddleCall: null, straddlePut: null };
      label = 'the VIX1D model'; short = 'VIX1D';
    } else if (fv(i0, 'vix') > 0 && fv(i0, 'vix1d') > 0) {
      over = { vix1d: fv(i0, 'vix') };
      label = `VIX ${fv(i0,'vix').toFixed(1)} (30-day) rather than VIX1D`; short = 'VIX 30d';
    }
    if (!over) return null;
    let a;
    try { a = calc0DTE(mk0(over)); } catch (e) { return null; }
    const pct = v => v == null ? '--' : `${(v*100).toFixed(0)}%`;
    const p1  = v => v == null ? '--' : `${(v*100).toFixed(1)}%`;
    const num = v => v == null || !isFinite(v) ? '--' : v.toFixed(1);
    const dol = v => v == null || !isFinite(v) ? '--' : `$${Math.round(v)}`;
    const rows = [
      { k:'EM session',     now:`${num(r.emSession)} pts`, alt:`${num(a.emSession)} pts` },
      { k:'Move consumed',  now:pct(r.moveConsumed),       alt:pct(a.moveConsumed) },
      { k:'Regime',         now:r.regime || '--',          alt:a.regime || '--' },
      { k:'Best strategy',  now:r.bestStrat || '--',       alt:a.bestStrat || '--' },
      { k:'Max-loss chance', now:p1(r.pMaxLoss),            alt:p1(a.pMaxLoss) },
      { k:'EV / contract',  now:dol(r.ev),                 alt:dol(a.ev) },
      { k:'Confidence',     now:num(r.tradeConfidence),    alt:num(a.tradeConfidence) }
    ];
    return { label, short, rows, changed: rows.filter(x => x.now !== x.alt).length };
  }, [is0, i0, r, overrideStrat, strategyHistory, captureStats]);

  // Override: calc engine generates legs for overrideStrat if set
  const isOverride = overrideStrat && overrideStrat !== r.bestStrat;
  const effectiveStrat = r.legStrat || r.bestStrat;

  // ── Per-leg strike editing (Zone 1b chips) ──
  // The strike increment mirrors calc0dte's roundTo; the 45DTE builder rounds
  // every strike to 0.5, so that is its increment.
  const strikeStep = is0 ? strikeGrid(i0.underlying, fv(i0, 'price')) : strikeGrid(i45.underlying, fv(i45, 'price'));

  // ── Time spreads: two expiries (Oct 2026) ──
  // A calendar or diagonal is a near (sold) and a far (bought) expiry. The engine
  // only knows strikes, so the dates live here: listed expiries from the bridge's
  // option chain when it has them, weekly Fridays otherwise. The near leg's DTE is
  // the ticket's DTE, so picking it re-scores the trade at that horizon.
  const isTimeSpread = !is0 && /calendar|diagonal/i.test(effectiveStrat || '');
  const todayYmd = tradingSession().yyyymmdd;
  const chainOk = chainExp && chainExp.underlying === i45.underlying && Array.isArray(chainExp.list) && chainExp.list.length;
  const expList = !is0 ? (chainOk ? chainExp.list : fridaysFrom(todayYmd)) : [];
  // 45DTE single-expiry structures trade one listed expiry: the one nearest today + DTE.
  // Picking another sets DTE to it, so the two never disagree.
  const singleExp = (!is0 && !isTimeSpread && expList.length)
    ? nearestExpiry(expList, todayYmd, addDaysYmd(todayYmd, Math.max(1, parseInt(i45.dte, 10) || 45)), 1) : null;
  // The listed strikes of that expiry (Oct 2026): far-dated chains thin out unevenly
  // (QQQ 20 Nov: puts every $1, calls every $5), and the engine fits to them.
  // 0DTE fetches today's expiry for its own underlying (Oct 2026).
  const listedExp = is0 ? (expiryToday === false ? null : todayYmd) : (!isTimeSpread ? singleExp : null);
  const listedUnd = is0 ? i0.underlying : i45.underlying;
  useEffect(() => {
    if (!listedExp || !listedUnd) return;
    const mode = is0 ? '0' : '45';
    const key = mode + '|' + listedUnd + '|' + listedExp;
    if (listedChain && listedChain.key === key) return;
    let bridgeUrl = '';
    try { bridgeUrl = localStorage.getItem('bridgeUrl') || ''; } catch (e) { /* private mode */ }
    if (!bridgeUrl) return;
    // the old expiry's strikes must not fit this one while the new ones load
    setListedChain({ key, mode, u: listedUnd, exp: listedExp, C: null, P: null, err: null, loading: true });
    let live = true;
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 35000);
    fetch(bridgeUrl + '/api/listed-strikes?underlying=' + listedUnd + '&expiry=' + listedExp,
      { headers: { 'ngrok-skip-browser-warning': '1' }, signal: ctrl.signal })
      .then(r => r.text()).then(txt => {
        let d = null; try { d = JSON.parse(txt); } catch (e) { d = null; }
        if (!live) return;
        const ok = d && !d.error && (Array.isArray(d.calls) || Array.isArray(d.puts)) && d.complete !== false;
        setListedChain({ key, mode, u: listedUnd, exp: listedExp, C: ok ? d.calls || [] : null, P: ok ? d.puts || [] : null,
          err: ok ? null : d && d.complete === false ? `TWS timed out listing strikes (${(d.puts || []).length} puts, ${(d.calls || []).length} calls arrived)`
            : (d && d.error) || 'bridge has no listed-strikes yet — pull and restart it' });
      })
      .catch(() => { if (live) setListedChain({ key, mode, u: listedUnd, exp: listedExp, C: null, P: null, err: 'bridge not reachable' }); })
      .finally(() => clearTimeout(t));
    return () => { live = false; ctrl.abort(); clearTimeout(t); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [is0, listedExp, listedUnd]);
  // Earnings (Oct 2026): one request per underlying covers both modes — the session
  // before today (a 0DTE's reaction day) through ~75 days out (any 45DTE expiry).
  // A missing or failed calendar is passed on as such, never as "no earnings".
  const earnUnd = String((is0 ? i0.underlying : i45.underlying) || '').toUpperCase();
  useEffect(() => {
    if (!earnUnd) return;
    if (earningsCal && earningsCal.und === earnUnd && earningsCal.status !== 'loading') return;
    const syms = earningsSymbols(earnUnd);
    if (!syms.length) { setEarningsCal({ und: earnUnd, status: 'n/a', events: [] }); return; }
    let bridgeUrl = '';
    try { bridgeUrl = localStorage.getItem('bridgeUrl') || ''; } catch (e) { /* private mode */ }
    const w = earningsWindow(tradingSession().dateISO, 75);
    setEarningsCal({ und: earnUnd, status: 'loading', events: [] });
    let live = true;
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 60000);
    // A calendar reply → what the engines read. Unread days are gaps; a symbol with
    // no date found is unchecked; nothing read at all is "unavailable".
    const take = (d, src) => {
      const allFailed = (d.checked > 0 && !d.horizon && d.failed && d.failed.length >= d.checked)
        || (d.unchecked && d.unchecked.length >= syms.length && !(d.events || []).length);
      setEarningsCal({ und: earnUnd, events: d.events, failed: d.failed || [], horizon: d.horizon || null, unchecked: d.unchecked || [], why: d.why || '', source: src,
        status: allFailed ? 'unavailable' : (d.failed || []).length || (d.unchecked || []).length ? 'partial' : 'ok',
        error: allFailed ? `${src === 'finnhub' ? 'Finnhub' : 'Nasdaq'} calendar not reachable${d.why ? ' (' + d.why + ')' : ''}` : null });
    };
    (async () => {
      // 1. Finnhub through the server, when a key is set there: needs no bridge.
      try {
        const d = await api.getEarnings(syms, w.from, w.to);
        if (live && d && Array.isArray(d.events)) { take(d, 'finnhub'); return; }
      } catch (e) { /* no key, or the server could not reach Finnhub: try the bridge */ }
      if (!live) return;
      // 2. Nasdaq through the bridge.
      if (!bridgeUrl) { setEarningsCal({ und: earnUnd, status: 'unavailable', events: [], error: 'no bridge set and no Finnhub key' }); return; }
      try {
        const r = await fetch(`${bridgeUrl}/api/earnings?symbols=${encodeURIComponent(syms.join(','))}&from=${w.from}&to=${w.to}`,
          { headers: { 'ngrok-skip-browser-warning': '1' }, signal: ctrl.signal });
        const txt = await r.text();
        let d = null; try { d = JSON.parse(txt); } catch (e) { d = null; }
        if (!live) return;
        if (!d || d.error || !Array.isArray(d.events)) {
          setEarningsCal({ und: earnUnd, status: 'unavailable', events: [],
            error: d && d.error ? d.error : txt.trim().startsWith('<') || /Cannot GET/.test(txt) ? 'bridge has no earnings route yet — pull and restart it' : 'no reply' });
          return;
        }
        take(d, 'nasdaq');
      } catch (e) { if (live) setEarningsCal({ und: earnUnd, status: 'unavailable', events: [], error: 'bridge not reachable' }); }
      finally { clearTimeout(t); }
    })();
    return () => { live = false; ctrl.abort(); clearTimeout(t); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [earnUnd]);
  function pickSingle(e) {
    const d = dteBetween(todayYmd, e);
    if (d > 0) setI45(p => ({ ...p, dte: String(d) }));
    markGreeksStale();
  }
  const tsDefault = isTimeSpread ? timeSpreadDefaults(effectiveStrat, i45.dte, expList, todayYmd) : { near: null, far: null };
  const nearExp = isTimeSpread && calExp && calExp.near && expList.includes(calExp.near) && dteBetween(todayYmd, calExp.near) >= 1
    ? calExp.near : tsDefault.near;
  const farExp = !isTimeSpread || !nearExp ? null
    : (calExp && calExp.far && calExp.far > nearExp && expList.includes(calExp.far)) ? calExp.far
    : nearestExpiry(expList.filter(e => e > nearExp), todayYmd,
        addDaysYmd(nearExp, /diagonal/i.test(effectiveStrat || '') ? 42 : 28), 1);
  const legExpiryOf = l => {
    if (!l) return null;
    if (!isTimeSpread) return singleExp;
    const role = legRole(l.label);
    return role === 'near' ? nearExp : role === 'far' ? farExp : null;
  };
  function pickNear(e) {
    const far = farExp && farExp > e ? farExp : null;
    setCalExp({ near: e, far });
    const d = dteBetween(todayYmd, e);
    if (d > 0) setI45(p => ({ ...p, dte: String(d) }));
  }
  function pickFar(e) { setCalExp({ near: nearExp, far: e }); }
  // Listed expiries for the ticket's underlying — 45DTE picks from them, and 0DTE
  // asks whether anything expires today at all (Oct 2026).
  const chainUnd = is0 ? i0.underlying : i45.underlying;
  useEffect(() => {
    if (chainExp && chainExp.underlying === chainUnd) return;
    let bridgeUrl = '';
    try { bridgeUrl = localStorage.getItem('bridgeUrl') || ''; } catch (e) { /* private mode */ }
    if (!bridgeUrl) { setChainExp({ underlying: chainUnd, list: null, err: 'no bridge' }); return; }
    let live = true;
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 12000);
    fetch(bridgeUrl + '/api/option-chain?underlying=' + chainUnd, { headers: { 'ngrok-skip-browser-warning': '1' }, signal: ctrl.signal })
      // Read the body as text first: an older bridge without this endpoint (or an
      // ngrok error page) answers with HTML, and JSON.parse on that surfaced as
      // "Unexpected token '<'". Say what actually happened instead. (Oct 2026.)
      .then(async r => {
        const txt = await r.text();
        let d = null;
        try { d = JSON.parse(txt); } catch (e) { d = null; }
        if (!d) {
          const why = r.status === 404 || /Cannot GET/i.test(txt)
            ? 'bridge is an older version — pull and restart it'
            : /ngrok/i.test(txt) ? 'ngrok returned a page instead of the bridge — check the tunnel'
            : `bridge returned a web page (HTTP ${r.status})`;
          throw Object.assign(new Error(why), { friendly: true });
        }
        return d;
      })
      .then(d => { if (live) setChainExp({ underlying: chainUnd, list: Array.isArray(d.expirations) ? d.expirations : null,
        all: Array.isArray(d.expirationsAll) ? d.expirationsAll : null, today: d.today || null, err: d.error || null }); })
      .catch(e => { if (live) setChainExp({ underlying: chainUnd, list: null,
        err: e.name === 'AbortError' ? 'bridge timed out' : e.friendly ? e.message : 'bridge not reachable' }); })
      .finally(() => clearTimeout(t));
    return () => { live = false; ctrl.abort(); clearTimeout(t); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [is0, chainUnd]);
  const editedCount = (Array.isArray(r.engineLegs) && r.engineLegs.length === r.legs.length)
    ? r.legs.reduce((n, l, i) => n + (l.strike !== r.engineLegs[i].strike ? 1 : 0), 0)
    : 0;
  // Commit one edited strike (the seam the phase-2 ladder/popover will call too).
  // Invalid input can never produce a NaN leg — it falls back to the engine strike.
  function commitStrike(idx, rawVal) {
    const eng = r.engineLegs?.[idx]?.strike;
    const cur = r.legs?.[idx]?.strike;
    if (eng == null || cur == null) return;
    const v = parseFloat(rawVal);
    const tStep = typedStrikeStep(is0 ? i0.underlying : i45.underlying, fv(is0 ? i0 : i45, 'price'));
    const next = (isFinite(v) && v > 0) ? Math.round(v / tStep) * tStep : eng;
    if (next === cur) return;
    setOverrideStrikes(prev => {
      const keep = (prev[bag] && prev[bag].strat === (r.legStrat || '')) ? { ...prev[bag].map } : {};
      if (next === eng) delete keep[idx]; else keep[idx] = next;
      const out = { ...prev };
      if (Object.keys(keep).length) out[bag] = { strat: r.legStrat || '', map: keep };
      else delete out[bag];
      return out;
    });
    markGreeksStale();
  }
  // A new ratio or protection setting re-places the protective long; a protective
  // strike typed for the old one would no longer be the zero-risk strike, so it goes.
  function changeRatio(next) {
    setRatioSpec(next);
    const sh = ratioShape(r.legs || []);
    if (sh && sh.pi != null && overrideStrikes['45'] && overrideStrikes['45'].map && overrideStrikes['45'].map[sh.pi] != null) {
      setOverrideStrikes(prev => {
        if (!prev['45']) return prev;
        const map = { ...prev['45'].map }; delete map[sh.pi];
        const out = { ...prev };
        if (Object.keys(map).length) out['45'] = { ...prev['45'], map }; else delete out['45'];
        return out;
      });
    }
    markGreeksStale();
  }
  function resetStrikes() {
    if (!overrideStrikes[bag]) return;
    setOverrideStrikes(prev => { const out = { ...prev }; delete out[bag]; return out; });
    markGreeksStale();
  }
  // A strike change invalidates any greeks already fetched (they priced the OLD
  // legs). Reuse the existing amber "mixed" badge state as the refetch prompt —
  // a successful refetch rebuilds greeksFresh from the response and clears it.
  function markGreeksStale() {
    setGreeksFresh(g => (g && !g.greeksMixed)
      ? { ...g, greeksMixed: true, greekSource: 'edited strikes' } : g);
  }

  // Expiry (YYYYMMDD) for option-greeks calls: 0DTE = today (ET); 45DTE = today
  // + the DTE input. Shared by Fetch Greeks and the strike ladder so the two can
  // never disagree about which expiry they priced.
  function deriveExpiryYYYYMMDD() {
    const ses = tradingSession();
    // 0DTE = the session's own expiry. Run after the close this used to ask for the
    // expiry that had just expired, and the greeks came back off a dead chain.
    if (is0) return ses.yyyymmdd;
    if (isTimeSpread && nearExp) return nearExp;
    // 45DTE single-expiry: the LISTED expiry nearest today + DTE. Today + DTE on its
    // own lands on whatever weekday that is (Oct 7 + 45 = a Saturday), and greeks
    // for an expiry that does not exist come back empty — so Delta never moved the
    // strikes and every card said "no greeks". (Oct 2026.)
    if (singleExp) return singleExp;
    const base = new Date(ses.dateISO + 'T12:00:00');
    const dte = parseInt(i45.dte, 10);
    if (dte > 0) base.setDate(base.getDate() + dte);
    return base.getFullYear().toString()
      + String(base.getMonth() + 1).padStart(2, '0')
      + String(base.getDate()).padStart(2, '0');
  }

  // 45DTE close-by line for the logged exit plan: N DTE on the (front) expiry and the
  // calendar date that falls on.
  // 0DTE exit times (rules0.js, 8 Dec 2026): cash settled is held to the 16:00
  // settlement; into shares closes between 15:30 and 15:45. (Until 8 Dec: out by 15:00,
  // iron fly by 13:30.) A strategy rule with its own closeEt still wins.
  function exitWhen0() {
    const ex0 = exit0(i0.underlying);
    if ((exitPlan && exitPlan.hold) || ex0.hold) {
      const h = parseFloat(i0.hours);
      return { label: 'hold to the 16:00 settlement', closeEt: '16:00', hours: isFinite(h) && h >= 0 ? h : null, sub: 'settles in cash — no time exit' };
    }
    const closeEt = exitRuleFor('0DTE', effectiveStrat).closeEt || ex0.exitEt;
    const [hh, mm] = closeEt.split(':').map(Number);
    const left = (hh * 60 + mm - nyMinutes()) / 60;
    return { label: `exit by ${closeEt} ET`, closeEt, hours: left > 0 ? left : 0, sub: `close window ${ex0.windowEt}–${closeEt} — settles into shares` };
  }
  function planCloseBy() {
    if (is0) {
      const ex0 = exit0(i0.underlying);
      const closeEt = exitRuleFor('0DTE', effectiveStrat).closeEt || (ex0.hold ? null : ex0.exitEt);
      return closeEt ? { closeEt } : null;
    }
    if (!exitPlan || !exitPlan.closeDte) return null;
    const exp = isTimeSpread ? nearExp : singleExp;
    const ymd = exp ? addDaysYmd(exp, -exitPlan.closeDte) : null;
    return { closeDte: exitPlan.closeDte, closeLeg: exitPlan.closeLeg || null,
      date: ymd ? `${fmtExpiry(ymd)} ${ymd.slice(0, 4)}` : null };
  }

  // ── Strike ladder popover (phase 2) ──
  // One ladder open at a time: { idx, right, center, strikes[7, high→low],
  // loading, error, rows: { strike → greeks|null } }. The fetch lives HERE, not
  // in the chip, because underlying/expiry/bridge plumbing is the panel's. A row
  // click goes through commitStrike, so payoff / P(max loss) / EV recompute by
  // the same path a typed strike uses — no extra coupling.
  const [ladder, setLadder] = useState(null);
  // Compare ghost (Nov 2026): an alternative structure's curve on the payoff chart,
  // while its card is hovered or after "Compare" pins it.
  const [ghostHover, setGhostHover] = useState(null);
  const [ghostPin, setGhostPin] = useState(null);
  const ladderAbortRef = useRef(null);
  useEffect(() => () => { if (ladderAbortRef.current) ladderAbortRef.current.abort(); }, []);
  const closeLadder = () => {
    if (ladderAbortRef.current) { ladderAbortRef.current.abort(); ladderAbortRef.current = null; }
    setLadder(null);
  };
  function toggleLadder(idx, force) {
    if (!force && ladder && ladder.idx === idx) { closeLadder(); return; }
    const leg = r.legs?.[idx];
    if (!leg) return;
    const right = (leg.label || '').toLowerCase().includes('put') ? 'P' : 'C';
    const center = leg.strike;
    let strikes = [];
    for (let k = 3; k >= -3; k--) strikes.push(+(center + k * strikeStep).toFixed(2));
    // 45DTE: the strikes this expiry actually lists for this right.
    const lad = listedNow && (listedNow[right] || []).length >= 5 ? listedLadder(listedNow[right], center, 3) : null;
    if (lad && lad.length) strikes = lad;
    const underlying = is0 ? i0.underlying : i45.underlying;
    const expiry = legExpiryOf(leg) || deriveExpiryYYYYMMDD();
    const key = underlying + '|' + expiry + '|' + right + '|' + center;
    const cached = LADDER_CACHE.get(key);
    if (cached && Date.now() - cached.ts < LADDER_TTL_MS) {
      setLadder({ idx, right, center, strikes, loading: false, error: null, rows: cached.rows });
      return;
    }
    let bridgeUrl = '';
    try { bridgeUrl = localStorage.getItem('bridgeUrl') || ''; } catch (e) { /* private mode */ }
    if (!bridgeUrl) {
      setLadder({ idx, right, center, strikes, loading: false, error: 'Bridge URL not set (Settings)', rows: null });
      return;
    }
    setLadder({ idx, right, center, strikes, loading: true, error: null, rows: null });
    fetchLadder(idx, underlying, expiry, right, center, strikes, bridgeUrl, key);
  }
  async function fetchLadder(idx, underlying, expiry, right, center, strikes, bridgeUrl, key) {
    if (ladderAbortRef.current) ladderAbortRef.current.abort();
    const ctrl = new AbortController();
    ladderAbortRef.current = ctrl;
    const t = setTimeout(() => ctrl.abort(), 10000);
    try {
      const legsParam = encodeURIComponent(JSON.stringify(strikes.map(s => ({ strike: s, right, qty: 1 }))));
      const url = bridgeUrl + '/api/option-greeks?underlying=' + underlying
        + '&expiry=' + expiry + '&legs=' + legsParam;
      const resp = await fetch(url, { headers: { 'ngrok-skip-browser-warning': '1' }, signal: ctrl.signal });
      const d = await resp.json();
      if (d.error) throw new Error(d.error);
      const rows = {};
      if (Array.isArray(d.legs)) d.legs.forEach(l => { rows[l.strike] = l.greeks || null; });
      LADDER_CACHE.set(key, { ts: Date.now(), rows });
      setLadder(prev => (prev && prev.idx === idx && prev.center === center)
        ? { ...prev, loading: false, error: null, rows } : prev);
    } catch (e) {
      // Superseded by a newer fetch (its abort landed here) — the newer one owns the state.
      if (ctrl.signal.aborted && ladderAbortRef.current !== ctrl) return;
      setLadder(prev => (prev && prev.idx === idx && prev.center === center)
        ? { ...prev, loading: false, error: (e && e.name === 'AbortError') ? 'bridge timed out' : (e && e.message) || 'bridge unavailable' } : prev);
    } finally {
      clearTimeout(t);
      if (ladderAbortRef.current === ctrl) ladderAbortRef.current = null;
    }
  }
  function retryLadder() { if (ladder) toggleLadder(ladder.idx, true); }

  // What each ladder strike does to THIS trade (Oct 2026). The engine is a pure
  // function, so every row is a full re-run with that one leg moved: chance of max
  // loss, and reward:risk priced at the model's fair value for the new strikes (the
  // ticket's own net belongs to the old ones). Needs no bridge. A moved OUTER wing
  // takes its |delta| from the ladder when the bridge supplied one, otherwise that
  // side falls back to the model, so a stale wing delta never prices a new strike.
  const ladderOutcomes = useMemo(() => {
    if (!ladder || !Array.isArray(ladder.strikes) || r.hardBlocker) return null;
    const idx = ladder.idx;
    const keep = (overrideStrikes[bag] && overrideStrikes[bag].strat === (r.legStrat || '')) ? { ...overrideStrikes[bag].map } : {};
    const out = {};
    ladder.strikes.forEach(s => {
      try {
        const map = { ...keep, [idx]: s };
        const strikesAfter = r.legs.map((l, j) => (j === idx ? s : l.strike));
        const lo = Math.min(...strikesAfter), hi = Math.max(...strikesAfter);
        const g = ladder.rows ? ladder.rows[s] : null;
        const cur = is0 ? i0 : i45;
        let wd = (cur.lowerWingDelta !== '' || cur.upperWingDelta !== '') ? {
          lowerAbsDelta: cur.lowerWingDelta !== '' ? Math.abs(parseFloat(cur.lowerWingDelta)) : null,
          upperAbsDelta: cur.upperWingDelta !== '' ? Math.abs(parseFloat(cur.upperWingDelta)) : null } : null;
        if (wd && s === lo) wd = { ...wd, lowerAbsDelta: g && g.delta != null ? Math.abs(g.delta) : null };
        if (wd && s === hi) wd = { ...wd, upperAbsDelta: g && g.delta != null ? Math.abs(g.delta) : null };
        const over = { overrideStrikes: map, overrideStrikesStrat: r.legStrat || '', wingDeltas: wd };
        const res = is0 ? calc0DTE(mk0(over)) : calc45DTE(mk45(over));
        const fair = res.priceCheck && isFinite(res.priceCheck.fair) ? -res.priceCheck.fair : null;
        const pay = fair != null ? legsPayoff(res.legs, fair) : null;
        const rr = pay && pay.maxProfit > 0 && pay.maxLoss < 0 ? pay.maxProfit / Math.abs(pay.maxLoss) : null;
        out[s] = { pml: res.pMaxLoss != null ? res.pMaxLoss : null, rr, fair };
      } catch (e) { out[s] = null; }
    });
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ladder, is0, i0, i45, overrideStrat, overrideStrikes, r.legStrat, commRateAcct, ratioSpec]);

  // ── Net credit/debit pre-fills from the engine's TARGET for the structure in
  // front of you. A fresh ticket -- and every structure opened in its own tab --
  // is therefore scoreable immediately instead of showing nothing until you have
  // typed a number you do not have yet.
  //
  // It is a TARGET, not a fill. That distinction now matters more than it used to:
  // the debit is written to the Decisions log (column AH), so an untouched target
  // left in the box would be recorded as if it were a real price. The chip beside
  // the label says which one you are looking at and disappears the instant the
  // value differs from what was auto-filled.
  //
  // Fills once per (engine, structure). Clearing the box by hand keeps it clear --
  // the ref remembers the key, not the emptiness. (Aug 2026.)
  const netKey = bag + '|' + (effectiveStrat || '');
  const netTarget = (r && r.targetCredit != null && isFinite(r.targetCredit)) ? r.targetCredit : null;
  useEffect(() => {
    if (netTarget == null) return;
    if (netAutoRef.current.key === netKey) return;
    const cur = is0 ? i0.netCreditDebit : i45.netCreditDebit;
    if (cur !== '' && cur != null) { netAutoRef.current = { key: netKey, value: '' }; return; }
    const v = netTarget.toFixed(2);
    netAutoRef.current = { key: netKey, value: v };
    noteSrc(is0 ? '0' : '45', 'netCreditDebit', 'target', v);
    if (is0) setI0(p => ({ ...p, netCreditDebit: v }));
    else setI45(p => ({ ...p, netCreditDebit: v }));
  }, [netKey, netTarget]);
  const netCur = is0 ? i0.netCreditDebit : i45.netCreditDebit;
  const netIsTarget = netCur !== '' && netCur != null && netAutoRef.current.value === netCur;

  // ── Structure comparison opens its pick in a new tab.
  // Session & sizing is the one block that does NOT travel: max profit, max loss,
  // POP and the fill you got all describe the legs in front of you, so carrying
  // them into a different structure would score the new one on the old one's
  // numbers. Hours re-derives itself on mount, and net credit/debit re-fills from
  // the new structure's own target. Everything else -- market data, vol, ES,
  // greeks, which fields you typed by hand, feed provenance -- is a property of
  // the session, and comes across untouched. (Aug 2026.)
  const SIZING_KEYS = ['win', 'risk', 'pop', 'hours', 'netCreditDebit'];
  function openStructureInTab(name) {
    const nextOverride = name === r.bestStrat ? null : name;
    if (!onOpenInTab) { setOverrideStrat(nextOverride); return; }   // fallback: old in-place behaviour
    const strip = o => {
      const c = { ...o };
      SIZING_KEYS.forEach(k => { if (k in c) c[k] = ''; });
      return c;
    };
    onOpenInTab({
      i0: strip(i0), i45: strip(i45),
      overrideStrat: nextOverride,
      dataFresh, esContract, esMeta, greeksFresh, held, feed, expirySessions
    }, mode, name);
    if (toast) toast(name + ' opened in a new tab \u2014 re-enter win/risk/POP from your broker preview');
  }
  const ticketNet = is0 ? i0.netCreditDebit : i45.netCreditDebit;
  const cashType = resolveCashType(effectiveStrat, ticketNet); // 'credit' | 'debit' | 'varies'
  // Live price follows the Net box (Nov 2026): type your own limit, or press "Use mid",
  // and Win, Risk and POP re-price at it — the way Strategy Builder does — as long as
  // they still hold what the fetch wrote. A ticket whose strikes changed since the fetch
  // is left alone (the strip says to refresh).
  const liveSigNow = legsSig(r && r.legs);
  const liveOn = !!(livePx && livePx.bag === bag && livePx.sig === liveSigNow);
  const liveNow = liveOn ? (liveRef.current[bag] || null) : null;
  const isLive = k => !!(liveNow && liveNow.written && liveNow.written[k] != null && String((is0 ? i0 : i45)[k]) === String(liveNow.written[k]));
  const LiveTag = ({ k }) => isLive(k) ? <span data-testid={`live-tag-${k}`} title="Filled from the live TWS quote — type over it to use your own number"
    style={{marginLeft:6,padding:'1px 6px',borderRadius:4,fontSize:10.5,fontWeight:800,letterSpacing:'0.05em',background:'var(--c-0c2d6b)',color:'var(--c-58a6ff)',verticalAlign:'1px'}}>LIVE</span> : null;
  useEffect(() => {
    if (!liveOn) return;
    const cur = liveRef.current[bag];
    if (!cur || !cur.lp) return;
    const n = signedNet(ticketNet, cashType);
    if (!isFinite(n) || Math.abs(n - cur.lp.net) < 0.005) return;
    const lp = livePrice(livePx.qLegs, { net: n, spot: livePx.spot, T: livePx.T, underlying: livePx.underlying });
    if (!lp) return;
    const w = { ...cur.written };
    const apply = prev => {
      const patch = {};
      if (lp.exact) for (const k of ['win', 'risk', 'pop']) {
        if (lp[k] != null && w[k] != null && String(prev[k]) === String(w[k]) && String(lp[k]) !== String(w[k])) { patch[k] = w[k] = String(lp[k]); }
      }
      if (String(prev.netCreditDebit) !== String(w.netCreditDebit)) delete w.netCreditDebit;   // the net is yours now
      liveRef.current[bag] = { ...cur, written: w, lp };
      return Object.keys(patch).length ? { ...prev, ...patch } : prev;
    };
    if (is0) setI0(apply); else setI45(apply);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ticketNet, liveOn, bag]);
  const effectiveRating = isOverride ? (r.ratings.find(s => s.name === overrideStrat)?.rating || 'MARGINAL') : r.bestRating;
  // ── Composite banner score ── (formula extracted to compositeScoreOf, module
  // scope, so the structure-comparison table scores alternatives identically)
  const missingInputs = r.missingSize;
  const hasBlocker = !!r.hardBlocker;
  const compositeScore = compositeScoreOf(r);

  // ── Structure comparison ──
  // The calc engines are pure functions of their inputs (no fetches, no clocks,
  // no module state), so alternative structures can be scored by re-running the
  // SAME inputs with a different overrideStrategy. Current selection first,
  // then the next-best rated strategies — 3 columns total. Cost: two extra
  // engine runs, memoized on the same deps as the live result (the engine
  // already runs on every keystroke, so 3× is fine).
  const stratCompare = useMemo(() => {
    if (r.decision === 'Error' || !Array.isArray(r.ratings) || r.ratings.length < 2) return null;
    const cur = r.legStrat || r.bestStrat;
    if (!cur) return null;
    const names = [cur];
    for (const s of r.ratings) {
      if (names.length >= 3) break;
      if (!names.includes(s.name)) names.push(s.name);
    }
    return names.map(name => {
      const rating = r.ratings.find(s => s.name === name)?.rating || '';
      if (name === cur) return { name, rating, res: r, current: true };
      try {
        const res = is0 ? calc0DTE(mk0({ overrideStrategy: name }))
                        : calc45DTE(mk45({ overrideStrategy: name }));
        return res ? { name, rating, res, current: false } : null;
      } catch (e) { return null; }
    }).filter(Boolean);
  }, [is0, i0, i45, r, overrideStrat, strategyHistory, captureStats]);

  let bannerTitle, bannerGrade;
  if (hasBlocker) {
    bannerTitle = r.hardBlocker;
    bannerGrade = 'weak';
  } else if (compositeScore >= 75) {
    bannerTitle = 'Strong setup';
    bannerGrade = 'strong';
  } else if (compositeScore >= 55) {
    bannerTitle = 'Decent setup';
    bannerGrade = 'decent';
  } else if (compositeScore >= 35) {
    bannerTitle = 'Marginal setup';
    bannerGrade = 'marginal';
  } else {
    bannerTitle = 'Weak setup';
    bannerGrade = 'weak';
  }
  if (missingInputs && !hasBlocker) bannerTitle = 'Enter sizing';
  if (isOverride && bannerGrade !== 'weak') bannerTitle += ' (override)';

  const effectiveDecision = bannerTitle;

  // Banner zone-3 thesis: skewNote trimmed to a clause (trailing period stripped,
  // leading char lowercased unless it starts an acronym/ticker). Empty → omitted.
  const skewClause = (() => {
    const s = (r.skewNote || '').trim().replace(/\.\s*$/, '');
    if (!s) return '';
    return /^[A-Z][a-z]/.test(s) ? s.charAt(0).toLowerCase() + s.slice(1) : s;
  })();

  const dcBg = bannerGrade==='strong'?'var(--c-0d1f0d)':bannerGrade==='decent'?'var(--c-0d1a0d)':bannerGrade==='marginal'?'var(--c-1f1a0d)':'var(--c-1f0d0d)';
  const dcBorder = bannerGrade==='strong'?'var(--c-238636)':bannerGrade==='decent'?'var(--c-4d8c2a)':bannerGrade==='marginal'?'var(--c-9e6a03)':'var(--c-da3633)';
  const dcColor = bannerGrade==='strong'?'var(--c-3fb950)':bannerGrade==='decent'?'var(--c-7bc74d)':bannerGrade==='marginal'?'var(--c-d29922)':'var(--c-f85149)';
  const sBg = r.setupScore>=85?'var(--c-0d1f0d)':r.setupScore>=70?'var(--c-0d1a2e)':r.setupScore>=50?'var(--c-1f1a0d)':'var(--c-1f0d0d)';
  const sClr = r.setupScore>=85?'var(--c-3fb950)':r.setupScore>=70?'var(--c-2f81f7)':r.setupScore>=50?'var(--c-d29922)':'var(--c-f85149)';
  // ── Trade Confidence colours (gated metric from the engine) ──
  // A one-line verdict for the parent, so the tab strip can rank tickets without
  // reaching into the panel's state or recomputing the engine a second time.
  // Deliberately separate from onStateChange above: that payload is persisted to
  // localStorage and describes INPUTS, while this is derived and disposable.
  //
  // `ready` is the honest test for "has this ticket got enough to be compared" —
  // tradeConfidence is null exactly when sizing inputs are missing, which is the
  // engine's own answer to the same question.
  const sumRef = useRef(onSummary);
  sumRef.current = onSummary;
  // Only what the strip actually uses. Carrying spare fields here means the parent's
  // change-guard has to know about every one of them or quietly serve stale numbers.
  const confidence = r && r.tradeConfidence != null ? r.tradeConfidence : null;
  const confTier = r ? r.confidenceTier : '--';
  const isBlocked = !!(r && r.blockers && r.blockers.length);
  // Tabs rank on the COMPOSITE (Sep 2026) — the same number and the same colour
  // band as the banner — so the strip reads exactly like the tickets behind it.
  // Confidence still travels for the tooltip.
  useEffect(() => {
    if (!sumRef.current) return;
    sumRef.current({ confidence, tier: confTier, ready: confidence != null, blocked: isBlocked,
      composite: compositeScore, grade: bannerGrade, bg: dcBg, border: dcBorder, color: dcColor });
  }, [confidence, confTier, isBlocked, compositeScore, bannerGrade, dcBg, dcBorder, dcColor]);

  // ── When the value arrives ──────────────────────────────────────────────
  // A pin structure is a terminal-value trade: it converges on its payoff only as
  // the distribution of expiry prices collapses onto the body. Held 11:35 → 15:35 on
  // the session before expiry, the SPY 759/763/768 fly of 29 Sep collected about a
  // tenth of that — and the whole of that fact was computable at entry. (Sep 2026.)
  const accrual = useMemo(() => {
    if (!is0 || !r.payoff || !Array.isArray(r.payoff.legs) || r.payoff.legs.length < 3) return null;
    const spot = fv(i0, 'price');
    const em = r.emSession > 0 ? r.emSession : fv(i0, 'em');
    if (!(spot > 0) || !(em > 0)) return null;
    // payoff.legs carries side/qty, not a signed ratio. qty only ever detects "x2"
    // from the label, so a 1.5x wing arrives here as 1 — the same blind spot that let
    // a 1.5x print stand against a 1/-2/+1 fill. Worth knowing when reading this.
    const legs = r.payoff.legs.map(l => ({
      strike: l.strike,
      right: l.type === 'put' ? 'P' : 'C',
      ratio: (l.side === 'sell' ? -1 : 1) * (l.qty || 1),
    }));
    const ses = tradingSession();
    const sessionsLeft = sessionsToExpiry(ses.hoursToBell, expirySessions);
    if (!(sessionsLeft > 0)) return null;
    const table = accrualTable({ legs, spot, em, sessionsLeft });
    if (!table) return null;
    // What closing at the working close of TODAY would capture — the plan most
    // likely to be run by default, and the one worth pricing before it is run.
    // What closing at the 15:00 working close would capture — the plan most likely
    // to be run by default, and the one worth pricing before it is run.
    //
    // `hoursToBell - 1` was wrong and badly so: it is hours remaining ONE HOUR FROM
    // NOW, not hours remaining AT 15:00. On the 30 Sep SPY ticket, printed 11:49, it
    // priced an exit at 12:49 and reported 7% where holding to 15:00 was worth 39% —
    // then labelled it "leaves most of the value on the table". At 15:00 there is
    // exactly one hour left to the bell, whatever time it is now. (Oct 2026.)
    const outToday = ses.hoursToBell > 1.1 ? windowShare({ legs, spot, em, sessionsLeft,
      exitSessionsLeft: sessionsToExpiry(1, expirySessions) }) : null;
    return { ...table, sessionsLeft, outToday, legs };
  }, [is0, r.payoff, r.emSession, i0.price, i0.em, expirySessions]);

  // ── Verdict band, Needs-you queue, drawer tabs and log gate (Oct 2026) ──
  // One plain-language verdict replaces the four competing 0-100 readouts at the
  // top of the ticket. Order matters: anything that stops the trade outranks the
  // composite, so the headline can never say "take it" over a blocker.
  const blockers = r.blockers || [];
  const verdict = hasBlocker ? { word: 'Can’t build this ticket yet', tone: 'warn',
      sub: 'The engine needs one more input before it can place strikes.' }
    : blockers.length ? { word: blockers.length > 1 ? `Blocked · ${blockers.length} issues` : 'Blocked', tone: 'bad' }
    : missingInputs ? { word: 'Waiting on sizing', tone: 'warn' }
    // A setup can score well and still lose money at the price on the ticket. EV
    // after commission is the last word on whether to enter at this fill.
    : !(r.ev > 0) ? { word: 'Pass at this price', tone: 'pass' }
    // Minimum score (Dec 2026, accepted suggestion "edge"): a SETUP score under 75 is a
    // pass. Measured on the setup score, before pricing — the scale the evidence was on
    // (scans and unpriced tickets); the priced composite rarely reaches 75 (1 in 132
    // settled), so a floor on it passed nearly every priced ticket. The price is judged
    // by EV after commission just above. Retires "Take it smaller, or pass".
    // 0DTE's floor: a 45DTE ticket passes only under the engine's own "No setup" line.
    : edgePassVerdict(r.setupScore, is0 ? '0DTE' : '45DTE') || { word: 'Take the trade', tone: 'grade' };
  const vTone = verdict.tone === 'pass'
    ? { color: 'var(--c-e3833c)', bg: 'linear-gradient(180deg,var(--c-24160c) 0%,var(--c-170f0a) 100%)', border: 'var(--c-9a4f1c)' }
    : verdict.tone === 'bad'
    ? { color: 'var(--c-f85149)', bg: 'linear-gradient(180deg,var(--c-2a1012) 0%,var(--c-1b0d0f) 100%)', border: 'var(--c-da3633)' }
    : verdict.tone === 'warn'
      ? { color: 'var(--c-d29922)', bg: 'linear-gradient(180deg,var(--c-1f1a0d) 0%,var(--c-16130b) 100%)', border: 'var(--c-9e6a03)' }
      : { color: dcColor, bg: `linear-gradient(180deg,${dcBg} 0%,var(--c-0d1117) 140%)`, border: dcBorder };

  // ── Shadow verdicts (Oct 2026) ──
  // Every verdict this ticket settles on — taken, skipped, passed or blocked — is kept
  // and later settled against the close, so the gates can be judged by what they
  // stopped. Recorded once the ticket has sat unchanged for 20 s (a verdict looked at,
  // not one passed through while typing); one row per session, strikes and expiry.
  const ovrKey = `${bag}|${(r.legs || []).map(l => l.strike).join('/')}`;
  const overrides = ovr.key === ovrKey ? ovr.list : [];
  const noteOverride = o => setOvr(p => ({ key: ovrKey, list: addOverride(p.key === ovrKey ? p.list : [], o) }));
  function shadowPayload(extra = {}) {
    if (hasBlocker || isTimeSpread || !r.legs || !r.legs.length) return null;
    const legs = shadowLegs(r.legs);
    const price = fv(secBag, 'price');
    if (!legs.length || !(price > 0)) return null;
    // The session the ticket was BUILT for, not the one it happens to be saved in.
    // Press Save after 16:00 on a Monday and tradingSession() rolls to Tuesday: the
    // row then claims a Tuesday session and a Tuesday expiry for a trade that was
    // searched at 11:35 Monday and would have closed at 15:45 Monday, so settlement
    // reads the wrong day's close and scores a trade that never existed. The print
    // summary already dates itself this way; capture did not. (Oct 2026.)
    const ses = ticketSession({ loggedAt, createdAt, pricedAt: dataFresh && (dataFresh.pulledAt || dataFresh.asOf) });
    const expiry = is0 ? ses.yyyymmdd : (singleExp || deriveExpiryYYYYMMDD());
    const typed = signedNet(ticketNet, cashType);
    // Half the combo spread (step 3): the live combo quote when greeks were fetched,
    // otherwise a per-leg estimate. A model-priced entry pays it on the way in; a
    // managed exit pays it again on the way out.
    const cb = parseFloat(secBag.comboBid), ca = parseFloat(secBag.comboAsk);
    const halfSpread = Number.isFinite(cb) && Number.isFinite(ca) && ca >= cb ? Math.round((ca - cb) / 2 * 100) / 100
      : defaultHalfSpread(legs, secBag.underlying, price);
    const fair = is0 ? fairNet0(legs, price, r.emRemaining || (r.pMaxLossBasis && r.pMaxLossBasis.sigma) || 0)
      : fairNet45(legs, price, fv(i45, 'iv'), fv(i45, 'dte') || 45, i45.underlying);
    const entryNet = Number.isFinite(typed) && typed !== 0 ? typed
      : fair != null ? Math.round((fair - halfSpread) * 100) / 100 : null;
    const strategy = effectiveStrat || r.legStrat || '';
    const v = {
      account: accountConfig?.id || '', engine: is0 ? '0DTE' : '45DTE', sessionDate: ses.dateISO,
      underlying: secBag.underlying, strategy, legs, expiry, spot: price,
      category: categoryOf({ blockers, verdictWord: verdict.word, missingInputs, logged: !!extra.logged }),
      verdict: verdict.word, blockers: blockers.join('; ') || null,
      edgeScore: compositeScore ?? null, ev: r.ev != null ? Math.round(r.ev) : null,
      kellyUsd: r.kellyDollar != null ? Math.round(r.kellyDollar) : null, contracts: Number.isFinite(r.contracts) ? Math.round(r.contracts) : null,
      entryNet: entryNet != null && Number.isFinite(entryNet) ? entryNet : null,
      entrySource: Number.isFinite(typed) && typed !== 0 ? 'ticket' : 'model',
      win: fv(secBag, 'win') || null,
      // Risk, even on an UNSIZED verdict (Dec 2026): max loss is a property of the
      // structure and needs no bankroll, so a verdict the engine could not size is
      // still comparable in R. Without it the only ranking left is dollars per
      // contract, where one SPX contract buries every ETF.
      risk: fv(secBag, 'risk') || maxLossPerCt(legs, entryNet) || null,
      pop: fv(secBag, 'pop') || null,
      entryHalfSpread: halfSpread,
      pMaxLoss: r.pMaxLoss != null ? +r.pMaxLoss.toFixed(4) : null,
      // The FULL-DAY figure (Dec 2026): the gate now reads the cost over the hours left,
      // but the learning loop's rulers scale move_cost themselves, so it stays full-day.
      moveCost: r.greeks && Number.isFinite(r.greeks.gMagDay ?? r.greeks.gMag) && is0 ? +(r.greeks.gMagDay ?? r.greeks.gMag).toFixed(3) : null,
      inputs: is0
        ? { em: fv(i0, 'em'), sdLeft: r.emRemaining || null, emSource: i0.emSource || null, vix: fv(i0, 'vix'), vix1d: fv(i0, 'vix1d'), atr: fv(i0, 'atr'),
            // The hours the VERDICT was computed with — the engine reads this from the
            // ticket, not from the clock. Recording the clock's figure instead stored a
            // horizon the scores were never calculated against.
            hours: fv(i0, 'hours') || null, hoursToBell: ses.hoursToBell ?? null,
            sessionBasis: ses.basis,
            delta: fv(i0, 'delta'), gamma: fv(i0, 'gamma'), theta: fv(i0, 'theta'), regime: r.regime || null, dir: r.dirLabel || null,
            // Strike-distance learning (Oct 2026): the anchors the credit spreads are built on.
            ivxEM: r.ivxEM > 0 ? +r.ivxEM.toFixed(2) : null, em365V1D: r.em365V1D > 0 ? +r.em365V1D.toFixed(2) : null,
            exitTarget: r.exitTarget ? (r.exitTarget.hold ? 'hold' : r.exitTarget.target) : null,
            // Gamma check (Dec 2026): per-leg greeks with their source, TWS's theta
            // convention, the greek consistency and the greek-free real-vs-implied ratio.
            gammaCheck: r.greeks ? gammaCheckOf({ gamma: fv(i0, 'gamma'), theta: fv(i0, 'theta'), atr: fv(i0, 'atr'),
              hoursLeft: ses.hoursToBell ?? fv(i0, 'hours'), sdLeft: r.emRemaining, spot: price, hoursToBell: ses.hoursToBell,
              legRows: legGreeks && legGreeks.bag === '0' ? legGreeks.rows : null }) : null }
        : { iv: fv(i45, 'iv'), ivr: fv(i45, 'ivr'), hv: fv(i45, 'hv'), vix: fv(i45, 'vix'), dte: fv(i45, 'dte'), outlook: i45.outlook || null, regime: r.regime || null, sessionBasis: ses.basis },
      decisionTs: extra.decisionTs || null,
      // Engine version stamps (Nov 2026): the build and the engine rules behind this verdict.
      engineCommit: ENGINE_COMMIT, rulesHash: RULES_HASH,
    };
    // Confidence (Dec 2026): the score the ticket showed, so Calibration can group every
    // verdict by it (scan verdicts get theirs from engine/scanConfidence.js).
    // The setup score (before pricing) beside the composite in edge_score, so the edge
    // floor's suggestion tests tickets on the same scale as scans (Dec 2026).
    v.inputs.setupScore = Number.isFinite(Number(r.setupScore)) ? Number(r.setupScore) : null;
    v.inputs.scoreKind = r.missingSize ? 'setupScore' : 'composite';
    // The five sizing parts and the setup score, so other weightings can be tested.
    v.inputs.edgeParts = edgeParts(r);
    v.inputs.confidence = r.tradeConfidence != null ? { score: r.tradeConfidence, tier: r.confidenceTier || null, basis: 'ticket' } : null;
    // Overrides (Dec 2026): settled with the verdict, so each one is judged by the close.
    const ov = extra.overrides || overrides;
    v.inputs.overrides = ov.length ? ov : null;
    v.sig = shadowSig({ sessionDate: v.sessionDate, engine: v.engine, underlying: v.underlying, strategy, legs, expiry, account: v.account });
    return v;
  }
  const shadowRef = useRef({ key: null, timer: null });
  const shadowNow = shadowPayload();
  const shadowKey = shadowNow ? JSON.stringify([shadowNow.sig, shadowNow.category, shadowNow.verdict, shadowNow.entryNet, shadowNow.ev, overrides.length]) : null;
  // What the verdict record is doing, so the ticket can say so. Three tickets were
  // left open on 12 Oct expecting to be recorded, none were, and the app gave no way
  // to find out why — the auto-capture below swallowed every error and a ticket that
  // did not qualify said nothing at all. (Oct 2026.)
  const [shadowSave, setShadowSave] = useState({ state: 'idle', at: null, msg: '' });
  const shadowWhyNot = whyNoShadow({ hardBlocker: r.hardBlocker, isTimeSpread, legs: r.legs, price: fv(secBag, 'price') });
  async function recordVerdict(manual) {
    const v = shadowPayload({ decisionTs: new Date().toISOString() });
    if (!v) { setShadowSave({ state: 'error', at: Date.now(), msg: shadowWhyNot || 'the ticket is not complete enough to record' }); return false; }
    setShadowSave(s => ({ ...s, state: 'saving' }));
    try {
      await api.recordShadow(v);
      shadowRef.current.key = shadowKey;
      setShadowSave({ state: 'saved', at: Date.now(), msg: manual ? 'saved for review' : 'recorded' });
      return true;
    } catch (e) {
      // NOT swallowed. A verdict that failed to record is the one thing the learning
      // loop cannot recover later, so it is said out loud on the ticket.
      shadowRef.current.key = null;
      setShadowSave({ state: 'error', at: Date.now(), msg: e.message || 'the server did not accept it' });
      return false;
    }
  }
  useEffect(() => {
    const st = shadowRef.current;
    if (st.timer) { clearTimeout(st.timer); st.timer = null; }
    if (!shadowKey || shadowKey === st.key || !api.recordShadow) return;
    st.timer = setTimeout(() => { recordVerdict(false); }, 20000);
    return () => { if (st.timer) { clearTimeout(st.timer); st.timer = null; } };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shadowKey]);

  // Needs you: only things a person has to act on, each carrying its own control.
  const session = tradingSession();
  const sessionOpen = session.phase === 'open' || session.phase === 'closing hour';
  const feedMissing = (feed && Array.isArray(feed.missing)) ? feed.missing.filter(k => !isHeld(k)) : [];
  const heldConflicts = heldKeys.map(x => x.slice(bag.length + 1)).filter(k => {
    const fed = feedValOf(k);
    if (fed === undefined || fed === null || fed === '') return false;
    const a = parseFloat(fed), b = parseFloat(secBag[k]);
    return isFinite(a) && isFinite(b) ? Math.abs(a - b) > 1e-9 : String(fed) !== String(secBag[k]);
  });
  const greeksAgeMin = greeksFresh && greeksFresh.asOf
    ? Math.max(0, Math.round((tick - new Date(greeksFresh.asOf).getTime()) / 60000)) : null;
  const splitMsg = s => {
    const k = String(s).indexOf(' — ');
    return k > 0 ? [s.slice(0, k), s.slice(k + 3)] : [s, ''];
  };
  const autoFillAct = { label: 'Pull from TWS', onClick: handleAutoFill, busy: autoFilling, busyLabel: 'Pulling…', primary: true };
  const openInputsAct = { label: 'Open inputs', onClick: () => setDrawerTab('inputs') };
  // Live price from the Needs-you queue (Nov 2026): the one button that fills Net, Win,
  // Risk and POP (and fetches the greeks with them), so a ticket is priced without
  // opening Inputs.
  const priceAct = { label: '⚡ Price from TWS', onClick: () => handleFetchGreeks(), busy: fetchingGreeks, busyLabel: 'Pricing…', primary: true, testid: 'need-price' };
  const canPrice = !!(r && r.legs && r.legs.length);
  const needs = [];
  // A market-condition blocker (backwardation) can't be pulled away: say so, and offer
  // the defined-risk structures the engine rates instead of "Pull from TWS" (20 Nov 2026).
  const isBackw = hasBlocker && /^Backwardation/.test(r.hardBlocker);
  const BACKW_NO = ['Calendar spread', 'Diagonal spread', 'Short strangle', 'Short put', 'Jade lizard', 'Ratio spread'];
  const backwActs = () => (r.ratings || [])
    .filter(x => !BACKW_NO.includes(x.name) && x.rating !== 'POOR' && x.name !== effectiveStrat)
    .slice(0, 2).map(x => ({ label: `Switch to ${x.name}`, onClick: () => switchStructure(x.name), primary: true }));
  if (isBackw) {
    const [bt] = splitMsg(r.hardBlocker);
    needs.push({ key: 'hard', tone: 'bad', title: r.hardBlocker,
      detail: `${bt} is a market reading — the front month's IV is above the back month's — so pulling again won't clear it. Defined-risk spreads still trade, at half Kelly; naked premium and calendars wait for the curve to normalise.`,
      actions: backwActs() });
  } else if (hasBlocker) needs.push({ key: 'hard', tone: 'bad', title: r.hardBlocker, actions: [autoFillAct, openInputsAct] });
  // Short gamma costing more than the decay pays (Oct 2026): say what it means, what
  // does and does not help, and offer the long-gamma structures the engine rates.
  const gf = is0 ? r.gammaFix : null;
  const gammaActs = () => {
    const lg = (r.ratings || []).filter(x => ['Bull call spread', 'Bear put spread', 'Long Condor - Reversed'].includes(x.name)
      && x.rating !== 'POOR' && x.name !== effectiveStrat).slice(0, 2);
    return [
      ...lg.map(x => ({ label: `Switch to ${x.name}`, onClick: () => switchStructure(x.name), primary: true })),
      { label: 'Fetch greeks again', onClick: handleFetchGreeks, busy: fetchingGreeks, busyLabel: 'Fetching…' },
    ];
  };
  blockers.forEach((b, i) => {
    if (gf && gf.blocked && /^Gamma risk too high/.test(b)) {
      needs.push({ key: 'gamma', tone: 'bad', title: 'Gamma risk too high — ' + gf.headline.charAt(0).toLowerCase() + gf.headline.slice(1),
        detail: gf.why, fix: gf, actions: gammaActs() });
      return;
    }
    const [title, detail] = splitMsg(b);
    const isNet = /net (credit|debit)/i.test(b);
    needs.push({ key: 'blk' + i, tone: 'bad', title, detail,
      net: isNet, actions: isNet && canPrice ? [priceAct, openInputsAct] : [openInputsAct] });
  });
  if (gf && !gf.blocked) needs.push({ key: 'gamma', tone: 'warn', title: gf.headline, detail: gf.why, fix: gf, actions: gammaActs() });
  // The ticket's price has drifted away from live (Dec 2026): strikes are placed for a
  // price that is gone. SPX 7370/7415 was built at 7382.77 from the 10:36 scan and still
  // on screen at 15:24 with SPX 7411 — the long 41 in the money, the debit unfillable.
  const undLive = is0 && undQuote && !quoteStale(undQuote) ? (undQuote.mark ?? undQuote.last) : null;
  const drift = is0 ? tickerDrift({ ticketPx: parseFloat(i0.price), livePx: undLive, emRem: r.emRemaining }) : null;
  if (drift) needs.push({ key: 'drift', tone: 'warn', title: drift.title, detail: drift.detail,
    actions: [{ label: 'Use live price and rebuild strikes', primary: true, onClick: () => { set0('price', String(+undLive.toFixed(2))); resetStrikes(); } }] });
  if (missingInputs && !hasBlocker) needs.push({ key: 'size', tone: 'warn', sizing: true,
    title: canPrice ? 'Price it from TWS — or enter sizing from your broker preview' : 'Enter sizing from your broker preview',
    detail: canPrice ? 'One press fills Net (the mid), Win, Risk and POP, and fetches the greeks. Edge score, EV and Kelly size wait on them.'
      : 'Edge score, EV and Kelly size wait on win, risk and POP.',
    actions: canPrice ? [priceAct] : [] });
  // A delayed feed is not "the last close" (Nov 2026): on a login without real-time
  // index data every pull comes back ~15 min late, and the old wording asked for a
  // pull that could never clear it.
  const fedDelayed = dataFresh && /delayed/.test(dataFresh.dataType || '');
  if (dataFresh && !dataFresh.isLive && sessionOpen) needs.push({ key: 'close', tone: 'warn',
    title: fedDelayed ? `${secBag.underlying || 'The index'} price is delayed ~15 min` : 'Market data is from the last close',
    detail: fedDelayed
      ? 'TWS has no real-time feed for it on this login (the option quotes are real-time). Pull again: during the session the bridge prices it from today’s at-the-money call and put instead. To fix it at the source, add the index data subscription in IBKR and share it with the paper account.'
      : 'The session is open — pull live prices before deciding.', actions: [autoFillAct] });
  if (feedMissing.length) needs.push({ key: 'feed', tone: 'warn',
    title: `${feedMissing.length} value${feedMissing.length > 1 ? 's' : ''} didn’t come back from the last pull`,
    detail: feedMissing.join(', ') + ' — still showing the previous number.', actions: [autoFillAct, openInputsAct] });
  if (heldConflicts.length) needs.push({ key: 'held', tone: 'info',
    title: `You typed ${heldConflicts.length === 1 ? 'a value' : heldConflicts.length + ' values'} the feed disagrees with`,
    detail: heldConflicts.map(k => `${k} ${secBag[k]} (feed ${feedValOf(k)})`).join(' · '),
    actions: [{ label: 'Use feed values', onClick: releaseHolds }, openInputsAct] });
  const sizeRow = needs.some(n => n.key === 'size');   // its Price button fetches the greeks too
  if (!hasBlocker && !sizeRow && r.legs.length > 0 && r.pMaxLoss == null) needs.push({ key: 'greeks', tone: 'warn',
    title: 'No greeks for these strikes yet',
    detail: 'Max-loss chance and the greeks gauges need them.',
    actions: [{ label: 'Fetch greeks', onClick: handleFetchGreeks, busy: fetchingGreeks, busyLabel: 'Fetching…', primary: true }] });
  else if (is0 && sessionOpen && greeksAgeMin != null && greeksAgeMin >= 10) needs.push({ key: 'greeksAge', tone: 'warn',
    title: `Greeks are ${greeksAgeMin} minutes old`,
    detail: 'Max-loss chance is still using the earlier wing deltas.',
    actions: [{ label: 'Refresh greeks', onClick: handleFetchGreeks, busy: fetchingGreeks, busyLabel: 'Fetching…', primary: true }] });

  // The live strip sits at the top of Needs you once a price is in (or the strikes moved
  // since); before that, the Sizing / net rows carry the Price button. With sizing typed
  // by hand and no blocker, a compact strip still offers the button.
  const liveStale = !!(livePx && livePx.bag === bag && !liveOn);
  const priceRow = needs.some(n => n.key === 'size' || (n.net && n.actions && n.actions.includes(priceAct)));
  const showLiveTop = r.decision !== 'Error' && canPrice && !hasBlocker && (liveOn || liveStale || !priceRow);

  // Keep the row you are typing in until you leave it, shown as done.
  needs.forEach(n => { lastNeedsRef.current[n.key] = n; });
  if (needsFocus && !needs.some(n => n.key === needsFocus) && lastNeedsRef.current[needsFocus]) {
    needs.push({ ...lastNeedsRef.current[needsFocus], resolved: true, actions: [] });
  }

  // Commission for the execution row: the trade as sized, round trip.
  const commUnitsNow = unitsFromLegs(r.legs);
  const commQtyNow = missingInputs ? 1 : Math.max(1, r.contracts || 1);
  const commTotalNow = roundTripCommission(commUnitsNow, commQtyNow, commRateAcct);
  // What "Stage in TWS" sends as the combo's legs (Nov 2026): signed per-lot qty, right,
  // strike and a LISTED expiry (0DTE: today's session; 45DTE: the chain's). Same strike
  // and right listed twice (a fly's body) merge into one leg — IB rejects duplicates.
  const stageInfo = (() => {
    const legs = (r && r.legs) || [];
    const und = String(secBag.underlying || '').toUpperCase();
    const byKey = new Map();
    for (const l of legs) {
      const lb = String(l.label || '').toLowerCase();
      const right = lb.includes('put') ? 'P' : 'C';
      const expiry = legExpiryOf(l) || (is0 ? tradingSession().yyyymmdd : null);
      const k = `${expiry}|${Number(l.strike)}|${right}`;
      const q = (/short|sell/.test(lb) ? -1 : 1) * legQty(l);
      const prev = byKey.get(k);
      byKey.set(k, prev ? { ...prev, qty: prev.qty + q } : { strike: Number(l.strike), right, qty: q, expiry });
    }
    const out = [...byKey.values()].filter(l => l.qty !== 0);
    const ref = `SB ${und} ${out.map(l => l.strike).sort((a, b) => a - b).join('/')}`.slice(0, 40);
    if (out.length < 2) return { why: 'Staging takes a 2–4 leg combo — key this one by hand.', ref };
    if (out.length > 4) return { why: 'TWS combos here take up to 4 legs — key this one by hand.', ref };
    if (out.some(l => !l.expiry)) return { why: 'No listed expiry yet — once the bridge loads the chain, staging turns on.', ref };
    return { legs: out, ref };
  })();
  const inLegWatch = (stageInfo.legs || []).map(l => ({ underlying: String(secBag.underlying || '').toUpperCase(), expiry: l.expiry, strike: l.strike, right: l.right }));
  const inLegKeys = useLegKeys(inLegWatch);
  // Where the ticket's own numbers came from: the net, Win, Risk and POP are TWS when the
  // live price wrote them and they are still in place, a target when the engine suggested
  // the net, typed otherwise.
  const liveWritten = (liveOn && liveRef.current && liveRef.current[bag] && liveRef.current[bag].written) || {};
  // Only a value you typed yourself says "typed"; one with no known origin (an older tab) shows no tag.
  const srcOf = k => {
    const v = secBag[k];
    if (v === '' || v == null) return null;
    if (liveWritten[k] != null && String(liveWritten[k]) === String(v)) return sourceTag('tws', livePx && livePx.asOf);
    if (k === 'netCreditDebit' && netIsTarget) return sourceTag('target');
    if (!is0 && secBag[k + 'Source'] === 'model') return sourceTag('model');
    const rec = sizeSrc[bag + ':' + k];
    if (rec && rec.v === String(v)) return sourceTag(rec.kind, rec.at);
    if (!is0 && secBag[k + 'Source'] === 'live') return sourceTag('tws');
    return null;
  };
  // Record what the last TWS fetch wrote, so the tag survives a reload.
  useEffect(() => {
    if (!livePx) return;
    const w = (liveRef.current[livePx.bag] || {}).written || {};
    Object.keys(w).forEach(k => { if (w[k] != null) noteSrc(livePx.bag, k, 'tws', w[k], livePx.asOf); });
  }, [livePx]);   // eslint-disable-line react-hooks/exhaustive-deps
  // "Net credit 1.85 → 1.92 from TWS": say it when the live price replaces the net.
  const prevNetRef = useRef(secBag.netCreditDebit);
  useEffect(() => {
    const prev = prevNetRef.current, cur = secBag.netCreditDebit;
    prevNetRef.current = cur;
    if (!visionOn || prev === cur || prev === '' || prev == null || cur === '' || cur == null) return;
    if (liveWritten.netCreditDebit != null && String(liveWritten.netCreditDebit) === String(cur)) {
      notify(`${cashType === 'debit' ? 'Net debit' : 'Net credit'} ${Math.abs(parseFloat(prev)).toFixed(2)} → ${Math.abs(parseFloat(cur)).toFixed(2)} from TWS`, 'success');
    }
  }, [secBag.netCreditDebit]);   // eslint-disable-line react-hooks/exhaustive-deps


  // Log gate. A blocker no longer leaves a green button under a red banner: it
  // turns the button into the reason, with a deliberate "Log anyway" for the cases
  // where the trader knows better (paper, legging in, a data glitch).
  // No account picked (Dec 2026): the header defaults to "All accounts", and a trade
  // has to be written to one. The button used to stay green and only raise a toast,
  // which read as a broken button in the entry window; now it says so itself.
  const logGate = !accountConfig?.id
      ? { ok: false, tone: 'warn', pick: true, label: 'Pick an account first', why: 'A trade is logged to one account — choose it here or in the header' }
    : bannerGrade === 'weak' && !blockers.length
      ? { ok: false, tone: 'muted', label: 'Weak setup — not logged', why: 'Composite below 35' }
    : missingInputs ? { ok: false, tone: 'muted', label: 'Log trade · enter sizing first', why: 'Win, risk and POP are blank' }
    : blockers.length ? { ok: false, tone: 'bad', anyway: true,
        label: `Blocked · ${blockers.length} issue${blockers.length > 1 ? 's' : ''}`, why: blockers.join('\n') }
    : { ok: true };

  // ── Your inputs (Oct 2026) ── Everything the Bridge does NOT supply, on the
  // evidence line where it can be seen without opening anything: the sizing you
  // type from the broker preview, values you typed over the feed, fields the last
  // pull didn't return, and greeks. Red = required and blank. Click jumps to it.
  const FIELD_LABEL = { netCreditDebit: cashType === 'debit' ? 'Net debit' : 'Net credit', win: 'Win $', risk: 'Risk $',
    pop: 'POP %', iv: 'IV %', ivr: 'IV rank', price: 'Price', high: 'Day high', low: 'Day low', vwap5: 'VWAP',
    vwap5_30: 'VWAP −30m', vwapRoll30: 'VWAP last 30m', vwapRoll30Prior: 'VWAP prior 30m', vwapAccept: 'VWAP accept',
    em: 'EM', atr: 'ATR 1d', atr5: 'ATR 5m', atr2h: 'ATR 2h', vix: 'VIX', vix1d: 'VIX1D', esOvernightHigh: 'ES o/n high',
    esOvernightLow: 'ES o/n low', esClose: 'ES close', priorDayClose: 'Prior close', cashOpen: 'Cash open', esEM: 'ES EM', skew: 'Skew' };
  const fieldSection = k => ['win', 'risk', 'pop', 'netCreditDebit', 'comboBid', 'comboAsk'].includes(k) ? 'sizing'
    : /^es|priorDayClose|cashOpen/.test(k) ? 'es'
    : ['theta', 'delta', 'gamma', 'gamStrike', 'lowerWingDelta', 'upperWingDelta', 'vega'].includes(k) ? 'greeks'
    : (!is0 && ['iv', 'ivr', 'hv', 'ivFront', 'ivBack', 'skew', 'termBias'].includes(k)) ? 'vol' : 'market';
  function openField(k) {
    setDrawerTab('inputs');
    expandSection(fieldSection(k));
    setTimeout(() => {
      const el = panelRef.current && panelRef.current.querySelector(`[data-field="${k}"]`);
      if (el) { el.scrollIntoView({ block: 'center', behavior: 'smooth' }); el.focus({ preventScroll: true }); }
    }, 60);
  }
  const blankOf = k => { const v = secBag[k]; return v === '' || v == null || !(parseFloat(v) !== 0 && isFinite(parseFloat(v))); };
  const inputChips = [];
  if (!is0 && blankOf('iv')) inputChips.push({ k: 'iv', state: 'missing', text: 'IV % — enter' });
  ['netCreditDebit', 'win', 'risk', 'pop'].forEach(k => {
    const lab = FIELD_LABEL[k];
    if (blankOf(k)) inputChips.push({ k, state: 'missing', text: `${lab} — enter` });
    else if (k === 'netCreditDebit' && netIsTarget) inputChips.push({ k, state: 'target', text: `${lab} ${Math.abs(parseFloat(secBag[k])).toFixed(2)} · target, use your fill` });
    else inputChips.push({ k, state: 'typed', text: `${lab} ${k === 'netCreditDebit' ? Math.abs(parseFloat(secBag[k])).toFixed(2) : secBag[k]}` });
  });
  heldKeys.map(x => x.slice(bag.length + 1)).forEach(k => {
    const fed = feedValOf(k);
    inputChips.push({ k, state: 'override', text: `${FIELD_LABEL[k] || k} ${secBag[k]} ✎${fed !== undefined && String(fed) !== String(secBag[k]) ? ` · feed ${fed}` : ''}` });
  });
  feedMissing.forEach(k => inputChips.push({ k, state: 'nofeed', text: `${FIELD_LABEL[k] || k} · not from Bridge` }));
  if (!r.hardBlocker && r.legs.length > 0 && r.pMaxLoss == null) inputChips.push({ k: 'lowerWingDelta', state: 'missing', text: 'Greeks — fetch' });
  else if (greeksAgeMin != null && greeksAgeMin >= 10 && sessionOpen) inputChips.push({ k: 'lowerWingDelta', state: 'nofeed', text: `Greeks ${greeksAgeMin}m old` });
  const nMissing = inputChips.filter(c => c.state === 'missing').length;

  // Evidence drawer tabs: a status dot each, so you know which one is worth opening.
  const pmlNow = r.pMaxLoss;
  const fvs = r.fairValueScore;
  const inputsDot = (secMissing.market || secMissing.sizing || secMissing.vol || nMissing) ? 'var(--c-f85149)'
    : (heldKeys.length || feedMissing.length) ? 'var(--c-d29922)'
    : (dataFresh && dataFresh.isLive) ? 'var(--c-3fb950)' : 'var(--c-8b949e)';
  const drawerTabs = [
    { id: 'inputs', label: 'Inputs', dot: inputsDot,
      meta: nMissing ? `${nMissing} to enter` : heldKeys.length ? `${heldKeys.length} typed` : dataFresh ? (dataFresh.isLive ? 'live' : /delayed/.test(dataFresh.dataType || '') ? 'delayed' : 'last close') : '' },
    { id: 'setup', label: 'Setup quality', dot: sClr, meta: String(r.setupScore ?? '') },
    { id: 'structures', label: 'Structures', dot: 'var(--c-58a6ff)', meta: String((r.ratings || []).length || '') },
    { id: 'sizing', label: 'Sizing & price', dot: missingInputs ? 'var(--c-484f58)' : r.ev > 0 ? 'var(--c-3fb950)' : 'var(--c-f85149)',
      meta: missingInputs ? 'needs sizing' : `EV $${Math.round(r.ev || 0)}` },
    { id: 'greeks', label: 'Greeks & tail', dot: pmlNow == null ? 'var(--c-484f58)' : pmlNow <= 0.15 ? 'var(--c-3fb950)' : pmlNow <= 0.30 ? 'var(--c-d29922)' : 'var(--c-f85149)',
      meta: pmlNow == null ? 'none yet' : `${(pmlNow * 100).toFixed(1)}% max-loss chance` },
    { id: 'timing', label: 'Payoff & timing', dot: 'var(--c-58a6ff)', meta: '' },
    { id: 'regime', label: 'Regime & signals', dot: 'var(--c-58a6ff)', meta: r.regime || '' },
    ...(is0 && fvs !== undefined ? [{ id: 'value', label: 'Fair value', meta: String(fvs),
      dot: fvs >= 70 ? 'var(--c-3fb950)' : fvs >= 50 ? 'var(--c-d29922)' : 'var(--c-f85149)' }] : [])
  ];

  // 0DTE long flies: the tastylive "% of max profit" targets are offered alongside the
  // app's % on entry. Ticket target and tastylive lines in $ per contract for the chart.
  const flyTastyOk = is0 && /^(Standard|Asymmetric|Broken wing) butterfly$/.test(effectiveStrat || '');
  const flyTargets = (() => {
    if (!is0 || !r.payoff || !(r.payoff.maxProfit > 0)) return [];
    const ncdS = signedNet(ticketNet, cashType);
    const rule = exitRuleFor('0DTE', effectiveStrat);
    const useMax = flyTastyOk && tastyFly;
    const pct = exitPlan && exitPlan.rows && exitPlan.rows.length ? Number(exitPlan.rows[0].pct) || 0 : (useMax ? 25 : rule.target);
    const out = [];
    const tick = useMax || rule.basis === 'max' ? r.payoff.maxProfit * pct / 100
      : (isFinite(ncdS) ? Math.abs(ncdS) * 100 * pct / 100 : null);
    if (tick > 0) out.push({ pnl: tick, label: `ticket +${pct}%${useMax || rule.basis === 'max' ? ' of max' : ' on entry'}`, color: 'var(--c-3fb950)' });
    if (flyTastyOk && tastyFly) [25, 50].forEach(p => {
      const v = r.payoff.maxProfit * p / 100;
      if (!out.some(o => Math.abs(o.pnl - v) < 1)) out.push({ pnl: v, label: `${p}% of max`, color: 'var(--c-58a6ff)' });
    });
    return out;
  })();

  // ── Payoff at any date (45DTE, Oct 2026) ──
  // Every leg valued with Black-Scholes at its own expiry and IV, so the curve
  // exists for calendars and diagonals and for any day up to expiry — the 21-DTE
  // hard close above all. IV per leg: the leg's own model IV from Fetch Greeks
  // (matched by strike, right and, for time spreads, expiry); else for a time
  // spread's far leg the vol surface interpolated to its DTE; else the ticket IV.
  const payCurve = (() => {
    if (is0 || !Array.isArray(r.legs) || !r.legs.length) return null;
    const spot = fv(i45, 'price'), baseIV = fv(i45, 'iv');
    if (!(spot > 0) || !(baseIV > 0)) return null;
    const tradeDte = parseInt(i45.dte, 10) || 45;
    const dteOf = l => { const e = legExpiryOf(l); return e ? dteBetween(todayYmd, e) : tradeDte; };
    const rows = legGreeks && legGreeks.bag === '45' && Array.isArray(legGreeks.rows) ? legGreeks.rows : [];
    const ivOf = l => {
      const e = legExpiryOf(l);
      const right = String(l.label || '').toLowerCase().includes('put') ? 'P' : 'C';
      const row = rows.find(x => x.strike === Number(l.strike) && x.right === right && (isTimeSpread ? x.expiry === e : true));
      if (row && row.iv > 0) return row.iv;
      if (isTimeSpread && e) {
        const dd = dteBetween(todayYmd, e);
        const vmE = volMeta && volMeta.expiries;
        return ivAtDte(dd, tradeDte, baseIV, vmE && vmE.backDte, fv(i45, 'ivBack'));
      }
      return null;
    };
    const divYield = divYieldOf(i45.underlying);
    const cl = curveLegs(r.legs, { dteOf, ivOf, baseIV, divYield });
    if (!cl) return null;
    const { net, source } = entryNet(cl, spot, ticketNet, cashType);
    if (net == null) return null;
    const [lo, hi] = priceRange(cl, spot, baseIV);
    const nd = nearDteOf(cl);
    // ATM IV to the near expiry for P(profit): the near leg's own IV, else the ticket IV.
    const nearLeg = cl.find(l => l.dte === nd);
    const sigmaNear = nearLeg ? nearLeg.iv : baseIV / 100;
    const atExpiry = curveAt(cl, { net, lo, hi, days: nd });
    // The strategy's profit target in $ per contract (EXIT_RULES): % of the debit for
    // a calendar, % of max profit (at expiry / near expiry) for everything else.
    const rule = exitRuleFor('45DTE', effectiveStrat);
    const closeDte = (rule.closeOptions && tsClose && rule.closeOptions.includes(tsClose)) ? tsClose : rule.closeDte;
    const tgtBase = rule.basis === 'entry' ? Math.abs(net) * 100 : atExpiry.maxProfit;
    const target = tgtBase > 0 ? { dollars: tgtBase * rule.target / 100,
      label: `${rule.target}% of ${rule.basis === 'entry' ? 'the debit' : 'max profit'}` } : null;
    return { cl: withLegIdx(cl, r.legs), net, netSource: source, spot, lo, hi, nearDte: nd, closeDay: closeDayOf(cl, closeDte), closeDte,
      closeOptions: rule.closeOptions || null, closeLeg: rule.closeLeg || '',
      sigmaNear, divYield, target, atExpiry, popExpiry: probProfit(atExpiry, spot, sigmaNear, nd) };
  })();
  // ── The same chart for 0DTE (Nov 2026) ──
  // Every leg valued at the time left to the 16:00 bell, at VIX1D (VIX if VIX1D is not
  // in), so the chart shows P&L at the 0DTE time exit as well as at expiry — on the
  // day a 0DTE trade is closed before the bell, so expiry is not what it realises.
  const payCurve0 = (() => {
    if (!is0 || !r.payoff || !Array.isArray(r.payoff.legs) || !r.payoff.legs.length) return null;
    const spot = fv(i0, 'price'), ivPct = fv(i0, 'vix1d') || fv(i0, 'vix');
    if (!(spot > 0) || !(ivPct > 0)) return null;
    const ses = tradingSession();
    const bellH = Math.max(0.05, ses.hoursToBell || 6.5);
    const T = bellH * INTRADAY_DAYS_PER_HOUR;   // trading time, in the chart's day units
    const divYield = divYieldOf(i0.underlying);
    const cl = r.payoff.legs.filter(l => isFinite(l.strike)).map(l => ({
      strike: +l.strike, right: l.type === 'put' ? 'P' : 'C', sign: l.side === 'sell' ? -1 : 1,
      qty: l.qty || 1, dte: T, iv: ivPct / 100, r: RATE, q: divYield, label: '' }));
    if (!cl.length) return null;
    const { net, source } = entryNet(cl, spot, ticketNet, cashType);
    if (net == null) return null;
    const ex = exitWhen0();
    const exitH = ex && ex.hours != null && !ses.isNextSession ? ex.hours : Math.max(0, bellH - 1);
    const closeEt = (ex && ex.closeEt) || exit0(i0.underlying).exitEt;
    const lo = isFinite(r.payoff.plotMin) ? r.payoff.plotMin : spot * 0.98;
    const hi = isFinite(r.payoff.plotMax) ? r.payoff.plotMax : spot * 1.02;
    return { cl: withLegIdx(cl, r.legs), net, netSource: source, spot, lo, hi, nearDte: T, closeDay: Math.min(T, exitH * INTRADAY_DAYS_PER_HOUR), closeEt,
      sigmaNear: ivPct / 100, divYield };
  })();
  // Sizing suggestions for 45DTE come from the expiry curve (near expiry for a time
  // spread) — the engine's capture fractions already model the 21-DTE exit, so
  // feeding it the at-close numbers would discount the trade twice. Only offered
  // once the ticket carries a real fill; a model-priced curve is a picture, not a fill.
  // Legs for anything that prices the STRUCTURE rather than the ticket — the spread
  // profile today. The two engines describe their legs differently: 0DTE returns
  // payoff.legs ({type, side, qty}) while 45DTE builds payCurve.cl ({right, sign,
  // qty}). Gating on payoff.legs alone meant the spread profile could never appear
  // on a 45DTE ticket, which is the engine it was asked for. (Oct 2026.)
  const structureLegs = (() => {
    if (is0 && r.payoff && Array.isArray(r.payoff.legs) && r.payoff.legs.length >= 2) {
      return r.payoff.legs.map(l => ({
        strike: l.strike, right: l.type === 'put' ? 'P' : 'C',
        ratio: (l.side === 'sell' ? -1 : 1) * (l.qty || 1),
      }));
    }
    if (!is0 && payCurve && Array.isArray(payCurve.cl) && payCurve.cl.length >= 2) {
      // A calendar's legs sit in different expiries, so there is no single chain to
      // measure and the profile would silently price the wrong contract.
      if (isTimeSpread) return null;
      return payCurve.cl.map(l => ({
        strike: l.strike, right: l.right, ratio: (l.sign || 1) * (l.qty || 1),
      }));
    }
    return null;
  })();
  // The expiry those legs actually trade in: the listed one the ticket resolved to,
  // not a date computed from the DTE input, which can miss the real chain by a day.
  const structureExpiry = (!is0 && singleExp) ? String(singleExp).replace(/-/g, '')
    : deriveExpiryYYYYMMDD();

  const pay45 = payCurve && payCurve.netSource === 'ticket' ? payCurve.atExpiry : null;
  const sizingPay = r.payoff || pay45;

  // ── The managed trade, simulated (Oct 2026) ──
  // 1,000 price paths at the near leg's IV; each closes at the profit target the
  // first day it is reached, else at the planned close. Gives POP for trades TWS
  // shows none for (calendars, diagonals), and avg win / avg loss that already
  // reflect the exit rules. Memoised on its inputs — ~50 ms a run.
  const simKey = payCurve ? JSON.stringify([
    payCurve.cl.map(l => [l.strike, l.right, l.sign, l.qty, l.dte, +l.iv.toFixed(4)]),
    +payCurve.net.toFixed(4), payCurve.spot, +payCurve.sigmaNear.toFixed(4), payCurve.closeDay,
    payCurve.target ? Math.round(payCurve.target.dollars) : null]) : '';
  const exitSim = useMemo(() => (payCurve && payCurve.closeDay >= 1)
    ? simulateExit(payCurve.cl, { net: payCurve.net, spot: payCurve.spot, sigma: payCurve.sigmaNear,
        mu: RATE - payCurve.divYield, closeDay: payCurve.closeDay,
        target: payCurve.target ? payCurve.target.dollars : Infinity })
    : null,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [simKey]);
  useEffect(() => {
    if (is0) return;
    // Engine model for time spreads only; every other 45DTE structure keeps its
    // capture-fraction EV (and the capture tracker).
    const want = isTimeSpread && exitSim ? { key: simKey, pop: exitSim.pop, avgWin: exitSim.avgWin, avgLoss: exitSim.avgLoss,
      pTarget: exitSim.pTarget, ev: exitSim.ev, paths: exitSim.paths, closeDte: payCurve ? payCurve.closeDte : null,
      netSource: payCurve ? payCurve.netSource : '' } : null;
    setCurveModel(prev => (prev && want && prev.key === want.key) || (!prev && !want) ? prev : want);
    // POP: fill a blank (or model-filled) POP from the simulation, any structure.
    // Type TWS's POP to override; clearing the field brings the model back.
    if (exitSim && (i45.pop === '' || i45.popSource === 'model')) {
      const p = String(Math.round(exitSim.pop * 100));
      if (i45.pop !== p) setI45(prev => ({ ...prev, pop: p, popSource: 'model' }));
      noteSrc('45', 'pop', 'model', p);
    }
    // Win and Risk for time spreads (TWS gives neither for two expiries). Win = the
    // peak of the near-expiry curve; Risk = the most the curve can lose at the near
    // expiry over a wide price range — the debit for a calendar, debit + strike gap
    // for a diagonal whose long leg is the further one out. Model-filled when blank;
    // typing either replaces it.
    if (isTimeSpread && payCurve) {
      const winM = String(Math.round(payCurve.atExpiry.maxProfit));
      const wide = curveAt(payCurve.cl, { net: payCurve.net, lo: payCurve.spot * 0.5, hi: payCurve.spot * 1.6, days: payCurve.nearDte, n: 240 });
      const riskM = String(Math.round(Math.max(Math.abs(payCurve.net) * 100, -wide.maxLoss)));
      const patch = {};
      if ((i45.win === '' || i45.winSource === 'model') && payCurve.atExpiry.maxProfit > 0 && i45.win !== winM) Object.assign(patch, { win: winM, winSource: 'model' });
      if ((i45.risk === '' || i45.riskSource === 'model') && i45.risk !== riskM) Object.assign(patch, { risk: riskM, riskSource: 'model' });
      if (Object.keys(patch).length) setI45(prev => ({ ...prev, ...patch }));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [simKey, is0, isTimeSpread, i45.pop, i45.popSource, i45.win, i45.winSource, i45.risk, i45.riskSource]);

  // ── Break-even fill (Oct 2026) ──
  // The entry price at which EV = 0: pay at most this debit / take at least this
  // credit. Single-expiry structures re-run the engine across fills — their expiry
  // payoff is intrinsic + net, so Win and Risk shift one-for-one with the price
  // (POP held at what is entered). Time spreads re-run the managed-trade simulation
  // at each fill, POP and all. Memoised; ~25 engine runs or ~18 small simulations.
  const beBag = is0 ? i0 : i45;
  const beKey = JSON.stringify([is0, effectiveStrat, overrideStrat, tsClose, (r.legs || []).map(l => [l.strike, l.label]),
    Object.fromEntries(Object.entries(beBag).filter(([k]) => !['netCreditDebit', 'win', 'risk', 'winSource', 'riskSource', 'popSource'].includes(k))),
    isTimeSpread && payCurve ? [payCurve.cl.map(l => [l.strike, l.right, l.sign, l.qty, l.dte, +l.iv.toFixed(4)]), payCurve.spot, +payCurve.sigmaNear.toFixed(4), payCurve.closeDay] : null,
    r.evBasis ? r.evBasis.commissionRoundTrip : 0, captureStats ? 1 : 0]);
  const breakeven = useMemo(() => {
    try {
      if (!Array.isArray(r.legs) || !r.legs.length) return null;
      if (!is0 && isTimeSpread) {
        if (!payCurve || payCurve.closeDay < 1) return null;
        const pc = payCurve;
        const comm = r.evBasis ? (r.evBasis.commissionRoundTrip || 0) : 0;
        const fair = -positionValue(pc.cl, pc.spot, 0);           // model fair, per share (− = debit)
        // The profit target stays at the ticket's own $ figure: re-deriving "25% of the
        // debit" at each trial price would shrink the target to nothing as the price
        // falls, and EV would stop rising with a better fill.
        const tgt = pc.target ? pc.target.dollars : Infinity;
        const evAt = n => {
          const sim = simulateExit(pc.cl, { net: n, spot: pc.spot, sigma: pc.sigmaNear, mu: RATE - pc.divYield,
            closeDay: pc.closeDay, target: tgt > 0 ? tgt : Infinity, paths: 400 });
          return sim ? sim.ev - comm : NaN;
        };
        const worst = Math.min(fair * 3, -0.05);
        return { ...solveBreakevenNet(evAt, worst, -0.01, 18), basis: 'sim' };
      }
      const pay0 = legsPayoff(r.legs, 0);
      if (!pay0) return null;
      const mp0 = pay0.maxProfit, ml0 = pay0.maxLoss;
      const lo = -mp0 / 100, hi = -ml0 / 100;
      if (!(hi > lo)) return null;
      const popNow = fv(beBag, 'pop');
      if (!(popNow > 0)) return { status: 'needPop' };
      const eps = (hi - lo) * 0.002;
      const evAt = n => {
        const wr = winRiskAtNet(mp0, ml0, n);
        if (!(wr.win > 0) || !(wr.risk > 0)) return NaN;
        const res = is0 ? calc0DTE(mk0({ netCreditDebit: n, win: wr.win, risk: wr.risk }))
          : calc45DTE(mk45({ win: wr.win, risk: wr.risk }));
        return res.ev;
      };
      // 0DTE premium-selling: also solve as if winners bank the 25% exit target —
      // shown for information, not used to score (see calc0dte targetCapture).
      let atTarget = null;
      if (is0 && EXIT_RULES['0DTE'][effectiveStrat]) {
        const evT = n => {
          const wr = winRiskAtNet(mp0, ml0, n);
          if (!(wr.win > 0) || !(wr.risk > 0)) return NaN;
          return calc0DTE(mk0({ netCreditDebit: n, win: wr.win, risk: wr.risk, useTargetCapture: true })).ev;
        };
        atTarget = { ...solveBreakevenNet(evT, lo + eps, hi - eps), target: EXIT_RULES['0DTE'][effectiveStrat].target };
      }
      return { ...solveBreakevenNet(evAt, lo + eps, hi - eps), basis: 'engine', pop: popNow, atTarget,
        measured: !!(r.evBasis && r.evBasis.mode === 'measured') };
    } catch (e) { return null; }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [beKey]);
  // Put the break-even price in the net field, in the same sign style as what's there.
  function applyBreakevenNet() {
    if (!breakeven || breakeven.status !== 'ok') return;
    const n = breakeven.net;
    // Round toward the safe side: a debit down, a credit up, to the cent.
    const safe = n < 0 ? -Math.floor(Math.abs(n) * 100) / 100 : Math.ceil(n * 100) / 100;
    const typed = parseFloat(ticketNet);
    const v = (isFinite(typed) && typed > 0 && safe < 0) ? Math.abs(safe) : safe;
    if (is0) set0('netCreditDebit', v.toFixed(2)); else set45('netCreditDebit', v.toFixed(2));
  }
  const beView = (() => {
    if (!breakeven) return null;
    if (breakeven.status === 'needPop') return { tone: 'muted', text: 'Break-even fill: enter POP to solve' };
    if (breakeven.measured) return { tone: 'muted', text: 'Break-even fill: EV is from measured history, which the fill price does not move' };
    if (breakeven.status === 'none') return { tone: 'bad', text: `No fill gives EV ≥ 0${breakeven.pop ? ` at POP ${breakeven.pop}%` : ''}` };
    if (breakeven.status === 'any') return { tone: 'good', text: 'EV ≥ 0 at any fill in range' };
    const n = breakeven.net, cur = signedNet(ticketNet, cashType);
    const txt = n < 0 ? `pay ≤ ${Math.abs(n).toFixed(2)} debit` : `receive ≥ ${n.toFixed(2)} credit`;
    const at = breakeven.atTarget;
    const infoText = !at ? '' : at.status === 'ok'
      ? `If winners bank your ${at.target}% target: ${at.net < 0 ? `pay ≤ ${Math.abs(at.net).toFixed(2)}` : `receive ≥ ${at.net.toFixed(2)}`} — for information; the engine moves on your measured closes (Analytics → Capture)`
      : at.status === 'none' ? `If winners bank your ${at.target}% target, no fill clears EV = 0 at this POP — for information only` : '';
    const gap = isFinite(cur) ? cur - n : null;                 // + = your fill is better than break-even
    return { tone: gap == null ? 'muted' : gap >= 0 ? 'good' : 'bad', text: `EV = 0 at: ${txt}`,
      gapText: gap == null ? '' : gap >= 0 ? `your fill clears it by ${gap.toFixed(2)}` : `your fill is ${Math.abs(gap).toFixed(2)} short`,
      infoText, gap, net: n,
      basis: breakeven.basis === 'sim' ? 'simulated managed trade, target held at the ticket\'s $ figure' : `POP ${breakeven.pop}% held` };
  })();

  // ── Trade choices (Oct 2026) ──
  // Built from stratCompare (current + next two, each a full engine run). The
  // current card uses this ticket's own payoff and fill. Alternatives are drawn at
  // the model's fair value for THEIR strikes (priceCheck.fair), because their run
  // still carries this ticket's net credit, which belongs to other legs.
  const choiceList = (!hasBlocker && Array.isArray(stratCompare)) ? stratCompare.map(c => {
    const res = c.res || {};
    const isCur = !!c.current;
    // Signed by the structure's cash type: a debit typed as a positive number (the
    // way TWS shows it) was drawn and labelled as a credit.
    const netNow = signedNet(ticketNet, cashType);
    let pay = null, priced = 'shape', netShow = null;
    if (isCur) {
      if (res.payoff && Array.isArray(res.payoff.points) && res.payoff.points.length > 1) { pay = res.payoff; priced = 'ticket'; }
      else { pay = legsPayoff(res.legs, isFinite(netNow) && netNow !== 0 ? netNow : null); priced = pay && !pay.shapeOnly ? 'ticket' : 'shape'; }
      netShow = isFinite(netNow) && netNow !== 0 ? netNow : null;
    } else {
      const fair = res.priceCheck && isFinite(res.priceCheck.fair) ? -res.priceCheck.fair : null;
      pay = legsPayoff(res.legs, fair);
      priced = fair != null && pay && !pay.shapeOnly ? 'fair' : 'shape';
      netShow = fair;
    }
    if (/calendar|diagonal/i.test(c.name)) {
      // Intrinsic maths can't draw a time spread; the current ticket's BS curve can.
      if (isCur && payCurve) { pay = payCurve.atExpiry; priced = payCurve.netSource === 'ticket' ? 'ticket' : 'fair'; }
      else { pay = null; priced = 'shape'; }
    }
    const rr = pay && !pay.shapeOnly && pay.maxProfit > 0 && pay.maxLoss < 0 ? pay.maxProfit / Math.abs(pay.maxLoss) : null;
    return {
      name: c.name, rating: c.rating, isCur, override: isCur && isOverride,
      cash: resolveCashType(c.name, isCur ? ticketNet : (netShow != null ? String(netShow) : null)),
      outlook: outlookOf(c.name),
      edge: isCur ? compositeScore : null,
      edgeColor: dcColor, edgeLabel: missingInputs ? 'SETUP' : 'EDGE',
      pml: res.pMaxLoss != null ? res.pMaxLoss : null,
      ev: isCur && !missingInputs ? res.ev : null,
      contracts: isCur && !missingInputs ? res.contracts : null,
      rr, pay, priced, netShow,
      strikes: strikeMarks(res.legs),
      profitIf: profitIfText(pay, secBag.underlying) || res.behaviour || '',
      legs: res.legs || null, payLegs: res.payoff && Array.isArray(res.payoff.legs) ? res.payoff.legs : null,
    };
  }) : [];
  // The ghost: the hovered card, else the pinned one, on the same clock and IV as
  // the ticket's chart, at the model's fair price for its own strikes.
  const ghostName = ghostHover || ghostPin;
  const ghostChoice = ghostName ? choiceList.find(c => !c.isCur && c.name === ghostName) : null;
  const ghostCurve = (() => {
    if (!ghostChoice) return null;
    let cl = null;
    if (is0 && payCurve0) {
      const src = ghostChoice.payLegs || null;
      cl = src ? src.filter(l => isFinite(l.strike)).map(l => ({ strike: +l.strike, right: l.type === 'put' ? 'P' : 'C', sign: l.side === 'sell' ? -1 : 1,
        qty: l.qty || 1, dte: payCurve0.nearDte, iv: payCurve0.sigmaNear, r: RATE, q: payCurve0.divYield, label: '' })) : null;
    } else if (!is0 && payCurve && Array.isArray(ghostChoice.legs)) {
      const tradeDte = parseInt(i45.dte, 10) || 45;
      cl = curveLegs(ghostChoice.legs, { dteOf: l => { const e = legExpiryOf(l); return e ? dteBetween(todayYmd, e) : tradeDte; },
        baseIV: payCurve.sigmaNear * 100, divYield: payCurve.divYield });
    }
    if (!cl || !cl.length) return null;
    const spot = (is0 ? payCurve0 : payCurve).spot;
    const n = ghostChoice.netShow != null ? ghostChoice.netShow : entryNet(cl, spot, null, null).net;
    if (n == null) return null;
    return { cl, net: n, label: `${ghostChoice.name}${ghostChoice.netShow != null ? ` · fair ${Math.abs(ghostChoice.netShow).toFixed(2)} ${ghostChoice.netShow >= 0 ? 'cr' : 'db'}` : ''}` };
  })();
  const strikeSnap = { ...(listedNow || {}), step: strikeStep };
  const choiceRRMax = Math.max(0, ...choiceList.map(c => c.rr || 0));
  // Switching structure in place clears the four sizing fields: max profit, max
  // loss, POP and the fill all describe the legs being left behind. Net credit
  // re-fills from the new structure's target and Needs-you asks for the rest.
  function switchStructure(name) {
    const next = name === r.bestStrat ? null : name;
    const strip = o => ({ ...o, win: '', risk: '', pop: '', netCreditDebit: '' });
    if (is0) setI0(strip); else setI45(strip);
    setOverrideStrat(next);
  }

  // Credit spread on purpose (Nov 2026): the panel's side and anchor become the ticket —
  // a bull put or bear call at the chosen EM distance, EM-built (the study's anchors), so
  // the 20Δ delta default does not move it on the next greeks fetch.
  // The panel's strike preview comes from the engine itself (Nov 2026): the same inputs
  // run as a bull put / bear call at the panel's anchor, so the button shows exactly
  // what a click puts on the ticket. Its own estimate used the wall clock for the time
  // left; the engine uses the ticket's session hours — a strike apart over a weekend.
  // Memoised per engine result; at most four extra runs (2 sides × 2 anchors).
  const creditPreviewCache = useMemo(() => new Map(), [r]);
  function creditPreview(side, anchor) {
    const key = side + '|' + (anchor || 'engine');
    if (!creditPreviewCache.has(key)) {
      const name = side === 'put' ? 'Bull put spread' : 'Bear call spread';
      let legs = null;
      try {
        const same = (r.legStrat || r.bestStrat) === name && (r.vertVariant || 'engine') === (anchor || 'engine') && !overrideStrikes[bag] && !deltaApplied;
        const res = same ? r : calc0DTE(mk0({ overrideStrategy: name, vertVariant: anchor || 'engine', overrideStrikes: null, overrideStrikesStrat: null }));
        legs = res && Array.isArray(res.legs) && res.legs.length === 2 ? res.legs : null;
      } catch (e) { legs = null; }
      creditPreviewCache.set(key, legs);
    }
    return creditPreviewCache.get(key);
  }
  function buildCreditSpread(side, anchor) {
    const name = side === 'put' ? 'Bull put spread' : 'Bear call spread';
    if (overrideStrikes[bag]) resetStrikes();
    setDeltaApplied(null);
    setVertPick('em');
    setVertVariant(anchor || 'engine');
    if ((r.legStrat || r.bestStrat) !== name) switchStructure(name);
    clearFillForNewStrikes();
    markGreeksStale();
  }

  // ── Price map inputs (Oct 2026) ──
  const netNum = signedNet(ticketNet, cashType);
  const mapPay = hasBlocker ? null
    : /calendar|diagonal/i.test(effectiveStrat || '') ? (payCurve ? payCurve.atExpiry : null)
    : (r.payoff && Array.isArray(r.payoff.points) && r.payoff.points.length > 1) ? r.payoff
    : legsPayoff(r.legs, isFinite(netNum) && netNum !== 0 ? netNum : null);
  const mapEM = is0 ? (r.emRemaining || 0) : (r.em45 || 0);
  const cushion = shortCushion(r.legs, fv(secBag, 'price'), mapEM);

  const tc = r.tradeConfidence;
  const confClr = tc==null?'var(--c-a8b2be)':tc>=70?'var(--c-3fb950)':tc>=50?'var(--c-7bc74d)':tc>=30?'var(--c-d29922)':tc>=15?'var(--c-e3833c)':'var(--c-f85149)';
  const confBg  = tc==null?'var(--c-161b22)':tc>=70?'var(--c-0d1f0d)':tc>=50?'var(--c-0d1a0d)':tc>=30?'var(--c-1f1a0d)':'var(--c-1f0d0d)';

  // Show VWAP scaling notice (vwapScaled defined above)

  // opts.autoApply === false: a refetch the delta method itself asked for, which must
  // not trigger another apply. Click handlers pass an event here, which reads as auto.
  async function handleFetchGreeks(opts) {
    const autoApply = !(opts && opts.autoApply === false);
    let fetchedRows = null, fetchedLegs = null;
    setFetchingGreeks(true);
    try {
      const bridgeUrl = localStorage.getItem('bridgeUrl') || '';
      if (!bridgeUrl) { notify('Set IBKR Bridge URL in Settings first'); setFetchingGreeks(false); return; }
      const underlying = is0 ? i0.underlying : i45.underlying;
      // opts.legs: the delta method refetching for legs it has just set, before the
      // re-render that would put them in r.legs.
      const legsSrc = (opts && Array.isArray(opts.legs) && opts.legs) || r?.legs || [];
      if (!legsSrc.length) { notify('No strikes computed yet — fill in the setup first.'); setFetchingGreeks(false); return; }

      // Expiry (YYYYMMDD) — shared derivation with the strike ladder popover.
      const yyyymmdd = deriveExpiryYYYYMMDD();

      // Build legs: right from label (put/call), signed qty from long/short (+x2 body).
      const legs = legsSrc.map(l => {
        const lbl = (l.label || '').toLowerCase();
        const right = lbl.includes('put') ? 'P' : 'C';
        const isShort = lbl.includes('short');
        // Quantity from the label ("x2", "x3"…). An iron fly's "(body)" shorts are
        // ONE contract each — testing for 'body' sent them to the bridge as two.
        const mag = legQty(l);
        const legExp = legExpiryOf(l);
        return { strike: l.strike, right, qty: (isShort ? -mag : mag), ...(legExp ? { expiry: legExp } : {}) };
      });

      const url = bridgeUrl + '/api/option-greeks?underlying=' + underlying
        + '&expiry=' + yyyymmdd + '&legs=' + encodeURIComponent(JSON.stringify(legs));
      const resp = await fetch(url, { headers: { 'ngrok-skip-browser-warning': '1' } });
      const d = await resp.json();
      if (d.error) { notify('Bridge error: ' + d.error); setFetchingGreeks(false); return; }
      if (d.notSubscribed || (!d.net && d.message)) {
        notify(d.message || 'TWS returned no Greeks — options market data not subscribed. Enter Greeks manually.');
        setFetchingGreeks(false); return;
      }
      if (!d.net) { notify('No Greeks returned — TWS may lack option data permissions, or the expiry/strikes are invalid. You can enter Greeks manually.'); setFetchingGreeks(false); return; }

      // Feed freshness (real-time / delayed / frozen) + the underlying price the model used.
      setGreeksFresh(d.dataType ? { dataType: d.dataType, label: d.dataTypeLabel || '', asOf: d.asOf, undPrice: d.undPrice,
        greekSource: d.greekSource, greeksMixed: !!d.greeksMixed, undPriceSource: d.undPriceSource || null } : null);
      const freshPx = (d.undPrice != null && d.undPrice > 0) ? String(d.undPrice) : null;
      // ── Live price → Net, Win, Risk, POP (Nov 2026) ──
      // The Strategy Builder numbers, from the same quotes: the combo mid fills Net, and
      // Win, Risk and POP are priced at whatever Net ends up in the box. A field fills
      // when it is blank, still holds the engine's target, or still holds what the last
      // fetch wrote — never over a number you typed.
      if (Array.isArray(d.legs)) {
        const qLegs = d.legs.map(l => ({ strike: l.strike, right: l.right, qty: l.qty, expiry: l.expiry,
          bid: l.greeks ? l.greeks.bid : null, ask: l.greeks ? l.greeks.ask : null, iv: l.greeks ? l.greeks.iv : null }));
        const spotL = d.undPrice > 0 ? d.undPrice : fv(secBag, 'price');
        const expL = (legs.find(l => l.expiry) || {}).expiry || yyyymmdd;
        const T = is0 ? Math.max(0.25, fv(i0, 'hours') || tradingSession().hoursLeft || 6.5) / 8760
          : Math.max(yearsToExpiry(expL) || 0, 1 / 365);
        const base = livePrice(qLegs, { spot: spotL, T, underlying });
        if (base) {
          const sig = legsSig(legsSrc);
          const b = bag;
          const last = (liveRef.current[b] && liveRef.current[b].sig === sig) ? liveRef.current[b].written : null;
          const free = (prev, k) => {
            const v = prev[k];
            if (v === '' || v == null) return true;
            if (k === 'netCreditDebit' && netAutoRef.current.value === String(v)) return true;
            // Filled by TWS, the target or the model before a reload: still ours to update.
            const rec = sizeSrcRef.current[b + ':' + k];
            if (rec && rec.kind !== 'typed' && rec.v === String(v)) return true;
            return !!(last && last[k] != null && String(last[k]) === String(v));
          };
          const apply = prev => {
            const netFree = free(prev, 'netCreditDebit');
            const typedNet = signedNet(prev.netCreditDebit, cashType);
            const lp = netFree || !isFinite(typedNet) ? base : livePrice(qLegs, { net: typedNet, spot: spotL, T, underlying });
            const written = {};
            const patch = {};
            // A 0.00 mid is no price (one-sided or stale quotes): fill nothing from it.
            const priced = Math.abs(lp.net) >= 0.005;
            if (netFree && priced) { patch.netCreditDebit = written.netCreditDebit = lp.net.toFixed(2); }
            // The combo quote, when the bridge's own sum did not come back.
            if (!(d.net && d.net.bid != null)) { patch.comboBid = String(lp.combo.bid); patch.comboAsk = String(lp.combo.ask); }
            if (lp.exact && priced) {
              if (lp.win != null && free(prev, 'win')) { patch.win = written.win = String(lp.win); if (!is0) patch.winSource = 'live'; }
              if (lp.risk != null && free(prev, 'risk')) { patch.risk = written.risk = String(lp.risk); if (!is0) patch.riskSource = 'live'; }
              if (lp.pop != null && free(prev, 'pop')) { patch.pop = written.pop = String(lp.pop); if (!is0) patch.popSource = 'live'; }
            }
            // Keep earlier live values that are still in place (a typed net leaves Win etc. ours).
            if (last) for (const k of ['netCreditDebit', 'win', 'risk', 'pop']) if (written[k] == null && String(prev[k]) === String(last[k])) written[k] = last[k];
            liveRef.current[b] = { sig, written, lp };
            return { ...prev, ...patch };
          };
          if (is0) setI0(apply); else setI45(apply);
          setLivePx({ bag, sig, asOf: d.asOf || new Date().toISOString(), dataType: d.dataType || '', label: d.dataTypeLabel || '',
            qLegs, spot: spotL, T, underlying });
        }
      }
      // Keep every leg's own delta and IV for the delta cross-check (R-49). Only the
      // wing deltas used to survive this call.
      if (Array.isArray(d.legs)) {
        fetchedRows = d.legs.filter(l => l.greeks && l.greeks.delta != null && isFinite(l.greeks.delta))
          .map(l => ({ strike: Number(l.strike), right: String(l.right || '').toUpperCase(),
            delta: l.greeks.delta, iv: l.greeks.iv, ...(l.expiry ? { expiry: String(l.expiry) } : {}),
            // Gamma check (Dec 2026): each leg's gamma, theta, price and which
            // computation served it (13 = IB's model, 'bs' = the bridge's own), so the
            // shadow loop can settle TWS's theta convention and spot mixed nets.
            qty: l.qty ?? null, gamma: l.greeks.gamma ?? null, theta: l.greeks.theta ?? null,
            optPrice: l.greeks.optPrice ?? null, tickType: l.greeks.tickType ?? null }));
        setLegGreeks({ bag, asOf: d.asOf || new Date().toISOString(), rows: fetchedRows });
      }
      fetchedLegs = legsSrc;

      // Net position greeks. gamStrike (pin magnet) ~ the body strike for flies.
      const bodyLeg = legsSrc.find(l => (l.label || '').toLowerCase().includes('body'));
      // Outer wing deltas for the skew-aware P(max loss) cross-check: pick the
      // lowest- and highest-strike legs from the per-leg greeks the bridge returned.
      let lowerWD = '', upperWD = '';
      if (Array.isArray(d.legs) && d.legs.length > 1) {
        const withGreeks = d.legs.filter(l => l.greeks && l.greeks.delta != null);
        if (withGreeks.length > 1) {
          const sorted = [...withGreeks].sort((a, b) => a.strike - b.strike);
          lowerWD = String(Math.abs(sorted[0].greeks.delta));
          upperWD = String(Math.abs(sorted[sorted.length - 1].greeks.delta));
        }
      }
      // The bridge's model greeks carry a per-leg implied vol (%, generic tick
      // 106). Average the legs that returned one — that average IS the
      // expiry-specific IV of the structure ("IVx"). 45DTE feeds it into the IV
      // input as before; 0DTE has no IV input, so it rides along as i0.ivx
      // purely for the log-time vol snapshot (IVx Open column).
      let avgIV = '';
      if (Array.isArray(d.legs)) {
        const withIV = d.legs.filter(l => l.greeks && l.greeks.iv != null && l.greeks.iv > 0);
        if (withIV.length) avgIV = String(+(withIV.reduce((s, l) => s + l.greeks.iv, 0) / withIV.length).toFixed(2));
      }
      if (is0) {
        setI0(prev => ({
          ...prev,
          price: freshPx || prev.price,
          theta: d.net.theta ? String(d.net.theta) : prev.theta,
          delta: d.net.delta != null ? String(d.net.delta) : prev.delta,
          gamma: d.net.gamma != null ? String(d.net.gamma) : prev.gamma,
          gamStrike: bodyLeg ? String(bodyLeg.strike) : prev.gamStrike,
          // The combo quote rides along with the greeks fetch, so the frictions
          // gauge fills itself on the same click. Only when every leg quoted.
          comboBid: d.net.bid != null ? String(d.net.bid) : prev.comboBid,
          comboAsk: d.net.ask != null ? String(d.net.ask) : prev.comboAsk,
          ivx: avgIV || prev.ivx,
          lowerWingDelta: lowerWD || prev.lowerWingDelta,
          upperWingDelta: upperWD || prev.upperWingDelta
        }));
      } else {
        // When the outer legs are a put and a call (condor-style), put-wing IV
        // minus call-wing IV fills Skew in vol points. Same-right structures
        // (flies) have no put/call skew to read, so Skew is left alone there.
        // Held fields are skipped — same override contract as auto-fill.
        let skewIV = '';
        if (Array.isArray(d.legs)) {
          const withIV = d.legs.filter(l => l.greeks && l.greeks.iv != null && l.greeks.iv > 0);
          if (withIV.length > 1) {
            const byStrike = [...withIV].sort((a, b) => a.strike - b.strike);
            const loLeg = byStrike[0], hiLeg = byStrike[byStrike.length - 1];
            if (String(loLeg.right).toUpperCase() === 'P' && String(hiLeg.right).toUpperCase() === 'C') {
              skewIV = String(+(loLeg.greeks.iv - hiLeg.greeks.iv).toFixed(2));
            }
          }
        }
        setI45(prev => ({
          ...prev,
          price: freshPx || prev.price,
          theta: d.net.theta ? String(d.net.theta) : prev.theta,
          delta: d.net.delta != null ? String(d.net.delta) : prev.delta,
          vega: d.net.vega != null ? String(d.net.vega) : prev.vega,
          // The vol surface's ATM IV and 25Δ skew outrank the leg-average IV and the
          // structure's own wing skew: EM45 wants ATM vol, and a wing average carries
          // the put skew straight into it. These only fill when the surface did not.
          iv: avgIV && !held['45:iv'] && !volOwns('iv') ? avgIV : prev.iv,
          ivx: avgIV || prev.ivx,
          skew: skewIV && !held['45:skew'] && !volOwns('skew') ? skewIV : prev.skew,
          lowerWingDelta: lowerWD || prev.lowerWingDelta,
          upperWingDelta: upperWD || prev.upperWingDelta
        }));
      }
    } catch (e) {
      notify('Fetch Greeks failed: ' + e.message);
    }
    setFetchingGreeks(false);
    // Delta method: place the shorts at their target delta straight from these deltas.
    // Hand-edited strikes are left alone — the apply button is still there if wanted.
    const deltaByDefault = !!(r.vertVariants && vertPick !== 'em');
    if (autoApply && fetchedRows && fetchedRows.length && (strikeMethod[bag] === 'delta' || deltaByDefault) && strikesBuiltBy !== 'Manual') {
      const plan = deltaStrikePlan({ legs: fetchedLegs, strat: r.legStrat, horizon: deltaHorizon,
        price: fv(secBag, 'price'), legGreeks: fetchedRows, T: deltaT(), underlying: secBag.underlying, listed: listedNow });
      if (plan && plan.changed) { clearFillForNewStrikes({ quiet: true }); await applyDeltaStrikes({ plan, rows: fetchedRows, legs: fetchedLegs }); }
      else if (plan) setDeltaApplied({ bag, strat: r.legStrat || '', map: (ovNow && ovNow.map) || {}, confirmed: true, at: new Date().toISOString() });
    }
  }

  // ── Delta strikes (R-49) ──
  // r.deltaPlan is the estimate: each short's strike solved from its own live delta.
  // Before anything is applied, the estimate is confirmed against live greeks on a
  // small bracket of listed strikes around it, and the strike whose delta is nearest the
  // target wins. The structure's wings move with their shorts, so widths are unchanged.
  // Then the greeks are fetched again for the new legs, so the net greeks, combo quote,
  // P(max loss) and the check itself all describe the trade that is now on the ticket.
  const deltaHorizon = is0 ? '0dte' : '45dte';
  const deltaT = () => is0 ? (tradingSession().hoursToBell || 1) / 8760 : (fv(i45, 'dte') || 45) / 365;
  function persistMethod(m) {
    setStrikeMethodState(prev => {
      const next = { ...prev, [bag]: m };
      try { localStorage.setItem('ot_strike_method', JSON.stringify(next)); } catch (e) { /* private mode */ }
      return next;
    });
  }
  // New strikes, new trade: the fill typed for the old strikes would price the new
  // ones wrongly (that is what blocked "debit 1.88 on 777/782" — a long 4 pts ITM can't
  // cost 1.88). Clear it, like a structure switch does, and say so.
  function clearFillForNewStrikes(o) {
    const typed = fv(secBag, 'netCreditDebit') !== 0 || fv(secBag, 'win') > 0 || fv(secBag, 'pop') > 0;
    const strip = o => ({ ...o, win: '', risk: '', pop: '', netCreditDebit: '' });
    if (is0) setI0(strip); else setI45(strip);
    // Quiet when a live refetch is about to price the new strikes itself.
    if (typed && !(o && o.quiet)) notify('Strikes changed — press ⚡ Fetch from TWS to price the new strikes, or enter the fill, win, risk and POP', 'info');
  }
  // The method buttons now DO something every time (Oct 2026). EM puts the engine's
  // EM strikes back, hand edits included; Delta moves the shorts to their target
  // delta, fetching greeks first if it has none.
  const [pendingDeltaFetch, setPendingDeltaFetch] = useState(false);
  useEffect(() => {
    if (!pendingDeltaFetch) return;
    setPendingDeltaFetch(false);
    handleFetchGreeks();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingDeltaFetch]);
  function setStrikeMethod(m) {
    persistMethod(m);
    if (m === 'delta') {
      if (r.deltaPlan && r.deltaPlan.changed) { applyDeltaStrikes(); clearFillForNewStrikes(); }
      else if (r.deltaPlan && !r.deltaPlan.changed) notify('These strikes already sit at the target delta', 'info');
      else { if (overrideStrikes[bag]) { resetStrikes(); setDeltaApplied(null); } setPendingDeltaFetch(true); }
    }
    if (m === 'em' && overrideStrikes[bag]) { backToEmStrikes(); clearFillForNewStrikes(); }
  }
  // Vertical strike choices: one tile = one spread on the ticket.
  function chooseVertical(id) {
    if (id === 'delta') { setVertPick('delta'); setStrikeMethod('delta'); return; }
    setVertPick('em');
    persistMethod('em');
    const changing = id !== (r.vertVariant || 'engine') || !!overrideStrikes[bag];
    if (overrideStrikes[bag]) { resetStrikes(); }
    setDeltaApplied(null);
    setVertVariant(id);
    if (changing) { clearFillForNewStrikes(); markGreeksStale(); }
  }
  // opts (from Fetch Greeks in Delta mode): { plan, rows, legs } computed from the deltas
  // just fetched, which have not reached r yet. A click passes an event: use r.
  async function applyDeltaStrikes(opts) {
    const o = opts && opts.plan ? opts : {};
    const plan0 = o.plan || r.deltaPlan;
    const rowsNow = o.rows || (legGreeks ? legGreeks.rows : null);
    const legsNow = o.legs || r.legs;
    if (!plan0 || !plan0.moves || !plan0.moves.length) {
      notify('Fetch greeks first — delta strikes are solved from the live deltas of the short legs.');
      return;
    }
    setApplyingDelta(true);
    let plan = plan0, confirmed = false;
    try {
      let bridgeUrl = '';
      try { bridgeUrl = localStorage.getItem('bridgeUrl') || ''; } catch (e) { /* private mode */ }
      if (bridgeUrl) {
        const underlying = secBag.underlying;
        const brackets = {};
        const req = [];
        plan0.moves.forEach(m => {
          brackets[m.idx] = bracketStrikes(m.to, underlying, 2, listedNow && (listedNow[m.right] || []).length >= 5 ? listedNow[m.right] : null);
          brackets[m.idx].forEach(k => {
            if (!req.some(q => q.strike === k && q.right === m.right)) req.push({ strike: k, right: m.right, qty: 1 });
          });
        });
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), 20000);
        const url = bridgeUrl + '/api/option-greeks?underlying=' + underlying
          + '&expiry=' + deriveExpiryYYYYMMDD() + '&legs=' + encodeURIComponent(JSON.stringify(req));
        const resp = await fetch(url, { headers: { 'ngrok-skip-browser-warning': '1' }, signal: ctrl.signal });
        clearTimeout(t);
        const d = await resp.json();
        if (!d.error && Array.isArray(d.legs)) {
          const shortStrikes = {};
          plan0.moves.forEach(m => {
            const rows = d.legs
              .filter(l => String(l.right || '').toUpperCase() === m.right && l.greeks && l.greeks.delta != null
                && brackets[m.idx].includes(Number(l.strike)))
              .map(l => ({ strike: Number(l.strike), delta: l.greeks.delta }));
            const pick = pickByDelta(rows, m.target);
            if (pick) shortStrikes[m.idx] = pick.strike;
          });
          if (Object.keys(shortStrikes).length === plan0.moves.length) {
            const p2 = deltaStrikePlan({ legs: legsNow, strat: r.legStrat, horizon: deltaHorizon,
              price: fv(secBag, 'price'), legGreeks: rowsNow, T: deltaT(),
              underlying, shortStrikes, listed: listedNow });
            if (p2) { plan = p2; confirmed = true; }
          }
        }
      }
    } catch (e) { /* bridge unreachable: fall back to the estimate, and say so below */ }
    const eng = r.engineLegs || [];
    const map = {};
    plan.legs.forEach((l, i) => { if (eng[i] && l.strike !== eng[i].strike) map[i] = l.strike; });
    setOverrideStrikes(prev => {
      const out = { ...prev };
      if (Object.keys(map).length) out[bag] = { strat: r.legStrat || '', map }; else delete out[bag];
      return out;
    });
    setDeltaApplied({ bag, strat: r.legStrat || '', map, confirmed, at: new Date().toISOString() });
    markGreeksStale();
    setApplyingDelta(false);
    notify(confirmed
      ? 'Delta strikes applied and confirmed against live greeks.'
      : 'Delta strikes applied from the estimate only — the bridge could not confirm them.',
      confirmed ? 'success' : 'error');
    // Refresh greeks for the legs now on the ticket (net greeks, combo quote, and the
    // delta check itself), without re-applying.
    await handleFetchGreeks({ autoApply: false, legs: plan.legs });
  }
  function backToEmStrikes() {
    resetStrikes();
    setDeltaApplied(null);
  }
  // Which method built the strikes on the ticket right now: 'Delta' when the overrides
  // are exactly what the delta method applied, 'Manual' for any other hand edit, else 'EM'.
  const ovNow = overrideStrikes[bag];
  const deltaMatches = !!(deltaApplied && deltaApplied.bag === bag && deltaApplied.strat === (r.legStrat || '')
    && JSON.stringify(deltaApplied.map || {}) === JSON.stringify((ovNow && ovNow.map) || {}));
  const strikesBuiltBy = deltaMatches ? 'Delta' : ovNow ? 'Manual' : 'EM';


  // Load an option structure from TWS open positions into the ticket, then
  // chain the market-data auto-fill. Auto-loads if one structure, else picker.
  async function handleLoadFromTWS() {
    setLoadingTws(true);
    setTwsStructures(null);
    try {
      const bridgeUrl = localStorage.getItem('bridgeUrl') || '';
      if (!bridgeUrl) { notify('Set IBKR Bridge URL in Settings first'); setLoadingTws(false); return; }
      const resp = await fetch(bridgeUrl + '/api/positions', { headers: { 'ngrok-skip-browser-warning': '1' } });
      const d = await resp.json();
      if (d.error) { notify('Bridge error: ' + d.error); setLoadingTws(false); return; }
      const structs = d.structures || [];
      if (structs.length === 0) {
        notify('No open option positions in TWS. For paper trades, enter the strikes, contracts and net credit/debit manually — the ticket fields below mirror what a fetch would fill.');
        setLoadingTws(false); return;
      }
      if (structs.length === 1) {
        await applyTwsStructure(structs[0]);
      } else {
        // Several open structures — show a picker.
        setTwsStructures(structs);
      }
    } catch (e) {
      notify('Load from TWS failed: ' + e.message);
    }
    setLoadingTws(false);
  }

  // Apply a chosen structure to the ticket fields, then fetch market data.
  async function applyTwsStructure(s) {
    setTwsStructures(null);
    const underlying = s.underlying || (is0 ? i0.underlying : i45.underlying);
    // The bridge's netCreditDebit is per share for one unit of the structure
    // (+ credit, − debit) — exactly what the net field holds. It used to be
    // multiplied by 100 here, so a 0.64 fly landed in the field as 64. (Oct 2026.)
    const ncdIn = Number(s.netCreditDebit) || 0;
    const patch = {
      underlying,
      contracts: s.contracts || 1,
      netCreditDebit: ncdIn ? ncdIn.toFixed(2) : '',
    };
    if (is0) setI0(prev => ({ ...prev, ...patch }));
    else setI45(prev => ({ ...prev, ...patch }));
    // Stash the legs so Fetch Greeks / payoff can use exact strikes.
    setTwsLegs(s.legs || []);
    // Chain the market-data auto-fill so price/EM/VIX populate too.
    await handleAutoFill();
  }

  // Did the last vol-surface pull supply this field? (Fetch Greeks defers to it.)
  const volOwns = k => !!(volMeta && feed && feed.values && feed.values[k] !== undefined);

  // ── Vol surface (45DTE) ──
  // One bridge call fills IV, IVR, HV, IV Front/Back and Skew; term bias is then
  // derived by the engine from Front/Back. Runs on its own after the market auto-fill
  // (it takes 10-20 s: ~8 option lines plus a cached year of IV history) so price and
  // VIX never wait on it. opts.spot passes the price just pulled; opts.quiet skips toasts.
  async function fetchVolSurface(opts) {
    const quiet = !!(opts && opts.quiet);
    let bridgeUrl = '';
    try { bridgeUrl = localStorage.getItem('bridgeUrl') || ''; } catch (e) { /* private mode */ }
    if (!bridgeUrl) { if (!quiet) notify('Set IBKR Bridge URL in Settings first'); return; }
    setFetchingVol(true);
    try {
      const expiry = deriveExpiryYYYYMMDD();
      const spot = parseFloat((opts && opts.spot) || i45.price) || 0;
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 45000);
      const resp = await fetch(bridgeUrl + '/api/vol-surface?underlying=' + i45.underlying + '&expiry=' + expiry
        + (spot > 0 ? '&spot=' + spot : ''), { headers: { 'ngrok-skip-browser-warning': '1' }, signal: ctrl.signal });
      clearTimeout(t);
      const d = await resp.json();
      if (d.error) { notify('Vol surface: ' + d.error); return; }
      // Skew can be zero or negative and still be a reading; everything else must be > 0.
      const vals = {}, missing = [];
      VOL_45.forEach(k => {
        const v = d[k];
        const ok = v != null && v !== '' && isFinite(v) && (k === 'skew' || v > 0);
        if (ok) vals[k] = String(v); else missing.push(k);
      });
      setFeed(f => {
        const b = f || { at: new Date().toISOString(), values: {}, missing: [] };
        return { ...b, values: { ...(b.values || {}), ...vals },
          missing: [...(b.missing || []).filter(k => !VOL_45.includes(k)), ...missing] };
      });
      setI45(prev => {
        const out = { ...prev };
        VOL_45.forEach(k => { if (!held['45:' + k] && vals[k] !== undefined) out[k] = vals[k]; });
        return out;
      });
      const trend = computeTrend(d.daily);
      if (trend && !held['45:outlook']) setI45(prev => ({ ...prev, outlook: trend.outlook }));
      setVolMeta({ und: i45.underlying, trend, oldBridge: !('daily' in d) && !('vix3m' in d), vix: d.vix, vix3m: d.vix3m, vixTermRatio: d.vixTermRatio, dailySource: d.dailySource || null,
        asOf: d.asOf, dataType: d.dataType, expiries: d.expiries, atmStrike: d.atm ? d.atm.strike : null,
        termBias: d.termBias, termRatio: d.termRatio, ivPctl: d.ivPctl, iv30: d.iv30,
        iv52wLow: d.iv52wLow, iv52wHigh: d.iv52wHigh, hvSource: d.hvSource,
        skewDetail: d.skewDetail, notes: d.notes || [], missing });
      if (!quiet) {
        if (d.notSubscribed) notify('Vol surface: no option IVs — check the OPRA / options market-data subscription.');
        else if (missing.length) notify('Vol surface: ' + missing.join(', ') + ' not returned — enter by hand or retry.');
      }
    } catch (e) {
      if (!quiet) notify('Vol surface failed: ' + (e.name === 'AbortError' ? 'timed out' : e.message));
    } finally {
      setFetchingVol(false);
    }
  }

  async function handleAutoFill() {
    setAutoFilling(true);
    try {
      const bridgeUrl = localStorage.getItem('bridgeUrl') || '';
      if (!bridgeUrl) { notify('Set IBKR Bridge URL in Settings first'); setAutoFilling(false); return; }
      const underlying = is0 ? i0.underlying : i45.underlying;
      const resp = await fetch(bridgeUrl + '/api/market-data?underlying=' + underlying, { headers: { 'ngrok-skip-browser-warning': '1' } });
      const d = await resp.json();
      if (d.error) { notify('Bridge error: ' + d.error); setAutoFilling(false); return; }
      // Data-freshness flag from the bridge (realtime | frozen | delayed | ...).
      // pulledAt is OUR clock at the moment of the pull; asOf is the feed's own
      // stamp. They answer different questions — "how old is this screen" vs
      // "how old is the quote" — so both are kept.
      const pulledAt = new Date().toISOString();
      setDataFresh({ isLive: !!d.isLive, label: d.dataTypeLabel || d.dataType || '', dataType: d.dataType || '', asOf: d.asOf || d.timestamp || pulledAt, pulledAt });
      if (d.esContractLabel || d.esContractMonth) setEsContract(d.esContractLabel || d.esContractMonth);
      if (is0) setEsMeta({
        source: d.esSource || 'snapshot', prior: d.esPriorCloseLabel || '', pre: d.esPreOpenLabel || '',
        preFinal: d.esPreOpenFinal, window: d.esOvernightLabel || '',
        session: d.esSessionDate || '',
        basis: d.esBasis, esNow: d.esNow, cash: d.price, underlying
      });

      // Fetch the straddle EM separately, with a short timeout so a slow/after-
      // hours option fetch can't hang the essential price+VIX auto-fill.
      let straddle = null;
      if (is0) {
        try {
          const today = tradingSession().yyyymmdd;
          const hc = parseFloat(i0.straddleHaircut) || 1.2533;  // 1 SD = straddle x 1.2533
          const ctrl = new AbortController();
          const t = setTimeout(() => ctrl.abort(), 7000);
          const sResp = await fetch(bridgeUrl + '/api/atm-straddle?underlying=' + underlying + '&expiry=' + today + '&haircut=' + hc, { headers: { 'ngrok-skip-browser-warning': '1' }, signal: ctrl.signal });
          clearTimeout(t);
          const sData = await sResp.json();
          if (sData && sData.source === 'straddle' && sData.expectedMove > 0) straddle = sData;
        } catch (e) { /* straddle optional — VIX EM stands */ }
      }

      // ── What the feed actually returned ──
      // A field the bridge answers with 0, null or '' has NOT been refreshed — it
      // has failed. The old code wrote `d.x || prev.x`, which silently kept the
      // stale number under a fresh LIVE badge and looked identical to a successful
      // pull. Now the failures are recorded and shown on the field itself.
      const fields = is0 ? MKT_0 : MKT_45;
      const vals = {}, missing = [], pending = [];
      // The two 30-minute VWAP windows need 12 five-minute bars, so they read 0 from
      // the open until 10:30 ET. That is "not yet", not a failed feed: clear them (an
      // old number would be yesterday's) and don't raise the missing-values warning.
      const sesNow = tradingSession();
      const etMinNow = (() => { const [h, m] = String(sesNow.etTime || '0:0').split(':').map(Number); return h * 60 + m; })();
      const vwapNotYet = is0 && !sesNow.isNextSession && etMinNow >= 570 && etMinNow < 632;
      fields.forEach(k => {
        let v = d[k];
        if (is0 && k === 'em' && straddle) v = straddle.expectedMove; // straddle beats the VIX model
        // Zero means "the feed failed" for every field here EXCEPT vwapAccept, which
        // is a 0..1 ratio whose 0 is the strongest reading it has: not one of the last
        // twelve bars closed above VWAP. Dropping it as missing would have blinded the
        // engine to acceptance on exactly the most one-sided days — the days it exists
        // to catch. The bridge's sentinel for "no reading" is -1, so that is the test.
        const absent = k === 'vwapAccept'
          ? (v == null || v === '' || v < 0)
          : (v == null || v === '' || v === 0);
        // With the EMA trend in (Nov 2026) the VWAP windows are only a fallback, so their
        // absence is not worth a warning either.
        const emaIn = /^(up|down|mixed)$/.test(String(d.emaTrend || ''));
        if (absent && (vwapNotYet || emaIn) && (k === 'vwapRoll30' || k === 'vwapRoll30Prior')) { pending.push(k); vals[k] = ''; }
        else if (absent) missing.push(k); else vals[k] = String(v);
      });
      setFeed({ at: pulledAt, values: vals, missing, pending });
      setJustRefreshed(true);
      setTimeout(() => setJustRefreshed(false), 6000);

      if (is0) {
        // Hours to the 15:00 ET working close OF THE SESSION THIS BELONGS TO — a
        // refresh run before the open gets the full session, not zero.
        const hoursRounded = tradingSession().hoursLeft;

        setI0(prev => {
          const out = { ...prev };
          MKT_0.forEach(k => { if (!held['0:' + k] && vals[k] !== undefined) out[k] = vals[k]; });
          // EM's provenance travels with EM: only restate it if EM itself refreshed.
          if (!held['0:em'] && vals.em !== undefined) {
            out.emSource = straddle ? 'straddle' : 'vix';
            out.straddleCall = straddle ? String(straddle.callPrice) : '';
            out.straddlePut = straddle ? String(straddle.putPrice) : '';
          }
          out.esDelayed = !!d.esDelayed;
          out.priceDelayed = !!d.priceDelayed;
          out.hours = hoursRounded > 0 ? hoursRounded : prev.hours;
          return out;
        });
      } else {
        // 45DTE: fill price and VIX now, then pull the vol surface (IV, IVR, HV,
        // IV Front/Back, Skew) behind it — not awaited, so the slow option fetch
        // never holds up the market fields. Freshness tag (dataFresh) is set above.
        setI45(prev => {
          const out = { ...prev };
          MKT_45.forEach(k => { if (!held['45:' + k] && vals[k] !== undefined) out[k] = vals[k]; });
          return out;
        });
        fetchVolSurface({ quiet: true, spot: vals.price });
      }
    } catch (e) {
      notify('Auto-fill failed: ' + e.message);
    }
    setAutoFilling(false);
  }

  function handlePrint() {
    const g = r.greeks;
    const underlying = is0 ? i0.underlying : i45.underlying;

    // Printed alongside the strikes so a filed summary says which position was taken,
    // not just where the strikes landed.
    var variantTxt = '';
    if (r.vertVariants) {
      var pv = r.vertVariants.find(function(x){ return x.id === (r.vertVariant || 'engine'); });
      if (pv) variantTxt = '<b>Position:</b> ' + pv.label
        + (pv.shift > 0 ? ' — slid ' + pv.shift.toFixed(2) + ' pts toward the money (1 × EM remaining), width unchanged' : ' — engine strikes')
        + (pv.rrCeil != null ? ' · max profit ≤ ' + pv.maxProfitCeil.toFixed(2) + ' against ' + pv.intrinsic.toFixed(2) + ' intrinsic (' + pv.rrCeil.toFixed(2) + ':1 ceiling)' : '');
    }

    const legsHtml = r.legs.map(function(l) {
      var isShort = l.label.toLowerCase().includes('short');
      var cls = isShort ? 'leg-short' : 'leg-long';
      var le = legExpiryOf(l);
      return '<span class="leg ' + cls + '">' + l.strike + (le ? ' \u00b7 ' + fmtExpiry(le) + ' ' + le.slice(0, 4) + ' (' + dteBetween(todayYmd, le) + 'd)' : '')
        + ' <span style="font-size:10px;font-weight:400;opacity:0.8">' + l.label + '</span></span>';
    }).join('');

    const criteriaHtml = r.criteria.map(function(c) {
      var pct = c.max > 0 ? Math.round(c.pts / c.max * 100) : 0;
      var col = pct >= 80 ? 'var(--c-3fb950)' : pct >= 50 ? 'var(--c-2f81f7)' : pct >= 30 ? 'var(--c-d29922)' : 'var(--c-f85149)';
      return '<div class="row"><span class="label">' + c.label + '</span><span class="value" style="color:' + col + '">' + c.pts + '/' + c.max + '</span></div>';
    }).join('');

    const warningsHtml = (r.warnings || []).map(function(w) {
      return '<div class="warn">\u26A0 ' + w + '</div>';
    }).join('');

    var greeksHtml = '';
    if (g) {
      var teCol = g.tEdge >= 0.15 ? 'green' : g.tEdge >= 0.05 ? 'amber' : 'red';
      var grCol = g.gMag < 0.80 ? 'green' : g.gMag < 1.25 ? 'amber' : 'red';
      var dsCol = g.dsATR > 0.50 ? 'green' : g.dsATR > 0.25 ? 'amber' : 'red';
      greeksHtml = '<div class="section"><div class="section-title">Trade Survivability</div>' +
        '<div class="row"><span class="label">Theta Edge</span><span class="value ' + teCol + '">' + g.tEdge.toFixed(3) + ' \u2014 ' + g.tEdgeSignal + '</span></div>' +
        '<div class="row"><span class="label">Move cost (days of decay)</span><span class="value ' + grCol + '">' + g.gMag.toFixed(2) + ' \u2014 ' + g.gRiskSignal + '</span></div>' +
        '<div class="row"><span class="label">Max tolerable move</span><span class="value ' + dsCol + '">' + g.dsMax.toFixed(1) + ' pts (' + (g.dsATR * 100).toFixed(0) + '% ATR) \u2014 ' + g.dsSignal + '</span></div>' +
        (g.sweetSpot ? '<div style="margin-top:6px;font-size:11px;color:var(--c-3fb950);font-weight:600">\uD83C\uDFAF SWEET SPOT</div>' : '') +
        '</div>';
    }

    var signalsHtml = '';
    if (is0) {
      signalsHtml = '<div class="row"><span class="label">Direction</span><span class="value ' + (r.dirScore > 0 ? 'green' : r.dirScore < 0 ? 'red' : 'white') + '">' + r.dirLabel + '</span></div>' +
        '<div class="row"><span class="label">Move consumed</span><span class="value white">' + (r.moveConsumed !== undefined ? (r.moveConsumed * 100).toFixed(0) + '%' : '--') + '</span></div>' +
        '<div class="row"><span class="label">Regime</span><span class="value white">' + r.regime + '</span></div>' +
        '<div class="row"><span class="label">VIX gap</span><span class="value white">' + (r.vixGap * 100).toFixed(1) + '% \u2014 ' + r.vixGrade + '</span></div>' +
        '<div class="row"><span class="label">Compression</span><span class="value white">' + (r.comp !== null ? r.comp.toFixed(2) : '--') + '</span></div>';
    } else {
      signalsHtml = '<div class="row"><span class="label">IVR</span><span class="value white">' + (r.ivrBand || '--') + '</span></div>' +
        '<div class="row"><span class="label">IV/HV</span><span class="value white">' + (r.ivhvRatio ? r.ivhvRatio.toFixed(2) : '--') + '</span></div>' +
        '<div class="row"><span class="label">Regime</span><span class="value white">' + r.regime + '</span></div>';
    }

    // Date and time on the summary, in ET — the session the trade belongs to, not the
    // browser's timezone. A filed summary with no timestamp is unfileable: two tickets
    // on the same underlying and structure are indistinguishable a week later, and the
    // printed date is also what the browser puts in the PDF filename by default.
    // The SESSION the trade belongs to, which after the close is not the same as the
    // calendar day in ET. Both go on the ticket: the session date is what files it,
    // the wall clock is what tells you when you looked at it, and when they disagree
    // saying so is the whole point.
    //
    // Oct 2026: the session is the TICKET's (logged, else when its tab was opened or
    // last priced live), not the print instant's. Printed after the close, a ticket
    // built during Monday's session was being dated Tuesday. Every time on the page
    // is New York time; the computer's own clock appears once, labelled.
    var _ses = ticketSession({ loggedAt: loggedAt, createdAt: createdAt,
      pricedAt: dataFresh && (dataFresh.pulledAt || dataFresh.asOf) });
    var _now = tradingSession();
    var _printDate = _ses.dateISO;
    var _sesLong = fmtSessionDate(_ses.dateISO);
    var _nowLong = fmtSessionDate(_now.etDateISO, { weekday: 'short', day: 'numeric', month: 'short' });
    var _localNow = new Date().toLocaleString('en-AU', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false });
    var _basisTxt = { logged: 'logged ', opened: 'opened ', priced: 'priced ', now: '' }[_ses.basis] || '';
    var _basisAt = _ses.basis === 'logged' ? loggedAt : _ses.basis === 'opened' ? createdAt
      : _ses.basis === 'priced' ? (dataFresh && (dataFresh.pulledAt || dataFresh.asOf)) : null;
    var _basisClock = _basisAt ? tradingSession(new Date(_basisAt)).etTime + ' ET' : '';
    var _printStamp = (_basisTxt && _basisClock ? 'Ticket ' + _basisTxt + _basisClock + ' \u00b7 ' : '')
      + 'printed ' + _now.etTime + ' ET ' + _nowLong
      + ' \u00b7 your computer: ' + _localNow.replace(/,/g, '');

    var html = '<!DOCTYPE html><html><head><title>' + underlying + ' ' + effectiveStrat + ' — ' + _printDate + ' NY session</title>' +
      '<style>' +
      'body{font-family:-apple-system,sans-serif;max-width:700px;margin:40px auto;color:var(--c-e6edf3);background:var(--c-0d1117);padding:20px}' +
      'h1{font-size:22px;margin-bottom:4px}' +
      'h2{font-size:14px;color:var(--c-a8b2be);font-weight:400;margin-top:0}' +
      '.decision{font-size:13px;font-weight:700;text-transform:uppercase;letter-spacing:0.05em;color:' + dcColor + ';margin-bottom:4px}' +
      '.override{display:inline-block;font-size:10px;font-weight:600;padding:2px 8px;border-radius:4px;background:var(--c-9e6a03);color:#fff;margin-left:8px}' +
      '.section{margin-top:20px;padding-top:12px;border-top:1px solid var(--c-21262d)}' +
      '.section-title{font-size:11px;text-transform:uppercase;letter-spacing:0.06em;color:var(--c-a8b2be);margin-bottom:8px}' +
      '.row{display:flex;justify-content:space-between;padding:3px 0;font-size:13px}' +
      '.row .label{color:var(--c-a8b2be)}.row .value{font-weight:600;font-family:monospace}' +
      '.green{color:var(--c-3fb950)}.red{color:var(--c-f85149)}.amber{color:var(--c-d29922)}.white{color:var(--c-e6edf3)}' +
      '.leg{display:inline-block;padding:4px 10px;border-radius:6px;font-size:12px;font-weight:700;font-family:monospace;margin:2px 4px 2px 0}' +
      '.leg-short{background:var(--c-8b2025);color:var(--c-f85149)}.leg-long{background:var(--c-0d2818);color:var(--c-3fb950)}' +
      '.warn{font-size:12px;color:var(--c-d29922);margin:2px 0}' +
      '.timestamp{font-size:11px;color:var(--c-8b949e);margin-top:24px}' +
      '@media print{body{background:#fff;color:var(--c-1a1a1a)}.leg-long{color:#1a7f37}.leg-short{color:#cf222e}}' +
      '</style></head><body>' +
      '<div class="decision">' + effectiveDecision + (isOverride ? '<span class="override">MANUAL OVERRIDE</span>' : '') + '</div>' +
      '<h1>' + underlying + ' \u2014 ' + effectiveStrat + ' \u2014 ' + r.contracts + ' contract' + (r.contracts !== 1 ? 's' : '') + '</h1>' +
      '<div style="font-size:15px;font-weight:600;color:var(--c-c9d1d9);margin:2px 0 4px">' + _sesLong + ' \u00b7 New York session</div>' +
      '<div style="font-size:12px;color:var(--c-8b949e);margin-bottom:6px">' + _printStamp + '</div>' +
      '<h2>' + (is0 ? r.dirLabel : r.outlook || '') + ' \u2014 max loss $' + (r.maxRisk ? r.maxRisk.toFixed(0) : '0') + '</h2>' +
      (r.tradeConfidence != null ?
        '<div style="margin-top:12px;padding:12px 16px;border-radius:8px;background:' + confBg + ';border:1px solid ' + confClr + '">' +
          '<div style="display:flex;align-items:center;gap:12px">' +
            '<span style="font-size:11px;text-transform:uppercase;letter-spacing:0.06em;color:var(--c-a8b2be)">Trade Confidence</span>' +
            '<span style="font-size:22px;font-weight:800;font-family:monospace;color:' + confClr + '">' + r.tradeConfidence + '<span style="font-size:12px;color:var(--c-a8b2be)">/100</span></span>' +
            '<span style="font-size:11px;font-weight:700;padding:2px 10px;border-radius:10px;background:' + confClr + ';color:var(--c-0d1117);text-transform:uppercase;letter-spacing:0.04em">' + r.confidenceTier + '</span>' +
          '</div>' +
          '<div style="font-size:12px;color:var(--c-c9d1d9);margin-top:5px">' + r.confidenceDriver + '</div>' +
          ((r.confConflicts && r.confConflicts.length) ?
            '<div style="margin-top:7px;display:flex;flex-wrap:wrap;gap:6px">' +
            r.confConflicts.map(function(c){
              return '<span title="' + c.label.replace(/"/g,'') + '" style="font-size:10px;font-weight:600;padding:2px 8px;border-radius:4px;background:' + (c.severity==='high'?'var(--c-3d1418)':'var(--c-2a2410)') + ';color:' + (c.severity==='high'?'var(--c-f85149)':'var(--c-d29922)') + '">\u26a0 ' + c.tag + '</span>';
            }).join('') + '</div>' : '') +
        '</div>' : '') +
      '<div style="display:flex;gap:20px;margin-top:8px;font-size:12px">' +
        '<div style="padding:6px 12px;border-radius:6px;background:' + sBg + ';border:1px solid ' + sClr + '">' +
          '<span style="color:var(--c-a8b2be)">Setup Quality</span> <span style="color:' + sClr + ';font-weight:700;font-family:monospace">' + r.setup + ' ' + r.setupScore + '/100</span>' +
        '</div>' +
        '<div style="padding:6px 12px;border-radius:6px;background:var(--c-161b22);border:1px solid var(--c-30363d)">' +
          '<span style="color:var(--c-a8b2be)">Adj Kelly</span> <span style="color:' + (r.kellyOverRisk ? 'var(--c-f85149)' : 'var(--c-3fb950)') + ';font-weight:700;font-family:monospace">$' + (r.kellyDollar ? r.kellyDollar.toFixed(0) : '0') + ' (' + (r.adjustedKelly ? (r.adjustedKelly*100).toFixed(1) : '0') + '%)</span>' +
        '</div>' +
        '<div style="padding:6px 12px;border-radius:6px;background:var(--c-161b22);border:1px solid var(--c-30363d)">' +
          '<span style="color:var(--c-a8b2be)">Fair Value</span> <span style="color:' + (r.fairValueScore >= 80 ? 'var(--c-3fb950)' : r.fairValueScore >= 70 ? 'var(--c-d29922)' : 'var(--c-f85149)') + ';font-weight:700;font-family:monospace">' + r.fairValueScore + '/100 ' + r.fairValueGrade + '</span>' +
        '</div>' +
        '<div style="padding:6px 12px;border-radius:6px;background:var(--c-161b22);border:1px solid var(--c-30363d)">' +
          '<span style="color:var(--c-a8b2be)">Score</span> <span style="color:' + dcColor + ';font-weight:700;font-family:monospace">' + compositeScore + '/100</span>' +
        '</div>' +
      '</div>' +
      (warningsHtml ? '<div style="margin-top:10px;padding:8px 12px;background:var(--c-1f1a0d);border:1px solid var(--c-9e6a03);border-radius:6px">' + warningsHtml + '</div>' : '') +
      '<div style="margin-top:12px">' + legsHtml + '</div>' +
      (variantTxt ? '<div style="font-size:11px;color:var(--c-a8b2be);margin-top:4px">' + variantTxt + '</div>' : '') +
      (r.wingTxt ? '<div style="font-size:11px;color:var(--c-a8b2be);margin-top:4px">' + r.wingTxt + '</div>' : '') +
      (is0 && r.holdToExpiry ? '<div style="font-size:11px;color:var(--c-a8b2be);margin-top:4px"><b>Expiry:</b> ' + r.holdToExpiry.label + ' — ' + r.holdToExpiry.note + '</div>' : '') +
      (r.behaviour ? '<div style="font-size:12px;color:var(--c-a8b2be);margin-top:8px;font-style:italic">Profit if: ' + r.behaviour + '</div>' : '') +
      '<div class="section"><div class="section-title">Setup Quality</div>' + criteriaHtml + '</div>' +
      (r.payoff ? '<div class="section"><div class="section-title">Payoff at Expiry</div>' +
      '<div class="row"><span class="label">Max profit</span><span class="value green">$' + r.payoff.maxProfit.toFixed(0) + '</span></div>' +
      '<div class="row"><span class="label">Max loss</span><span class="value red">$' + r.payoff.maxLoss.toFixed(0) + '</span></div>' +
      '<div class="row"><span class="label">Breakeven(s)</span><span class="value white">' + (r.payoff.breakevens.length > 0 ? r.payoff.breakevens.map(function(b){return b.toFixed(1)}).join(', ') : '--') + '</span></div>' +
      '<div class="row"><span class="label">Profit band</span><span class="value white">' + (r.payoff.profitBandWidth > 0 ? r.payoff.profitBandLow.toFixed(0) + '\u2013' + r.payoff.profitBandHigh.toFixed(0) + ' (' + r.payoff.profitBandWidth.toFixed(0) + ' pts)' : '--') + '</span></div>' +
      '</div>' : '') +
      (r.priceCheck ? '<div class="section"><div class="section-title">Entry Price</div>' +
        '<div class="row"><span class="label">' + (r.priceCheck.cost >= 0 ? 'Paying' : 'Receiving') +
          '</span><span class="value white">' + Math.abs(r.priceCheck.cost).toFixed(2) + '</span></div>' +
        '<div class="row"><span class="label">Modelled fair at spot</span><span class="value white">' +
          r.priceCheck.fair.toFixed(2) + '</span></div>' +
        '<div class="row"><span class="label">Possible range for these strikes</span><span class="value white">' +
          r.priceCheck.bareMin.toFixed(2) + ' to ' + r.priceCheck.bareMax.toFixed(2) + '</span></div>' +
        (r.priceCheck.ratio != null
          ? '<div class="row"><span class="label">vs fair</span><span class="value ' +
            (r.priceCheck.ratio >= 1.30 ? 'red' : r.priceCheck.ratio >= 1.15 ? 'amber' : 'green') + '">' +
            r.priceCheck.ratio.toFixed(2) + '\u00d7' +
            (r.priceCheck.ratio > 1.05 ? ' \u2014 must appreciate ' + (r.priceCheck.cost - r.priceCheck.fair).toFixed(2) + ' to break even' : '') +
            '</span></div>'
          : '') +
        '</div>' : '') +
      // When the value arrives. A printed ticket that shows the payoff but not its
      // timing invites exactly the plan that collects a tenth of it.
      (accrual ? '<div class="section"><div class="section-title">When the Value Arrives ('
        + accrual.sessionsLeft.toFixed(2) + ' sessions left, body ' + accrual.bodyStrike + ')</div>' +
        (accrual.outToday && accrual.outToday.pct != null
          ? '<div class="row"><span class="label">Out at today\u2019s 15:00</span><span class="value '
            + (accrual.outToday.pct >= 60 ? 'green' : accrual.outToday.pct >= 30 ? 'amber' : 'red') + '">'
            + accrual.outToday.pct.toFixed(0) + '% of the move \u2014 ' + accrual.outToday.verdict + '</span></div>'
          : '') +
        accrual.rows.map(function (row, i) {
          return '<div class="row"><span class="label">' + row.label + '</span><span class="value white">'
            + row.atBody.toFixed(2) + ' (' + (row.pctOfMax == null ? '--' : row.pctOfMax.toFixed(0) + '%')
            + ')' + (i && row.shareOfRemaining != null ? ' \u00b7 ' + row.shareOfRemaining.toFixed(0) + '% of the move' : '')
            + '</span></div>';
        }).join('') +
        '</div>' : '') +
      '<div class="section"><div class="section-title">Sizing (Sharpe-Adjusted Kelly)</div>' +
      '<div class="row"><span class="label">Contracts</span><span class="value white">' + r.contracts + '</span></div>' +
      '<div class="row"><span class="label">Adj Kelly $</span><span class="value ' + (r.kellyOverRisk ? 'red' : 'green') + '">$' + (r.kellyDollar ? r.kellyDollar.toFixed(0) : '0') + '</span></div>' +
      '<div class="row"><span class="label">Raw Kelly</span><span class="value white">' + (r.rawKelly ? (r.rawKelly*100).toFixed(1) : '0') + '%</span></div>' +
      '<div class="row"><span class="label">Vol factor</span><span class="value white">' + (r.sizingModel === 'noVix' ? 'not applied (45DTE)' : r.volFactor ? r.volFactor.toFixed(2) : '--') + '</span></div>' +
      '<div class="row"><span class="label">Sharpe factor</span><span class="value white">' + (r.sharpeFactor ? r.sharpeFactor.toFixed(2) : '--') + '</span></div>' +
      '<div class="row"><span class="label">EV / trade' + (r.evBasis ? ' <span style="opacity:0.6;font-size:9px">(' + (r.evBasis.mode==='measured'?'measured':'est') + ')</span>' : '') + '</span><span class="value ' + (r.ev > 0 ? 'green' : 'red') + '">$' + (r.ev ? r.ev.toFixed(0) : '0') + '</span></div>' +
      '<div class="row"><span class="label">POP margin</span><span class="value ' + (r.popMargin >= 1.5 ? 'green' : r.popMargin >= 1.0 ? 'amber' : 'red') + '">' + (r.popMargin ? r.popMargin.toFixed(2) : '--') + 'x</span></div>' +
      '</div>' +
      greeksHtml +
      '<div class="section"><div class="section-title">Fair Value Score — ' + r.fairValueScore + '/100 (' + r.fairValueGrade + ')</div>' +
      '<div class="row"><span class="label">Volatility (IV/HV)</span><span class="value white">' + r.volScore + '/100 — ' + r.volGrade + '</span></div>' +
      '<div class="row"><span class="label">Structure</span><span class="value white">' + r.structScore + '/100 — ' + r.structGrade + '</span></div>' +
      '<div class="row"><span class="label">Regime</span><span class="value white">' + r.regimeScore + '/100 — ' + r.regimeGrade + '</span></div>' +
      '</div>' +
      '<div class="section"><div class="section-title">Signals</div>' + signalsHtml + '</div>' +
      '<div class="timestamp">Generated ' + new Date().toLocaleString('en-AU') + ' \u2014 Shadowbook Decision Engine</div>' +
      '</body></html>';

    var win = window.open('', '_blank');
    if (win) {
      // The pop-up has no stylesheet: give it the theme's colour values.
      win.document.write(html.replace('</head>', '<style>' + themeVarsCss() + '</style></head>'));
      win.document.close();
      win.focus();
      setTimeout(function() { win.print(); }, 500);
    }
  }

  // Build a condensed plain-text summary of the engine's analysis for the notes
  // field — captures what the setup looked like at trade time.
  // Confidence chips and the warnings/notices stack. Rendered under the price map when
  // there is one (so the strikes get the left column to themselves), else in the left
  // column. (Oct 2026.)
  // The strikes, their expiry pickers and checks (Zone 1b), on the verdict band in Solid
  // and under the ticket's title in the Vision board (24 Nov 2026).
  function renderStrikeControls() {
    return (<>
        {/* Zone 1b — strike chips (compact mono) with wing-distance appended inline */}
        {r.legs.length > 0 && (
          <div style={{marginTop:8}}>
            {/* Vertical position variants. Picking one rebuilds the structure as a single
                unambiguous two-leg spread and everything downstream — EV, P(max loss),
                Kelly, payoff, Log trade, Print summary — recomputes from it. `rr` is a
                CEILING derived from the long leg's intrinsic value, so the real fill is
                worse; it is shown because the engine cannot price the debit and the cost
                of shifting into the money is otherwise invisible until the fill. */}
            {r.vertVariants && (
              <StrikeChoices variants={r.vertVariants} active={strikesBuiltBy === 'Delta' ? 'delta' : strikesBuiltBy === 'Manual' ? null : (r.vertVariant || 'engine')}
                strat={r.legStrat} plan={r.deltaPlan} check={r.deltaCheck} emRem={r.emRemaining}
                onPick={chooseVertical} fetching={fetchingGreeks || applyingDelta} deltaDefault={vertPick !== 'em'} />
            )}
            {false ? (
              <div />            ) : (
              // The trade on one line, low strike to high, order-ticket style
              // (+751P −2×754P +756P). Wing distance moves to the ⓘ tooltip. (Oct 2026.)
              <div data-testid="strike-line" style={{display:'flex',flexWrap:'nowrap',gap:6,alignItems:'center',minWidth:0}}>
                {r.legs.map((l,i) => ({ l, i })).sort((a, b) => (a.l.strike - b.l.strike)
                  || String(legExpiryOf(a.l) || '').localeCompare(String(legExpiryOf(b.l) || ''))).map(({ l, i }) => (
                  <StrikeChip key={i} leg={l} idx={i} engineStrike={r.engineLegs?.[i]?.strike} compact fill
                    expiryTag={legExpiryOf(l) ? fmtExpiry(legExpiryOf(l)) : null}
                    step={strikeStep} onCommit={commitStrike}
                    ladderOpen={ladder?.idx === i} ladder={ladder} outcomes={ladder?.idx === i ? ladderOutcomes : null}
                    onOpenLadder={toggleLadder} onCloseLadder={closeLadder} onRetryLadder={retryLadder} />
                ))}
                {(r.wingTxt || r.strikeLine) && (
                  <span title={r.wingTxt || r.strikeLine} aria-label={'Strike placement: ' + (r.wingTxt || r.strikeLine)}
                    style={{flex:'none',fontSize:12.5,color:'var(--c-8b949e)',cursor:'help',padding:'0 4px'}}>ⓘ</span>
                )}
              </div>
            )}
            {!is0 && r.legStrat === 'Ratio spread' && (
              <RatioPicker spec={ratioSpec} legs={r.legs} onChange={changeRatio} outlook={i45.outlook} />
            )}
            {is0 && listedChain && listedChain.mode === '0' && (() => {
              const note = listedStrikeNote(listedChain, todayYmd, r.legs, r.listedFit);
              return note ? <div data-testid="listed-note-0dte" style={{marginTop:6,fontSize:12.5,color: r.listedFit && r.listedFit.skipped || listedChain.err ? 'var(--c-d29922)' : 'var(--c-8b949e)'}}>
                {fmtExpiry(todayYmd)} · {note}</div> : null;
            })()}
            {!is0 && !isTimeSpread && singleExp && (
              <SingleExpiryPicker today={todayYmd} list={expList} sel={singleExp} onPick={pickSingle}
                source={chainOk ? 'chain' : (chainExp && chainExp.err) ? 'fallback:' + chainExp.err : chainExp ? 'fallback' : 'loading'}
                strikeNote={listedStrikeNote(listedChain, singleExp, r.legs, r.listedFit)} />
            )}
            {isTimeSpread && nearExp && (
              <ExpiryPicker today={todayYmd} list={expList} near={nearExp} far={farExp}
                onNear={pickNear} onFar={pickFar} isDiagonal={/diagonal/i.test(effectiveStrat || '')}
                source={chainOk ? 'chain' : (chainExp && chainExp.err) ? 'fallback:' + chainExp.err : chainExp ? 'fallback' : 'loading'} />
            )}
            {editedCount > 0 && (
              <div style={{marginTop:4,fontSize:12.5,color:'var(--c-d29922)'}}>
                ✎ {editedCount} leg{editedCount>1?'s':''} edited ·{' '}
                <span onClick={resetStrikes} title="Clear every hand-edited strike and take the engine's suggestion back"
                  style={{textDecoration:'underline',cursor:'pointer'}}>reset to engine</span>
              </div>
            )}
            {(() => {
              // Unequal condor / iron-fly wings: TWS lists them as a custom combo, not an
              // iron condor, and max loss is set by the wider wing. (Oct 2026.)
              const L = r.legs || [];
              if (L.length !== 4 || !/Iron Condor|Iron butterfly|Chicken condor/i.test(r.legStrat || '')) return null;
              const ks = L.map(l => l.strike).slice().sort((a, b) => a - b);
              const wp = ks[1] - ks[0], wc = ks[3] - ks[2];
              if (!(wp > 0 && wc > 0) || Math.abs(wp - wc) < 1e-9) return null;
              return (
                <div data-testid="unequal-wings" style={{marginTop:4,fontSize:12.5,color:'var(--c-d29922)'}}>
                  ⚠ Wings are {wp} and {wc} wide — TWS shows unequal wings as a custom combo, not an iron condor, and max loss is set by the {Math.max(wp, wc)}-wide side.
                </div>
              );
            })()}
            {r.strikeOrderWarning && (
              <div style={{marginTop:4,fontSize:12.5,color:'var(--c-f85149)'}}>⚠ {r.strikeOrderWarning}</div>
            )}
            {r.flyBand && r.flyBand.pInside != null && <FlyBandLine band={r.flyBand} />}
            {r.deltaCheck && r.legs.length > 0 && (
              <DeltaStrip strat={r.legStrat} check={r.deltaCheck} plan={r.deltaPlan} method={strikeMethod[bag]} hideMethod={!!r.vertVariants}
                onMethod={setStrikeMethod} builtBy={strikesBuiltBy}
                confirmed={!!(deltaMatches && deltaApplied && deltaApplied.confirmed)}
                pop={fv(secBag, 'pop')} legs={r.legs}
                onFetch={handleFetchGreeks} fetching={fetchingGreeks}
                onApply={() => setStrikeMethod('delta')} applying={applyingDelta} onBack={() => setStrikeMethod('em')} />
            )}
          </div>
        )}

    </>);
  }
  function renderSideStack() {
    return (<div style={{display:'flex',flexDirection:'column',gap:10}}>
            {!r.hardBlocker && (
              <div style={{display:'flex',flexWrap:'wrap',gap:8,alignItems:'center'}}>
                {r.tradeConfidence != null && (
                  <span title={r.confidenceDriver}
                    style={{display:'inline-flex',alignItems:'center',gap:6,padding:'4px 10px',borderRadius:6,background:'color-mix(in srgb, var(--c-e6edf3) 5%, transparent)',fontSize:13,color:'var(--c-e6edf3)'}}>
                    <span style={{width:7,height:7,borderRadius:'50%',background:confClr}} />
                    Confidence: {String(r.confidenceTier || '').toLowerCase()} <span className="mono" style={{color:'var(--c-8b949e)'}}>{r.tradeConfidence}</span>
                  </span>
                )}
                {(r.confConflicts || []).map((c,i) => (
                  <span key={i} title={c.label} style={{fontSize:12.5,fontWeight:600,padding:'4px 9px',borderRadius:6,
                    background:c.severity==='high'?'var(--c-3d1418)':'var(--c-2a2410)',color:c.severity==='high'?'var(--c-f85149)':'var(--c-d29922)'}}>⚠ {c.tag}</span>
                ))}
              </div>
            )}

        {/* Zone 3b — blockers, warnings and notices (Aug 2026)
            These existed in the engine from the start but were rendered NOWHERE on the
            ticket: they reached only the Print summary and the logged trade notes, so
            every warning the engine raised was invisible at the moment of the decision.
            Three tiers, because they mean different things:
              blockers — the trade is not takeable as configured
              warnings — takeable, but they downgrade the decision
              notices  — facts about the DATA, never about the trade; they never gate */}
        {(r.warnings?.length > 0 || r.notices?.length > 0) && (() => {
          const warns = r.warnings || [], notes = r.notices || [];
          const isEventW = w => /FOMC|CPI|payroll|Employment|PPI|PCE|ISM|minutes|released|lands (INSIDE|after)|before expiry|final week/i.test(w);
          const nEvent = warns.filter(isEventW).length;
          const nWarn = warns.length - nEvent;
          const parts = [];
          if (nWarn) parts.push(`\u26a0 ${nWarn} warning${nWarn > 1 ? 's' : ''}`);
          if (nEvent) parts.push(`\ud83d\udcc5 ${nEvent} event${nEvent > 1 ? 's' : ''}`);
          if (notes.length) parts.push(`${notes.length} notice${notes.length > 1 ? 's' : ''}`);
          return (
          <div style={{display:'flex',flexDirection:'column',gap:6}}>
            {showAdvisories && r.warnings?.map((w,i) => {
              // Event warnings earn a distinct colour: they are the only ones that are
              // about the calendar rather than the structure, and they are actionable
              // in a different way — you wait, or you size down, you do not re-strike.
              const isEvent = /FOMC|CPI|payroll|Employment|PPI|PCE|ISM|minutes|released|lands (INSIDE|after)|before expiry|final week/i.test(w);
              return (
                <div key={'w'+i} style={{fontSize:13,lineHeight:1.45,padding:'6px 10px',borderRadius:6,
                  background: isEvent ? 'var(--c-1a1726)' : 'var(--c-1f1a0d)',
                  border:`1px solid ${isEvent ? 'var(--c-4b3f7a)' : 'var(--c-9e6a03)'}`,
                  color: isEvent ? 'var(--c-b9a7ff)' : 'var(--c-d29922)'}}>
                  {isEvent ? '📅' : '⚠'} {w}
                </div>
              );
            })}
            {showAdvisories && r.notices?.map((n,i) => (
              <div key={'n'+i} title="A fact about the calendar data, not about this trade — it does not affect the decision."
                style={{fontSize:12.5,lineHeight:1.45,padding:'5px 10px',borderRadius:6,
                  background:'var(--c-0d1117)',border:'1px solid var(--c-21262d)',color:'var(--c-a8b2be)'}}>
                {n}
              </div>
            ))}
            {parts.length > 0 && (
              <div onClick={() => setShowAdvisories(v => !v)} role="button" tabIndex={0}
                onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') setShowAdvisories(v => !v); }}
                title={showAdvisories ? 'Collapse' : parts.join(' \u00b7 ')}
                style={{fontSize:12.5,lineHeight:1.45,padding:'5px 10px',borderRadius:6,cursor:'pointer',
                  userSelect:'none',background:'var(--c-161b22)',border:'1px solid var(--c-30363d)',color:'var(--c-a8b2be)',
                  display:'flex',alignItems:'center',gap:8}}>
                <span style={{color:'var(--c-a8b2be)'}}>{showAdvisories ? '\u25be' : '\u25b8'}</span>
                <span>{parts.join(' \u00b7 ')}</span>
                <span style={{marginLeft:'auto',color:'var(--c-8b949e)'}}>{showAdvisories ? 'hide' : 'show'}</span>
              </div>
            )}
          </div>
          );
        })()}
    </div>);
  }

  function buildTradeSummary() {
    const inp = is0 ? i0 : i45;
    const ncd = parseFloat(inp.netCreditDebit) || 0;
    const lines = [];
    lines.push(`${inp.underlying} — ${effectiveStrat} — ${r.contracts}x  [${is0?'0DTE':'45DTE'}]`);
    lines.push(`Setup: ${r.setup} ${r.setupScore}/100 · Composite ${compositeScore}/100 · FV ${r.fairValueScore}/100 (${r.fairValueGrade})`);
    if (r.tradeConfidence != null) {
      lines.push(`Confidence: ${r.tradeConfidence}/100 (${r.confidenceTier}) — ${r.confidenceDriver}`);
      if (r.confConflicts?.length) lines.push(`Conflicts: ${r.confConflicts.map(c=>c.tag).join(', ')}`);
    }
    if (isOverride) lines.push(`Override: engine picked ${r.bestStrat}, logged ${effectiveStrat}`);
    // Which vertical position was actually traded. Without this the log cannot tell an
    // ITM-shifted spread from the engine's own — the strikes alone do not say why.
    if (r.vertVariants) {
      const v = r.vertVariants.find(x => x.id === (r.vertVariant || 'engine'));
      if (v) lines.push(`Position: ${v.label}${v.shift > 0 ? ` — slid ${v.shift.toFixed(2)} pts toward the money (1 × EM remaining), width unchanged` : ' — engine strikes'}`
        + (v.rrCeil != null ? ` · max profit ≤ ${v.maxProfitCeil.toFixed(2)} against ${v.intrinsic.toFixed(2)} intrinsic (${v.rrCeil.toFixed(2)}:1 ceiling)` : ''));
    }
    lines.push(`Strikes: ${r.legs.map(l=>`${l.strike} ${l.label}`).join(' | ')}`);
    if (Array.isArray(r.engineLegs) && r.engineLegs.length === r.legs.length
        && r.legs.some((l,i)=>l.strike!==r.engineLegs[i].strike)) {
      lines.push(`Engine strikes (${strikesBuiltBy === 'Delta' ? 'EM, before delta strikes' : 'before hand edits'}): ${r.engineLegs.map(l=>l.strike).join(' / ')}`);
    }
    if (r.deltaCheck && r.deltaCheck.applicable) {
      const dc = r.deltaCheck;
      lines.push(`Strikes by: ${strikesBuiltBy}${strikesBuiltBy === 'Delta' && !(deltaApplied && deltaApplied.confirmed) ? ' (estimated)' : ''}`
        + (dc.haveGreeks ? ` · short deltas ${shortDeltaSummary(dc)}` : ' · short deltas not fetched')
        + (dc.impliedPop != null ? ` · POP by delta ~${(dc.impliedPop * 100).toFixed(0)}%` : '')
        + (dc.suspended ? ' · delta check off (final hour)' : ''));
    }
    if (r.skewNote) lines.push(r.skewNote);
    if (is0 && r.holdToExpiry) lines.push(`Expiry: ${r.holdToExpiry.label} — ${r.holdToExpiry.note}`);
    lines.push(`${ncd>0?`Credit $${ncd.toFixed(2)}`:ncd<0?`Debit $${Math.abs(ncd).toFixed(2)}`:''} · POP ${inp.pop||'--'}% · Win $${inp.win||'--'} · Risk $${inp.risk||'--'}`);
    lines.push(`Sizing: Kelly ${(r.adjustedKelly*100).toFixed(1)}% · ${r.contracts} contract${r.contracts!==1?'s':''} · EV $${r.ev?.toFixed(0)||0}${r.ev<0?' (negative)':''}`);
    if (r.evBasis?.pMaxLoss != null) lines.push(`P(max loss): ${(r.evBasis.pMaxLoss*100).toFixed(1)}% (${r.evBasis.pMaxLossSource||'model'})`);
    if (r.evBasis?.winBreakeven != null) lines.push(`Win needed for EV=0: $${r.evBasis.winBreakeven}`);
    // Key signals
    if (is0) {
      lines.push(`Signals: ${r.dirLabel} · ${r.trendPattern||'--'} · Regime ${r.regime} · Move ${r.moveConsumed!==undefined?(r.moveConsumed*100).toFixed(0)+'%':'--'} · VIX gap ${(r.vixGap*100).toFixed(1)}%`);
    } else {
      lines.push(`Signals: IVR ${r.ivrBand||'--'} · IV/HV ${r.ivhvRatio?r.ivhvRatio.toFixed(2):'--'} · Regime ${r.regime}`);
    }
    // 0DTE greeks carry tEdge/gRisk; 45DTE carries the move-vs-decay edge ratio. This
    // line read the 0DTE fields on both, so every 45DTE log with greeks threw before
    // writing anything — the Log button did nothing. (Oct 2026.)
    const g = r.greeks, f2 = v => (typeof v === 'number' && isFinite(v) ? v.toFixed(2) : '--');
    if (g && is0) lines.push(`Survivability: ${g.thetaPaid ? 'Decay cost' : 'Theta edge'} ${f2(g.tEdge)} (${g.tEdgeSignal || '--'}) · Gamma ${f2(g.gRisk)}${g.thetaPaid ? ' · PAYS decay' : ''}`);
    else if (g) lines.push(`Move vs decay: ${f2(g.edgeRatio)} (${g.edgeSignal || '--'}${g.edgePhase ? ', ' + g.edgePhase : ''}) over ${g.daysToExit ?? '--'} days to exit${g.thetaPaid ? ' · PAYS decay' : ''}`);
    if (r.warnings?.length) lines.push(`Warnings: ${r.warnings.join('; ')}`);
    return lines.filter(Boolean).join('\n');
  }

  // Log flow (Aug 2026): the old window.prompt is now an inline note input next
  // to the Log button. Confirm (button or Enter) logs the trade with the note;
  // Cancel or Escape closes the input and nothing is logged — the same abort
  // semantics the prompt's Cancel had, but without a blocking modal, and the
  // half-typed note is only lost, never the ticket.
  function handleLog() {
    if (!onLogTrade) return;
    if (!accountConfig?.id) {
      notify('Please select a specific account in the sidebar before logging a trade.');
      return;
    }
    setLogNote('');
    setWorkingOrder(!!stagedRef);   // an explicit choice each time — ticked only when this ticket was staged in TWS
    setLogNoteOpen(true);
  }
  // Fingerprint of what is on the ticket right now. Compared against the one captured
  // at log time so the "Logged" badge disappears the moment the ticket stops being the
  // trade that was written.
  const ticketSig = `${effectiveStrat}|${r.legs.map(l => l.strike).join('/')}|${r.contracts}|${ticketNet}`;
  const isLogged = !!loggedAt && loggedSig === ticketSig;

  // Anything that throws while building the row used to vanish into the click handler
  // and the button just did nothing. Say so instead, and leave the note open.
  function confirmLog() {
    try { confirmLogInner(); }
    catch (e) {
      console.error('Log trade failed:', e);
      setLogging(false);
      notify('Log trade failed before anything was written: ' + (e && e.message ? e.message : e) + ' — nothing was saved.');
    }
  }
  function confirmLogInner() {
    const inp = is0 ? i0 : i45;
    const engineSummary = buildTradeSummary();
    // One timestamp for the row AND the saved exit plan — it is the key the Sell
    // ticket looks the plan up by.
    const logTs = new Date().toISOString();
    // Overrides at log time: a 0DTE logged past the 11:00 cut-off is a late entry even
    // when it was keyed in TWS by hand, and "Log anyway" sets the blockers aside.
    let ovList = overrides;
    if (is0 && lateEntry0(nyMinutes())) ovList = addOverride(ovList, lateEntryOverride(nyMinutes(), 'logged'));
    if (!logGate.ok && logGate.anyway) ovList = addOverride(ovList, blockerOverride(blockers));
    if (ovList !== overrides) setOvr({ key: ovrKey, list: ovList });
    const ncdNow = fv(inp, 'netCreditDebit');
    const ncdSigned = signedNet(inp.netCreditDebit, cashType);
    const planPos = normalisePosition({ qty: r.contracts, qtyOpen: r.contracts, entryPrice: isFinite(ncdSigned) ? ncdSigned : ncdNow,
      maxProfit: fv(inp, 'win') ? r.contracts * fv(inp, 'win') : '', basis: (exitPlan && exitPlan.basis) || exitRuleFor(is0 ? '0DTE' : '45DTE', effectiveStrat).basis });
    const planBlock = (exitPlan && (exitPlan.rows?.length || exitPlan.hold) && ncdNow)
      ? '\n\n' + planText(planPos, exitPlan.rows || [], exitPlan.stopPct, planCloseBy(), !!exitPlan.hold) : '';
    const expiriesLine = isTimeSpread && nearExp && farExp
      ? `Expiries: sell ${fmtExpiry(nearExp)} ${nearExp.slice(0, 4)} (${dteBetween(todayYmd, nearExp)}d) / buy ${fmtExpiry(farExp)} ${farExp.slice(0, 4)} (${dteBetween(todayYmd, farExp)}d)\n`
      : '';
    // Legs with side, right and expiry (Oct 2026), so the 45DTE check-up and the
    // Portfolio Risk page can find the position when TWS has no match (the Wing
    // Strikes column is strikes only). 0DTE legs expire in today's session; a 45DTE
    // expiry here is the one PLANNED from the DTE unless the chain set it.
    const legsLine = r.legs && r.legs.length ? 'Legs: ' + r.legs.map(l => {
      const lb = String(l.label || '').toLowerCase();
      const q = (/short|sell/.test(lb) ? -1 : 1) * legQty(l);
      return `${q > 0 ? '+' : '-'}${Math.abs(q)} ${l.strike}${lb.includes('put') ? 'P' : 'C'} ${legExpiryOf(l) || (is0 ? tradingSession().yyyymmdd : deriveExpiryYYYYMMDD())}`;
    }).join(' / ') + '\n' : '';
    // Each leg's IV at entry (Oct 2026), when Fetch Greeks ran for this ticket: the
    // check-up values the entry with them, so a skew move shows as IV change instead
    // of P&L the model "can't explain".
    const lgRows = legGreeks && legGreeks.bag === (is0 ? '0' : '45') && Array.isArray(legGreeks.rows) ? legGreeks.rows : [];
    const ivLegs = (r.legs || []).map(l => {
      const lb = String(l.label || '').toLowerCase();
      const right = lb.includes('put') ? 'P' : 'C';
      const g = lgRows.find(x => Number(x.strike) === Number(l.strike) && x.right === right && Number(x.iv) > 0);
      return g ? `${l.strike}${right} ${Number(g.iv).toFixed(2)}` : null;
    });
    const legIvsLine = !isTimeSpread && ivLegs.length && ivLegs.every(Boolean) ? 'Leg IVs: ' + [...new Set(ivLegs)].join(' / ') + '\n' : '';
    // IVX at entry (Nov 2026): tastytrade's 0DTE expected move — 0.85 × the ATM straddle —
    // and the ≈1σ (16Δ) range from the same straddle, so trades can be reviewed against
    // how far the market priced the day at the moment of entry.
    const ivxLine = is0 && r.ivxEM > 0
      ? `IVX at entry: ±${r.ivxEM.toFixed(2)}${r.emIsStraddle ? ` · 16Δ ≈ ±${(r.ivxEM / 0.85 * 1.2533).toFixed(2)} (straddle)` : ' (estimated from VIX1D)'} · ${(() => { const m = nyMinutes(); return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')} ET`; })()}\n`
      : '';
    const fullNotes = expiriesLine + legsLine + legIvsLine + ivxLine + overridesLine(ovList) + versionLine() + '\n' + engineSummary + planBlock
      + '\n\n--- My notes ---\n'
      + (logNote.trim() || '(none)');
    setLogNoteOpen(false);
    setLogging(true);
    const sigAtLog = ticketSig;
    // onLogTrade resolves true only when the sheet confirmed the write, so "Logged"
    // never appears over a write that did not happen.
    Promise.resolve(onLogTrade({ engine:is0?'0DTE':'45DTE', underlying:inp.underlying,
      strategy:`${inp.underlying} - ${effectiveStrat} - ${r.contracts} contract${r.contracts!==1?'s':''}`,
      direction:effectiveDecision, contracts:r.contracts, kellyDollar:`$${r.kellyDollar?.toFixed(0)||0}`,
      popMargin:r.popMargin?`${r.popMargin.toFixed(2)}x`:'', setupScore:`${r.setupScore}/100`,
      setupGrade:r.setup, regime:r.regime, wingStrikes:r.legs.map(l=>l.strike).join(' / '),
      // Dual strike record: wingStrikes above is the FINAL legs (hand edits
      // included); engineStrikes is what the engine itself suggested. Identical
      // when nothing was edited.
      engineStrikes:((r.engineLegs && r.engineLegs.length ? r.engineLegs : r.legs).map(l=>l.strike).join(' / ')),
      // R-49: which method built the strikes, the shorts' live deltas, and the POP
      // those deltas imply — so the review can compare EM-built and delta-built trades.
      strikeMethod: strikesBuiltBy + (strikesBuiltBy === 'Delta' && !(deltaApplied && deltaApplied.confirmed) ? ' (estimated)' : ''),
      shortDeltas: r.deltaCheck && r.deltaCheck.haveGreeks ? shortDeltaSummary(r.deltaCheck) : '',
      impliedPop: r.deltaCheck && r.deltaCheck.impliedPop != null ? (r.deltaCheck.impliedPop * 100).toFixed(0) : '',
      marketBehaviour:r.behaviour,
      notes: fullNotes,
      price:fv(inp,'price'), vix:fv(inp,'vix'),
      vix1d:is0?fv(inp,'vix1d'):0, iv:is0?0:fv(inp,'iv'), ivr:is0?0:fv(inp,'ivr'),
      em:is0?fv(inp,'em'):0, timestamp:logTs,
      // Expiry-specific IV at log time (IVx Open, col AR): the per-leg average
      // from Fetch Greeks when it ran; 45DTE falls back to the typed IV. Blank
      // when nothing is known — never a fake zero.
      ivxOpen: (inp.ivx || (is0 ? '' : inp.iv) || ''),
      account: accountConfig?.id || '',
      // Open position greeks (already populated by Fetch Greeks or entered manually)
      delta:fv(inp,'delta'), theta:fv(inp,'theta'),
      gamma:fv(inp,'gamma'), vega:fv(inp,'vega'),
      // The trade as priced, and the engine's own verdict on it. Logged so a month of
      // reviews is a query rather than a stack of ticket PDFs. (Aug 2026.)
      netCreditDebit: fv(inp, 'netCreditDebit'),
      maxRisk: r.maxRisk ?? '',
      maxProfit: (r.contracts && fv(inp, 'win')) ? r.contracts * fv(inp, 'win') : '',
      ev: r.ev != null ? Math.round(r.ev) : '',
      confidence: r.tradeConfidence != null ? `${r.tradeConfidence}/100 ${r.confidenceTier}` : '',
      pMaxLoss: r.pMaxLoss != null ? `${(r.pMaxLoss * 100).toFixed(1)}%` : '',
      pMaxLossBasis: r.pMaxLossBasis
        ? `${r.pMaxLossBasis.emSrc} EM ${r.pMaxLossBasis.em.toFixed(1)} \u2192 \u03c3 ${r.pMaxLossBasis.sigma.toFixed(1)}`
        : '',
      cushionEM: r.holdToExpiry?.cushionEM != null ? r.holdToExpiry.cushionEM.toFixed(2) : '',
      // ── VWAP inputs and reads, persisted (Aug 2026) ──
      // Nothing VWAP-derived used to reach the sheet, so no logged trade could
      // ever be re-scored against a changed VWAP rule — the reason the Aug 2026
      // rework could not be validated against 11 weeks of history. These six
      // columns make the next such change answerable with a query instead of a
      // rebuild. Raw inputs first (so any future rule can be recomputed), then
      // the reads this build produced (so old and new can be compared directly).
      vwapAnchored: is0 ? fv(inp, 'vwap5') : '',
      vwapRoll30: is0 ? fv(inp, 'vwapRoll30') : '',
      vwapRoll30Prior: is0 ? fv(inp, 'vwapRoll30Prior') : '',
      vwapAccept: is0 && inp.vwapAccept !== '' && inp.vwapAccept != null ? inp.vwapAccept : '',
      vwapTrend: is0 ? (r.emaTrend ? `EMA ${r.emaTrend} · ` : '') + `${r.slope}${r.slopeDirection && r.slopeDirection !== 'flat' ? ` ${r.slopeDirection}` : ''}`
        + `${r.slope5?.shiftEM != null ? ` ${r.slope5.shiftEM >= 0 ? '+' : ''}${r.slope5.shiftEM.toFixed(2)}EM30` : ''}`
        + `${r.confirmed ? ' confirmed' : r.diverges ? ' diverges' : ''}` : '',
      vwapDistEM: is0 && r.vwapDistPctEM ? `${(r.vwapDistPctEM * 100).toFixed(0)}%` : '',
      // Expiry info for tracking
      dte: is0 ? '0DTE' : '45DTE',
      // The SESSION's expiry, not the UTC calendar date — logged from an Australian
      // morning the latter is the expiry that has already expired. Close dates
      // elsewhere in the app deliberately keep the UTC date: a close looks BACK at the
      // session that just ended, which is the one the UTC date already names.
      expiryDate: is0 ? tradingSession().dateISO : isoFromYmd(deriveExpiryYYYYMMDD()),
      // A working order: the limit that was SENT, and the moment it went in. The
      // limit is the one thing that tells the trade log to wait for fills instead of
      // assuming them, so it is written only when the order is actually resting —
      // and the net above stays what was ASKED until a fill replaces it.
      limitPrice: workingOrder ? (isFinite(ncdSigned) ? ncdSigned : ncdNow) : '',
      workingSince: workingOrder ? logTs : '',
      orderRef: workingOrder ? stagedRef : '',
      // The market when the order went in: the bridge's quote at staging, else the live
      // TWS price on the ticket. Blank when neither — never the model mid, which is
      // exactly what a paper fill far from the market would hide behind.
      ...(() => {
        const lc = liveNow && liveNow.lp && liveNow.lp.combo;
        if (stagedQuote && stagedQuote.mid != null) return { midAtSend: stagedQuote.mid, spreadAtSend: stagedQuote.spread ?? '' };
        if (lc && isFinite(lc.mid)) return { midAtSend: +(-lc.mid).toFixed(4), spreadAtSend: isFinite(lc.spread) ? lc.spread : '' };
        return { midAtSend: '', spreadAtSend: '' };
      })()
    }))
      .then(ok => {
        // Strictly true. A rejection, an explicit false, or a host that returns nothing
        // all leave the button alone — "Logged" is a claim about the sheet, so it needs
        // the sheet to have said yes, not merely the absence of a no.
        if (ok !== true) return;
        if (exitPlan && exitPlan.rows?.length) savePlan(logTs, { ...exitPlan, openAtSave: r.contracts });
        // Mark the verdict taken. Still best-effort — a failure here must never cost
        // you the trade you just logged — but it is no longer silent: the ticket says
        // so, and Save for review will write it on a second attempt.
        try {
          const sv = shadowPayload({ logged: true, decisionTs: logTs, overrides: ovList });
          if (sv && api.recordShadow) api.recordShadow(sv)
            .then(() => setShadowSave({ state: 'saved', at: Date.now(), msg: 'recorded as taken' }))
            .catch(err => setShadowSave({ state: 'error', at: Date.now(), msg: err.message || 'the server did not accept it' }));
        } catch (e) { /* best effort */ }
        setLoggedAt(Date.now());
        setLoggedSig(sigAtLog);
      })
      .finally(() => setLogging(false));
  }

  // ES overnight reference-date labels (ET). ES trades ~23h, so "close"/"open" are
  // reference times, not real session boundaries: prior close = prior weekday 16:00,
  // pre-open = today 08:45.
  const _nowET = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/New_York' }));
  const _esPreDate = _nowET;
  const _esPriorDate = new Date(_nowET);
  _esPriorDate.setDate(_esPriorDate.getDate() - 1);
  const _pdow = _esPriorDate.getDay();
  if (_pdow === 0) _esPriorDate.setDate(_esPriorDate.getDate() - 2);
  else if (_pdow === 6) _esPriorDate.setDate(_esPriorDate.getDate() - 1);
  const _fmtDM = (dt) => dt.toLocaleDateString('en-GB', { day: '2-digit', month: 'short' });
  // Bridge-supplied labels win: they name the bar each value was read from. The
  // date-arithmetic ones are only a fallback for old bridges / snapshot mode.
  const esBars = esMeta && esMeta.source === 'bars';
  const esPriorCloseLabel = esBars && esMeta.prior ? `ES ${esMeta.prior}` : `ES ${_fmtDM(_esPriorDate)} 16:00`;
  const esPreOpenLabel = esBars && esMeta.pre ? `ES ${esMeta.pre}` : `ES ${_fmtDM(_esPreDate)} 08:45`;

  // ── Vision board (Nov 2026) ── the top of the ticket as three columns; see VisionTicket.jsx.
  const vGrid = visionOn && !r.hardBlocker && Array.isArray(r.legs) && r.legs.length > 0;
  // ── 1 · VERDICT BAND (Oct 2026 redesign) ── one verdict, one score, one sentence of why.
  // Everything that used to sit here as tiles lives on the trade-choice cards or in the
  // evidence drawer below, so the band only ever answers "do I trade this?".
  const verdictBand = (
      <GlassSurface ref={decisionRef} data-testid="verdict-band"
        style={{background:vTone.bg,border:`1px solid ${vTone.border}`,borderRadius:14,padding:'20px 24px'}}
        glassStyle={{background:`linear-gradient(180deg, color-mix(in srgb, ${vTone.bg} 55%, transparent), color-mix(in srgb, ${vTone.bg} 35%, transparent))`,borderRadius:22}}>
        <div style={{display:'flex',gap:24,alignItems:'flex-start',flexWrap:'wrap'}}>
          <div style={{flex:'1 1 420px',minWidth:0,display:'flex',flexDirection:'column',gap:12}}>
            <div style={{display:'flex',alignItems:'center',gap:18}}>
              <EdgeRing score={compositeScore} color={vTone.color} label={missingInputs ? 'SETUP' : 'EDGE'}
                dim={!!r.hardBlocker}
                title={missingInputs
                  ? 'Setup quality only — the edge score needs win, risk and POP.'
                  : 'Composite edge score: setup quality blended with Kelly, vol, Sharpe, POP margin and EV per unit of risk. The same number ranks the trade tabs.'} />
              {/* Verdict badge, then the trade on one bold line — the same title line as the
                  board, the check-up and the Sell ticket (Oct 2026). */}
              <div style={{display:'flex',flexDirection:'column',gap:6,minWidth:0}}>
                <VerdictTitle word={verdict.word} tone={vTone.color} underlying={secBag.underlying}
                  price={fv(secBag,'price') || null}
                  strikes={r.hardBlocker ? [] : [...new Set((r.legs || []).map(l => Number(l.strike)))].sort((x, y) => x - y)}
                  strategy={r.hardBlocker ? null : String(effectiveStrat || '').replace(/\s*-\s*Normal\b/i, '')}
                  qty={r.hardBlocker || missingInputs ? null : r.contracts}
                  expiry={r.hardBlocker ? null : is0 ? todayYmd : ((r.legs || []).map(l => legExpiryOf(l)).filter(Boolean).sort()[0] || null)} />
                <span style={{fontSize:13,color:'var(--c-e6edf3)',display:'flex',alignItems:'center',gap:8,flexWrap:'wrap'}}>
                  {r.hardBlocker ? <span style={{color:'var(--c-a8b2be)'}}>{verdict.sub}</span> : <>
                    {(() => {
                      const net = parseFloat(ticketNet);
                      const hasNet = !isNaN(net) && net !== 0;
                      const label = cashType === 'credit' ? 'CREDIT' : cashType === 'debit' ? 'DEBIT' : 'CREDIT / DEBIT';
                      const bg = cashType === 'credit' ? 'var(--c-0d2818)' : cashType === 'debit' ? 'var(--c-2d1a0d)' : 'var(--c-1c2128)';
                      const fg = cashType === 'credit' ? 'var(--c-3fb950)' : cashType === 'debit' ? 'var(--c-e3a008)' : 'var(--c-a8b2be)';
                      // Per share, so no $ sign — it read "CREDIT +$3.70" on a 3.70 credit.
                      const hint = hasNet ? ` ${Math.abs(net).toFixed(2)}` : '';
                      return <span title={cashType==='varies' ? 'This structure can be credit or debit — enter the net to resolve' : (cashType==='credit'?'You collect premium at entry':'You pay premium at entry')}
                        style={{fontSize:12,fontWeight:700,padding:'2px 8px',borderRadius:4,background:bg,color:fg,letterSpacing:'0.04em'}}>{label}{hint}</span>;
                    })()}
                    {isOverride && <span style={{fontSize:12,fontWeight:600,padding:'2px 8px',borderRadius:4,background:'var(--c-9e6a03)',color:'#fff'}}>MANUAL OVERRIDE</span>}
                    <EarningsBadge risk={r.earningsRisk} cal={earningsCal && earningsCal.und === String(secBag.underlying || '').toUpperCase() ? earningsCal : null} underlying={secBag.underlying} />
                  </>}
                </span>
              </div>
            </div>

            {!r.hardBlocker && (
              <div style={{fontSize:14.5,lineHeight:1.5,color:'var(--c-c9d1d9)',maxWidth:'72ch'}}>
                <span style={{color:'var(--c-ffffff)',fontWeight:600}}>{is0
                  ? `${r.dirLabel || '—'} · ${r.trendPattern || '—'}`
                  : `${String(i45.outlook || 'neutral').replace(/^./, ch => ch.toUpperCase())} outlook`}</span>
                {skewClause ? ` — ${skewClause}.` : '.'}
                {r.behaviour ? <> Profits if: {r.behaviour}</> : null}
              </div>
            )}
            {!r.hardBlocker && (
              <EdgeRow ev={missingInputs ? null : r.ev} pml={r.pMaxLoss} needsSizing={!!missingInputs}
                pop={(() => { const x = parseFloat(is0 ? i0.pop : i45.pop); return isFinite(x) && x > 0 ? x : null; })()}
                kellyCt={r.kellyContracts ?? r.contracts} kellyDollar={r.kellyDollar} strategy={r.legStrat || effectiveStrat} />
            )}

        {!vGrid && renderStrikeControls()}

            {!mapPay && !vGrid && renderSideStack()}
          </div>

          {/* Right: price map — where price can go, against this structure */}
          {mapPay && !vGrid && (
            <div style={{flex:'1.25 1 460px',minWidth:300,display:'flex',flexDirection:'column',gap:4}}>
              <div style={{display:'flex',justifyContent:'space-between',alignItems:'baseline',gap:8,flexWrap:'wrap'}}>
                <span style={EX_LBL}>Where price can go</span>
                {cushion && (
                  <span title="Distance from price to the nearest short strike, in remaining expected moves" style={{fontSize:12.5,color:'var(--c-a8b2be)'}}>
                    Cushion{cushion.below != null && <> below <span className="mono" style={{color: cushion.below < 1 ? 'var(--c-d29922)' : 'var(--c-e6edf3)'}}>{cushion.below.toFixed(2)} EM</span></>}
                    {cushion.below != null && cushion.above != null ? ' \u00b7' : ''}
                    {cushion.above != null && <> above <span className="mono" style={{color: cushion.above < 1 ? 'var(--c-d29922)' : 'var(--c-e6edf3)'}}>{cushion.above.toFixed(2)} EM</span></>}
                  </span>
                )}
              </div>
              <PriceMap pay={mapPay} legs={r.legs} price={fv(secBag, 'price')} em={mapEM}
                emLabel={is0 ? 'Expected move left' : '1 SD to expiry'}
                high={is0 ? fv(i0, 'high') : 0} low={is0 ? fv(i0, 'low') : 0}
                vwap={is0 ? scaleVWAP(i0.vwap5) : 0} underlying={secBag.underlying} />
              <div style={{marginTop:10}}>{renderSideStack()}</div>
            </div>
          )}
        </div>
      </GlassSurface>
  );
  function renderNeedsList() {
    return (needs.map((n, idx) => (
            <div key={n.key} data-testid={'need-' + n.key} data-resolved={n.resolved ? '1' : '0'}
              onFocus={() => setNeedsFocus(n.key)}
              onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) setNeedsFocus(k => (k === n.key ? null : k)); }}
              style={{display:'flex',flexWrap:'wrap',alignItems:'center',gap:12,padding:'12px 14px',borderRadius:10,
              background:'var(--c-0d1117)',border:`1px solid ${n.resolved ? 'var(--c-238636)' : n.tone==='bad'?'var(--c-6e2427)':n.tone==='warn'?'var(--c-9e6a03)':'var(--c-30363d)'}`}}>
              <span className="mono" style={{width:24,height:24,borderRadius:'50%',flex:'none',display:'flex',alignItems:'center',justifyContent:'center',
                fontSize:12.5,fontWeight:700,color:'var(--c-on-accent)',background:n.resolved ? 'var(--c-3fb950)' : n.tone==='bad'?'var(--c-f85149)':n.tone==='warn'?'var(--c-d29922)':'var(--c-8b949e)'}}>{n.resolved ? '✓' : idx+1}</span>
              <div style={{flex:'1 1 280px',minWidth:0,display:'flex',flexDirection:'column',gap:3}}>
                <span style={{fontSize:14.5,fontWeight:600,color:'var(--c-ffffff)'}}>{n.resolved ? 'Done — ' : ''}{n.title}</span>
                {n.detail && <span style={{fontSize:13,lineHeight:1.45,color:'var(--c-a8b2be)'}}>{n.detail}</span>}
                {n.fix && (
                  <div data-testid="gamma-fix" style={{marginTop:4,fontSize:13,lineHeight:1.5,color:'var(--c-c9d1d9)'}}>
                    {n.fix.suspect && <div style={{color:'var(--c-e3b341)',marginBottom:4}}>
                      {n.fix.cost > 6 ? 'A number this large usually means the greeks are stale, for one leg, or typed by hand' : 'The greeks don\u2019t hang together (gamma and theta read as different conventions)'} — fetch greeks again before acting on it.</div>}
                    <ol style={{margin:'2px 0 4px 18px',padding:0,listStyle:'decimal'}}>
                      {n.fix.steps.map(st => <li key={st.kind}>{st.text}</li>)}
                    </ol>
                    <span style={{color:'var(--c-8b949e)'}}>{n.fix.notFixes}</span>
                  </div>
                )}
              </div>
              {n.net && (
                <NeedNum label={cashType==='debit' ? 'Net debit' : 'Net credit'} value={ticketNet}
                  onChange={v=>is0?set0('netCreditDebit',v):set45('netCreditDebit',v)} />
              )}
              {n.sizing && (n.actions || []).map(a => (
                <button key={a.label} data-testid={a.testid} onClick={a.onClick} disabled={a.busy}
                  style={{padding:'8px 12px',borderRadius:8,fontSize:13,fontWeight:600,cursor:a.busy?'default':'pointer',minHeight:36,
                    border:`1px solid ${a.primary?'var(--c-2f81f7)':'var(--c-30363d)'}`,background:a.primary?'var(--c-0d1a2b)':'transparent',
                    color:a.primary?'var(--c-58a6ff)':'var(--c-e6edf3)',opacity:a.busy?0.6:1}}>{a.busy ? (a.busyLabel || 'Working…') : a.label}</button>
              ))}
              {n.sizing && (n.actions || []).length > 0 && <span style={{fontSize:12.5,color:'var(--c-8b949e)'}}>or type</span>}
              {n.sizing && (
                <div style={{display:'flex',gap:8,flexWrap:'wrap',alignItems:'flex-start'}}>
                  <NeedNum label="Win $" value={secBag.win} onChange={v=>is0?set0('win',v):set45('win',v)}
                    suggest={sizingPay?.maxProfit > 0 ? Math.round(sizingPay.maxProfit) : null} />
                  <NeedNum label="Risk $" value={secBag.risk} onChange={v=>is0?set0('risk',v):set45('risk',v)}
                    suggest={sizingPay && Number.isFinite(sizingPay.maxLoss) && sizingPay.maxLoss !== 0 ? Math.round(Math.abs(sizingPay.maxLoss)) : null} />
                  <NeedNum label="POP %" value={secBag.pop} onChange={v=>is0?set0('pop',v):set45('pop',v)}
                    suggest={!is0 && exitSim ? Math.round(exitSim.pop * 100) : null} />
                </div>
              )}
              {!n.sizing && (n.actions || []).map(a => (
                <button key={a.label} data-testid={a.testid} onClick={a.onClick} disabled={a.busy}
                  style={{padding:'8px 12px',borderRadius:8,fontSize:13,fontWeight:600,cursor:a.busy?'default':'pointer',minHeight:36,
                    border:`1px solid ${a.primary?'var(--c-2f81f7)':'var(--c-30363d)'}`,background:a.primary?'var(--c-0d1a2b)':'transparent',
                    color:a.primary?'var(--c-58a6ff)':'var(--c-e6edf3)',opacity:a.busy?0.6:1}}>{a.busy ? (a.busyLabel || 'Working…') : a.label}</button>
              ))}
            </div>
          )));
  }
  function payProps45() {
    return { cl: payCurve.cl, net: payCurve.net, netSource: payCurve.netSource, spot: payCurve.spot,
      lo: payCurve.lo, hi: payCurve.hi, sigmaNear: payCurve.sigmaNear, nearDte: payCurve.nearDte,
      closeDay: payCurve.closeDay, todayYmd, isTimeSpread, underlying: i45.underlying, divYield: payCurve.divYield,
      closeDte: payCurve.closeDte, target: payCurve.target, closeOptions: payCurve.closeOptions, closeLeg: payCurve.closeLeg,
      onCloseDte: setTsClose, exitSim, onStrikeChange: (i, k) => commitStrike(i, k), strikeSnap, ghost: ghostCurve };
  }
  function payProps0() {
    return { intraday: true, cl: payCurve0.cl, net: payCurve0.net, netSource: payCurve0.netSource, spot: payCurve0.spot,
      lo: payCurve0.lo, hi: payCurve0.hi, sigmaNear: payCurve0.sigmaNear, nearDte: payCurve0.nearDte,
      closeDay: payCurve0.closeDay, closeEt: payCurve0.closeEt, todayYmd, underlying: i0.underlying,
      divYield: payCurve0.divYield, targets: flyTargets, onStrikeChange: (i, k) => commitStrike(i, k), strikeSnap, ghost: ghostCurve };
  }
  // ── The Vision ticket in decision order (24 Nov 2026) ──
  //   A decision bar · title + data in · strikes · B numbers | C payoff over the price map
  //   · D choices | E legs | F TWS · then the order (below) · "Why this ticket" folded.
  function visionInbound() {
    let bridge = '';
    try { bridge = localStorage.getItem('bridgeUrl') || ''; } catch (e) { /* private mode */ }
    const ph = marketClock(new Date()).phase;
    const df = dataFresh;
    const pulls = [
      { key: 'market', label: 'Market data', busy: autoFilling, at: df && (df.pulledAt || df.asOf),
        fallback: df && df.isLive === false && (df.pulledAt || df.asOf) ? (String(df.label || df.dataType || 'delayed').toLowerCase()) : null },
      { key: 'greeks', label: 'Greeks / IV', busy: fetchingGreeks, at: greeksFresh && greeksFresh.asOf,
        fallback: greeksFresh && greeksFresh.asOf && greeksFresh.dataType && !/real|live/i.test(greeksFresh.dataType) ? String(greeksFresh.label || greeksFresh.dataType).toLowerCase() : null },
      ...(is0 ? [] : [{ key: 'vol', label: 'Vol surface', busy: fetchingVol, at: inAtRef.current.vol }]),
      { key: 'price', label: 'Ticket price', busy: false, at: liveOn && livePx ? livePx.asOf : null },
    ];
    return inboundStatus({ now: Date.now(), bridge: !!bridge, connection: liveConn.connection, tws: liveConn.status ? liveConn.status.connected !== false : undefined,
      marketOpen: ph === 'open' || ph === 'late',
      underlying: undQuote ? { ts: undQuote.ts } : null, legs: inLegKeys.map(k => ({ ts: liveQuotesAll[k] && liveQuotesAll[k].ts })), pulls, whatIf: whatIfState });
  }
  function renderVisionGrid() {
    const goToOrder = () => { const el = document.querySelector('[data-testid="execution"]'); if (el && el.scrollIntoView) el.scrollIntoView({ behavior: 'smooth', block: 'start' }); };
    const openWhy = () => { setWhyOpen(true); setTimeout(() => { const el = panelRef.current && panelRef.current.querySelector('[data-testid="vis-why"]'); if (el && el.scrollIntoView) el.scrollIntoView({ behavior: 'smooth', block: 'start' }); }, 30); };
    const entry = Math.abs(signedNet(ticketNet, cashType));
    const isCredit = cashType === 'credit' || (cashType !== 'debit' && signedNet(ticketNet, cashType) > 0);
    const open = needs.filter(n => !n.resolved);
    const first = open[0] || null;
    const blk = !first && blockers.length ? splitMsg(blockers[0]) : null;
    const read = is0 ? `${r.dirLabel || '—'} · ${r.trendPattern || '—'}` : `${String(i45.outlook || 'neutral').replace(/^./, ch => ch.toUpperCase())} outlook`;
    const tone = verdict.tone === 'bad' ? 'bad' : verdict.tone === 'warn' ? 'warn' : verdict.tone === 'pass' ? 'pass'
      : (bannerGrade === 'strong' || bannerGrade === 'decent') ? 'good' : 'warn';
    const btn = a => (
      <button key={a.label} type="button" data-testid={a.testid} onClick={a.onClick} disabled={a.busy}
        className={a.primary ? 'vis-btn vis-btn-blue' : 'vis-btn'}>{a.busy ? (a.busyLabel || 'Working…') : a.label}</button>
    );
    const pay = mapPay || sizingPay;
    const maxP = pay && isFinite(pay.maxProfit) ? pay.maxProfit : null;
    const maxL = pay && isFinite(pay.maxLoss) ? pay.maxLoss : null;
    const popNum = parseFloat(secBag.pop);
    const pml = r.pMaxLoss;
    const money0 = v => (v == null || !isFinite(v) ? '—' : (v < 0 ? '−' : v > 0 ? '+' : '') + '$' + Math.abs(Math.round(v)).toLocaleString('en-US'));
    const numbers = [
      { testid: 'vis-n-ev', label: 'Expected value', value: missingInputs || r.ev == null ? '—' : money0(r.ev), sub: missingInputs ? 'needs win, risk and POP' : 'after commission', tag: sourceTag('model') },
      { testid: 'vis-n-pop', label: 'Win chance', value: isFinite(popNum) && popNum > 0 ? `${Math.round(popNum)}%` : '—', sub: !is0 && i45.popSource === 'model' ? `closed at target or ${payCurve ? payCurve.closeDte : 21} DTE` : 'any profit at expiry', tag: srcOf('pop'), flashOn: true },
      { testid: 'vis-n-maxloss', label: 'Max loss', value: maxL == null ? '—' : money0(maxL), color: maxL != null && maxL < 0 ? '#ffa39a' : undefined, sub: 'at expiry, as sized', tag: sourceTag('model') },
      { testid: 'vis-n-pml', label: 'Max-loss chance', value: pml == null ? '—' : `${(pml * 100).toFixed(1)}%`, sub: pml == null ? 'fetch greeks' : 'beyond a wing', tag: sourceTag('model') },
      { testid: 'vis-n-size', label: 'Size', value: missingInputs ? '—' : `${r.kellyContracts ?? r.contracts} ct`, sub: r.kellyDollar ? `Kelly · $${Math.round(r.kellyDollar).toLocaleString('en-US')}` : 'Kelly', tag: sourceTag('model') },
      { testid: 'vis-n-rr', label: 'Reward : risk', value: maxP != null && maxL ? `${(maxP / Math.abs(maxL)).toFixed(2)}×` : '—', sub: maxP != null && maxL ? `${Math.round(maxP).toLocaleString('en-US')} / ${Math.abs(Math.round(maxL)).toLocaleString('en-US')}` : '', tag: sourceTag('model') },
    ];
    const strikesSorted = [...new Set((r.legs || []).map(l => Number(l.strike)))].sort((x, y) => x - y);
    const expiryYmd = is0 ? todayYmd : ((r.legs || []).map(l => legExpiryOf(l)).filter(Boolean).sort()[0] || null);
    const netTag = srcOf('netCreditDebit');
    const net = parseFloat(ticketNet);
    const domain = is0 ? (payCurve0 ? { lo: payCurve0.lo, hi: payCurve0.hi } : null) : (payCurve ? { lo: payCurve.lo, hi: payCurve.hi } : null);
    return (
      <div className="vis-eng-board" data-testid="vis-eng-grid" ref={decisionRef}>
        <DecisionBar word={verdict.word} tone={tone}
          title={first ? first.title : blk ? blk[0] : (verdict.sub || read)}
          detail={first ? first.detail : blk ? blk[1] : (r.behaviour ? `Profits if: ${r.behaviour}` : null)}
          more={Math.max(0, open.length - 1)} onMore={openWhy}>
          {first && first.net && (
            <NeedNum label={cashType === 'debit' ? 'Net debit' : 'Net credit'} value={ticketNet} onChange={v => is0 ? set0('netCreditDebit', v) : set45('netCreditDebit', v)} />
          )}
          {first && (first.actions || []).map(btn)}
          {!first && showLiveTop && btn({ label: '⚡ Price from TWS', onClick: () => handleFetchGreeks(), busy: fetchingGreeks, busyLabel: 'Pricing…', primary: true, testid: 'vis-decision-price' })}
        </DecisionBar>

        <div className="vis-eng-titlerow">
          <div style={{ minWidth: 0, flex: '1 1 auto' }}>
            <VerdictTitle word={null} tone={vTone.color} underlying={secBag.underlying} price={fv(secBag, 'price') || null}
              strikes={strikesSorted} strategy={String(effectiveStrat || '').replace(/\s*-\s*Normal\b/i, '')}
              qty={missingInputs ? null : r.contracts} expiry={expiryYmd} />
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 8, marginLeft: 'auto' }}>
          <span data-testid="vis-net" style={{ display: 'inline-flex', alignItems: 'center', gap: 8, whiteSpace: 'nowrap' }}>
            <span style={{ fontSize: 14, color: 'rgba(255,255,255,0.8)' }}>{cashType === 'debit' ? 'Debit' : 'Credit'}</span>
            <NetFlash value={isFinite(net) && net !== 0 ? Math.abs(net).toFixed(2) : '—'} on={!!(netTag && netTag.kind === 'tws')} />
            <SourceTag tag={netTag} />
            {isOverride && <span className="vis-tag-warn">manual override</span>}
            <EarningsBadge risk={r.earningsRisk} cal={earningsCal && earningsCal.und === String(secBag.underlying || '').toUpperCase() ? earningsCal : null} underlying={secBag.underlying} />
          </span>
          <DataInChip status={visionInbound()} />
          </div>
        </div>
        <div className="vis-eng-strikes">{renderStrikeControls()}</div>

        <div className="vis-eng-row2">
          <div className="vis-eng-col">
          <NumbersCard
            ring={<EdgeRing score={compositeScore} color={vTone.color} label={missingInputs ? 'SETUP' : 'EDGE'}
              title="Composite edge score: setup quality blended with Kelly, vol, Sharpe, POP margin and EV per unit of risk." />}
            read={`${missingInputs ? 'Setup' : 'Edge'} ${compositeScore} · ${read.split(' · ')[0].toLowerCase()}`}
            readSub={skewClause || (is0 ? r.trendPattern : null)}
            items={numbers} />
          {/* How the edge is made (Dec 2026): the two gates behind the verdict, then the number. */}
          <EdgeBuild setupScore={r.setupScore} floor={edgeFloorOf(is0 ? '0DTE' : '45DTE')} criteria={r.criteria}
            ev={r.ev} evBasis={r.evBasis} breakeven={breakeven} net={ticketNet}
            parts={edgeParts(r)} edge={compositeScore} missing={!!missingInputs} />
          {choiceList.length > 0 && (
            <VisionChoices choices={choiceList} total={(r.ratings || []).length}
              onHover={setGhostHover} onAll={() => setDrawerTab('structures')}
              onSwitch={name => { setGhostPin(null); setGhostHover(null); switchStructure(name); }} />
          )}
          </div>
          <VCard testid="vis-payoff">
            {is0 && flyTastyOk && (
              <button type="button" data-testid="tasty-fly-toggle" onClick={() => setTastyFly(v => !v)} aria-pressed={tastyFly}
                title="Long-fly targets: take 25–50% of MAX PROFIT. The app's 0DTE default is a % return on the debit, which on a cheap fly is far less."
                className="vis-btn" style={{ alignSelf: 'flex-start' }}>
                {tastyFly ? '✓ ' : ''}Long-fly targets: 25–50% of max
              </button>
            )}
            {is0 ? (payCurve0 ? <PayoffChart hero {...payProps0()} /> : <span style={{ fontSize: 13.5, color: 'rgba(255,255,255,0.86)' }}>The payoff needs the underlying price and VIX1D.</span>)
              : (payCurve ? <PayoffChart hero {...payProps45()} /> : <span style={{ fontSize: 13.5, color: 'rgba(255,255,255,0.86)' }}>Payoff over time needs the underlying price and IV — Auto-fill or Fetch vol fills both.</span>)}
            {mapPay && (
              <div data-testid="vis-price-map" style={{ marginTop: 4 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 8, flexWrap: 'wrap', padding: '0 4px 2px' }}>
                  <span style={{ fontSize: 15, fontWeight: 600 }}>Where price can go</span>
                  {cushion && <span style={{ fontSize: 13.5, color: 'rgba(255,255,255,0.86)' }}>
                    Cushion{cushion.below != null ? ` below ${cushion.below.toFixed(2)} EM` : ''}{cushion.below != null && cushion.above != null ? ' ·' : ''}{cushion.above != null ? ` above ${cushion.above.toFixed(2)} EM` : ''}</span>}
                </div>
                <PriceMap pay={mapPay} legs={r.legs} price={fv(secBag, 'price')} em={mapEM}
                  emLabel={is0 ? '1σ left today' : '1 SD to expiry'}
                  high={is0 ? fv(i0, 'high') : 0} low={is0 ? fv(i0, 'low') : 0}
                  vwap={is0 ? scaleVWAP(i0.vwap5) : 0} underlying={secBag.underlying}
                  big domain={domain} />
                <div style={{ fontSize: 12.5, color: 'rgba(255,255,255,0.75)', padding: '0 4px' }}>
                  {domain ? 'Same price axis as the payoff above: each strike sits under its kink.' : ''} Break-evens marked are at expiry.
                </div>
              </div>
            )}
          </VCard>
        </div>

        <div className="vis-eng-row3">
          {stageInfo.legs && stageInfo.legs.length > 0 && <LegTable underlying={secBag.underlying} legs={stageInfo.legs} />}
          <TwsCard underlying={secBag.underlying} legs={stageInfo.legs || null} whyNot={stageInfo.why} lots={r.contracts}
            entry={entry} isCredit={isCredit} onGoToOrder={goToOrder} onWhatIf={setWhatIfState} />
        </div>
      </div>
    );
  }
  // "Why this ticket" — the reasoning, warnings, every need and the credit-spread helper,
  // folded under the order in the Vision board.
  function renderVisionWhy() {
    const read = is0 ? `${r.dirLabel || '—'} · ${r.trendPattern || '—'}` : `${String(i45.outlook || 'neutral').replace(/^./, ch => ch.toUpperCase())} outlook`;
    const nWarn = (r.warnings || []).length, nNeed = needs.filter(n => !n.resolved).length;
    return (
      <section data-testid="vis-why" className="card vis-eng-card vis-why">
        <button type="button" data-testid="vis-why-toggle" aria-expanded={whyOpen} onClick={() => setWhyOpen(o => !o)} className="vis-why-head">
          <span style={{ fontSize: 16, fontWeight: 600 }}>{whyOpen ? '▾' : '▸'} Why this ticket</span>
          <span style={{ fontSize: 13.5, color: 'rgba(255,255,255,0.8)' }}>
            reasoning{nNeed ? ` · ${nNeed} need${nNeed > 1 ? 's' : ''} you` : ''}{nWarn ? ` · ${nWarn} warning${nWarn > 1 ? 's' : ''}` : ''}{is0 ? ' · credit-spread helper' : ''}
          </span>
        </button>
        {whyOpen && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 14, marginTop: 12 }}>
            <div style={{ fontSize: 14.5, lineHeight: 1.5, maxWidth: '80ch' }}>
              <b>{read}</b>{skewClause ? ` — ${skewClause}.` : '.'}{r.behaviour ? <> Profits if: {r.behaviour}</> : null}
            </div>
            {(needs.length > 0 || showLiveTop) && (
              <div data-testid="needs-you" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                {showLiveTop && (
                  <LivePriceStrip on={liveOn} px={livePx} now={liveNow} stale={liveStale}
                    vals={{ netCreditDebit: secBag.netCreditDebit, win: secBag.win, risk: secBag.risk, pop: secBag.pop }}
                    fetching={fetchingGreeks} canFetch={canPrice} onFetch={() => handleFetchGreeks()}
                    onNet={v => is0 ? set0('netCreditDebit', v) : set45('netCreditDebit', v)} />
                )}
                {renderNeedsList()}
              </div>
            )}
            {renderSideStack()}
            {is0 && r.decision !== 'Error' && (
              <CreditSpreadPanel r={r} price={fv(secBag, 'price')} underlying={secBag.underlying}
                bridgeUrl={(() => { try { return localStorage.getItem('bridgeUrl') || ''; } catch (e) { return ''; } })()}
                currentStrat={r.legStrat || r.bestStrat} currentVariant={r.vertVariant} onBuild={buildCreditSpread} previewLegs={creditPreview} />
            )}
          </div>
        )}
      </section>
    );
  }

  return (
    <div className="space-y-4" ref={panelRef}>
      {/* Condensed ticket — only while the full block is scrolled past. display:none
          when idle so it takes no space and creates no gap in the space-y stack. */}
      <div style={{position:'sticky',top:48,zIndex:10,display:ticketStuck?'block':'none',
        margin:'0 -4px',padding:'8px 12px',borderRadius:10,
        background:'color-mix(in srgb, var(--c-0d1117) 94%, transparent)',backdropFilter:'blur(8px)',
        border:`1px solid ${dcBorder}`,boxShadow:'0 6px 18px rgba(0,0,0,0.45)'}}>
        <div style={{display:'flex',alignItems:'center',gap:14,flexWrap:'nowrap',
          overflowX:'auto',fontSize:13,whiteSpace:'nowrap'}}>
          <span style={{fontWeight:700,color:dcColor}}>
            {secBag.underlying} · {effectiveStrat} · {r.contracts}x
          </span>
          <span className="mono" style={{color:'var(--c-a8b2be)'}}>
            {r.legs?.map(l => l.strike).join(' / ')}
          </span>
          <span style={{marginLeft:'auto',display:'flex',gap:14,alignItems:'baseline'}}>
            <span className="mono"><span style={{color:'var(--c-a8b2be)',fontSize:11}}>EDGE </span>
              <span style={{color:dcColor,fontWeight:700}}>{compositeScore}</span></span>
            <span className="mono"><span style={{color:'var(--c-a8b2be)',fontSize:11}}>EV </span>
              <span style={{color:r.ev>0?'var(--c-3fb950)':'var(--c-f85149)',fontWeight:700}}>
                ${Math.round(r.ev||0)}</span></span>
            <span className="mono"><span style={{color:'var(--c-a8b2be)',fontSize:11}}>KELLY </span>
              <span style={{fontWeight:700}}>${Math.round(r.kellyDollar||0)}</span></span>
            {r.tradeConfidence != null && (
              <span className="mono"><span style={{color:'var(--c-a8b2be)',fontSize:11}}>CONF </span>
                <span style={{color:dcColor,fontWeight:700}}>{r.tradeConfidence}</span></span>
            )}
          </span>
        </div>
      </div>
      {vGrid ? renderVisionGrid() : verdictBand}

      {/* ── 2 · NEEDS YOU ── only what a person has to do, each with its own control.
          Nothing renders here when the Bridge has everything covered. */}
      {!vGrid && (needs.length > 0 || showLiveTop) && (
        <section data-testid="needs-you" style={{display:'flex',flexDirection:'column',gap:8}}>
          <div style={{fontSize:12,fontWeight:600,letterSpacing:'0.08em',textTransform:'uppercase',color:needs.length ? 'var(--c-d29922)' : 'var(--c-58a6ff)'}}>
            {needs.length ? `Needs you · ${needs.length}` : 'Live price'}
          </div>
          {/* Live price (Nov 2026): the numbers and the button up here, not in Inputs. */}
          {showLiveTop && (
            <LivePriceStrip on={liveOn} px={livePx} now={liveNow} stale={liveStale}
              vals={{ netCreditDebit: secBag.netCreditDebit, win: secBag.win, risk: secBag.risk, pop: secBag.pop }}
              fetching={fetchingGreeks} canFetch={canPrice} onFetch={() => handleFetchGreeks()}
              onNet={v => is0 ? set0('netCreditDebit', v) : set45('netCreditDebit', v)} />
          )}
          {renderNeedsList()}
        </section>
      )}

      {/* ── 1b · PAYOFF + MARKET (Nov 2026 cockpit) ── the payoff and the trade's live
          TWS market side by side, right under the verdict, so the decision, the picture
          and the price are on one screen. Detail stays in the tabs below. */}
      {!vGrid && !r.hardBlocker && Array.isArray(r.legs) && r.legs.length > 0 && (
        <section data-testid="cockpit" style={{display:'flex',flexWrap:'wrap',gap:16,alignItems:'flex-start'}}>
          <div style={{flex:'999 1 560px',minWidth:0}}>
            {/* Payoff over time — 45DTE: today / 21-DTE close / expiry, calendars included */}
            {!is0 && payCurve && (
              <div className="card">
                <SectionLabel white info="Position P&L on any date up to expiry, TWS performance-graph style. Opens on the 21-DTE hard close: that is the curve a 45DTE trade realises, since it never reaches expiry. Solid = chosen date, with a band for IV moving ±N vol points. Dotted = today. Dashed = expiry (near expiry for a calendar or diagonal). Each leg is priced with Black-Scholes at its own expiry and IV — Fetch Greeks first for the exact leg IVs. Drag the slider or hover the chart for P&L at a price.">Payoff over time</SectionLabel>
                <PayoffChart {...payProps45()} />
              </div>
            )}
            {!is0 && !payCurve && Array.isArray(r.legs) && r.legs.length > 0 && (
              <div className="card" style={{ fontSize: 13, color: 'var(--c-a8b2be)' }}>
                Payoff over time needs the underlying price and IV — Auto-fill or Fetch vol fills both.
              </div>
            )}
            {/* Payoff diagram — full width */}
            {is0 && payCurve0 && (
              <div className="card">
                <SectionLabel white info="P&L now, at your time exit and at expiry. Bold blue = P&L at the time exit (the curve a 0DTE trade realises); thin = expiry; dotted = now. Green / red fill = profit / loss at the exit. Blue bands = ±1σ / ±2σ expected move to the moment shown, with the probability under the price axis. Red / green blocks = short / long strikes; amber diamonds = break-evens; dashed lines = targets. Each leg is priced with Black-Scholes at the time left to the 16:00 bell at VIX1D, in trading time. Drag the slider or hover for P&L at a price.">Payoff</SectionLabel>
                {flyTastyOk && (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', margin: '0 0 6px' }}>
                    <button type="button" data-testid="tasty-fly-toggle" onClick={() => setTastyFly(v => !v)}
                      title="Long-fly targets: take 25–50% of MAX PROFIT. The app's 0DTE default is a % return on the debit, which on a cheap fly is far less."
                      style={{ padding: '3px 10px', borderRadius: 6, fontSize: 12.5, fontWeight: 600, cursor: 'pointer',
                        border: '1px solid ' + (tastyFly ? 'var(--c-2f81f7)' : 'var(--c-30363d)'), background: tastyFly ? 'var(--c-0d1a2b)' : 'transparent', color: tastyFly ? 'var(--c-58a6ff)' : 'var(--c-c9d1d9)' }}>
                      {tastyFly ? '✓ ' : ''}Long-fly targets: 25–50% of max
                    </button>
                  </div>
                )}
                <PayoffChart {...payProps0()} />
                <div className="grid grid-cols-2 gap-1.5 mt-3">
                  <KV label="Max profit at expiry" value={'$' + (r.payoff.maxProfit?.toFixed(0)||0)} cls="text-green"/>
                  <KV label="Max loss at expiry" value={'$' + (r.payoff.maxLoss?.toFixed(0)||0)} cls="text-red"/>
                  <KV label="Profit band at expiry" value={r.payoff.profitBandWidth>0?(r.payoff.profitBandLow.toFixed(0)+'\u2013'+r.payoff.profitBandHigh.toFixed(0)+' ('+r.payoff.profitBandWidth.toFixed(0)+' pts)'):'--'}/>
                </div>
              </div>
            )}
          </div>
          <div style={{flex:'1 1 340px',minWidth:0,alignSelf:'stretch',display:'flex'}}>
            <MarketCard underlying={secBag.underlying} legs={stageInfo.legs || null} whyNot={stageInfo.why} lots={r.contracts}
              entry={Math.abs(signedNet(ticketNet, cashType))}
              isCredit={cashType === 'credit' || (cashType !== 'debit' && signedNet(ticketNet, cashType) > 0)}
              onGoToOrder={() => { const el = document.querySelector('[data-testid="execution"]'); if (el && el.scrollIntoView) el.scrollIntoView({ behavior: 'smooth', block: 'start' }); }} />
          </div>
        </section>
      )}

      {/* ── 2a · CREDIT SPREAD ── a 0DTE credit vertical on purpose, whatever the engine
          picked: side and strike distance from the replay's rules (creditSide.js). */}
      {is0 && r.decision !== 'Error' && !vGrid && (
        <CreditSpreadPanel r={r} price={fv(secBag, 'price')} underlying={secBag.underlying}
          bridgeUrl={(() => { try { return localStorage.getItem('bridgeUrl') || ''; } catch (e) { return ''; } })()}
          currentStrat={r.legStrat || r.bestStrat} currentVariant={r.vertVariant} onBuild={buildCreditSpread} previewLegs={creditPreview} />
      )}

      {/* ── 2b · YOUR CHOICES ── the engine pick and the next two structures, each a
          full engine run on the same market inputs. Alternatives are priced at the
          model's fair value (not this ticket's fill), so their payoff and range
          describe THEIR strikes; EV and size appear once a structure is selected
          and sized, because they depend on your broker's POP and fill. */}
      {!vGrid && choiceList.length > 0 && (
        <section data-testid="choices" style={{display:'flex',flexDirection:'column',gap:10}}>
          <div style={{display:'flex',alignItems:'baseline',justifyContent:'space-between',gap:12,flexWrap:'wrap'}}>
            <span style={{fontSize:17,fontWeight:600,color:'var(--c-ffffff)'}}>Your choices
              <span style={{fontSize:13,fontWeight:400,color:'var(--c-a8b2be)'}}>{r.regime ? ` · ${r.regime}` : ''}{is0 && r.dirLabel ? ` · ${r.dirLabel.toLowerCase()} read` : ''}</span>
            </span>
            <button onClick={() => setDrawerTab('structures')} style={EX_LINK}>All {(r.ratings || []).length} structures</button>
          </div>
          <div style={{display:'grid',gridTemplateColumns:'repeat(auto-fit, minmax(280px, 1fr))',gap:12}}>
            {choiceList.map(c => (
              <ChoiceCard key={c.name} c={c} price={fv(secBag, 'price')} underlying={secBag.underlying} rrMax={choiceRRMax}
                onSwitch={() => { setGhostPin(null); setGhostHover(null); switchStructure(c.name); }}
                onHover={setGhostHover} comparing={ghostPin === c.name}
                onCompare={c.isCur ? null : () => setGhostPin(p => (p === c.name ? null : c.name))}
                onNewTab={onOpenInTab ? () => openStructureInTab(c.name) : null} />
            ))}
          </div>
        </section>
      )}

      {/* ── 3 · EXECUTION ── size, price, expiry plan and the one button that writes. */}
      {!r.hardBlocker && (
        <section data-testid="execution" style={{display:'flex',flexWrap:'wrap',alignItems:'stretch',gap:16,padding:'14px 16px',
          borderRadius:12,background:'var(--c-161b22)',border:'1px solid var(--c-21262d)'}}>
          {/* The exit plan card (Nov 2026): ladder, the target & stop controls inline, the
              TWS ticket in keying order and "Stage in TWS" (entry + profit target, transmit
              off; your stop is never sent). It replaced a strip whose edit button led to a
              drawer. */}
          <div style={{flexBasis:'100%',paddingBottom:14,borderBottom:'1px solid var(--c-21262d)'}}>
            <ExitPlanCard net={signedNet(ticketNet, cashType)} win={parseFloat(is0 ? i0.win : i45.win) || 0} qty={r.contracts} plan={exitPlan}
              maxRisk={r.maxRisk} tif={is0 ? 'DAY' : 'GTC'} entryTif={is0 ? 'CUTOFF' : 'GTC'}
              head={{ underlying: secBag.underlying, strikes: [...new Set((r.legs || []).map(l => Number(l.strike)))].sort((x, y) => x - y),
                strategy: String(effectiveStrat || '').replace(/\s*-\s*Normal\b/i, ''),
                expiryLabel: fmtYmd(is0 ? todayYmd : ((r.legs || []).map(l => legExpiryOf(l)).filter(Boolean).sort()[0] || '')) }}
              stageLegs={stageInfo.legs || null} stageWhyNot={stageInfo.why} orderRef={stageInfo.ref}
              lateEntry={is0 && lateEntry0(nyMinutes())}
              onOverride={() => noteOverride(lateEntryOverride(nyMinutes(), 'staged'))}
              onStaged={j => { setStagedRef(stageInfo.ref); setWorkingOrder(true); setStagedQuote(j && j.midAtSend != null ? { mid: j.midAtSend, spread: j.spreadAtSend } : null); }}
              editor={(parseFloat(is0?i0.netCreditDebit:i45.netCreditDebit) || 0) !== 0 ? (
                <ProfitTaker variant="card" ncd={signedNet(ticketNet, cashType)} win={parseFloat(is0?i0.win:i45.win) || 0}
                  contracts={r.contracts} underlying={(is0?i0:i45).underlying} legs={r.legs} onPlan={setExitPlan}
                  engine={is0 ? '0DTE' : '45DTE'} kelly={r.kellyContracts ?? r.contracts} commRate={commRateAcct} strategy={effectiveStrat}
                  targetOverride={is0 && r.exitTarget ? r.exitTarget : null}
                  tastyFly={flyTastyOk ? tastyFly : null} onTastyFly={setTastyFly}
                  closeDte={!is0 ? (r.closeDte || null) : null} onCloseDte={setTsClose} />) : null}
              when={is0 ? exitWhen0() : (() => { const cb = planCloseBy(); const exp = isTimeSpread ? nearExp : singleExp;
                const d = cb && exp ? dteBetween(todayYmd, addDaysYmd(exp, -cb.closeDte)) : null;
                return cb ? { label: `close by ${cb.date || ''} (${cb.closeDte} DTE)`, days: d } : null; })()} />
          </div>
          <div style={{flex:'1 1 190px',display:'flex',flexDirection:'column',gap:4,minWidth:0}}>
            <span style={EX_LBL}>Size</span>
            {missingInputs ? <span style={{fontSize:13,color:'var(--c-8b949e)'}}>after sizing</span> : <SizeInput
              value={r.contracts} kellyC={r.kellyContracts ?? r.contracts} mine={!!r.contractsOverride}
              noEdge={!(r.kellyDollar > 0)} kellyDollar={r.kellyDollar} overRisk={r.kellyOverRisk} riskEach={r.maxRisk && r.contracts ? r.maxRisk / r.contracts : 0}
              sizing={r.sizing} tail={{ cvar: r.cvar95, evPerCvar: r.evPerCvar, run: r.losingRun }}
              onSet={n => setSizeOv(p => ({ ...p, [bag]: n > 0 ? n : null }))} />}
          </div>
          <div style={{flex:'1 1 170px',display:'flex',flexDirection:'column',gap:4,minWidth:0}}>
            <span style={EX_LBL}>{cashType==='debit' ? 'Net debit' : 'Net credit'}{netIsTarget && <span title="Pre-filled from the engine's target — replace it with your fill; this number is logged."
              style={{marginLeft:6,padding:'1px 6px',borderRadius:4,fontSize:10.5,fontWeight:700,letterSpacing:'0.04em',background:'var(--c-3a2d00)',color:'var(--c-e3b341)'}}>TARGET</span>}</span>
            <input type="number" step="any" aria-label="Net credit or debit" value={ticketNet}
              onChange={e=>is0?set0('netCreditDebit',e.target.value):set45('netCreditDebit',e.target.value)}
              placeholder="—" className="mono"
              style={{width:'100%',maxWidth:140,padding:'7px 10px',borderRadius:8,border:'1px solid var(--c-30363d)',background:'var(--c-0d1117)',
                color: parseFloat(ticketNet) > 0 ? 'var(--c-3fb950)' : parseFloat(ticketNet) < 0 ? 'var(--c-e3a008)' : 'var(--c-e6edf3)',fontSize:16,fontWeight:700,outline:'none'}} />
            {r.priceCheck && r.priceCheck.ratio != null && !r.priceCheck.arb && (
              <span style={{fontSize:12.5,color: r.priceCheck.ratio >= 1.15 ? 'var(--c-d29922)' : 'var(--c-a8b2be)'}}>
                fair {r.priceCheck.fair.toFixed(2)} · {r.priceCheck.ratio.toFixed(2)}× fair
              </span>
            )}
            {beView && <BreakevenLine v={beView} onUse={breakeven && breakeven.status === 'ok' ? applyBreakevenNet : null} />}
            {!is0 && isTimeSpread && <VolViewFlag be={beView} />}
          </div>
          {commUnitsNow > 0 && (
            <div data-testid="commission-cell" style={{flex:'1 1 170px',display:'flex',flexDirection:'column',gap:4,minWidth:0}}
              title="Per contract, each way, from this account's Settings. Calibrate it there from a day's TWS fills.">
              <span style={EX_LBL}>Commission</span>
              <span className="mono" style={{fontSize:18,fontWeight:700,color:'var(--c-e6edf3)'}}>${commTotalNow.toFixed(2)}</span>
              <span style={{fontSize:12.5,color:'var(--c-a8b2be)'}}>{commUnitsNow * commQtyNow} contracts × ${commRateAcct.toFixed(2)} × 2 sides{r.evBasis && r.evBasis.commission > 0 ? ' · in EV' : ''}</span>
            </div>
          )}
          {is0 && r.holdToExpiry && (() => {
            const h = r.holdToExpiry;
            const fg = h.verdict==='hold'?'var(--c-3fb950)':h.verdict==='watch'?'var(--c-d29922)':'var(--c-f85149)';
            const bg = h.verdict==='hold'?'var(--c-0d2818)':h.verdict==='watch'?'var(--c-1f1a0d)':'var(--c-2d0f11)';
            return (
              <div style={{flex:'1.4 1 220px',display:'flex',flexDirection:'column',gap:4,minWidth:0}}>
                <span style={EX_LBL}>At expiry</span>
                <span title={h.note} style={{alignSelf:'flex-start',padding:'4px 10px',borderRadius:6,background:bg,color:fg,fontSize:13,fontWeight:600}}>{h.label}</span>
                <span style={{fontSize:12.5,color:'var(--c-a8b2be)'}}>Cushion {h.cushionEM.toFixed(2)} EM (wants {h.needed.toFixed(2)}) · {h.isCashSettled?'cash-settled':'settles into shares'}</span>
              </div>
            );
          })()}
          <div style={{flex:'1 1 200px',display:'flex',flexDirection:'column',justifyContent:'center',gap:6}}>
            {isLogged ? (
              // Confirmed-write state. "Log again" stays available but demoted, so a
              // second write has to be chosen rather than fallen into (legging in).
              <div style={{display:'flex',alignItems:'center',gap:10,flexWrap:'wrap'}}>
                <span data-testid="logged-badge" title={`Written to the Decisions log at ${new Date(loggedAt).toLocaleString()}`}
                  style={{padding:'10px 16px',borderRadius:10,fontSize:14,fontWeight:600,
                    background:'var(--c-0d2818)',border:'1px solid var(--c-238636)',color:'var(--c-3fb950)'}}>
                  ✓ Logged · {new Date(loggedAt).toLocaleTimeString([], {hour:'2-digit',minute:'2-digit'})}
                </span>
                <button onClick={handleLog} title="Log a second ticket for these same strikes — for legging in, not for correcting a mistake"
                  style={EX_LINK}>Log again</button>
              </div>
            ) : logGate.ok ? (
              <button data-testid="log-trade" onClick={handleLog} disabled={logging}
                style={{padding:'12px 18px',borderRadius:10,border:'none',minHeight:46,
                  background: logging ? 'var(--c-1a4d24)' : 'var(--c-238636)', color:'#fff', fontSize:15, fontWeight:700,
                  cursor: logging ? 'default' : 'pointer', opacity: logging ? 0.7 : 1}}>
                {logging ? 'Logging…' : 'Log trade'}
              </button>
            ) : (
              <div style={{display:'flex',flexDirection:'column',gap:4}}>
                <button data-testid="log-trade" disabled title={logGate.why}
                  style={{padding:'12px 18px',borderRadius:10,minHeight:46,fontSize:14,fontWeight:600,cursor:'not-allowed',
                    border:`1px solid ${logGate.tone === 'bad' ? 'var(--c-6e2427)' : logGate.tone === 'warn' ? 'var(--c-9e6a03)' : 'var(--c-30363d)'}`,
                    background: logGate.tone === 'bad' ? 'var(--c-2d0f11)' : logGate.tone === 'warn' ? 'var(--c-1f1a0d)' : 'var(--c-1c2128)',
                    color: logGate.tone === 'bad' ? 'var(--c-f85149)' : logGate.tone === 'warn' ? 'var(--c-d29922)' : 'var(--c-8b949e)'}}>
                  {logGate.label}
                </button>
                {logGate.pick && onPickAccount && pickableAccounts(accounts).length > 0 && (
                  <select data-testid="log-pick-account" aria-label="Account to log to" value=""
                    onChange={e => { if (e.target.value) onPickAccount(e.target.value); }}
                    style={{padding:'7px 10px',borderRadius:8,border:'1px solid var(--c-9e6a03)',background:'var(--c-0d1117)',
                      color:'var(--c-e6edf3)',fontSize:14,fontWeight:600}}>
                    <option value="">Choose account…</option>
                    {pickableAccounts(accounts).map(a => <option key={a.id} value={a.id}>{a.name || a.id}</option>)}
                  </select>
                )}
                {logGate.anyway && (
                  <button data-testid="log-anyway" onClick={handleLog}
                    title="Write this ticket despite the blocker — it is logged with the blocker in its notes"
                    style={{...EX_LINK,alignSelf:'flex-start'}}>Log anyway</button>
                )}
              </div>
            )}
            {/* One button; the rest behind ⋯ (Oct 2026). */}
            <div style={{display:'flex',gap:8,alignItems:'center',flexWrap:'wrap'}}>
              {shadowSave.state === 'saved' && <span data-testid="save-review-done" style={{fontSize:12,color:'var(--c-3fb950)'}}>✓ Saved for review</span>}
              <MoreMenu items={[
                { label: shadowSave.state === 'saving' ? 'Saving…' : shadowSave.state === 'saved' ? '✓ Saved for review' : 'Save for review',
                  testid: 'save-review', onClick: () => recordVerdict(true), disabled: !!shadowWhyNot || shadowSave.state === 'saving',
                  title: shadowWhyNot ? `Cannot record this ticket: ${shadowWhyNot}` : 'Record this verdict now, so the learning loop judges it later whether or not you trade it' },
                { label: 'Print summary', testid: 'print-summary', onClick: handlePrint },
                isOverride && { label: 'Clear override', testid: 'clear-override', onClick: () => setOverrideStrat(null), color: 'var(--c-d29922)' },
              ]} />
            </div>
            {(shadowWhyNot || shadowSave.state === 'error') && (
              <span data-testid="save-review-why" style={{ fontSize: 12, color: shadowSave.state === 'error' ? 'var(--c-f85149)' : 'var(--c-8b949e)' }}>
                {shadowSave.state === 'error' ? `Not recorded — ${shadowSave.msg}` : `Not recorded: ${shadowWhyNot}`}
              </span>
            )}
          </div>
        {logNoteOpen && (
          <div style={{flexBasis:'100%',display:'flex',flexWrap:'wrap',gap:6,alignItems:'center',maxWidth:720}}>
            <label data-testid="log-working" title="Record this as a resting order rather than a position. The limit above is written as what you ASKED; nothing is claimed about the fill until you reconcile the fills from TWS. Its risk still counts in full against the open-risk cap, shown separately."
              style={{flexBasis:'100%',display:'flex',alignItems:'center',gap:7,fontSize:12.5,
                color: workingOrder ? 'var(--c-bc8cff)' : 'var(--c-a8b2be)',cursor:'pointer'}}>
              <input type="checkbox" checked={workingOrder} onChange={e=>setWorkingOrder(e.target.checked)} />
              Order sent, not filled yet
              {workingOrder && <span className="mono" style={{color:'var(--c-8b949e)'}}>
                — resting at {ticketNet === '' ? '—' : ticketNet}; reconcile the fills from Open positions when it fills
              </span>}
            </label>
            <input autoFocus type="text" value={logNote}
              onChange={e=>setLogNote(e.target.value)}
              onKeyDown={e=>{ if (e.key==='Enter') { e.preventDefault(); confirmLog(); } else if (e.key==='Escape') { setLogNoteOpen(false); } }}
              placeholder="Add a note for this trade (optional) — your rationale, plan, or anything to remember"
              style={{flex:1,padding:'7px 10px',borderRadius:8,border:'1px solid var(--c-30363d)',background:'var(--c-0d1117)',color:'var(--c-e6edf3)',fontSize:13,outline:'none'}} />
            <button onClick={confirmLog} style={{padding:'6px 14px',borderRadius:8,border:'none',background:'var(--c-238636)',color:'#fff',fontSize:13,fontWeight:600,cursor:'pointer'}}>Log</button>
            <button onClick={()=>setLogNoteOpen(false)} title="Abort logging (nothing is written)"
              style={{padding:'6px 12px',borderRadius:8,border:'1px solid var(--c-30363d)',background:'transparent',color:'var(--c-a8b2be)',fontSize:13,cursor:'pointer'}}>Cancel</button>
          </div>
        )}
        </section>
      )}

      {/* ── 4 · EVIDENCE DRAWER ── closed by default. Every panel stays mounted
          (display:none) so half-typed inputs and open details survive a tab switch. */}
      {vGrid && renderVisionWhy()}
      <section data-testid="evidence" style={{borderRadius:12,background:'var(--c-161b22)',border:'1px solid var(--c-21262d)'}}>
        <div style={{display:'flex',alignItems:'center',gap:4,flexWrap:'wrap',padding:'8px 10px'}}>
          <span style={{...EX_LBL,padding:'0 8px 0 6px'}}>Evidence</span>
          {drawerTabs.map(t => {
            const on = drawerTab === t.id;
            return (
              <button key={t.id} data-testid={'drawer-tab-' + t.id} onClick={() => setDrawerTab(on ? null : t.id)}
                aria-pressed={on}
                style={{display:'inline-flex',alignItems:'center',gap:7,padding:'6px 11px',borderRadius:7,fontSize:13,cursor:'pointer',minHeight:34,
                  border:`1px solid ${on ? 'var(--c-58a6ff)' : (t.dot === 'var(--c-f85149)' && t.id === 'inputs') ? 'var(--c-6e2427)' : 'transparent'}`,
                  background:on ? 'var(--c-1c2128)' : (t.dot === 'var(--c-f85149)' && t.id === 'inputs') ? 'var(--c-2d0f11)' : 'transparent',color:on ? 'var(--c-ffffff)' : 'var(--c-a8b2be)'}}>
                <span style={{width:7,height:7,borderRadius:'50%',background:t.dot}} />
                {t.label}
                {t.meta ? <span className="mono" style={{fontSize:12,color:'var(--c-8b949e)'}}>{t.meta}</span> : null}
              </button>
            );
          })}
          <span style={{marginLeft:'auto',fontSize:12.5,color:'var(--c-8b949e)',paddingRight:6}}>
            {drawerTab ? 'Click the tab again to close' : ''}
          </span>
        </div>
        {/* Vision: the data-in chip and the source tags on the ticket say what came from
            TWS, so this strip only shows when something required is still blank. */}
        {inputChips.length > 0 && (!vGrid || nMissing > 0) && (
          <div data-testid="input-chips" style={{display:'flex',alignItems:'center',gap:6,flexWrap:'wrap',padding:'8px 12px 10px',borderTop:'1px solid var(--c-21262d)'}}>
            <span style={{...EX_LBL,marginRight:4}} title="Everything the Bridge does not fill. Click one to jump to it.">
              Not from Bridge{nMissing ? <span style={{color:'var(--c-f85149)'}}> · {nMissing} to enter</span> : ''}
            </span>
            {inputChips.map((c, j) => {
              const st = INPUT_CHIP[c.state];
              return (
                <button key={c.k + j} data-testid={'input-chip-' + c.k} data-state={c.state} onClick={() => openField(c.k)}
                  title={st.tip}
                  style={{display:'inline-flex',alignItems:'center',gap:6,padding:'4px 9px',borderRadius:6,fontSize:12.5,cursor:'pointer',
                    border:`1px ${c.state === 'nofeed' ? 'dashed' : 'solid'} ${st.border}`,background:st.bg,color:st.fg,minHeight:28}}>
                  <span style={{width:6,height:6,borderRadius:'50%',background:st.fg}} />
                  <span className={c.state === 'missing' ? '' : 'mono'}>{c.text}</span>
                </button>
              );
            })}
          </div>
        )}
      </section>

      <div data-testid="evidence-body" style={{display: drawerTab ? 'block' : 'none'}}>
        {/* ── INPUTS PANEL ── */}
        <div className="card" style={{...tabShow('inputs'),maxWidth:1040}}>

          {/* Source legend — the SAME colours the per-field states already use:
              green = the feed / LIVE badge, amber = Inp's manual (held) state,
              dim grey = Inp's stale (not returned by the last pull) state. */}
          <div style={{display:'flex',alignItems:'center',gap:14,flexWrap:'wrap',fontSize:12,color:'var(--c-a8b2be)',lineHeight:1,marginBottom:2}}>
            <span style={{display:'inline-flex',alignItems:'center',gap:4}}><span style={{width:6,height:6,borderRadius:'50%',background:'var(--c-3fb950)',display:'inline-block'}}/>live feed</span>
            <span style={{display:'inline-flex',alignItems:'center',gap:4}}><span style={{width:6,height:6,borderRadius:'50%',background:'var(--c-d29922)',display:'inline-block'}}/>manual ✎</span>
            <span style={{display:'inline-flex',alignItems:'center',gap:4}}><span style={{width:6,height:6,borderRadius:'50%',background:'var(--c-9aa4b0)',display:'inline-block'}}/>stale</span>
          </div>

          {/* Market Data */}
          <InputSection
            title="Market data"
            info="Price, high, low from your chart or auto-filled from IBKR. VWAP 5 is the anchored session VWAP (used for position and distance). VWAP last 30m / prior 30m are rolling windows used for the trend read — unlike the anchored line, their slope does not decay as the session wears on. VWAP acceptance is the share (0-1) of the last twelve 5-min bars that closed above the session VWAP; leave blank if unknown. SPX uses SPY VWAP ×10 automatically."
            missing={secMissing.market}
            collapsed={isCollapsed('market')}
            onToggle={() => toggleSection('market')}
            onExpand={() => expandSection('market')}
            actions={<>
              {dataFresh && (
                <span title={(dataFresh.label || '') + (dataFresh.asOf ? ' \u00b7 quote stamped ' + new Date(dataFresh.asOf).toLocaleString('en-AU') : '')
                  + (feed && feed.missing && feed.missing.length ? '\n' + feed.missing.length + ' field(s) not returned by this pull: ' + feed.missing.join(', ') : '')}
                  style={{padding:'2px 8px',borderRadius:4,fontSize:12,fontWeight:700,letterSpacing:'0.04em',whiteSpace:'nowrap',
                    background: dataFresh.isLive ? 'var(--c-0d2818)' : 'var(--c-161b22)',
                    color: dataFresh.isLive ? 'var(--c-3fb950)' : 'var(--c-a8b2be)',
                    border: '1px solid ' + (dataFresh.isLive ? 'var(--c-238636)' : 'var(--c-30363d)')}}>
                  {dataFresh.isLive ? (dataFresh.dataType === 'implied' ? '\u25cf LIVE \u00b7 FROM OPTIONS' : '\u25cf LIVE') : /delayed/.test(dataFresh.dataType || '') ? '\u25cb DELAYED' : '\u25cb LAST CLOSE'}
                  {(dataFresh.pulledAt || dataFresh.asOf) && <span style={{fontWeight:600}}> {clockOf(dataFresh.pulledAt || dataFresh.asOf)}</span>}
                  <span style={{fontWeight:400,opacity:0.75}}> · {agoOf(dataFresh.pulledAt || dataFresh.asOf, tick)}</span>
                </span>
              )}
              {justRefreshed && (
                <span style={{padding:'2px 8px',borderRadius:4,fontSize:12,fontWeight:700,letterSpacing:'0.04em',whiteSpace:'nowrap',
                  background:'var(--c-0d2818)',color:'var(--c-3fb950)',border:'1px solid var(--c-238636)'}}>
                  ✓ REFRESHED{feed && feed.missing && feed.missing.length ? ' · ' + feed.missing.length + ' missing' : ''}
                </span>
              )}
              {heldKeys.length > 0 && (
                <button onClick={releaseHolds}
                  title={'You are holding ' + heldKeys.length + ' hand-typed market field(s); auto-fill leaves them alone. Click to release them and take the last feed value back.'}
                  style={{padding:'2px 8px',borderRadius:4,fontSize:12,fontWeight:700,letterSpacing:'0.04em',whiteSpace:'nowrap',
                    background:'var(--c-2d1a0d)',color:'var(--c-d29922)',border:'1px solid var(--c-5a3a1a)',cursor:'pointer'}}>
                  ✎ {heldKeys.length} MANUAL
                </button>
              )}
              <button onClick={handleLoadFromTWS} disabled={loadingTws}
                title="Load an open option position from TWS into the ticket, then pull market data"
                style={{padding:'3px 10px',borderRadius:6,border:'1px solid var(--c-30363d)',background:loadingTws?'var(--c-161b22)':'transparent',color:loadingTws?'var(--c-a8b2be)':'var(--c-3fb950)',fontSize:12.5,fontWeight:600,cursor:'pointer'}}>
                {loadingTws ? 'Loading…' : '📥 Load position (TWS)'}
              </button>
              <button onClick={handleAutoFill} disabled={autoFilling}
                style={{padding:'3px 10px',borderRadius:6,border:'1px solid var(--c-30363d)',background:autoFilling?'var(--c-161b22)':'transparent',color:autoFilling?'var(--c-a8b2be)':'var(--c-2f81f7)',fontSize:12.5,fontWeight:600,cursor:'pointer'}}>
                {autoFilling ? 'Fetching...' : '⚡ Auto-fill'}
              </button>
            </>}
            pinned={twsStructures && twsStructures.length > 1 && (
            <div style={{border:'1px solid var(--c-30363d)',borderRadius:8,padding:10,marginBottom:8,background:'var(--c-0d1117)'}}>
              <div style={{fontSize:13,color:'var(--c-a8b2be)',marginBottom:6}}>Multiple open positions in TWS — pick one:</div>
              {twsStructures.map((s, i) => (
                <button key={i} onClick={() => applyTwsStructure(s)}
                  style={{display:'block',width:'100%',textAlign:'left',padding:'6px 8px',marginBottom:4,borderRadius:6,border:'1px solid var(--c-30363d)',background:'transparent',color:'var(--c-c9d1d9)',fontSize:13,cursor:'pointer'}}>
                  <b>{s.underlying}</b> {s.shape} · {s.legCount} legs · strikes {s.strikes.join('/')} · {s.isCredit ? 'credit' : 'debit'} ${Math.abs(Math.round((s.netCreditDebit||0)*100))} · exp {s.expiry}
                </button>
              ))}
              <button onClick={() => setTwsStructures(null)}
                style={{marginTop:4,padding:'3px 8px',borderRadius:5,border:'none',background:'transparent',color:'var(--c-a8b2be)',fontSize:12.5,cursor:'pointer'}}>Cancel</button>
            </div>
          )}>
          <div className="grid grid-cols-2 gap-2.5">
            <Sel label="Underlying" value={is0?i0.underlying:i45.underlying} onChange={v=>is0?set0('underlying',v):set45('underlying',v)} options={UNDERLYING_LIST}/>
            <Inp label="Price" {...mk('price')} value={is0?i0.price:i45.price} onChange={v=>is0?set0('price',v):set45('price',v)}/>
            {is0 ? <>
              <Inp label="Day high" {...mk('high')} value={i0.high} onChange={v=>set0('high',v)}/>
              <Inp label="Day low" {...mk('low')} value={i0.low} onChange={v=>set0('low',v)}/>
              <Inp label={`VWAP 5${vwapScaled ? ' (SPY→x10)' : ''}`} {...mk('vwap5')} value={i0.vwap5} onChange={v=>set0('vwap5',v)}/>
              <Inp label={`VWAP 5 -30min${vwapScaled ? ' (x10)' : ''}`} {...mk('vwap5_30')} value={i0.vwap5_30} onChange={v=>set0('vwap5_30',v)}/>
              <Inp label={`VWAP last 30m${vwapScaled ? ' (x10)' : ''}${i0.emaTrend ? ' · fallback' : ''}${feed && feed.pending && feed.pending.includes('vwapRoll30') ? ' — from 10:30 ET' : ''}`} {...mk('vwapRoll30')} value={i0.vwapRoll30} onChange={v=>set0('vwapRoll30',v)}/>
              <Inp label={`VWAP prior 30m${vwapScaled ? ' (x10)' : ''}${i0.emaTrend ? ' · fallback' : ''}${feed && feed.pending && feed.pending.includes('vwapRoll30Prior') ? ' — from 10:30 ET' : ''}`} {...mk('vwapRoll30Prior')} value={i0.vwapRoll30Prior} onChange={v=>set0('vwapRoll30Prior',v)}/>
              <Inp label="VWAP acceptance (0-1)" {...mk('vwapAccept')} value={i0.vwapAccept} onChange={v=>set0('vwapAccept',v)}/>
              <Sel label={`Short-term trend · 5-min EMA 8/21${/^(SPX|XSP)$/.test(i0.underlying) ? ' (SPY)' : ''}${notFed('emaTrend') ? ' — no feed' : ''}`} value={i0.emaTrend || ''}
                onChange={v=>set0('emaTrend',v)}
                options={[{ value: '', label: '— (use VWAP 30m)' }, { value: 'up', label: 'Up — price > EMA 8 > EMA 21' }, { value: 'down', label: 'Down — price < EMA 8 < EMA 21' }, { value: 'mixed', label: 'Mixed' }]} />
              <Inp label="EM" {...mk('em')} value={i0.em} onChange={v=>{setI0(prev=>({...prev, em:v, emSource:'manual', straddleCall:'', straddlePut:''})); markHeld('0','em');}}/>
              <Inp label="ATR 1 Day" {...mk('atr')} value={i0.atr} onChange={v=>set0('atr',v)}/>
              <Inp label="ATR 5m" {...mk('atr5')} value={i0.atr5} onChange={v=>set0('atr5',v)}/>
              <Inp label="ATR 2h" {...mk('atr2h')} value={i0.atr2h} onChange={v=>set0('atr2h',v)}/>
              <Inp label="VIX" {...mk('vix')} value={i0.vix} onChange={v=>set0('vix',v)}/>
              <Inp label="VIX1D" {...mk('vix1d')} value={i0.vix1d} onChange={v=>set0('vix1d',v)}/>
            </> : <>
              <Inp label="VIX" {...mk('vix')} value={i45.vix} onChange={v=>set45('vix',v)}/>
            </>}
          </div>

          {/* EM: source + BOTH rulers. Remaining drives strikes/POP; session drives
              move-consumed, regime and every "% EM" score. One number used to do both. */}
          {is0 && r.emDetail && (
            <div style={{marginTop:6,padding:'7px 10px',borderRadius:8,background:'var(--c-0d1117)',border:`1px solid ${r.emDisagree ? 'var(--c-5a3a1a)' : 'var(--c-21262d)'}`}}>
              <div style={{display:'flex',alignItems:'center',justifyContent:'space-between',flexWrap:'wrap',gap:8}}>
                <div style={{fontSize:13,lineHeight:1.4,color: r.emIsStraddle ? 'var(--c-3fb950)' : i0.emSource==='manual' ? 'var(--c-58a6ff)' : 'var(--c-e3a008)'}}>
                  <b>EM {r.emIsStraddle ? '(straddle)' : i0.emSource==='manual' ? '(manual)' : '(VIX model)'}:</b><Info text="Expected move - how far the market is priced to travel, in points. The engine keeps TWO rulers and uses both. REMAINING (now to the close) sets strikes, breakevens and POP. SESSION (open to close) sets move-consumed, regime and every '% EM' score. They differ by sqrt(fraction of session left), so Remaining is always the smaller number - that is scale, not disagreement. SOURCE: straddle (green) = ATM call + put x 1.2533, the market's own priced move with skew and events baked in - preferred. VIX model (amber) = VIX1D / sqrt(252) x the cash open, the fallback when option data is not subscribed. Manual (blue) = your number, always read as a SESSION EM. SD mult converts a straddle to 1 SD: straddle = 0.7979 x S x sigma x sqrt(T), so 1 SD = straddle x 1.2533. Leave it at 1.2533. The line underneath cross-checks the two sources like-for-like by putting the straddle back on the session ruler and comparing its implied session vol against VIX1D; more than 15% apart reads DISAGREE and raises a warning. 'Single source - no cross-check available' means only one source is live, so nothing is validating it. What-if re-runs every EM-driven reading off the other volatility input, so you can see which numbers actually depend on the EM source and which do not." /> {r.emDetail}
                </div>
                <div style={{display:'flex',alignItems:'center',gap:5}}>
                  <span style={{fontSize:12.5,color:'var(--c-a8b2be)'}} title="Straddle to 1 SD. Black-Scholes ATM identity: straddle = 0.7979 x S x sigma x sqrt(T), so 1 SD = straddle x 1.2533. Leave at 1.2533 unless you know why you're changing it.">SD mult</span>
                  <input type="number" step="0.01" value={i0.straddleHaircut}
                    onChange={e=>set0('straddleHaircut', e.target.value)}
                    style={{width:60,padding:'3px 6px',borderRadius:5,border:'1px solid var(--c-30363d)',background:'var(--c-0d1117)',color:'var(--c-e6edf3)',fontSize:13,fontFamily:'JetBrains Mono,monospace'}} />
                </div>
              </div>
              {(r.emRemainingDetail || r.emSessionDetail) && (
                <div style={{display:'flex',gap:16,flexWrap:'wrap',marginTop:6,fontSize:12.5,lineHeight:1.5,fontFamily:'JetBrains Mono,monospace',color:'var(--c-e6edf3)'}}>
                  <div><span style={{color:'var(--c-a8b2be)'}}>Remaining</span> (strikes, POP, breakevens): {r.emRemainingDetail}</div>
                  <div><span style={{color:'var(--c-a8b2be)'}}>Session</span> (move-consumed, regime, % EM): {r.emSessionDetail}</div>
                </div>
              )}
              {(r.em365VIX > 0 || r.ivxEM > 0) && (
                <div data-testid="em-tasty" style={{marginTop:4,fontSize:12.5,lineHeight:1.4,color:'var(--c-a8b2be)',fontFamily:'JetBrains Mono,monospace'}}
                  title="tastytrade quotes the VIX and VIX1D expected moves as price × vol ÷ √365 (a 24-hour day). This engine's own rulers use √252 (a trading day), so they read about 1.2× larger for the same VIX. IVX is the 0DTE straddle × 0.85 — the brown bar.">
                  tastytrade EM (÷√365): VIX ±{(r.em365VIX || 0).toFixed(0)} · VIX1D ±{(r.em365V1D || 0).toFixed(0)}{r.ivxEM > 0 ? ` · IVX ±${r.ivxEM.toFixed(0)}` : ''}
                  <span style={{fontFamily:'inherit',color:'var(--c-6e7681)'}}> — engine's rulers (÷√252) read ~1.2× these</span>
                </div>
              )}
              {r.emAgreeDetail && (
                <div style={{marginTop:4,fontSize:12.5,lineHeight:1.4,color: r.emDisagree ? 'var(--c-e3a008)' : 'var(--c-a8b2be)'}}>
                  {r.emDisagree ? '\u26a0 ' : ''}{r.emAgreeDetail}
                </div>
              )}
              {r.emScaleShift != null && Math.abs(r.emScaleShift - 1) > 0.08 && r.moveConsumedLegacy != null && (
                <div style={{marginTop:4,fontSize:12.5,lineHeight:1.4,color:'var(--c-a8b2be)'}}>
                  Scale fix: move-consumed reads {(r.moveConsumed*100).toFixed(0)}% on the session ruler
                  (old build showed {(r.moveConsumedLegacy*100).toFixed(0)}%).
                </div>
              )}
              {altVol && (
                <div style={{marginTop:7,paddingTop:6,borderTop:'1px solid var(--c-21262d)'}}>
                  <div style={{display:'flex',alignItems:'center',justifyContent:'space-between',gap:8,flexWrap:'wrap'}}>
                    <div style={{fontSize:12.5,color:'var(--c-a8b2be)',lineHeight:1.4}}>
                      What if EM came from <b style={{color:'var(--c-e6edf3)'}}>{altVol.label}</b>?
                      {altVol.changed === 0
                        ? ' \u2014 nothing changes.'
                        : ` \u2014 ${altVol.changed} of ${altVol.rows.length} readings move.`}
                    </div>
                    <button onClick={()=>setShowWhatIf(v=>!v)}
                      style={{padding:'3px 9px',borderRadius:5,border:'1px solid var(--c-30363d)',background:showWhatIf?'var(--c-1f2937)':'var(--c-0d1117)',
                        color:'var(--c-a8b2be)',fontSize:12.5,cursor:'pointer',whiteSpace:'nowrap'}}>
                      {showWhatIf ? 'Hide' : 'Show'} what-if
                    </button>
                  </div>
                  {showWhatIf && (
                    <div style={{marginTop:6,display:'grid',gridTemplateColumns:'auto 1fr 1fr',gap:'3px 12px',
                      fontSize:12.5,fontFamily:'JetBrains Mono,monospace',alignItems:'baseline'}}>
                      <div style={{color:'var(--c-a8b2be)'}} />
                      <div style={{color:'var(--c-a8b2be)',textAlign:'right'}}>now</div>
                      <div style={{color:'var(--c-a8b2be)',textAlign:'right'}}>{altVol.short}</div>
                      {altVol.rows.flatMap((row, ix) => {
                        const moved = row.now !== row.alt;
                        return [
                          <div key={ix+'k'} style={{color:'var(--c-a8b2be)'}}>{row.k}</div>,
                          <div key={ix+'n'} style={{textAlign:'right',color:'var(--c-e6edf3)'}}>{row.now}</div>,
                          <div key={ix+'a'} style={{textAlign:'right',color:moved?'var(--c-e3a008)':'var(--c-8b949e)',
                            fontWeight:moved?600:400}}>{row.alt}</div>
                        ];
                      })}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
          </InputSection>

          {/* Vol surface (45DTE only) */}
          {!is0 && (
            <InputSection
              title="Vol surface"
              info={"All of these fill from TWS (Auto-fill, or the Fetch button here). IV = ATM model IV at the trade's expiry; it drives EM45 and the strikes, and a blank IV blocks the decision. IV Rank = where IB's 30-day IV sits in its 52-week range (percentile shown underneath — it is steadier after a spike). HV = IB's 30-day historical vol, for the IV/HV ratio. IV Front / IV Back = ATM IV at the listed expiries nearest 30 and 90 days. Term bias is DERIVED from them: Front/Back below 0.95 = contango (15 pts), 0.95-1.02 = flat (8), above 1.02 = backwardation (0, and a hard blocker on short premium). The dropdown only appears when Front/Back are missing; blank = unknown = 0 pts. Skew = 25-delta put IV minus 25-delta call IV at the trade's expiry, in vol points. Type any value to override it — later fetches leave it alone (amber ✎)."}
              missing={secMissing.vol}
              collapsed={isCollapsed('vol')}
              onToggle={() => toggleSection('vol')}
              onExpand={() => expandSection('vol')}
              actions={<>
                {volMeta && volMeta.asOf && (() => {
                  const age = Math.max(0, Math.round((Date.now() - new Date(volMeta.asOf).getTime()) / 60000));
                  const rt = volMeta.dataType === 'realtime';
                  return <span title={'Vol surface pulled ' + new Date(volMeta.asOf).toLocaleTimeString() + ' · ' + (volMeta.dataType || '')}
                    style={{fontSize:12,fontWeight:700,letterSpacing:'0.04em',padding:'2px 8px',borderRadius:4,
                      background: rt ? 'var(--c-0d2818)' : 'var(--c-161b22)', color: rt ? 'var(--c-3fb950)' : 'var(--c-a8b2be)',
                      border: '1px solid ' + (rt ? 'var(--c-238636)' : 'var(--c-30363d)')}}>
                    {(volMeta.dataType === 'realtime' ? 'LIVE' : (volMeta.dataType || '').toUpperCase()) + (age < 1 ? ' · now' : ' · ' + age + 'm ago')}
                  </span>;
                })()}
                <button onClick={() => fetchVolSurface()} disabled={fetchingVol}
                  title="Pull IV, IV Rank, HV, IV Front/Back and Skew from TWS for this underlying and DTE"
                  style={{padding:'3px 10px',borderRadius:6,border:'1px solid var(--c-30363d)',background:fetchingVol?'var(--c-161b22)':'transparent',color:fetchingVol?'var(--c-a8b2be)':'var(--c-2f81f7)',fontSize:12.5,fontWeight:600,cursor:'pointer'}}>
                  {fetchingVol ? 'Fetching…' : '🔄 Fetch vol'}
                </button>
              </>}>
              <div className="grid grid-cols-2 gap-2.5">
                <Inp label="IV Rank (%)" {...mk('ivr')} value={i45.ivr} onChange={v=>set45('ivr',v)}/>
                <Inp label="IV (%)" {...mk('iv')} value={i45.iv} onChange={v=>set45('iv',v)}/>
                <Inp label="HV (%)" {...mk('hv')} value={i45.hv} onChange={v=>set45('hv',v)}/>
                <Inp label="IV Front (~30d)" {...mk('ivFront')} value={i45.ivFront} onChange={v=>set45('ivFront',v)}/>
                <Inp label="IV Back (~90d)" {...mk('ivBack')} value={i45.ivBack} onChange={v=>set45('ivBack',v)}/>
                <Inp label="Skew (25Δ, vol pts)" {...mk('skew')} value={i45.skew} onChange={v=>set45('skew',v)}/>
                {r && r.termDerived ? (() => {
                  const tb = r.termBias || '';
                  const col = tb === 'contango' ? 'var(--c-3fb950)' : tb === 'flat' ? 'var(--c-d29922)' : 'var(--c-f85149)';
                  return (<div>
                    <label className="text-[12.5px] text-[var(--c-c9d1d9)] block mb-1" title="Derived from IV Front / IV Back — clear either to set it by hand">Term bias — from Front/Back</label>
                    <div className="w-full px-3 py-2 bg-[var(--c-0d1117)] border border-[var(--c-30363d)] rounded-lg text-sm mono flex justify-between items-center">
                      <span style={{color:col,fontWeight:700}}>{tb || '—'}</span>
                      <span className="text-[var(--c-9aa4b0)]">{r.termRatio != null ? r.termRatio.toFixed(2) : ''}</span>
                    </div>
                  </div>);
                })() : (
                  <Sel label="Term bias — manual (no Front/Back)" value={i45.termBias} onChange={v=>set45('termBias',v)} options={TERM_BIASES}/>
                )}
              </div>
              {volMeta && (() => {
                const e = volMeta.expiries || {};
                const sd = volMeta.skewDetail;
                const fmtE = (x, n) => x ? x.slice(4,6) + '/' + x.slice(6,8) + (n != null ? ' (' + n + 'd)' : '') : '—';
                const bits = [];
                if (volMeta.ivPctl != null) bits.push('IV pctl ' + volMeta.ivPctl.toFixed(0) + '%');
                if (volMeta.iv30 != null) bits.push('IB 30d IV ' + volMeta.iv30.toFixed(1) + (volMeta.iv52wLow != null ? ' (52w ' + volMeta.iv52wLow.toFixed(1) + '–' + volMeta.iv52wHigh.toFixed(1) + ')' : ''));
                if (volMeta.hvSource === 'close-to-close-30d') bits.push('HV from closes (IB HV unavailable)');
                const exps = 'Trade ' + fmtE(e.trade, e.tradeDte) + (volMeta.atmStrike ? ' @ ' + volMeta.atmStrike : '')
                  + ' · Front ' + fmtE(e.front, e.frontDte) + ' · Back ' + fmtE(e.back, e.backDte);
                const sk = sd ? '25Δ P ' + sd.put.strike + ' ' + sd.put.iv.toFixed(1) + ' / C ' + sd.call.strike + ' ' + sd.call.iv.toFixed(1) : '';
                return (<div className="mt-2 text-[12px] text-[var(--c-9aa4b0)] leading-relaxed">
                  {bits.length > 0 && <div>{bits.join(' · ')}</div>}
                  <div>{exps}{sk ? ' · ' + sk : ''}</div>
                  {(volMeta.notes || []).map((n, i) => <div key={i} className="text-[var(--c-d29922)]">⚠ {n}</div>)}
                </div>);
              })()}
            </InputSection>
          )}

          {/* Trade setup (45DTE only) */}
          {!is0 && (
            <InputSection
              title="Trade setup"
              info="Days to expiry and directional outlook — these steer strategy selection and the 21-DTE exit maths. DTE defaults to 45 when blank."
              collapsed={isCollapsed('setup')}
              onToggle={() => toggleSection('setup')}
              onExpand={() => expandSection('setup')}>
              <div className="grid grid-cols-2 gap-2.5">
                <Inp label="DTE" value={i45.dte} onChange={v=>set45('dte',v)}/>
                <Sel label="Outlook" value={i45.outlook} onChange={v=>set45('outlook',v)} options={OUTLOOKS}/>
              </div>
              <TrendReadout trend={trendNow} held={!!held['45:outlook']} outlook={i45.outlook}
                oldBridge={!!(volMeta && volMeta.oldBridge && (!volMeta.und || volMeta.und === i45.underlying))}
                vixTermRatio={trendNow ? volMeta.vixTermRatio : null} source={volMeta && volMeta.dailySource}
                onUseTrend={() => { setHeld(h => { const o = { ...h }; delete o['45:outlook']; return o; });
                  setI45(p => ({ ...p, outlook: trendNow.outlook })); }} />
            </InputSection>
          )}

          {/* ES Overnight (0DTE only) */}
          {is0 && (
            <InputSection
              title={<>ES overnight{esContract && ` \u00b7 ${esContract}`}</>}
              info="ES futures (the contract named in the title) read from 5-minute Globex bars, so the numbers don't depend on when you click Auto-fill. Prior close = the 16:00 ET bar of the previous session. Pre-open = the 08:45 ET bar of this session (before 08:45 it is the latest bar, marked 'latest'). Overnight High/Low = 18:00 ET previous session to 09:30 ET. ES trades ABOVE the cash index by carry until expiry — the basis line shows by how much — so compare these with an ES quote, not an SPX chart. ES EM = expected move for ES. Used for move consumed and continuation/reversal detection."
              collapsed={isCollapsed('es')}
              onToggle={() => toggleSection('es')}
              onExpand={() => expandSection('es')}>
              {i0.esDelayed && (
                <div style={{margin:'2px 0 8px',padding:'5px 9px',borderRadius:6,background:'var(--c-2d1a0d)',border:'1px solid var(--c-5a3a1a)',fontSize:12.5,color:'var(--c-e3a008)',lineHeight:1.4}}>
                  ⚠ ES data is <b>delayed ~10 min</b> — no CME real-time subscription. Overnight range, move-consumed and continuation/reversal detection may be stale. Subscribe to CME Real-Time in IBKR for live ES.
                </div>
              )}
              {esMeta && (
                <div style={{margin:'2px 0 8px',fontSize:12.5,color:'var(--c-a8b2be)',lineHeight:1.5}}>
                  {esBars
                    ? <>Overnight window <span className="mono" style={{color:'var(--c-c9d1d9)'}}>{esMeta.window}</span>{esMeta.preFinal === false && <span style={{color:'var(--c-d29922)'}}> · pre-open not final until 08:45 ET</span>}</>
                    : <span style={{color:'var(--c-d29922)'}}>⚠ From the live ES quote, not bars — values depend on the time of the pull (close flips at the session end; high/low are the whole session).</span>}
                  {esMeta.basis != null && (
                    <div>ES {esMeta.esNow} − {esMeta.underlying} {esMeta.cash} = basis <b className="mono" style={{color:'var(--c-c9d1d9)'}}>{esMeta.basis >= 0 ? '+' : ''}{Number(esMeta.basis).toFixed(2)}</b> — subtract this to read ES levels on an {esMeta.underlying} chart.</div>
                  )}
                </div>
              )}
              <div className="grid grid-cols-2 gap-2.5">
                <Inp label={esPriorCloseLabel} {...mk('priorDayClose')} value={i0.priorDayClose} onChange={v=>set0('priorDayClose',v)}/>
                <Inp label={esPreOpenLabel} {...mk('esClose')} value={i0.esClose} onChange={v=>set0('esClose',v)}/>
                <Inp label="ES Overnight High" {...mk('esOvernightHigh')} value={i0.esOvernightHigh} onChange={v=>set0('esOvernightHigh',v)} bad={r.onSwapped}/>
                <Inp label="ES Overnight Low" {...mk('esOvernightLow')} value={i0.esOvernightLow} onChange={v=>set0('esOvernightLow',v)} bad={r.onSwapped}/>
                <Inp label="ES EM" {...mk('esEM')} value={i0.esEM} onChange={v=>set0('esEM',v)}/>
                <Inp label={i0.underlying + ' Open'} {...mk('cashOpen')} value={i0.cashOpen} onChange={v=>set0('cashOpen',v)}/>
              </div>
              {r.onSwapped && (
                <div style={{margin:'8px 0 0',padding:'5px 9px',borderRadius:6,background:'var(--c-3d1418)',border:'1px solid var(--c-7d2b2b)',fontSize:12.5,color:'var(--c-f85149)',lineHeight:1.4}}>
                  ⚠ <b>High is below Low</b> — these two look swapped. Scoring has been corrected to a {(r.onHigh-r.onLow).toFixed(1)} pt range, but fix the inputs: an inverted range distorts move-consumed, the regime and the strategy pick.
                  <button type="button" onClick={()=>setI0(prev=>({...prev, esOvernightHigh:prev.esOvernightLow, esOvernightLow:prev.esOvernightHigh}))}
                    style={{marginLeft:8,padding:'1px 7px',borderRadius:4,border:'1px solid var(--c-7d2b2b)',background:'var(--c-5a1e22)',color:'var(--c-ffb4b4)',cursor:'pointer'}}>Swap</button>
                </div>
              )}
            </InputSection>
          )}

          {/* Session & sizing */}
          <InputSection
            title={is0 ? 'Session & sizing' : 'Sizing'}
            info="Net credit/debit pre-fills from the engine's TARGET for this structure and is flagged as such until you change it — replace it with your broker's actual fill, because this is the number written to the trade log. Positive for credit, negative for debit. Label and box colour change automatically. POP = probability of profit (red if below breakeven POP). Win = max profit, Risk = max loss per contract (red if exceeds Kelly $). Credit/debit tape shows where your fill sits vs target range. Profit targets show TWS limit order values at 25/30/40/50/75/100%. Butterfly debit blocked above 55% of wing width. Frictions = spread (round trip) + commission as a share of MAX PROFIT — the one gauge that asks whether winning is worth anything after execution, rather than how likely winning is. Under 5% is clean, over 20% means the payoff is too thin to survive its own costs and no probability repairs it."
            missing={secMissing.sizing}
            collapsed={isCollapsed('sizing')}
            onToggle={() => toggleSection('sizing')}
            onExpand={() => expandSection('sizing')}>
          <div data-testid="live-pointer" style={{fontSize:12,color:'var(--c-8b949e)',margin:'0 0 8px'}}>
            ⚡ Live price — mid, win, risk, POP and the Price from TWS button — is at the top, under Needs you.
          </div>
          <div className="grid grid-cols-2 gap-2.5">
            <div>
              <label className="text-xs block mb-1" style={{ fontWeight: 600, color: (() => {
                const v = parseFloat(is0?i0.netCreditDebit:i45.netCreditDebit);
                const t = (!isNaN(v) && v !== 0) ? (v > 0 ? 'credit' : 'debit') : cashType;
                return t === 'credit' ? 'var(--c-3fb950)' : t === 'debit' ? 'var(--c-f85149)' : 'var(--c-a8b2be)';
              })() }}>{(() => {
                const v = parseFloat(is0?i0.netCreditDebit:i45.netCreditDebit);
                const t = (!isNaN(v) && v !== 0) ? (v > 0 ? 'credit' : 'debit') : cashType;
                return t === 'credit' ? 'Net credit ($) — expected'
                  : t === 'debit' ? 'Net debit ($) — expected'
                  : 'Net credit/debit ($)';
              })()}{netIsTarget && (
                <span title="Pre-filled from the engine's target for this structure — not a fill. Overwrite it with your actual price; this number is logged."
                  style={{marginLeft:6,padding:'1px 6px',borderRadius:4,fontSize:11,fontWeight:700,
                    letterSpacing:'0.04em',background:'var(--c-3a2d00)',color:'var(--c-e3b341)',verticalAlign:'1px'}}>
                  TARGET — REPLACE WITH FILL
                </span>
              )}<LiveTag k="netCreditDebit" /></label>
              <input type="number" step="any"
                value={is0?i0.netCreditDebit:i45.netCreditDebit}
                data-field="netCreditDebit" onChange={e=>is0?set0('netCreditDebit',e.target.value):set45('netCreditDebit',e.target.value)}
                placeholder="—"
                style={{
                  width:'100%', padding:'8px 12px', borderRadius:8, fontSize:14, fontFamily:'JetBrains Mono,monospace',
                  outline:'none', border:'1px solid',
                  borderColor: (is0?i0.netCreditDebit:i45.netCreditDebit)
                    ? (parseFloat(is0?i0.netCreditDebit:i45.netCreditDebit) > 0 ? 'var(--c-238636)' : parseFloat(is0?i0.netCreditDebit:i45.netCreditDebit) < 0 ? 'var(--c-da3633)' : 'var(--c-30363d)')
                    : 'var(--c-30363d)',
                  background: (is0?i0.netCreditDebit:i45.netCreditDebit)
                    ? (parseFloat(is0?i0.netCreditDebit:i45.netCreditDebit) > 0 ? 'var(--c-0d2818)' : parseFloat(is0?i0.netCreditDebit:i45.netCreditDebit) < 0 ? 'var(--c-2d0f0f)' : 'var(--c-0d1117)')
                    : 'var(--c-0d1117)',
                  color: (is0?i0.netCreditDebit:i45.netCreditDebit)
                    ? (parseFloat(is0?i0.netCreditDebit:i45.netCreditDebit) > 0 ? 'var(--c-3fb950)' : parseFloat(is0?i0.netCreditDebit:i45.netCreditDebit) < 0 ? 'var(--c-f85149)' : 'var(--c-c9d1d9)')
                    : 'var(--c-c9d1d9)'
                }}
              />
              {beView && <BreakevenLine v={beView} onUse={breakeven && breakeven.status === 'ok' ? applyBreakevenNet : null} />}
            {!is0 && isTimeSpread && <VolViewFlag be={beView} />}
            </div>
            <div>
              <label className="text-xs text-text-muted block mb-1">POP (%)<LiveTag k="pop" /></label>
              <input type="number" step="any"
                value={is0?i0.pop:i45.pop}
                data-field="pop" onChange={e=>is0?set0('pop',e.target.value):set45('pop',e.target.value)}
                placeholder="—"
                style={{
                  width:'100%', padding:'8px 12px', borderRadius:8, fontSize:14, fontFamily:'JetBrains Mono,monospace',
                  outline:'none', border:'1px solid',
                  borderColor: (() => {
                    const pop = parseFloat(is0?i0.pop:i45.pop) || 0;
                    const bePop = (r.bePop || 0) * 100;
                    if (!pop) return 'var(--c-30363d)';
                    return pop >= bePop ? 'var(--c-238636)' : 'var(--c-da3633)';
                  })(),
                  background: (() => {
                    const pop = parseFloat(is0?i0.pop:i45.pop) || 0;
                    const bePop = (r.bePop || 0) * 100;
                    if (!pop) return 'var(--c-0d1117)';
                    return pop >= bePop ? 'var(--c-0d2818)' : 'var(--c-2d0f0f)';
                  })(),
                  color: (() => {
                    const pop = parseFloat(is0?i0.pop:i45.pop) || 0;
                    const bePop = (r.bePop || 0) * 100;
                    if (!pop) return 'var(--c-c9d1d9)';
                    return pop >= bePop ? 'var(--c-3fb950)' : 'var(--c-f85149)';
                  })()
                }}
              />
              {r.bePop > 0 && <div style={{fontSize:11,color:'var(--c-a8b2be)',marginTop:2}}>Min POP: {(r.bePop*100).toFixed(1)}%</div>}
              {!is0 && i45.popSource === 'model' && exitSim && (
                <div data-testid="pop-model-note" style={{fontSize:11.5,color:'var(--c-58a6ff)',marginTop:2,lineHeight:1.4}}>
                  Model POP — {exitSim.paths.toLocaleString()} simulated paths, closing at the target or at {payCurve.closeDte} DTE.
                  {' '}Type TWS's POP to override.
                </div>
              )}
            </div>
            <div>
              <Inp label={!is0 && i45.winSource === 'model' ? 'Win amount ($) — model, curve peak' : isLive('win') ? <>Win amount ($)<LiveTag k="win" /></> : 'Win amount ($)'} field="win" value={is0?i0.win:i45.win} onChange={v=>is0?set0('win',v):set45('win',v)}/>
              <PrefillChip payoffVal={sizingPay?.maxProfit} fieldVal={is0?i0.win:i45.win}
                onFill={v=>is0?set0('win',v):set45('win',v)}/>
            </div>
            <div>
              <label className="text-xs text-text-muted block mb-1">Risk / contract ($)<LiveTag k="risk" /></label>
              <input type="number" step="any"
                value={is0?i0.risk:i45.risk}
                data-field="risk" onChange={e=>is0?set0('risk',e.target.value):set45('risk',e.target.value)}
                placeholder="—"
                style={{
                  width:'100%', padding:'8px 12px', borderRadius:8, fontSize:14, fontFamily:'JetBrains Mono,monospace',
                  outline:'none', border:'1px solid',
                  borderColor: (() => {
                    const riskVal = parseFloat(is0?i0.risk:i45.risk) || 0;
                    const kellyDol = r.kellyDollar || 0;
                    if (!riskVal) return 'var(--c-30363d)';
                    return riskVal <= kellyDol ? 'var(--c-238636)' : 'var(--c-da3633)';
                  })(),
                  background: (() => {
                    const riskVal = parseFloat(is0?i0.risk:i45.risk) || 0;
                    const kellyDol = r.kellyDollar || 0;
                    if (!riskVal) return 'var(--c-0d1117)';
                    return riskVal <= kellyDol ? 'var(--c-0d2818)' : 'var(--c-2d0f0f)';
                  })(),
                  color: (() => {
                    const riskVal = parseFloat(is0?i0.risk:i45.risk) || 0;
                    const kellyDol = r.kellyDollar || 0;
                    if (!riskVal) return 'var(--c-c9d1d9)';
                    return riskVal <= kellyDol ? 'var(--c-3fb950)' : 'var(--c-f85149)';
                  })()
                }}
              />
              {r.kellyDollar > 0 && <div style={{fontSize:11,color:'var(--c-a8b2be)',marginTop:2}}>Adj Kelly $: {r.kellyDollar.toFixed(0)}</div>}
              {!is0 && i45.riskSource === 'model' && (
                <div data-testid="risk-model-note" style={{fontSize:11.5,color:'var(--c-58a6ff)',marginTop:2,lineHeight:1.4}}>
                  Model risk — the most the position can lose at the near expiry (the debit for a calendar; debit + strike gap for a wide diagonal). TWS margin impact should match; type it to override.
                </div>
              )}
              <PrefillChip payoffVal={sizingPay?.maxLoss} fieldVal={is0?i0.risk:i45.risk}
                onFill={v=>is0?set0('risk',v):set45('risk',v)}/>
            </div>
          </div>
          {/* Combo quote — the two numbers TWS prints under the Strategy Builder.
              Fetch Greeks fills them from the bridge; typed by hand they work with
              no bridge at all. They drive the frictions gauge below and nothing else. */}
          <div className="grid grid-cols-2 gap-2.5 mt-2">
            <Inp label="Combo bid" value={is0?i0.comboBid:i45.comboBid}
              onChange={v=>is0?set0('comboBid',v):set45('comboBid',v)}/>
            <Inp label="Combo ask" value={is0?i0.comboAsk:i45.comboAsk}
              onChange={v=>is0?set0('comboAsk',v):set45('comboAsk',v)}/>
          </div>
          {/* What you are about to pay, against the quote and against the model.
              Four numbers in one line because the comparison IS the decision: the
              SPY 767/770/775 of 30 Sep was bid at 1.11 with fair near 0.75, and
              nothing on the screen put those side by side. (Oct 2026.) */}
          {(() => {
            const bid = parseFloat(is0 ? i0.comboBid : i45.comboBid);
            const ask = parseFloat(is0 ? i0.comboAsk : i45.comboAsk);
            if (!isFinite(bid) || !isFinite(ask) || ask < bid) return null;
            if (liveOn) return null;   // the live strip at the top of Sizing says all this, in credit/debit terms
            const mid = (bid + ask) / 2, spread = ask - bid;
            const fair = r.priceCheck ? r.priceCheck.fair : null;
            const ncd = parseFloat(is0 ? i0.netCreditDebit : i45.netCreditDebit);
            const yours = isFinite(ncd) ? -ncd : null;      // debit paid, as a positive
            // How far the typed price sits from the mid, measured in spreads. Half a
            // spread is paying the ask; more than that is paying through the market.
            const spreads = (yours != null && spread > 0) ? (yours - mid) / spread : null;
            const setPrice = v => {
              const t = (-v).toFixed(2);
              if (is0) set0('netCreditDebit', t); else set45('netCreditDebit', t);
            };
            const col = spreads == null ? 'var(--c-c9d1d9)'
              : spreads > 0.75 ? 'var(--c-f85149)' : spreads > 0.5 ? 'var(--c-d29922)' : 'var(--c-3fb950)';
            return (
              <div style={{marginTop:8,padding:'7px 9px',borderRadius:6,background:'var(--c-0d1117)',
                border:'1px solid var(--c-21262d)',fontSize:12.5,lineHeight:1.6}}>
                <div style={{display:'flex',gap:14,flexWrap:'wrap',alignItems:'center'}}>
                  <span><span style={{color:'var(--c-8b949e)'}}>bid </span><b className="mono">{bid.toFixed(2)}</b>
                    <span style={{color:'var(--c-8b949e)'}}> / ask </span><b className="mono">{ask.toFixed(2)}</b></span>
                  <span><span style={{color:'var(--c-8b949e)'}}>mid </span><b className="mono">{mid.toFixed(2)}</b></span>
                  <span><span style={{color:'var(--c-8b949e)'}}>spread </span><b className="mono">{spread.toFixed(2)}</b></span>
                  {fair != null && <span><span style={{color:'var(--c-8b949e)'}}>fair </span>
                    <b className="mono">{fair.toFixed(2)}</b></span>}
                  {yours != null && <span style={{color:col}}><span style={{color:'var(--c-8b949e)'}}>you </span>
                    <b className="mono">{yours.toFixed(2)}</b>
                    {spreads != null && <span> ({spreads >= 0 ? '+' : ''}{spreads.toFixed(1)} spreads from mid)</span>}
                  </span>}
                </div>
                <div style={{marginTop:4,color:'var(--c-9aa4b0)'}}>
                  {/* Plain guidance rather than a rule: a multi-leg combo fills at mid
                      more often than people expect, and the half-spread saved is the
                      same money as a better entry. */}
                  A limit at <b className="mono" style={{color:'var(--c-c9d1d9)'}}>{mid.toFixed(2)}</b> is usually
                  workable on a {(r.payoff?.legs?.length || 3)}-leg combo with patience; paying the ask
                  costs <b className="mono" style={{color:'var(--c-c9d1d9)'}}>{(spread / 2).toFixed(2)}</b> per
                  contract each way.
                  {fair != null && mid > 0 && Math.abs(mid - fair) > 0.10 && (
                    <> The market&rsquo;s mid is {mid > fair ? 'above' : 'below'} the model by{' '}
                      <b className="mono" style={{color:'var(--c-c9d1d9)'}}>{Math.abs(mid - fair).toFixed(2)}</b> —
                      {mid > fair ? ' implied vol is richer than the EM you typed' : ' check the quote is live'}.</>
                  )}
                </div>
                <div style={{marginTop:5,display:'flex',gap:6,flexWrap:'wrap'}}>
                  <button onClick={() => setPrice(mid)}
                    className="text-[12px] px-2 py-0.5 rounded border border-bg-border text-text-muted hover:text-white hover:border-accent transition-colors">
                    Use mid {mid.toFixed(2)}
                  </button>
                  <button onClick={() => setPrice(+(mid + spread / 4).toFixed(2))}
                    title="A quarter of the way to the ask — the usual price of getting filled promptly"
                    className="text-[12px] px-2 py-0.5 rounded border border-bg-border text-text-muted hover:text-white hover:border-accent transition-colors">
                    Mid + ¼ spread {(mid + spread / 4).toFixed(2)}
                  </button>
                  <button onClick={() => setPrice(ask)}
                    className="text-[12px] px-2 py-0.5 rounded border border-bg-border text-text-faint hover:text-white hover:border-red transition-colors">
                    Pay the ask {ask.toFixed(2)}
                  </button>
                </div>
              </div>
            );
          })()}

          {(() => {
            const f = r.frictions;
            if (!f) return (
              <div style={{marginTop:8,fontSize:12.5,color:'var(--c-9aa4b0)',lineHeight:1.5}}>
                Enter the combo bid/ask above (or press Fetch Greeks) to price what getting
                in and out of this structure costs against its maximum profit.
              </div>
            );
            const col = f.signal === 'clean' ? 'var(--c-3fb950)' : f.signal === 'acceptable' ? 'var(--c-7bc74d)'
              : f.signal === 'heavy' ? 'var(--c-d29922)' : 'var(--c-f85149)';
            const bg  = f.signal === 'prohibitive' ? 'var(--c-2d0f0f)' : f.signal === 'heavy' ? 'var(--c-2a1f00)' : 'var(--c-0d1117)';
            return (
              <div style={{marginTop:8,padding:'10px 12px',borderRadius:8,background:bg,
                border:`1px solid ${f.signal === 'prohibitive' ? 'var(--c-5c1f1f)' : 'var(--c-21262d)'}`,
                fontSize:13,lineHeight:1.5,color:'var(--c-c9d1d9)'}}>
                <div style={{display:'flex',justifyContent:'space-between',alignItems:'baseline',gap:10}}>
                  <span style={{fontWeight:600}}>Frictions</span>
                  <span className="mono" style={{color:col,fontWeight:700}}>
                    {(f.pct * 100).toFixed(0)}% of max profit · {f.signal}
                  </span>
                </div>
                <div style={{fontSize:12.5,color:'var(--c-a8b2be)',marginTop:3}}>
                  spread {f.spreadWidth.toFixed(2)} wide → ${Math.round(f.spreadCost)} round trip · commission
                  ${f.commission.toFixed(2)} on {f.legCount} contracts · <strong style={{color:'var(--c-c9d1d9)'}}>${Math.round(f.total)}</strong> to
                  get in and out of ${Math.round(fv(is0?i0:i45,'win'))} max profit
                  {r.contracts > 1 && <> · ${Math.round(f.totalAll)} at {r.contracts} contracts</>}
                </div>
                <div style={{fontSize:12.5,color:col,marginTop:4}}>{f.action}</div>
              </div>
            );
          })()}
          {/* Risk budget — the account limits Kelly sizing is computed against.
              These fields have no inputs on the panel (they seed from the account
              config), so without this line the denominator was un-auditable. */}
          {(() => {
            const b = is0 ? i0 : i45;
            return (
              <div style={{marginTop:6,fontSize:12.5,color:'var(--c-a8b2be)',lineHeight:1.5}}>
                <span onClick={()=>setShowRiskBudget(v=>!v)} style={{cursor:'pointer',userSelect:'none'}}
                  title="What Kelly sizing is computed against — click to expand">
                  {showRiskBudget ? '▾' : '▸'} Risk budget: bankroll ${fv(b,'bankroll').toFixed(0)} · max loss/trade ${fv(b,'maxLoss').toFixed(0)} · max open ${fv(b,'maxOpen').toFixed(0)}
                </span>
                {showRiskBudget && (
                  <div style={{marginTop:2,paddingLeft:14,color:'var(--c-9aa4b0)'}}>
                    Start-of-day bankroll ${fv(b,'startBR').toFixed(0)} · account {acfg.id || 'default'} — seeded from account settings
                    (bankroll / max daily loss / max open risk). Adj Kelly $ and the contract cap are computed against these numbers.
                  </div>
                )}
              </div>
            );
          })()}
          {r.targetMax > 0 && (() => {
            const ncdVal = parseFloat(is0?i0.netCreditDebit:i45.netCreditDebit) || 0;
            const actualIsCredit = ncdVal >= 0;
            return <CreditTape
              value={Math.abs(ncdVal)}
              low={r.targetLow}
              high={r.targetHigh}
              max={r.targetMax}
              isCredit={actualIsCredit}
              label={r.targetLabel}
            />;
          })()}
          {r.targetLabel && !r.targetMax && <div style={{fontSize:12.5,color:'var(--c-a8b2be)',marginTop:4,fontStyle:'italic'}}>{r.targetLabel}</div>}
          {is0 && (
            <div className="grid grid-cols-2 gap-2.5 mt-2">
              <div>
                <label className="text-xs text-text-muted block mb-1">Hours remaining</label>
                <input type="number" step="0.1"
                  value={i0.hours}
                  onChange={e=>set0('hours',e.target.value)}
                  style={{
                    width:'100%', padding:'8px 12px', borderRadius:8, fontSize:14,
                    fontFamily:'JetBrains Mono,monospace', outline:'none',
                    border:'1px solid var(--c-30363d)', background:'var(--c-0d1117)', color:'var(--c-c9d1d9)'
                  }}
                />
                <div style={{fontSize:11,color:'var(--c-8b949e)',marginTop:2}}>Auto: 3pm ET minus current time</div>
              </div>
            </div>
          )}

          {/* The profit target & stop moved to the exit-plan card on the Execution section (Nov 2026). */}

          </InputSection>

          {/* Greeks & tail risk */}
          <InputSection
            title="Greeks & tail risk"
            info="Enter from your broker's position Greeks, or fetch live from TWS. Theta = daily dollar decay, SIGNED: positive if the position collects decay, negative if it pays it (a long butterfly or debit spread before the body is reached). Fetching from TWS fills the sign for you; entering by hand, keep the minus sign - the survivability read inverts on it. Delta = price sensitivity. Gamma = delta acceleration. Gamma strike = price where gamma is highest (pin magnet). Used for trade survivability analysis (Directional Edge). UNITS: Theta, Delta, Gamma and Vega are POSITION-level (per-share greek x contracts x 100), so Delta 4.68 means the position gains $4.68 per 1 point of underlying. Wing |Δ| below is the opposite — a PER-SHARE delta between 0 and 1. Two different scales, and TWS fills both correctly; a position delta near 5 alongside a wing delta near 0.2 is not an import error. Wing |Δ|: enter the absolute delta of the lowest- and highest-strike long legs (put OR call — the engine converts each by its right) for the skew-aware P(max loss) cross-check. All Greeks are optional — nothing here blocks the decision."
            collapsed={isCollapsed('greeks')}
            onToggle={() => toggleSection('greeks')}
            onExpand={() => expandSection('greeks')}
            actions={<>
              {greeksFresh && (() => {
                const rt = greeksFresh.dataType === 'realtime';
                const dl = greeksFresh.dataType === 'delayed';
                const age = greeksFresh.asOf ? Math.max(0, Math.round((Date.now() - new Date(greeksFresh.asOf).getTime()) / 1000)) : null;
                const txt = rt ? 'REAL-TIME' : dl ? 'DELAYED ~15m' : greeksFresh.dataType === 'frozen' ? 'FROZEN' : (greeksFresh.label || '—').toUpperCase();
                const ageTxt = age == null ? '' : age < 60 ? ' \u00b7 ' + age + 's ago' : ' \u00b7 ' + Math.round(age/60) + 'm ago';
                // Net greeks are only a valid sum when every leg came off the same
                // computation. Amber the badge and name the source when they did not.
                const mixed = !!greeksFresh.greeksMixed;
                const computed = greeksFresh.greekSource === 'computed';
                const srcTxt = mixed ? ' \u00b7 ' + String(greeksFresh.greekSource || 'non-model').toUpperCase() : computed ? ' \u00b7 COMPUTED' : '';
                return <span title={(greeksFresh.label || '') + (greeksFresh.undPrice ? ' \u00b7 model px ' + greeksFresh.undPrice : '')
                    + (mixed ? ' \u00b7 not model greeks: legs served by ' + greeksFresh.greekSource + ' computation, so the net sum is unreliable - refetch' : '')
                    + (computed ? ' \u00b7 TWS sent quotes but no model greeks (no real-time underlying on this login); computed by the bridge from each leg\u2019s mid, underlying ' + (greeksFresh.undPriceSource === 'parity' ? 'from put\u2013call parity' : 'from ' + (greeksFresh.undPriceSource || 'the feed')) : '')}
                  style={{fontSize:12,fontWeight:700,letterSpacing:'0.04em',padding:'2px 8px',borderRadius:4,
                    background: mixed ? 'var(--c-2d1e0a)' : rt ? 'var(--c-0d2818)' : 'var(--c-161b22)',
                    color: mixed ? 'var(--c-e3a008)' : rt ? 'var(--c-3fb950)' : dl ? 'var(--c-e3a008)' : 'var(--c-a8b2be)',
                    border: '1px solid ' + (mixed ? 'var(--c-9e6a03)' : rt ? 'var(--c-238636)' : 'var(--c-30363d)')}}>{txt}{ageTxt}{srcTxt}</span>;
              })()}
              <button onClick={handleFetchGreeks} disabled={fetchingGreeks}
                title="Pull fresh model Greeks + underlying price for the current strikes — use right before entry"
                style={{padding:'3px 10px',borderRadius:6,border:'1px solid var(--c-30363d)',background:fetchingGreeks?'var(--c-161b22)':'transparent',color:fetchingGreeks?'var(--c-a8b2be)':'var(--c-2f81f7)',fontSize:12.5,fontWeight:600,cursor:'pointer'}}>
                {fetchingGreeks ? 'Fetching…' : '🔄 Refresh (live)'}
              </button>
            </>}>
          <div className="grid grid-cols-2 gap-2.5">
            {is0 ? <>
              <Inp label="Theta ($/day, position)" value={i0.theta} onChange={v=>set0('theta',v)}/>
              <Inp label="Delta ($ per 1 pt, position)" value={i0.delta} onChange={v=>set0('delta',v)}/>
              <Inp label="Gamma (Δ$ per 1 pt, position)" value={i0.gamma} onChange={v=>set0('gamma',v)}/>
              <Inp label="Gamma strike" value={i0.gamStrike} onChange={v=>set0('gamStrike',v)}/>
              <Inp label="Lower wing |Δ| (lowest strike)" value={i0.lowerWingDelta} onChange={v=>set0('lowerWingDelta',v)}/>
              <Inp label="Upper wing |Δ| (highest strike)" value={i0.upperWingDelta} onChange={v=>set0('upperWingDelta',v)}/>
            </> : <>
              <Inp label="Theta ($/day, position)" value={i45.theta} onChange={v=>set45('theta',v)}/>
              <Inp label="Vega ($ per 1 vol pt, position)" value={i45.vega} onChange={v=>set45('vega',v)}/>
              <Inp label="Delta ($ per 1 pt, position)" value={i45.delta} onChange={v=>set45('delta',v)}/>
              {!is0 && <Inp label="BPR ($)" value={i45.bpr} onChange={v=>set45('bpr',v)}/>}
              <Inp label="Lower wing |Δ| (lowest strike)" value={i45.lowerWingDelta} onChange={v=>set45('lowerWingDelta',v)}/>
              <Inp label="Upper wing |Δ| (highest strike)" value={i45.upperWingDelta} onChange={v=>set45('upperWingDelta',v)}/>
            </>}
          </div>
          {r.pMaxLoss != null && (
            <div style={{marginTop:8,padding:'10px 12px',borderRadius:8,background:'var(--c-0d1117)',border:'1px solid var(--c-21262d)',fontSize:13,lineHeight:1.5,color:'var(--c-c9d1d9)'}}>
              <span style={{color:'var(--c-ffffff)',fontWeight:700,fontSize:14}}>{METRIC.pml}: {(r.pMaxLoss*100).toFixed(1)}%</span>
              <span style={{marginLeft:8,padding:'2px 7px',borderRadius:4,fontSize:12,fontWeight:600,
                background: r.pMaxLossSource==='blend'?'var(--c-0d2818)':r.pMaxLossSource==='delta'?'var(--c-1f1a0d)':'var(--c-161b22)',
                color: r.pMaxLossSource==='blend'?'var(--c-3fb950)':r.pMaxLossSource==='delta'?'var(--c-d29922)':'var(--c-a8b2be)'}}>
                {r.pMaxLossSource==='blend'?'MODEL + DELTA':r.pMaxLossSource==='delta'?'DELTA (skew)':'MODEL (flat vol)'}
              </span>
              <div style={{marginTop:6,color:'var(--c-e6edf3)'}}>
                {r.pMaxLossModel!=null && <>Model {(r.pMaxLossModel*100).toFixed(1)}% ({is0?'VIX1D':`${i45.dte||45}d IV`}, flat)</>}
                {r.pMaxLossDelta!=null && <> · Delta {(r.pMaxLossDelta*100).toFixed(1)}% (real IV + skew)</>}
                {r.pMaxLossDelta==null && <> · enter |Δ| of each outer long leg above (put or call — the engine converts by right) for the skew-aware cross-check</>}
              </div>
              {r.pMaxLossLow!=null && r.pMaxLossHigh!=null && (
                <div style={{marginTop:3,color:'var(--c-a8b2be)'}}>Down tail {(r.pMaxLossLow*100).toFixed(1)}% · Up tail {(r.pMaxLossHigh*100).toFixed(1)}%</div>
              )}
            </div>
          )}
          </InputSection>
        </div>

        {/* ── RESULTS PANEL ── */}
        <div style={{display: drawerTab && drawerTab !== 'inputs' ? 'grid' : 'none',gridTemplateColumns:'repeat(auto-fit, minmax(420px, 1fr))',gap:16,alignItems:'start'}}>
          <div className="empty:hidden" style={tabShow('setup')}>
          {/* Setup quality — weighted bar + points-lost list (full rows collapsible) */}
          <SetupQualityCard r={r} sBg={sBg} sClr={sClr} />

          </div>
          <div className="empty:hidden" style={tabShow('structures')}>
          {/* Strategy ratings */}
          <div className="card">
            <div className="flex items-center justify-between mb-1">
              <SectionLabel white info="Each strategy rated EXCELLENT, GOOD, MARGINAL, or POOR based on current regime, direction strength, and move consumed. Every row is clickable - including POOR - so you can override the engine and push any structure through; the rating stays on the ticket as information, not as a gate. BWB preferred for strong direction, Asymmetric for mild, Standard butterfly for neutral.">Strategy ratings — {r.regime}</SectionLabel>
              {isOverride && <span style={{fontSize:12,color:'var(--c-d29922)'}}>Override active</span>}
            </div>
            {r.runnerUp && !isOverride && (
              <div style={{fontSize:12.5,color:'var(--c-a8b2be)',marginBottom:6,lineHeight:1.5}}>
                {r.flyForm === 'iron' ? <span data-testid="fly-as-iron">Built as an <b style={{color:'var(--c-c9d1d9)'}}>iron fly</b>: the body is at the money, so every leg is at or out of the money — tighter markets than a call or put fly with an in-the-money wing. Same payoff as the </span>
                  : r.tiebreakApplied ? <>Tiebreak: chose <b style={{color:'var(--c-c9d1d9)'}}>{r.bestStrat}</b> over </> : <>Also {r.runnerUp.rating.toLowerCase()}: </>}
                <span onClick={()=>setOverrideStrat(r.runnerUp.name)} title="Switch to this structure"
                  style={{color:'var(--c-58a6ff)',cursor:'pointer',textDecoration:'underline'}}>{r.runnerUp.name}</span>
                {r.tiebreakApplied ? <> (closer regime fit) · click to switch</> : <> · click to switch</>}
              </div>
            )}
            <div className="space-y-0.5">
              {r.ratings.map((s,i) => {
                const cls = s.rating==='EXCELLENT'?'badge-green':s.rating==='GOOD'?'badge-blue':s.rating==='MARGINAL'?'badge-amber':'badge-red';
                // Every strategy is selectable, POOR included. The rating is
                // information about the structure, not permission to trade it -
                // a discretionary ticket can always be pushed through and logged
                // against its real rating. (Jul 2026.)
                const clickable = true;
                const isSelected = overrideStrat === s.name;
                return (<div key={i}
                  onClick={() => { if (clickable) setOverrideStrat(isSelected ? null : s.name); }}
                  className={`flex items-center justify-between py-1.5 rounded px-1 -mx-1 transition-colors ${clickable ? 'cursor-pointer hover:bg-[var(--c-161b22)]' : 'opacity-50'} ${isSelected ? 'bg-[var(--c-1f1a0d)] ring-1 ring-[var(--c-9e6a03)]' : ''}`}>
                  <span className="text-sm text-white">{s.name}
                    {(() => {
                      const ct = resolveCashType(s.name, null);
                      const t = ct === 'credit' ? 'CR' : ct === 'debit' ? 'DR' : 'CR/DR';
                      const c = ct === 'credit' ? 'var(--c-3fb950)' : ct === 'debit' ? 'var(--c-e3a008)' : 'var(--c-9aa4b0)';
                      return <span title={ct==='credit'?'Credit — collect premium':ct==='debit'?'Debit — pay premium':'Credit or debit'}
                        style={{marginLeft:6,fontSize:11,fontWeight:700,color:c,letterSpacing:'0.03em'}}>{t}</span>;
                    })()}
                  </span>
                  <div className="flex items-center gap-2">
                    {isSelected && <span style={{fontSize:11,color:'var(--c-d29922)',fontWeight:600}}>SELECTED</span>}
                    <span className={`badge text-[12px] ${cls}`}>{s.rating}</span>
                  </div>
                </div>);
              })}
            </div>
          </div>

          </div>
          <div className="empty:hidden" style={tabShow('structures')}>
          {/* Structure comparison — current pick vs the next-best rated structures,
              each a FULL engine re-run on the same inputs (the calc is pure). */}
          {stratCompare && stratCompare.length > 1 && (
            <div className="card">
              <SectionLabel white info="Side-by-side FULL engine runs for the top structures on the SAME market inputs — only the strategy differs. Composite, EV, P(max loss) and Kelly are complete engine outputs, not the rating shortcut. Net cr/dr is the engine's TARGET fill for that structure. Click a column header to open that structure in its OWN tab, carrying this ticket's market data, vol and greeks — only Session & sizing is cleared, because max profit, max loss, POP and your fill belong to the legs you were looking at. This ticket is left exactly as it is, so both stay on screen.">Structure comparison</SectionLabel>
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead>
                    <tr>
                      <th className="text-left py-1.5 px-1"></th>
                      {stratCompare.map((c, i) => (
                        <th key={i} onClick={() => { if (!c.current) openStructureInTab(c.name); }}
                          title={c.current ? 'Selected structure' : 'Open this structure in its own tab \u2014 same market data, sizing cleared'}
                          className="text-center py-1.5 px-2 cursor-pointer hover:bg-[var(--c-161b22)]"
                          style={{minWidth:104,borderRadius:6}}>
                          <div style={{fontSize:12.5,fontWeight:700,color:c.current?'var(--c-ffffff)':'var(--c-c9d1d9)'}}>{c.name}</div>
                          <div style={{fontSize:8,fontWeight:600,marginTop:1,letterSpacing:'0.04em',
                            color: c.current ? (isOverride ? 'var(--c-d29922)' : 'var(--c-3fb950)') : 'var(--c-9aa4b0)'}}>
                            {c.current ? (isOverride ? '✓ OVERRIDE' : '✓ ENGINE PICK') : c.rating}
                          </div>
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {[
                      { label: 'Composite', render: c => { const s = compositeScoreOf(c.res);
                          const col = s>=75?'var(--c-3fb950)':s>=55?'var(--c-7bc74d)':s>=35?'var(--c-d29922)':'var(--c-f85149)';
                          return <span style={{color:col,fontWeight:700}}>{s}/100</span>; } },
                      { label: 'EV / trade', render: c => c.res.ev
                          ? <span style={{color: c.res.ev>0?'var(--c-3fb950)':'var(--c-f85149)'}}>${c.res.ev.toFixed(0)}</span>
                          : '--' },
                      { label: 'Max-loss chance', render: c => c.res.pMaxLoss != null
                          ? <span style={{color: c.res.pMaxLoss<=0.15?'var(--c-3fb950)':c.res.pMaxLoss<=0.30?'var(--c-d29922)':'var(--c-f85149)'}}>{(c.res.pMaxLoss*100).toFixed(1)}%</span>
                          : '--' },
                      { label: 'Net cr/dr (target)', render: c => c.res.targetCredit != null
                          ? <span style={{color: c.res.targetCredit>=0?'var(--c-3fb950)':'var(--c-e3a008)'}}>{c.res.targetCredit>=0?'cr':'dr'} ${Math.abs(c.res.targetCredit).toFixed(2)}</span>
                          : '--' },
                      { label: 'Breakevens', render: c => c.res.payoff?.breakevens?.length
                          ? c.res.payoff.breakevens.map(b=>b.toFixed(0)).join(' / ')
                          : '--' },
                      { label: 'Kelly', render: c =>
                          <span style={{color: c.res.kellyOverRisk?'var(--c-f85149)':'var(--c-e6edf3)'}}>{c.res.contracts}x · ${c.res.kellyDollar?.toFixed(0)||0}</span> },
                    ].map((row, ri) => (
                      <tr key={ri} className="border-t border-[var(--c-21262d)]">
                        <td className="py-1.5 px-1 text-[var(--c-a8b2be)]">{row.label}</td>
                        {stratCompare.map((c, i) => (
                          <td key={i} className="py-1.5 px-2 text-center mono">{row.render(c)}</td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          </div>
          <div className="empty:hidden" style={tabShow('sizing')}>
          {/* Entry price — what is being paid against what the structure is worth */}
          {r.priceCheck && (
            <div className="card">
              <SectionLabel white info="What you are paying against what the structure is worth right now at the prevailing spot and vol, plus the arbitrage bounds — the range of prices the strikes can possibly settle between. A price outside those bounds is impossible at any volatility; a price far inside them but well above fair value is simply a bad fill. Fair value uses the same sigma as P(max loss), so it cannot disagree with the rest of the ticket.">
                Entry price
              </SectionLabel>
              {(() => {
                const pc = r.priceCheck;
                const ratio = pc.ratio;
                const col = pc.arb ? 'var(--c-f85149)'
                  : ratio == null ? 'var(--c-a8b2be)'
                  : ratio >= 1.30 ? 'var(--c-f85149)' : ratio >= 1.15 ? 'var(--c-d29922)'
                  : ratio <= 0.8 ? 'var(--c-3fb950)' : 'var(--c-c9d1d9)';
                return (
                  <>
                    <div className="grid grid-cols-2 gap-1.5">
                      <KV label={pc.cost >= 0 ? 'Paying (debit)' : 'Receiving (credit)'}
                        value={Math.abs(pc.cost).toFixed(2)} />
                      <KV label="Modelled fair at spot" value={pc.fair.toFixed(2)} />
                      <KV label="Possible range for these strikes"
                        value={`${pc.bareMin.toFixed(2)} to ${pc.bareMax.toFixed(2)}`} />
                      <KV label="Max profit at this price" value={'$' + (pc.maxProfitBare * 100 - pc.cost * 100).toFixed(0)} />
                    </div>
                    <div className="text-sm mt-2" style={{
                      padding: '6px 8px', borderRadius: 4, background: 'var(--c-0d1117)',
                      border: '1px solid var(--c-21262d)', color: col
                    }}>
                      {pc.arb
                        ? 'Impossible at any volatility — this price is outside what the strikes can pay'
                        : ratio == null
                          ? 'No fair-value comparison available'
                          : <>Paying <b>{ratio.toFixed(2)}×</b> fair value
                              {ratio > 1.05 && <> — it must appreciate <b>{(pc.cost - pc.fair).toFixed(2)}</b> before the trade is even</>}
                              {ratio <= 0.8 && <> — cheap against the model, check the quote is real</>}
                            </>}
                    </div>
                  </>
                );
              })()}
            </div>
          )}

          </div>
          <div className="empty:hidden" style={tabShow('timing')}>
          {/* When is this structure cheapest to cross? Measured, not assumed. */}
          {structureLegs && (
            <div className="card">
              <SectionLabel white info="Pulls per-leg BID and ASK bars for these exact strikes over the last few sessions, sums them into the combo spread, and reports the median by ET half-hour. The usual advice — wide at the open, tight mid-morning, widening into the close — is a claim about options markets in general; this is a measurement of the market you are actually trading. Needs the bridge and TWS running, and only works while the contracts are alive.">
                Spread by time of day
              </SectionLabel>
              {(() => {
                const legs = structureLegs;
                const expiry = structureExpiry;
                const ncd = parseFloat(is0 ? i0.netCreditDebit : i45.netCreditDebit);
                const run = async () => {
                  let bridgeUrl = '';
                  try { bridgeUrl = localStorage.getItem('bridgeUrl') || ''; } catch (e) { /* private mode */ }
                  if (!bridgeUrl) { setSpreadErr('Set the IBKR Bridge URL in Settings'); return; }
                  setSpreadBusy(true); setSpreadErr(null);
                  try {
                    setSpreadProfile(await fetchSpreadProfile(bridgeUrl, {
                      underlying: is0 ? i0.underlying : i45.underlying,
                      expiry, legs, days: 5,
                      refPrice: isFinite(ncd) ? Math.abs(ncd) : null,
                    }));
                  } catch (e) { setSpreadErr(e.message); setSpreadProfile(null); }
                  finally { setSpreadBusy(false); }
                };
                const p = spreadProfile;
                return (
                  <>
                    <div className="flex items-center gap-2 flex-wrap mb-2">
                      <button onClick={run} disabled={spreadBusy}
                        className="text-[12px] px-2 py-0.5 rounded border border-bg-border text-text-muted hover:text-white hover:border-accent transition-colors disabled:opacity-50">
                        {spreadBusy ? 'Measuring… (up to a minute)' : 'Measure last 5 sessions'}
                      </button>
                      {spreadErr && <span className="text-[12px] text-amber">{spreadErr}</span>}
                      {p && <span className="text-[12px] text-text-faint">
                        {p.sessions} session{p.sessions === 1 ? '' : 's'} · {expiry}
                      </span>}
                    </div>
                    {p && (
                      <>
                        <div className="text-[12px] mb-2" style={{
                          padding: '6px 8px', borderRadius: 4, background: 'var(--c-0d1117)',
                          border: '1px solid var(--c-21262d)',
                          color: p.spreadRatio != null && p.spreadRatio < 0.7 ? 'var(--c-3fb950)' : 'var(--c-c9d1d9)'
                        }}>
                          Tightest <b>{p.tightest.slot} ET</b> at {p.tightest.medianSpread.toFixed(2)} wide ·
                          widest <b>{p.widest.slot} ET</b> at {p.widest.medianSpread.toFixed(2)}.
                          {p.saving > 0 && <> Entering in the tight window saves about{' '}
                            <b className="mono">{p.saving.toFixed(2)}</b> per contract each way
                            {p.tightest.pctOfTrade != null && <> ({(p.widest.pctOfTrade - p.tightest.pctOfTrade).toFixed(1)}% of the trade)</>}.</>}
                          {p.spreadRatio != null && p.spreadRatio > 0.85 &&
                            <> The day is flat though — timing is not where the money is here.</>}
                        </div>
                        <div style={{ overflowX: 'auto' }}>
                          <table className="w-full text-sm">
                            <thead>
                              <tr className="text-text-faint text-[12px] uppercase tracking-wider">
                                <th className="text-left py-1 pr-2">ET</th>
                                <th className="text-right py-1 pr-2">Median spread</th>
                                <th className="text-right py-1 pr-2">Cost to cross</th>
                                <th className="text-right py-1 pr-2">% of trade</th>
                                <th className="text-right py-1 pl-2">Bars</th>
                              </tr>
                            </thead>
                            <tbody>
                              {p.rows.map(row => {
                                const best = row.slot === p.tightest.slot, worst = row.slot === p.widest.slot;
                                return (
                                  <tr key={row.slot} style={{ borderTop: '1px solid var(--c-21262d)',
                                    color: best ? 'var(--c-3fb950)' : worst ? 'var(--c-f85149)' : undefined }}>
                                    <td className="py-1 pr-2 mono">{row.slot}</td>
                                    <td className="py-1 pr-2 text-right mono">{row.medianSpread.toFixed(3)}</td>
                                    <td className="py-1 pr-2 text-right mono">{row.crossCost.toFixed(3)}</td>
                                    <td className="py-1 pr-2 text-right mono">{row.pctOfTrade == null ? '--' : row.pctOfTrade + '%'}</td>
                                    <td className="py-1 pl-2 text-right mono text-text-muted">{row.bars}</td>
                                  </tr>
                                );
                              })}
                            </tbody>
                          </table>
                        </div>
                        <div className="text-[12px] text-text-faint mt-2">
                          Median of the summed per-leg bid/ask, regular session only. Cost to cross is
                          half the spread — what paying up costs one way.
                        </div>
                      </>
                    )}
                  </>
                );
              })()}
            </div>
          )}

          {/* When the value arrives — the time dimension of the payoff below */}
          {accrual && (
            <div className="card">
              <SectionLabel white info="A butterfly or condor converges on its payoff only as the spread of possible expiry prices collapses onto the body, so most of its value arrives in the final hours of expiry day. This table prices that: what the structure is worth at each point from now to expiry, assuming price sits AT the body (the time question, isolated from the direction question), and what share of the remaining move each window carries. Display only — no score, gate or sizing reads this.">
                When the value arrives
              </SectionLabel>

              <div className="flex items-center gap-3 flex-wrap mb-2">
                <span className="text-[12px] text-text-muted">Expires</span>
                {[[0, 'today'], [1, 'next session']].map(([v, lbl]) => (
                  <button key={v} onClick={() => setExpirySessions(v)}
                    className={`text-[12px] px-2 py-0.5 rounded border transition-colors ${expirySessions === v
                      ? 'border-accent text-white bg-accent/10' : 'border-bg-border text-text-muted hover:text-white'}`}>
                    {lbl}
                  </button>
                ))}
                <span className="text-[12px] text-text-faint">
                  {accrual.sessionsLeft.toFixed(2)} sessions left · body {accrual.bodyStrike} · ceiling {accrual.maxValue.toFixed(2)}
                </span>
              </div>

              {accrual.outToday && accrual.outToday.pct != null && (
                <div className="text-[12px] mb-2" style={{
                  padding: '6px 8px', borderRadius: 4, background: 'var(--c-0d1117)', border: '1px solid var(--c-21262d)',
                  color: accrual.outToday.pct >= 60 ? 'var(--c-3fb950)' : accrual.outToday.pct >= 30 ? 'var(--c-d29922)' : 'var(--c-f85149)'
                }}>
                  Closing at today's 15:00 captures <b>{accrual.outToday.pct.toFixed(0)}%</b> of the value still to come — {accrual.outToday.verdict}
                </div>
              )}

              <div style={{ overflowX: 'auto' }}>
                <table className="w-full text-sm">
                  <thead>
                    <tr className="text-text-faint text-[12px] uppercase tracking-wider">
                      <th className="text-left py-1 pr-2">Point</th>
                      <th className="text-right py-1 pr-2">At body</th>
                      <th className="text-right py-1 pr-2">At spot</th>
                      <th className="text-right py-1 pr-2">% of max</th>
                      <th className="text-right py-1 pl-2">Share of the move</th>
                    </tr>
                  </thead>
                  <tbody>
                    {accrual.rows.map((row, i) => (
                      <tr key={i} style={{ borderTop: '1px solid var(--c-21262d)' }}>
                        <td className="py-1 pr-2 text-text-muted">{row.label}</td>
                        <td className="py-1 pr-2 text-right mono">{row.atBody.toFixed(2)}</td>
                        <td className="py-1 pr-2 text-right mono text-text-muted">{row.atSpot.toFixed(2)}</td>
                        <td className="py-1 pr-2 text-right mono text-text-muted">{row.pctOfMax == null ? '--' : row.pctOfMax.toFixed(0) + '%'}</td>
                        <td className="py-1 pl-2 text-right mono">
                          {row.shareOfRemaining == null || !i ? '—' : row.shareOfRemaining.toFixed(0) + '%'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div className="text-[12px] text-text-faint mt-2">
                Modelled at {(accrual.sigmaAnnual * 100).toFixed(1)}% annualised, from the session EM. Scores still use today's clock — this table is the payoff's timing, nothing else.
              </div>
            </div>
          )}

          </div>
          <div className="empty:hidden" style={tabShow('timing')}>
          {r.payoff && r.payoff.points.length > 0 && !(is0 && payCurve0) && !(!is0 && payCurve) && (
            <div className="card">
              <SectionLabel white info="P&L diagram at expiration across price range. Green zone = profit, red zone = loss. White line = payoff curve. Blue dashed = current price. Yellow dots = breakeven prices. Calculated from leg structure and net credit/debit entered.">Payoff at expiry</SectionLabel>
              {flyTastyOk && (
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', margin: '0 0 6px' }}>
                  <button type="button" data-testid="tasty-fly-toggle" onClick={() => setTastyFly(v => !v)}
                    title="Long-fly targets: take 25–50% of MAX PROFIT. The app's 0DTE default is a % return on the debit, which on a cheap fly is far less."
                    style={{ padding: '3px 10px', borderRadius: 6, fontSize: 12.5, fontWeight: 600, cursor: 'pointer',
                      border: '1px solid ' + (tastyFly ? 'var(--c-2f81f7)' : 'var(--c-30363d)'), background: tastyFly ? 'var(--c-0d1a2b)' : 'transparent', color: tastyFly ? 'var(--c-58a6ff)' : 'var(--c-c9d1d9)' }}>
                    {tastyFly ? '✓ ' : ''}Long-fly targets: 25–50% of max
                  </button>
                  {r.payoff.maxProfit > 0 && isFinite(signedNet(ticketNet, cashType)) && (
                    <span className="mono" style={{ fontSize: 12, color: 'var(--c-8b949e)' }}>
                      25% of max = +{(r.payoff.maxProfit * 0.25 / (Math.abs(signedNet(ticketNet, cashType)) * 100) * 100).toFixed(0)}% on entry ·
                      50% = +{(r.payoff.maxProfit * 0.5 / (Math.abs(signedNet(ticketNet, cashType)) * 100) * 100).toFixed(0)}%
                    </span>
                  )}
                </div>
              )}
              <PayoffDiagram payoff={r.payoff} currentPrice={is0?fv(i0,'price'):fv(i45,'price')} targets={flyTargets} />
              <div className="grid grid-cols-2 gap-1.5 mt-3">
                <KV label="Max profit" value={'$' + (r.payoff.maxProfit?.toFixed(0)||0)} cls="text-green"/>
                <KV label="Max loss" value={'$' + (r.payoff.maxLoss?.toFixed(0)||0)} cls="text-red"/>
                <KV label="Breakeven(s)" value={r.payoff.breakevens?.map(b=>b.toFixed(1)).join(', ')||'--'}/>
                <KV label="Profit band" value={r.payoff.profitBandWidth>0?(r.payoff.profitBandLow.toFixed(0)+'\u2013'+r.payoff.profitBandHigh.toFixed(0)+' ('+r.payoff.profitBandWidth.toFixed(0)+' pts)'):'--'}/>
              </div>
            </div>
          )}

          </div>
          <div className="empty:hidden" style={tabShow('sizing')}>
          {/* Sharpe-adjusted Kelly sizing */}
          <div className="card">
            <SectionLabel white info="Position sizing using 4-factor adjusted Kelly: Raw Kelly × Vol Factor (VIX level) × Sharpe Factor (EV/risk edge) × Strategy Modifier (tail risk per strategy). Vol Factor: VIX <12 = 1.0, 12-18 = 0.75, 18-25 = 0.50, >25 = 0.25. Sharpe Factor: based on EV/risk ratio. Strategy Modifier: butterflies 1.0, IC/credit spreads 0.85, BWB 0.80, reversed condor 0.70. Adj Kelly $ = max recommended risk. Risk per contract turns red if it exceeds Kelly $. POP turns red if below breakeven POP.">Sizing (Sharpe-adjusted Kelly)</SectionLabel>
            <div className="grid grid-cols-2 gap-1.5 mb-3">
              <KV label="Contracts" value={r.contractsOverride ? `${r.contracts} (Kelly ${r.kellyContracts})` : r.contracts} cls={r.contractsOverride ? 'text-amber' : ''}/>
              <KV label="Adj Kelly $" value={`$${r.kellyDollar?.toFixed(0)||0}`} cls={r.kellyOverRisk?'text-red':'text-green'}/>
              <KV label="Raw Kelly" value={isFinite(r.rawKelly) ? `${(r.rawKelly*100).toFixed(1)}%` : '—'}/>
              <KV label="Adjusted Kelly" value={isFinite(r.adjustedKelly) ? `${(r.adjustedKelly*100).toFixed(1)}%` : '—'} cls={r.adjustedKelly<r.rawKelly?'text-amber':''}/>
            </div>
            <div className="space-y-3">
              {r.sizingModel === 'noVix' ? (
                <div data-testid="sizing-novix-note" style={{fontSize:13,color:'var(--c-a8b2be)'}}>Vol factor — not applied on 45DTE (high VIX pays premium sellers; the vol regime is already in the structure choice)</div>
              ) : <SpeedTape label="Vol factor" value={r.volFactor||0} min={0} max={1}
                zones={[{to:0.25,color:'var(--c-f85149)'},{to:0.50,color:'var(--c-d29922)'},{to:0.75,color:'var(--c-e3b341)'},{to:1.0,color:'var(--c-3fb950)'}]}
                display={r.volFactor?.toFixed(2)||'--'}
                sublabel={r.volFactor>=1?'VIX <12':r.volFactor>=0.75?'VIX 12-18':r.volFactor>=0.50?'VIX 18-25':'VIX >25'} />}
              <SpeedTape label="Sharpe factor" value={r.sharpeFactor||0} min={0} max={1}
                zones={[{to:0.25,color:'var(--c-f85149)'},{to:0.50,color:'var(--c-d29922)'},{to:0.75,color:'var(--c-e3b341)'},{to:1.0,color:'var(--c-3fb950)'}]}
                display={`${r.sharpeFactor?.toFixed(2)||'--'} (${r.sharpeProxy?.toFixed(2)||'--'})`}
                sublabel={r.sharpeProxy>0.30?'Strong edge':r.sharpeProxy>0.15?'Decent edge':r.sharpeProxy>0.05?'Marginal edge':r.sharpeProxy>0?'Weak edge':'Negative EV'} />
              <SpeedTape label="Strategy modifier" value={r.stratModifier||1} min={0.5} max={1}
                zones={[{to:0.70,color:'var(--c-f85149)'},{to:0.85,color:'var(--c-d29922)'},{to:0.95,color:'var(--c-e3b341)'},{to:1.0,color:'var(--c-3fb950)'}]}
                display={`${r.stratModifier?.toFixed(2)||'--'}`}
                sublabel={r.stratModReason||''} />
              <SpeedTape label="POP margin" value={Math.min(r.popMargin||0, 2.5)} min={0} max={2.5}
                zones={[{to:0.8,color:'var(--c-f85149)'},{to:1.0,color:'var(--c-d29922)'},{to:1.5,color:'var(--c-e3b341)'},{to:2.5,color:'var(--c-3fb950)'}]}
                display={r.popMargin?`${r.popMargin.toFixed(2)}x`:'--'}
                sublabel={r.popMargin>=1.5?'Strong':r.popMargin>=1.0?'Breakeven+':'Below breakeven'} />
              <SpeedTape label="EV / trade" value={Math.max(Math.min(r.ev||0, 500), -200)} min={-200} max={500}
                zones={[{to:-50,color:'var(--c-f85149)'},{to:0,color:'var(--c-d29922)'},{to:100,color:'var(--c-e3b341)'},{to:500,color:'var(--c-3fb950)'}]}
                display={r.ev?`$${r.ev.toFixed(0)}`:'--'}
                sublabel={(r.evBasis?.mode==='measured'
                  ? `Measured · ${r.evBasis.historyTrades} trades`
                  : `Est. · ${r.evBasis?.historyTrades||0}/${r.evBasis?.threshold||50}`)
                  + (r.ev>100?' · Excellent':r.ev>50?' · Good':r.ev>0?' · Marginal':' · No edge')} />
              {r.evBasis && (
                <div style={{fontSize:'13px',lineHeight:'1.5',color:'var(--c-e6edf3)',margin:'4px 0 12px',paddingLeft:'2px',whiteSpace:'normal'}}>
                  {r.evBasis.curve
                    ? `EV from the payoff curve (${r.evBasis.curve.paths} paths, close at the target or ${r.evBasis.curve.closeDte} DTE): ${(r.evBasis.winP*100).toFixed(0)}% × $${r.evBasis.avgWin.toFixed(0)} − ${((1-r.evBasis.winP)*100).toFixed(0)}% × $${r.evBasis.avgLoss.toFixed(0)}`
                      + (r.evBasis.commission > 0 ? ` − $${r.evBasis.commission.toFixed(2)} commission` : '')
                      + ` · P(target hit) ${(r.evBasis.curve.pTarget*100).toFixed(0)}%`
                      + (r.evBasis.curve.netSource !== 'ticket' ? ' · priced at model fair — enter the fill' : '')
                  : r.evBasis.mode==='measured'
                    ? `EV from realized history: ${(r.evBasis.winP*100).toFixed(0)}% × $${r.evBasis.avgWin.toFixed(0)} − ${((1-r.evBasis.winP)*100).toFixed(0)}% × $${r.evBasis.avgLoss.toFixed(0)}`
                    : r.evBasis.lossModel === 'stop'
                      ? `EV estimated (win ${r.evBasis.winBasis || ((r.evBasis.winCap*100).toFixed(0) + '% of max')}, losers stopped at ${r.evBasis.capture && r.evBasis.capture.loss && r.evBasis.capture.loss.n > 0 ? 'the blended' : '100% of the premium,'} $${(r.evBasis.lossCap * r.evBasis.maxLoss).toFixed(0)}): ${(r.evBasis.winP*100).toFixed(0)}% × $${r.evBasis.avgWin.toFixed(0)} − ${((1-r.evBasis.winP)*100).toFixed(0)}% × $${(r.evBasis.lossCap * r.evBasis.maxLoss).toFixed(0)}`
                        + (r.evBasis.commission > 0 ? ` − $${r.evBasis.commission.toFixed(2)} commission` : '')
                      : `EV estimated (win ${r.evBasis.winBasis || ((r.evBasis.winCap*100).toFixed(0) + '% of max')}, loss ${(r.evBasis.lossCap*100).toFixed(0)}% of max): ${(r.evBasis.winP*100).toFixed(0)}% × $${r.evBasis.avgWin.toFixed(0)} − ${((1-r.evBasis.winP)*100).toFixed(0)}% × $${r.evBasis.avgLoss.toFixed(0)}`
                      + (r.evBasis.commission > 0 ? ` − $${r.evBasis.commission.toFixed(2)} commission` : '')}
                  {r.evBasis.lossModel === 'stop' && r.evBasis.evHeld != null && (
                    <div data-testid="ev-held" style={{marginTop:4,color:'var(--c-8b949e)'}}>
                      ⓘ Held to expiry with no stop (P(max loss) {r.evBasis.pMaxLoss != null ? (r.evBasis.pMaxLoss*100).toFixed(0) + '%' : '—'} at full risk): EV ${r.evBasis.evHeld.toFixed(0)}. The stop is what keeps losers at the premium — a gap past it costs more.
                    </div>
                  )}
                  {r.evBasis.targetCapture && !r.evBasis.targetCapture.applied && (
                    <div data-testid="target-capture-info" style={{marginTop:4,color:'var(--c-8b949e)'}}>
                      ⓘ If winners bank your {r.evBasis.targetCapture.target}% exit target (win capture {(r.evBasis.targetCapture.winCap*100).toFixed(0)}%): EV ${r.evBasis.targetCapture.ev.toFixed(0)}.
                      {' '}For information — EV and Kelly use the historic capture and move only as your closes come in (Analytics → Capture).
                    </div>
                  )}
                  {r.evBasis.mode !== 'measured' && !r.evBasis.curve && r.evBasis.capture && (() => {
                    // Capture tracker: what the win/loss fractions are built from.
                    const cw = r.evBasis.capture.win, cl = r.evBasis.capture.loss;
                    const pc = v => (v * 100).toFixed(0) + '%';
                    const stopLbl = r.evBasis.lossModel === 'stop' ? ' of max (stop at 100% of premium)' : '';
                    const side = (lbl, c, unit) => c.n > 0
                      ? `${lbl} ${pc(c.value)} — ${lbl === 'loss' && stopLbl ? 'stop' : 'assumed'} ${pc(c.prior)}, your ${c.n} closed ${unit} ${pc(c.measured)}`
                      : `${lbl} ${pc(c.value)}${lbl === 'loss' ? stopLbl : ''} — assumed, no closed ${unit} yet`;
                    return (
                      <div data-testid="capture-basis" style={{marginTop:4,color:'var(--c-c9d1d9)'}}>
                        Capture: {side('win', cw, 'winners')} · {side('loss', cl, 'losers')}
                        {(cw.n > 0 || cl.n > 0) ? ` (blended, ${10} closes = halfway)` : ''}
                      </div>
                    );
                  })()}
                  {r.evBasis.commissionRoundTrip > 0 && (
                    <div style={{marginTop:4,color:'var(--c-c9d1d9)'}}>
                      Commission {r.evBasis.commissionUnits} contracts × ${r.evBasis.commissionRate.toFixed(2)} × 2 sides = <b style={{color:'var(--c-ffffff)'}}>${r.evBasis.commissionRoundTrip.toFixed(2)}</b> per unit
                      {r.evBasis.mode === 'measured' ? ' (already inside the measured history, so not charged again)' : ''}
                    </div>
                  )}
                  {r.evBasis.pMaxLoss != null && (
                    <div style={{marginTop:4,color:'var(--c-c9d1d9)'}}>
                      {r.evBasis.lossModel === 'stop' ? 'P(max loss) at expiry (blockers and the no-stop line; EV uses the stop)' : 'P(max loss) used in sizing'}: <b style={{color:'var(--c-ffffff)'}}>{(r.evBasis.pMaxLoss*100).toFixed(1)}%</b>
                      <span style={{marginLeft:5,fontSize:12,fontWeight:600,color:r.evBasis.pMaxLossSource==='blend'?'var(--c-3fb950)':r.evBasis.pMaxLossSource==='delta'?'var(--c-d29922)':'var(--c-a8b2be)'}}>
                        ({r.evBasis.pMaxLossSource==='blend'?'model+delta':r.evBasis.pMaxLossSource==='delta'?'delta/skew':'model'})
                      </span>
                    </div>
                  )}
                  {r.evBasis.winBreakeven != null && (
                    <div style={{marginTop:2,color:'var(--c-c9d1d9)'}}>
                      Win needed for EV = 0: <b style={{color: r.ev>=0 ? 'var(--c-3fb950)' : 'var(--c-e3a008)'}}>${r.evBasis.winBreakeven}</b>
                      {r.ev < 0 && r.evBasis.maxWin>0 && <span style={{color:'var(--c-a8b2be)',fontSize:12.5}}> (currently ${r.evBasis.maxWin.toFixed(0)} max — need +${Math.max(0, r.evBasis.winBreakeven - r.evBasis.maxWin)})</span>}
                    </div>
                  )}
                </div>
              )}
              <SpeedTape label="W/L ratio" value={Math.min(r.wlRatio||0, 3)} min={0} max={3}
                zones={[{to:0.5,color:'var(--c-f85149)'},{to:1.0,color:'var(--c-d29922)'},{to:1.5,color:'var(--c-e3b341)'},{to:3.0,color:'var(--c-3fb950)'}]}
                display={r.wlRatio?.toFixed(2)||'--'}
                sublabel={r.wlRatio>=1.5?'Wins dominate':r.wlRatio>=1.0?'Balanced':r.wlRatio>=0.5?'POP compensates':'Check sizing'} />
            </div>
            <div className="grid grid-cols-2 gap-1.5 mt-3" style={{paddingTop:8,borderTop:'1px solid var(--c-21262d)'}}>
              <KV label="BE POP" value={r.bePop?`${(r.bePop*100).toFixed(1)}%`:'--'}/>
              <KV label="Max risk" value={r.maxRisk?`$${r.maxRisk.toFixed(0)}`:'--'}/>
            </div>
          </div>

          </div>
          <div className="empty:hidden" style={tabShow('greeks')}>
          {/* Directional Edge prompt — always visible so the feature is discoverable */}
          {!r.greeks && (
            <div className="card" style={{borderStyle:'dashed',borderColor:'var(--c-30363d)'}}>
              <div className="flex items-center justify-between mb-1">
                <SectionLabel white info="Directional Edge compares how much price movement can still benefit the position (delta × remaining expected move) against remaining time decay (theta pressure). Enter Greeks — or fetch them from TWS — to unlock the survivability gauges and Edge Ratio.">Trade survivability · Directional Edge</SectionLabel>
              </div>
              <div style={{fontSize:13,color:'var(--c-a8b2be)',lineHeight:1.5}}>
                Enter <span style={{color:'var(--c-c9d1d9)'}}>Delta</span> and <span style={{color:'var(--c-c9d1d9)'}}>Theta</span>{is0 && <> (and optionally Gamma)</>} above to compute Directional Edge — the metric that tells you whether expected price movement still outweighs time decay.
                <button onClick={handleFetchGreeks} disabled={fetchingGreeks}
                  style={{marginLeft:8,padding:'2px 8px',borderRadius:5,border:'1px solid var(--c-30363d)',background:'transparent',color:'var(--c-2f81f7)',fontSize:12.5,fontWeight:600,cursor:'pointer'}}>
                  {fetchingGreeks ? 'Fetching…' : '⚡ Fetch from TWS'}
                </button>
              </div>
            </div>
          )}

          </div>
          <div className="empty:hidden" style={tabShow('greeks')}>
          {/* Greeks Analysis — Theta Edge, Gamma Risk, Max Move */}
          {is0 && r.greeks && (
            <div className="card">
              <div className="flex items-center justify-between mb-2">
                <SectionLabel white info="Three survivability gauges plus Directional Edge. Theta Edge = theta earned per unit of directional risk (0.15-0.40 sweet spot). Move cost = what a typical day's move (ATR ÷ 1.6) costs a short-gamma position, in days of the decay it collects: ½·|Γ|·move² ÷ |Θ|. Under 0.8 decay wins; about 1 is breakeven (price moving as much as the options price in); over 2 blocks. Max Tolerable Move = furthest price can move before theta consumed. Directional Edge = remaining expected move × delta vs remaining theta. For credit strategies, lower Edge Ratio is better (theta dominates). For debit strategies, higher is better (move dominates). Butterfly strategies transition through three phases: Approach (need movement to body), Transition (balanced), Collection (theta collecting). Thresholds tighten through the day as gamma accelerates. SIGNED THETA: if the position PAYS decay (negative theta - a long butterfly before the body is reached, a debit spread) every gauge inverts. Theta Edge becomes Decay Cost and small is good, Move cost becomes Move earns and large is good, Max Tolerable Move disappears because there is no theta cushion to consume, and Edge Ratio wants to be HIGH whatever the strategy name says - only the move can pay the decay bill.">Trade survivability</SectionLabel>
                {r.greeks.sweetSpot && <span style={{fontSize:12,fontWeight:600,padding:'2px 8px',borderRadius:4,background:'var(--c-0d1f0d)',color:'var(--c-3fb950)'}}>🎯 SWEET SPOT</span>}
              </div>
              <div className="space-y-3">
                {/* Both gauges invert when the position PAYS decay: a small theta ratio
                    means time is cheap rather than that theta cannot defend you, and gamma
                    is the compensation you bought rather than the thing that kills you. Same
                    numbers, mirrored colour zones, renamed labels. (Jul 2026.) */}
                <SpeedTape label={r.greeks.thetaPaid ? 'Decay cost (|Θ| ÷ |Δ| × ATR)' : 'Theta Edge (Θ ÷ |Δ| × ATR)'} value={Math.min(r.greeks.tEdge, 0.6)} min={0} max={0.6}
                  zones={r.greeks.thetaPaid
                    ? [{to:0.05,color:'var(--c-3fb950)'},{to:0.15,color:'var(--c-e3b341)'},{to:0.30,color:'var(--c-d29922)'},{to:0.6,color:'var(--c-f85149)'}]
                    : [{to:0.05,color:'var(--c-f85149)'},{to:0.15,color:'var(--c-d29922)'},{to:0.30,color:'var(--c-e3b341)'},{to:0.6,color:'var(--c-3fb950)'}]}
                  display={r.greeks.tEdge.toFixed(3)}
                  sublabel={r.greeks.tEdgeSignal + ' — ' + r.greeks.tEdgeAction} />
                <SpeedTape label={r.greeks.thetaPaid ? 'Move earns (days of decay)' : 'Move cost (days of decay)'} value={Math.min(r.greeks.gMag, 3)} min={0} max={3}
                  zones={r.greeks.thetaPaid
                    ? [{to:0.80,color:'var(--c-f85149)'},{to:1.25,color:'var(--c-d29922)'},{to:2.0,color:'var(--c-e3b341)'},{to:3,color:'var(--c-3fb950)'}]
                    : [{to:0.80,color:'var(--c-3fb950)'},{to:1.25,color:'var(--c-e3b341)'},{to:2.0,color:'var(--c-d29922)'},{to:3,color:'var(--c-f85149)'}]}
                  display={r.greeks.gMag.toFixed(2) + 'd'}
                  sublabel={r.greeks.gRiskSignal + ' — ' + r.greeks.gRiskAction
                    // Gamma check (Dec 2026): the same reading without greeks, and whether they agree.
                    + (r.greeks.rvIv != null ? ` · Realised ÷ implied move left: ${Math.sqrt(r.greeks.rvIv).toFixed(2)}×` : '')
                    + (r.greeks.gConsistency != null ? ` · greek check ${r.greeks.gConsistency.toFixed(2)}${r.greeks.greeksOdd ? ' (out of range)' : ''}` : '')} />
                {r.greeks.thetaPaid ? (
                  <div className="text-[12px] text-[var(--c-a8b2be)]" style={{padding:'6px 8px',borderRadius:4,background:'var(--c-0d1117)',border:'1px solid var(--c-21262d)'}}>
                    <b style={{color:'var(--c-e3a008)'}}>Position pays decay</b> · {r.greeks.dsAction}
                  </div>
                ) : (
                <SpeedTape label="Max tolerable move (ΔS_max)" value={Math.min(r.greeks.dsATR * 100, 200)} min={0} max={200}
                  zones={[{to:25,color:'var(--c-f85149)'},{to:50,color:'var(--c-d29922)'},{to:100,color:'var(--c-e3b341)'},{to:200,color:'var(--c-3fb950)'}]}
                  display={`${r.greeks.dsMax.toFixed(1)} pts (${(r.greeks.dsATR*100).toFixed(0)}% ATR)`}
                  sublabel={r.greeks.dsSignal + ' — ' + r.greeks.dsAction} />
                )}

                {/* Directional Edge */}
                {r.greeks.edgeRatio !== undefined && (
                  <div style={{marginTop:12,paddingTop:10,borderTop:'1px solid var(--c-21262d)'}}>
                    <div className="flex items-center justify-between mb-2">
                      <span className="text-xs text-white font-semibold">Directional Edge</span>
                      <span className="text-[12px] px-2 py-0.5 rounded font-semibold" style={{
                        background: r.greeks.edgeSignal==='excellent'?'var(--c-0d2818)':r.greeks.edgeSignal==='good'?'var(--c-0d1a0d)':r.greeks.edgeSignal==='marginal'?'var(--c-1f1a0d)':'var(--c-1f0d0d)',
                        color: r.greeks.edgeSignal==='excellent'?'var(--c-3fb950)':r.greeks.edgeSignal==='good'?'var(--c-7bc74d)':r.greeks.edgeSignal==='marginal'?'var(--c-d29922)':'var(--c-f85149)'
                      }}>{r.greeks.edgePhase}</span>
                    </div>
                    <div className="grid grid-cols-3 gap-2 mb-2">
                      <div className="text-center p-2 rounded" style={{background:'var(--c-0d1117)'}}>
                        <div className="text-[11px] text-[var(--c-a8b2be)]">Directional $</div>
                        <div className="mono text-sm font-bold text-white">${r.greeks.directionalGain?.toFixed(0)}</div>
                        <div className="text-[8px] text-[var(--c-8b949e)]">{r.greeks.remainingMove?.toFixed(1)} pts left</div>
                      </div>
                      <div className="text-center p-2 rounded" style={{background:'var(--c-0d1117)'}}>
                        <div className="text-[11px] text-[var(--c-a8b2be)]">{r.greeks.thetaPaid ? 'Decay $ paid' : 'Theta $'}</div>
                        <div className="mono text-sm font-bold" style={{color: r.greeks.thetaPaid ? 'var(--c-e3a008)' : 'var(--c-ffffff)'}}>{r.greeks.thetaPaid ? '-' : ''}${r.greeks.thetaPressure?.toFixed(0)}</div>
                        <div className="text-[8px] text-[var(--c-8b949e)]">to planned exit</div>
                      </div>
                      <div className="text-center p-2 rounded" style={{background: r.greeks.edgeSignal==='excellent'?'var(--c-0d2818)':r.greeks.edgeSignal==='good'?'var(--c-0d1a0d)':r.greeks.edgeSignal==='marginal'?'var(--c-1f1a0d)':'var(--c-1f0d0d)'}}>
                        <div className="text-[11px] text-[var(--c-a8b2be)]">Edge Ratio</div>
                        <div className="mono text-lg font-bold" style={{color: r.greeks.edgeSignal==='excellent'?'var(--c-3fb950)':r.greeks.edgeSignal==='good'?'var(--c-7bc74d)':r.greeks.edgeSignal==='marginal'?'var(--c-d29922)':'var(--c-f85149)'}}>{r.greeks.edgeRatio?.toFixed(2)}</div>
                      </div>
                    </div>
                    {/* A position paying decay always wants the move to dominate, whatever
                        its strategy label says - so it takes the higher-is-better zones. */}
                    <SpeedTape label="Move / Theta" value={Math.min(r.greeks.edgeRatio, 4)} min={0} max={4}
                      zones={r.greeks.isCreditStrat && !r.greeks.thetaPaid
                        ? [{to:0.7,color:'var(--c-3fb950)'},{to:1.0,color:'var(--c-e3b341)'},{to:1.5,color:'var(--c-d29922)'},{to:4,color:'var(--c-f85149)'}]
                        : [{to:0.7,color:'var(--c-f85149)'},{to:1.0,color:'var(--c-d29922)'},{to:1.5,color:'var(--c-e3b341)'},{to:4,color:'var(--c-3fb950)'}]
                      }
                      display={r.greeks.edgeRatio?.toFixed(2)}
                      sublabel={r.greeks.edgeAction} />
                    <div className="text-[11px] text-[var(--c-8b949e)] mt-1">Time threshold: {r.greeks.edgeThreshold?.toFixed(1)} | {r.greeks.thetaPaid ? 'Paying decay: higher = better' : r.greeks.isCreditStrat ? 'Credit: lower = better' : r.greeks.isBflyCondor ? 'Butterfly: transitions through phases' : 'Debit: higher = better'}</div>
                  </div>
                )}
              </div>
            </div>
          )}

          </div>
          <div className="empty:hidden" style={tabShow('greeks')}>
          {/* 45DTE Directional Edge */}
          {!is0 && r.greeks && r.greeks.edgeRatio !== undefined && (
            <div className="card">
              <SectionLabel white info="Directional Edge for 45DTE trades. Compares expected directional P&L (delta × remaining expected move) against total theta earned over the holding period to 21 DTE exit. Remaining EM = price × IV × √(remaining DTE / 365). Credit sellers (IC, spreads): want Edge Ratio < 0.5 (theta strongly dominates over the holding period). Debit directional (bull call, calendars): want Edge Ratio > 2.0 (move potential exceeds decay). Theta efficiency = daily theta as % of buying power reduction. Vega/Theta = IV sensitivity per unit of decay — high ratio means IV changes matter more than time. If theta is NEGATIVE the position pays decay over the hold, and the Edge Ratio wants to be high regardless of strategy class — only the move can cover the bill.">Directional Edge (45DTE)</SectionLabel>
              <div className="flex items-center justify-between mb-2">
                <span className="text-xs text-[var(--c-a8b2be)]">Holding: {r.greeks.daysToExit} days to 21 DTE exit | Remaining EM: {r.greeks.remainingEM?.toFixed(1)} pts</span>
                <span className="text-[12px] px-2 py-0.5 rounded font-semibold" style={{
                  background: r.greeks.edgeSignal==='excellent'?'var(--c-0d2818)':r.greeks.edgeSignal==='good'?'var(--c-0d1a0d)':r.greeks.edgeSignal==='marginal'?'var(--c-1f1a0d)':'var(--c-1f0d0d)',
                  color: r.greeks.edgeSignal==='excellent'?'var(--c-3fb950)':r.greeks.edgeSignal==='good'?'var(--c-7bc74d)':r.greeks.edgeSignal==='marginal'?'var(--c-d29922)':'var(--c-f85149)'
                }}>{r.greeks.edgePhase}</span>
              </div>
              <div className="grid grid-cols-3 gap-2 mb-2">
                <div className="text-center p-2 rounded" style={{background:'var(--c-0d1117)'}}>
                  <div className="text-[11px] text-[var(--c-a8b2be)]">Directional $</div>
                  <div className="mono text-sm font-bold text-white">${r.greeks.directionalGain?.toFixed(0)}</div>
                </div>
                <div className="text-center p-2 rounded" style={{background:'var(--c-0d1117)'}}>
                  <div className="text-[11px] text-[var(--c-a8b2be)]">{r.greeks.thetaPaid ? 'Decay $ paid' : 'Theta $'} ({r.greeks.daysToExit}d)</div>
                  <div className="mono text-sm font-bold" style={{color: r.greeks.thetaPaid ? 'var(--c-e3a008)' : 'var(--c-ffffff)'}}>{r.greeks.thetaPaid ? '-' : ''}${r.greeks.thetaPressure?.toFixed(0)}</div>
                </div>
                <div className="text-center p-2 rounded" style={{background: r.greeks.edgeSignal==='excellent'?'var(--c-0d2818)':'var(--c-0d1117)'}}>
                  <div className="text-[11px] text-[var(--c-a8b2be)]">Edge Ratio</div>
                  <div className="mono text-lg font-bold" style={{color: r.greeks.edgeSignal==='excellent'?'var(--c-3fb950)':r.greeks.edgeSignal==='good'?'var(--c-7bc74d)':r.greeks.edgeSignal==='marginal'?'var(--c-d29922)':'var(--c-f85149)'}}>{r.greeks.edgeRatio?.toFixed(2)}</div>
                </div>
              </div>
              <SpeedTape label="Move / Theta" value={Math.min(r.greeks.edgeRatio, 4)} min={0} max={4}
                zones={r.greeks.isCreditStrat && !r.greeks.thetaPaid
                  ? [{to:0.5,color:'var(--c-3fb950)'},{to:0.8,color:'var(--c-e3b341)'},{to:1.2,color:'var(--c-d29922)'},{to:4,color:'var(--c-f85149)'}]
                  : [{to:0.8,color:'var(--c-f85149)'},{to:1.2,color:'var(--c-d29922)'},{to:2.0,color:'var(--c-e3b341)'},{to:4,color:'var(--c-3fb950)'}]
                }
                display={r.greeks.edgeRatio?.toFixed(2)}
                sublabel={r.greeks.edgeAction} />
              <div className="grid grid-cols-2 gap-1.5 mt-3">
                <KV label="Theta efficiency" value={r.greeks.tEff ? (r.greeks.tEff * 100).toFixed(2) + '%' : '--'} />
                <KV label="Vega/Theta" value={r.greeks.tvRatio?.toFixed(2) || '--'} />
              </div>
            </div>
          )}

          </div>
          <div className="empty:hidden" style={tabShow('regime')}>
          {/* Regime */}
          <div className="card">
            <SectionLabel white info="Current market regime based on realised move as % of expected move (RM ratio) and ATR compression. Determines which strategies are favoured. Butterfly zone = >60% consumed + compressing. Each regime has different strategy ratings.">Regime</SectionLabel>
            <div className="text-sm font-semibold text-white">{is0 ? r.regime : `${r.regime} — ${r.outlook||''}`}</div>
            <div className="text-xs text-[var(--c-c9d1d9)] mt-1.5 leading-relaxed">{is0 ? `${r.regimeConds||''} — ${r.regimeCommentary||''}` : r.regimeCommentary||''}</div>
          </div>

          </div>
          <div className="empty:hidden" style={tabShow('value')}>
          {/* Fair Value Score */}
          {is0 && r.fairValueScore !== undefined && (
            <div className="card">
              <div className="flex items-center justify-between mb-2">
                <SectionLabel white info="Strategy-specific score: is this trade cheap, fair, or expensive? Volatility Score = IV/HV ratio (credit sellers want rich, debit buyers want cheap). Structure Score = credit/debit ratio and greeks quality. Regime Score = do conditions suit this strategy? Weights vary by strategy type.">Fair Value Score</SectionLabel>
                <div className="flex items-center gap-2">
                  <span className="mono text-lg font-bold" style={{color: r.fairValueScore>=90?'var(--c-3fb950)':r.fairValueScore>=80?'var(--c-7bc74d)':r.fairValueScore>=70?'var(--c-d29922)':'var(--c-f85149)'}}>{r.fairValueScore}/100</span>
                  <span className="text-xs px-2 py-0.5 rounded font-semibold" style={{
                    background: r.fairValueScore>=90?'var(--c-0d1f0d)':r.fairValueScore>=80?'var(--c-0d1a0d)':r.fairValueScore>=70?'var(--c-1f1a0d)':'var(--c-1f0d0d)',
                    color: r.fairValueScore>=90?'var(--c-3fb950)':r.fairValueScore>=80?'var(--c-7bc74d)':r.fairValueScore>=70?'var(--c-d29922)':'var(--c-f85149)'
                  }}>{r.fairValueGrade}</span>
                </div>
              </div>
              <div className="space-y-3">
                <SpeedTape label="Volatility (IV/HV)" value={r.volScore} min={0} max={100}
                  zones={[{to:30,color:'var(--c-f85149)'},{to:60,color:'var(--c-d29922)'},{to:80,color:'var(--c-e3b341)'},{to:100,color:'var(--c-3fb950)'}]}
                  display={`${r.volScore}/100 — ${r.volGrade}`}
                  sublabel={r.ivHvRatio?`IV/HV ${r.ivHvRatio.toFixed(2)}`:''} />
                <SpeedTape label="Structure (credit/debit ratio)" value={r.structScore} min={0} max={100}
                  zones={[{to:30,color:'var(--c-f85149)'},{to:60,color:'var(--c-d29922)'},{to:80,color:'var(--c-e3b341)'},{to:100,color:'var(--c-3fb950)'}]}
                  display={`${r.structScore}/100 — ${r.structGrade}`}
                  sublabel={r.greeks?'Includes theta/gamma':'Enter credit/debit + Greeks for full score'} />
                <SpeedTape label="Regime (conditions)" value={r.regimeScore} min={0} max={100}
                  zones={[{to:30,color:'var(--c-f85149)'},{to:60,color:'var(--c-d29922)'},{to:80,color:'var(--c-e3b341)'},{to:100,color:'var(--c-3fb950)'}]}
                  display={`${r.regimeScore}/100 — ${r.regimeGrade}`}
                  sublabel={`Move ${(r.moveConsumed*100).toFixed(0)}% consumed, comp ${r.comp?.toFixed(2)||'--'}`} />
              </div>
              <div className="mt-3 pt-2 text-xs text-[var(--c-a8b2be)]" style={{borderTop:'1px solid var(--c-21262d)'}}>
                Weights ({r.legStrat||'--'}): Vol {((r.fvWeightVol||0.3)*100).toFixed(0)}% + Structure {((r.fvWeightStruct||0.3)*100).toFixed(0)}% + Regime {((r.fvWeightRegime||0.4)*100).toFixed(0)}%
              </div>
            </div>
          )}

          </div>
          <div className="empty:hidden" style={tabShow('regime')}>
          {/* Signals */}
          <div className="card">
            <SectionLabel white info="All derived market signals: direction and trend pattern, move consumed breakdown (directional vs range), overnight ES analysis, VWAP trend (rolling 30-min windows, sized in units of the 30-min expected move) confirmed or contradicted by VWAP acceptance, VIX gap grade, compression ratio, gamma distance. These feed into the setup quality scoring.">Signals</SectionLabel>
            <div className="grid grid-cols-2 gap-1.5">
              {is0 ? <>
                <KV label="Direction" value={r.dirLabel} cls={r.dirScore>0?'text-green':r.dirScore<0?'text-red':''}/>
                <KV label="Move consumed" value={r.moveConsumed!==undefined?`${(r.moveConsumed*100).toFixed(0)}% (dir ${(r.moveConsumedDir*100).toFixed(0)}% / range ${(r.moveConsumedRange*100).toFixed(0)}%)`:'--'} cls={r.moveConsumed>0.80?'text-amber':r.moveConsumed>0.60?'text-amber':''}/>
                <KV label="Vol remaining" value={r.volRemaining!==undefined?`${(r.volRemaining*100).toFixed(0)}%`:'--'} cls={r.volRemaining<0.30?'text-amber':''}/>
                <KV label="Trend pattern" value={r.trendPattern||'--'} cls={r.trendPattern==='continuation'?'text-green':r.trendPattern==='reversal'?'text-amber':''}/>
                <KV label="ES overnight" value={r.overnightDir!=='unknown'?`${r.overnightDir} (${r.overnightDirMove>0?'+':''}${r.overnightDirMove?.toFixed(1)||0} pts)`:'--'} cls={r.overnightDir==='bullish'?'text-green':r.overnightDir==='bearish'?'text-red':''}/>
                <KV label="Cash move" value={r.cashDirMove!==undefined?`${r.cashDirMove>0?'+':''}${r.cashDirMove?.toFixed(1)||0} pts (${r.cashDir})`:'--'} cls={r.cashDir==='bullish'?'text-green':r.cashDir==='bearish'?'text-red':''}/>
                <KV label="Overnight range" value={r.overnightRangePct>0?`${(r.overnightRangePct*100).toFixed(0)}% EM`:'--'}/>
                <KV label={r.emaTrend ? 'Short-term trend (5-min EMA 8/21)' : 'VWAP trend (30m windows)'} value={r.emaTrend ? `${r.emaTrend}${r.dirCapped ? ' · capped at a lean (overnight doesn’t confirm)' : ''}` : `${r.slope5?.strength||'--'} (${r.slope5?.direction||'--'})${r.slope5?.shiftEM?` · ${r.slope5.shiftEM>0?'+':''}${r.slope5.shiftEM.toFixed(2)} EM30`:''}`} cls={r.slope5?.direction==='rising'?'text-green':r.slope5?.direction==='falling'?'text-red':''}/>
                <KV label="VWAP acceptance" value={r.vwapAccept==null?'--':`${(r.vwapAccept*100).toFixed(0)}% above · ${r.acceptLabel}`} cls={r.vwapAccept==null?'':r.vwapAccept>=0.65?'text-green':r.vwapAccept<=0.35?'text-red':''}/>
                <KV label="Trend confirmed" value={r.confirmed?'Yes ✓':r.diverges?'Diverges ✗':'—'} cls={r.confirmed?'text-green':r.diverges?'text-amber':''}/>
                <KV label="VIX1D/VIX gap" value={`${(r.vixGap*100).toFixed(1)}%`}/>
                <KV label="VIX grade" value={r.vixGrade}/>
                <KV label="RM ratio" value={r.rmRatio?`${(r.rmRatio*100).toFixed(0)}% EM`:'--'}/>
                <KV label="Compression" value={r.comp!==null?r.comp.toFixed(2):'--'}/>
                <KV label="VWAP distance" value={r.vwapDistPctEM>0?`${(r.vwapDistPctEM*100).toFixed(0)}% EM`:'--'} cls={r.vwapOverextended?'text-amber':''}/>
                <KV label="Gamma dist" value={r.gamDist!==null?`${r.gamDist.toFixed(2)}x ATR`:'--'}/>
                <KV label={`EM active${r.emIsStraddle?' (straddle)':i0.emSource==='manual'?' (manual)':' (VIX1D)'}`} value={`${fv(i0,'em').toFixed(1)} pts`}/>
                <KV label="EM(VIX) ref" value={`${r.emVIX} pts`}/>
                <KV label="EM(VIX1D) ref" value={`${r.emV1D} pts`}/>
              </> : <>
                <KV label="IVR" value={`${fv(i45,'ivr').toFixed(0)}% — ${r.ivrBand}`}/>
                <KV label="IV/HV" value={r.ivhvRatio?`${r.ivhvRatio.toFixed(2)} — ${r.ivhvLabel}`:'--'}/>
                <KV label="EM45" value={r.em45?`${r.em45.toFixed(1)} pts`:'--'}/>
                <KV label="Term" value={r.termLabel}/>
              </>}
            </div>
          </div>
          </div>
        </div>
      </div>
    </div>
  );
}

// ── Verdict band helpers (Oct 2026) ──
const EX_LBL = { fontSize: 12, fontWeight: 600, letterSpacing: '0.08em', textTransform: 'uppercase', color: 'var(--c-8b949e)' };
const EX_LINK = { padding: 0, border: 'none', background: 'transparent', color: 'var(--c-a8b2be)', fontSize: 13,
  textDecoration: 'underline', cursor: 'pointer' };
const EX_GHOST = { padding: '6px 12px', borderRadius: 8, border: '1px solid var(--c-30363d)', background: 'transparent',
  color: 'var(--c-c9d1d9)', fontSize: 13, cursor: 'pointer' };

// Near (sold) and far (bought) expiries for a calendar or diagonal. Five choices
// each, around the current pick; the far row only offers dates after the near.
// 45DTE single-expiry structures: which listed expiry the ticket trades. (Oct 2026.)
const SIZE_STEP_LABEL = { kelly: 'Kelly', half: 'Half Kelly', bp: 'Buying power', cvar: 'CVaR' };
// Contracts on the ticket (Oct 2026). Kelly picks the size; you can type your own,
// and Kelly's stays beside it with a reset. Logging, commission and max risk all
// follow what is in the box.
function SizeInput({ value, kellyC, mine, noEdge, kellyDollar, overRisk, riskEach, sizing, tail, onSet }) {
  const [txt, setTxt] = useState(String(value));
  useEffect(() => { setTxt(String(value)); }, [value]);
  const commit = v => { const n = Math.floor(parseFloat(v)); if (n > 0) onSet(n === kellyC && !mine ? null : n); else setTxt(String(value)); };
  const step = d => onSet(Math.max(1, value + d));
  const btn = { width:28,height:32,borderRadius:7,border:'1px solid var(--c-30363d)',background:'transparent',color:'var(--c-c9d1d9)',fontSize:16,cursor:'pointer' };
  const over = mine && value > kellyC;
  return (
    <>
      <div style={{display:'flex',alignItems:'center',gap:6}}>
        <button type="button" aria-label="One fewer contract" style={btn} onClick={() => step(-1)}>−</button>
        <input data-testid="size-input" type="number" min="1" step="1" aria-label="Contracts" value={txt}
          onChange={e => setTxt(e.target.value)} onBlur={e => commit(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter') commit(e.target.value); }}
          className="mono" style={{width:64,padding:'5px 8px',borderRadius:8,border:`1px solid ${mine ? 'var(--c-d29922)' : 'var(--c-30363d)'}`,background:'var(--c-0d1117)',
            color: over || overRisk ? 'var(--c-f85149)' : 'var(--c-e6edf3)',fontSize:20,fontWeight:700,outline:'none',textAlign:'center'}} />
        <button type="button" aria-label="One more contract" style={btn} onClick={() => step(1)}>+</button>
        <span className="mono" style={{fontSize:13,color:'var(--c-8b949e)'}}>ct</span>
      </div>
      <span data-testid="size-kelly" style={{fontSize:12.5,color: noEdge ? 'var(--c-e3833c)' : 'var(--c-a8b2be)'}}>
        {noEdge ? `Kelly says no edge at this price (${kellyC} ct is a floor)`
          : sizing && !['kelly', 'half'].includes(sizing.binding) ? `Suggested ${kellyC} ct · ${SIZE_STEP_LABEL[sizing.binding]} sets it`
            : `Kelly ${kellyC} ct · $${Math.round(kellyDollar || 0)}`}
        {overRisk ? ' · over risk cap' : ''}
        {mine && <> · <button type="button" data-testid="size-reset" onClick={() => onSet(null)}
          style={{padding:0,border:'none',background:'transparent',color:'var(--c-58a6ff)',fontSize:12.5,textDecoration:'underline',cursor:'pointer'}}>{sizing && !['kelly', 'half'].includes(sizing.binding) ? 'use suggested' : 'use Kelly'}</button></>}
      </span>
      {sizing && sizing.steps.length > 1 && (
        <span data-testid="size-steps" style={{fontSize:12,color:'var(--c-8b949e)',display:'flex',flexWrap:'wrap',gap:'2px 8px'}}>
          {sizing.steps.map(st => (
            <span key={st.key} title={st.why} style={st.key === sizing.binding ? {color:'var(--c-e6edf3)',fontWeight:700} : undefined}>
              {SIZE_STEP_LABEL[st.key]} <span className="mono">{st.ct}</span>
            </span>
          ))}
        </span>
      )}
      {tail && tail.cvar > 0 && (
        <span data-testid="size-tail" style={{fontSize:12,color:'var(--c-8b949e)',display:'flex',flexDirection:'column'}}
          title={"CVaR95: the average loss across the worst 5% of outcomes, from the engine's own tail model (the max loss where price runs through the strikes). EV ÷ CVaR: edge per dollar of bad day."
            + (tail.run ? ` ${tail.run.n} max losses in a row take 10% of the bankroll at this size; a run that long somewhere in 100 trades: ${Math.round(tail.run.prob * 100)}%.` : '')}>
          <span>Bad day <span className="mono" style={{color:'var(--c-f0a0a0)'}}>−${Math.round(tail.cvar).toLocaleString()}</span>/ct (CVaR95)</span>
          <span>{tail.evPerCvar != null && <>EV ÷ CVaR <span className="mono">{(tail.evPerCvar < 0 ? "−" : "") + Math.abs(tail.evPerCvar).toFixed(2)}</span></>}
            {tail.run && <>{tail.evPerCvar != null ? ' · ' : ''}{tail.run.n} losses = −10% <span className="mono">({Math.round(tail.run.prob * 100)}% in 100)</span></>}</span>
        </span>
      )}
      {over && riskEach > 0 && <span style={{fontSize:12.5,color:'var(--c-f85149)'}}>
        {value} ct risks ${Math.round(value * riskEach)} — above Kelly's ${Math.round(kellyC * riskEach)}
      </span>}
    </>
  );
}

// "Strikes listed: puts every $1, calls every $5 near the shorts" — the spacing the
// chain actually has where the ticket's shorts sit, for the picked expiry.
function listedStrikeNote(lc, exp, legs, fit) {
  if (!lc || lc.exp !== exp) return null;
  if (lc.loading) return 'Loading listed strikes…';
  if (lc.err) return `Listed strikes unavailable: ${lc.err}.`;
  const gapNear = (list, k) => {
    if (!Array.isArray(list) || list.length < 2 || !(k > 0)) return null;
    const i = list.reduce((b, x, j) => (Math.abs(x - k) < Math.abs(list[b] - k) ? j : b), 0);
    const g = [list[i + 1] - list[i], list[i] - list[i - 1]].filter(x => x > 0);
    return g.length ? Math.max(...g) : null;
  };
  const shortOf = r => (legs || []).find(l => /short/i.test(l.label) && new RegExp(r === 'P' ? 'put' : 'call', 'i').test(l.label));
  const parts = [];
  [['P', 'puts'], ['C', 'calls']].forEach(([r, name]) => {
    const sl = shortOf(r); const g = sl ? gapNear(lc[r], sl.strike) : null;
    if (g) parts.push(`${name} every $${+g.toFixed(2)}`);
  });
  const count = r => { const l = lc[r] || []; return l.length ? `${l.length} ${r === 'P' ? 'puts' : 'calls'} ${l[0]}–${l[l.length - 1]}` : `0 ${r === 'P' ? 'puts' : 'calls'}`; };
  if (fit && fit.skipped) return `Listed strikes not used: ${fit.skipped} (TWS sent ${count('P')}, ${count('C')}). Standard grid shown — check strikes in TWS.`;
  if (!parts.length) return `Listed strikes: ${count('P')}, ${count('C')}.`;
  return `Strikes listed here: ${parts.join(', ')}`
    + (fit && fit.moves ? ` — engine strikes fitted${fit.equalWings ? `, wings ${fit.equalWings} wide both sides` : ''}.` : '.');
}

function SingleExpiryPicker({ today, list, sel, onPick, source, strikeNote }) {
  const items = nearChoices(list, today, sel);
  return (
    <div data-testid="expiry-single" style={{marginTop:10,display:'flex',alignItems:'center',gap:6,flexWrap:'wrap',padding:'8px 12px',
      borderRadius:10,background:'color-mix(in srgb, var(--c-e6edf3) 3%, transparent)',border:'1px solid var(--c-21262d)'}}>
      <span style={{width:118,fontSize:12.5,color:'var(--c-a8b2be)'}}>Expiry <span style={{color:'var(--c-8b949e)'}}>all legs</span></span>
      {items.map(e => {
        const on = e === sel;
        return (
          <button key={e} type="button" onClick={() => onPick(e)} aria-pressed={on}
            style={{padding:'5px 10px',borderRadius:7,fontSize:13,cursor:'pointer',minHeight:32,
              border:`1px solid ${on ? 'var(--c-58a6ff)' : 'var(--c-30363d)'}`,background:on ? 'color-mix(in srgb, var(--c-58a6ff) 13%, transparent)' : 'transparent',color:on ? 'var(--c-ffffff)' : 'var(--c-c9d1d9)'}}>
            <span style={{fontWeight:on ? 700 : 500}}>{fmtExpiry(e)}</span>
            <span className="mono" style={{fontSize:11.5,color:'var(--c-8b949e)',marginLeft:6}}>{dteBetween(today, e)}d</span>
          </button>
        );
      })}
      <span style={{fontSize:12,color:'var(--c-8b949e)',flexBasis:'100%'}}>
        {source === 'chain' ? 'Listed expiries from TWS.' : source === 'loading' ? 'Loading listed expiries from TWS…'
          : 'Weekly Fridays (holidays not checked) — TWS expiry list unavailable' + (source.startsWith('fallback:') ? `: ${source.slice(9)}.` : '.')}
      </span>
      {strikeNote && <span data-testid="listed-strike-note" style={{fontSize:12,color:'var(--c-8b949e)',flexBasis:'100%'}}>{strikeNote}</span>}
    </div>
  );
}

function ExpiryPicker({ today, list, near, far, onNear, onFar, source, isDiagonal }) {
  const nears = nearChoices(list, today, near);
  const fars = farChoices(list, near, far);
  const row = (label, sub, items, sel, onPick, clr, testid) => (
    <div style={{display:'flex',alignItems:'center',gap:6,flexWrap:'wrap'}} data-testid={testid}>
      <span style={{width:118,fontSize:12.5,color:'var(--c-a8b2be)'}}>{label} <span style={{color:'var(--c-8b949e)'}}>{sub}</span></span>
      {items.map(e => {
        const on = e === sel;
        return (
          <button key={e} type="button" onClick={() => onPick(e)} aria-pressed={on}
            style={{padding:'5px 10px',borderRadius:7,fontSize:13,cursor:'pointer',minHeight:32,
              border:`1px solid ${on ? clr : 'var(--c-30363d)'}`,background:on ? alpha(clr, '22') : 'transparent',color:on ? 'var(--c-ffffff)' : 'var(--c-c9d1d9)'}}>
            <span style={{fontWeight:on ? 700 : 500}}>{fmtExpiry(e)}</span>
            <span className="mono" style={{fontSize:11.5,color:'var(--c-8b949e)',marginLeft:6}}>{dteBetween(today, e)}d</span>
          </button>
        );
      })}
    </div>
  );
  const gap = near && far ? dteBetween(near, far) : null;
  return (
    <div data-testid="expiry-picker" style={{marginTop:10,display:'flex',flexDirection:'column',gap:6,padding:'10px 12px',
      borderRadius:10,background:'color-mix(in srgb, var(--c-e6edf3) 3%, transparent)',border:'1px solid var(--c-21262d)'}}>
      {row('Sell', 'near expiry', nears, near, onNear, 'var(--c-f85149)', 'expiry-near')}
      {row('Buy', 'far expiry', fars, far, onFar, 'var(--c-58a6ff)', 'expiry-far')}
      <div style={{fontSize:12,color:'var(--c-8b949e)'}}>
        {gap != null ? `${gap} days between the legs · ` : ''}
        {isDiagonal ? 'Diagonal: the far leg is usually 5–8 weeks past the near. ' : 'Calendar: the far leg is usually 3–5 weeks past the near. '}
        {source === 'chain' ? 'Listed expiries from TWS.'
          : source === 'loading' ? 'Loading listed expiries from TWS…'
          : 'Showing weekly Fridays (holidays not checked). TWS expiry list unavailable'
            + (source.startsWith('fallback:') ? `: ${source.slice(9)}.` : '.')}
      </div>
    </div>
  );
}

// Evidence-line chip states: what each input's source is.
const INPUT_CHIP = {
  missing: { fg: 'var(--c-f85149)', bg: 'var(--c-2d0f11)', border: 'var(--c-6e2427)', tip: 'Required and blank — the engine waits on this' },
  target: { fg: 'var(--c-e3b341)', bg: 'var(--c-2a2410)', border: 'var(--c-5a4a12)', tip: 'Pre-filled from the engine\u2019s target. Replace it with your broker fill — this number is logged.' },
  typed: { fg: 'var(--c-c9d1d9)', bg: 'var(--c-161b22)', border: 'var(--c-30363d)', tip: 'You entered this from the broker preview' },
  override: { fg: 'var(--c-d29922)', bg: 'var(--c-1f1a0d)', border: 'var(--c-5a3a1a)', tip: 'You typed over the feed; auto-fill leaves it alone' },
  nofeed: { fg: 'var(--c-d29922)', bg: 'transparent', border: 'var(--c-5a3a1a)', tip: 'The last Bridge pull did not return this — it is an older value' },
};

// The one headline score: composite as a ring, coloured by the verdict.
function EdgeRing({ score, color, label, dim, title }) {
  const R = 34, C = 2 * Math.PI * R;
  const s = Math.max(0, Math.min(100, Math.round(score || 0)));
  return (
    <div title={title} data-testid="edge-ring" style={{ position: 'relative', width: 80, height: 80, flex: 'none', opacity: dim ? 0.45 : 1 }}>
      <svg viewBox="0 0 80 80" width="80" height="80" aria-hidden="true">
        <circle cx="40" cy="40" r={R} fill="none" stroke="color-mix(in srgb, var(--c-e6edf3) 8%, transparent)" strokeWidth="8" />
        {!dim && <circle cx="40" cy="40" r={R} fill="none" stroke={color} strokeWidth="8" strokeLinecap="round"
          strokeDasharray={`${(C * s / 100).toFixed(1)} ${C.toFixed(1)}`} transform="rotate(-90 40 40)" />}
      </svg>
      <div style={{ position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center' }}>
        <span className="mono" style={{ fontSize: 22, fontWeight: 700, lineHeight: 1, color: dim ? 'var(--c-8b949e)' : color }}>{dim ? '--' : s}</span>
        <span style={{ fontSize: 9.5, color: 'var(--c-a8b2be)', letterSpacing: '0.08em', marginTop: 2 }}>{label}</span>
      </div>
    </div>
  );
}

// Compact labelled number for the Needs-you queue, with an optional one-click
// suggestion (e.g. the payoff's own max profit / max loss).
function NeedNum({ label, value, onChange, suggest }) {
  const cur = parseFloat(value);
  const showSuggest = suggest != null && isFinite(suggest) && !(isFinite(cur) && Math.abs(cur - suggest) < 0.5);
  return (
    <label style={{ display: 'flex', flexDirection: 'column', gap: 3, fontSize: 12, color: 'var(--c-8b949e)' }}>
      {label}
      <input type="number" step="any" value={value ?? ''} onChange={e => onChange(e.target.value)} placeholder="—"
        className="mono"
        style={{ width: 96, padding: '8px 10px', borderRadius: 8, border: '1px solid var(--c-9e6a03)', background: 'var(--c-0d1117)',
          color: 'var(--c-e6edf3)', fontSize: 14, outline: 'none' }} />
      {showSuggest && (
        <button type="button" onClick={() => onChange(String(suggest))}
          title="Computed from the payoff at expiry"
          style={{ padding: '1px 6px', borderRadius: 4, border: '1px solid color-mix(in srgb, var(--c-1f6feb) 33%, transparent)', background: 'var(--c-0d1a2e)',
            color: 'var(--c-58a6ff)', fontSize: 11.5, fontWeight: 600, cursor: 'pointer', alignSelf: 'flex-start' }}>
          ← {suggest} from payoff
        </button>
      )}
    </label>
  );
}

// Time spreads (Oct 2026): the model prices price movement only — at the front
// leg's IV, every IV held — so a calendar or diagonal usually looks expensive to it.
// What you pay above its break-even is the price of the vol view (back-month IV
// holding up or rising, front-month IV crushing). Always on for these trades so the
// EV, POP and Kelly beside it are read for what they are.
function VolViewFlag({ be }) {
  const gap = be && be.gap != null && be.net != null ? -be.gap : null;   // + = paying over break-even
  return (
    <span data-testid="vol-view-flag" style={{ display: 'block', marginTop: 4, padding: '6px 8px', borderRadius: 6,
      background: 'var(--c-1f1a0d)', border: '1px solid var(--c-9e6a03)', color: 'var(--c-e3b341)', fontSize: 12, lineHeight: 1.45 }}>
      <b>Vol view not priced.</b>{' '}
      {gap != null && gap > 0
        ? <>You're paying <b className="mono">{gap.toFixed(2)}</b> over the movement-only break-even — that is the price of your IV view.</>
        : gap != null ? <>Your fill is inside the movement-only break-even; any IV view is extra.</>
        : <>The model prices price movement only.</>}
      {' '}EV, POP and Kelly here assume IVs stay put; back-month IV rising (or front-month IV crushing) is not in them.
    </span>
  );
}

// One line: the fill at which EV = 0, how the current fill compares, and a button
// that puts it in the net field. (Oct 2026.)
function BreakevenLine({ v, onUse }) {
  const col = v.tone === 'good' ? 'var(--c-3fb950)' : v.tone === 'bad' ? 'var(--c-f85149)' : 'var(--c-8b949e)';
  return (
    <span data-testid="breakeven-fill" title={v.basis ? 'Break-even fill from the ' + v.basis : undefined}
      style={{ fontSize: 12.5, color: col, display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, marginTop: 2 }}>
      <span className="mono">{v.text}</span>
      {v.gapText && <span style={{ color: 'var(--c-a8b2be)' }}>· {v.gapText}</span>}
      {v.infoText && <span data-testid="breakeven-target-info" style={{ flexBasis: '100%', color: 'var(--c-8b949e)', fontSize: 12 }}>ⓘ {v.infoText}</span>}
      {onUse && (
        <button type="button" onClick={onUse}
          style={{ padding: '1px 7px', borderRadius: 4, border: '1px solid color-mix(in srgb, var(--c-1f6feb) 33%, transparent)', background: 'var(--c-0d1a2e)', color: 'var(--c-58a6ff)',
            fontSize: 11.5, fontWeight: 600, cursor: 'pointer' }}>use</button>
      )}
    </span>
  );
}

// Net per share, credit > 0, from what was typed: a strategy that is always a debit
// (or always a credit) takes that sign whatever was typed; 'varies' keeps the sign.
function signedNet(typed, cashType) {
  const n = parseFloat(typed);
  if (!isFinite(n) || n === 0) return NaN;
  return cashType === 'debit' ? -Math.abs(n) : cashType === 'credit' ? Math.abs(n) : n;
}

// ── Trade choice cards (Oct 2026) ──
// Expiry payoff from engine legs, mirroring calc0dte's generic payoff: intrinsic
// per leg × side × qty, plus the per-share net (credit > 0). With no net the
// SHAPE is still right but the zero line is not, so it is flagged shapeOnly.
function legsPayoff(legs, ncd) {
  if (!Array.isArray(legs) || legs.length < 2) return null;
  const use = (legs.length === 4 && legs[0]?.label?.includes('VIX')) ? legs.slice(0, 2) : legs;
  const parsed = use.filter(l => isFinite(l.strike)).map(l => {
    const lb = String(l.label || '').toLowerCase();
    return { strike: l.strike, call: lb.includes('call'), sign: (lb.includes('short') || lb.includes('sell')) ? -1 : 1,
      qty: legQty(l) };
  });
  if (parsed.length < 2) return null;
  const ks = parsed.map(p => p.strike);
  const lo = Math.min(...ks), hi = Math.max(...ks), span = (hi - lo) || 10;
  const a = lo - span, b = hi + span, n = 160, net = ncd == null ? 0 : ncd;
  const points = [];
  for (let i = 0; i <= n; i++) {
    const px = a + (b - a) * i / n;
    let v = 0;
    parsed.forEach(p => { v += p.sign * p.qty * (p.call ? Math.max(0, px - p.strike) : Math.max(0, p.strike - px)); });
    points.push({ price: px, pnl: (v + net) * 100 });
  }
  const pnls = points.map(p => p.pnl);
  const breakevens = [];
  if (ncd != null) for (let i = 1; i < points.length; i++) {
    const p0 = points[i - 1], p1 = points[i];
    if ((p0.pnl < 0 && p1.pnl >= 0) || (p0.pnl >= 0 && p1.pnl < 0)) {
      const t = p0.pnl / (p0.pnl - p1.pnl);
      breakevens.push(+(p0.price + t * (p1.price - p0.price)).toFixed(1));
    }
  }
  return { points, breakevens, maxProfit: Math.max(...pnls), maxLoss: Math.min(...pnls), shapeOnly: ncd == null };
}

// Where a structure makes money, in words, from its breakevens.
function profitIfText(pay, underlying) {
  if (!pay || pay.shapeOnly || !Array.isArray(pay.points)) return '';
  const bes = (pay.breakevens || []).filter(Number.isFinite).slice().sort((x, y) => x - y);
  const at = px => {
    let best = pay.points[0];
    pay.points.forEach(p => { if (Math.abs(p.price - px) < Math.abs(best.price - px)) best = p; });
    return best.pnl;
  };
  const u = underlying || 'Price';
  const f = v => Math.round(v);
  if (bes.length === 2) return at((bes[0] + bes[1]) / 2) > 0
    ? `${u} stays ${f(bes[0])}–${f(bes[1])}` : `${u} breaks out of ${f(bes[0])}–${f(bes[1])}`;
  // One breakeven: which SIDE of it pays is read from the ends of the curve. Probing
  // one point past the breakeven could read the losing side — a bull put showed
  // "holds below". (Oct 2026.)
  if (bes.length === 1) {
    const pts = pay.points, hiSide = pts[pts.length - 1].pnl, loSide = pts[0].pnl;
    return hiSide > loSide ? `${u} holds above ${f(bes[0])}` : `${u} holds below ${f(bes[0])}`;
  }
  return '';
}

// Daily trend under the Outlook select: what it says, why, and whether the
// outlook is following it or you have set your own.
function TrendReadout({ trend, held, outlook, vixTermRatio, source, onUseTrend, oldBridge }) {
  if (!trend) return (
    <div data-testid="trend-readout" style={{ marginTop: 8, fontSize: 12.5, color: oldBridge ? 'var(--c-d29922)' : 'var(--c-8b949e)' }}>
      {oldBridge
        ? 'Daily trend: your Bridge predates the 6 Oct update and sends no daily bars — git pull in the bridge folder and restart it. Until then the outlook is yours to set.'
        : 'Daily trend: fetch the vol surface to read it — until then the outlook is yours to set.'}
    </div>
  );
  const col = trend.outlook === 'bullish' ? 'var(--c-3fb950)' : trend.outlook === 'bearish' ? 'var(--c-f85149)' : 'var(--c-c9d1d9)';
  const chip = (label, val, tone, tip) => (
    <span title={tip} style={{ display: 'inline-flex', gap: 4, padding: '2px 7px', borderRadius: 5, background: 'var(--c-161b22)',
      border: '1px solid var(--c-30363d)', color: tone || 'var(--c-c9d1d9)', fontSize: 12 }}>
      <span style={{ color: 'var(--c-8b949e)' }}>{label}</span><span className="mono">{val}</span>
    </span>
  );
  const sgn = x => (x > 0 ? '+' : '') + x;
  return (
    <div data-testid="trend-readout" data-outlook={trend.outlook} style={{ marginTop: 10, padding: '8px 10px', borderRadius: 8, background: 'var(--c-0d1117)', border: '1px solid var(--c-21262d)' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', fontSize: 12.5 }}>
        <span style={{ color: 'var(--c-8b949e)' }}>Daily trend{source ? ` (${source})` : ''}</span>
        <b style={{ color: col }}>{trendLabel(trend)}</b>
        {held && outlook !== trend.outlook
          ? <button data-testid="use-trend" onClick={onUseTrend} style={{ marginLeft: 'auto', fontSize: 12, padding: '2px 8px', borderRadius: 5,
              border: '1px solid var(--c-1f6feb)', color: 'var(--c-58a6ff)', background: 'transparent', cursor: 'pointer' }}>
              You set {outlook} · use trend ({trend.outlook})</button>
          : <span style={{ marginLeft: 'auto', fontSize: 12, color: 'var(--c-8b949e)' }}>{held ? 'outlook set by you' : 'outlook follows the trend'}</span>}
      </div>
      <div style={{ fontSize: 12, color: 'var(--c-a8b2be)', marginTop: 4 }}>{trend.why}</div>
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 6 }}>
        {trend.pctVs20 != null && chip('vs 20d', sgn(trend.pctVs20) + '%', null, 'Close against the 20-day simple moving average')}
        {trend.pctVs50 != null && chip('vs 50d', sgn(trend.pctVs50) + '%', null, 'Close against the 50-day simple moving average')}
        {trend.z20 != null && chip('stretch', sgn(trend.z20) + 'σ', trend.stretch !== 'normal' ? 'var(--c-d29922)' : null,
          'Distance from the 20-day mean in standard deviations of the last 20 closes. Beyond ±2 is stretched.')}
        {trend.accept10 != null && chip('above 20d', Math.round(trend.accept10 * 10) + '/10', null, 'How many of the last 10 closes were above the 20-day average')}
        {trend.hvRatio != null && chip('HV10/60', trend.hvRatio.toFixed(2), trend.hvRegime !== 'steady' ? 'var(--c-d29922)' : null,
          'Realised vol, last 10 days over last 60. Below 0.7 coiled, above 1.3 expanding.')}
        {vixTermRatio != null && chip('VIX/VIX3M', (+vixTermRatio).toFixed(2), vixTermRatio >= 1 ? 'var(--c-f85149)' : null,
          'Above 1 is index backwardation — wider swings ahead: a sizing signal, not a direction call.')}
      </div>
    </div>
  );
}

function outlookOf(name) {
  const n = String(name || '');
  if (/calendar|diagonal/i.test(n)) return 'Time spread';
  if (/bull/i.test(n)) return 'Bullish';
  if (/bear/i.test(n)) return 'Bearish';
  if (/reversed|straddle|strangle/i.test(n)) return 'Breakout';
  if (/broken wing|asymmetric/i.test(n)) return 'Leaning';
  return 'Neutral';
}

// Payoff shape for a card: scaled to its own range, zero line when priced,
// a dashed marker where price is now.
// Strikes of a structure for labelling: low to high, short/long, ×2 bodies.
function strikeMarks(legs) {
  if (!Array.isArray(legs) || !legs.length) return [];
  const use = (legs.length === 4 && String(legs[0]?.label || '').includes('VIX')) ? legs.slice(0, 2) : legs;
  // Legs sharing a strike (an iron fly's two shorts) become one mark.
  const by = new Map();
  use.filter(l => isFinite(l.strike)).forEach(l => {
    const lb = String(l.label || '').toLowerCase();
    const m = by.get(l.strike) || { strike: l.strike, short: false, n: 0 };
    m.short = m.short || lb.includes('short') || lb.includes('sell');
    // A calendar's two legs share a strike but not an expiry — one mark, not "2×".
    m.n += legRole(lb) ? 0.5 : legQty(l);
    by.set(l.strike, m);
  });
  return [...by.values()].map(m => ({ strike: m.strike, short: m.short, x2: m.n > 1, n: m.n })).sort((a, b) => a.strike - b.strike);
}

// Payoff shape for a card: scaled to its own range, zero line when priced, a
// dashed marker where price is now, and the strikes labelled underneath so the
// card says WHERE the structure sits, not just its shape. (Oct 2026.)
function PayoffGlyph({ pay, price, color, strikes }) {
  if (!pay || !Array.isArray(pay.points) || pay.points.length < 2) {
    return <div style={{ height: 56, display: 'flex', alignItems: 'center', fontSize: 12.5, color: 'var(--c-8b949e)' }}>No single-expiry payoff to draw</div>;
  }
  const pts = pay.points, W = 160, H = 48, pad = 3;
  const xs = pts.map(p => p.price), ys = pts.map(p => p.pnl);
  const x0 = Math.min(...xs), x1 = Math.max(...xs);
  const lo = Math.min(...ys, pay.shapeOnly ? Infinity : 0), hi = Math.max(...ys, pay.shapeOnly ? -Infinity : 0);
  const X = v => ((v - x0) / ((x1 - x0) || 1)) * W;
  const Y = v => pad + (H - 2 * pad) * (1 - (v - lo) / ((hi - lo) || 1));
  const line = pts.map(p => `${X(p.price).toFixed(1)},${Y(p.pnl).toFixed(1)}`).join(' ');
  const showPx = isFinite(price) && price >= x0 && price <= x1;
  // label rows: a second row only when two strikes would collide
  const marks = [];
  let lastPct = -100, row = 0;
  (strikes || []).forEach(m => {
    if (!(m.strike >= x0 && m.strike <= x1)) return;
    const pct = (m.strike - x0) / ((x1 - x0) || 1) * 100;
    row = pct - lastPct < 11 ? 1 - row : 0;
    lastPct = pct;
    marks.push({ ...m, pct, row });
  });
  const twoRows = marks.some(m => m.row);
  const fmtK = k => (Math.round(k * 100) / 100).toString();
  return (
    <div>
      <svg viewBox={`0 0 ${W} ${H}`} width="100%" height="56" preserveAspectRatio="none" aria-hidden="true">
        {!pay.shapeOnly && <line x1="0" y1={Y(0)} x2={W} y2={Y(0)} stroke="var(--c-30363d)" strokeDasharray="2 3" vectorEffect="non-scaling-stroke" />}
        {marks.map((m, i) => (
          <line key={i} x1={X(m.strike)} y1={H - 1} x2={X(m.strike)} y2={H - 7} stroke={m.short ? 'var(--c-e6edf3)' : 'var(--c-6e7681)'} strokeWidth="1" vectorEffect="non-scaling-stroke" />
        ))}
        <polyline points={line} fill="none" stroke={color} strokeWidth="2" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
        {showPx && <line x1={X(price)} y1="1" x2={X(price)} y2={H - 1} stroke="var(--c-ffffff)" strokeOpacity="0.55" strokeDasharray="3 2" vectorEffect="non-scaling-stroke" />}
      </svg>
      {marks.length > 0 && (
        <div data-testid="glyph-strikes" style={{ position: 'relative', height: twoRows ? 30 : 16, marginTop: 2 }}>
          {marks.map((m, i) => (
            <span key={i} className="mono" style={{ position: 'absolute', top: m.row ? 14 : 0, left: `${m.pct}%`,
              transform: `translateX(${m.pct < 6 ? '0' : m.pct > 94 ? '-100%' : '-50%'})`, whiteSpace: 'nowrap',
              fontSize: 11, lineHeight: '14px', fontWeight: m.short ? 700 : 400, color: m.short ? 'var(--c-e6edf3)' : 'var(--c-8b949e)' }}>
              {m.x2 ? (Number.isInteger(m.n) ? m.n : 2) + '×' : ''}{fmtK(m.strike)}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

function CardBar({ label, value, pct, color, title }) {
  return (
    <div title={title} style={{ display: 'grid', gridTemplateColumns: '112px 1fr 88px', alignItems: 'center', gap: 10, fontSize: 12.5 }}>
      <span style={{ color: 'var(--c-a8b2be)' }}>{label}</span>
      <span style={{ height: 6, borderRadius: 3, background: 'var(--c-21262d)', position: 'relative', overflow: 'hidden' }}>
        {pct != null && <span style={{ position: 'absolute', left: 0, top: 0, bottom: 0, width: `${Math.max(3, Math.min(100, pct))}%`, background: color, borderRadius: 3 }} />}
      </span>
      <span className="mono" style={{ textAlign: 'right', color, fontWeight: 600 }}>{value}</span>
    </div>
  );
}

// Which r.legs entry each chart leg came from, so a dragged strike block edits the
// right leg (matched on strike and side; a leg is used once). (Nov 2026.)
export function withLegIdx(cl, legs) {
  if (!Array.isArray(cl)) return cl;
  const used = new Set();
  const rightOf = l => (/put/i.test(String(l.label || '')) || l.type === 'put' || l.right === 'P' ? 'P' : 'C');
  return cl.map(c => {
    const j = (legs || []).findIndex((l, i) => !used.has(i) && Number(l.strike) === c.strike && rightOf(l) === c.right);
    if (j >= 0) used.add(j);
    return j >= 0 ? { ...c, legIdx: j } : c;
  });
}

function ChoiceCard({ c, price, underlying, rrMax, onSwitch, onNewTab, onHover, comparing, onCompare }) {
  const on = c.isCur;
  const accent = on ? (c.override ? 'var(--c-d29922)' : 'var(--c-3fb950)') : 'var(--c-8b949e)';
  const ratingClr = { EXCELLENT: 'var(--c-3fb950)', GOOD: 'var(--c-58a6ff)', MARGINAL: 'var(--c-d29922)', POOR: 'var(--c-f85149)' }[c.rating] || 'var(--c-8b949e)';
  const cashClr = c.cash === 'credit' ? 'var(--c-3fb950)' : c.cash === 'debit' ? 'var(--c-e3a008)' : 'var(--c-9aa4b0)';
  const cashBg = c.cash === 'credit' ? 'var(--c-0d2818)' : c.cash === 'debit' ? 'var(--c-2d1a0d)' : 'var(--c-1c2128)';
  const pmlClr = c.pml == null ? 'var(--c-8b949e)' : c.pml <= 0.15 ? 'var(--c-3fb950)' : c.pml <= 0.30 ? 'var(--c-d29922)' : 'var(--c-f85149)';
  const tag = on ? (c.override ? 'YOUR PICK' : 'ENGINE PICK') : 'ALTERNATIVE';
  const netTxt = c.netShow == null ? null : `${c.netShow >= 0 ? 'cr' : 'dr'} ${Math.abs(c.netShow).toFixed(2)}`;
  return (
    <div data-testid="choice-card" data-current={on ? '1' : '0'}
      onMouseEnter={onHover && !on ? () => onHover(c.name) : undefined} onMouseLeave={onHover && !on ? () => onHover(null) : undefined}
      style={{ display: 'flex', flexDirection: 'column', gap: 12, padding: 16, borderRadius: 12,
        background: on ? (c.override ? 'var(--c-1a160c)' : 'var(--c-101d14)') : 'var(--c-161b22)', border: `1px solid ${on ? accent : 'var(--c-21262d)'}` }}>
      <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 8 }}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 5, minWidth: 0 }}>
          <span style={{ fontSize: 11, fontWeight: 700, letterSpacing: '0.07em', color: on ? accent : 'var(--c-8b949e)' }}>{tag}</span>
          <span style={{ fontSize: 16.5, fontWeight: 600, color: 'var(--c-ffffff)' }}>{c.name}</span>
          <span style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            <span style={{ fontSize: 11.5, fontWeight: 700, padding: '2px 7px', borderRadius: 4, background: cashBg, color: cashClr, letterSpacing: '0.03em' }}>
              {c.cash === 'credit' ? 'CREDIT' : c.cash === 'debit' ? 'DEBIT' : 'CR / DR'}
            </span>
            <span style={{ fontSize: 11.5, padding: '2px 7px', borderRadius: 4, background: 'color-mix(in srgb, var(--c-e6edf3) 6%, transparent)', color: 'var(--c-a8b2be)' }}>{c.outlook}</span>
          </span>
        </div>
        {on ? (
          <div style={{ textAlign: 'right', flex: 'none' }} title={c.edgeLabel === 'SETUP' ? 'Setup quality only until win, risk and POP are entered' : 'Composite edge score for this ticket'}>
            <div className="mono" style={{ fontSize: 22, fontWeight: 700, lineHeight: 1, color: c.edgeColor }}>{c.edge}</div>
            <div style={{ fontSize: 10, color: 'var(--c-8b949e)', letterSpacing: '0.07em', marginTop: 3 }}>{c.edgeLabel}</div>
          </div>
        ) : (
          <span style={{ flex: 'none', fontSize: 11.5, fontWeight: 700, padding: '3px 8px', borderRadius: 5, color: ratingClr,
            border: `1px solid ${alpha(ratingClr, '55')}`, letterSpacing: '0.04em' }}>{c.rating}</span>
        )}
      </div>

      <PayoffGlyph pay={c.pay} price={price} color={on ? accent : 'var(--c-8b949e)'} strikes={c.strikes} />

      {c.profitIf && (
        <div style={{ fontSize: 13.5, color: 'var(--c-c9d1d9)', lineHeight: 1.4 }}>
          Profits if <b style={{ color: 'var(--c-ffffff)', fontWeight: 600 }}>{c.profitIf.replace(/^Price /, '').replace(/\.$/, '')}</b>
        </div>
      )}

      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        <CardBar label="Max-loss chance" value={c.pml == null ? pmlBlank(c.name).v : `${(c.pml * 100).toFixed(1)}%`}
          pct={c.pml == null ? null : (c.pml / 0.4) * 100} color={pmlClr}
          title={c.pml == null ? pmlBlank(c.name).title : 'Probability price finishes beyond a wing — model and delta cross-check blended'} />
        <CardBar label="Reward : risk" value={c.rr == null ? '--' : `${c.rr.toFixed(2)}:1`}
          pct={c.rr == null || !rrMax ? null : (c.rr / rrMax) * 100} color="var(--c-58a6ff)"
          title={c.priced === 'fair' ? 'Max profit over max loss at the model’s fair price for these strikes' : 'Max profit over max loss at this ticket’s net'} />
        {on && (
          <CardBar label="Expected value" value={c.ev == null ? 'needs sizing' : `$${Math.round(c.ev)}`}
            pct={null} color={c.ev == null ? 'var(--c-d29922)' : c.ev > 0 ? 'var(--c-3fb950)' : 'var(--c-f85149)'} />
        )}
      </div>

      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, paddingTop: 10, borderTop: '1px solid var(--c-21262d)', marginTop: 'auto' }}>
        <span className="mono" style={{ fontSize: 12.5, color: 'var(--c-a8b2be)' }}>
          {on ? <>{netTxt || 'no fill yet'}{c.contracts != null ? ` · ${c.contracts} ct` : ''}</>
            : netTxt ? `fair ≈ ${netTxt}` : 'price after switching'}
        </span>
        {on ? (
          <span style={{ padding: '7px 12px', borderRadius: 8, fontSize: 13, fontWeight: 600, color: accent,
            border: `1px solid ${alpha(accent, '66')}`, background: 'color-mix(in srgb, var(--c-e6edf3) 3%, transparent)' }}>Selected</span>
        ) : (
          <span style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            {onCompare && <button data-testid="choice-compare" aria-pressed={!!comparing} onClick={onCompare}
              title="Draw this structure's curve on the payoff chart, dashed, beside the ticket's" style={{ ...EX_LINK, fontWeight: comparing ? 700 : undefined }}>
              {comparing ? 'Comparing ✓' : 'Compare'}</button>}
            {onNewTab && <button onClick={onNewTab} title="Open in its own tab — keeps this ticket as it is" style={EX_LINK}>New tab</button>}
            <button data-testid="choice-switch" onClick={onSwitch}
              title="Make this the ticket. Win, risk, POP and the fill are cleared — they belonged to the old legs."
              style={{ padding: '7px 12px', borderRadius: 8, fontSize: 13, fontWeight: 600, cursor: 'pointer', minHeight: 34,
                border: '1px solid var(--c-30363d)', background: 'transparent', color: 'var(--c-e6edf3)' }}>Switch to this</button>
          </span>
        )}
      </div>
    </div>
  );
}

// ── Price map (Oct 2026) ──
// One strip on a price axis answering "where can price go, and what happens to me
// there": payoff zones, strikes, breakevens, the remaining expected move, today's
// range and VWAP, and price itself. Every mark is placed with one scale.
// big (Vision, 24 Nov 2026): drawn on a narrower view box so the type lands at 13–15 px
// at the payoff's width, in the sans face; with `domain` it takes the payoff's own price
// range and side margins, so a strike here sits right under its kink on the payoff.
function PriceMap({ pay, legs, price, em, emLabel, high, low, vwap, underlying, big = false, domain = null }) {
  if (!pay || !Array.isArray(pay.points) || pay.points.length < 2 || !(price > 0)) return null;
  const use = (Array.isArray(legs) && legs.length === 4 && legs[0]?.label?.includes('VIX')) ? legs.slice(0, 2) : (legs || []);
  const strikes = use.filter(l => isFinite(l.strike)).map(l => ({
    strike: l.strike, short: /short|sell/i.test(l.label || ''), label: l.label || '' }));
  if (!strikes.length) return null;
  const ks = strikes.map(s => s.strike);
  const hasEM = em > 0;
  let lo = Math.min(...ks, price, hasEM ? price - em : price, low > 0 ? low : price);
  let hi = Math.max(...ks, price, hasEM ? price + em : price, high > 0 ? high : price);
  const padPts = (hi - lo) * 0.14 || 10;
  lo -= padPts; hi += padPts;
  if (domain && domain.hi > domain.lo) { lo = domain.lo; hi = domain.hi; }
  // The payoff chart: view box 760 wide, plot from x 60 to 744. Big mode scales that to 600.
  const W = big ? 600 : 720;
  const L = big ? (domain ? 60 * W / 760 : 24) : 30, R = big ? (domain ? 744 * W / 760 : W - 24) : 690;
  const X = p => L + (p - lo) / (hi - lo) * (R - L);
  const inDom = p => p >= lo && p <= hi;

  // payoff at any price: linear interpolation between the computed points
  const pts = pay.points;
  const pnlAt = px => {
    if (px <= pts[0].price) return pts[0].pnl;
    if (px >= pts[pts.length - 1].price) return pts[pts.length - 1].pnl;
    let i = 1; while (i < pts.length && pts[i].price < px) i++;
    const a = pts[i - 1], b = pts[i];
    return a.pnl + (b.pnl - a.pnl) * ((px - a.price) / ((b.price - a.price) || 1));
  };
  const maxP = pay.maxProfit, maxL = pay.maxLoss;
  const COLS = 180, colW = (R - L) / COLS;
  const cells = [];
  for (let i = 0; i < COLS; i++) {
    const px = lo + (hi - lo) * (i + 0.5) / COLS;
    const v = pnlAt(px);
    let fill, op;
    if (pay.shapeOnly) { fill = 'var(--c-6e7681)'; op = 0.25 + 0.5 * ((v - maxL) / ((maxP - maxL) || 1)); }
    else if (v >= 0) { fill = 'var(--c-2ea043)'; op = 0.30 + 0.62 * (maxP > 0 ? v / maxP : 0); }
    else { fill = 'var(--c-da3633)'; op = 0.22 + 0.55 * (maxL < 0 ? v / maxL : 0); }
    cells.push(<rect key={i} x={(L + i * colW).toFixed(2)} y="26" width={(colW + 0.4).toFixed(2)} height="26" fill={fill} fillOpacity={Math.max(0, Math.min(1, op)).toFixed(2)} />);
  }
  const money = v => (v >= 0 ? '+' : '−') + '$' + Math.abs(Math.round(v)).toLocaleString('en-US');
  const bes = pay.shapeOnly ? [] : (pay.breakevens || []).filter(b => isFinite(b) && inDom(b));
  // profit label sits in the widest green run
  let profitMid = null;
  if (!pay.shapeOnly && maxP > 0) {
    let best = null, run = null;
    for (let i = 0; i < COLS; i++) {
      const pos = pnlAt(lo + (hi - lo) * (i + 0.5) / COLS) > 0;
      if (pos) { run = run ? { s: run.s, e: i } : { s: i, e: i }; if (!best || run.e - run.s > best.e - best.s) best = { ...run }; }
      else run = null;
    }
    if (best) profitMid = L + ((best.s + best.e + 1) / 2) * colW;
  }
  // Keep the max-profit label off the price line: slide it to whichever side of
  // price still sits inside the green run.
  let profitRunS = null, profitRunE = null;
  if (profitMid != null) {
    const labelW = (`Max profit ${money(maxP)}`.length) * 6.9;
    const pxNow = X(price);
    let s0 = profitMid, e0 = profitMid;
    while (s0 - colW > L && pnlAt(lo + (hi - lo) * ((s0 - colW - L) / (R - L))) > 0) s0 -= colW;
    while (e0 + colW < R && pnlAt(lo + (hi - lo) * ((e0 + colW - L) / (R - L))) > 0) e0 += colW;
    profitRunS = s0; profitRunE = e0;
    if (Math.abs(profitMid - pxNow) < labelW / 2 + 6) {
      const right = pxNow + labelW / 2 + 8, left = pxNow - labelW / 2 - 8;
      if (right + labelW / 2 <= e0 + colW) profitMid = right;
      else if (left - labelW / 2 >= s0 - colW) profitMid = left;
      else profitMid = (pxNow - s0 > e0 - pxNow) ? Math.max(L + labelW / 2, left) : Math.min(R - labelW / 2, right);
    }
  }
  const leftLoss = !pay.shapeOnly && pnlAt(lo) < 0 ? pnlAt(lo) : null;
  const rightLoss = !pay.shapeOnly && pnlAt(hi) < 0 ? pnlAt(hi) : null;

  // strike labels: stagger neighbours that would collide
  const sorted = strikes.slice().sort((a, b) => a.strike - b.strike);
  let lastX = -1e9, row = 0;
  const labels = sorted.map(s => {
    const x = X(s.strike);
    row = (x - lastX < 52) ? 1 - row : 0;
    lastX = x;
    return { ...s, x, y: row ? 22 : 12 };
  });

  // axis ticks on a round step
  const span = hi - lo;
  const step = [1, 2, 5, 10, 25, 50, 100, 250, 500, 1000].find(s => span / s <= 7) || 1000;
  const ticks = [];
  for (let t = Math.ceil(lo / step) * step; t <= hi; t += step) ticks.push(t);

  const pxX = X(price);
  const pillW = Math.max(46, String(Math.round(price)).length * 8 + 14);
  const T = big ? { fontFamily: 'Inter,system-ui,sans-serif', fontVariantNumeric: 'tabular-nums' } : { fontFamily: 'JetBrains Mono,monospace' };
  const S = big ? { fontFamily: 'Inter,system-ui,sans-serif' } : { fontFamily: 'DM Sans,system-ui,sans-serif' };
  return (
    <svg data-testid="price-map" viewBox={`0 0 ${W} 170`} width="100%" role="img"
      aria-label={`${underlying || 'Price'} ${Math.round(price)}; strikes ${ks.join(', ')}${bes.length ? '; breakevens ' + bes.map(Math.round).join(' and ') : ''}${hasEM ? `; expected move ±${em.toFixed(em < 10 ? 1 : 0)} (${(price - em).toFixed(price < 1000 ? 1 : 0)} to ${(price + em).toFixed(price < 1000 ? 1 : 0)})` : ''}`}>
      {cells}
      {profitMid != null && <text x={profitMid} y="43.5" fill="var(--c-e6ffed)" fontSize="12" fontWeight="600" textAnchor="middle"
        stroke="var(--c-0b3d1a)" strokeWidth="3" paintOrder="stroke" style={S}>Max profit {money(maxP)}</text>}
      {leftLoss != null && <text x={L + 6} y="43.5" fill="var(--c-ffc1bc)" fontSize="11" style={T}>{money(leftLoss)}</text>}
      {rightLoss != null && <text x={R - 6} y="43.5" fill="var(--c-ffc1bc)" fontSize="11" textAnchor="end" style={T}>{money(rightLoss)}</text>}
      {pay.shapeOnly && <text x={(L + R) / 2} y="43.5" fill="var(--c-c9d1d9)" fontSize="11.5" textAnchor="middle" style={S}>Enter the net to price the zones</text>}

      {labels.map((s, i) => (
        <g key={i}>
          <line x1={s.x} y1="24" x2={s.x} y2="118" stroke={s.short ? 'var(--c-e6edf3)' : 'var(--c-8b949e)'} strokeWidth={s.short ? 1.5 : 1} strokeDasharray={s.short ? undefined : '3 3'} />
          <text x={s.x} y={s.y} fill={s.short ? 'var(--c-e6edf3)' : 'var(--c-8b949e)'} fontSize="11" fontWeight={s.short ? 700 : 400} textAnchor="middle" style={T}>
            {Math.round(s.strike * 100) / 100}{s.short ? ' S' : ' L'}
          </text>
        </g>
      ))}

      {bes.map((b, i) => (
        <text key={i} x={X(b)} y="66" fill="var(--c-a8b2be)" fontSize="10.5" stroke="var(--c-0d1117)" strokeWidth="3" paintOrder="stroke"
          textAnchor={i === 0 && bes.length > 1 ? 'end' : bes.length > 1 ? 'start' : 'middle'} style={T}>
          {bes.length > 1 ? (i === 0 ? `BE ${Math.round(b)} ` : ` BE ${Math.round(b)}`) : `BE ${Math.round(b)}`}
        </text>
      ))}

      {hasEM && (() => {
        // EM edges (Oct 2026): a line at each end of the expected move with its price,
        // so where the move is likely to stop reads straight off the map.
        const dp = em < 10 ? 1 : 0;
        const eLo = price - em, eHi = price + em;
        const xs = [{ v: eLo, x: X(eLo), side: -1 }, { v: eHi, x: X(eHi), side: 1 }];
        const clash = x => Math.abs(x - pxX) < pillW / 2 + 26;
        return (
          <g data-testid="em-edges">
            {xs.map(e => (
              <line key={'l' + e.side} x1={e.x} y1="24" x2={e.x} y2="140" stroke="var(--c-58a6ff)" strokeOpacity="0.75" strokeWidth="1.25" strokeDasharray="2 3" />
            ))}
            <rect x={X(eLo)} y="74" width={X(eHi) - X(eLo)} height="18" rx="9" fill="var(--c-58a6ff)" fillOpacity="0.16" stroke="var(--c-58a6ff)" strokeOpacity="0.5" />
            <text x={X(eLo) + 10} y="87" fill="var(--c-9ecbff)" fontSize="11" style={S}>{emLabel} ±{em.toFixed(dp)}</text>
            {xs.map(e => {
              const near = clash(e.x);
              return (
                <text key={'t' + e.side} data-testid={e.side < 0 ? 'em-low' : 'em-high'}
                  x={near ? e.x + e.side * 4 : e.x} y="143" fill="var(--c-9ecbff)" fontSize="10.5" fontWeight="600"
                  textAnchor={near ? (e.side < 0 ? 'end' : 'start') : 'middle'}
                  stroke="var(--c-0d1117)" strokeWidth="3" paintOrder="stroke" style={T}>
                  {e.v.toFixed(price < 1000 ? 1 : 0)}
                </text>
              );
            })}
          </g>
        );
      })()}

      {high > 0 && low > 0 && high >= low && (
        <g>
          <rect x={X(low)} y="100" width={Math.max(2, X(high) - X(low))} height="8" rx="4" fill="var(--c-6e7681)" />
          {vwap > 0 && inDom(vwap) && <line x1={X(vwap)} y1="96" x2={X(vwap)} y2="112" stroke="var(--c-d29922)" strokeWidth="2" />}
          <text x={Math.min(R - 4, X(high) + 8)} y="108" fill="var(--c-8b949e)" fontSize="10.5" textAnchor={X(high) + 120 > R ? 'end' : 'start'} style={S}>
            {X(high) + 120 > R ? '' : `today's range${vwap > 0 ? ' · VWAP' : ''}`}
          </text>
        </g>
      )}

      <line x1={pxX} y1="24" x2={pxX} y2="122" stroke="var(--c-ffffff)" strokeWidth="2" />
      <rect x={pxX - pillW / 2} y="120" width={pillW} height="18" rx="9" fill="var(--c-ffffff)" />
      <text x={pxX} y="133" fill="var(--c-on-accent)" fontSize="11.5" fontWeight="700" textAnchor="middle" style={T}>{Math.round(price)}</text>

      <line x1={L} y1="148" x2={R} y2="148" stroke="var(--c-30363d)" />
      {ticks.map(t => (
        <text key={t} x={X(t)} y="164" fill="var(--c-8b949e)" fontSize="10.5" textAnchor="middle" style={T}>{t}</text>
      ))}
    </svg>
  );
}

// Distance from price to the nearest short strike on each side, in units of the
// remaining expected move. Null on a side with no short strike.
function shortCushion(legs, price, em) {
  if (!(em > 0) || !(price > 0) || !Array.isArray(legs)) return null;
  const use = (legs.length === 4 && legs[0]?.label?.includes('VIX')) ? legs.slice(0, 2) : legs;
  const shorts = use.filter(l => /short|sell/i.test(l.label || '') && isFinite(l.strike)).map(l => l.strike);
  if (!shorts.length) return null;
  const below = shorts.filter(k => k <= price), above = shorts.filter(k => k > price);
  return {
    below: below.length ? (price - Math.max(...below)) / em : null,
    above: above.length ? (Math.min(...above) - price) / em : null,
  };
}

// Setup quality card: one weighted segment bar (segment width = criterion
// weight, fill = points earned) + the top point-losers sorted by cost, with
// the distance to the next grade. The full 9-row breakdown is collapsible.
function SetupQualityCard({ r, sBg, sClr }) {
  const [showDetail, setShowDetail] = useState(false);
  const crits = r.criteria || [];
  const score = r.setupScore || 0;
  // Grade thresholds: A+ 85, A 70, B 50 (matches engine grading)
  const nextUp = score >= 85 ? null
    : score >= 70 ? { pts: 85 - score, grade: 'A+' }
    : score >= 50 ? { pts: 70 - score, grade: 'A' }
    : { pts: 50 - score, grade: 'B' };
  const lost = crits
    .filter(c => (c.pts || 0) < (c.max || 0))
    .map(c => ({ ...c, lost: (c.max || 0) - (c.pts || 0) }))
    .sort((a, b) => b.lost - a.lost)
    .slice(0, 3);
  const fillColor = pct => pct >= 80 ? 'var(--c-3fb950)' : pct >= 50 ? 'var(--c-2f81f7)' : pct >= 30 ? 'var(--c-d29922)' : 'var(--c-f85149)';
  return (
    <div className="card">
      <div className="flex items-center justify-between mb-1">
        <span className="text-xs font-semibold text-white uppercase tracking-wider flex items-center">Setup quality<Info text="8 criteria scored out of 100: Compression (15), Move consumed (15), Tail risk / P(max loss) (10), Strategy fit (15), VWAP structure (15), VIX gap (10), ES overnight direction (10), Overnight range (5), Gamma distance (5). VWAP structure merges the former VWAP slope (10) and VWAP distance (5), which were scoring the same measurement twice. A+ = 85+, A = 70+, B = 50+, No setup = below 50. Segment width = criterion weight; fill = points earned." /></span>
        <div className="flex items-center gap-2">
          <span style={{background:sBg,color:sClr,padding:'3px 10px',borderRadius:20,fontSize:13,fontWeight:700}}>{r.setup}</span>
          <span className="mono" style={{background:sBg,color:sClr,padding:'3px 8px',borderRadius:6,fontSize:13,fontWeight:600}}>{score}/100</span>
        </div>
      </div>
      {nextUp && nextUp.pts > 0 && (
        <div style={{fontSize:12.5,color:'var(--c-a8b2be)',marginBottom:6}}>{nextUp.pts} pt{nextUp.pts !== 1 ? 's' : ''} to {nextUp.grade}</div>
      )}
      {crits.length > 0 && (
        <div style={{display:'flex',gap:1,height:12,borderRadius:4,overflow:'hidden',marginBottom:4}}>
          {crits.map((c, i) => {
            const pct = c.max > 0 ? Math.round((c.pts || 0) / c.max * 100) : 0;
            return (
              <div key={i} title={`${c.label}: ${c.pts}/${c.max}`} style={{flex:c.max || 1,background:'var(--c-21262d)'}}>
                <div style={{width:`${pct}%`,height:'100%',background:fillColor(pct),transition:'width 0.3s'}}/>
              </div>
            );
          })}
        </div>
      )}
      <div style={{fontSize:12,color:'var(--c-8b949e)',marginBottom:8}}>Segment width = weight · fill = points earned · hover for detail</div>
      {lost.length > 0 && (
        <div style={{borderTop:'1px solid var(--c-21262d)',paddingTop:6,marginBottom:2}}>
          <div style={{fontSize:12.5,color:'var(--c-a8b2be)',marginBottom:3}}>Costing you the most</div>
          {lost.map((c, i) => (
            <div key={i} className="flex items-center justify-between" style={{padding:'2px 0'}}>
              <span className="text-xs text-white">{c.label}</span>
              <span className="mono text-xs" style={{color: c.lost >= c.max / 2 ? 'var(--c-f85149)' : 'var(--c-d29922)'}}>−{c.lost}</span>
            </div>
          ))}
        </div>
      )}
      <div onClick={() => setShowDetail(s => !s)}
        style={{fontSize:12.5,color:'var(--c-58a6ff)',cursor:'pointer',userSelect:'none',marginTop:4}}>
        {showDetail ? 'Hide all criteria ▴' : 'Show all criteria ▾'}
      </div>
      {showDetail && (
        <div style={{marginTop:6}}>
          {crits.map((cr, i) => {
            const pct = cr.max > 0 ? Math.round((cr.pts || 0) / cr.max * 100) : 0;
            return (
              <div key={i} className="flex items-center gap-2 mb-1">
                <span className="text-xs text-white truncate" style={{flex:'0 0 160px'}}>{cr.label}</span>
                <div className="flex-1 h-1.5 rounded-full overflow-hidden" style={{background:'var(--c-21262d)'}}>
                  <div style={{width:`${pct}%`,height:'100%',background:fillColor(pct),borderRadius:4,transition:'width 0.3s'}}/>
                </div>
                <span className="text-xs text-white mono" style={{flex:'0 0 36px',textAlign:'right'}}>{cr.pts}/{cr.max}</span>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function PayoffDiagram({ payoff, currentPrice, mini, targets }) {
  if (!payoff || !payoff.points || payoff.points.length < 2) return null;
  const W = mini ? 280 : 460;
  const H = mini ? 140 : 220;
  const PAD = mini ? { top: 10, right: 12, bottom: 22, left: 48 } : { top: 14, right: 15, bottom: 28, left: 55 };
  const cW = W - PAD.left - PAD.right;
  const cH = H - PAD.top - PAD.bottom;
  const pts = payoff.points;
  const prices = pts.map(p => p.price);
  const pnls = pts.map(p => p.pnl);
  const minP = Math.min(...prices);
  const maxP = Math.max(...prices);
  const minPnl = Math.min(...pnls, 0);
  const tgts = (targets || []).filter(t => t && t.pnl > 0 && isFinite(t.pnl));
  const maxPnl = Math.max(...pnls, 0, ...tgts.map(t => t.pnl));
  const pnlRange = maxPnl - minPnl || 1;
  const x = p => PAD.left + (p - minP) / (maxP - minP) * cW;
  const y = pnl => PAD.top + cH - ((pnl - minPnl) / pnlRange) * cH;
  const zeroY = y(0);
  const fs = mini ? 9 : 11;

  // Build fill paths
  let linePath = '';
  pts.forEach((p, i) => {
    const px = x(p.price), py = y(p.pnl);
    linePath += (i === 0 ? 'M' : 'L') + px + ' ' + py + ' ';
  });

  let fillAbove = 'M' + x(pts[0].price) + ' ' + zeroY + ' ';
  let fillBelow = 'M' + x(pts[0].price) + ' ' + zeroY + ' ';
  pts.forEach(p => {
    const px = x(p.price), py = y(p.pnl);
    fillAbove += 'L' + px + ' ' + (p.pnl > 0 ? py : zeroY) + ' ';
    fillBelow += 'L' + px + ' ' + (p.pnl < 0 ? py : zeroY) + ' ';
  });
  fillAbove += 'L' + x(pts[pts.length-1].price) + ' ' + zeroY + ' Z';
  fillBelow += 'L' + x(pts[pts.length-1].price) + ' ' + zeroY + ' Z';

  // Price axis ticks
  const priceTicks = [];
  for (let i = 0; i <= 4; i++) {
    const p = minP + (maxP - minP) * (i / 4);
    priceTicks.push({ x: x(p), label: Math.round(p) });
  }

  return (
    <svg viewBox={'0 0 ' + W + ' ' + H} style={{width:'100%',height:'auto',overflow:'visible'}}>
      {/* Zero line */}
      <line x1={PAD.left} y1={zeroY} x2={W-PAD.right} y2={zeroY} stroke="var(--c-c9d1d9)" strokeWidth="0.5" strokeDasharray="3,3"/>
      {/* Fill areas */}
      <path d={fillAbove} fill="var(--c-3fb950)" fillOpacity="0.20" />
      <path d={fillBelow} fill="var(--c-f85149)" fillOpacity="0.15" />
      {/* P&L line */}
      <path d={linePath} fill="none" stroke="var(--c-e6edf3)" strokeWidth={mini ? 2 : 2.5} strokeLinejoin="round" />
      {/* Current price line */}
      {currentPrice > 0 && currentPrice >= minP && currentPrice <= maxP && (
        <>
          <line x1={x(currentPrice)} y1={PAD.top} x2={x(currentPrice)} y2={H-PAD.bottom} stroke="var(--c-2f81f7)" strokeWidth="1" strokeDasharray="3,2"/>
          <text x={x(currentPrice)} y={PAD.top-2} textAnchor="middle" fill="var(--c-58a6ff)" fontSize={fs} fontWeight="600">{Math.round(currentPrice)}</text>
        </>
      )}
      {/* Profit-target lines (ticket target, tastylive % of max) */}
      {tgts.map((t, i) => (
        <g key={'t' + i}>
          <line x1={PAD.left} x2={W-PAD.right} y1={y(t.pnl)} y2={y(t.pnl)} stroke={t.color || 'var(--c-3fb950)'} strokeWidth="1" strokeDasharray="6,3"/>
          <text x={W-PAD.right-2} y={y(t.pnl)-3} textAnchor="end" fill={t.color || 'var(--c-3fb950)'} fontSize={fs}>{t.label + ' $' + t.pnl.toFixed(0)}</text>
        </g>
      ))}
      {/* Breakevens */}
      {payoff.breakevens?.map((be, i) => be >= minP && be <= maxP && (
        <g key={i}>
          <circle cx={x(be)} cy={zeroY} r={mini ? 3 : 4} fill="var(--c-d29922)" />
          <text x={x(be)} y={zeroY+(mini?12:14)} textAnchor="middle" fill="var(--c-f0c040)" fontSize={fs} fontWeight="600">{be.toFixed(0)}</text>
        </g>
      ))}
      {/* Y-axis labels */}
      <text x={PAD.left-4} y={zeroY+4} textAnchor="end" fill="var(--c-c9d1d9)" fontSize={fs}>$0</text>
      {maxPnl > 0 && <text x={PAD.left-4} y={y(maxPnl)+4} textAnchor="end" fill="var(--c-c9d1d9)" fontSize={mini ? 8 : fs}>{'$' + maxPnl.toFixed(0)}</text>}
      {minPnl < 0 && <text x={PAD.left-4} y={y(minPnl)+4} textAnchor="end" fill="var(--c-c9d1d9)" fontSize={mini ? 8 : fs}>{'$' + minPnl.toFixed(0)}</text>}
      {/* X-axis price labels */}
      {priceTicks.map((t, i) => (
        <text key={i} x={t.x} y={H-(mini?5:5)} textAnchor="middle" fill="var(--c-c9d1d9)" fontSize={fs}>{t.label}</text>
      ))}
    </svg>
  );
}

// ProfitScale (the six % tiles) was replaced by ProfitTaker.jsx — Sep 2026.

function CreditTape({ value, low, high, max, isCredit, label }) {
  const safeMax = max || 1;
  const pct = (v) => Math.max(0, Math.min(100, (v / safeMax) * 100));
  const valuePct = pct(value);
  const lowPct = pct(low);
  const highPct = pct(high);

  let grade, gradeColor;
  if (value === 0) {
    grade = 'Enter value'; gradeColor = 'var(--c-a8b2be)';
  } else if (value >= low && value <= high) {
    grade = 'Fair value'; gradeColor = 'var(--c-3fb950)';
  } else if (isCredit && value > high) {
    grade = 'Rich \u2014 good fill'; gradeColor = 'var(--c-3fb950)';
  } else if (isCredit && value < low) {
    grade = 'Cheap \u2014 widen strikes?'; gradeColor = 'var(--c-f85149)';
  } else if (!isCredit && value < low) {
    grade = 'Cheap \u2014 good fill'; gradeColor = 'var(--c-3fb950)';
  } else if (!isCredit && value > high) {
    grade = 'Expensive'; gradeColor = 'var(--c-f85149)';
  } else {
    grade = ''; gradeColor = 'var(--c-a8b2be)';
  }

  return (
    <div style={{marginTop:6}}>
      <div style={{display:'flex',justifyContent:'space-between',alignItems:'center',marginBottom:4}}>
        <span style={{fontSize:12,color:'var(--c-a8b2be)'}}>{isCredit ? 'Credit received' : 'Debit paid'}</span>
        <span style={{fontSize:12,fontWeight:600,color:gradeColor}}>{grade}</span>
      </div>
      <div style={{position:'relative',height:14,borderRadius:7,overflow:'hidden',background:'var(--c-161b22)'}}>
        {isCredit ? (
          <div style={{position:'absolute',top:0,left:0,width:lowPct+'%',height:'100%',background:'var(--c-f85149)',opacity:0.25}} />
        ) : (
          <div style={{position:'absolute',top:0,left:highPct+'%',width:(100-highPct)+'%',height:'100%',background:'var(--c-f85149)',opacity:0.25}} />
        )}
        <div style={{position:'absolute',top:0,left:lowPct+'%',width:Math.max(2,(highPct-lowPct))+'%',height:'100%',background:'var(--c-3fb950)',opacity:0.35,borderRadius:2}} />
        {isCredit ? (
          <div style={{position:'absolute',top:0,left:highPct+'%',width:(100-highPct)+'%',height:'100%',background:'var(--c-3fb950)',opacity:0.15}} />
        ) : (
          <div style={{position:'absolute',top:0,left:0,width:lowPct+'%',height:'100%',background:'var(--c-3fb950)',opacity:0.15}} />
        )}
        <div style={{position:'absolute',top:0,left:lowPct+'%',width:2,height:'100%',background:'var(--c-3fb950)',opacity:0.7}} />
        <div style={{position:'absolute',top:0,left:highPct+'%',width:2,height:'100%',background:'var(--c-3fb950)',opacity:0.7}} />
        {value > 0 && (
          <div style={{position:'absolute',top:-1,left:`calc(${valuePct}% - 3px)`,width:6,height:16,borderRadius:3,background:'#fff',boxShadow:'0 0 6px rgba(0,0,0,0.6)'}} />
        )}
      </div>
      <div style={{position:'relative',height:16,marginTop:2}}>
        <span style={{position:'absolute',left:0,fontSize:11,color:'var(--c-8b949e)'}}>$0</span>
        <span style={{position:'absolute',left:lowPct+'%',transform:'translateX(-50%)',fontSize:11,color:'var(--c-3fb950)',fontWeight:600}}>${low.toFixed(2)}</span>
        <span style={{position:'absolute',left:highPct+'%',transform:'translateX(-50%)',fontSize:11,color:'var(--c-3fb950)',fontWeight:600}}>${high.toFixed(2)}</span>
        <span style={{position:'absolute',right:0,fontSize:11,color:'var(--c-8b949e)'}}>${safeMax.toFixed(1)}</span>
      </div>
    </div>
  );
}

function SpeedTape({ label, value, min, max, zones, display, sublabel }) {
  const range = max - min;
  const pct = Math.max(0, Math.min(100, ((value - min) / range) * 100));
  // Determine color at current position
  let markerColor = 'var(--c-a8b2be)';
  let cumPct = 0;
  for (const z of zones) {
    const zonePct = ((z.to - min) / range) * 100;
    if (pct <= zonePct) { markerColor = z.color; break; }
    markerColor = z.color;
  }

  return (
    <div>
      <div className="flex items-center justify-between mb-1">
        <span className="text-xs text-text-muted">{label}</span>
        <div className="flex items-center gap-2">
          <span className="text-xs mono font-bold" style={{color:markerColor}}>{display}</span>
          {sublabel && <span className="text-[12px] text-text-faint">{sublabel}</span>}
        </div>
      </div>
      <div style={{position:'relative',height:8,borderRadius:4,overflow:'hidden',background:'var(--c-21262d)'}}>
        {/* Zone gradient */}
        <div style={{display:'flex',height:'100%',width:'100%'}}>
          {zones.map((z, i) => {
            const prevTo = i === 0 ? min : zones[i-1].to;
            const w = ((z.to - prevTo) / range) * 100;
            return <div key={i} style={{width:w+'%',height:'100%',background:z.color,opacity:0.25}} />;
          })}
        </div>
        {/* Filled portion */}
        <div style={{position:'absolute',top:0,left:0,height:'100%',width:pct+'%',borderRadius:4,overflow:'hidden'}}>
          <div style={{display:'flex',height:'100%',width: (100/pct*100)+'%'}}>
            {zones.map((z, i) => {
              const prevTo = i === 0 ? min : zones[i-1].to;
              const w = ((z.to - prevTo) / range) * 100;
              return <div key={i} style={{width:w+'%',height:'100%',background:z.color,opacity:0.85}} />;
            })}
          </div>
        </div>
        {/* Marker */}
        <div style={{position:'absolute',top:-1,left:`calc(${pct}% - 1px)`,width:3,height:10,borderRadius:1,background:'#fff',boxShadow:'0 0 4px rgba(0,0,0,0.5)'}} />
      </div>
    </div>
  );
}

function Info({ text }) {
  const [show, setShow] = React.useState(false);
  const [pos, setPos] = React.useState({ top: 0, left: 0, flipDown: false });
  const ref = React.useRef(null);

  const updatePos = () => {
    if (ref.current) {
      const rect = ref.current.getBoundingClientRect();
      const flipDown = rect.top < 200;
      setPos({
        top: flipDown ? rect.bottom + 8 : rect.top - 8,
        left: Math.min(Math.max(rect.left, 160), window.innerWidth - 160),
        flipDown
      });
    }
  };

  return (
    <span ref={ref} style={{position:'relative',display:'inline-block',marginLeft:5}}>
      <span
        onClick={(e) => { e.stopPropagation(); setShow(!show); if (!show) updatePos(); }}
        onMouseEnter={() => { setShow(true); updatePos(); }}
        onMouseLeave={() => setShow(false)}
        style={{display:'inline-flex',alignItems:'center',justifyContent:'center',width:15,height:15,borderRadius:'50%',background:'var(--c-21262d)',color:'var(--c-a8b2be)',fontSize:11,fontWeight:700,cursor:'pointer',border:'1px solid var(--c-30363d)',lineHeight:1,userSelect:'none'}}>?</span>
      {show && ReactDOM.createPortal(
        <div style={{
          position:'fixed',
          top: pos.flipDown ? pos.top : 'auto',
          bottom: pos.flipDown ? 'auto' : (window.innerHeight - pos.top),
          left: pos.left,
          transform:'translateX(-50%)',
          width:300,padding:'12px 14px',
          background:'var(--c-1c2128)',border:'1px solid var(--c-444c56)',borderRadius:10,
          fontSize:12.5,color:'var(--c-e6edf3)',lineHeight:1.6,
          zIndex:9999,boxShadow:'0 8px 24px rgba(0,0,0,0.6)',whiteSpace:'normal',
          maxWidth:'calc(100vw - 32px)',pointerEvents:'none'
        }}>
          {text}
        </div>,
        document.body
      )}
    </span>
  );
}

// ── Collapsible input-column section ──
// Pure re-layout wrapper for the INPUT column: a sticky header row (title,
// completeness badge, action buttons) over exactly the JSX that used to sit
// flat in the column. Collapse state lives in the parent so it can persist per
// mode under localStorage 'ot_engine_sections'. `pinned` renders even while
// collapsed (the TWS position picker must never hide behind a collapsed card).
// The header is sticky within the input column's scroller: bg-bg-card masks the
// inputs scrolling underneath, zIndex 5 keeps it above them (Info tooltips are
// portaled to <body> at zIndex 9999, so they are unaffected).
function InputSection({ title, info, missing, collapsed, onToggle, onExpand, actions, pinned, children }) {
  return (
    <section className="mt-4 first:mt-0">
      <div onClick={onToggle}
        className="sticky top-0 bg-bg-card flex items-center justify-between gap-2 flex-wrap cursor-pointer select-none"
        style={{ zIndex: 5, padding: '5px 0 7px' }}>
        <div className="flex items-center min-w-0">
          <span aria-hidden="true" style={{ width: 13, display: 'inline-block', fontSize: 9, color: 'var(--c-a8b2be)', flex: 'none' }}>{collapsed ? '▸' : '▾'}</span>
          <span className="text-[12.5px] font-semibold uppercase tracking-wider text-text-faint flex items-center whitespace-nowrap">{title}{info && <Info text={info} />}</span>
          {missing != null && (missing === 0 ? (
            <span title="All required inputs entered" style={{ marginLeft: 8, fontSize: 10, fontWeight: 700, color: 'var(--c-3fb950)' }}>✓</span>
          ) : (
            <span onClick={e => { e.stopPropagation(); if (onExpand) onExpand(); }}
              title={missing + ' required input' + (missing === 1 ? '' : 's') + ' still blank — the decision banner reads incomplete until filled. Click to expand the section.'}
              style={{ marginLeft: 8, padding: '1px 7px', borderRadius: 9, fontSize: 10, fontWeight: 700, whiteSpace: 'nowrap',
                background: 'var(--c-1f1a0d)', color: 'var(--c-d29922)', border: '1px solid var(--c-9e6a03)', cursor: 'pointer' }}>
              {missing} missing
            </span>
          ))}
        </div>
        {actions && (
          <div className="flex items-center gap-2 flex-wrap justify-end" onClick={e => e.stopPropagation()}>{actions}</div>
        )}
      </div>
      {pinned}
      {!collapsed && children}
    </section>
  );
}

function SectionLabel({ children, white, info }) {
  return (
    <div className={`text-xs font-semibold uppercase tracking-wider mt-4 mb-2 first:mt-0 flex items-center ${white ? 'text-white' : 'text-[var(--c-c9d1d9)]'}`}>
      {children}
      {info && <Info text={info} />}
    </div>
  );
}

// `manual` = you typed this and auto-fill is leaving it alone (amber, with the
// feed's value shown alongside when the two disagree). `stale` = the last pull
// did not return this field at all, so what is on screen is older than the badge
// suggests (dim, dashed). `bad` still wins over both — it means the value is wrong.
function Inp({label,value,onChange,type,bad,manual,stale,feedVal,field}) {
  const border = bad ? 'border-[var(--c-f85149)]' : manual ? 'border-[var(--c-9e6a03)]' : 'border-[var(--c-30363d)]';
  const lblCls = bad ? 'text-[var(--c-f85149)]' : manual ? 'text-[var(--c-d29922)]' : 'text-[var(--c-c9d1d9)]';
  const differs = manual && feedVal !== undefined && String(feedVal) !== String(value == null ? '' : value);
  const tip = manual
    ? 'Manual — you typed this, so auto-fill left it alone.' + (differs ? ' The last pull said ' + feedVal + '.' : '')
    : stale ? 'The last auto-fill did not return this field, so this value is older than the badge above.' : undefined;
  return (<div><label className={`text-[12.5px] block mb-1 ${lblCls}`} title={tip}>
      {label}{manual ? ' ✎' : ''}
      {differs && <span className="text-[var(--c-9aa4b0)] font-normal"> feed {feedVal}</span>}
      {!manual && stale && <span className="text-[var(--c-9aa4b0)] font-normal"> · no feed</span>}
    </label>
    <input type={type||'number'} step="any" value={value||''} onChange={e=>onChange(e.target.value)} placeholder="—" title={tip} data-field={field}
      style={(!bad && !manual && stale) ? {borderStyle:'dashed'} : undefined}
      className={`w-full px-3 py-2 bg-[var(--c-0d1117)] border rounded-lg text-sm text-white mono outline-none focus:border-[var(--c-2f81f7)] ${border}`}/></div>);
}
function Sel({label,value,onChange,options}) {
  return (<div><label className="text-[12.5px] text-[var(--c-c9d1d9)] block mb-1">{label}</label>
    <select value={value} onChange={e=>onChange(e.target.value)}
      className="w-full px-3 py-2 bg-[var(--c-0d1117)] border border-[var(--c-30363d)] rounded-lg text-sm text-white outline-none focus:border-[var(--c-2f81f7)]">
      {options.map(o=>{ const v = typeof o === 'object' ? o.value : o, l = typeof o === 'object' ? o.label : o;
        return <option key={v} value={v}>{l}</option>; })}</select></div>);
}
// Inline pre-fill chip: the payoff engine computed this value and the sizing
// field is empty or disagrees. Click to copy it in — typed values are NEVER
// overwritten automatically. Win/Risk are sizing fields, outside the held/
// auto-fill contract, so filling one creates no hold.
// ── Live price strip (Nov 2026) ──
// Top of Sizing: what the last Fetch from TWS made of the combo — mid, spread, Win,
// Risk, POP and breakevens — when it was taken, and whether the boxes below hold it.
function LivePriceStrip({ on, px, now, stale, vals, fetching, canFetch, onFetch, onNet }) {
  const box = { margin: '0 0 10px', padding: '9px 11px', borderRadius: 8, border: '1px solid var(--c-1f3a5f)', background: 'var(--c-0d1726)', fontSize: 12.5, lineHeight: 1.5 };
  const btn = { padding: '4px 10px', borderRadius: 7, border: '1px solid var(--c-58a6ff)', background: 'transparent', color: 'var(--c-58a6ff)', fontWeight: 700, fontSize: 12, cursor: canFetch ? 'pointer' : 'default', opacity: canFetch && !fetching ? 1 : 0.55, whiteSpace: 'nowrap' };
  const go = <button data-testid="live-fetch" style={btn} disabled={!canFetch || fetching} onClick={onFetch}>{fetching ? 'Pricing…' : on ? '⚡ Refresh' : '⚡ Price from TWS'}</button>;
  if (!on || !now || !now.lp) {
    return (
      <div data-testid="live-strip-off" style={{ ...box, display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', border: '1px dashed var(--c-1f3a5f)' }}>
        {go}
        <span style={{ color: 'var(--c-a8b2be)' }}>{stale ? 'Strikes changed since the last price — refresh to price these ones.'
          : 'Fills Net (the combo mid), Win, Risk and POP from live TWS quotes — no Strategy Builder needed.'}</span>
      </div>
    );
  }
  const lp = now.lp, c = lp.combo;
  const credit = lp.net >= 0;
  const mid = Math.abs(c.mid);
  const t = new Date(px.asOf);
  const hhmm = isNaN(t) ? '' : t.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'America/New_York' }) + ' ET';
  const rt = px.dataType === 'realtime';
  const yoursNet = Math.abs(lp.net - (-c.mid)) >= 0.005;
  const kept = ['win', 'risk', 'pop'].filter(k => lp[k] != null && vals[k] !== '' && vals[k] != null && String(vals[k]) !== String(lp[k]));
  const LBL = { win: 'Win', risk: 'Risk', pop: 'POP' };
  const n = (k, v, col, tid) => (
    <span data-testid={tid} style={{ display: 'inline-flex', alignItems: 'baseline', gap: 5 }}>
      <span style={{ color: 'var(--c-8b949e)', fontSize: 11, letterSpacing: '0.05em', textTransform: 'uppercase' }}>{k}</span>
      <b className="mono" style={{ fontSize: 15, color: col || 'var(--c-e6edf3)' }}>{v}</b>
    </span>
  );
  return (
    <div data-testid="live-strip" style={box}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
        <span style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <b style={{ fontSize: 11.5, letterSpacing: '0.07em', color: 'var(--c-58a6ff)' }}>⚡ LIVE FROM TWS</b>
          <span style={{ fontSize: 11.5, color: rt ? 'var(--c-3fb950)' : 'var(--c-d29922)' }}>{px.label || px.dataType}{hhmm ? ` · ${hhmm}` : ''}</span>
          {!rt && <span style={{ fontSize: 11.5, color: 'var(--c-d29922)' }}>— not a live market; refresh in the session</span>}
        </span>
        {go}
      </div>
      <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', marginTop: 6, alignItems: 'baseline' }}>
        {n('mid', `${mid.toFixed(2)} ${c.mid <= 0 ? 'cr' : 'db'}`, c.mid <= 0 ? 'var(--c-3fb950)' : undefined, 'live-mid')}
        {/* As TWS shows the combo: the smaller price first (for a credit, what selling gets you at the bid). */}
        {n('bid / ask', [Math.abs(c.bid), Math.abs(c.ask)].sort((a, b) => a - b).map(x => x.toFixed(2)).join(' / '), undefined, 'live-ba')}
        {n('spread', c.spread.toFixed(2), c.spread > 0.25 * mid ? 'var(--c-d29922)' : undefined, 'live-spread')}
        {lp.exact && n('win', lp.win == null ? 'unlimited' : `+$${lp.win.toLocaleString()}`, 'var(--c-3fb950)', 'live-win')}
        {lp.exact && n('risk', lp.risk == null ? 'unlimited' : `−$${lp.risk.toLocaleString()}`, 'var(--c-f85149)', 'live-risk')}
        {lp.exact && n('pop', lp.pop == null ? '—' : `${lp.pop.toFixed(1)}%`, undefined, 'live-pop')}
        {lp.exact && lp.breakevens.length > 0 && n('breakeven', lp.breakevens.map(b => b.toFixed(1)).join(' · '), 'var(--c-a8b2be)', 'live-be')}
      </div>
      {Math.abs(c.mid) >= 0.005 && onNet && (() => {
        // Limit prices, best to worst for you: the mid, a quarter of the spread toward
        // the market (the usual prompt fill), and the natural (taking the market).
        const cr = c.mid < 0, m = Math.abs(c.mid), q = c.spread / 4;
        const opts = cr ? [['Mid', m], ['Mid − ¼ spread', m - q], ['Natural', Math.min(Math.abs(c.bid), Math.abs(c.ask))]]
          : [['Mid', m], ['Mid + ¼ spread', m + q], ['Natural', c.ask]];
        const cur = Math.abs(lp.net);
        return (
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 7, alignItems: 'center' }}>
            <span style={{ color: 'var(--c-8b949e)', fontSize: 11, letterSpacing: '0.05em', textTransform: 'uppercase', marginRight: 2 }}>your limit</span>
            {opts.map(([k, v]) => {
              const on2 = Math.abs(v - cur) < 0.005;
              return (
                <button key={k} data-testid={`live-limit-${k.split(' ')[0].toLowerCase()}`} onClick={() => onNet((cr ? v : -v).toFixed(2))}
                  style={{ padding: '3px 9px', borderRadius: 6, fontSize: 12, cursor: 'pointer', border: `1px solid ${on2 ? 'var(--c-58a6ff)' : 'var(--c-30363d)'}`,
                    background: on2 ? 'var(--c-0c2d6b)' : 'transparent', color: on2 ? 'var(--c-58a6ff)' : 'var(--c-a8b2be)', fontWeight: on2 ? 700 : 500 }}>
                  {k} <span className="mono">{v.toFixed(2)}</span>
                </button>
              );
            })}
            <span style={{ fontSize: 11.5, color: 'var(--c-8b949e)' }}>paying the natural costs {(c.spread / 2).toFixed(2)} a contract each way</span>
          </div>
        );
      })()}
      <div style={{ marginTop: 4, color: 'var(--c-9aa4b0)', fontSize: 12 }}>
        {Math.abs(c.mid) < 0.005 && <><b style={{ color: 'var(--c-d29922)' }}>The mid is 0.00 — the quotes look one-sided or stale, so nothing was filled.</b> </>}
        {yoursNet ? <>Priced at your {credit ? 'credit' : 'debit'} <b className="mono">{Math.abs(lp.net).toFixed(2)}</b>, not the mid. </>
          : <>Net is the mid — set your limit in the box and Win, Risk and POP follow it. </>}
        {kept.length > 0 && <>Kept as you typed: {kept.map(k => `${LBL[k]} ${vals[k]}`).join(', ')}. </>}
        {!lp.exact && <>{lp.why}. </>}
        {lp.exact && lp.why && <>{lp.why}. </>}
        POP uses each leg’s IV and the skew between them; TWS’s own figure can differ by a point or two.
      </div>
    </div>
  );
}

function PrefillChip({ payoffVal, fieldVal, onFill }) {
  if (payoffVal == null || !isFinite(payoffVal) || payoffVal <= 0) return null;
  const v = Math.round(payoffVal);
  const cur = parseFloat(fieldVal);
  if (isFinite(cur) && Math.abs(cur - v) < 0.5) return null; // already matches
  return (
    <button type="button" onClick={() => onFill(String(v))}
      title="Computed from the payoff at expiry. Click to fill — your typed value is never overwritten automatically."
      style={{marginTop:3,padding:'1px 7px',borderRadius:4,border:'1px solid color-mix(in srgb, var(--c-1f6feb) 33%, transparent)',background:'var(--c-0d1a2e)',color:'var(--c-58a6ff)',fontSize:12,fontWeight:600,cursor:'pointer'}}>
      ← {v} from payoff
    </button>
  );
}

function KV({label,value,cls}) {
  return (<div className="flex justify-between py-1 border-b border-[var(--c-21262d)] last:border-0">
    <span className="text-sm text-[var(--c-c9d1d9)]">{label}</span>
    <span className={`text-sm font-semibold mono ${cls||'text-white'}`}>{value}</span></div>);
}

// Earnings on the verdict line (Oct 2026): the ticket's own report in red when it
// falls inside the window that matters (a 0DTE's reaction day, a 45DTE's hold), grey
// when it is context (after the planned close, or one of an index's big names), and
// a plain "not checked" when the calendar could not be read for a single stock.
function EarningsBadge({ risk, cal, underlying }) {
  const u = String(underlying || '').toUpperCase();
  const pill = (bg, fg, text, tip, id) => (
    <span data-testid={id} title={tip}
      style={{ fontSize: 12, fontWeight: 700, padding: '2px 8px', borderRadius: 4, background: bg, color: fg, letterSpacing: '0.03em' }}>{text}</span>
  );
  if (!cal || cal.status === 'n/a') return null;
  if (cal.status === 'loading') return isSingleStock(u) ? pill('var(--c-1c2128)', 'var(--c-8b949e)', 'EARNINGS …', 'Checking the earnings calendar', 'earnings-badge') : null;
  const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const day = iso => `${+iso.slice(8, 10)} ${MON[+iso.slice(5, 7) - 1]}`;
  const when = e => `${e.estimated ? '~' : ''}${day(e.date)}${e.time === 'bmo' ? ' BMO' : e.time === 'amc' ? ' AMC' : ''}`;
  const evs = (risk && risk.events) || [];
  const mine = evs.filter(e => e.symbol === u);
  const tip = [...((risk && risk.warnings) || []), ...((risk && risk.notices) || [])].join('\n\n');
  if (mine.length) {
    const hot = risk.warnings.some(w => w.startsWith(u));
    return pill(hot ? 'var(--c-3d1214)' : 'var(--c-1c2128)', hot ? 'var(--c-ff7b72)' : 'var(--c-a8b2be)', `EARNINGS ${when(mine[0])}`, tip, 'earnings-badge');
  }
  if (cal.status === 'unavailable' && isSingleStock(u)) return pill('var(--c-1c2128)', 'var(--c-d29922)', 'EARNINGS NOT CHECKED', tip || cal.error || '', 'earnings-badge');
  const others = evs.filter(e => e.symbol !== u);
  if (others.length) {
    const hot = risk.warnings.length > 0;
    const names = [...new Set(others.map(e => e.symbol))];
    return pill(hot ? 'var(--c-3d1214)' : 'var(--c-1c2128)', hot ? 'var(--c-ff7b72)' : 'var(--c-a8b2be)',
      `${names.slice(0, 3).join(' · ')}${names.length > 3 ? ` +${names.length - 3}` : ''} EARNINGS`, tip, 'earnings-badge');
  }
  if (isSingleStock(u) && cal.status === 'ok') return pill('var(--c-0d2818)', 'var(--c-3fb950)', 'NO EARNINGS IN WINDOW', 'Checked against the Nasdaq earnings calendar', 'earnings-badge');
  return null;
}
