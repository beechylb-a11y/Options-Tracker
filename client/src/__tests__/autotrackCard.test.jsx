/* Analytics › Engine verdicts › Autotrack (30 Nov 2026). */
import React from 'react';
import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import AutotrackCard, { autotrackToday } from '../components/AutotrackCard';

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
