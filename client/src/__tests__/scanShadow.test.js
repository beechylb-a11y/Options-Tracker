/* Autotrack step A (30 Nov 2026): every scan result becomes a shadow verdict — blocked
   and low-score ones too — with a real quote on its legs at the scan. */
import { describe, it, expect } from 'vitest';
import { scanCategory, scanVerdict, snapLegs, comboFromQuotes, quoteKey, scanShadowRow, slotOf, usSessionOpen, SCAN_SOURCE } from '../engine/scanShadow.js';
import { recordScanResults } from '../utils/scanRecord.js';

const condor = { legs: [{ label: 'Long put', strike: 6700 }, { label: 'Short put', strike: 6740 }, { label: 'Short call', strike: 6860 }, { label: 'Long call', strike: 6900 }],
  legStrat: 'Iron Condor - Normal', setupScore: 42, decision: 'Enter sizing', emRemaining: 40, blockers: [], warnings: [], setup: 'B Setup', bestRating: 'OK', pMaxLoss: 0.08 };
const item = (result, extra = {}) => ({ underlying: 'SPX', result, data: { price: 6800, em: 50, vix: 16, vix1d: 14, atr: 60, ...extra } });
// 30 Nov 2026 is a Monday; 15:30 UTC = 10:30 New York.
const AT = new Date('2026-11-30T15:30:00Z');
const Q = { [quoteKey(6700, 'P')]: { bid: 1.0, ask: 1.2 }, [quoteKey(6740, 'P')]: { bid: 2.4, ask: 2.6 },
  [quoteKey(6860, 'C')]: { bid: 2.0, ask: 2.2 }, [quoteKey(6900, 'C')]: { bid: 0.8, ask: 1.0 } };

describe('scan category', () => {
  it('keeps blocked and low-score rows — never unsized, since no scan is sized', () => {
    // Setup score 42 is under the edge floor of 75 (accepted Dec 2026): a pass.
    expect(scanCategory(condor)).toBe('pass');
    expect(scanCategory({ ...condor, setupScore: 80 })).toBe('trade');
    expect(scanCategory({ ...condor, hardBlocker: 'Event day' })).toBe('blocked');
    expect(scanCategory({ ...condor, blockers: ['Theta edge too weak'] })).toBe('blocked');
    expect(scanCategory({ ...condor, setup: 'No setup' })).toBe('pass');
    expect(scanVerdict({ ...condor, setupScore: 80, warnings: ['wide'] })).toBe('Trade with caution');
  });
});

describe('snapLegs', () => {
  const listed = { calls: [6850, 6860, 6870, 6900], puts: [6700, 6740, 6750] };
  it('moves legs onto listed strikes within tolerance', () => {
    const s = snapLegs([{ strike: 6742, right: 'P', qty: -1 }, { strike: 6861, right: 'C', qty: -1 }], listed, 6800);
    expect(s.ok).toBe(true);
    expect(s.legs.map(l => l.strike)).toEqual([6740, 6860]);
    expect(s.shift).toBe(2);
  });
  it('refuses a move that would change the structure', () => {
    expect(snapLegs([{ strike: 6600, right: 'P', qty: 1 }], listed, 6800).ok).toBe(false);          // 100 pts away
    const twoOnOne = snapLegs([{ strike: 6851, right: 'C', qty: -1 }, { strike: 6852, right: 'C', qty: 1 }], listed, 6800);
    expect(twoOnOne.ok).toBe(false);
  });
});

describe('comboFromQuotes', () => {
  const legs = [{ strike: 6700, right: 'P', qty: 1 }, { strike: 6740, right: 'P', qty: -1 }, { strike: 6860, right: 'C', qty: -1 }, { strike: 6900, right: 'C', qty: 1 }];
  it('natural, mid, close and spread in the shadow sign convention', () => {
    const c = comboFromQuotes(legs, Q);
    expect(c.ok).toBe(true);
    expect(c.open).toBe(2.2);                              // sell at the bid, buy at the ask: 2.4 + 2.0 − 1.2 − 1.0
    expect(c.mid).toBe(2.6);                               // 2.5 + 2.1 − 1.1 − 0.9
    expect(c.spread).toBe(0.8);
    expect(c.close).toBeCloseTo(c.mark - c.spread / 2, 6);  // close = mark − spread/2
    expect(c.open).toBeCloseTo(-c.mark - c.spread / 2, 6);
  });
  it('a far wing with only an ask counts as bid 0; a leg with no ask is missing', () => {
    expect(comboFromQuotes([{ strike: 6900, right: 'C', qty: 1 }], { [quoteKey(6900, 'C')]: { bid: null, ask: 0.05 } }).open).toBe(-0.05);
    const m = comboFromQuotes(legs, { ...Q, [quoteKey(6900, 'C')]: { bid: 0, ask: null } });
    expect(m.ok).toBe(false);
    expect(m.missing).toEqual(['6900C']);
  });
});

