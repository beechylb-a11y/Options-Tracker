import React from 'react';
import { PART_COLOURS, SETUP_COLOUR } from './EdgeDial';
import { EDGE_SETUP_WEIGHT, EDGE_SIZING, SIZING_VARIANTS, sizingOf } from '../engine/edgeScore';

// ── How the edge is made (Dec 2026) ──
//
// The banner's verdict comes from two gates, and the edge number is neither of them:
//   gate 1  the setup score against its floor (75 on 0DTE, 50 on 45DTE)  → "Pass on this one"
//   gate 2  EV after commission against zero                              → "Pass at this price"
//   then    the edge number: setup blended with the five sizing parts, for ranking only.
// This card shows the three in that order with the figures behind each, so a pass can
// be read off the screen: which gate stopped it, and by how much.

const INK3 = 'rgba(255,255,255,0.8)';
const GOOD = 'var(--c-3fb950)', WARN = 'var(--c-d29922)', BAD = 'var(--c-f85149)', PASS = 'var(--c-e3833c)', BLUE = 'var(--c-58a6ff)';
const WELL = { borderRadius: 18, padding: '14px 15px', background: 'rgba(0,0,0,0.14)', display: 'flex', flexDirection: 'column', gap: 8, minWidth: 0 };

export const PART_LABELS = { ev: 'EV per risk', kelly: 'Kelly size', sharpe: 'Sharpe', vol: 'Volatility', pop: 'Win chance margin' };
export const ratingOf = s => (s >= 75 ? 'Strong' : s >= 55 ? 'Decent' : s >= 35 ? 'Marginal' : 'Weak');
const money = v => `${v < 0 ? '−' : '+'}$${Math.abs(Math.round(v)).toLocaleString('en-US')}`;

/** The price line under gate 2: the fill at which EV crosses zero, from the ticket's own break-even solve. */
export function priceLine(breakeven, net) {
  if (!breakeven || !breakeven.status) return null;
  if (breakeven.status === 'needPop') return 'Enter a win chance to see the price it pays at.';
  if (breakeven.status === 'any') return 'Pays at any fill in the structure’s range.';
  if (breakeven.status === 'none') return 'No fill makes this pay at the win chance entered.';
  const be = Number(breakeven.net);
  if (!Number.isFinite(be)) return null;
  const now = Number(net);
  const have = Number.isFinite(now) && now !== 0 ? `${now < 0 ? 'Debit' : 'Credit'} on the ticket ${Math.abs(now).toFixed(2)}. ` : '';
  return be < 0 ? `${have}Pays up to a ${Math.abs(be).toFixed(2)} debit.` : `${have}Pays from a ${be.toFixed(2)} credit.`;
}

/** Everything the card draws, as plain data (tested without rendering). */
export function edgeBuildModel({ setupScore, floor, criteria, ev, evBasis, parts, edge, missing }) {
  const setup = Math.round(Number(setupScore) || 0);
  const g1 = { score: setup, floor, cleared: setup >= floor,
    criteria: (criteria || []).filter(c => c && c.max > 0).map(c => ({ label: c.label, pts: c.pts, max: c.max, share: Math.max(0, Math.min(1, c.pts / c.max)) })) };
  const b = evBasis || {};
  const risk = Number(b.maxLoss) || 0;
  const evN = Number(ev);
  const g2 = missing || !Number.isFinite(evN) ? { waiting: true }
    : { ev: evN, cleared: evN > 0, perRisk: risk > 0 ? evN / risk : null,
        winP: Number.isFinite(Number(b.winP)) ? Number(b.winP) : null,
        avgWin: Number(b.avgWin) || null, avgLoss: Number(b.avgLoss) || null,
        commission: Number(b.commission) || 0, measured: b.mode === 'measured' };
  const keys = SIZING_VARIANTS[EDGE_SIZING] || SIZING_VARIANTS.all;
  const order = ['ev', 'kelly', 'sharpe', 'vol', 'pop'].filter(k => keys.includes(k));
  const num = !parts ? { waiting: true }
    : { edge: Math.round(Number(edge) || 0), setup: Math.round(parts.setup), sizing: Math.round(sizingOf(parts)),
        wSetup: Math.round(EDGE_SETUP_WEIGHT * 100), wSizing: Math.round((1 - EDGE_SETUP_WEIGHT) * 100),
        setupPoints: Math.round(parts.setup * EDGE_SETUP_WEIGHT * 10) / 10,
        wPart: Math.round(((1 - EDGE_SETUP_WEIGHT) / keys.length) * 100),
        parts: order.map(k => ({ key: k, label: PART_LABELS[k], score: Math.round(Number(parts[k]) || 0), rating: ratingOf(Number(parts[k]) || 0),
          points: Math.round((Number(parts[k]) || 0) * ((1 - EDGE_SETUP_WEIGHT) / keys.length) * 10) / 10 })) };
  return { g1, g2, num };
}

