// ── 45DTE credit spreads and iron condors: which short delta and which wing width (Dec 2026) ──
//
// The engine places a credit spread's short strike half an expected move out and its long
// 0.8 out, and a condor's shorts 0.8 out with wings a fifth of the move wide. tastylive
// places shorts by delta (16 to 30) and asks for a credit of about a third of the width.
// The score study (tools/theta-45dte-score.mjs) could not tell the two apart: it only ran
// the engine's own strikes. This runs the grid on the same quotes.
//
// Every symbol and day, at the listed expiry nearest 45 DTE:
//   kind   put credit spread · call credit spread · iron condor (both)
//   delta  short strike at 16, 20 or 30 delta (Black-76 on the strike's own implied vol)
//   wing   long strike 0.2, 0.33, 0.5 or 1.0 of the expected move further out
// opened at the 15:45 quotes and marked every later day: out at 50% of the credit or at
// 21 DTE, filled at the touch and at mid, with and without the 100%-of-credit stop.
//
//   node --import ./bridge/autotrack/hook.mjs tools/theta-45dte-strikes.mjs --data data/thetadata --out <dir>
//
// Writes strikes.csv. tools/analysis/score45/strikes.py reads it (with the score study's days.csv
// for IV rank and realised vol).

import fs from 'node:fs';
import path from 'node:path';
import { loadDay, forwardOf, impliedVol, volOf, SYMBOLS } from './theta-45dte-score.mjs';
import { dteBetween } from '../client/src/utils/expiries.js';

export const DELTAS = [0.16, 0.20, 0.30];
export const WINGS = [0.2, 0.33, 0.5, 1.0];
const COMMISSION = 0.65;

const N = x => 0.5 * (1 + erf(x / Math.SQRT2));
function erf(x) {
  const s = x < 0 ? -1 : 1, z = Math.abs(x), t = 1 / (1 + 0.3275911 * z);
  return s * (1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-z * z));
}
const mid = q => (q[0] + q[1]) / 2;

/** |delta| of every out-of-the-money strike of one side, from its own implied vol. */
export function deltasOf(ex, F, T, right) {
  const out = [];
  const side = right === 'C' ? ex.calls : ex.puts;
  for (const [k, q] of side) {
    if (right === 'C' ? k <= F : k >= F) continue;
    if (!(q[0] > 0)) continue;                          // no bid: not a strike to be short
    const v = impliedVol(mid(q), F, k, T, right);
    if (!(v > 0)) continue;
    const d1 = Math.log(F / k) / (v * Math.sqrt(T)) + v * Math.sqrt(T) / 2;
    out.push({ k, delta: right === 'C' ? N(d1) : 1 - N(d1) });
  }
  return out.sort((a, b) => a.k - b.k);
}
const nearest = (xs, f) => xs.reduce((b, x) => (b == null || f(x) < f(b) ? x : b), null);

/** One side: short at the delta, long `wing` further out on a listed strike. null when it cannot be built. */
export function buildSide(ex, F, T, right, delta, wingPts) {
  const ds = deltasOf(ex, F, T, right);
  if (!ds.length) return null;
  const s = nearest(ds, x => Math.abs(x.delta - delta));
  if (Math.abs(s.delta - delta) > 0.04) return null;
  const side = right === 'C' ? ex.calls : ex.puts;
  const want = right === 'C' ? s.k + wingPts : s.k - wingPts;
  const further = [...side.keys()].filter(k => (right === 'C' ? k > s.k : k < s.k));
  if (!further.length) return null;
  const l = nearest(further, k => Math.abs(k - want));
  return { legs: [{ strike: s.k, right, qty: -1 }, { strike: l, right, qty: 1 }], shortK: s.k, shortDelta: s.delta, width: Math.abs(l - s.k) };
}

/** Price legs on one expiry's quotes: { open, mark, spread } per share (open + credit; mark = value held). */
export function price(ex, legs) {
  let open = 0, mark = 0, spread = 0;
  for (const l of legs) {
    const q = (l.right === 'C' ? ex.calls : ex.puts).get(l.strike);
    if (!q) return null;
    open += l.qty > 0 ? -l.qty * q[1] : -l.qty * q[0];
    mark += l.qty * mid(q);
    spread += Math.abs(l.qty) * (q[1] - q[0]);
  }
  return { open, mark, spread };
}

function args() {
  const a = process.argv.slice(2), o = { data: 'data/thetadata', out: null, symbols: Object.keys(SYMBOLS) };
  for (let i = 0; i < a.length; i++) {
    if (a[i] === '--data') o.data = a[++i]; else if (a[i] === '--out') o.out = a[++i]; else if (a[i] === '--symbols') o.symbols = a[++i].split(',');
  }
  return o;
}
const COLS = ['date', 'symbol', 'kind', 'delta', 'wing', 'dte', 'price', 'iv', 'em', 'shortPut', 'shortCall', 'width', 'creditMid', 'creditNat', 'cw', 'risk', 'spreadPct',
  'exit', 'days', 'rNat', 'rMid', 'exitNoStop', 'daysNoStop', 'rNatNoStop', 'rMidNoStop'];
