/* Autotrack on the Mac (30 Nov 2026): timed-scan slots, names, account, which verdicts
   to mark, the batch quote route's pure parts, and the chain tape — which must read back
   through the ThetaData tools unchanged. */
import { describe, it, expect } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseSlots, etNow, dueSlots, scanNames, pickAccount, is45Mark, rowsToMark, contractsOf, chunk, tapeBand, tapeSymbol, tapeLines,
  DEFAULT_SLOTS, SLOT_GRACE_MIN } from '../../../bridge/autotrack/plan.js';
import { appendTape } from '../../../bridge/autotrack/tape.js';
import { withDeadline } from '../../../bridge/autotrack/plan.js';
import { normaliseContracts, inBatches, quoteOut } from '../../../bridge/quoteBatch.js';
import { loadDay, combo } from '../../../tools/theta/quotes.mjs';
import { resolve as resolveHook } from '../../../bridge/autotrack/resolve.mjs';

const ny = (hhmm, day = '2026-11-30') => { const [h, m] = hhmm.split(':').map(Number); const [y, mo, d] = day.split('-').map(Number); return new Date(Date.UTC(y, mo - 1, d, h + 5, m)); };

describe('slots', () => {
  it('parses, keeps session times, falls back', () => {
    expect(parseSlots('9:45, 10:30,17:00 bad', [])).toEqual(['09:45', '10:30']);
    expect(parseSlots('', DEFAULT_SLOTS['0dte'])).toEqual(['10:00', '10:30', '11:30', '13:00']);
  });
  it('due from the slot time for the grace window, then missed — never run late', () => {
    const slots = { '0dte': ['10:00', '13:00'], '45dte': ['11:00'] };
    expect(dueSlots(slots, new Set(), etNow(ny('09:59'))).due).toEqual([]);
    expect(dueSlots(slots, new Set(), etNow(ny('10:05'))).due).toEqual([{ mode: '0dte', slot: '10:00' }]);
    expect(dueSlots(slots, new Set(['0dte@10:00']), etNow(ny('10:05'))).due).toEqual([]);
    const late = dueSlots(slots, new Set(), etNow(ny(`11:${String(SLOT_GRACE_MIN + 1).padStart(2, '0')}`)));
    expect(late.missed).toEqual([{ mode: '0dte', slot: '10:00' }, { mode: '45dte', slot: '11:00' }]);
    expect(dueSlots(slots, new Set(), etNow(ny('10:05', '2026-11-28'))).due).toEqual([]);   // Saturday
  });
  it('New York clock with its UTC offset, both seasons', () => {
    expect(etNow(ny('10:30'))).toMatchObject({ ymd: '20261130', hhmm: '10:30', min: 630, weekday: true, offset: '-0500' });
    expect(etNow(new Date('2026-07-01T14:30:00Z')).offset).toBe('-0400');
  });
});

describe('names and account', () => {
  it('every ticked watchlist name, not just the top N', () => {
    const w = JSON.stringify({ items: [{ sym: 'SPX', on0: true, on45: true }, { sym: 'TSLA', on0: false, on45: true }, { sym: 'bad name' }, { sym: 'SPX' }] });
    expect(scanNames(w)).toEqual({ '0dte': ['SPX'], '45dte': ['SPX', 'TSLA'] });
    expect(scanNames(null)['0dte']).toEqual(['SPX', 'SPY', 'XSP', 'QQQ', 'IWM']);
  });
  it('the account linked to the bridge login, else the one paper account', () => {
    const accts = [{ id: 'live-1', name: 'Live', twsAccount: 'U123' }, { id: 'papertrade-mqr', name: 'PaperTrade' }];
    expect(pickAccount(accts, ['U123'])).toBe('live-1');
    expect(pickAccount(JSON.stringify(accts), ['DUQ739754'])).toBe('papertrade-mqr');
    expect(pickAccount(accts, ['U999'])).toBe('');
    expect(pickAccount(accts, ['U123'], 'override')).toBe('override');
  });
});

