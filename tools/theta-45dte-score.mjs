// ── 45DTE setup score against six years of real quotes (Dec 2026) ──
//
// Question (claude/45dte-pass-no-greeks-dec2026.md): does the 45DTE setup score say
// anything about what a 45DTE trade then makes, and is there a score under which the
// engine should pass? The 75 floor was measured on 0DTE and no 45DTE scan verdict has
// settled, so the live shadow book cannot answer it yet.
//
// Data: data/thetadata/45dte/<SYMBOL>/<date>.csv.gz — one 15:45 ET quote a weekday for
// every strike of every expiry up to 60 DTE (SPXW, XSP, SPY, QQQ, IWM).
//
// For every symbol and day this rebuilds the scan's inputs from the chain itself, runs
// the app's own engine (calc45DTE through scanCalcInputs, as a scan does), opens the
// structure at that day's real quotes and marks it on every later day's 15:45 quotes
// with the app's own real-mark tracker (engine/realMarks.js: target, 100% stop, the
// planned close), filled at the touch and at mid.
//
// What is rebuilt, and how far it is from the live scan:
//   price     put-call parity on the nearest expiry, 15:45 (live: last trade)
//   iv        ATM implied vol of the traded expiry, Black-76 on that expiry's forward
//   ivFront   ATM IV of the expiry nearest 30 DTE
//   ivBack    90-day ATM IV extrapolated from the 30- and ~60-day ones on flat forward
//             variance — the files stop at 60 DTE (live: the listed expiry nearest 90)
//   ivr       rank of the 30-day ATM IV in its own last 252 sessions (live: IB's 30-day
//             implied-vol index over a year)
//   hv        30-session close-to-close realised vol of the 15:45 prices (live: IB's)
//   trend     engine/trend.js on 15:45 prices as open = high = low = close. ADX from
//             closes only reads higher than from real ranges, so directional outlooks
//             come up somewhat more often than live.
//   vix       the SPX 30-day ATM IV of the day, for every symbol
//   calendars and diagonals: short the expiry nearest 30 DTE, long the one about 28 days
//             later (live: 45 and 73/87 DTE, which the 60-DTE files cannot price at entry)
//
//   node --import ./bridge/autotrack/hook.mjs tools/theta-45dte-score.mjs --data data/thetadata --out data/thetadata/results/score45-<date>
//   node --import ./bridge/autotrack/hook.mjs tools/theta-45dte-score.mjs --symbols SPY --from 2024-01-01 --to 2024-06-30
//
// Writes trades.csv (one row per symbol, day and structure) and days.csv (the rebuilt
// inputs); with --paths also paths.jsonl, each trade's daily [dte, mark, spread] in cents
// to its expiry. tools/theta-45dte-score-summary.mjs reads trades.csv.

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { calc45DTE, termBiasFromIV } from '../client/src/engine/calc45dte.js';
import { scanCalcInputs } from '../client/src/engine/scanInputs.js';
import { shadowLegs, withLegExpiries, riskPerCt } from '../client/src/engine/shadow.js';
import { snapLegs, comboFromQuotes, scanCategory, scanBlockers } from '../client/src/engine/scanShadow.js';
import { initTrack, stepTrack, finishTrack, timeExitOf } from '../client/src/engine/realMarks.js';
import { commissionPerCt } from '../client/src/engine/managed.js';
import { computeTrend, realisedVol } from '../client/src/engine/trend.js';
import { nearestExpiry, addDaysYmd, dteBetween } from '../client/src/utils/expiries.js';

export const SYMBOLS = { SPXW: 'SPX', XSP: 'XSP', SPY: 'SPY', QQQ: 'QQQ', IWM: 'IWM' };
export const STRUCTURES = ['Credit spread', 'Iron Condor - Normal', 'Iron butterfly', 'Broken wing butterfly', 'Jade lizard',
  'Bull call spread', 'Bear put spread', 'Calendar spread', 'Diagonal spread'];
const TIME_SPREAD = /calendar|diagonal/i;

