// ── Scan results as shadow verdicts (Nov 2026, autotrack step A) ──
//
// Until now a shadow row was written only for a ticket that was opened and left alone
// for 20 s, so the learning loop saw whatever happened to be clicked: a sample chosen
// by hand. Every scan result is recorded here instead — the best, the blocked and the
// low scores alike — because a score or a gate can only be judged against what it
// ranked low or stopped. Filtering happens at analysis time, never at capture.
//
// Pure functions (node-safe: explicit .js imports, no browser globals). The app's scan
// and the Mac's timed scan (bridge/autotrack.js) both build their rows here.

import { shadowLegs, shadowSig, fairNet0, fairNet45, riskPerCt, isTimeSpreadLegs } from './shadow.js';
import { defaultHalfSpread } from './managed.js';
import { scanConfidence } from './scanConfidence.js';
import { calc45DTE } from './calc45dte.js';
import { scanCalcInputs } from './scanInputs.js';
import { edgeTooLow } from './edgeGate.js';
import { gammaCheckOf } from './gammaCheck.js';
import { gammaMoveCost, MOVE_COST_BANDS, LONG_GAMMA_STRATS } from './calc0dte.js';

export const SCAN_SOURCE = { auto: 'scan-auto', app: 'scan-app' };

const r2 = x => Math.round(x * 100) / 100;
const num = v => { const n = Number(v); return Number.isFinite(n) ? n : null; };

/** Which bucket a scan result falls in: blocked / pass / trade (never 'unsized': no scan is sized). */
export function scanCategory(result, mode) {
  if (!result) return null;
  if (result.hardBlocker || (Array.isArray(result.blockers) && result.blockers.length)) return 'blocked';
  if (result.setup === 'No setup' || result.bestRating === 'POOR') return 'pass';
  // Minimum edge score (Dec 2026, accepted suggestion "edge"): a scan's edge score is
  // its setup score, and under the floor it is a pass like a ticket. The 75 floor is
  // 0DTE's; a 45DTE scan keeps the engine's own "No setup" line (edgeGate.js).
  if (edgeTooLow(result.setupScore, mode)) return 'pass';
  return 'trade';
}

/** The headline a scan row stands for, in the ticket's words where it has them. */
export function scanVerdict(result, mode) {
  const c = scanCategory(result, mode);
  if (c === 'blocked') return 'Blocked';
  if (c === 'pass') return result.setup === 'No setup' ? 'No setup' : 'Pass on this one';
  return Array.isArray(result.warnings) && result.warnings.length ? 'Trade with caution' : 'Trade';
}

export function scanBlockers(result) {
  if (!result) return [];
  return [result.hardBlocker, ...(Array.isArray(result.blockers) ? result.blockers : [])]
    .filter(Boolean).map(String).filter((b, i, a) => a.indexOf(b) === i);
}

/** New York wall clock 'HH:MM' of a moment — the scan slot that goes in the row's key. */
export function slotOf(at = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', hour12: false })
    .formatToParts(new Date(at)).map(x => [x.type, x.value]));
  return `${p.hour === '24' ? '00' : p.hour}:${p.minute}`;
}

/**
 * Move each leg onto the nearest listed strike of its right.
 * The scan has no listed strikes (the ticket fits to them, the scan does not), and an
 * unlisted strike can't be quoted. A leg moved further than `tolPct` of spot means the
 * structure would change: ok = false, and the caller records the row model-priced.
 * @returns { legs, shift, ok }
 */
