// ── Why a max-loss chance is blank (Dec 2026) ──
//
// The tile used to print "no greeks" whenever P(max loss) was null. Greeks were never
// the reason: the 45DTE figure comes from IV and the wings, and the engine leaves it
// out on purpose for structures that have no wing to finish beyond (calendars,
// diagonals, reversed condors) or no max loss at all (naked shorts). 166 of 260 45DTE
// scan verdicts from 30 Nov to 15 Dec were calendars or diagonals, every one of them
// "no greeks". (claude/45dte-pass-no-greeks-dec2026.md)

import { UNDEFINED_RISK } from './data.js';

/** What to show in place of a null P(max loss): { v, sub, title }. */
export function pmlBlank(strategy) {
  const s = String(strategy || '');
  if (/calendar|diagonal/i.test(s)) return { v: 'not computed', sub: 'two expiries: max loss is the debit',
    title: 'A calendar or diagonal has no wing to finish beyond. The most it can lose is the debit paid, when price moves far from the strike.' };
  if (/reversed/i.test(s)) return { v: 'not computed', sub: 'max loss is the debit, between the strikes',
    title: 'A reversed condor loses its debit when price stays between the middle strikes, not beyond a wing.' };
  if (UNDEFINED_RISK.has(s)) return { v: 'no limit', sub: 'naked short: the loss has no floor',
    title: 'A naked short has no max loss, so there is no chance of reaching it to show.' };
  return { v: '—', sub: 'needs price and IV', title: 'The engine needs the underlying price and IV to work out the chance of finishing beyond a wing.' };
}