describe('what gets marked', () => {
  it('45DTE every 30 minutes from 09:45 to 15:45; 0DTE every minute on its expiry', () => {
    expect([585, 600, 615, 945, 960].map(is45Mark)).toEqual([true, false, true, true, false]);
    const rows = [{ engine: '0DTE', expiry: '20261130' }, { engine: '0DTE', expiry: '20261201' }, { engine: '45DTE', expiry: '20270115' }];
    expect(rowsToMark(rows, etNow(ny('10:16')))).toHaveLength(1);
    expect(rowsToMark(rows, etNow(ny('10:15')))).toHaveLength(2);
  });
  it('legs deduped across verdicts, chunked for the quote route', () => {
    const legs = [{ strike: 6740, right: 'P', qty: -1 }, { strike: 6720, right: 'P', qty: 1 }];
    const cs = contractsOf([{ underlying: 'SPX', expiry: '20261130', legs }, { underlying: 'SPX', expiry: '20261130', legs }]);
    expect(cs).toHaveLength(2);
    expect(chunk([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
  });
});

describe('batch quotes (bridge /api/quotes)', () => {
  it('cleans and dedupes the request', () => {
    const out = normaliseContracts([{ underlying: 'spx', expiry: '20261130', strike: '6740', right: 'put' },
      { underlying: 'SPX', expiry: '20261130', strike: 6740, right: 'P' }, { underlying: 'SPX', expiry: '2026-11-30', strike: 1, right: 'P' }, null]);
    expect(out).toEqual([{ underlying: 'SPX', expiry: '20261130', strike: 6740, right: 'P' }]);
  });
  it('an ask with no bid is a bid of 0; nothing at all is noTicks', () => {
    const c = { underlying: 'SPX', expiry: '20261130', strike: 6900, right: 'C' };
    expect(quoteOut(c, { ask: 0.05 })).toMatchObject({ bid: 0, ask: 0.05, mid: 0.03 });
    expect(quoteOut(c, { bid: 1.1, ask: 1.3 })).toMatchObject({ mid: 1.2, noTicks: false });
    expect(quoteOut(c, {}).noTicks).toBe(true);
  });
  it('runs n at a time, results in order', async () => {
    let inFlight = 0, peak = 0;
    const out = await inBatches([1, 2, 3, 4, 5, 6], 2, async x => { inFlight++; peak = Math.max(peak, inFlight); await new Promise(r => setTimeout(r, 5)); inFlight--; return x * 10; });
    expect(out).toEqual([10, 20, 30, 40, 50, 60]);
    expect(peak).toBe(2);
  });
});

describe('chain tape', () => {
  it('band of ±1% and the ThetaData folder names', () => {
    expect(tapeBand({ calls: [6700, 6740, 6800, 6860, 6900], puts: [6740, 6800] }, 6800, 0.01)).toEqual([
      { strike: 6740, right: 'C' }, { strike: 6800, right: 'C' }, { strike: 6860, right: 'C' }, { strike: 6740, right: 'P' }, { strike: 6800, right: 'P' }]);
    expect(tapeSymbol('SPX')).toBe('SPXW');
    expect(tapeSymbol('qqq')).toBe('QQQ');
  });
  it('written minute by minute, read back by the ThetaData replay tools', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'tape-'));
    const q = (strike, right, bid, ask) => ({ underlying: 'SPX', expiry: '20261130', strike, right, bid, ask });
    expect(appendTape(dir, '0dte', etNow(ny('10:30')), [q(6740, 'P', 2.4, 2.6), q(6720, 'P', 0.4, 0.6), q(6900, 'C', null, null)])).toBe(2);
    appendTape(dir, '0dte', etNow(ny('10:31')), [q(6740, 'P', 2.2, 2.4), q(6720, 'P', 0.3, 0.5)]);
    const day = loadDay({ dir, kind: '0dte', symbol: 'SPXW', date: '2026-11-30' });
    const legs = [{ strike: 6740, right: 'P', qty: -1 }, { strike: 6720, right: 'P', qty: 1 }];
    expect(combo(day, legs, '10:30')).toMatchObject({ ok: true, open: 1.8, mark: -2 });
    expect(combo(day, legs, '10:31')).toMatchObject({ ok: true, mark: -1.9 });
    expect(tapeLines([q(6740, 'P', 2.4, 2.6)], etNow(ny('10:30')))[0]).toBe('SPXW,2026-11-30,6740.0,PUT,2026-11-30T10:30:00.000-0500,0,0,2.4,0,0,0,2.6,0');
  });
});

