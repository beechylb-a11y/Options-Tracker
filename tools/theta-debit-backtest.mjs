#!/usr/bin/env node
/**
 * theta-debit-backtest.mjs — 0DTE debit verticals on real ThetaData quotes (Dec 2026).
 *
 * Question (Vasa, 1 Dec): should 0DTE debit spreads be placed like the credit spreads —
 * out of the money at the IVX EM with a fixed width — instead of the engine's way, a long
 * leg at or in the money and a width that scales with the expected move?
 *
 * Every 0DTE expiry day in the download, entry at 10:30 ET (same as theta-backtest.mjs),
 * both directions every day (bull call, bear put). Placement, in IVX EM units
 * (EM = 0.85 × the ATM straddle at entry, the engine's IVX EM):
 *   itm25_w1     long 0.25 EM in the money, width 1.0 EM   — the engine with its pullback buffer
 *   atm_w0.5     long at the money, width 0.5 EM          — the engine's shape on a quiet day
 *   atm_w1       long at the money, width 1.0 EM
 *   atm_fix      long at the money, the credit width (SPXW 20, XSP/SPY/QQQ 2, IWM 1)
 *   otm0.5_fix   long 0.5 EM out, credit width
 *   otm1_fix     long 1.0 EM out, credit width             — the credit-spread logic, as a debit
 * Exits: +50% / +100% of the debit (mid mark, closed at the touch that minute), the time
 * exit (15:30 cash-settled, 15:45 the rest), or held to expiry. No stops (hard rules).
 * Fills: natural and mid, $0.65 a leg each way.
 * Direction filter: the first hour (09:35 → 10:30 forward). "with" keeps only the side
 * the first hour pointed to — the engine's fallback side rule when it has no trend read.
 *
 *   node tools/theta-debit-backtest.mjs [--dir ~/Options-Tracker/data/thetadata] [--out DIR]
 *        [--symbols SPXW,XSP,SPY,QQQ,IWM] [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--budget SECONDS]
 *   node tools/theta-debit-backtest.mjs --merge runs/ --out results/
 */