// ── maths ──
const N = x => 0.5 * (1 + erf(x / Math.SQRT2));
function erf(x) {
  const s = x < 0 ? -1 : 1, z = Math.abs(x), t = 1 / (1 + 0.3275911 * z);
  return s * (1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-z * z));
}
/** Black-76 on a forward, no discounting (45 days of rates is inside the bid-ask). */
export function black76(F, K, T, vol, right) {
  if (!(T > 0) || !(vol > 0)) return Math.max(0, right === 'C' ? F - K : K - F);
  const sd = vol * Math.sqrt(T), d1 = Math.log(F / K) / sd + sd / 2, d2 = d1 - sd;
  return right === 'C' ? F * N(d1) - K * N(d2) : K * N(-d2) - F * N(-d1);
}
export function impliedVol(price, F, K, T, right) {
  const intr = Math.max(0, right === 'C' ? F - K : K - F);
  if (!(price > intr + 1e-6) || !(T > 0)) return null;
  let lo = 0.01, hi = 4;
  if (black76(F, K, T, hi, right) < price) return null;
  for (let i = 0; i < 60; i++) { const m = (lo + hi) / 2; if (black76(F, K, T, m, right) > price) hi = m; else lo = m; }
  return (lo + hi) / 2;
}

// ── one day's chain ──
const ymd = iso => iso.replace(/-/g, '');
export function parseChain(text) {
  // expiry → { calls: Map(strike → [bid, ask]), puts: Map }
  const out = new Map();
  let stamp = null;
  const lines = text.split('\n');
  for (let i = 1; i < lines.length; i++) {
    const c = lines[i].split(',');
    if (c.length < 12) continue;
    const e = ymd(c[1]), k = Number(c[2]), bid = Number(c[7]), ask = Number(c[11]);
    if (!(ask > 0) || !Number.isFinite(k)) continue;
    if (!stamp) stamp = c[4];
    let ex = out.get(e);
    if (!ex) { ex = { calls: new Map(), puts: new Map() }; out.set(e, ex); }
    (c[3] === 'CALL' ? ex.calls : ex.puts).set(k, [bid >= 0 && bid <= ask ? bid : 0, ask]);
  }
  return { expiries: out, stamp };
}
export function loadDay(dir, sym, iso) {
  const f = path.join(dir, '45dte', sym, `${iso}.csv.gz`);
  if (!fs.existsSync(f)) return null;
  return parseChain(zlib.gunzipSync(fs.readFileSync(f)).toString('utf8'));
}
const mid = q => (q[0] + q[1]) / 2;

/** Forward of one expiry by put-call parity at the strike where call and put cross. */
export function forwardOf(ex) {
  let best = null;
  for (const [k, c] of ex.calls) {
    const p = ex.puts.get(k);
    if (!p || !(c[0] > 0) || !(p[0] > 0)) continue;
    const d = Math.abs(mid(c) - mid(p));
    if (!best || d < best.d) best = { d, k, F: k + mid(c) - mid(p) };
  }
  return best ? best.F : null;
}
/** ATM implied vol of one expiry, in % — the mean of the call's and the put's at the strike nearest its forward. */
export function atmIv(ex, T) {
  const F = forwardOf(ex);
  if (!(F > 0) || !(T > 0)) return null;
  let k0 = null;
  for (const k of ex.calls.keys()) if (ex.puts.has(k) && (k0 == null || Math.abs(k - F) < Math.abs(k0 - F))) k0 = k;
  if (k0 == null) return null;
  const a = impliedVol(mid(ex.calls.get(k0)), F, k0, T, 'C'), b = impliedVol(mid(ex.puts.get(k0)), F, k0, T, 'P');
  const v = [a, b].filter(x => x > 0);
  return v.length ? 100 * v.reduce((x, y) => x + y, 0) / v.length : null;
}
const listedOf = ex => ({ calls: [...ex.calls.keys()].sort((a, b) => a - b), puts: [...ex.puts.keys()].sort((a, b) => a - b) });
/** The quote map comboFromQuotes reads, for legs on the row's expiry and on their own. */
function quoteMap(chain, legs, rowExpiry) {
  const m = new Map();
  for (const l of legs) {
    const ex = chain.expiries.get(String(l.expiry || rowExpiry));
    const q = ex && (l.right === 'C' ? ex.calls : ex.puts).get(Number(l.strike));
    if (q) m.set(l.expiry ? `${Number(l.strike)}|${l.right}|${l.expiry}` : `${Number(l.strike)}|${l.right}`, { bid: q[0], ask: q[1] });
  }
  return m;
}