function Chip({ ok, text, testid }) {
  const c = ok ? GOOD : PASS;
  return <span data-testid={testid} data-ok={ok ? '1' : '0'} style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12, fontWeight: 600, padding: '2px 9px',
    borderRadius: 999, color: c, background: `color-mix(in srgb, ${c} 18%, transparent)`, whiteSpace: 'nowrap' }}>
    <svg aria-hidden="true" width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      {ok ? <path d="M2.5 6.5l2.5 2.5 4.5-5.5" /> : <path d="M3 3l6 6M9 3l-6 6" />}</svg>{text}</span>;
}

function Head({ tag, title, chip, value, unit, color }) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
        <span style={{ fontSize: 11.5, fontWeight: 600, letterSpacing: '0.06em', color: INK3, whiteSpace: 'nowrap' }}>{tag}</span>
        {chip}
      </div>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 10 }}>
        <span style={{ fontSize: 15.5, fontWeight: 600, minWidth: 0 }}>{title}</span>
        <span style={{ display: 'flex', alignItems: 'baseline', gap: 5, flex: 'none' }}>
          <span className="num" style={{ fontSize: 30, fontWeight: 600, lineHeight: 1, color: color || '#fff' }}>{value}</span>
          {unit && <span style={{ fontSize: 12, color: INK3, whiteSpace: 'nowrap' }}>{unit}</span>}
        </span>
      </div>
    </div>
  );
}

/** A coloured track with the gate marked on it and a white needle at the value. */
function GateBar({ stops, at, gateAt, gateLabel, left, right }) {
  return (
    <div style={{ position: 'relative', height: 12, borderRadius: 6, background: stops, margin: '2px 0 18px' }}>
      <div style={{ position: 'absolute', left: `${Math.max(1, Math.min(99, at))}%`, top: -4, width: 4, height: 20, marginLeft: -2, borderRadius: 2, background: '#fff', boxShadow: '0 0 0 2px rgba(0,0,0,0.45)' }} />
      <span style={{ position: 'absolute', left: `${gateAt}%`, top: 15, transform: 'translateX(-50%)', fontSize: 11.5, whiteSpace: 'nowrap' }}>{gateLabel}</span>
      <span style={{ position: 'absolute', left: 0, top: 15, fontSize: 11.5, color: INK3 }}>{left}</span>
      <span style={{ position: 'absolute', right: 0, top: 15, fontSize: 11.5, color: INK3 }}>{right}</span>
    </div>
  );
}

function Row({ label, sub, share, color, right }) {
  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1.7fr) minmax(36px, 1fr) auto', gap: 8, alignItems: 'center', fontSize: 12.5 }}>
      <div style={{ lineHeight: 1.3, overflowWrap: 'anywhere' }}>{label}{sub ? <span style={{ color: INK3 }}> · {sub}</span> : null}</div>
      <div style={{ height: 7, borderRadius: 4, background: 'rgba(0,0,0,0.25)' }}>
        <div style={{ height: 7, width: `${Math.round(share * 100)}%`, borderRadius: 4, background: color }} /></div>
      <div className="num" style={{ textAlign: 'right', whiteSpace: 'nowrap', minWidth: 46 }}>{right}</div>
    </div>
  );
}

