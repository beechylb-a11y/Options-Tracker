import React from 'react';
import { EDGE_SETUP_WEIGHT, EDGE_SIZING, SIZING_VARIANTS } from '../engine/edgeScore';

// ── The edge wheel (Dec 2026) ── the batting dial's shape for the edge score.
// A 240° dial on 0–100: the thick outer ring is the setup score with its pass floor
// ticked, one thin ring per sizing part in its own colour, the edge number in the
// centre. Unpriced, only the setup ring is drawn and the centre reads SETUP.

export const SETUP_COLOUR = '#86efac';
export const PART_COLOURS = { ev: '#a9cdff', kelly: '#cdb8ff', sharpe: '#f5bfdc', vol: '#7fded6', pop: '#ece0bd' };
export const PART_NAMES = { ev: 'EV per risk', kelly: 'Kelly size', sharpe: 'Sharpe', vol: 'Volatility', pop: 'Win chance margin' };
export const PART_ORDER = ['ev', 'kelly', 'sharpe', 'vol', 'pop'];

const SWEEP = 240;
const ang = v => (Math.max(0, Math.min(100, v)) / 100) * SWEEP;
function pt(cx, cy, r, a) { const t = ((210 - a) * Math.PI) / 180; return [cx + r * Math.cos(t), cy - r * Math.sin(t)]; }
function arc(cx, cy, r, v0, v1) {
  const a0 = ang(v0), a1 = ang(v1);
  const [x0, y0] = pt(cx, cy, r, a0), [x1, y1] = pt(cx, cy, r, a1);
  return `M${x0.toFixed(1)},${y0.toFixed(1)} A${r},${r} 0 ${a1 - a0 > 180 ? 1 : 0} 1 ${x1.toFixed(1)},${y1.toFixed(1)}`;
}

/** The rings to draw, outermost first: setup, then the sizing parts in use. */
export function dialRings(parts, setupScore) {
  const keys = SIZING_VARIANTS[EDGE_SIZING] || SIZING_VARIANTS.all;
  const w = (1 - EDGE_SETUP_WEIGHT) / keys.length;
  const setup = Math.round(Number(parts ? parts.setup : setupScore) || 0);
  const rings = [{ key: 'setup', name: 'Setup quality', score: setup, weight: EDGE_SETUP_WEIGHT, colour: SETUP_COLOUR }];
  if (parts) for (const k of PART_ORDER.filter(x => keys.includes(x))) {
    rings.push({ key: k, name: PART_NAMES[k], score: Math.round(Number(parts[k]) || 0), weight: w, colour: PART_COLOURS[k] });
  }
  return rings.map(x => ({ ...x, points: Math.round(x.score * x.weight * 10) / 10 }));
}

export default function EdgeDial({ parts, setupScore, edge, floor, size = 150, legend = true }) {
  const rings = dialRings(parts, setupScore);
  const priced = !!parts;
  const W = 200, cx = 100, cy = 100, track = 'rgba(255,255,255,0.14)';
  const centre = Math.round(Number(priced ? edge : rings[0].score) || 0);
  const [f0x, f0y] = pt(cx, cy, 76, ang(floor)), [f1x, f1y] = pt(cx, cy, 97, ang(floor));
  let r = 86;
  const label = `${priced ? 'Edge' : 'Setup'} ${centre}. ` + rings.map(x => `${x.name} ${x.score}`).join(', ') + `. Pass floor ${floor} on setup.`;
  return (
    <div data-testid="edge-dial" style={{ display: 'flex', alignItems: 'center', gap: 14, flex: 'none' }}>
      <svg role="img" aria-label={label} viewBox={`0 0 ${W} 156`} width={size} style={{ display: 'block', flex: 'none' }}>
        {[[0, Math.min(50, floor), '#ffb3ab'], [Math.min(50, floor), floor, '#ffd479'], [floor, 100, SETUP_COLOUR]].map(([a, b, c]) => (
          b > a ? <path key={a} d={arc(cx, cy, 96, a, b)} stroke={c} strokeOpacity="0.9" strokeWidth="3" fill="none" /> : null))}
        {rings.map((x, i) => {
          const w = i === 0 ? 11 : 6;
          const rr = r; r -= i === 0 ? 13 : 9;
          return (
            <g key={x.key} data-ring={x.key}>
              <path d={arc(cx, cy, rr, 0, 100)} stroke={track} strokeWidth={w} fill="none" strokeLinecap="round" />
              {x.score > 0 && <path d={arc(cx, cy, rr, 0, x.score)} stroke={x.colour} strokeWidth={w} fill="none" strokeLinecap="round">
                <title>{`${x.name}: ${x.score} × ${Math.round(x.weight * 100)}% = ${x.points.toFixed(1)}`}</title></path>}
            </g>
          );
        })}
        <line x1={f0x} y1={f0y} x2={f1x} y2={f1y} stroke="#fff" strokeWidth="2.5" />
        <text x={cx} y={cy + 12} textAnchor="middle" fontSize="34" fontWeight="600" fill="#fff" style={{ fontVariantNumeric: 'tabular-nums' }}
          data-testid="edge-dial-number">{centre}</text>
        <text x={cx} y={cy + 28} textAnchor="middle" fontSize="10.5" letterSpacing="1" fill="rgba(255,255,255,0.85)">{priced ? 'EDGE' : 'SETUP'}</text>
      </svg>
      {legend && (
        <div data-testid="edge-dial-legend" style={{ display: 'grid', gridTemplateColumns: 'auto auto auto', columnGap: 10, rowGap: 3, alignItems: 'center', fontSize: 12.5, lineHeight: 1.3 }}>
          {rings.map(x => (
            <React.Fragment key={x.key}>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, whiteSpace: 'nowrap', fontWeight: x.key === 'setup' ? 600 : 400 }}>
                <span aria-hidden="true" style={{ width: 9, height: 9, borderRadius: '50%', background: x.colour, flex: 'none' }} />{x.name}</span>
              <span className="num" style={{ textAlign: 'right', fontWeight: 600 }}>{x.score}</span>
              <span className="num" style={{ textAlign: 'right', color: 'rgba(255,255,255,0.8)', whiteSpace: 'nowrap' }}>× {Math.round(x.weight * 100)}% = {x.points.toFixed(1)}</span>
            </React.Fragment>
          ))}
          {!priced && <span style={{ gridColumn: '1 / -1', color: 'rgba(255,255,255,0.8)' }}>Sizing rings appear once the ticket is priced.</span>}
        </div>
      )}
    </div>
  );
}
