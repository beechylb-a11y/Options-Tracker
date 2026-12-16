// The open board's summary, for the page header's tiles (Dec 2026). The board is
// the only thing that runs the check-up, so it owns open P&L, risk and what needs
// a look, and publishes them here; the header, which is on every page, shows the
// last summary it was given and says when it is no longer being refreshed.
import { useSyncExternalStore } from 'react';

let summary = null;   // { rows, held, working, priced, pnl, risk, cap, act, first, second, unjudged, checking, at }
let boards = 0;       // boards on screen now
let snap = { summary, live: false };
const subs = new Set();
const emit = () => { snap = { summary, live: boards > 0 }; subs.forEach(f => f()); };
const subscribe = f => { subs.add(f); return () => subs.delete(f); };

export function setBoardSummary(next) { summary = next ? { ...next, at: Date.now() } : null; emit(); }
/** The board calls this on mount; the function it returns on unmount. */
export function boardShown() { boards += 1; emit(); return () => { boards = Math.max(0, boards - 1); emit(); }; }
const get = () => snap;
/** { summary, live } — live is false once no board is on screen (the summary is then the last one). */
export const useBoardSummary = () => useSyncExternalStore(subscribe, get, get);
export const boardSummary = () => snap;
export function _resetHeaderStore() { summary = null; boards = 0; emit(); }
