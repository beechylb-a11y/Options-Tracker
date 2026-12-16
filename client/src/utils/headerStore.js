// What the page header knows that the open board's tiles also show (Dec 2026):
// today's realised P&L and the daily loss cap. The header owns the figures and
// publishes them here, so the tiles and the header can never disagree. The board
// also says when its tiles are on screen, so the header can drop the same chips.
import { useSyncExternalStore } from 'react';

let figures = { todayPnl: 0, maxDailyLoss: 0, lossUsedPct: 0, authenticated: false };
let tiles = 0;
const subs = new Set();
const emit = () => subs.forEach(f => f());
const subscribe = f => { subs.add(f); return () => subs.delete(f); };

export function setHeaderFigures(next) {
  const n = { ...figures, ...next };
  if (n.todayPnl === figures.todayPnl && n.maxDailyLoss === figures.maxDailyLoss && n.lossUsedPct === figures.lossUsedPct && n.authenticated === figures.authenticated) return;
  figures = n; emit();
}
export const headerFigures = () => figures;
export const useHeaderFigures = () => useSyncExternalStore(subscribe, headerFigures, headerFigures);

/** The board calls this on mount; the function it returns on unmount. */
export function tilesShown() { tiles += 1; emit(); return () => { tiles = Math.max(0, tiles - 1); emit(); }; }
const tilesOn = () => tiles > 0;
export const useTilesOnScreen = () => useSyncExternalStore(subscribe, tilesOn, tilesOn);
export function _resetHeaderStore() { figures = { todayPnl: 0, maxDailyLoss: 0, lossUsedPct: 0, authenticated: false }; tiles = 0; emit(); }
