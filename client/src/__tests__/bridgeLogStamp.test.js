import { describe, it, expect } from 'vitest';

describe('bridge log stamp (Dec 2026)', () => {
  it('puts UTC and New York time on every line', async () => {
    const orig = console.log;
    const { stamp } = await import('../../../bridge/logStamp.js');
    console.log = orig;
    expect(stamp(new Date('2026-12-02T15:00:03Z'))).toBe('2026-12-02T15:00:03.000Z 10:00ET');
    expect(stamp(new Date('2026-07-01T04:05:00Z'))).toBe('2026-07-01T04:05:00.000Z 00:05ET');
  });
});