function Fact({ label, value }) {
  return (
    <div style={{ padding: '7px 9px', borderRadius: 10, background: 'rgba(0,0,0,0.18)', minWidth: 0 }}>
      <div style={{ fontSize: 11.5, color: INK3, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{label}</div>
      <div className="num" style={{ fontSize: 14.5, fontWeight: 600 }}>{value}</div>
    </div>
  );
}

export default function EdgeBuild({ setupScore, floor, criteria, ev, evBasis, breakeven, net, parts, edge, missing, Card = 'section' }) {
  const m = edgeBuildModel({ setupScore, floor, criteria, ev, evBasis, parts, edge, missing });
  const { g1, g2, num } = m;
  const critCol = s => (s >= 0.75 ? GOOD : s >= 0.5 ? WARN : BAD);
  const line = g2.waiting ? null : priceLine(breakeven, net);
  const floorPct = g1.floor;
  return (
    <Card data-testid="edge-build" className="card vis-eng-card" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <div style={{ fontSize: 16, fontWeight: 600 }}>How the edge is made</div>

      <div data-testid="edge-gate-setup" style={WELL}>
        <Head tag="GATE 1 · THE SETUP" title="Setup quality" value={g1.score} unit="/ 100" color={g1.cleared ? GOOD : PASS}
          chip={<Chip testid="edge-gate-setup-chip" ok={g1.cleared} text={g1.cleared ? 'Cleared' : `Under ${g1.floor}`} />} />
        <GateBar at={g1.score} gateAt={floorPct} gateLabel={`${g1.floor} floor`} left="pass" right="go on"
          stops={`linear-gradient(90deg, ${BAD} 0 ${Math.min(50, floorPct)}%, ${WARN} ${Math.min(50, floorPct)}% ${floorPct}%, ${GOOD} ${floorPct}% 100%)`} />
        {g1.criteria.map(c => <Row key={c.label} label={c.label} share={c.share} color={critCol(c.share)}
          right={<><b>{c.pts}</b><span style={{ color: INK3 }}> / {c.max}</span></>} />)}
      </div>

      <div data-testid="edge-gate-price" style={WELL}>
        {g2.waiting ? (
          <Head tag="GATE 2 · THE PRICE" title="Expected value" value="—"
            chip={<span style={{ fontSize: 12, color: WARN }}>needs win, risk and win chance</span>} />
        ) : <>
          <Head tag="GATE 2 · THE PRICE" title="Expected value" value={money(g2.ev)} unit="/ contract" color={g2.cleared ? GOOD : PASS}
            chip={<Chip testid="edge-gate-price-chip" ok={g2.cleared} text={g2.cleared ? 'Cleared' : 'Pass at this price'} />} />
          <GateBar at={50 + Math.max(-48, Math.min(48, ((g2.perRisk ?? (g2.ev > 0 ? 0.05 : -0.05)) / 0.16) * 50))} gateAt={50} gateLabel="$0" left="pass" right="go on"
            stops={`linear-gradient(90deg, ${BAD} 0 50%, ${GOOD} 50% 100%)`} />
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: 6 }}>
            <Fact label={g2.winP != null ? `Wins ${Math.round(g2.winP * 100)}%` : 'Average win'} value={g2.avgWin ? money(g2.avgWin) : '—'} />
            <Fact label={g2.winP != null ? `Loses ${Math.round((1 - g2.winP) * 100)}%` : 'Average loss'} value={g2.avgLoss ? money(-g2.avgLoss) : '—'} />
            <Fact label="Commission" value={g2.commission ? money(-g2.commission) : (g2.measured ? 'in history' : '$0')} />
          </div>
          {line && <div data-testid="edge-price-line" style={{ fontSize: 12.5, lineHeight: 1.45 }}>{line}</div>}
        </>}
      </div>

      <div data-testid="edge-number" style={WELL}>
        {num.waiting ? (
          <Head tag="THEN · RANKING ONLY" title="Edge number" value="—"
            chip={<span style={{ fontSize: 12, color: WARN }}>setup only until the ticket is priced</span>} />
        ) : <>
          <Head tag="THEN · RANKING ONLY" title="Edge number" value={num.edge} unit="edge" />
          <div style={{ fontSize: 12, color: INK3 }}>score × weight = points, adding to the edge</div>
          <Row label="Setup quality" sub={null} share={num.setup / 100} color={SETUP_COLOUR}
            right={<><b>{num.setup}</b><span style={{ color: INK3 }}> × {num.wSetup}% = </span><b>{num.setupPoints.toFixed(1)}</b></>} />
          {num.parts.map(p => <Row key={p.key} label={p.label} sub={p.rating} share={p.score / 100} color={PART_COLOURS[p.key] || BLUE}
            right={<><b>{p.score}</b><span style={{ color: INK3 }}> × {num.wPart}% = </span><b>{p.points.toFixed(1)}</b></>} />)}
          <div className="num" data-testid="edge-total" style={{ display: 'flex', justifyContent: 'space-between', fontSize: 13.5, fontWeight: 600, paddingTop: 6, borderTop: '1px solid rgba(255,255,255,0.25)' }}>
            <span>Edge</span><span>{num.edge}</span></div>
          <div style={{ fontSize: 12, color: INK3, lineHeight: 1.4 }}>Does not change the verdict. It ranks this structure against the others.</div>
        </>}
      </div>
    </Card>
  );
}
