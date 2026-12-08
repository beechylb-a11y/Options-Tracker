// ── 0DTE entry and exit times (Dec 2026) ──
//
// Vasa, 8 Dec 2026: enter between 10:45 and 11:00 New York; close share-settled
// (SPY, QQQ, IWM, single stocks) between 15:30 and 15:45; hold cash-settled (SPX/SPXW,
// XSP, NDX, RUT) from 15:30 to expiry. Checked on the ThetaData quotes, every 0DTE day
// 25 Nov 2020 – 23 Nov 2026 (tools/theta-window-test.mjs, claude/0dte-entry-exit-window-dec2026.md):
//   • exits: holding cash-settled to settlement beat every time exit (13:30, 15:00, 15:30,
//     15:45) for credit spreads, flies and debit verticals; share-settled 15:45 beat 15:00
//     for credit spreads. Together the new exits beat the old 15:00 / 13:30 rules on every
//     symbol at natural fills (credit +0.003 to +0.036 R a trade, flies up to +0.36 R).
//   • entry: 10:45–11:00 was no different from 10:30 for credit spreads and flies, and
//     slightly worse for debit verticals (not significant); later entries (11:30–12:30)
//     were worse for debit verticals.
// The engine's scores still measure the move to the 15:00 working close (session.js
// HOURS_CLOSE): changing that moves every score and was left out of this change.

import { isCashSettled0 } from './data.js';

export const ENTRY0 = { from: '10:45', to: '11:00', fromMin: 10 * 60 + 45, toMin: 11 * 60 };
export const CLOSE0 = { from: '15:30', to: '15:45', fromMin: 15 * 60 + 30, toMin: 15 * 60 + 45 };
export const BELL0_MIN = 16 * 60;

/**
 * The exit for a 0DTE position on `underlying`.
 *   cash-settled  { hold: true,  exitEt '16:00' } — held to the 16:00 settlement
 *   into shares   { hold: false, exitEt '15:45' } — closed between 15:30 and 15:45
 * windowEt / windowMin is 15:30 for both: when the close starts (shares) or when the
 * position is left to settle (cash).
 */
export function exit0(underlying) {
  return isCashSettled0(underlying)
    ? { hold: true, exitEt: '16:00', exitMin: BELL0_MIN, windowEt: CLOSE0.from, windowMin: CLOSE0.fromMin, label: 'hold to the 16:00 settlement' }
    : { hold: false, exitEt: CLOSE0.to, exitMin: CLOSE0.toMin, windowEt: CLOSE0.from, windowMin: CLOSE0.fromMin, label: `close ${CLOSE0.from}–${CLOSE0.to}` };
}
