/* Analytics › Engine verdicts › Autotrack (30 Nov 2026). */
import React from 'react';
import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import AutotrackCard, { autotrackToday, marksStalled } from '../components/AutotrackCard';

const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date());
const row = (src, extra = {}) => ({ session_date: today, engine: '0DTE', underlying: 'SPX', strategy: 'Bull put spread', entry_source: src ? 'quote' : 'model',
  inputs: src ? { scan: { source: src, slot: '10:30' } } : {}, ...extra });

describe('AutotrackCard', () => {
  it('counts today by source and track state', () => {
    const live = { v: 1, entry: { open: 2, mid: 2.2 }, path: [[202611301031, -210, 40]], exits: {}, done: false };
    const t = autotrackToday([row('scan-auto', { track: live }), row('scan-app'), row(null), row('scan-auto', { session_date: '2020-01-01' })], today);
    expect(t).toMatchObject({ n: 3, quoted: 2, slots: ['10:30'], anyTrack: true });
    expect(t.by).toEqual({ 'scan-auto': 1, 'scan-app': 1, ticket: 1 });
    expect(t.tracks).toMatchObject({ live: 1, none: 2 });
  });
  it('says plainly when no real marks have arrived yet', () => {
    render(<AutotrackCard rows={[row('scan-auto')]} />);
    expect(screen.getByTestId('autotrack-today').textContent).toMatch(/No real marks yet/);
    expect(screen.getByTestId('model-vs-real').textContent).toMatch(/Nothing to compare yet/);
  });
});

describe('marks stalled (Dec 2026)', () => {
  // 2 Dec: 17 verdicts recorded at 10:30 with real quotes, no mark since 30 Nov 14:45.
  const at = s => new Date(s).toISOString();
  const rec = (seen, track = null) => ({ session_date: '2026-12-02', engine: '0DTE', entry_source: 'quote', first_seen: at(seen), track });
  const old45 = { session_date: '2026-11-30', engine: '45DTE', entry_source: 'quote', first_seen: at('2026-11-30T16:04:00Z'),
    track: { v: 1, path: [[202611301445, 300, 20]], done: false } };
  it('flags a session where verdicts wait and nothing has been marked for 10 minutes', () => {
    const s = marksStalled([rec('2026-12-02T15:33:00Z'), old45], 202612021100);
    expect(s).toEqual({ last: 202611301445, lastToday: false });
  });
  it('is quiet while marks are flowing, before 15 minutes have passed, or after the bell', () => {
    const marked = rec('2026-12-02T15:33:00Z', { v: 1, path: [[202612021055, 120, 10]], done: false });
    expect(marksStalled([marked], 202612021100)).toBeNull();
    expect(marksStalled([rec('2026-12-02T15:50:00Z')], 202612021100)).toBeNull();
    expect(marksStalled([rec('2026-12-02T15:33:00Z')], 202612021605)).toBeNull();
  });
  it('counts tracks closed with no marks apart from those without an entry quote', () => {
    const t = autotrackToday([row('scan-auto', { track: { v: 1, skipped: 'no marks before the bell' } }),
      row('scan-auto', { track: { v: 1, skipped: 'no entry quote' } })], today);
    expect(t.noMarks).toBe(1);
    expect(t.tracks.skipped).toBe(2);
  });
});
