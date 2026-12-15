/* 45DTE scans (16 Dec 2026, claude/45dte-pass-no-greeks-dec2026.md):
   1. the 75 edge floor is 0DTE's — a 45DTE scan or ticket passes only under the engine's own "No setup" line;
   2. a blank max-loss chance says why, never "no greeks";
   3. a calendar or diagonal is recorded on two expiries, quoted and marked on both;
   4. autotrack fetches TWS greeks for 45DTE structures and records the score with them beside the scan's. */
import { describe, it, expect } from 'vitest';
import { computeScan } from '../utils/multiScan.js';
import { recordScanResults, quotesFor } from '../utils/scanRecord.js';
import { scanCategory, scanVerdict, snapLegs, comboFromQuotes, sumGreeks, twsGreeksOf, score45WithGreeks } from '../engine/scanShadow.js';
import { edgeTooLow, edgePassVerdict, edgeFloorOf, EDGE_PASS_BELOW, EDGE_PASS_BELOW_45 } from '../engine/edgeGate.js';
import { pmlBlank } from '../engine/pmlBlank.js';
import { legsKey, isTimeSpreadLegs, isCollapsedLegs, maxLossPerCt, withLegExpiries, fairNet45 } from '../engine/shadow.js';
import { managed45, maxProfitPS } from '../engine/managed.js';
import { initTrack, stepTrack } from '../engine/realMarks.js';
import { contractsOf, rowsToMark } from '../../../bridge/autotrack/plan.js';

const AT = new Date('2026-12-08T16:03:00Z');   // 11:03 ET Tuesday
// "Premium cheap" (IV under HV): the regime of 4–15 Dec, where calendars rank first.
const CHEAP = { price: 350.45, vix: 23.3, ivr: 51, iv: 24, hv: 29, ivFront: 23, ivBack: 25, outlook: 'neutral' };
const RICH = { price: 700, vix: 18, ivr: 65, iv: 22, hv: 16, ivFront: 20, ivBack: 23, outlook: 'neutral' };

function fakeBridge({ greeks = true } = {}) {
  const calls = [];
  const exps = ['20261218', '20270115', '20270122', '20270129', '20270219', '20270305', '20270319'];
  const fetchImpl = async (url, init = {}) => {
    calls.push(url);
    const ok = j => ({ ok: true, status: 200, json: async () => j });
    if (url.includes('/api/option-chain')) return ok({ expirations: exps });
    if (url.includes('/api/listed-strikes')) {
      const ks = Array.from({ length: 161 }, (_, i) => 300 + i * 5);
      return ok({ calls: ks, puts: ks });
    }
    if (url.includes('/api/quotes')) {
      const { contracts } = JSON.parse(init.body);
      // A later expiry is worth more: the calendar costs a real debit.
      return ok({ quotes: contracts.map(c => { const far = c.expiry > '20270122'; return { ...c, bid: far ? 16.0 : 12.8, ask: far ? 16.6 : 13.4 }; }) });
    }
    if (url.includes('/api/option-greeks')) {
      if (!greeks) return ok({ error: 'no greeks' });
      const legs = JSON.parse(decodeURIComponent(url.split('legs=')[1]));
      const exp = /expiry=(\d+)/.exec(url)[1];
      const spot = url.includes('SPY') ? 700 : 350;   // options near the money decay and curve most
      const per = l => ({ delta: l.right === 'C' ? 0.3 : -0.3, gamma: 0.02 - Math.min(0.015, Math.abs(l.strike - spot) / 5000), theta: (exp > '20270122' ? -0.08 : -0.12) + Math.min(0.07, Math.abs(l.strike - spot) / 1500), vega: 0.4, iv: 24, optPrice: 13, tickType: 13 });
      const net = { delta: 0, gamma: 0, theta: 0, vega: 0 };
      for (const l of legs) for (const k of Object.keys(net)) net[k] += per(l)[k] * l.qty * 100;
      return ok({ net, greekSource: 'model', dataType: 'realtime', legs: legs.map(l => ({ ...l, greeks: per(l) })) });
    }
    return ok({});
  };
  return { fetchImpl, calls };
}