export function snapLegs(legs, listed, spot, tolPct = 0.005, listedFar = null) {
  if (!listed || (!Array.isArray(listed.calls) && !Array.isArray(listed.puts))) return { legs, shift: 0, ok: true, snapped: false };
  let shift = 0;
  // A leg with its own expiry (the back month of a calendar or diagonal) snaps to that
  // expiry's strikes when they are known.
  const poolOf = l => { const src = l.expiry && listedFar ? listedFar : listed; return (l.right === 'C' ? src.calls : src.puts) || []; };
  const nearest = (pool, k0) => { let best = pool[0]; for (const k of pool) if (Math.abs(k - k0) < Math.abs(best - k0)) best = k; return Number(best); };
  let out = legs.map(l => {
    const pool = poolOf(l);
    if (!pool.length) return l;
    const best = nearest(pool, l.strike);
    shift = Math.max(shift, Math.abs(best - l.strike));
    return { ...l, strike: best };
  });
  // A calendar is one strike on two expiries. When the two chains snap it apart, take the
  // candidate both expiries list (nearest the engine's strike); with none it is not a calendar.
  let calendarSplit = false;
  const oneStrike = new Set(legs.map(l => `${l.strike}${l.right}`)).size === 1 && new Set(legs.map(l => l.expiry || '')).size > 1;
  if (oneStrike && new Set(out.map(l => l.strike)).size > 1) {
    const both = [...new Set(out.map(l => l.strike))].filter(k => out.every(l => poolOf(l).map(Number).includes(k)));
    if (both.length) {
      const k = nearest(both, legs[0].strike);
      out = out.map(l => ({ ...l, strike: k }));
      shift = Math.abs(k - legs[0].strike);
    } else calendarSplit = true;
  }
  // Two legs landing on the same contract would change the structure too.
  const kOf = l => `${l.strike}${l.right}${l.expiry || ''}`;
  const keys = out.map(kOf);
  const collapsed = calendarSplit || (new Set(keys).size < keys.length && new Set(legs.map(kOf)).size === legs.length);
  const ok = !collapsed && (!(spot > 0) || shift <= tolPct * spot);
  return { legs: ok ? out : legs, shift: r2(shift), ok, snapped: true };
}

/**
 * Is the US cash session open at `at` (weekday, 09:30–16:00 New York)? A scan after the
 * close prices against the last close and dates itself to the next session, so it is
 * not recorded. (Market holidays are not known here; the bridge then serves frozen
 * quotes and the row says so in its quote's age.)
 */
export function usSessionOpen(at = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false })
    .formatToParts(new Date(at)).map(x => [x.type, x.value]));
  if (p.weekday === 'Sat' || p.weekday === 'Sun') return false;
  const m = (p.hour === '24' ? 0 : +p.hour) * 60 + +p.minute;
  return m >= 9 * 60 + 30 && m < 16 * 60;
}

export const quoteKey = (strike, right) => `${Number(strike)}|${right}`;
/** A leg's key in a quote map: a back-month leg (its own `expiry`) is keyed with it. */
export const legQuoteKey = l => (l.expiry ? `${Number(l.strike)}|${l.right}|${l.expiry}` : quoteKey(l.strike, l.right));

/**
 * Price a structure from per-leg quotes, per share, in the shadow sign convention
 * (+ credit / − debit for an entry; mark = what the holding is worth).
 *   open    opening at the touch (natural): buy at the ask, sell at the bid
 *   close   closing at the touch: sell longs at the bid, buy shorts at the ask
 *   mid     opening at mid (+ credit / − debit)
 *   mark    Σ qty × mid
 *   spread  natural width, Σ |qty| × (ask − bid); halfSpread = spread ÷ 2
 * A leg with an ask and no bid (a far wing nobody bids) counts as bid 0.
 * @param quotes Map or object: quoteKey(strike, right) → { bid, ask }
 */
export function comboFromQuotes(legs, quotes) {
  const get = k => (quotes instanceof Map ? quotes.get(k) : quotes && quotes[k]);
  let open = 0, close = 0, mark = 0, spread = 0, delayed = false, frozen = false;
  const missing = [], legQ = [];
  for (const l of legs || []) {
    const q = get(legQuoteKey(l));
    const ask = num(q && q.ask), bid0 = num(q && q.bid);
    if (!(ask > 0)) { missing.push(`${l.strike}${l.right}${l.expiry ? '@' + l.expiry : ''}`); continue; }
    const bid = bid0 != null && bid0 >= 0 && bid0 <= ask ? bid0 : 0;
    const mid = (bid + ask) / 2;
    open += l.qty > 0 ? -l.qty * ask : -l.qty * bid;
    close += l.qty > 0 ? l.qty * bid : l.qty * ask;
    mark += l.qty * mid;
    spread += Math.abs(l.qty) * (ask - bid);
    // Delayed or frozen ticks carry a wider, staler market than the one an order meets:
    // a fill-cost reading taken off them is not evidence (16 Dec 2026).
    if (q && q.delayed) delayed = true;
    if (q && q.frozen) frozen = true;
    legQ.push({ strike: l.strike, right: l.right, ...(l.expiry ? { expiry: l.expiry } : {}), bid, ask });
  }
  if (missing.length || !legs || !legs.length) return { ok: false, missing };
  return { ok: true, open: r2(open), close: r2(close), mid: r2(-mark), mark: r2(mark), spread: r2(spread), halfSpread: r2(spread / 2),
    legs: legQ, missing, ...(delayed ? { delayed: true } : {}), ...(frozen ? { frozen: true } : {}) };
}

