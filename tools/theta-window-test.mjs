#!/usr/bin/env node
/**
 * theta-window-test.mjs — 0DTE entry and exit times on real ThetaData quotes (Dec 2026).
 *
 * Question (Vasa, 8 Dec 2026): enter 0DTE between 10:45 and 11:00 New York; close
 * share-settled (SPY/QQQ/IWM) between 15:30 and 15:45; hold cash-settled (SPXW/XSP)
 * from 15:30 to expiry. Does that beat the rules in the app today (entry window
 * 10:30–12:30, out by 15:00, 15:45 at the latest; iron fly out by 13:30)?
 *
 * Each day is loaded once and every entry is scored against every exit, so the
 * comparisons are paired by day:
 *   entries  10:30 10:45 11:00 11:30 12:00 12:30
 *   exits    13:30 15:00 15:30 15:45 expiry
 *   structures (built at each entry from that minute's forward and EM = 0.85 × ATM straddle)
 *     credit   short put / call vertical d × EM out, d ∈ {0.75, 1.0, 1.25, 1.5},
 *              width SPXW 20 / XSP, SPY, QQQ 2 / IWM 1 (the app's credit widths)
 *     fly      long call fly at the forward, wings w × EM, w ∈ {0.5, 0.75, 1.0}
 *              (same payoff as the iron fly the app sells, as a debit)
 *     debit    bull call / bear put at the money, credit width, side = the move from
 *              09:35 to the entry (the engine's fallback side rule)
 *   fills    natural (cross the spread both ways) and mid
 *   costs    $0.65 a leg each way; no closing commission at expiry
 * A close priced past what the structure can be worth (a dead wing) is capped at that
 * bound. Exercise of share-settled options at expiry is not modelled (that is why the
 * app closes them by 15:45): their "expiry" column is for reference only.
 *
 *   node tools/theta-window-test.mjs run   --symbols SPY --out DIR [--dir …/data/thetadata] [--budget 160]
 *   node tools/theta-window-test.mjs report --out DIR
 * run appends one JSON line per symbol-day to DIR/<SYMBOL>.jsonl and skips days already
 * there, so it can be stopped and resumed. report writes DIR/summary.md and summary.json.
 */