describe('1 · the 75 floor is 0DTE only', () => {
  it('keeps 75 for 0DTE and the engine\'s own 50 for 45DTE', () => {
    expect(edgeFloorOf('0DTE')).toBe(EDGE_PASS_BELOW);
    expect(edgeFloorOf('45DTE')).toBe(EDGE_PASS_BELOW_45);
    expect(edgeFloorOf('45dte')).toBe(50);
    expect(edgeTooLow(63, '0DTE')).toBe(true);
    expect(edgeTooLow(63)).toBe(true);                 // no engine named: the strict one
    expect(edgeTooLow(63, '45DTE')).toBe(false);
    expect(edgeTooLow(48, '45DTE')).toBe(true);
  });
  it('a 45DTE scan at 63 is a trade again; at 63 a 0DTE scan still passes', () => {
    const b = { setup: 'B Setup', setupScore: 63, bestRating: 'GOOD', blockers: [], warnings: ['B setup (63/100) — half Kelly'] };
    expect(scanCategory(b, '45dte')).toBe('trade');
    expect(scanVerdict(b, '45dte')).toBe('Trade with caution');
    expect(scanCategory(b, '0dte')).toBe('pass');
    expect(scanCategory({ ...b, setup: 'No setup', setupScore: 44 }, '45dte')).toBe('pass');
    expect(scanVerdict({ ...b, setup: 'No setup', setupScore: 44 }, '45dte')).toBe('No setup');
  });
  it('the ticket verdict names the right line', () => {
    expect(edgePassVerdict(63, '45DTE')).toBeNull();
    expect(edgePassVerdict(44, '45DTE').sub).toMatch(/under 50/);
    expect(edgePassVerdict(63, '0DTE').sub).toMatch(/under 75/);
  });
  it('the real scan in a premium-cheap regime is not a blanket pass', () => {
    const [x] = computeScan('45dte', ['AAPL'], { AAPL: CHEAP });
    expect(x.result.setupScore).toBeGreaterThanOrEqual(50);
    expect(x.result.setupScore).toBeLessThan(75);
    expect(scanCategory(x.result, '45dte')).toBe('trade');
  });
});

describe('2 · a blank max-loss chance says why', () => {
  it('never says "no greeks"', () => {
    for (const s of ['Calendar spread', 'Diagonal spread', 'Long Condor - Reversed', 'Short strangle', 'Credit spread', ''])
      expect(pmlBlank(s).v).not.toMatch(/greeks/i);
    expect(pmlBlank('Calendar spread').v).toBe('not computed');
    expect(pmlBlank('Diagonal spread').sub).toMatch(/debit/);
    expect(pmlBlank('Short put').v).toBe('no limit');
    expect(pmlBlank('Credit spread').sub).toMatch(/price and IV/);
  });
});

