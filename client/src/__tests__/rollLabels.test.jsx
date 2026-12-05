/* Roll tab labels (Dec 2026): the spot under the strike picture rounded; the legs label says what moves. */
import React from 'react';
import { render, screen, cleanup } from '@testing-library/react';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { RollBeforeAfter } from '../components/TicketVisual';
vi.mock('../utils/api', () => ({ api: {} }));
import { legsMovedLabel } from '../components/OrderTicket';

describe('roll tab labels', () => {
  afterEach(() => cleanup());
  it('the spot label is rounded to cents', () => {
    const legs = [{ strike: 640, right: 'C', qty: -1, expiry: '20270115' }, { strike: 670, right: 'C', qty: 1, expiry: '20270115' }];
    const { container } = render(<RollBeforeAfter oldLegs={legs} newLegs={legs} spot={626.280029296875} ncdOld={1} ncdNew={1.5} />);
    expect(container.textContent).toMatch(/626\.28/);
    expect(container.textContent).not.toMatch(/626\.2800/);
  });
  it('says what moves', () => {
    expect(legsMovedLabel(0, true)).toBe('Legs — strikes unchanged · expiry moves');
    expect(legsMovedLabel(0, false)).toBe('Legs — old → new (nothing moves yet)');
    expect(legsMovedLabel(1, false)).toBe('Legs — old → new (1 strike moves)');
    expect(legsMovedLabel(2, true)).toBe('Legs — old → new (2 strikes move)');
  });
});