describe('resolve hook', () => {
  it("adds '.js' to the app's extensionless imports, leaves the rest alone", async () => {
    const calls = [];
    const next = async s => { calls.push(s); if (s.endsWith('.js')) return { url: s }; throw new Error('not found'); };
    expect(await resolveHook('../engine/calc0dte', {}, next)).toEqual({ url: '../engine/calc0dte.js' });
    await expect(resolveHook('pg', {}, next)).rejects.toThrow('not found');
    expect(calls).toEqual(['../engine/calc0dte', '../engine/calc0dte.js', 'pg']);
  });
});

describe('withDeadline (Dec 2026)', () => {
  it('gives up on a marking pass that never comes back, and passes a quick one through', async () => {
    expect(await withDeadline(new Promise(() => {}), 20)).toEqual({ ok: false, timedOut: true });
    expect(await withDeadline(Promise.resolve(7), 1000)).toEqual({ ok: true, value: 7 });
    const r = await withDeadline(Promise.reject(new Error('x')), 1000);
    expect(r.ok).toBe(false);
    expect(r.error.message).toBe('x');
  });
});

// ── Why there is no market data (Dec 2026) ──
import { marketState, missedReason, NO_DATA_FIX } from '../../../bridge/autotrack/plan.js';

describe('naming the cause when SPX is not ticking', () => {
  const now = Date.parse('2026-12-04T15:00:00Z');
  const live = (over = {}) => ({ session: { connected: true }, quotes: { SPX: { ts: now - 30000, last: 7400 } }, ...over });
  it('ticking', () => {
    expect(marketState({ live: live(), now })).toMatchObject({ live: true, code: 'ok' });
  });
  it('bridge not answering', () => {
    expect(marketState({ error: 'fetch failed', now })).toMatchObject({ live: false, code: 'bridge-down' });
  });
  it('bridge up, TWS not connected (4 Dec: the open to 11:45 ET)', () => {
    const r = marketState({ live: live({ session: { connected: false } }), health: { connected: false, lastError: 'connect ECONNREFUSED 127.0.0.1:7497' }, now });
    expect(r).toMatchObject({ live: false, code: 'tws-disconnected' });
    expect(r.text).toMatch(/ECONNREFUSED/);
  });
  it('another login on the live username', () => {
    expect(marketState({ live: live({ quotes: { SPX: { ts: now - 20 * 60000, notEntitled: true, entCode: 10197 } } }), now }).code).toBe('competing-session');
    expect(marketState({ live: live({ quotes: { SPX: { ts: now - 20 * 60000 } } }), health: { recentErrors: [{ at: new Date(now - 60000).toISOString(), code: 10197 }] }, now }).code).toBe('competing-session');
    // an old 10197 doesn't count
    expect(marketState({ live: live({ quotes: { SPX: { ts: now - 20 * 60000 } } }), health: { recentErrors: [{ at: new Date(now - 3600000).toISOString(), code: 10197 }] }, now }).code).toBe('spx-quiet');
  });
  it('not entitled, and quiet', () => {
    expect(marketState({ live: live({ quotes: { SPX: { ts: now - 20 * 60000, notEntitled: true, entCode: 10167 } } }), now }).code).toBe('not-entitled');
    const q = marketState({ live: live({ quotes: { SPX: { ts: now - 25 * 60000 } } }), now });
    expect(q).toMatchObject({ code: 'spx-quiet' });
    expect(q.text).toMatch(/25 min/);
    expect(marketState({ live: live({ quotes: {} }), now }).text).toMatch(/no SPX price yet/);
  });
  it('a missed slot says why; every cause has a fix', () => {
    expect(missedReason({ code: 'tws-disconnected', text: 'the bridge is up but not connected to TWS', since: '09:31' })).toBe('no market data since 09:31 ET: the bridge is up but not connected to TWS');
    expect(missedReason(null)).toMatch(/Mac asleep or autotrack not running/);
    for (const c of ['bridge-down', 'tws-disconnected', 'competing-session', 'not-entitled', 'spx-quiet']) expect(NO_DATA_FIX[c]).toBeTruthy();
  });
});