/** The scan's vol inputs from one day's chain. */
export function volOf(chain, today) {
  const exps = [...chain.expiries.keys()].sort();
  const dte = e => dteBetween(today, e);
  const front = exps.filter(e => dte(e) >= 1)[0];
  const price = front ? forwardOf(chain.expiries.get(front)) : null;
  const e30 = nearestExpiry(exps, today, addDaysYmd(today, 30), 7);
  const e45 = nearestExpiry(exps, today, addDaysYmd(today, 45), 1);
  const eLong = exps.filter(e => dte(e) >= 45).pop() || exps[exps.length - 1];
  const iv30 = e30 ? atmIv(chain.expiries.get(e30), dte(e30) / 365) : null;
  const iv45 = e45 ? atmIv(chain.expiries.get(e45), dte(e45) / 365) : null;
  const ivL = eLong ? atmIv(chain.expiries.get(eLong), dte(eLong) / 365) : null;
  // 90-day ATM IV on flat forward variance past the longest expiry in the file.
  let iv90 = null;
  if (iv30 > 0 && ivL > 0 && eLong !== e30 && dte(eLong) > dte(e30)) {
    const t1 = dte(e30), t2 = dte(eLong), w1 = iv30 * iv30 * t1, w2 = ivL * ivL * t2;
    const fwd = Math.max(0, (w2 - w1) / (t2 - t1));
    iv90 = Math.sqrt((w2 + fwd * (90 - t2)) / 90);
  }
  return { price, e30, e45, iv: iv45, ivFront: iv30, ivBack: iv90, dte45: e45 ? dte(e45) : null, exps };
}

/** Net theta in $ a day per contract (+ collecting), each leg at its own implied vol. */
export function thetaOf(chain, legs, rowExpiry, today) {
  let th = 0;
  for (const l of legs) {
    const e = String(l.expiry || rowExpiry), ex = chain.expiries.get(e);
    const q = ex && (l.right === 'C' ? ex.calls : ex.puts).get(Number(l.strike));
    const F = ex && forwardOf(ex), T = dteBetween(today, e) / 365;
    if (!q || !(F > 0) || !(T > 1 / 365)) return null;
    const v = impliedVol(mid(q), F, l.strike, T, l.right);
    if (!(v > 0)) return null;
    th += l.qty * (black76(F, l.strike, T - 1 / 365, v, l.right) - black76(F, l.strike, T, v, l.right));
  }
  return th * 100;
}

function rank(xs, cur) {
  const lo = Math.min(...xs), hi = Math.max(...xs);
  return hi > lo ? 100 * (cur - lo) / (hi - lo) : 50;
}
const stampDate = s => new Date(s.replace(/(\.\d+)?([+-]\d\d)(\d\d)$/, '$1$2:$3'));

