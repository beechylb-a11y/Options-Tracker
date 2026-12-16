// ── Record every scan result (Nov 2026, autotrack step A) ──
//
// After a scan, every result with legs becomes a shadow verdict with one real quote
// on its legs taken at that moment — the "price it in TWS" step, done for every row
// instead of the few that get clicked. Shared by the app (Decision Engine scans,
// posted through the server) and the Mac's timed scans (bridge/autotrack.js, written
// straight to the database): the caller passes `post`.
//
// Node-safe: no browser globals, explicit .js imports, fetch injected.

import { tradingSession } from '../engine/session.js';
import { nearestExpiry, addDaysYmd, dteBetween, fridaysFrom, timeSpreadDefaults } from './expiries.js';
import { shadowLegs, withLegExpiries } from '../engine/shadow.js';
import { scanShadowRow, snapLegs, comboFromQuotes, quoteKey, usSessionOpen, twsGreeksOf, sumGreeks, widenWings } from '../engine/scanShadow.js';

/**
 * The wing widths measured beside the engine's own (16 Dec 2026). The engine builds at
 * 0.5 of the expected move, so 0.4x is the old 0.2 wing and 2x is the 1.0 the strike
 * study liked. Both are quoted, neither is traded: Vasa keeps 0.5 and shadows the two.
 */
export const WING_FACTORS = [0.4, 2];

const HDR = { 'ngrok-skip-browser-warning': '1' };

async function getJson(fetchImpl, url, ms, init = {}) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    const r = await fetchImpl(url, { ...init, headers: { ...HDR, ...(init.headers || {}) }, signal: ctrl.signal });
    const j = await r.json().catch(() => null);
    if (!r.ok || !j) return { error: (j && j.error) || `HTTP ${r.status}` };
    return j;
  } catch (e) {
    return { error: e && e.name === 'AbortError' ? `no answer in ${Math.round(ms / 1000)} s` : 'bridge not reachable' };
  } finally { clearTimeout(t); }
}

/** Ask the bridge for quotes on a list of contracts → Map(quoteKey per underlying|expiry → quote). */
export async function fetchQuotes({ bridgeUrl, contracts, fetchImpl = fetch, ms = 45000 }) {
  const out = new Map();
  if (!bridgeUrl || !contracts.length) return { map: out, error: null };
  const j = await getJson(fetchImpl, bridgeUrl + '/api/quotes', ms, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ contracts }),
  });
  if (j.error) return { map: out, error: j.error };
  for (const q of j.quotes || []) {
    if (!q || q.error) continue;
    out.set(`${q.underlying}|${q.expiry}|${quoteKey(q.strike, q.right)}`, q);
  }
  return { map: out, error: null, underlyings: j.underlyings || {} };
}

/** The quote map for one underlying and expiry, keyed the way comboFromQuotes reads it. */
export function quotesFor(map, underlying, expiry) {
  const pre = `${underlying}|${expiry}|`, und = `${underlying}|`;
  const m = new Map();
  for (const [k, q] of map) {
    if (k.startsWith(pre)) m.set(k.slice(pre.length), q);
    // Every expiry of the underlying, keyed strike|right|expiry: where a back-month leg
    // (a calendar's or diagonal's long) finds its quote (legQuoteKey).
    if (k.startsWith(und)) { const [, e, strike, right] = k.split('|'); m.set(`${strike}|${right}|${e}`, q); }
  }
  return m;
}

/**
 * Record a finished scan.
 * @param o.mode       '0dte' | '45dte'
 * @param o.results    computeScan output
 * @param o.bridgeUrl  bridge base URL ('' → rows are model-priced)
 * @param o.post       async (payload) => any — writes one shadow row
 * @param o.source     'scan-app' | 'scan-auto'
 * @param o.greeks     also ask TWS for each structure's greeks (autotrack, Dec 2026),
 *                     best-ranked first, within greeksBudgetMs. 0DTE: the gamma check runs on
 *                     them (the rest keep the modelled one). 45DTE: the score with theta
 *                     efficiency is recorded beside the scan's own (inputs.withGreeks)
 * @returns { rows, recorded, failed, quoted, duplicates, greeks, errors[] }
 */