const r4 = x => (x == null || !Number.isFinite(x) ? '' : String(Math.round(x * 10000) / 10000));

function main() {
  const o = args();
  const out = o.out || path.join(o.data, 'results', `strikes45-${new Date().toISOString().slice(0, 10)}`);
  fs.mkdirSync(out, { recursive: true });
  const lines = [COLS.join(',')];
  let n = 0, unbuilt = 0;
  for (const sym of o.symbols) {
    const files = fs.readdirSync(path.join(o.data, '45dte', sym)).filter(x => x.endsWith('.csv.gz')).sort();
    let open = [];
    const t0 = Date.now();
    for (const f of files) {
      const iso = f.slice(0, 10), today = iso.replace(/-/g, '');
      const chain = loadDay(o.data, sym, iso);
      if (!chain || !chain.stamp) continue;
      // Mark what is open.
      const still = [];
      for (const t of open) {
        const ex = chain.expiries.get(t.expiry);
        const dte = dteBetween(today, t.expiry);
        const p = ex ? price(ex, t.legs) : null;
        if (p) {
          const pnlMid = t.cMid + p.mark;
          for (const v of t.variants) {
            if (v.done) continue;
            const reason = pnlMid >= 0.5 * t.cMid ? 'target' : v.stop && pnlMid <= -t.cMid ? 'stop' : dte <= 21 ? 'time' : null;
            if (!reason) continue;
            v.done = true; v.exit = reason; v.days = t.dte - dte;
            v.rNat = ((t.cNat + p.mark - p.spread / 2) * 100 - t.comm) / t.risk;
            v.rMid = (pnlMid * 100 - t.comm) / t.risk;
          }
        }
        if (t.variants.every(v => v.done)) {
          const [a, b] = t.variants;
          lines.push([...t.head, a.exit, a.days, r4(a.rNat), r4(a.rMid), b.exit, b.days, r4(b.rNat), r4(b.rMid)].join(','));
          n++;
        } else if (dte > 0) still.push(t);              // at expiry with no exit (quotes missing): dropped
      }
      open = still;

      const v = volOf(chain, today);
      if (!(v.price > 0) || !(v.iv > 0) || !v.e45) continue;
      const ex = chain.expiries.get(v.e45), dte = dteBetween(today, v.e45), T = dte / 365;
      if (dte < 30 || dte > 60) continue;
      const F = forwardOf(ex);
      if (!(F > 0)) continue;
      const em = v.price * (v.iv / 100) * Math.sqrt(T);
      for (const delta of DELTAS) for (const wing of WINGS) {
        const put = buildSide(ex, F, T, 'P', delta, wing * em), call = buildSide(ex, F, T, 'C', delta, wing * em);
        for (const [kind, sides] of [['put', [put]], ['call', [call]], ['condor', [put, call]]]) {
          if (sides.some(s => !s)) { unbuilt++; continue; }
          const legs = sides.flatMap(s => s.legs);
          const p = price(ex, legs);
          if (!p) { unbuilt++; continue; }
          const width = Math.max(...sides.map(s => s.width));
          const cMid = -p.mark, cNat = p.open;
          const risk = (width - cNat) * 100;
          if (!(cMid > 0.02) || !(cNat > 0) || !(risk > 0)) { unbuilt++; continue; }
          const comm = COMMISSION * legs.length * 2;
          open.push({ expiry: v.e45, legs, dte, cMid, cNat, risk, comm,
            variants: [{ stop: true, done: false }, { stop: false, done: false }],
            head: [iso, sym, kind, delta, wing, dte, r4(v.price), r4(v.iv), r4(em), put && kind !== 'call' ? put.shortK : '', call && kind !== 'put' ? call.shortK : '',
              r4(width), r4(cMid), r4(cNat), r4(cMid / width), r4(risk), r4(p.spread * 100 / risk * 100)] });
        }
      }
    }
    console.log(`${sym}: ${files.length} files, ${((Date.now() - t0) / 1000).toFixed(0)} s, ${n} trades so far`);
  }
  fs.writeFileSync(path.join(out, 'strikes.csv'), lines.join('\n') + '\n');
  fs.writeFileSync(path.join(out, 'run.json'), JSON.stringify({ trades: n, unbuilt, at: new Date().toISOString(), deltas: DELTAS, wings: WINGS }, null, 2));
  console.log(JSON.stringify({ trades: n, unbuilt }), '→', out);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) main();