import { readdirSync, readFileSync, appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { loadDay, combo, toMin, DEFAULT_DIR } from './theta/quotes.mjs';

export const ENTRIES = ['10:30', '10:45', '11:00', '11:30', '12:00', '12:30'];
export const EXITS = ['13:30', '15:00', '15:30', '15:45', 'expiry'];
export const WIDTH = { SPXW: 20, XSP: 2, SPY: 2, QQQ: 2, IWM: 1 };
export const CASH = new Set(['SPXW', 'XSP']);
export const DIST = [0.75, 1.0, 1.25, 1.5];
export const WINGS = [0.5, 0.75, 1.0];
const EM_FACTOR = 0.85, COMM = 0.65;

const below = (ks, x) => { let r = null; for (const k of ks) if (k <= x + 1e-9) r = k; return r; };
const above = (ks, x) => { for (const k of ks) if (k >= x - 1e-9) return k; return null; };
const nearest = (ks, x) => ks.reduce((a, k) => (a == null || Math.abs(k - x) < Math.abs(a - x) ? k : a), null);
const intrinsic = (l, S) => (l.right === 'C' ? Math.max(0, S - l.strike) : Math.max(0, l.strike - S));

export function forwardAt(day, t) {
  const calls = new Set(day.strikes(day.date, 'C'));
  let best = null;
  for (const k of day.strikes(day.date, 'P')) {
    if (!calls.has(k)) continue;
    const c = day.quote({ strike: k, right: 'C' }, t), p = day.quote({ strike: k, right: 'P' }, t);
    if (!c || !p || c.stale || p.stale || !(c.ask > 0) || !(p.ask > 0)) continue;
    const gap = Math.abs(c.mid - p.mid);
    if (!best || gap < best.gap) best = { k, gap, c: c.mid, p: p.mid };
  }
  return best ? { F: best.k + best.c - best.p, straddle: best.c + best.p } : null;
}

function vertical(day, right, shortK, width, outward) {
  const ks = day.strikes(day.date, right);
  const s = outward < 0 ? below(ks, shortK) : above(ks, shortK);
  if (s == null) return null;
  const want = s + outward * width;
  const l = ks.includes(want) ? want : outward < 0 ? below(ks, want) : above(ks, want);
  if (l == null || l === s) return null;
  return [{ qty: -1, strike: s, right }, { qty: 1, strike: l, right }];
}

/** Every structure the study builds at one entry. */
export function structuresAt(day, symbol, F, em, F0935) {
  const width = WIDTH[symbol] ?? 2, out = [];
  for (const d of DIST) {
    const p = vertical(day, 'P', F - d * em, width, -1);
    if (p) out.push({ fam: 'credit', side: 'put', param: d, legs: p, bounds: [-Math.abs(p[0].strike - p[1].strike), 0] });
    const c = vertical(day, 'C', F + d * em, width, +1);
    if (c) out.push({ fam: 'credit', side: 'call', param: d, legs: c, bounds: [-Math.abs(c[0].strike - c[1].strike), 0] });
  }
  const ksC = day.strikes(day.date, 'C');
  const steps = ksC.slice(1).map((k, i) => k - ksC[i]).filter(x => x > 0);
  const step = steps.length ? Math.min(...steps) : null;
  const body = nearest(ksC, F);
  if (step && body != null) for (const w of WINGS) {
    const wing = Math.max(step, Math.round((w * em) / step) * step);
    if (ksC.includes(body - wing) && ksC.includes(body + wing)) out.push({ fam: 'fly', side: 'call', param: w,
      legs: [{ qty: 1, strike: body - wing, right: 'C' }, { qty: -2, strike: body, right: 'C' }, { qty: 1, strike: body + wing, right: 'C' }], bounds: [0, wing] });
  }
  if (F0935 > 0 && F !== F0935) {
    const up = F > F0935, right = up ? 'C' : 'P', ks = day.strikes(day.date, right);
    const atm = nearest(ks, F);
    if (atm != null) {
      const want = up ? atm + width : atm - width;
      const sk = ks.includes(want) ? want : up ? above(ks, want) : below(ks, want);
      if (sk != null && sk !== atm) out.push({ fam: 'debit', side: up ? 'call' : 'put', param: 0,
        legs: [{ qty: 1, strike: atm, right }, { qty: -1, strike: sk, right }], bounds: [0, Math.abs(sk - atm)] });
    }
  }
  return out;
}

/** One symbol-day: every entry × structure × exit × fill, as compact rows. */
export function runDay(day, symbol) {
  const close = forwardAt(day, '15:59') || forwardAt(day, '15:58') || forwardAt(day, '15:55');
  const f0935 = forwardAt(day, '09:35') || forwardAt(day, '09:40');
  const rows = [];
  for (const entry of ENTRIES) {
    const f = forwardAt(day, entry);
    if (!f || !(f.straddle > 0)) continue;
    const em = EM_FACTOR * f.straddle;
    for (const s of structuresAt(day, symbol, f.F, em, f0935 ? f0935.F : null)) {
      const e = combo(day, s.legs, toMin(entry));
      if (!e.ok || e.stale.length) continue;
      const nLegs = s.legs.reduce((a, l) => a + Math.abs(l.qty), 0);
      for (const fill of ['natural', 'mid']) {
        const entryNet = fill === 'mid' ? -e.mark : e.open;
        const credit = s.fam === 'credit';
        const maxLoss = credit ? (-s.bounds[0]) - entryNet : -entryNet;
        if (!(maxLoss > 0) || (credit && !(entryNet > 0)) || (!credit && !(entryNet < 0))) continue;
        const R = {};
        for (const x of EXITS) {
          let exitNet, legsClosed = nLegs;
          if (x === 'expiry') {
            if (!close) continue;
            exitNet = s.legs.reduce((a, l) => a + l.qty * intrinsic(l, close.F), 0);
            legsClosed = 0;
          } else {
            if (toMin(x) <= toMin(entry)) continue;
            const c = combo(day, s.legs, toMin(x));
            if (!c.ok) continue;
            exitNet = Math.min(s.bounds[1], Math.max(s.bounds[0], fill === 'mid' ? c.mark : c.close));
          }
          const pnl = (entryNet + exitNet) * 100 - COMM * (nLegs + legsClosed);
          R[x] = Math.round((pnl / (maxLoss * 100)) * 10000) / 10000;
        }
        rows.push([entry, s.fam, s.side, s.param, fill, Math.round(maxLoss * 10000) / 100, R]);
      }
    }
  }
  return rows;
}

// ---- run ----
function datesFor(dir, symbol) {
  const base = path.join(dir, '0dte', symbol);
  return readdirSync(base).map(f => f.slice(0, 10)).filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort()
    .filter((d, i, a) => a.indexOf(d) === i);
}

function run({ dir, out, symbols, budget }) {
  mkdirSync(out, { recursive: true });
  const t0 = Date.now();
  for (const symbol of symbols) {
    const file = path.join(out, `${symbol}.jsonl`);
    const done = new Set(existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l).date) : []);
    for (const date of datesFor(dir, symbol)) {
      if (done.has(date)) continue;
      if (budget && (Date.now() - t0) / 1000 > budget) { console.log(`budget ${symbol} next ${date}`); return false; }
      let day;
      try { day = loadDay({ dir, symbol, date }); } catch (e) { continue; }
      const rows = day ? runDay(day, symbol) : [];
      appendFileSync(file, JSON.stringify({ symbol, date, rows }) + '\n');
    }
    console.log(`done ${symbol}`);
  }
  return true;
}

