// node --import ./bridge/autotrack/hook.mjs --test tools/theta-45dte-score.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { black76, impliedVol, parseChain, forwardOf, atmIv, volOf, thetaOf } from './theta-45dte-score.mjs';
import { monthBoot, spearman, parseCsv, summarise } from './theta-45dte-score-summary.mjs';

// A flat-vol chain: every expiry priced with Black-76 at `vol` on forward F.
function chainCsv(today, exps, F = 500, vol = 0.2) {
  const rows = ['symbol,expiration,strike,right,timestamp,bid_size,bid_exchange,bid,bid_condition,ask_size,ask_exchange,ask,ask_condition'];
  const t0 = Date.UTC(+today.slice(0, 4), +today.slice(5, 7) - 1, +today.slice(8, 10));
  for (const e of exps) {
    const T = (Date.UTC(+e.slice(0, 4), +e.slice(5, 7) - 1, +e.slice(8, 10)) - t0) / 86400000 / 365;
    for (let k = 440; k <= 560; k += 5) for (const [name, r] of [['CALL', 'C'], ['PUT', 'P']]) {
      const p = black76(F, k, T, vol, r);
      rows.push(`SPY,${e},${k}.0,${name},${today}T15:45:00.000-0500,10,1,${Math.max(0, p - 0.02).toFixed(4)},50,10,1,${(p + 0.02).toFixed(4)},50`);
    }
  }
  return rows.join('\n');
}

test('implied vol inverts Black-76', () => {
  const p = black76(500, 510, 45 / 365, 0.22, 'C');
  assert.ok(Math.abs(impliedVol(p, 500, 510, 45 / 365, 'C') - 0.22) < 1e-6);
  assert.equal(impliedVol(0.5, 500, 480, 45 / 365, 'C'), null);       // under intrinsic
});

test('reads the forward and the ATM vol back off a chain', () => {
  const ch = parseChain(chainCsv('2024-03-06', ['2024-03-08', '2024-04-05', '2024-04-19', '2024-05-03']));
  assert.equal(ch.expiries.size, 4);
  assert.ok(Math.abs(forwardOf(ch.expiries.get('20240419')) - 500) < 0.05);
  assert.ok(Math.abs(atmIv(ch.expiries.get('20240419'), 44 / 365) - 20) < 0.3);
  const v = volOf(ch, '20240306');
  assert.equal(v.e45, '20240419');
  assert.equal(v.e30, '20240405');
  assert.ok(Math.abs(v.price - 500) < 0.05);
  // Flat vol in, flat term out: the 90-day extrapolation stays at 20.
  assert.ok(Math.abs(v.ivBack - 20) < 0.5, `ivBack ${v.ivBack}`);
});

test('a short put spread collects theta; a calendar collects it on two expiries', () => {
  const ch = parseChain(chainCsv('2024-03-06', ['2024-04-05', '2024-05-03']));
  const credit = thetaOf(ch, [{ strike: 480, right: 'P', qty: -1 }, { strike: 470, right: 'P', qty: 1 }], '20240405', '20240306');
  assert.ok(credit > 0);
  const cal = thetaOf(ch, [{ strike: 500, right: 'C', qty: 1, expiry: '20240503' }, { strike: 500, right: 'C', qty: -1 }], '20240405', '20240306');
  assert.ok(cal > 0);
});

test('the month bootstrap keeps a month together, and the summary runs', () => {
  const rows = [];
  for (let m = 1; m <= 12; m++) for (let d = 1; d <= 10; d++) rows.push({ date: `2024-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`, r: m % 2 ? 0.1 : -0.1 });
  const b = monthBoot(rows, x => x.r);
  assert.equal(b.months, 12);
  assert.ok(Math.abs(b.m) < 1e-9);
  assert.ok(b.lo < 0 && b.hi > 0);
  assert.ok(Math.abs(spearman([1, 2, 3, 4], [2, 4, 6, 9]) - 1) < 1e-9);
  const csv = 'date,symbol,structure,pick,regime,score,scoreG,tEff,tEffPts,rNat,rMid,ivhv,ivr,risk,pnlNat,spread\n'
    + rows.map((x, i) => `${x.date},SPY,Credit spread,1,Neutral,${50 + (i % 30)},${48 + (i % 30)},0.004,0,${x.r},${x.r + 0.02},0.9,40,400,10,0.05`).join('\n');
  const md = summarise(parseCsv(csv));
  assert.match(md, /A floor on the pick/);
  assert.match(md, /Theta efficiency/);
});
