import { describe, it, expect } from 'vitest';
import { lateEntry0, lateEntryOverride, blockerOverride, addOverride, overridesLine } from '../engine/overrides';

describe('overrides', () => {
  it('late 0DTE entry is 11:00 up to the 16:00 bell', () => {
    expect(lateEntry0(10 * 60 + 59)).toBe(false);
    expect(lateEntry0(11 * 60)).toBe(true);
    expect(lateEntry0(15 * 60 + 59)).toBe(true);
    expect(lateEntry0(16 * 60)).toBe(false);
    expect(lateEntry0(NaN)).toBe(false);
  });
  it('keeps one override per kind and writes one notes line', () => {
    let l = addOverride([], lateEntryOverride(11 * 60 + 12, 'staged'));
    l = addOverride(l, lateEntryOverride(11 * 60 + 20, 'logged'));
    l = addOverride(l, blockerOverride(['Gamma risk too high']));
    expect(l.map(o => o.kind)).toEqual(['late-entry', 'blocker']);
    expect(l[0].et).toBe('11:12');
    expect(overridesLine(l)).toBe('Overrides: late entry — 11:12 ET, past the 11:00 cut-off (staged) · logged over blocker — Gamma risk too high\n');
    expect(overridesLine([])).toBe('');
  });
});