describe('3 · calendars and diagonals on two expiries', () => {
  it('gives the back-month leg its expiry and keeps the two legs apart', () => {
    const eng = [{ label: 'Long call (back month)', strike: 350 }, { label: 'Short call (front month)', strike: 350 }];
    const flat = [{ strike: 350, right: 'C', qty: 1 }, { strike: 350, right: 'C', qty: -1 }];
    expect(isCollapsedLegs(flat)).toBe(true);
    const legs = withLegExpiries(flat, eng, { near: '20270122', far: '20270219' });
    expect(legs[0].expiry).toBe('20270219');
    expect(legs[1].expiry).toBeUndefined();
    expect(isCollapsedLegs(legs)).toBe(false);
    expect(isTimeSpreadLegs(legs)).toBe(true);
    expect(legsKey(legs)).toBe('+1350C@20270219 -1350C');
    expect(isTimeSpreadLegs([{ strike: 1, right: 'P', qty: 1 }, { strike: 2, right: 'P', qty: -1 }])).toBe(false);
  });
  it('risks the debit, and targets a share of the debit', () => {
    const legs = [{ strike: 350, right: 'C', qty: 1, expiry: '20270219' }, { strike: 350, right: 'C', qty: -1 }];
    expect(maxLossPerCt(legs, -3.2)).toBe(320);
    expect(maxLossPerCt(legs, 0.4)).toBeNull();
    expect(maxProfitPS(legs, -3.2)).toBe(3.2);
    expect(maxLossPerCt([{ strike: 350, right: 'C', qty: 1 }, { strike: 350, right: 'C', qty: -1 }], -0.25)).toBeNull();
  });
  it('prices the back month on its own days', () => {
    const legs = [{ strike: 350, right: 'C', qty: 1, expiry: '20270219' }, { strike: 350, right: 'C', qty: -1 }];
    const net = fairNet45(legs, 350, 24, 45, 'AAPL', '20270122');
    expect(net).toBeLessThan(-1);                       // a debit: the later expiry is worth more
    expect(fairNet45([{ strike: 350, right: 'C', qty: 1 }, { strike: 350, right: 'C', qty: -1 }], 350, 24, 45, 'AAPL', '20270122')).toBeCloseTo(0, 6);
  });
  it('snaps each leg to its own expiry\'s strikes and keeps a calendar on one strike', () => {
    const legs = [{ strike: 352, right: 'C', qty: 1, expiry: 'F' }, { strike: 352, right: 'C', qty: -1 }];
    const near = { calls: [350, 351, 352, 353, 355], puts: [] }, far = { calls: [345, 350, 355], puts: [] };
    const s = snapLegs(legs, near, 352, 0.02, far);
    expect(s.ok).toBe(true);
    expect(s.legs.map(l => l.strike)).toEqual([350, 350]);
    expect(s.legs[0].expiry).toBe('F');
    const none = snapLegs(legs, { calls: [352], puts: [] }, 352, 0.02, { calls: [345, 355], puts: [] });
    expect(none.ok).toBe(false);                        // no strike both expiries list
  });
  it('quotes the two expiries and marks the difference', () => {
    const map = new Map([['AAPL|20270122|350|C', { bid: 12.8, ask: 13.4 }], ['AAPL|20270219|350|C', { bid: 16.0, ask: 16.6 }]]);
    const legs = [{ strike: 350, right: 'C', qty: 1, expiry: '20270219' }, { strike: 350, right: 'C', qty: -1 }];
    const c = comboFromQuotes(legs, quotesFor(map, 'AAPL', '20270122'));
    expect(c.ok).toBe(true);
    expect(c.mark).toBeCloseTo(3.2, 6);                 // 16.3 − 13.1
    expect(c.open).toBeCloseTo(-3.8, 6);                // buy 16.6, sell 12.8
    expect(c.legs[0].expiry).toBe('20270219');
    // The same contract twice, as it was stored before: nothing.
    expect(comboFromQuotes([{ strike: 350, right: 'C', qty: 1 }, { strike: 350, right: 'C', qty: -1 }], quotesFor(map, 'AAPL', '20270122')).mark).toBe(0);
  });
  it('records a scanned calendar with both expiries and a real debit', async () => {
    const results = computeScan('45dte', ['AAPL'], { AAPL: CHEAP });
    expect(results[0].result.legStrat).toBe('Calendar spread');
    const { fetchImpl, calls } = fakeBridge();
    const r = await recordScanResults({ mode: '45dte', results, bridgeUrl: 'http://b', source: 'scan-auto', now: AT, scanAt: AT, fetchImpl });
    const row = r.rows[0];
    expect(row.expiry).toBe('20270122');                // the short, 45 days out
    const far = row.legs.find(l => l.expiry);
    expect(far.expiry).toBe('20270219');                // the long, about a month later
    expect(far.qty).toBe(1);
    expect(row.legs.filter(l => !l.expiry).length).toBe(1);
    expect(calls.filter(u => u.includes('/api/listed-strikes')).length).toBe(2);
    expect(row.entrySource).toBe('quote');
    expect(row.entryNet).toBeCloseTo(-3.8, 6);
    expect(row.inputs.scan.quote.mid).toBeCloseTo(-3.2, 6);
    expect(row.sig).toContain('@20270219');
    expect(row.category).toBe('trade');
  });
  it('autotrack asks for both contracts and the track moves with the spread', () => {
    const row = { engine: '45DTE', underlying: 'AAPL', strategy: 'Calendar spread', expiry: '20270122',
      legs: [{ strike: 350, right: 'C', qty: 1, expiry: '20270219' }, { strike: 350, right: 'C', qty: -1 }],
      inputs: { scan: { quote: { open: -3.8, mid: -3.2, spread: 1.2, at: AT.toISOString() } } } };
    expect(contractsOf([row]).map(c => c.expiry).sort()).toEqual(['20270122', '20270219']);
    const old = { ...row, legs: [{ strike: 350, right: 'C', qty: 1 }, { strike: 350, right: 'C', qty: -1 }] };
    expect(rowsToMark([row, old], { min: 11 * 60 + 15, ymd: '20261209' })).toEqual([row]);   // the collapsed one is not worth a quote
    const map = new Map([['AAPL|20270122|350|C', { bid: 11.0, ask: 11.4 }], ['AAPL|20270219|350|C', { bid: 15.2, ask: 15.6 }]]);
    const combo = comboFromQuotes(row.legs, quotesFor(map, 'AAPL', '20270122'));
    let tr = initTrack(row, combo, new Date('2026-12-09T16:15:00Z'));
    tr = stepTrack(tr, row, combo, new Date('2026-12-09T16:15:00Z'));
    expect(tr.path[0][1]).toBe(420);                    // 15.4 − 11.2
    expect(tr.mfe).toBeCloseTo(1.0, 6);                 // 4.20 against a 3.20 mid entry
    expect(tr.exits.mid.reason).toBe('target');         // 25% of the debit
  });
  it('is not settled on one flat IV', () => {
    const row = { engine: '45DTE', strategy: 'Calendar spread', expiry: '20270122', session_date: '2026-12-08', entry_net: -3.8, inputs: { iv: 24 },
      legs: [{ strike: 350, right: 'C', qty: 1, expiry: '20270219' }, { strike: 350, right: 'C', qty: -1 }] };
    expect(managed45(row, [{ date: '2026-12-09', close: 351 }], new Date('2026-12-10T12:00:00Z'))).toBeNull();
  });
});

