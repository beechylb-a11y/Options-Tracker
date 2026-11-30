// node --test tools/theta-debit-backtest.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadDay } from './theta/quotes.mjs';
import { debitLegs, runDay, summarise, report, PLACEMENTS, EXITS } from './theta-debit-backtest.mjs';

const HEAD = 'symbol,expiration,strike,right,timestamp,bid_size,bid_exchange,bid,bid_condition,ask_size,ask_exchange,ask,ask_condition';
// Parity-consistent quotes; the forward drifts F0 → F1 through the day.
function day(date, { F0 = 7300, F1 = 7330, step = 5 } = {}) {
  const rows = [HEAD];
  for (let m = 9 * 60 + 30; m <= 16 * 60; m += 1) {
    const f = (m - 570) / 390, F = F0 + (F1 - F0) * f, s = 30 * Math.sqrt(Math.max(0.02, 1 - f));
    for (let k = 7150; k <= 7450; k += step) {
      const tv = 0.4 * s * Math.exp(-((k - F) ** 2) / (2 * s * s)) + 0.05;
      const c = Math.max(0, F - k) + tv, p = Math.max(0, k - F) + tv;
      const t = `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
      for (const [r, v] of [['CALL', c], ['PUT', p]]) rows.push(`SPXW,${date},${k}.0,${r},${date}T${t}:00.000-0500,1,5,${Math.max(0, v - 0.05).toFixed(2)},50,1,5,${(v + 0.05).toFixed(2)},50`);
    }
  }
  return rows.join('\n');
}
function fixture() {
  const dir = mkdtempSync(path.join(tmpdir(), 'dbt-'));
  mkdirSync(path.join(dir, '0dte', 'SPXW'), { recursive: true });
  writeFileSync(path.join(dir, '0dte', 'SPXW', '2026-11-17.csv.gz'), gzipSync(day('2026-11-17')));
  return dir;
}
const KS = Array.from({ length: 61 }, (_, i) => 7150 + i * 5);

test('debit legs: ITM / ATM / OTM long, EM or fixed width, both sides', () => {
  assert.deepEqual(debitLegs(KS, 'call', 7302, 20, 0, 1.0, 20), [{ qty: 1, strike: 7300, right: 'C' }, { qty: -1, strike: 7320, right: 'C' }]);
  assert.deepEqual(debitLegs(KS, 'call', 7302, 20, -0.25, 1.0, 20).map(l => l.strike), [7295, 7315]);      // long 5 ITM
  assert.deepEqual(debitLegs(KS, 'call', 7302, 20, 1.0, 'fix', 20).map(l => l.strike), [7320, 7340]);      // credit logic
  assert.deepEqual(debitLegs(KS, 'put', 7302, 20, 0.5, 'fix', 20).map(l => l.strike), [7290, 7270]);
  assert.deepEqual(debitLegs(KS, 'put', 7302, 20, 0, 0.1, 20).map(l => l.strike), [7300, 7295]);            // at least one step wide
  assert.equal(debitLegs([], 'call', 7302, 20, 0, 1, 20), null);
});

test('a rising day: bull calls win, bear puts lose, the first hour points up', () => {
  const d = loadDay({ dir: fixture(), symbol: 'SPXW', date: '2026-11-17' });
  const { info, rows } = runDay(d, 'SPXW', '10:30');
  assert.equal(info.firstHour, 1);
  assert.equal(rows.length, 2 * PLACEMENTS.length * EXITS.length * 2);
  assert.ok(rows.filter(r => r.side === 'call').every(r => r.hour === 'with'));
  const exp = (side, place) => rows.find(r => r.side === side && r.place === place && r.exit === 'expiry' && r.fill === 'mid');
  assert.ok(exp('call', 'atm_w1').pnl > 0, 'bull call ATM wins on +30');
  assert.ok(exp('put', 'atm_w1').pnl < 0, 'bear put loses');
  assert.ok(rows.every(r => r.maxLoss > 0 && r.debitPct > 0 && r.debitPct < 1));
  // natural costs more than mid; commission is in the P&L
  const nat = rows.find(r => r.side === 'call' && r.place === 'atm_fix' && r.exit === 'expiry' && r.fill === 'natural');
  assert.ok(nat.entryNet < exp('call', 'atm_fix').entryNet);
});

test('summary and report', () => {
  const d = loadDay({ dir: fixture(), symbol: 'SPXW', date: '2026-11-17' });
  const { rows } = runDay(d, 'SPXW', '10:30');
  const many = Array.from({ length: 40 }, (_, i) => rows.map(r => ({ ...r, date: `2026-0${1 + Math.floor(i / 20)}-${String(1 + (i % 20)).padStart(2, '0')}` }))).flat();
  const s = summarise(many);
  assert.ok(s.bothWith.some(c => c.place === 'otm1_fix' && c.n === 40));
  const md = report(s, { entry: '10:30', days: 40, from: '2026-01-01', to: '2026-02-20' });
  assert.match(md, /With the first hour/);
  assert.match(md, /otm1_fix/);
});
