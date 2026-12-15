// ── Summary of tools/theta-45dte-score.mjs (Dec 2026) ──
//
//   node tools/theta-45dte-score-summary.mjs data/thetadata/results/score45-<date> [--fill nat|mid]
//
// Reads trades.csv and writes summary.md beside it. Outcomes are in R: the managed
// result per contract (target, 100% stop or the planned close, after commission) over
// the structure's max loss at the touch.
//
// Every figure is given with a 95% range from a bootstrap over whole calendar MONTHS of
// entries. Entries a day apart on the same index hold nearly the same position, and
// SPX, XSP and SPY are one underlying, so a row count overstates the evidence many
// times over; resampling months keeps those rows together.

import fs from 'node:fs';
import path from 'node:path';

export function parseCsv(text) {
  const lines = text.trim().split('\n'), cols = lines[0].split(',');
  return lines.slice(1).map(l => {
    const cells = []; let cur = '', q = false;
    for (let i = 0; i < l.length; i++) {
      const ch = l[i];
      if (q) { if (ch === '"' && l[i + 1] === '"') { cur += '"'; i++; } else if (ch === '"') q = false; else cur += ch; }
      else if (ch === '"') q = true; else if (ch === ',') { cells.push(cur); cur = ''; } else cur += ch;
    }
    cells.push(cur);
    return Object.fromEntries(cols.map((c, i) => [c, cells[i] ?? '']));
  });
}
const num = v => (v === '' || v == null ? null : Number(v));
function rng(seed) { let s = seed >>> 0; return () => { s = (s + 0x6D2B79F5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const mean = xs => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

/** Mean of f over rows with a 95% range from resampling entry months. */
export function monthBoot(rows, f, { boot = 1000, seed = 7 } = {}) {
  const by = new Map();
  for (const r of rows) { const k = r.date.slice(0, 7); if (!by.has(k)) by.set(k, []); by.get(k).push(f(r)); }
  const months = [...by.keys()];
  const all = rows.map(f);
  if (months.length < 6) return { m: mean(all), lo: null, hi: null, n: rows.length, months: months.length };
  const rand = rng(seed), ms = [];
  for (let b = 0; b < boot; b++) {
    let s = 0, n = 0;
    for (let i = 0; i < months.length; i++) { const xs = by.get(months[Math.floor(rand() * months.length)]); for (const x of xs) { s += x; n++; } }
    if (n) ms.push(s / n);
  }
  ms.sort((a, b) => a - b);
  return { m: mean(all), lo: ms[Math.floor(0.025 * ms.length)], hi: ms[Math.floor(0.975 * ms.length)], n: rows.length, months: months.length };
}
/** Difference of two groups' means, months resampled together. */
export function monthBootDiff(a, b, f, { boot = 1000, seed = 11 } = {}) {
  const key = r => r.date.slice(0, 7);
  const months = [...new Set([...a, ...b].map(key))];
  const ga = new Map(), gb = new Map();
  for (const r of a) { const k = key(r); if (!ga.has(k)) ga.set(k, []); ga.get(k).push(f(r)); }
  for (const r of b) { const k = key(r); if (!gb.has(k)) gb.set(k, []); gb.get(k).push(f(r)); }
  const rand = rng(seed), ds = [];
  for (let i = 0; i < boot; i++) {
    let sa = 0, na = 0, sb = 0, nb = 0;
    for (let j = 0; j < months.length; j++) {
      const m = months[Math.floor(rand() * months.length)];
      for (const x of ga.get(m) || []) { sa += x; na++; }
      for (const x of gb.get(m) || []) { sb += x; nb++; }
    }
    if (na && nb) ds.push(sa / na - sb / nb);
  }
  ds.sort((x, y) => x - y);
  return { d: mean(a.map(f)) - mean(b.map(f)), lo: ds[Math.floor(0.025 * ds.length)], hi: ds[Math.floor(0.975 * ds.length)] };
}
export function spearman(xs, ys) {
  const rk = v => { const o = v.map((x, i) => [x, i]).sort((a, b) => a[0] - b[0]); const r = new Array(v.length); let i = 0;
    while (i < o.length) { let j = i; while (j + 1 < o.length && o[j + 1][0] === o[i][0]) j++; for (let k = i; k <= j; k++) r[o[k][1]] = (i + j) / 2 + 1; i = j + 1; } return r; };
  const a = rk(xs), b = rk(ys), ma = mean(a), mb = mean(b);
  let sab = 0, saa = 0, sbb = 0;
  for (let i = 0; i < a.length; i++) { sab += (a[i] - ma) * (b[i] - mb); saa += (a[i] - ma) ** 2; sbb += (b[i] - mb) ** 2; }
  return saa > 0 && sbb > 0 ? sab / Math.sqrt(saa * sbb) : null;
}
function monthBootSpearman(rows, fx, fy, { boot = 400, seed = 13 } = {}) {
  const by = new Map();
  for (const r of rows) { const k = r.date.slice(0, 7); if (!by.has(k)) by.set(k, []); by.get(k).push(r); }
  const months = [...by.keys()], rand = rng(seed), out = [];
  for (let b = 0; b < boot; b++) {
    const smp = [];
    for (let i = 0; i < months.length; i++) smp.push(...by.get(months[Math.floor(rand() * months.length)]));
    const s = spearman(smp.map(fx), smp.map(fy));
    if (s != null) out.push(s);
  }
  out.sort((a, b) => a - b);
  return { rho: spearman(rows.map(fx), rows.map(fy)), lo: out[Math.floor(0.025 * out.length)], hi: out[Math.floor(0.975 * out.length)] };
}

const fR = x => (x == null ? '—' : `${x >= 0 ? '+' : '−'}${Math.abs(x).toFixed(3)}R`);
const pct = x => `${(100 * x).toFixed(0)}%`;
const band = s => (s < 50 ? 'under 50' : s < 60 ? '50–59' : s < 70 ? '60–69' : s < 75 ? '70–74' : '75+');
const BANDS = ['under 50', '50–59', '60–69', '70–74', '75+'];

function table(head, rows) {
  return [`| ${head.join(' | ')} |`, `| ${head.map(() => '---').join(' | ')} |`, ...rows.map(r => `| ${r.join(' | ')} |`)].join('\n');
}
function line(label, rows, R) {
  if (!rows.length) return [label, '0', '—', '—', '—', '—'];
  const b = monthBoot(rows, R);
  return [label, String(rows.length), String(b.months), fR(b.m), b.lo == null ? 'too few months' : `${fR(b.lo)} to ${fR(b.hi)}`, pct(rows.filter(r => R(r) > 0).length / rows.length)];
}
const HEAD = ['Group', 'Trades', 'Months', 'Average', '95% range', 'Winning'];

export function summarise(trades, { fill = 'nat' } = {}) {
  const R = r => (fill === 'mid' ? r.rMid : r.rNat);
  const rows = trades.map(r => ({ ...r, score: num(r.score), scoreG: num(r.scoreG), rNat: num(r.rNat), rMid: num(r.rMid), tEff: num(r.tEff), tEffPts: num(r.tEffPts),
    pick: r.pick === '1', ivr: num(r.ivr), ivhv: num(r.ivhv), risk: num(r.risk), pnlNat: num(r.pnlNat), spread: num(r.spread) }))
    .filter(r => Number.isFinite(r.rNat) && Number.isFinite(r.rMid) && Number.isFinite(r.score));
  const out = [];
  const picks = rows.filter(r => r.pick);
  const span = rows.length ? `${rows[0].date.slice(0, 7)} to ${rows.reduce((m, r) => (r.date > m ? r.date : m), '').slice(0, 7)}` : '';
  out.push(`# 45DTE setup score on real quotes — ${fill === 'mid' ? 'filled at mid' : 'filled at the touch'}`, '',
    `${rows.length} trades (${picks.length} the engine's own pick), entries ${span}, ${new Set(rows.map(r => r.symbol)).size} symbols. R = managed result over max loss, after commission.`, '');

  out.push('## 1. The engine\'s pick, by setup score', '', table(HEAD, BANDS.map(b => line(b, picks.filter(r => band(r.score) === b), R))), '');
  const sp = monthBootSpearman(picks, r => r.score, R);
  out.push(`Rank correlation of score with R on the picks: ${sp.rho == null ? '—' : sp.rho.toFixed(3)} (95% ${sp.lo.toFixed(3)} to ${sp.hi.toFixed(3)}).`, '');

  out.push('## 2. A floor on the pick\'s score', '', table(['Trade only at', 'Trades', 'Months', 'Average', '95% range', 'Winning', 'Against the rest'],
    [0, 50, 55, 60, 65, 70, 75, 80].map(t => {
      const keep = picks.filter(r => r.score >= t), drop = picks.filter(r => r.score < t);
      const l = line(t === 0 ? 'any score' : `${t}+`, keep, R);
      const d = keep.length >= 30 && drop.length >= 30 ? monthBootDiff(keep, drop, R) : null;
      return [...l, d ? `${fR(d.d)} (${fR(d.lo)} to ${fR(d.hi)})` : '—'];
    })), '');

  out.push('## 3. Every structure, every day, by score', '', table(HEAD, BANDS.map(b => line(b, rows.filter(r => band(r.score) === b), R))), '');
  const spA = monthBootSpearman(rows, r => r.score, R);
  out.push(`Rank correlation of score with R on all of them: ${spA.rho.toFixed(3)} (95% ${spA.lo.toFixed(3)} to ${spA.hi.toFixed(3)}).`, '');

  out.push('## 4. By structure', '', table(HEAD, [...new Set(rows.map(r => r.structure))].sort().map(s => line(s, rows.filter(r => r.structure === s), R))), '');
  out.push('## 5. By regime (the engine\'s pick)', '', table(HEAD, [...new Set(picks.map(r => r.regime))].sort().map(s => line(s, picks.filter(r => r.regime === s), R))), '');
  out.push('## 6. By year (the engine\'s pick)', '', table(HEAD, [...new Set(picks.map(r => r.date.slice(0, 4)))].sort().map(y => line(y, picks.filter(r => r.date.startsWith(y)), R))), '');

  const withT = rows.filter(r => Number.isFinite(r.tEff) && Number.isFinite(r.scoreG));
  out.push('## 7. Theta efficiency (what fetching greeks would add)', '',
    `${withT.length} trades with a theta. Theta ÷ max loss a day: median ${(100 * [...withT].sort((a, b) => a.tEff - b.tEff)[Math.floor(withT.length / 2)].tEff).toFixed(2)}%.`, '',
    table(HEAD, [['collects under 0.5% a day (engine blocks: "Theta efficiency too low")', r => r.tEff > 0 && r.tEff < 0.005], ['0.5–1% (5 points)', r => r.tEff >= 0.005 && r.tEff <= 0.01],
      ['1–2% (10 points)', r => r.tEff > 0.01 && r.tEff <= 0.02], ['over 2% (15 points)', r => r.tEff > 0.02], ['pays theta (0 points)', r => r.tEff <= 0]]
      .map(([l, f]) => line(l, withT.filter(f), R))), '');
  const pk = withT.filter(r => r.pick);
  if (pk.length > 50) {
    const a = monthBootSpearman(pk, r => r.score, R), b = monthBootSpearman(pk, r => r.scoreG, R);
    out.push(`On the picks, rank correlation with R: score without greeks ${a.rho.toFixed(3)} (${a.lo.toFixed(3)} to ${a.hi.toFixed(3)}); score with greeks ${b.rho.toFixed(3)} (${b.lo.toFixed(3)} to ${b.hi.toFixed(3)}).`, '');
  }

  // The regime the question came from: IV under HV, score 50–67.
  const like = picks.filter(r => r.ivhv != null && r.ivhv < 1 && r.score >= 50 && r.score <= 67);
  out.push('## 8. Days like 4–15 Dec 2026 (IV under realised vol, pick scoring 50–67)', '', table(HEAD, [line('all such picks', like, R),
    ...[...new Set(like.map(r => r.structure))].sort().map(s => line(s, like.filter(r => r.structure === s), R))]), '');
  return out.join('\n');
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) {
  const dir = process.argv[2];
  const fill = process.argv.includes('--fill') ? process.argv[process.argv.indexOf('--fill') + 1] : 'nat';
  const trades = parseCsv(fs.readFileSync(path.join(dir, 'trades.csv'), 'utf8'));
  const md = summarise(trades, { fill });
  fs.writeFileSync(path.join(dir, fill === 'mid' ? 'summary-mid.md' : 'summary.md'), md + '\n');
  console.log(md);
}