// ---- report ----
export function stats(xs) {
  const n = xs.length;
  if (!n) return { n: 0 };
  const m = xs.reduce((a, b) => a + b, 0) / n;
  const sd = n > 1 ? Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / (n - 1)) : 0;
  const se = n > 1 ? sd / Math.sqrt(n) : 0;
  return { n, m, se, lo: m - 1.96 * se, hi: m + 1.96 * se, t: se > 0 ? m / se : 0, win: xs.filter(x => x > 0).length / n };
}

/** The exit each rule uses for a symbol and family. */
export const RULES = {
  // Today: out by the 15:00 working close (review0 / session.js), iron fly 13:30,
  // cash-settled debit verticals held (Dec 2026 hold rule).
  current: (sym, fam) => (fam === 'fly' ? '13:30' : fam === 'debit' && CASH.has(sym) ? 'expiry' : '15:00'),
  // Proposed: cash-settled held from 15:30 to expiry; share-settled out 15:30–15:45.
  proposed1530: sym => (CASH.has(sym) ? 'expiry' : '15:30'),
  proposed1545: sym => (CASH.has(sym) ? 'expiry' : '15:45'),
};

function report({ out }) {
  const files = readdirSync(out).filter(f => f.endsWith('.jsonl'));
  // cell key → day → R ; plus day-level means for the paired comparisons
  const byDay = new Map();                     // `${sym}|${fam}|${side}|${param}|${fill}|${date}` → { entry → R map }
  let days = 0, from = '9999', to = '0000';
  for (const f of files) for (const line of readFileSync(path.join(out, f), 'utf8').split('\n')) {
    if (!line) continue;
    const { symbol, date, rows } = JSON.parse(line);
    if (rows.length) { days++; if (date < from) from = date; if (date > to) to = date; }
    for (const [entry, fam, side, param, fill, , R] of rows) {
      const k = `${symbol}|${fam}|${side}|${param}|${fill}|${date}`;
      if (!byDay.has(k)) byDay.set(k, {});
      byDay.get(k)[entry] = R;
    }
  }
  const syms = ['SPXW', 'XSP', 'SPY', 'QQQ', 'IWM'];
  const fams = ['credit', 'fly', 'debit'];
  // Per symbol × family × fill: average over structures (sides, distances) of the same day first,
  // so each day counts once, then stats over days.
  const dayMean = (sym, fam, fill, pick) => {
    const perDay = new Map();
    for (const [k, v] of byDay) {
      const [s, fm, , , fl, date] = k.split('|');
      if (s !== sym || fm !== fam || fl !== fill) continue;
      const x = pick(v);
      if (x == null || !Number.isFinite(x)) continue;
      if (!perDay.has(date)) perDay.set(date, []);
      perDay.get(date).push(x);
    }
    return new Map([...perDay].map(([d, xs]) => [d, xs.reduce((a, b) => a + b, 0) / xs.length]));
  };
  const ruleR = (rule, sym, fam) => v => {
    const entryWin = rule === 'current' ? ['10:30', '11:00', '11:30', '12:00', '12:30'] : ['10:45', '11:00'];
    const x = rule === 'current' ? RULES.current(sym, fam) : RULES[rule](sym, fam);
    const vals = entryWin.map(e => v[e] && v[e][x]).filter(r => r != null);
    return vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
  };
  const paired = (a, b) => { const xs = []; for (const [d, x] of a) if (b.has(d)) xs.push(x - b.get(d)); return stats(xs); };

  const L = [], J = { meta: { days, from, to }, entry: [], exit: [], rules: [] };
  const f2 = x => (x == null || !Number.isFinite(x) ? '–' : (x >= 0 ? '+' : '−') + Math.abs(x).toFixed(3));
  const tt = x => (x == null || !Number.isFinite(x) ? '–' : x.toFixed(1));
  L.push(`# 0DTE entry and exit times on ThetaData quotes`, '', `${days} symbol-days, ${from} to ${to}. R = P&L after $0.65 a leg each way ÷ max loss. Each day counts once: a day's structures (sides, distances) are averaged first.`, '');

  for (const fill of ['natural', 'mid']) {
    L.push(`## ${fill} fills`, '');
    // 1. Entry time, at the proposed exit for each symbol.
    L.push(`### Entry time (exit: cash-settled held to expiry, share-settled 15:45)`, '', '| Symbol | Family | ' + ENTRIES.join(' | ') + ' | 10:45–11:00 minus 10:30 (t) |', '|' + '---|'.repeat(ENTRIES.length + 3));
    for (const sym of syms) for (const fam of fams) {
      const x = CASH.has(sym) ? 'expiry' : '15:45';
      const cells = ENTRIES.map(e => stats([...dayMean(sym, fam, fill, v => v[e] && v[e][x]).values()]));
      if (!cells.some(c => c.n)) continue;
      const win = dayMean(sym, fam, fill, v => { const a = ['10:45', '11:00'].map(e => v[e] && v[e][x]).filter(r => r != null); return a.length ? a.reduce((p, q) => p + q, 0) / a.length : null; });
      const d = paired(win, dayMean(sym, fam, fill, v => v['10:30'] && v['10:30'][x]));
      L.push(`| ${sym} | ${fam} | ${cells.map(c => c.n ? f2(c.m) : '–').join(' | ')} | ${f2(d.m)} (${tt(d.t)}) |`);
      J.entry.push({ fill, sym, fam, exit: x, cells: Object.fromEntries(ENTRIES.map((e, i) => [e, cells[i]])), windowVs1030: d });
    }
    L.push('');
    // 2. Exit time, at the proposed entry window.
    L.push(`### Exit time (entry 10:45–11:00)`, '', '| Symbol | Family | ' + EXITS.join(' | ') + ' |', '|' + '---|'.repeat(EXITS.length + 2));
    for (const sym of syms) for (const fam of fams) {
      const cells = EXITS.map(x => stats([...dayMean(sym, fam, fill, v => { const a = ['10:45', '11:00'].map(e => v[e] && v[e][x]).filter(r => r != null); return a.length ? a.reduce((p, q) => p + q, 0) / a.length : null; }).values()]));
      if (!cells.some(c => c.n)) continue;
      L.push(`| ${sym} | ${fam} | ${cells.map(c => c.n ? `${f2(c.m)} (${tt(c.t)})` : '–').join(' | ')} |`);
      J.exit.push({ fill, sym, fam, cells: Object.fromEntries(EXITS.map((x, i) => [x, cells[i]])) });
    }
    L.push('');
    // 3. The whole rule: proposed vs current, paired by day.
    L.push(`### Proposed rule vs today's rule (paired by day)`, '', 'Today: entry 10:30–12:30 (10:30, 11:00, 11:30, 12:00, 12:30 averaged), out by 15:00; iron fly 13:30; cash-settled debit verticals held. Proposed: entry 10:45–11:00; cash-settled held to expiry; share-settled out at 15:30 or 15:45.', '',
      '| Symbol | Family | Today | Proposed (15:30) | Proposed (15:45) | 15:45 minus today (95%, t) |', '|---|---|---|---|---|---|');
    for (const sym of syms) for (const fam of fams) {
      const cur = dayMean(sym, fam, fill, ruleR('current', sym, fam));
      if (!cur.size) continue;
      const p30 = dayMean(sym, fam, fill, ruleR('proposed1530', sym, fam));
      const p45 = dayMean(sym, fam, fill, ruleR('proposed1545', sym, fam));
      const sc = stats([...cur.values()]), s30 = stats([...p30.values()]), s45 = stats([...p45.values()]);
      const d = paired(p45, cur);
      L.push(`| ${sym} | ${fam} | ${f2(sc.m)} | ${CASH.has(sym) ? '(held)' : f2(s30.m)} | ${f2(s45.m)} | ${f2(d.m)} (${f2(d.lo)} to ${f2(d.hi)}, ${tt(d.t)}) |`);
      J.rules.push({ fill, sym, fam, current: sc, p1530: s30, p1545: s45, diff: d });
    }
    L.push('');
  }
  writeFileSync(path.join(out, 'summary.md'), L.join('\n'));
  writeFileSync(path.join(out, 'summary.json'), JSON.stringify(J));
  console.log(L.join('\n'));
}

const args = process.argv.slice(2);
const flag = (n, d) => { const i = args.indexOf(`--${n}`); return i < 0 ? d : (args[i + 1] ?? true); };
if (process.argv[1] && import.meta.url.endsWith(path.basename(process.argv[1]))) {
  const cmd = args[0];
  const dir = flag('dir', DEFAULT_DIR), out = flag('out', path.join(dir, 'results', 'window-' + new Date().toISOString().slice(0, 10)));
  if (cmd === 'run') {
    const ok = run({ dir, out, symbols: String(flag('symbols', 'SPXW,XSP,SPY,QQQ,IWM')).split(',').map(s => s.trim().toUpperCase()), budget: Number(flag('budget', 0)) || 0 });
    process.exit(ok ? 0 : 3);
  } else if (cmd === 'report') report({ out });
  else console.log('usage: theta-window-test.mjs run|report --out DIR [--symbols …] [--budget S]');
}
