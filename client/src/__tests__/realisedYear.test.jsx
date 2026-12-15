/* Realised P&L card, year mode (Dec 2026): twelve months have to stay inside the card.
   The bug: the value tag sat in the flow, so its ~70px set the column's minimum width,
   the row grew past the card and Nov, Dec and the current month's tag drew over the tile
   beside it. */
import React from 'react';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { describe, it, expect, afterEach, beforeAll, afterAll, vi } from 'vitest';
import { RealisedCard } from '../components/VisionDashboard';
import { realisedBars } from '../utils/visionDash';

const TODAY = '2026-12-15';
const trade = (close, pnl) => ({ 'Close Date': close, 'Total P&L ($)': pnl });

beforeAll(() => { vi.useFakeTimers(); vi.setSystemTime(new Date('2026-12-15T18:00:00Z')); });
afterAll(() => vi.useRealTimers());
afterEach(cleanup);

const year = () => fireEvent.click(screen.getByTestId('vd-realised-mode').querySelectorAll('button')[2]);

describe('realisedBars, year', () => {
  it('gives twelve months, each with its initial as well as its name', () => {
    const bars = realisedBars([trade('2026-10-20', 3556), trade('2026-12-02', 2173)], 'year', TODAY);
    expect(bars.length).toBe(12);
    expect(bars.map(b => b.short).join('')).toBe('JFMAMJJASOND');
    expect(bars.map(b => b.label)).toEqual(['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']);
    expect(bars[9].pnl).toBe(3556);
    expect(bars[11]).toMatchObject({ pnl: 2173, now: true });
  });
});

describe('Realised P&L card, year mode', () => {
  const trades = [trade('2026-06-10', -380), trade('2026-10-20', 3556), trade('2026-12-02', 2173)];

  it('draws twelve columns that can shrink, labelled by initial, and clips nothing out of the card', () => {
    render(<RealisedCard trades={trades} />);
    year();
    const cols = screen.getAllByTestId('vd-realised-bar');
    expect(cols.length).toBe(12);
    // every column may shrink below its content: without this the row grows past the card
    cols.forEach(c => expect(c.style.minWidth).toBe('0px'));
    expect(cols[11].parentElement.style.overflow).toBe('hidden');
    expect(cols.map(c => c.lastChild.textContent).join('')).toBe('JFMAMJJASOND');
    expect(cols[9].getAttribute('title')).toBe('Oct: $3,556');   // the month's name is still there on hover
    expect(cols[11].lastChild.style.fontWeight).toBe('700');   // the current month stands out
  });

  it('floats the tag out of the flow, and only the current month keeps one when the best month is close by', () => {
    render(<RealisedCard trades={trades} />);
    year();
    const tags = screen.getAllByTestId('vd-realised-tag');
    expect(tags.length).toBe(1);                       // Oct is two columns from Dec: one tag only
    expect(tags[0].textContent).toBe('+$2,173');
    expect(tags[0].style.position).toBe('absolute');   // out of the flow: it sets no column width
    expect(tags[0].style.right).toBe('0px');           // and pinned inside the card at the edge
  });

  it('shows the best month as well once there is room for both', () => {
    render(<RealisedCard trades={[trade('2026-03-10', 9000), trade('2026-12-02', 2173)]} />);
    year();
    expect(screen.getAllByTestId('vd-realised-tag').map(t => t.textContent)).toEqual(['+$9,000', '+$2,173']);
  });

  it('keeps the full day names and the wider gap on the week', () => {
    render(<RealisedCard trades={[trade('2026-12-15', 120)]} />);
    const cols = screen.getAllByTestId('vd-realised-bar');
    expect(cols.length).toBe(5);
    expect(cols.map(c => c.lastChild.textContent)).toEqual(['Mon', 'Tue', 'Wed', 'Thu', 'Fri']);
    expect(cols[0].parentElement.style.gap).toBe('8px');
  });

  it('wide columns keep both tags: the month still names its best week', () => {
    render(<RealisedCard trades={[trade('2026-12-02', 2173), trade('2026-12-15', 300)]} />);
    fireEvent.click(screen.getByTestId('vd-realised-mode').querySelectorAll('button')[1]);
    expect(screen.getAllByTestId('vd-realised-tag').map(t => t.textContent)).toEqual(['+$2,173', '+$300']);
  });
});