describe('4 · TWS greeks on 45DTE scans', () => {
  it('adds two expiries\' greeks, and gives up when a part is missing', () => {
    const a = twsGreeksOf({ net: { delta: 30, gamma: 1, theta: -8, vega: 40 }, legs: [] }, { anyNet: true });
    const b = twsGreeksOf({ net: { delta: -30, gamma: -1, theta: 12, vega: -40 }, legs: [] }, { anyNet: true });
    expect(sumGreeks([a, b]).net).toMatchObject({ delta: 0, gamma: 0, theta: 4, vega: 0 });
    expect(sumGreeks([a, null])).toBeNull();
    expect(twsGreeksOf({ net: { gamma: 0, theta: 10 } })).toBeNull();
  });
  it('scores theta efficiency from TWS theta over the structure\'s max loss', () => {
    const [item] = computeScan('45dte', ['SPY'], { SPY: RICH });
    const noG = (item.result.criteria.find(c => /^Theta efficiency/.test(c.label)) || {}).pts;
    expect(noG).toBe(8);                                // the neutral fill every scan gets
    const legs = [{ strike: 670, right: 'P', qty: -1 }, { strike: 660, right: 'P', qty: 1 }];
    const wg = score45WithGreeks({ item, legs, entryNet: 2.0, strategy: 'Credit spread', dte: 45,
      greeks: { net: { delta: 12, gamma: -0.5, theta: 18, vega: -30 }, legRows: [{ strike: 660, right: 'P', delta: -0.12 }, { strike: 670, right: 'P', delta: -0.2 }], source: 'model' } });
    expect(wg.bpr).toBe(800);
    expect(wg.tEff).toBeCloseTo(0.0225, 4);
    expect(wg.tEffPts).toBe(15);
    expect(wg.setupScore).toBeGreaterThanOrEqual(item.result.setupScore + 7 - 10);   // +7 for theta; the tail may move with the wing delta
    const thin = score45WithGreeks({ item, legs, entryNet: 2.0, strategy: 'Credit spread', dte: 45, greeks: { net: { delta: 12, gamma: -0.5, theta: 3, vega: -30 }, legRows: [] } });
    expect(thin.tEffPts).toBe(0);
    expect(thin.blockers).toContain('Theta efficiency too low');
    expect(thin.category).toBe('blocked');
  });
  it('autotrack records the score with greeks beside the scan\'s own verdict', async () => {
    const results = computeScan('45dte', ['SPY'], { SPY: RICH });
    const { fetchImpl, calls } = fakeBridge();
    const r = await recordScanResults({ mode: '45dte', results, bridgeUrl: 'http://b', source: 'scan-auto', now: AT, scanAt: AT, fetchImpl, greeks: true });
    const row = r.rows[0];
    expect(r.greeks).toBe(1);
    expect(calls.some(u => u.includes('/api/option-greeks'))).toBe(true);
    expect(row.inputs.withGreeks.setupScore).toBeTypeOf('number');
    expect(row.inputs.withGreeks.bpr).toBeGreaterThan(0);
    expect(row.edgeScore).toBe(results[0].result.setupScore);       // the scan's own score, untouched
    const off = await recordScanResults({ mode: '45dte', results, bridgeUrl: 'http://b', source: 'scan-app', now: AT, scanAt: AT, fetchImpl: fakeBridge().fetchImpl });
    expect(off.rows[0].inputs.withGreeks).toBeUndefined();          // the app's scans ask for none
  });
  it('asks a calendar\'s two expiries one at a time', async () => {
    const results = computeScan('45dte', ['AAPL'], { AAPL: CHEAP });
    const { fetchImpl, calls } = fakeBridge();
    const r = await recordScanResults({ mode: '45dte', results, bridgeUrl: 'http://b', source: 'scan-auto', now: AT, scanAt: AT, fetchImpl, greeks: true });
    expect(calls.filter(u => u.includes('/api/option-greeks')).length).toBe(2);
    const wg = r.rows[0].inputs.withGreeks;
    expect(wg.theta).toBeCloseTo(4, 1);                 // short front −0.12 × −100, long back −0.08 × 100
    expect(wg.bpr).toBe(380);                           // the debit
  });
});