function safeGammaCheck(o) {
  try { return gammaCheckOf(o); } catch (e) { return null; }
}

/**
 * TWS greeks for a scan's legs (Dec 2026): /api/option-greeks' answer → the net and
 * per-leg rows gammaCheckOf reads. null unless TWS gave a net gamma and theta.
 */
export function twsGreeksOf(d, { anyNet = false } = {}) {
  if (!d || d.error || !d.net) return null;
  const g = Number(d.net.gamma), th = Number(d.net.theta);
  if (!Number.isFinite(g) || !Number.isFinite(th)) return null;
  // A whole structure with a net gamma or theta of exactly 0 is TWS not answering; one
  // expiry's share of a two-expiry structure (anyNet) is judged on the sum instead.
  if (!anyNet && (g === 0 || th === 0)) return null;
  const legRows = (Array.isArray(d.legs) ? d.legs : []).filter(l => l && l.greeks && Number.isFinite(Number(l.greeks.delta)))
    .map(l => ({ strike: Number(l.strike), right: String(l.right || '').toUpperCase(), qty: l.qty ?? null,
      iv: l.greeks.iv ?? null, delta: l.greeks.delta ?? null, gamma: l.greeks.gamma ?? null, theta: l.greeks.theta ?? null,
      optPrice: l.greeks.optPrice ?? null, tickType: l.greeks.tickType ?? null }));
  return { net: { delta: Number(d.net.delta), gamma: g, theta: th, vega: Number(d.net.vega) }, legRows,
    source: d.greekSource || null, dataType: d.dataType || null, asOf: d.asOf || null };
}

/** The greeks of a structure asked one expiry at a time: the nets added, the leg rows joined. null if any part is missing. */
export function sumGreeks(parts) {
  if (!Array.isArray(parts) || !parts.length || parts.some(x => !x || !x.net)) return null;
  if (parts.length === 1) return parts[0];
  const add = k => { const v = parts.map(x => Number(x.net[k])); return v.every(Number.isFinite) ? v.reduce((a, b) => a + b, 0) : NaN; };
  const net = { delta: add('delta'), gamma: add('gamma'), theta: add('theta'), vega: add('vega') };
  if (!Number.isFinite(net.gamma) || !Number.isFinite(net.theta) || net.theta === 0) return null;
  return { net, legRows: parts.flatMap(x => x.legRows || []), source: parts[0].source, dataType: parts[0].dataType, asOf: parts[0].asOf };
}

/**
 * The 45DTE score with TWS greeks (16 Dec 2026). A scan runs the engine with no theta
 * and no buying power, so "theta efficiency" scores a neutral 8 of 15 on every scan.
 * With the structure's theta from TWS and its max loss at the quoted entry as the
 * buying power, the engine is run again on the same inputs. The result is recorded
 * BESIDE the scan's own verdict (inputs.withGreeks), not in place of it: the app's
 * scans fetch no greeks, so the verdict and edge_score stay on the one scale every
 * other row is on, and the two scores can be compared once they settle.
 * @returns { setupScore, setup, tEff, tEffPts, theta, vega, delta, bpr, category, blockers, pMaxLoss, source } or null
 */
