/* The fill-cost chip (16 Dec 2026). The ThetaData work kept landing on the spread as
   the thing that decides these trades, and the book's own 45DTE scans run 2.0% of max
   loss on SPX against 41.8% on AMD — none of which was on the ticket. */
import React from 'react';
import { render, screen, cleanup } from '@testing-library/react';
import { describe, it, expect, afterEach } from 'vitest';
import { fillCost, fillCostText, FILL_OK, FILL_BAD } from '../engine/fillCost';
import { LiveCombo } from '../components/MarketCard';
import { liveStore } from '../live/liveStore';

afterEach(() => { cleanup(); delete global.fetch; localStorage.removeItem('bridgeUrl'); });

describe('fillCost', () => {
  it('measures the whole bid-ask width, in dollars a contract', () => {
    // crossing 1.60, far side 2.40 → $0.80 wide → $80 round trip
    expect(fillCost({ natural: 1.6, far: 2.4 }, 1000)).toEqual({ dollars: 80, pct: 8, tone: 'warn' });
  });

  it('bands it against max loss, the way the shadow loop tests it', () => {
    expect(fillCost({ natural: 0, far: 0.2 }, 1000).tone).toBe('ok');      // 2%
    expect(fillCost({ natural: 0, far: 1.2 }, 1000).tone).toBe('bad');     // 12%
    expect(FILL_OK).toBe(4);
    expect(FILL_BAD).toBe(8);
  });

  it('still gives the dollars when there is no max loss to measure against', () => {
    const fc = fillCost({ natural: 1, far: 1.5 }, null);
    expect(fc).toMatchObject({ dollars: 50, pct: null, tone: 'ok' });
    expect(fillCostText(fc)).toBe('$50 to cross');
  });

  it('says nothing without a complete quote', () => {
    expect(fillCost(null, 1000)).toBe(null);
    expect(fillCost({ natural: 1.6, far: null }, 1000)).toBe(null);
  });

  it('reads as a share of what one contract can lose', () => {
    expect(fillCostText(fillCost({ natural: 1.6, far: 2.4 }, 1000))).toBe('$80 to cross · 8% of max loss');
  });
});

describe('the chip on the live combo', () => {
  // A 20-wide SPX credit spread: short 7300 put, long 7280. Max loss = 2000 − credit.
  const legs = [{ strike: 7300, right: 'P', qty: -1, expiry: '20270115' }, { strike: 7280, right: 'P', qty: 1, expiry: '20270115' }];
  const quote = (bid, ask) => ({ bid, ask, ts: Date.now() });

  const show = (entry = 4) => {
    global.fetch = async () => ({ ok: true, json: async () => ({ held: [], refused: [] }) });
    localStorage.setItem('bridgeUrl', 'https://bridge.test');
    liveStore.setConnection('open');
    liveStore.applySnapshot({ seq: 1, status: { connected: true }, quotes: {
      'SPX 20270115 7300 P': { key: 'SPX 20270115 7300 P', ...quote(5.0, 5.6) },
      'SPX 20270115 7280 P': { key: 'SPX 20270115 7280 P', ...quote(1.2, 1.5) },
    }, positions: [], orders: [] });
    render(<LiveCombo underlying="SPX" legs={legs} entry={entry} isCredit />);
  };

  it('puts the cost and the share of max loss on the ticket', () => {
    show();
    const chip = screen.getByTestId('fill-cost');
    // widths: 0.60 on the short + 0.30 on the long = 0.90 → $90 a contract
    expect(chip.textContent).toContain('$90 to cross');
    expect(chip.textContent).toMatch(/% of max loss/);
  });

  it('measures against the structure, not the credit: a 20-wide spread risks about $1,600', () => {
    show();
    // $90 of 2000 − 400 = 1600 → 5.6%, over the cheap band and under the bad one
    expect(screen.getByTestId('fill-cost').textContent).toContain('5.6% of max loss');
  });
});