import { readdirSync, readFileSync, mkdirSync, writeFileSync, existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { loadDay, combo, replay, toMin, DEFAULT_DIR } from './theta/quotes.mjs';
import { forwardAt, WIDTH, TIME_EXIT, stats } from './theta-backtest.mjs';

const args = process.argv.slice(2);
const flag = (n, d) => { const i = args.indexOf(`--${n}`); return i < 0 ? d : (args[i + 1] ?? true); };
const DIR = flag('dir', DEFAULT_DIR);
const SYMBOLS = String(flag('symbols', 'SPXW,XSP,SPY,QQQ,IWM')).split(',').map(s => s.trim().toUpperCase());
const FROM = flag('from', '0000-00-00'), TO = flag('to', '9999-99-99');
const ENTRY = flag('entry', '10:30');
const OUT = flag('out', path.join(DIR, 'results', 'debit-' + new Date().toISOString().slice(0, 10)));
const BUDGET = Number(flag('budget', 0)) || 0;
const MERGE = flag('merge', null);
const COMM = 0.65;                 // $ per contract per leg, each way
const EM_FACTOR = 0.85;

/** [name, long offset in EM (+ = out of the money), width: number = EM units, 'fix' = credit width] */
export const PLACEMENTS = [
  ['itm25_w1', -0.25, 1.0], ['atm_w0.5', 0, 0.5], ['atm_w1', 0, 1.0],
  ['atm_fix', 0, 'fix'], ['otm0.5_fix', 0.5, 'fix'], ['otm1_fix', 1.0, 'fix'],
];
export const EXITS = ['t50', 't100', 'time', 'expiry'];

const nearest = (ks, x) => ks.reduce((a, k) => (a == null || Math.abs(k - x) < Math.abs(a - x) ? k : a), null);
const intrinsic = (l, S) => (l.right === 'C' ? Math.max(0, S - l.strike) : Math.max(0, l.strike - S));

/**
 * Debit vertical legs. side 'call' = bull call (long the lower call), 'put' = bear put
 * (long the higher put). off: long strike offset in EM, + out of the money. Width at least
 * one listed step; null when the strikes aren't listed.
 */
export function debitLegs(ks, side, F, em, off, width, fixW) {
  if (!ks.length) return null;
  const dir = side === 'call' ? 1 : -1;
  const long = nearest(ks, F + dir * off * em);
  if (long == null) return null;
  const w = width === 'fix' ? fixW : width * em;
  const short = nearest(ks.filter(k => (dir > 0 ? k > long : k < long)), long + dir * w);
  if (short == null) return null;
  const right = side === 'call' ? 'C' : 'P';
  return [{ qty: 1, strike: long, right }, { qty: -1, strike: short, right }];
}

/** One structure, every exit and fill. Debit: entryNet < 0; max loss = the debit; max gain = width − debit. */
export function runDebit(day, legs, { timeExit, Fclose, entry }) {
  const rows = [];
  const w = Math.abs(legs[0].strike - legs[1].strike);
  const fees = 4 * COMM / 100;     // two legs in, two out, per share
  for (const fill of ['natural', 'mid']) {
    for (const exit of EXITS) {
      let r;
      if (exit === 'expiry') {
        const e = combo(day, legs, toMin(entry));
        if (!e.ok || Fclose == null) continue;
        const entryNet = fill === 'mid' ? -e.mark : e.open;
        const settle = legs.reduce((s, l) => s + l.qty * intrinsic(l, Fclose), 0);
        r = { ok: true, entryNet, exitNet: settle, reason: 'expiry', exitAt: '16:00' };
      } else {
        const q = replay(day, legs, { entry, exit: timeExit, fill, target: exit === 't50' ? 0.5 : exit === 't100' ? 1.0 : null });
        if (!q.ok) continue;
        let exitNet = q.exitNet, reason = q.exitReason;
        if (exitNet < -1e-9 || exitNet > w + 1e-9) { exitNet = Math.min(w, Math.max(0, exitNet)); reason += ' capped'; }
        r = { ok: true, entryNet: q.entryNet, exitNet, reason, exitAt: q.exitAt };
      }
      const debit = -r.entryNet;
      if (!(debit > 0) || debit >= w) continue;                       // a debit spread that costs its width has nothing to win
      const pnl = Math.round((r.entryNet + r.exitNet - (exit === 'expiry' ? fees / 2 : fees)) * 10000) / 100;   // expiry: no closing fills
      rows.push({ exit, fill, entryNet: r.entryNet, exitNet: r.exitNet, exitAt: r.exitAt, reason: r.reason, pnl,
        maxLoss: Math.round(debit * 10000) / 100, R: pnl / (debit * 100), width: w, debitPct: debit / w });
    }
  }
  return rows;
}

export function runDay(day, symbol, entry = ENTRY) {
  const f0 = forwardAt(day, entry);
  if (!f0 || !(f0.straddle > 0)) return { info: null, rows: [] };
  const em = EM_FACTOR * f0.straddle;
  const open = forwardAt(day, '09:35') || forwardAt(day, '09:40');
  const close = forwardAt(day, '15:59') || forwardAt(day, '15:58') || forwardAt(day, '15:55');
  const firstHour = open ? Math.sign(f0.F - open.F) : 0;
  const info = { date: day.date, F: f0.F, em, firstHour, Fclose: close ? close.F : null };
  const timeExit = TIME_EXIT[symbol] ?? '15:45', fixW = WIDTH[symbol] ?? 2;
  const rows = [];
  for (const side of ['call', 'put']) {
    const ks = day.strikes(day.date, side === 'call' ? 'C' : 'P');
    const withHour = firstHour === 0 ? 'flat' : (firstHour > 0) === (side === 'call') ? 'with' : 'against';
    for (const [name, off, width] of PLACEMENTS) {
      const legs = debitLegs(ks, side, f0.F, em, off, width, fixW);
      if (!legs) continue;
      for (const r of runDebit(day, legs, { timeExit, Fclose: info.Fclose, entry })) rows.push({ symbol, date: day.date, side, place: name, hour: withHour, ...r });
    }
  }
  return { info, rows };
}

// ---- summary ----
const keyOf = r => `${r.symbol}|${r.side}|${r.place}|${r.exit}|${r.fill}`;
function cellsOf(rows, keyFn) {
  const m = new Map();
  for (const r of rows) {
    const k = keyFn(r);
    if (!m.has(k)) m.set(k, { R: [], pnl: [], win: 0, debitPct: [], sample: r });
    const c = m.get(k); c.R.push(r.R); c.pnl.push(r.pnl); c.debitPct.push(r.debitPct); if (r.pnl > 0) c.win++;
  }
  return [...m.entries()].map(([k, c]) => ({ key: k, ...stats(c.R), winRate: c.win / c.R.length, meanPnl: c.pnl.reduce((a, b) => a + b, 0) / c.pnl.length,
    worstPnl: Math.min(...c.pnl), debitPct: c.debitPct.reduce((a, b) => a + b, 0) / c.debitPct.length, ...pick(c.sample) }));
}
const pick = r => ({ symbol: r.symbol, side: r.side, place: r.place, exit: r.exit, fill: r.fill, hour: r.hour });

export function summarise(rows) {
  const dates = [...new Set(rows.map(r => r.date))].sort();
  const cut = dates[Math.floor(dates.length * 2 / 3)] || '9999';
  const all = cellsOf(rows, keyOf);
  const withHour = cellsOf(rows.filter(r => r.hour === 'with'), keyOf);
  const both = cellsOf(rows, r => `${r.symbol}|both|${r.place}|${r.exit}|${r.fill}`).map(c => ({ ...c, side: 'both' }));
  const bothWith = cellsOf(rows.filter(r => r.hour === 'with'), r => `${r.symbol}|both|${r.place}|${r.exit}|${r.fill}`).map(c => ({ ...c, side: 'both' }));
  const ins = cellsOf(rows.filter(r => r.hour === 'with' && r.date < cut), r => `${r.symbol}|${r.place}|${r.exit}|${r.fill}`);
  const oos = cellsOf(rows.filter(r => r.hour === 'with' && r.date >= cut), r => `${r.symbol}|${r.place}|${r.exit}|${r.fill}`);
  return { cut, all, withHour, both, bothWith, ins, oos };
}

const f2 = x => (x == null || !Number.isFinite(x) ? '–' : (x >= 0 ? '+' : '−') + Math.abs(x).toFixed(2));
const f0 = x => (x == null || !Number.isFinite(x) ? '–' : (x >= 0 ? '+$' : '−$') + Math.abs(Math.round(x)));
const pc = x => (x * 100).toFixed(0) + '%';
export function report(sum, meta) {
  const L = [];
  const order = PLACEMENTS.map(p => p[0]);
  const sortC = (a, b) => a.symbol.localeCompare(b.symbol) || order.indexOf(a.place) - order.indexOf(b.place) || EXITS.indexOf(a.exit) - EXITS.indexOf(b.exit);
  L.push('# 0DTE debit verticals on ThetaData quotes: engine placement vs credit-spread placement', '');
  L.push(`Entry ${meta.entry} ET · ${meta.days} symbol-days · ${meta.from} to ${meta.to} · $0.65 a leg each way · natural fills unless marked · R = P&L ÷ debit`, '');
  L.push('Placement: itm25_w1 = long 0.25 EM ITM, 1 EM wide (engine + buffer) · atm_w0.5 / atm_w1 = long ATM, 0.5 / 1 EM wide (engine shape) · atm_fix = ATM, credit width · otm0.5_fix / otm1_fix = long 0.5 / 1 EM OTM, credit width (credit-spread logic).', '');
  const table = (title, cells, note) => {
    L.push(`## ${title}`, '', note, '', '| Symbol | Placement | Exit | n | Win | Debit / width | Mean R | 95% range | t | Mean $/ct | Worst $/ct |', '|---|---|---|---|---|---|---|---|---|---|---|');
    for (const c of cells.filter(x => x.fill === 'natural' && x.n >= 30).sort(sortC)) {
      L.push(`| ${c.symbol} | ${c.place} | ${c.exit} | ${c.n} | ${pc(c.winRate)} | ${pc(c.debitPct)} | ${f2(c.mean)} | ${f2(c.lo)} to ${f2(c.hi)} | ${c.t.toFixed(1)} | ${f0(c.meanPnl)} | ${f0(c.worstPnl)} |`);
    }
    L.push('');
  };
  table('With the first hour (bull call after an up first hour, bear put after a down one)', sum.bothWith, 'The engine\'s fallback side rule; the fair test of placement when the direction call is made.');
  table('Both sides every day (no direction call)', sum.both, 'Each day counts twice (a bull call and a bear put): measures what the placement costs in spread and premium, not direction.');
  L.push('## Mid fills, with the first hour, held to expiry', '', '| Symbol | Placement | n | Mean R | t | Mean $/ct |', '|---|---|---|---|---|---|');
  for (const c of sum.bothWith.filter(x => x.fill === 'mid' && x.exit === 'expiry' && x.n >= 30).sort(sortC)) L.push(`| ${c.symbol} | ${c.place} | ${c.n} | ${f2(c.mean)} | ${c.t.toFixed(1)} | ${f0(c.meanPnl)} |`);
  L.push('', `## Walk-forward (with the first hour, natural): best placement + exit in-sample (before ${sum.cut}), then out-of-sample`, '', '| Symbol | Picked | IS mean R | OOS mean R | OOS 95% range | OOS n |', '|---|---|---|---|---|---|');
  for (const sym of [...new Set(sum.ins.map(c => c.symbol))]) {
    const pool = sum.ins.filter(c => c.symbol === sym && c.fill === 'natural' && c.n >= 30);
    if (!pool.length) continue;
    const best = pool.reduce((a, b) => (b.mean > a.mean ? b : a));
    const o = sum.oos.find(c => c.symbol === sym && c.place === best.place && c.exit === best.exit && c.fill === 'natural');
    L.push(`| ${sym} | ${best.place} ${best.exit} | ${f2(best.mean)} | ${o ? f2(o.mean) : '–'} | ${o ? `${f2(o.lo)} to ${f2(o.hi)}` : '–'} | ${o ? o.n : 0} |`);
  }
  L.push('');
  return L.join('\n');
}

// ---- chunks ----
function findDirs(root) {
  const out = [];
  const walk = d => { if (existsSync(path.join(d, 'trades.csv'))) out.push(d); for (const e of readdirSync(d)) { const p = path.join(d, e); if (statSync(p).isDirectory()) walk(p); } };
  walk(root); return out;
}
const HEAD = 'symbol,date,side,place,hour,exit,fill,entryNet,exitNet,exitAt,reason,pnl,maxLoss,R,width,debitPct';
function readChunks(dirs) {
  const m = new Map();
  for (const d of dirs) {
    const [, ...tl] = readFileSync(path.join(d, 'trades.csv'), 'utf8').trim().split('\n');
    for (const line of tl) {
      if (!line) continue;
      const [symbol, date, side, place, hour, exit, fill, entryNet, exitNet, exitAt, reason, pnl, maxLoss, R, width, debitPct] = line.split(',');
      const r = { symbol, date, side, place, hour, exit, fill, entryNet: +entryNet, exitNet: +exitNet, exitAt, reason, pnl: +pnl, maxLoss: +maxLoss, R: +R, width: +width, debitPct: +debitPct };
      m.set(`${date}|${keyOf(r)}`, r);
    }
  }
  return [...m.values()];
}
function writeSummary(rows, extra) {
  const sum = summarise(rows);
  const dates = rows.map(r => r.date).sort();
  const days = new Set(rows.map(r => `${r.symbol}|${r.date}`)).size;
  const meta = { entry: ENTRY, days, from: dates[0], to: dates.at(-1), trades: rows.length, ...extra };
  mkdirSync(OUT, { recursive: true });
  writeFileSync(path.join(OUT, 'summary.json'), JSON.stringify({ meta, ...sum }));
  writeFileSync(path.join(OUT, 'summary.md'), report(sum, meta));
  return meta;
}

async function main() {
  if (MERGE) {
    const dirs = String(MERGE).split(',').flatMap(findDirs);
    const rows = readChunks(dirs);
    const meta = writeSummary(rows, { chunks: dirs.length });
    console.log(`merged ${dirs.length} chunks · ${meta.days} symbol-days · ${rows.length} trades · ${OUT}`);
    return;
  }
  const rows = [];
  let next = null, days = 0, skipped = 0;
  const t0 = Date.now();
  for (const symbol of SYMBOLS) {
    let files;
    try { files = readdirSync(path.join(DIR, '0dte', symbol)).filter(f => f.endsWith('.csv.gz')).map(f => f.slice(0, 10)).filter(d => d >= FROM && d <= TO).sort(); }
    catch { console.error(`no 0dte folder for ${symbol}`); continue; }
    for (const date of files) {
      if (BUDGET && (Date.now() - t0) / 1000 > BUDGET) { next = `${symbol} ${date}`; break; }
      let day;
      try { day = loadDay({ dir: DIR, kind: '0dte', symbol, date }); } catch (e) { skipped++; continue; }
      if (!day) continue;
      const r = runDay(day, symbol);
      if (!r.info) { skipped++; continue; }
      rows.push(...r.rows); days++;
    }
    if (next) break;
  }
  mkdirSync(OUT, { recursive: true });
  writeFileSync(path.join(OUT, 'trades.csv'), HEAD + '\n' + rows.map(r => [r.symbol, r.date, r.side, r.place, r.hour, r.exit, r.fill, r.entryNet, r.exitNet, r.exitAt, r.reason, r.pnl, r.maxLoss, r.R.toFixed(4), r.width, r.debitPct.toFixed(4)].join(',')).join('\n') + '\n');
  writeSummary(rows, { skipped });
  console.log(`done · ${days} days (${skipped} skipped) · ${rows.length} trades · ${Math.round((Date.now() - t0) / 1000)} s · ${OUT}`);
  if (next) console.log(`next ${next}`);
}

if (process.argv[1] && import.meta.url.endsWith(path.basename(process.argv[1]))) main();
