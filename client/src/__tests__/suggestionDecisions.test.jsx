/* Accept / Decline / Wait on the engine's suggested changes (Dec 2026). */
import React from 'react';
import { describe, it, expect, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor, within } from '@testing-library/react';
import { keyOf, decide, placeSuggestions, waitOver, parseDecisions, CONFIG_KEY } from '../utils/suggestionDecisions';
import { SuggestionsCard } from '../pages/Analytics';

afterEach(cleanup);

const NOW = new Date('2026-12-04T10:00:00Z');
const S = [
  { id: 'gamma', tone: 'keep', title: 'Keep the gamma block at 2', evidence: 'n 41 · holds out of sample' },
  { id: 'edge', tone: 'change', title: 'Pass on edge score under 75', evidence: 'n 52 · +0.21R on the latest third' },
  { id: 'learn-grid-put', tone: 'change', title: '0DTE bull put: short at VIX1D EM, hold to expiry', evidence: 'n 34' },
];
const SG = { suggestions: S, settled: 120, waiting: [{ what: 'IV rank', n: 12 }] };

describe('decision store', () => {
  it('keys on id and title, so a changed proposal comes back', () => {
    const d = decide({}, S[1], 'declined', { now: NOW, settled: 120 });
    expect(placeSuggestions(S, d).declined.map(x => x.s.id)).toEqual(['edge']);
    const changed = [{ ...S[1], title: 'Pass on edge score under 80' }];
    expect(placeSuggestions(changed, d).open).toHaveLength(1);
  });
  it('a wait ends after 7 days or 30 more settled verdicts', () => {
    const d = decide({}, S[0], 'waiting', { now: NOW, settled: 120 })[keyOf(S[0])];
    expect(d.untilSettled).toBe(150);
    expect(waitOver(d, { now: NOW, settled: 149 })).toBe(false);
    expect(waitOver(d, { now: NOW, settled: 150 })).toBe(true);
    expect(waitOver(d, { now: new Date('2026-12-11T10:00:00Z'), settled: 120 })).toBe(true);
    const back = placeSuggestions(S, { [keyOf(S[0])]: d }, { now: NOW, settled: 151 });
    expect(back.open[0]).toMatchObject({ s: { id: 'gamma' }, d: { back: true } });
  });
  it('accepted proposals stay queued after the engine stops showing them', () => {
    const d = decide({}, S[1], 'accepted', { now: NOW });
    const p = placeSuggestions([S[0]], d);
    expect(p.accepted).toHaveLength(1);
    expect(p.accepted[0].d.gone).toBe(true);
    expect(placeSuggestions([S[0]], { [keyOf(S[1])]: { ...d[keyOf(S[1])], built: true } }).accepted).toHaveLength(0);
  });
  it('undo clears; bad JSON reads as empty', () => {
    const d = decide(decide({}, S[1], 'accepted'), S[1], null);
    expect(d).toEqual({});
    expect(parseDecisions('{bad')).toEqual({});
    expect(parseDecisions(null)).toEqual({});
  });
});

describe('Suggested changes panel', () => {
  const setup = (stored = {}) => {
    const saves = [];
    render(<SuggestionsCard sg={SG} now={NOW} load={async () => ({ [CONFIG_KEY]: JSON.stringify(stored) })}
      save={async (k, v) => { saves.push([k, JSON.parse(v)]); }} />);
    return saves;
  };
  it('every open suggestion has Accept, Decline and Wait', async () => {
    setup();
    await waitFor(() => expect(screen.getAllByTestId('suggestion')).toHaveLength(3));
    for (const row of screen.getAllByTestId('suggestion')) {
      const a = within(row);
      expect(a.getByTestId('suggestion-accept')).toBeTruthy();
      expect(a.getByTestId('suggestion-decline')).toBeTruthy();
      expect(a.getByTestId('suggestion-wait')).toBeTruthy();
    }
  });
  it('Accept saves and moves the row to the queue with Undo', async () => {
    const saves = setup();
    await waitFor(() => screen.getAllByTestId('suggestion'));
    const edge = screen.getAllByTestId('suggestion').find(r => r.dataset.id === 'edge');
    fireEvent.click(within(edge).getByTestId('suggestion-accept'));
    await waitFor(() => expect(saves).toHaveLength(1));
    expect(saves[0][0]).toBe('suggestionDecisions');
    expect(Object.values(saves[0][1])[0]).toMatchObject({ decision: 'accepted', id: 'edge', settled: 120 });
    const q = screen.getByTestId('suggestions-accepted');
    expect(q.textContent).toMatch(/1 change queued/);
    expect(q.textContent).toMatch(/queued for Claude to build/);
    fireEvent.click(within(q).getByTestId('suggestion-undo'));
    await waitFor(() => expect(saves).toHaveLength(2));
    expect(saves[1][1]).toEqual({});
    expect(screen.queryByTestId('suggestions-accepted')).toBeNull();
  });
  it('Decline and Wait tuck rows under a collapsed line', async () => {
    setup({ [keyOf(S[0])]: { decision: 'waiting', id: 'gamma', title: S[0].title, at: NOW.toISOString(), until: '2026-12-11T10:00:00Z', untilSettled: 150 },
            [keyOf(S[2])]: { decision: 'declined', id: S[2].id, title: S[2].title, at: NOW.toISOString() } });
    await waitFor(() => expect(screen.getAllByTestId('suggestion')).toHaveLength(1));
    const later = screen.getByTestId('suggestions-later');
    expect(later.textContent).toMatch(/Waiting 1 · Declined 1/);
    fireEvent.click(later);
    expect(screen.getAllByTestId('suggestion')).toHaveLength(3);
    expect(screen.getAllByTestId('suggestion-status').map(s => s.textContent).join(' ')).toMatch(/asks again .* after 150 settled verdicts \(now 120\)/);
  });
  it('a failed save puts the decision back and says so', async () => {
    render(<SuggestionsCard sg={SG} now={NOW} load={async () => ({})} save={async () => { throw new Error('offline'); }} />);
    await waitFor(() => screen.getAllByTestId('suggestion'));
    fireEvent.click(screen.getAllByTestId('suggestion-decline')[0]);
    await waitFor(() => expect(screen.getByText(/Couldn't save: offline/)).toBeTruthy());
    expect(screen.getAllByTestId('suggestion')).toHaveLength(3);
  });
});

describe('built suggestions', () => {
  it('say Built with the date and pull request, with no Undo, and are not counted as queued', async () => {
    const k = keyOf(S[1]);
    render(<SuggestionsCard sg={SG} now={NOW} save={async () => {}}
      load={async () => ({ [CONFIG_KEY]: JSON.stringify({ [k]: { decision: 'accepted', id: 'edge', title: S[1].title, tone: 'change', at: NOW.toISOString(), built: true, builtAt: '2026-12-03T23:32:00Z', builtIn: 'PR #27 641492c' } }) })} />);
    await waitFor(() => screen.getByTestId('suggestions-accepted'));
    const q = screen.getByTestId('suggestions-accepted');
    expect(q.textContent).toMatch(/Built 4 Dec \(PR #27 641492c\) · live in the engine/);
    expect(q.textContent).not.toMatch(/queued/);
    expect(within(q).queryByTestId('suggestion-undo')).toBeNull();
  });
});
