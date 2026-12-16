/**
 * Paper against real money, same engine and same rules (16 Dec 2026).
 *
 * Vasa, going live on the real accounts: "i dont think they should be that different
 * same engine same rules but evolving with evidence. but want to track that."
 *
 * The honest expectation is that they WILL differ, and in one direction: a paper fill is
 * handed to you, a real one has to be met by somebody. The ThetaData work found these
 * structures make roughly nothing at mid and lose at natural fills, so the gap between
 * the two books is mostly the spread. That is why fill quality sits beside the result
 * here rather than in another card.
 *
 * Two things can confound it and are reported rather than hidden: a different mix of
 * names or structures on each side, and too few real trades to read anything at all.
 */
import { storyTrades } from './tradeStory.js';
import { isPaperAccount } from './stats.js';
import { isArchivedId } from './accountStatus.js';

export const PVR_MIN = 20;        // trades a side before the comparison says anything

// A blank cell is "not recorded", not zero: averaging blanks in as zeros would quietly
// understate the slippage on the side with fewer recorded fills.
const num = v => {
  const s = String(v ?? '').replace(/[$,\s]/g, '');
  if (!s) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
};
const mean = xs => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const sd = xs => {
  if (xs.length < 2) return null;
  const m = mean(xs);
  return Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / (xs.length - 1));
};

/**
 * Closed trades split by the kind of money. Archived accounts stay out, as everywhere.
 *
 * A ticket with no account belongs to neither book. storyTrades lets a blank through
 * for whichever account is asked about, so each account is handed its own rows only:
 * otherwise four untagged June tickets read as twelve real-money trades (once for each
 * of three real accounts) and four more on paper. They are counted in `untagged` so the
 * card can say so instead of dropping them without a word.
 */
export function splitPaperReal(rows, accounts = []) {
  const acctOf = r => String((r && r.Account) || '').trim();
  const ids = new Set();
  for (const r of rows || []) if (acctOf(r)) ids.add(acctOf(r));
  for (const a of accounts || []) if (a && a.id) ids.add(String(a.id));
  const paper = [], real = [];
  for (const id of ids) {
    if (isArchivedId(id, accounts)) continue;
    const side = isPaperAccount(id, accounts) ? paper : real;
    side.push(...storyTrades((rows || []).filter(r => acctOf(r) === id), id, accounts));
  }
  const untagged = storyTrades((rows || []).filter(r => r && !acctOf(r)), '', accounts).length;
  const by = (a, b) => (a.closeDate < b.closeDate ? -1 : a.closeDate > b.closeDate ? 1 : 0);
  return { paper: paper.sort(by), real: real.sort(by), untagged };
}

/** One side's record. Slippage comes from the trade log, not from the result. */
export function sideStats(trades, rows = []) {
  const t = trades || [];
  const wins = t.filter(x => x.pnl > 0), losses = t.filter(x => x.pnl <= 0);
  const rs = t.map(x => x.r).filter(Number.isFinite);
  const won = wins.reduce((a, x) => a + x.pnl, 0), lost = Math.abs(losses.reduce((a, x) => a + x.pnl, 0));
  const refs = new Set(t.map(x => String(x.ref)));
  const slip = (rows || []).filter(r => refs.has(String(r['Ticket Ref'] ?? ''))).map(r => num(r['Entry Slippage'])).filter(Number.isFinite);
  return {
    n: t.length,
    winPct: t.length ? Math.round(wins.length / t.length * 100) : null,
    avgWin: wins.length ? Math.round(mean(wins.map(x => x.pnl))) : null,
    avgLoss: losses.length ? Math.round(mean(losses.map(x => x.pnl))) : null,
    expectancy: t.length ? Math.round(mean(t.map(x => x.pnl))) : null,
    avgR: rs.length ? Math.round(mean(rs) * 1000) / 1000 : null,
    sdR: sd(rs),
    rN: rs.length,
    profitFactor: lost > 0 ? Math.round(won / lost * 100) / 100 : null,
    slippage: slip.length ? Math.round(mean(slip) * 100) / 100 : null,
    // Slippage is recorded as a price difference; a contract is 100 of them, so the
    // dollar figure is the one that sits beside the rest of the table.
    slippageDollars: slip.length ? Math.round(mean(slip) * 100) : null,
    slipN: slip.length,
    total: Math.round(t.reduce((a, x) => a + x.pnl, 0)),
  };
}

/** What each side traded, so a mix difference isn't read as a result difference. */
function mixOf(trades, key) {
  return new Set((trades || []).map(t => t[key]).filter(Boolean));
}

/**
 * The comparison, with its own caveats attached.
 * @returns { paper, real, ready, need, mix, gap, untagged }  gap: the avg-R difference and whether
 *   it is bigger than the noise in it (two standard errors).
 */
export function paperVsReal(rows, accounts = [], { minN = PVR_MIN } = {}) {
  const { paper, real, untagged } = splitPaperReal(rows, accounts);
  const p = sideStats(paper, rows), r = sideStats(real, rows);
  const ready = p.n >= minN && r.n >= minN;
  const mix = {
    onlyPaper: [...mixOf(paper, 'und')].filter(u => !mixOf(real, 'und').has(u)).sort(),
    onlyReal: [...mixOf(real, 'und')].filter(u => !mixOf(paper, 'und').has(u)).sort(),
    paperStrategies: [...mixOf(paper, 'family')].sort(),
    realStrategies: [...mixOf(real, 'family')].sort(),
  };
  let gap = null;
  if (ready && p.avgR != null && r.avgR != null && p.sdR != null && r.sdR != null) {
    const diff = r.avgR - p.avgR;
    const se = Math.sqrt(p.sdR ** 2 / p.rN + r.sdR ** 2 / r.rN);
    gap = { diff: Math.round(diff * 1000) / 1000, se: Math.round(se * 1000) / 1000, real: Math.abs(diff) > 2 * se };
  }
  return { paper: p, real: r, ready, need: minN, mix, gap, untagged };
}

/** One line a person can act on. */
export function paperVsRealRead(c) {
  if (!c) return '';
  if (!c.ready) {
    const short = c.real.n < c.need ? `real money (${c.real.n} of ${c.need})` : `paper (${c.paper.n} of ${c.need})`;
    return `Too few closed trades on ${short} to compare yet.`;
  }
  if (!c.gap) return 'Both sides have trades, but not enough with a risk figure to compare R.';
  const worse = c.gap.diff < 0;
  if (!c.gap.real) {
    return `Real money is ${Math.abs(c.gap.diff).toFixed(2)}R ${worse ? 'behind' : 'ahead of'} paper, inside the noise `
      + `(±${(2 * c.gap.se).toFixed(2)}R) — the two books are reading the same so far.`;
  }
  return `Real money is ${Math.abs(c.gap.diff).toFixed(2)}R ${worse ? 'behind' : 'ahead of'} paper, outside the noise `
    + `(±${(2 * c.gap.se).toFixed(2)}R). ${worse ? 'Check the fills first: a paper fill is given to you, a real one has to be met.' : 'Worth checking the mix before believing it.'}`;
}