export async function recordScanResults({ mode, results, bridgeUrl = '', post, source, account = '', scanAt = new Date(),
  fetchImpl = (typeof fetch !== 'undefined' ? fetch : null), engineCommit = null, rulesHash = null, now = new Date(),
  greeks = false, greeksBudgetMs = 120000, wingFactors = WING_FACTORS } = {}) {
  const is0 = mode === '0dte';
  // Outside the cash session a scan prices off the last close and dates itself to the
  // next session: nothing honest to record.
  if (!usSessionOpen(now)) return { rows: [], recorded: 0, failed: 0, quoted: 0, errors: [], skipped: 'market closed' };
  const session = tradingSession(now);
  const todayYmd = session.yyyymmdd;
  const items = (results || []).filter(x => x && x.result && Array.isArray(x.result.legs) && x.result.legs.length && Number(x.data && x.data.price) > 0);
  const ranked = (results || []).filter(x => x && x.result);
  const errors = [];
  const plans = [];
  for (const item of items) {
    let expiry = todayYmd, dte = null, far = null;
    const strat = item.result.legStrat || item.result.bestStrat || '';
    const timeSpread = !is0 && /calendar|diagonal/i.test(strat);
    if (!is0) {
      // 45DTE trades one listed expiry: the one nearest today + 45, as the ticket picks it.
      let list = null;
      if (bridgeUrl && fetchImpl) {
        const c = await getJson(fetchImpl, `${bridgeUrl}/api/option-chain?underlying=${encodeURIComponent(item.underlying)}`, 20000);
        if (!c.error && Array.isArray(c.expirations)) list = c.expirations;
      }
      const exps = list && list.length ? list : fridaysFrom(todayYmd);
      expiry = nearestExpiry(exps, todayYmd, addDaysYmd(todayYmd, 45), 1) || addDaysYmd(todayYmd, 45);
      // A calendar or diagonal trades two expiries (Dec 2026): the short on the 45-day
      // one, the long about a month later (six weeks for a diagonal) — the ticket's own
      // defaults. Recorded on one expiry, a calendar was the same contract long and
      // short: a mark of 0 for ever.
      if (timeSpread) {
        const ts = timeSpreadDefaults(strat, 45, exps, todayYmd);
        if (ts.near && ts.far) { expiry = ts.near; far = ts.far; }
        else { errors.push(`${item.underlying}: no later expiry listed for the ${strat.toLowerCase()}`); continue; }
      }
      dte = dteBetween(todayYmd, expiry);
    }
    let legs = shadowLegs(item.result.legs);
    if (far) {
      if (legs.length !== item.result.legs.length) { errors.push(`${item.underlying}: ${strat.toLowerCase()} legs not readable`); continue; }
      legs = withLegExpiries(legs, item.result.legs, { near: expiry, far });
    }
    let snap = null, listed = null;
    if (bridgeUrl && fetchImpl) {
      const strikesOf = e => getJson(fetchImpl, `${bridgeUrl}/api/listed-strikes?underlying=${encodeURIComponent(item.underlying)}&expiry=${e}`, 35000);
      const ls = await strikesOf(expiry);
      const lsFar = far ? await strikesOf(far) : null;
      if (!ls.error && !(lsFar && lsFar.error)) { snap = snapLegs(legs, ls, Number(item.data.price), 0.005, lsFar); legs = snap.legs; listed = ls; }
    }
    plans.push({ item, expiry, far, dte, legs, snap, listed, rank: ranked.indexOf(item) + 1 });
  }
  // Wing-width pair (16 Dec 2026): for a 45DTE wing structure, the same legs with the
  // longs pushed WING_FACTOR further out, snapped to listed strikes, quoted in the same
  // request. Recorded beside the real row for the dollar comparison; never traded.
  if (!is0) for (const p of plans) {
    if (p.snap && !p.snap.ok) continue;
    p.alt = [];
    for (const factor of wingFactors || []) {
      const moved = widenWings(p.legs, factor);
      if (!moved) continue;
      const snap = p.listed ? snapLegs(moved, p.listed, Number(p.item.data.price), 0.05) : null;
      if (snap && !snap.ok) continue;               // a wing that isn't listed: skip that arm
      const legs = snap ? snap.legs : moved;
      // A narrowed wing can land on the short itself once snapped: no structure left.
      if (legs.some(l => legs.some(o => o !== l && o.right === l.right && o.strike === l.strike))) continue;
      p.alt.push({ legs, factor });
    }
  }
  // One quote request for the whole scan, legs deduped.
  let qmap = new Map(), quoteErr = null;
  if (bridgeUrl && fetchImpl && plans.length) {
    const seen = new Set(), contracts = [];
    for (const p of plans) {
      if (p.snap && !p.snap.ok) continue;               // structure would change: don't quote it
      for (const l of [...p.legs, ...(p.alt || []).flatMap(a => a.legs)]) {
        const e = l.expiry || p.expiry;
        const k = `${p.item.underlying}|${e}|${l.strike}|${l.right}`;
        if (!seen.has(k)) { seen.add(k); contracts.push({ underlying: p.item.underlying, expiry: e, strike: l.strike, right: l.right }); }
      }
    }
    const fq = await fetchQuotes({ bridgeUrl, contracts, fetchImpl });
    qmap = fq.map; quoteErr = fq.error;
    if (quoteErr) errors.push(`quotes: ${quoteErr}`);
  }
  // TWS greeks per structure (Dec 2026): one /api/option-greeks call each, the same as
  // a ticket's Fetch greeks, one at a time (the route sets the connection's market data
  // type), best-ranked first, stopping at the budget. A miss leaves the modelled check.
  const greekMap = new Map();
  let greeksAsked = 0;
  // 45DTE too (16 Dec 2026): theta and the structure's max loss give the theta
  // efficiency the 45DTE score otherwise fills with a neutral 8 of 15. Two expiries are
  // asked one at a time (the route takes one) and summed.
  if (greeks && bridgeUrl && fetchImpl && plans.length) {
    const t0 = Date.now();
    for (const p of [...plans].sort((a, b) => a.rank - b.rank)) {
      if (p.snap && !p.snap.ok) continue;
      if (Date.now() - t0 > greeksBudgetMs) { errors.push(`greeks: budget reached after ${greeksAsked} of ${plans.length}`); break; }
      greeksAsked++;
      const byExp = new Map();
      for (const l of p.legs) { const e = l.expiry || p.expiry; if (!byExp.has(e)) byExp.set(e, []); byExp.get(e).push({ strike: l.strike, right: l.right, qty: l.qty }); }
      const parts = [];
      for (const [e, legs] of byExp) {
        const d = await getJson(fetchImpl, `${bridgeUrl}/api/option-greeks?underlying=${encodeURIComponent(p.item.underlying)}&expiry=${e}&legs=${encodeURIComponent(JSON.stringify(legs))}`, 30000);
        parts.push(twsGreeksOf(d, { anyNet: byExp.size > 1 }));
      }
      const g = sumGreeks(parts);
      if (g) greekMap.set(p, g);
    }
  }
  const rows = [];
  let recorded = 0, failed = 0, quoted = 0, duplicates = 0;
  for (const p of plans) {
    const quote = p.snap && !p.snap.ok ? null : comboFromQuotes(p.legs, quotesFor(qmap, p.item.underlying, p.expiry));
    const arms = (p.alt || []).map(a => ({ ...a, quote: comboFromQuotes(a.legs, quotesFor(qmap, p.item.underlying, p.expiry)) }))
      .filter(a => a.quote && a.quote.ok);
    const row = scanShadowRow({ mode, item: p.item, legs: p.legs, expiry: p.expiry, session, quote: quote && quote.ok ? quote : null,
      source, scanAt, rank: p.rank, of: ranked.length, account, engineCommit, rulesHash, snap: p.snap, dte: p.dte, greeks: greekMap.get(p) || null,
      wingAlt: arms });
    if (!row) continue;
    if (row.entrySource === 'quote') quoted++;
    rows.push(row);
    if (!post) continue;
    // A writer that answers null already had this row (the same scan slot run twice).
    try { const res = await post(row); if (res === null) duplicates++; else recorded++; }
    catch (e) { failed++; errors.push(`${row.underlying}: ${(e && e.message) || 'not saved'}`); }
  }
  return { rows, recorded, failed, quoted, duplicates, greeks: greekMap.size, errors };
}