export function score45WithGreeks({ item, legs, entryNet, strategy, dte, greeks }) {
  if (!greeks || !greeks.net || !item || !item.result) return null;
  const bpr = riskPerCt({ legs, entry_net: entryNet });
  if (!(bpr > 0)) return null;
  // Outer-wing deltas for the skew-aware tail, single-expiry structures only.
  let wingDeltas;
  if (!isTimeSpreadLegs(legs) && Array.isArray(greeks.legRows) && greeks.legRows.length) {
    const ks = legs.map(l => l.strike), lo = Math.min(...ks), hi = Math.max(...ks);
    const dOf = k => { const r = greeks.legRows.find(x => x.strike === k && Number.isFinite(Number(x.delta))); return r ? Math.abs(Number(r.delta)) : null; };
    const lower = dOf(lo), upper = dOf(hi);
    if (lower != null || upper != null) wingDeltas = { lowerAbsDelta: lower, upperAbsDelta: upper };
  }
  let r;
  try {
    r = calc45DTE({ ...scanCalcInputs('45dte', item.underlying, item.data || {}), dte: Math.max(1, Math.round(dte || 45)),
      theta: greeks.net.theta, vega: Number.isFinite(greeks.net.vega) ? greeks.net.vega : 0,
      delta: Number.isFinite(greeks.net.delta) ? greeks.net.delta : 0, bpr, overrideStrategy: strategy || null,
      ...(wingDeltas ? { wingDeltas } : {}) });
  } catch (e) { return null; }
  if (!r || !Number.isFinite(r.setupScore)) return null;
  const te = (r.criteria || []).find(c => /^Theta efficiency/.test(c.label));
  return { setupScore: r.setupScore, setup: r.setup || null, tEff: +(greeks.net.theta / bpr).toFixed(5), tEffPts: te ? te.pts : null,
    theta: +Number(greeks.net.theta).toFixed(2), vega: Number.isFinite(greeks.net.vega) ? +greeks.net.vega.toFixed(2) : null,
    delta: Number.isFinite(greeks.net.delta) ? +greeks.net.delta.toFixed(2) : null, bpr,
    category: scanCategory(r, '45dte'), blockers: scanBlockers(r),
    pMaxLoss: r.pMaxLoss != null && Number.isFinite(r.pMaxLoss) ? +Number(r.pMaxLoss).toFixed(4) : null,
    source: greeks.source || null, dataType: greeks.dataType || null };
}

/**
 * One scan result → a shadow verdict payload (the same shape EnginePanel posts).
 * @param o.mode      '0dte' | '45dte'
 * @param o.item      a computeScan row: { underlying, result, data }
 * @param o.legs      shadow-shape legs to record (snapped), default from the result
 * @param o.expiry    YYYYMMDD
 * @param o.session   { dateISO, hoursToBell }
 * @param o.quote     comboFromQuotes() at the scan, or null
 * @param o.source    SCAN_SOURCE.auto | .app
 * @param o.scanAt    Date / ISO of the scan
 * @param o.rank, o.of   place in the scan's ranking
 * @param o.greeks    twsGreeksOf() / sumGreeks() for these legs, or null
 * @returns payload, or null when the result has no legs or no price
 */
/**
 * The same structure with its long wings pushed `factor` times further out — the long
 * legs only, the shorts untouched — or null when the legs are not a clean wing shape.
 *
 * Measuring a wing width (16 Dec 2026): the strike study reported in R, and R divides by
 * max loss, so a wider wing flatters the ratio by growing the denominator. On the study's
 * own rows a 20Δ condor lost about the same dollars at every wing (−$91 at 0.2, −$104 at
 * 0.5, −$82 at 1.0) while the capital at risk went from $1,304 to $6,989. So the question
 * is a dollar one, and the part that moves — what the fill costs — can be measured at the
 * scan itself, on the same name in the same minute, with no wait for the outcome.
 */
export function widenWings(legs, factor = 2) {
  if (!Array.isArray(legs) || !legs.length || !(factor > 0) || factor === 1) return null;
  if (legs.some(l => l.expiry)) return null;                 // time spreads have no wing
  const out = [];
  for (const right of ['P', 'C']) {
    const side = legs.filter(l => String(l.right).toUpperCase() === right);
    if (!side.length) continue;
    if (side.length !== 2) return null;
    const short = side.find(l => l.qty < 0), long = side.find(l => l.qty > 0);
    if (!short || !long || Math.abs(short.qty) !== Math.abs(long.qty)) return null;
    const w = Math.abs(Number(long.strike) - Number(short.strike));
    if (!(w > 0)) return null;
    const dir = Number(long.strike) < Number(short.strike) ? -1 : 1;
    out.push({ ...short }, { ...long, strike: r2(Number(short.strike) + dir * w * factor) });
  }
  return out.length === legs.length ? out.sort((a, b) => a.strike - b.strike) : null;
}

