import { describe, it, expect } from 'vitest';

describe('bridge marketHours', async () => {
  const m = await import('../../../bridge/marketHours.js');
  const at = iso => m.marketState(new Date(iso));

  it('weekend is closed, next open is Monday', () => {
    const s = at('2026-12-05T20:00:00Z');   // Sat 15:00 New York
    expect(s.state).toBe('closed');
    expect(s.reason).toBe('weekend');
    expect(s.nextOpenDay).toBe('2026-12-07');
  });

  it('regular session, pre and post', () => {
    expect(at('2026-12-07T14:30:00Z').state).toBe('open');   // 09:30 EST
    expect(at('2026-12-07T14:29:00Z').state).toBe('pre');
    expect(at('2026-12-07T21:00:00Z').state).toBe('post');   // 16:00 EST
  });

  it('daylight saving: 09:30 EDT is 13:30 UTC', () => {
    expect(at('2027-06-01T13:30:00Z').state).toBe('open');
    expect(at('2027-06-01T13:29:00Z').state).toBe('pre');
  });

  it('holidays and observed holidays', () => {
    expect(at('2026-12-25T15:00:00Z').reason).toBe('holiday');
    expect(m.isTradingDay('2027-12-24')).toBe(false);   // Christmas observed
    expect(m.isTradingDay('2027-06-18')).toBe(false);   // Juneteenth observed
    expect(m.isTradingDay('2027-12-31')).toBe(true);    // 1 Jan 2028 is a Saturday: not observed
    expect(m.nextTradingDay('2026-12-24')).toBe('2026-12-28');
  });

  it('early close at 13:00', () => {
    expect(m.sessionFor('2026-12-24')).toEqual({ open: 570, close: 780, early: true });
    expect(at('2026-12-24T18:30:00Z').state).toBe('post');   // 13:30 EST
    expect(at('2026-12-24T17:30:00Z').state).toBe('open');
  });

  it('labels and calendar coverage', () => {
    expect(m.marketLabel(at('2026-12-05T20:00:00Z'))).toBe('weekend');
    expect(m.marketLabel(at('2026-12-07T15:00:00Z'))).toBe('open');
    expect(m.calendarKnown('2028-05-01')).toBe(true);
    expect(m.calendarKnown('2029-05-01')).toBe(false);
  });
});

describe('bridge capture heartbeat', async () => {
  const { writeHeartbeat } = await import('../../../bridge/captureHeartbeat.js');
  const run = { ok: null, market: 'weekend', tws_connected: false, mode: null, accounts: null,
    executions: 0, new_executions: 0, positions: 0, positions_changed: false, error: 'market weekend, TWS not running (expected)' };

  it('writes the new columns when the table has them', async () => {
    const calls = [];
    await writeHeartbeat({ query: async (sql, args) => { calls.push({ sql, args }); } }, run);
    expect(calls).toHaveLength(1);
    expect(calls[0].sql).toMatch(/market, tws_connected/);
    expect(calls[0].args.slice(0, 3)).toEqual([null, 'weekend', false]);
  });

  it('falls back to the old row (ok = false) before the migration', async () => {
    const calls = [];
    const db = { query: async (sql, args) => {
      calls.push({ sql, args });
      if (calls.length === 1) { const e = new Error('column "market" does not exist'); e.code = '42703'; throw e; }
    } };
    await writeHeartbeat(db, run);
    expect(calls).toHaveLength(2);
    expect(calls[1].sql).not.toMatch(/market/);
    expect(calls[1].args[0]).toBe(false);
  });

  it('other database errors are not swallowed', async () => {
    const db = { query: async () => { const e = new Error('down'); e.code = '08006'; throw e; } };
    await expect(writeHeartbeat(db, run)).rejects.toThrow('down');
  });
});
