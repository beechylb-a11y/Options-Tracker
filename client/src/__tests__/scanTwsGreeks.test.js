/* Autotrack scans fetch TWS greeks (Dec 2026): every 0DTE scan verdict carries the same
   gamma reading as a ticket with fetched greeks, and the gamma test counts the ones the
   live gate would have stopped. */
import { describe, it, expect } from 'vitest';
import { computeScan } from '../utils/multiScan.js';
import { recordScanResults } from '../utils/scanRecord.js';
import { twsGreeksOf } from '../engine/scanShadow.js';
import { tradingSession } from '../engine/session.js';
import { gammaEffect } from '../engine/suggest.js';

const D0 = { price: 6800, high: 6812, low: 6788, cashOpen: 6795, em: 52, vix: 16, vix1d: 13.5, atr: 61, atr5: 6.5, atr2h: 22,
  vwap5: 6801, vwap5_30: 6800, vwapRoll30: 6800, vwapRoll30Prior: 6799, priorDayClose: 6790, esClose: 6805, esOvernightHigh: 6820, esOvernightLow: 6780, esEM: 50 };
const AT = new Date('2026-11-30T18:00:00Z');   // 13:00 ET Monday

function fakeBridge({ greeks = true, gamma = -1.2, theta = 300 } = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push(url);
    const ok = j => ({ ok: true, status: 200, json: async () => j });
    if (url.includes('/api/listed-strikes')) {
      const ks = Array.from({ length: 81 }, (_, i) => 6600 + i * 5);
      return ok({ calls: ks, puts: ks });
    }
    if (url.includes('/api/quotes')) {
      const { contracts } = JSON.parse(init.body);
      return ok({ quotes: contracts.map(c => ({ ...c, bid: 1.0, ask: 1.2 })) });
    }
    if (url.includes('/api/option-greeks')) {
      if (!greeks) return ok({ error: 'no greeks' });
      const legs = JSON.parse(decodeURIComponent(url.split('legs=')[1]));
      return ok({ net: { delta: -3, gamma, theta, vega: -20 }, greekSource: 'model', dataType: 'realtime', asOf: AT.toISOString(),
        legs: legs.map(l => ({ ...l, greeks: { delta: 0.3, gamma: 0.01, theta: -2, iv: 14, optPrice: 1.1, tickType: 13 } })) });
    }
    return ok({});
  };
  return { fetchImpl, calls };
}

describe('autotrack scans with TWS greeks', () => {
  const results = computeScan('0dte', ['SPX'], { SPX: D0 }, { session: tradingSession(AT) });

  it('reads the bridge answer into a net and leg rows', () => {
    expect(twsGreeksOf({ error: 'x' })).toBeNull();
    expect(twsGreeksOf({ net: { gamma: 0, theta: 10 } })).toBeNull();
    const g = twsGreeksOf({ net: { delta: 1, gamma: -2, theta: 50, vega: 3 }, greekSource: 'model', legs: [{ strike: 1, right: 'c', qty: -1, greeks: { delta: 0.5, gamma: 0.1, theta: -1, iv: 20, tickType: 13 } }] });
    expect(g.net).toMatchObject({ gamma: -2, theta: 50 });
    expect(g.legRows[0]).toMatchObject({ right: 'C', qty: -1, tickType: 13 });
  });

  it('records TWS greeks, the modelled check beside them, and the full-day move cost', async () => {
    const { fetchImpl, calls } = fakeBridge({ gamma: -1.2, theta: 300 });
    const r = await recordScanResults({ mode: '0dte', results, bridgeUrl: 'http://b', source: 'scan-auto', now: AT, scanAt: AT, fetchImpl, greeks: true });
    expect(calls.filter(u => u.includes('/api/option-greeks')).length).toBe(r.rows.length);
    expect(r.greeks).toBe(r.rows.length);
    const row = r.rows[0];
    expect(row.inputs.gammaCheck.basis).toBe('tws');
    expect(row.inputs.gammaCheck.legs.length).toBeGreaterThan(0);
    expect(row.inputs.gammaModel.basis).toBe('model');
    expect(row.inputs.gamma).toBe(-1.2);
    expect(row.moveCost).toBeGreaterThan(0);
    expect(typeof row.inputs.gammaCheck.wouldBlock).toBe('boolean');
  });

  it('flags a structure the live gate would have stopped', async () => {
    const { fetchImpl } = fakeBridge({ gamma: -20, theta: 40 });
    const r = await recordScanResults({ mode: '0dte', results, bridgeUrl: 'http://b', source: 'scan-auto', now: AT, scanAt: AT, fetchImpl, greeks: true });
    const row = r.rows[0];
    expect(row.inputs.gammaCheck.wouldBlock).toBe(!/Bull call|Bear put|Reversed/.test(row.strategy));
  });

  it('keeps the modelled check when TWS gives no greeks, and asks nothing when greeks is off', async () => {
    const off = fakeBridge();
    const r0 = await recordScanResults({ mode: '0dte', results, bridgeUrl: 'http://b', source: 'scan-app', now: AT, scanAt: AT, fetchImpl: off.fetchImpl });
    expect(off.calls.some(u => u.includes('/api/option-greeks'))).toBe(false);
    expect(r0.rows[0].inputs.gammaCheck.basis).toBe('model');
    expect(r0.rows[0].moveCost).toBeNull();
    const none = fakeBridge({ greeks: false });
    const r1 = await recordScanResults({ mode: '0dte', results, bridgeUrl: 'http://b', source: 'scan-auto', now: AT, scanAt: AT, fetchImpl: none.fetchImpl, greeks: true });
    expect(r1.rows[0].inputs.gammaCheck.basis).toBe('model');
    expect(r1.greeks).toBe(0);
  });
});

describe('the gamma test counts would-have-blocked scan verdicts', () => {
  const FLY = [{ strike: 5990, right: 'C', qty: 1 }, { strike: 6000, right: 'C', qty: -2 }, { strike: 6010, right: 'C', qty: 1 }];
  const row = (d, wouldBlock, pnl) => ({
    session_date: d, first_seen: `${d}T15:00:00Z`, engine: '0DTE', strategy: 'Asymmetric butterfly', blockers: null, legs: FLY, entry_net: -4,
    settled_at: `${d}T21:00:00Z`, pnl_per_ct: pnl, managed_at: `${d}T21:00:00Z`, pnl_managed: pnl / 2,
    inputs: { gamma: -3, theta: 300, gammaCheck: { basis: 'tws', wouldBlock } },
  });
  it('treats a TWS-greeks scan the gate would have stopped as blocked', () => {
    const days = Array.from({ length: 12 }, (_, i) => `2026-11-${String(1 + i).padStart(2, '0')}`);
    const e = gammaEffect(days.flatMap(d => [row(d, true, 150), row(d, false, -50)]));
    expect(e[0].G).toBe(12);
    expect(e[0].ready).toBe(false);          // under 20 sessions, but both sides counted
    expect(e[0].need).toBeGreaterThan(0);
  });
});