/** What one wing width cost to open, per contract, from its quote. */
export function wingArm(legs, quote, factor) {
  const q = quote && quote.ok ? quote : null;
  if (!q) return null;
  const risk = riskPerCt({ legs, entry_net: q.open });
  const short = legs.find(l => l.qty < 0), long = legs.find(l => l.qty > 0 && String(l.right).toUpperCase() === String(short && short.right).toUpperCase());
  return {
    factor, width: short && long ? r2(Math.abs(Number(long.strike) - Number(short.strike))) : null,
    open: q.open, mid: q.mid, spread: q.spread,
    spreadDollars: r2(q.spread * 100),                       // the natural width, per contract
    risk: risk != null ? r2(risk) : null,
    spreadPct: risk > 0 ? +(q.spread * 100 / risk * 100).toFixed(2) : null,
    ...(q.delayed ? { delayed: true } : {}), ...(q.frozen ? { frozen: true } : {}),
  };
}

export function scanShadowRow({ mode, item, legs: legsIn, expiry, session, quote, source, scanAt = new Date(), rank = null, of = null,
  account = '', engineCommit = null, rulesHash = null, snap = null, dte = null, greeks = null, wingAlt = null } = {}) {
  const result = item && item.result;
  if (!result || !Array.isArray(result.legs) || !result.legs.length) return null;
  const is0 = mode === '0dte';
  const data = item.data || {};
  const price = num(data.price);
  const legs = legsIn || shadowLegs(result.legs);
  if (!legs.length || !(price > 0) || !expiry || !session || !session.dateISO) return null;
  const at = new Date(scanAt);
  const slot = slotOf(at);
  const category = scanCategory(result, mode);
  const blockers = scanBlockers(result);
  const iv = num(data.iv);
  const days = num(dte) || 45;
  const q = quote && quote.ok ? quote : null;
  const halfSpread = q ? q.halfSpread : defaultHalfSpread(legs, item.underlying, price);
  const fair = is0 ? fairNet0(legs, price, result.emRemaining || (result.pMaxLossBasis && result.pMaxLossBasis.sigma) || 0)
    : fairNet45(legs, price, iv, days, item.underlying, expiry);
  // A quoted entry is the natural price (what opening at the touch got); the model
  // entry is fair less half the spread — the same footing, so the two compare.
  const entryNet = q ? q.open : fair != null ? r2(fair - halfSpread) : null;
  const strategy = result.legStrat || result.bestStrat || '';
  const scan = {
    source, at: at.toISOString(), slot, rank, of,
    setupScore: num(result.setupScore), decision: result.decision || null, scoreKind: 'setupScore',
    ...(snap && snap.snapped ? { snapShift: snap.shift, snapOk: snap.ok } : {}),
    quote: q ? { open: q.open, mid: q.mid, close: q.close, spread: q.spread, legs: q.legs, at: at.toISOString(),
      ...(q.delayed ? { delayed: true } : {}), ...(q.frozen ? { frozen: true } : {}) } : null,
  };
  const inputs = is0
    ? { em: num(data.em), sdLeft: num(result.emRemaining), emSource: data.emSource || null, vix: num(data.vix), vix1d: num(data.vix1d),
        atr: num(data.atr),
        // What the scan computed the verdict with: the hours left when computeScan was
        // given the session (Dec 2026), else 6.5 (a whole session, as scans ran before).
        hours: num(data.hours) || 6.5, hoursToBell: num(session.hoursToBell), sessionBasis: 'scan',
        regime: result.regime || null, dir: result.dirLabel || null,
        ivxEM: result.ivxEM > 0 ? +result.ivxEM.toFixed(2) : null, em365V1D: result.em365V1D > 0 ? +result.em365V1D.toFixed(2) : null,
        exitTarget: result.exitTarget ? (result.exitTarget.hold ? 'hold' : result.exitTarget.target) : null,
        // Gamma check (Dec 2026): scans fetch no greeks, so the gamma gate never ran on
        // them and the learning loop saw only tickets. Flat-vol modelled greeks from the
        // implied move left give every scan verdict a gamma reading. Labelled 'model'
        // and kept out of move_cost, which carries TWS greeks only.
        gammaCheck: safeGammaCheck({ legs, atr: num(data.atr), hoursLeft: num(session.hoursToBell), sdLeft: num(result.emRemaining),
          spot: price, hoursToBell: num(session.hoursToBell) }),
        scan }
    : { iv, ivr: num(data.ivr), hv: num(data.hv), vix: num(data.vix), dte: days, outlook: data.outlook || (data._trend && data._trend.outlook) || null,
        regime: result.regime || null, sessionBasis: 'scan', scan };
  // Confidence (Dec 2026): the engine re-run sized at this entry, so every verdict —
  // not only the logged trades — can be grouped by the score. Never blocks recording.
  let confidence = null;
  try {
    confidence = scanConfidence({ mode, item, legs, net: entryNet, strategy, dte: days, quoted: !!q });
  } catch (e) { confidence = null; }
  inputs.confidence = confidence;
  // Wing width, paired (16 Dec 2026): the same structure quoted at its own wing and at a
  // wider one, same name, same minute, so market direction cancels and the fill cost —
  // the only thing the strike study found moving — can be read in dollars per contract
  // long before any track finishes. Recorded, never traded; nothing here changes a verdict.
  if (!is0 && Array.isArray(wingAlt) && wingAlt.length) {
    const base = wingArm(legs, q, 1);
    const arms = base ? wingAlt.map(a => wingArm(a.legs, a.quote, a.factor)).filter(Boolean) : [];
    if (base && arms.length) inputs.wingTest = { v: 2, base,
      arms: arms.map(a => ({ ...a,
        dSpread: r2(a.spreadDollars - base.spreadDollars),
        dRisk: base.risk != null && a.risk != null ? r2(a.risk - base.risk) : null })) };
  }
  // TWS greeks (Dec 2026): when autotrack fetched them for these legs, the gamma check
  // runs on TWS's own numbers — the ones the live gate reads — and keeps the modelled
  // reading beside it, so the two can be compared. The row then carries the same
  // move_cost (full day) and inputs.gamma / theta as a ticket with fetched greeks, and
  // gammaCheck.wouldBlock says whether the live gate would have stopped it (the scan
  // itself runs without greeks, so its verdict never applies the block).
  let moveCost = null;
  if (is0 && greeks && greeks.net) {
    const tws = safeGammaCheck({ gamma: greeks.net.gamma, theta: greeks.net.theta, atr: num(data.atr), hoursLeft: num(session.hoursToBell),
      sdLeft: num(result.emRemaining), spot: price, hoursToBell: num(session.hoursToBell), legRows: greeks.legRows });
    if (tws) {
      tws.source = greeks.source; tws.dataType = greeks.dataType;
      tws.wouldBlock = !!(tws.short && tws.moveCost > MOVE_COST_BANDS.block && !LONG_GAMMA_STRATS.includes(strategy));
      inputs.gammaModel = inputs.gammaCheck;
      inputs.gammaCheck = tws;
      inputs.gamma = greeks.net.gamma; inputs.theta = greeks.net.theta;
      if (Number.isFinite(greeks.net.delta)) inputs.delta = greeks.net.delta;
      if (Number.isFinite(greeks.net.vega)) inputs.vega = greeks.net.vega;
      const mc = gammaMoveCost(greeks.net.gamma, greeks.net.theta, num(data.atr));
      if (mc && Number.isFinite(mc.costDay)) moveCost = +mc.costDay.toFixed(3);
    }
  }
  if (!is0 && greeks && greeks.net) {
    const wg = score45WithGreeks({ item, legs, entryNet, strategy, dte: days, greeks });
    if (wg) inputs.withGreeks = wg;
  }
  const v = {
    account: account || '', engine: is0 ? '0DTE' : '45DTE', sessionDate: session.dateISO,
    underlying: item.underlying, strategy, legs, expiry, spot: price,
    category, verdict: scanVerdict(result, mode), blockers: blockers.join('; ') || null,
    edgeScore: num(result.setupScore), ev: null, kellyUsd: null, contracts: null,
    entryNet: entryNet != null && Number.isFinite(entryNet) ? entryNet : null,
    entrySource: q ? 'quote' : 'model',
    win: null, risk: null, pop: null, entryHalfSpread: halfSpread,
    pMaxLoss: result.pMaxLoss != null && Number.isFinite(result.pMaxLoss) ? +Number(result.pMaxLoss).toFixed(4) : null,
    moveCost, inputs, decisionTs: null,
    engineCommit, rulesHash,
  };
  // One row per scan: the slot is in the key, so the 10:00 and the 10:30 look at the
  // same strikes are two entries at two prices, not one row overwritten by the later.
  v.sig = shadowSig({ sessionDate: v.sessionDate, engine: v.engine, underlying: v.underlying, strategy, legs, expiry, account: v.account })
    + `|${source}@${slot}`;
  return v;
}