describe('scanShadowRow', () => {
  const session = { dateISO: '2026-11-30', hoursToBell: 5.5 };
  it('a quoted row enters at the natural price with the slot in its key', () => {
    const quote = comboFromQuotes(condor.legs.map(l => ({ strike: l.strike, right: /put/i.test(l.label) ? 'P' : 'C', qty: /short/i.test(l.label) ? -1 : 1 })), Q);
    const v = scanShadowRow({ mode: '0dte', item: item(condor), expiry: '20261130', session, quote, source: SCAN_SOURCE.auto, scanAt: AT, rank: 3, of: 5, account: 'papertrade-x' });
    expect(v.entrySource).toBe('quote');
    expect(v.entryNet).toBe(2.2);
    expect(v.entryHalfSpread).toBe(0.4);
    expect(v.category).toBe('pass');          // edge 42 < 75 (accepted Dec 2026)
    expect(v.edgeScore).toBe(42);
    expect(v.inputs.scan).toMatchObject({ source: 'scan-auto', slot: '10:30', rank: 3, of: 5, setupScore: 42 });
    expect(v.inputs.scan.quote.open).toBe(2.2);
    expect(v.sig.endsWith('|scan-auto@10:30')).toBe(true);
    expect(v.sig).toContain('papertrade-x');
  });
  it('without a quote it falls back to the model, like a ticket', () => {
    const v = scanShadowRow({ mode: '0dte', item: item(condor), expiry: '20261130', session, quote: null, source: SCAN_SOURCE.app, scanAt: AT });
    expect(v.entrySource).toBe('model');
    expect(Number.isFinite(v.entryNet)).toBe(true);
    expect(v.inputs.scan.quote).toBe(null);
  });
  it('no legs or no price → nothing to record', () => {
    expect(scanShadowRow({ mode: '0dte', item: item({ ...condor, legs: [] }), expiry: '20261130', session, source: 'scan-app' })).toBe(null);
    expect(scanShadowRow({ mode: '0dte', item: item(condor, { price: 0 }), expiry: '20261130', session, source: 'scan-app' })).toBe(null);
  });
});

describe('clock', () => {
  it('slot and session hours are New York time', () => {
    expect(slotOf(AT)).toBe('10:30');
    expect(usSessionOpen(AT)).toBe(true);
    expect(usSessionOpen(new Date('2026-11-30T14:00:00Z'))).toBe(false);   // 09:00 NY
    expect(usSessionOpen(new Date('2026-11-30T21:05:00Z'))).toBe(false);   // 16:05 NY
    expect(usSessionOpen(new Date('2026-11-28T16:00:00Z'))).toBe(false);   // Saturday
  });
});

describe('recordScanResults', () => {
  const okJson = body => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
  function fakeBridge(log) {
    return (url, init) => {
      log.push([url.replace('http://b', ''), init && init.body ? JSON.parse(init.body) : null]);
      if (url.includes('/api/listed-strikes')) return okJson({ calls: [6850, 6860, 6900, 6910], puts: [6690, 6700, 6740, 6750] });
      if (url.includes('/api/option-chain')) return okJson({ expirations: ['20261218', '20270115', '20270219'] });
      if (url.includes('/api/quotes')) {
        const { contracts } = JSON.parse(init.body);
        return okJson({ quotes: contracts.map(c => ({ ...c, ...(Q[quoteKey(c.strike, c.right)] || { bid: 1, ask: 1.1 }) })) });
      }
      return okJson({ error: 'nope' });
    };
  }
  const results = [item(condor), item({ ...condor, setupScore: 20, hardBlocker: 'FOMC' }), { underlying: 'TSLA', error: 'No expiry today', result: null, data: {} }];

  it('records every result with legs — the blocked one too — from one quote request', async () => {
    const log = [], posted = [];
    const r = await recordScanResults({ mode: '0dte', results, bridgeUrl: 'http://b', post: async v => posted.push(v), source: 'scan-app', fetchImpl: fakeBridge(log), now: AT, scanAt: AT });
    expect(r.recorded).toBe(2);
    expect(r.quoted).toBe(2);
    expect(posted.map(p => p.category)).toEqual(['pass', 'blocked']);   // edge 42 < 75
    expect(posted[0].inputs.scan).toMatchObject({ rank: 1, of: 2 });
    const quoteCalls = log.filter(([u]) => u === '/api/quotes');
    expect(quoteCalls).toHaveLength(1);
    expect(quoteCalls[0][1].contracts).toHaveLength(4);          // the two rows share their legs
  });

  it('45DTE trades the listed expiry nearest 45 days', async () => {
    const posted = [];
    await recordScanResults({ mode: '45dte', results: [item({ ...condor, legStrat: 'Iron Condor - Normal' }, { iv: 18 })], bridgeUrl: 'http://b',
      post: async v => posted.push(v), source: 'scan-auto', fetchImpl: fakeBridge([]), now: AT, scanAt: AT });
    expect(posted[0].expiry).toBe('20270115');               // 46 days from 30 Nov
    expect(posted[0].inputs.dte).toBe(46);
    expect(posted[0].engine).toBe('45DTE');
  });

  it('a slot already written counts as a duplicate, not a new row', async () => {
    const r = await recordScanResults({ mode: '0dte', results, bridgeUrl: 'http://b', post: async () => null, source: 'scan-auto', fetchImpl: fakeBridge([]), now: AT });
    expect(r).toMatchObject({ recorded: 0, duplicates: 2 });
  });

  it('a failed save is counted and said, not swallowed', async () => {
    const r = await recordScanResults({ mode: '0dte', results, bridgeUrl: 'http://b', post: async () => { throw new Error('401'); }, source: 'scan-app', fetchImpl: fakeBridge([]), now: AT });
    expect(r.failed).toBe(2);
    expect(r.errors.some(e => e.includes('401'))).toBe(true);
  });

  it('records nothing outside the cash session', async () => {
    const r = await recordScanResults({ mode: '0dte', results, bridgeUrl: 'http://b', post: async () => {}, source: 'scan-app', fetchImpl: fakeBridge([]), now: new Date('2026-11-30T22:00:00Z') });
    expect(r.skipped).toBe('market closed');
    expect(r.recorded).toBe(0);
  });
});