// ── run ──
function args() {
  const a = process.argv.slice(2), o = { data: 'data/thetadata', out: null, symbols: Object.keys(SYMBOLS), from: null, to: null };
  for (let i = 0; i < a.length; i++) {
    if (a[i] === '--data') o.data = a[++i];
    else if (a[i] === '--out') o.out = a[++i];
    else if (a[i] === '--symbols') o.symbols = a[++i].split(',');
    else if (a[i] === '--from') o.from = a[++i];
    else if (a[i] === '--to') o.to = a[++i];
    else if (a[i] === '--paths') o.paths = true;
  }
  return o;
}
const csv = v => (v == null || (typeof v === 'number' && !Number.isFinite(v)) ? '' : typeof v === 'number' ? String(Math.round(v * 10000) / 10000) : /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
const TRADE_COLS = ['date', 'symbol', 'structure', 'pick', 'rating', 'regime', 'outlook', 'ivr', 'iv', 'hv', 'ivhv', 'term', 'score', 'scoreG', 'tEff', 'tEffPts',
  'pml', 'category', 'blockers', 'expiry', 'far', 'dte', 'legs', 'snapShift', 'entryNat', 'entryMid', 'spread', 'risk', 'theta', 'commission',
  'exitNat', 'exitNatAt', 'pnlNat', 'exitMid', 'pnlMid', 'rNat', 'rMid', 'mfe', 'mae', 'marks', 'missing'];
const DAY_COLS = ['date', 'symbol', 'price', 'iv', 'ivFront', 'ivBack', 'ivr', 'hv', 'vix', 'outlook', 'adx', 'regime', 'term', 'pick', 'score'];

function main() {
  const o = args();
  const out = o.out || path.join(o.data, 'results', `score45-${new Date().toISOString().slice(0, 10)}`);
  fs.mkdirSync(out, { recursive: true });
  const tW = fs.createWriteStream(path.join(out, 'trades.csv')), dW = fs.createWriteStream(path.join(out, 'days.csv'));
  tW.write(TRADE_COLS.join(',') + '\n'); dW.write(DAY_COLS.join(',') + '\n');
  const pW = o.paths ? fs.createWriteStream(path.join(out, 'paths.jsonl')) : null;
  const stats = { days: 0, trades: 0, noQuote: 0, unfinished: 0, noLegs: 0, snapBad: 0 };

  // The day's "VIX": the SPX 30-day ATM IV (SPXW first, so every symbol can read it).
  const vixBy = new Map();
  const order = [...o.symbols].sort((a, b) => (a === 'SPXW' ? -1 : b === 'SPXW' ? 1 : 0));
  if (!order.includes('SPXW') && fs.existsSync(path.join(o.data, '45dte', 'SPXW'))) {
    for (const f of fs.readdirSync(path.join(o.data, '45dte', 'SPXW')).filter(x => x.endsWith('.csv.gz')).sort()) {
      const iso = f.slice(0, 10), ch = loadDay(o.data, 'SPXW', iso);
      const v = ch && volOf(ch, ymd(iso));
      if (v && v.ivFront > 0) vixBy.set(iso, v.ivFront);
    }
  }

  for (const sym of order) {
    const und = SYMBOLS[sym] || sym;
    const files = fs.readdirSync(path.join(o.data, '45dte', sym)).filter(x => x.endsWith('.csv.gz')).sort();
    const closes = [], iv30s = [], bars = [];
    let open = [];
    const t0 = Date.now();
    for (const f of files) {
      const iso = f.slice(0, 10), today = ymd(iso);
      const chain = loadDay(o.data, sym, iso);
      if (!chain || !chain.stamp) continue;
      const at = stampDate(chain.stamp);
      const v = volOf(chain, today);
      if (!(v.price > 0)) continue;
      if (sym === 'SPXW' && v.ivFront > 0) vixBy.set(iso, v.ivFront);

      // Mark what is open on today's quotes.
      const still = [];
      for (const tr of open) {
        const combo = comboFromQuotes(tr.row.legs, quoteMap(chain, tr.row.legs, tr.row.expiry));
        if (!tr.written) {
          tr.track = stepTrack(tr.track, tr.row, combo, at);
          const te = timeExitOf(tr.row);
          // Past the planned close with a leg still unquoted: close on the last mark it has.
          if (!tr.track.done && today > te.ymd) tr.track = finishTrack(tr.track, tr.row, at);
          if (tr.track.done) { writeTrade(tr); tr.written = true; }
        }
        // --paths: every day's mark to the (near) expiry, whatever the exit rule did, so
        // other targets, stops and closing days can be tried on the same trades.
        if (pW && combo.ok) tr.path.push([dteBetween(today, tr.row.expiry), Math.round(combo.mark * 100), Math.round(combo.spread * 100)]);
        if (pW ? today < tr.row.expiry : !tr.written) still.push(tr);
        else if (pW && tr.written) pW.write(JSON.stringify({ id: tr.id, path: tr.path }) + '\n');
      }
      open = still;

      closes.push(v.price); bars.push([today, v.price, v.price, v.price, v.price]);
      if (v.ivFront > 0) iv30s.push(v.ivFront);
      const inRange = (!o.from || iso >= o.from) && (!o.to || iso <= o.to);
      if (closes.length < 253 || iv30s.length < 253 || !(v.iv > 0) || !(v.ivFront > 0) || !(v.ivBack > 0) || !inRange) continue;
      const hv = realisedVol(closes, 30);
      const trend = computeTrend(bars.slice(-120));
      const data = { price: v.price, vix: vixBy.get(iso) || v.ivFront, ivr: rank(iv30s.slice(-252), v.ivFront), iv: v.iv, hv,
        ivFront: v.ivFront, ivBack: v.ivBack, _trend: trend, outlook: trend ? trend.outlook : 'neutral' };
      const base = scanCalcInputs('45dte', und, data);
      const pickRes = calc45DTE({ ...base, dte: v.dte45 || 45 });
      const pick = pickRes.legStrat;
      stats.days++;
      dW.write([iso, sym, v.price, v.iv, v.ivFront, v.ivBack, data.ivr, hv, data.vix, data.outlook, trend ? trend.adx : null, pickRes.regime,
        termBiasFromIV(v.ivFront, v.ivBack), pick, pickRes.setupScore].map(csv).join(',') + '\n');

      for (const structure of STRUCTURES) {
        const ts = TIME_SPREAD.test(structure);
        let expiry = v.e45, far = null;
        if (ts) {
          expiry = v.e30;
          far = expiry ? nearestExpiry(v.exps.filter(e => e > expiry), today, addDaysYmd(expiry, 28), 1) : null;
          if (!far || dteBetween(expiry, far) < 14) { stats.noLegs++; continue; }
        }
        if (!expiry) continue;
        const dte = dteBetween(today, expiry);
        const res = structure === pick && !ts ? pickRes : calc45DTE({ ...base, dte, overrideStrategy: structure });
        if (!res.legs || !res.legs.length) { stats.noLegs++; continue; }
        let legs = shadowLegs(res.legs);
        if (legs.length !== res.legs.length) { stats.noLegs++; continue; }
        if (far) legs = withLegExpiries(legs, res.legs, { near: expiry, far });
        const snap = snapLegs(legs, listedOf(chain.expiries.get(expiry)), v.price, 0.01, far ? listedOf(chain.expiries.get(far)) : null);
        if (!snap.ok) { stats.snapBad++; continue; }
        legs = snap.legs;
        const q = comboFromQuotes(legs, quoteMap(chain, legs, expiry));
        if (!q.ok) { stats.noQuote++; continue; }
        const risk = riskPerCt({ legs, entry_net: q.open });
        if (!(risk > 0)) { stats.noLegs++; continue; }
        const theta = thetaOf(chain, legs, expiry, today);
        // The score with greeks: theta from the legs' own implied vols, buying power = max loss.
        let withG = null;
        if (theta != null) {
          try { withG = calc45DTE({ ...base, dte, overrideStrategy: structure, theta, bpr: risk }); } catch (e) { withG = null; }
        }
        const te = withG && (withG.criteria || []).find(c => /^Theta efficiency/.test(c.label));
        const row = { engine: '45DTE', underlying: und, strategy: structure, expiry, legs,
          inputs: { scan: { quote: { open: q.open, mid: q.mid, spread: q.spread, at: at.toISOString() } } } };
        open.push({ row, id: `${iso}|${sym}|${structure}`, path: [], written: false, track: initTrack(row, q, at), meta: {
          date: iso, symbol: sym, structure, pick: structure === pick ? 1 : 0,
          rating: ((res.ratings || []).find(s => s.name === structure) || {}).rating || null,
          regime: res.regime, outlook: data.outlook, ivr: data.ivr, iv: v.iv, hv, ivhv: hv > 0 ? v.iv / hv : null, term: termBiasFromIV(v.ivFront, v.ivBack),
          score: res.setupScore, scoreG: withG ? withG.setupScore : null, tEff: theta != null ? theta / risk : null, tEffPts: te ? te.pts : null,
          pml: res.pMaxLoss, category: scanCategory(res, '45dte'), blockers: scanBlockers(res).join('; '),
          expiry, far, dte, legs: legs.map(l => `${l.qty > 0 ? '+' : ''}${l.qty}${l.right}${l.strike}${l.expiry ? '@' + l.expiry : ''}`).join(' '),
          snapShift: snap.shift, entryNat: q.open, entryMid: q.mid, spread: q.spread, risk, theta, commission: commissionPerCt(legs, 2) } });
      }
    }
    stats.unfinished += open.filter(x => !x.written).length;
    console.log(`${sym}: ${files.length} files, ${((Date.now() - t0) / 1000).toFixed(0)} s, ${stats.trades} trades so far`);
  }
  tW.end(); dW.end(); if (pW) pW.end();
  fs.writeFileSync(path.join(out, 'run.json'), JSON.stringify({ ...stats, at: new Date().toISOString(), symbols: order, from: o.from, to: o.to }, null, 2));
  console.log(JSON.stringify(stats), '→', out);

  function writeTrade(tr) {
    const m = tr.meta, x = tr.track.exits || {};
    if (!x.natural || !x.mid) return;
    // realMarks' pnl is per contract after its own costs; R is on the structure's max loss at the touch.
    const r = { ...m, exitNat: x.natural.reason, exitNatAt: String(x.natural.at ?? ''), pnlNat: x.natural.pnl, exitMid: x.mid.reason, pnlMid: x.mid.pnl,
      rNat: x.natural.pnl / m.risk, rMid: x.mid.pnl / m.risk, mfe: tr.track.mfe, mae: tr.track.mae, marks: (tr.track.path || []).length, missing: tr.track.missing || 0 };
    tW.write(TRADE_COLS.map(c => csv(r[c])).join(',') + '\n');
    stats.trades++;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) main();
