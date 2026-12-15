// node --import ./bridge/autotrack/hook.mjs --test tools/theta-45dte-strikes.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { black76, parseChain, forwardOf } from './theta-45dte-score.mjs';
import { deltasOf, buildSide, price } from './theta-45dte-strikes.mjs';

function chain(F = 500, vol = 0.2, T = 45 / 365) {
  const rows = ['symbol,expiration,strike,right,timestamp,bid_size,bid_exchange,bid,bid_condition,ask_size,ask_exchange,ask,ask_condition'];
  for (let k = 400; k <= 600; k += 5) for (const [name, r] of [['CALL', 'C'], ['PUT', 'P']]) {
    const p = black76(F, k, T, vol, r);
    rows.push(`SPY,2024-04-20,${k}.0,${name},2024-03-06T15:45:00.000-0500,10,1,${Math.max(0, p - 0.02).toFixed(4)},50,10,1,${(p + 0.02).toFixed(4)},50`);
  }
  return parseChain(rows.join('\n')).expiries.get('20240420');
}

test('deltas fall away from the money on both sides', () => {
  const ex = chain(), F = forwardOf(ex);
  const puts = deltasOf(ex, F, 45 / 365, 'P'), calls = deltasOf(ex, F, 45 / 365, 'C');
  assert.ok(puts.every(x => x.k < F) && calls.every(x => x.k > F));
  assert.ok(puts[0].delta < puts[puts.length - 1].delta);           // further out, smaller delta
  assert.ok(calls[0].delta > calls[calls.length - 1].delta);
});

test('a side is short at the delta and long a wing further out, for a credit', () => {
  const ex = chain(), F = forwardOf(ex), T = 45 / 365;
  const put = buildSide(ex, F, T, 'P', 0.2, 20), call = buildSide(ex, F, T, 'C', 0.2, 20);
  assert.ok(Math.abs(put.shortDelta - 0.2) < 0.04 && put.shortK < F);
  assert.equal(put.width, 20);
  assert.ok(call.shortK > F && call.legs[1].strike === call.shortK + 20);
  const p = price(ex, put.legs);
  assert.ok(p.open > 0 && -p.mark > p.open);                       // the touch pays less than mid
  assert.ok(Math.abs(p.spread - 0.08) < 1e-6);                     // two legs, four cents each
  assert.equal(buildSide(ex, F, T, 'P', 0.9, 20), null);           // no out-of-the-money strike near 90 delta
});
