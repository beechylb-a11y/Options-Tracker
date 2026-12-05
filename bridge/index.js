// ================================================================
//  IBKR TWS BRIDGE — Local market data server for Options Tracker
//  Connects to TWS or IB Gateway on localhost (auto-detect), serves REST API on :3333
//  Expose via ngrok for Railway app to call
// ================================================================
import './env.js';
import './logStamp.js';
import express from 'express';
import { bridgeKeyGuard } from './auth.js';
import cors from 'cors';
import { IBApi, EventName, SecType, BarSizeSetting, WhatToShow } from '@stoqey/ib';
import net from 'net';
import { computeOvernight } from './esOvernight.js';
import { parseLegs, composeCombo, summarise, geometry, legKey, spreadProfile } from './replay.js';
import { daysBetween, nyToday, addDays, nearestExpiry, fridayNear, nearestStrike, strikeForDelta,
  interpAtDelta, termBiasFromIV, ivRankStats, realisedVol, avgIV, resolveSpot, nearestMonthly, nearestListed, histTtl, HIST_TTL_MS } from './volSurface.js';
import { groupIntoStructures, legPerShare } from './structures.js';
import { earningsBetween } from './earnings.js';
import { comboLegsOf, orderLegsSigned, legKeyOfContract } from './orderLegs.js';
import { amendCheck, stagedIdsOf, isOrderWarning } from './orderEdit.js';
import { buildStage, whatIfSummary, excessAfter, heldCheck, comboTick } from './stageOrder.js';
import { completedRecord, isFilled, withLegs } from './completedOrders.js';
import { SUMMARY_TAGS, foldSummary } from './accountSummary.js';
import { execRecord, mergeJournal, withCommission, pruneJournal, journalFills } from './execJournal.js';
import { greeksFromQuote, parityspot, nyRth, DAILY_GRID } from './bsModel.js';
import { execStem, comboMidOf, ticketSign, execSign, cutoffAction, dueCutoffs, prune } from './orderWatch.js';
import { createLiveBook, liveKey, parseLiveKey, sseFrame, comboQuote, markOf, TICKET_TTL_MS, DEFAULT_MAX_LINES } from './liveBook.js';
import { normaliseContracts, inBatches, quoteOut } from './quoteBatch.js';
import fs from 'fs';
import { execSync } from 'child_process';
import { fileURLToPath } from 'url';
import path from 'path';

const app = express();
app.use(cors({
  origin: '*',
  methods: ['GET', 'POST', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'ngrok-skip-browser-warning', 'X-Bridge-Key']
}));

// Handle preflight explicitly
app.options('*', (req, res) => {
  res.set({
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, ngrok-skip-browser-warning, X-Bridge-Key'
  });
  res.sendStatus(204);
});

// Everything below needs the bridge key when it comes through ngrok (auth.js).
app.use(bridgeKeyGuard());
app.use(express.json());

const PORT = process.env.BRIDGE_PORT || 3333;
const TWS_HOST = process.env.TWS_HOST || '127.0.0.1';
// Which IBKR endpoint to reach. TWS and IB Gateway speak the IDENTICAL API — only the
// socket port differs (TWS live 7496 / paper 7497; IB Gateway live 4001 / paper 4002).
//   • TWS_PORT set → use exactly that one port (explicit; no fallback, so a deliberate
//     paper port is never crossed over to live).
//   • otherwise    → try the LIVE ports first (IB_TARGET's app, then the other), then
//     the PAPER ports, so the bridge connects to whichever login is actually running —
//     live always preferred when both are up (Oct 2026: paper added; before, a paper
//     login on 7497 was never found). /api/health says which one it is on.
const TWS_LIVE = 7496, GATEWAY_LIVE = 4001, TWS_PAPER = 7497, GATEWAY_PAPER = 4002;
function candidatePorts() {
  if (process.env.TWS_PORT) return [parseInt(process.env.TWS_PORT)];
  const target = (process.env.IB_TARGET || 'tws').toLowerCase();
  return target === 'gateway'
    ? [GATEWAY_LIVE, TWS_LIVE, GATEWAY_PAPER, TWS_PAPER]
    : [TWS_LIVE, GATEWAY_LIVE, TWS_PAPER, GATEWAY_PAPER];
}
const PORT_INFO = {
  [TWS_LIVE]: { app: 'TWS', mode: 'live' }, [TWS_PAPER]: { app: 'TWS', mode: 'paper' },
  [GATEWAY_LIVE]: { app: 'IB Gateway', mode: 'live' }, [GATEWAY_PAPER]: { app: 'IB Gateway', mode: 'paper' },
};
// What the bridge is connected to right now. The account id is the real tell:
// IBKR paper accounts start with "DU", live ones with "U".
let session = { port: null, app: '', mode: '', accounts: [] };
const CLIENT_ID = parseInt(process.env.CLIENT_ID || '99');

let ib = null;
let connected = false;
let nextReqId = 1000;
const STARTED_AT = new Date().toISOString();
let lastConnectError = '';
let reconnectTimer = null;

// Drop a dead IBApi instance completely. A new connection on the same client id
// while the old socket lingers gets IBKR error 326 ("client id already in use"),
// which is what made a TWS restart need a manual bridge restart. (Oct 2026)
function resetIB() {
  if (ib) {
    try { ib.removeAllListeners(); } catch (e) {}
    try { ib.disconnect(); } catch (e) {}
  }
  ib = null;
  connected = false;
}

// Auto-reconnect after TWS goes away (IBKR's daily restart, a re-login, a crash).
// Retries every 20 s, then every 60 s after 10 minutes, until TWS answers again.
function scheduleReconnect(delayMs = 20000, startedAt = Date.now()) {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(async () => {
    reconnectTimer = null;
    if (connected) return;
    try { await connectTWS(); console.log('[BRIDGE] Auto-reconnect succeeded'); }
    catch (e) {
      lastConnectError = e.message;
      const next = Date.now() - startedAt > 10 * 60 * 1000 ? 60000 : 20000;
      scheduleReconnect(next, startedAt);
    }
  }, delayMs);
}

function getReqId() { return nextReqId++; }
const recentIbErrors = [];

// Fast TCP preflight: is anything actually listening on this port? Lets us fail over
// between TWS/Gateway quickly when one is down, and — crucially — never abandon a port
// that IS up just because the API handshake is slow.
function probePort(host, port, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const sock = new net.Socket();
    let done = false;
    const finish = (ok) => { if (done) return; done = true; try { sock.destroy(); } catch (e) {} resolve(ok); };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => finish(true));
    sock.once('timeout', () => finish(false));
    sock.once('error', () => finish(false));
    sock.connect(port, host);
  });
}

// ── Connect to TWS / IB Gateway ──
function connectTWS() {
  return new Promise((resolve, reject) => {
    if (connected && ib) { resolve(); return; }
    const ports = candidatePorts();

    (async () => {
      // Find the first candidate port with something listening.
      let openPort = null;
      for (const p of ports) { if (await probePort(TWS_HOST, p)) { openPort = p; break; } }
      if (openPort == null) {
        reject(new Error('IBKR connection failed — nothing listening on port(s) ' + ports.join(', ')
          + '. Is TWS or IB Gateway running and logged in, with the API enabled?'));
        return;
      }

      let settled = false;
      resetIB();   // never stack a second IBApi on a stale one
      ib = new IBApi({ host: TWS_HOST, port: openPort, clientId: CLIENT_ID });
      const info = PORT_INFO[openPort] || { app: 'IBKR', mode: '' };
      const appName = info.app + (info.mode ? ' (' + info.mode + ')' : '');
      session = { port: openPort, app: info.app, mode: info.mode, accounts: [] };
      ib.on(EventName.managedAccounts, list => {
        const accts = String(list || '').split(',').map(x => x.trim()).filter(Boolean);
        const mode = accts.length ? (accts.every(a => /^DU/i.test(a)) ? 'paper' : 'live') : session.mode;
        session = { ...session, accounts: accts, mode };
        console.log('[BRIDGE] Accounts: ' + accts.join(',') + ' (' + mode + ')');
      });

      ib.on(EventName.connected, () => {
        if (settled) return;
        settled = true;
        connected = true;
        lastConnectError = '';
        console.log(`[BRIDGE] Connected to ${appName} on ${TWS_HOST}:${openPort}`);
        // FROZEN (2): with the OPRA live options subscription active, this delivers
        // REAL-TIME data during market hours and the LAST snapshot when the market is
        // closed — so model greeks / IV keep resolving after hours (delayed type 3 only
        // ticks during RTH, which is why greeks came back null after the close). (Jul 2026)
        ib.reqMarketDataType(2); // 1=live 2=frozen 3=delayed 4=delayed-frozen
        resolve();
        liveOnConnect();
        setTimeout(() => { sweepExecutions().catch(() => {}); }, 8000);
      });

      // Live fills of this client's orders (the staged ones) — quote the market the
      // moment TWS reports them. reqId −1 marks an unsolicited report.
      ib.on(EventName.execDetails, onLiveExec);
      ib.on(EventName.commissionReport, r => {
        if (!r || !r.execId || !execJournal[r.execId]) return;
        execJournal = withCommission(execJournal, r); writeJson(EXEC_FILE, execJournal);
      });

      ib.on(EventName.disconnected, () => {
        console.log('[BRIDGE] Disconnected from IBKR');
        connected = false;
        liveOnDisconnect();
        scheduleReconnect();
      });

      ib.on(EventName.error, (err, code, reqId) => {
        if (code === 2104 || code === 2106 || code === 2158) return; // info messages
        console.error('[BRIDGE] IBKR Error:', code, err?.message || err);
        // Kept for /api/health, so a failure can be read from the app or a browser
        // without the bridge's log file. (Nov 2026.)
        recentIbErrors.push({ at: new Date().toISOString(), code, reqId: reqId ?? null, msg: String(err?.message || err).slice(0, 240) });
        if (recentIbErrors.length > 40) recentIbErrors.splice(0, recentIbErrors.length - 40);
      });

      ib.connect();
      // Port is confirmed open, so give the API handshake a generous window before failing.
      setTimeout(() => {
        if (connected || settled) return;
        settled = true;
        reject(new Error(`IBKR API handshake timeout on ${TWS_HOST}:${openPort} — ${appName} is `
          + 'listening but did not complete the API handshake. Check "Enable ActiveX and Socket '
          + 'Clients", the trusted-IP / localhost setting, and that client id ' + CLIENT_ID + ' is free.'));
      }, 8000);
    })();
  });
}

// IBKR's "you are not entitled to this feed" family. A streaming request with no
// entitlement is NOT an error to the API: reqMktData is accepted, one of these codes
// comes back on the error channel, and then no tick ever arrives. Without listening
// for them a snapshot that returns nothing is indistinguishable from a snapshot that
// returned nothing because the market is quiet. (Oct 2026.)
const NOT_SUBSCRIBED = [10089, 10090, 10091, 10167, 10168, 354, 10197];

// ── Request market data snapshot ──
function getSnapshot(contract) {
  const live = liveSnapshotFor(contract);
  if (live) return Promise.resolve(live);
  return new Promise((resolve, reject) => {
    const reqId = getReqId();
    const data = {};
    let resolved = false;
    let notSubscribed = false;
    // Data-quality tracking: delayed field IDs (66-76) indicate TWS is serving
    // delayed (typically ~10 min lagged) data because there's no real-time
    // subscription for this instrument. marketDataType event confirms it.
    let sawDelayedField = false;
    let mdType = null; // 1=realtime, 2=frozen, 3=delayed, 4=delayed-frozen

    const onMdType = (id, type) => { if (id === reqId) mdType = type; };

    const onTick = (id, field, value) => {
      if (id !== reqId) return;
      if (value <= 0) return; // ignore -1 placeholders and zero values
      // Real-time field IDs: 1=bid, 2=ask, 4=last, 6=high, 7=low, 9=close, 14=open
      // Delayed field IDs: 66=delayed_bid, 67=delayed_ask, 68=delayed_last, 72=delayed_high, 73=delayed_low, 75=delayed_close, 76=delayed_open
      if (field >= 66 && field <= 76) sawDelayedField = true;
      if (field === 1 || field === 66) data.bid = value;
      if (field === 2 || field === 67) data.ask = value;
      if (field === 4 || field === 68) data.last = value;
      if (field === 6 || field === 72) data.high = value;
      if (field === 7 || field === 73) data.low = value;
      if (field === 9 || field === 75) data.prevClose = value;
      if (field === 14 || field === 76) data.open = value;
      // The request streams (snapshot=false), so tickSnapshotEnd never fires and every
      // snapshot used to sit out the full 6 s timeout — three in parallel plus the
      // history waits made /api/market-data take 22 s a ticker (Oct 2026). TWS sends
      // the opening ticks in one burst: once a price and the close are in, give the
      // stragglers (high/low/open) half a second and finish.
      const hasPrice = (data.bid && data.ask) || data.last;
      if (hasPrice && data.prevClose && !graceTimer) graceTimer = setTimeout(() => onTickEnd(reqId, true), 500);
    };
    let graceTimer = null;

    const onErr = (err, code, id) => {
      if (id !== reqId) return;
      if (NOT_SUBSCRIBED.includes(code)) notSubscribed = true;
    };

    // One settle path, so the flags a caller reads cannot differ between finishing
    // early and timing out — they used to be written out twice.
    const settle = (why) => {
      if (resolved) return;
      resolved = true;
      if (graceTimer) clearTimeout(graceTimer);
      if (why !== 'end') { try { ib.cancelMktData(reqId); } catch (e) {} }
      ib.removeListener(EventName.tickPrice, onTick);
      ib.removeListener(EventName.tickSnapshotEnd, onTickEnd);
      ib.removeListener(EventName.marketDataType, onMdType);
      ib.removeListener(EventName.error, onErr);
      data.mid = (data.bid && data.ask) ? (data.bid + data.ask) / 2 : data.last;
      data.delayed = sawDelayedField || mdType === 3 || mdType === 4;
      data.frozen = mdType === 2 || mdType === 4;
      data.mdType = mdType;
      data.notSubscribed = notSubscribed;
      // No tick of any kind. Say so here, because every caller downstream only sees a
      // zero and has to guess between "closed", "not entitled" and "link too slow".
      data.noTicks = !(data.bid || data.ask || data.last || data.prevClose);
      console.log(`[BRIDGE] snap ${contract.symbol}/${contract.secType} (${why}): bid=${data.bid||0} ask=${data.ask||0}`
        + ` last=${data.last||0} close=${data.prevClose||0} delayed=${data.delayed} mdType=${mdType}`
        + (notSubscribed ? ' NOT-SUBSCRIBED' : '') + (data.noTicks ? ' NO-TICKS' : ''));
      resolve(data);
    };

    const onTickEnd = (id, early) => {
      if (id !== reqId) return;
      settle(early ? 'grace' : 'end');
    };

    ib.on(EventName.error, onErr);
    ib.on(EventName.tickPrice, onTick);
    ib.on(EventName.tickSnapshotEnd, onTickEnd);
    ib.on(EventName.marketDataType, onMdType);
    ib.reqMktData(reqId, contract, '', false, false);

    setTimeout(() => settle('timeout'), 6000);
  });
}

// ── Request option model Greeks (delta/gamma/theta/vega/IV) ──
// Greeks only exist for a specific option contract. We request generic tick
// 106 which enables modelGreeks, then listen for tickOptionComputation.
// tickType 13 = model option computation (IBKR's theoretical greeks).
function getOptionGreeks(contract) {
  return new Promise((resolve) => {
    const reqId = getReqId();
    let resolved = false;
    let notSubscribed = false;
    let mdType = null; // IBKR feed type: 1 real-time, 2 frozen, 3 delayed, 4 delayed-frozen
    let fallback = null;   // best non-model computation seen, used only if 13 never lands
    let graceTimer = null; // short wait for the model tick once a fallback exists
    let hardTimer = null;
    // The same reqMktData that carries the greeks already carries the quote; we
    // were throwing it away. Keeping it is what lets the app price the SPREAD of a
    // structure rather than only its mid, which is the difference between knowing
    // a trade is likely to win and knowing whether winning pays for the execution.
    // (Sep 2026.) Fields: 1/2 real-time bid/ask, 66/67 the delayed equivalents.
    const quote = { bid: null, ask: null };
    const done = (data) => {
      if (resolved) return;
      resolved = true;
      if (data && typeof data === 'object' && !data.notSubscribed) {
        data.bid = quote.bid; data.ask = quote.ask;
      }
      if (graceTimer) clearTimeout(graceTimer);
      if (hardTimer) clearTimeout(hardTimer);
      if (quoteTimer) clearTimeout(quoteTimer);
      if (modelTimer) clearTimeout(modelTimer);
      ib.removeListener(EventName.tickOptionComputation, onGreeks);
      ib.removeListener(EventName.tickPrice, onPrice);
      ib.removeListener(EventName.tickSnapshotEnd, onEnd);
      ib.removeListener(EventName.marketDataType, onMdType);
      ib.removeListener(EventName.error, onErr);
      try { ib.cancelMktData(reqId); } catch (e) {}
      resolve(data);
    };
    // @stoqey/ib 1.3.x tickOptionComputation args (10):
    // (reqId, tickType, impliedVol, delta, optPrice, pvDividend, gamma, vega, theta, undPrice)
    // tickType 13 = MODEL greeks; 10/11/12 = bid/ask/last computations.
    //
    // Only 13 comes off IB's own model with one consistent vol surface. The bid and
    // ask computations back an IV out of a single side of the quote, so they are not
    // comparable with each other or with the model - and this handler used to resolve
    // on whichever tick arrived first. Legs of the same structure could therefore be
    // served by different computations, which makes the SUM meaningless: on a butterfly
    // the body is weighted x2 and net delta sits near zero, so one bid-computation leg
    // is enough to flip the sign of the whole structure. That is exactly the engine-vs-TWS
    // disagreement seen on the 738/742/746 fly.
    //
    // So: take 13 the moment it lands. If a one-sided computation arrives first, hold it
    // aside and give the model tick a 1.5s grace period before settling for it - bounded
    // extra latency, and the payload says which computation actually served the leg.
    // (Jul 2026.)
    const TICK_RANK = { 13: 3, 12: 2, 11: 1, 10: 1 };
    const onGreeks = (id, tickType, impliedVol, delta, optPrice, pvDividend, gamma, vega, theta, undPrice) => {
      if (id !== reqId) return;
      if (delta == null || Number.isNaN(delta)) return; // skip empty ticks (feed not subscribed)
      const g = {
        iv: impliedVol && impliedVol > 0 ? +(impliedVol * 100).toFixed(2) : null,
        delta: +Number(delta).toFixed(4),
        gamma: gamma != null ? +Number(gamma).toFixed(5) : null,
        theta: theta != null ? +Number(theta).toFixed(4) : null,
        vega: vega != null ? +Number(vega).toFixed(4) : null,
        optPrice: optPrice != null && optPrice > 0 ? +Number(optPrice).toFixed(2) : null,
        undPrice: undPrice != null && undPrice > 0 ? +Number(undPrice).toFixed(2) : null,
        tickType, mdType
      };
      // The model tick can land before the bid/ask ticks; the combo quote and the
      // put–call parity spot need both sides, so give them up to 0.8 s. (Nov 2026.)
      if (tickType === 13) {
        if (quote.bid != null && quote.ask != null) { done(g); return; }
        modelGreeks = g;
        if (!modelTimer) modelTimer = setTimeout(() => done(modelGreeks), 800);
        return;
      }
      if (!fallback || (TICK_RANK[tickType] || 0) > (TICK_RANK[fallback.tickType] || 0)) fallback = g;
      if (!graceTimer) graceTimer = setTimeout(() => done(fallback), 1500);
    };
    // No computation at all (Nov 2026): TWS's model needs a live underlying, and a
    // login without real-time index data (paper: SPX/XSP delayed) streams the option
    // quote but never a greeks tick. Keep the quote — the route computes greeks from
    // it — and stop waiting 2 s after both sides are in rather than the full 7 s.
    const priceOnly = () => (quote.bid != null || quote.ask != null)
      ? { priceOnly: true, iv: null, delta: null, gamma: null, theta: null, vega: null, optPrice: null, undPrice: null, tickType: null, mdType }
      : null;
    let quoteTimer = null, modelGreeks = null, modelTimer = null;
    const onPrice = (id, field, value) => {
      if (id !== reqId || value == null || !(value >= 0)) return;
      if (field === 1 || field === 66) quote.bid = +Number(value).toFixed(2);
      else if (field === 2 || field === 67) quote.ask = +Number(value).toFixed(2);
      if (modelGreeks && quote.bid != null && quote.ask != null) { done(modelGreeks); return; }
      if (quote.bid != null && quote.ask != null && !quoteTimer && !fallback) quoteTimer = setTimeout(() => done(fallback || priceOnly()), 2000);
    };
    const onEnd = (id) => { if (id === reqId) done(modelGreeks || fallback || priceOnly()); };
    const onMdType = (id, type) => { if (id === reqId) mdType = type; };
    // Market-data-not-subscribed errors (scoped to THIS request).
    const onErr = (err, code, id) => {
      if (id !== reqId) return;
      if (NOT_SUBSCRIBED.includes(code)) notSubscribed = true;
    };
    ib.on(EventName.error, onErr);
    ib.on(EventName.tickOptionComputation, onGreeks);
    ib.on(EventName.tickPrice, onPrice);
    ib.on(EventName.tickSnapshotEnd, onEnd);
    ib.on(EventName.marketDataType, onMdType);
    // genericTickList '106' = implied vol / model greeks; snapshot=false because
    // greeks stream after a short delay, so we time out ourselves.
    ib.reqMktData(reqId, contract, '106', false, false);
    hardTimer = setTimeout(() => done(modelGreeks || fallback || priceOnly() || (notSubscribed ? { notSubscribed: true } : null)), 7000);
  });
}

// Build an OCC-style option contract for a leg.
function buildOptionContract(underlying, expiry, strike, right) {
  // expiry: 'YYYYMMDD'; right: 'C' | 'P'
  const u = underlying.toUpperCase();
  const isIndex = ['SPX', 'RUT', 'VIX', 'NDX', 'XSP'].includes(u);
  return {
    symbol: u,
    secType: SecType.OPT,
    currency: 'USD',
    exchange: isIndex ? 'CBOE' : 'SMART',
    lastTradeDateOrContractMonth: expiry,
    strike: Number(strike),
    right: right.toUpperCase().startsWith('P') ? 'P' : 'C',
    multiplier: '100',
    tradingClass: (u === 'SPX') ? 'SPXW' : undefined  // 0DTE SPX uses weeklys
  };
}
// `endDateTime` was hardcoded to '' (meaning "now"), so bars could only ever be pulled
// as a trailing window from the present. Walking backwards needs an explicit end, in
// IBKR's "yyyymmdd hh:mm:ss" form — that is what lets /api/history chunk a long span
// into requests small enough that IBKR will actually serve them.
// useRTH 0 = include the overnight (Globex) session; formatDate 2 = epoch seconds,
// which is timezone-proof (formatDate 1 comes back in TWS's LOGIN timezone, which
// here is Melbourne, not New York). Defaults keep every existing caller unchanged.
// ── Shared historical requests (Oct 2026) ──
// IBKR treats identical historical requests within 15 seconds as a pacing violation
// and never answers the duplicates — each then sat out the 8 s timeout. A scan sends
// exactly that: every ticker asks for the same 5-day ES bars, and SPX, XSP and SPY
// all ask for the same SPY bars, at the same moment. Identical requests now share
// one in-flight call and its result for 20 s. Empty results are not kept.
const HIST_SHARE_MS = 20000;
const histShared = new Map();
function getHistoricalBars(contract, duration, barSize, whatToShow = WhatToShow.TRADES, endDateTime = '', useRTH = 1, formatDate = 1) {
  const key = JSON.stringify([contract && contract.symbol, contract && contract.secType, contract && contract.exchange,
    contract && contract.lastTradeDateOrContractMonth, contract && contract.strike, contract && contract.right,
    duration, barSize, whatToShow, endDateTime, useRTH, formatDate]);
  const hit = histShared.get(key);
  if (hit && Date.now() - hit.at < HIST_SHARE_MS) return hit.p.then(b => (Array.isArray(b) ? b.slice() : b));
  const p = getHistoricalBarsOnce(contract, duration, barSize, whatToShow, endDateTime, useRTH, formatDate);
  histShared.set(key, { p, at: Date.now() });
  p.then(b => { if (!b || !b.length) histShared.delete(key); }, () => histShared.delete(key));
  if (histShared.size > 500) { const now = Date.now(); for (const [k, v] of histShared) if (now - v.at > HIST_SHARE_MS) histShared.delete(k); }
  return p.then(b => (Array.isArray(b) ? b.slice() : b));
}
function getHistoricalBarsOnce(contract, duration, barSize, whatToShow = WhatToShow.TRADES, endDateTime = '', useRTH = 1, formatDate = 1) {
  return new Promise((resolve, reject) => {
    const reqId = getReqId();
    const bars = [];
    let resolved = false;

    const onBar = (id, date, open, high, low, close, volume, count, WAP) => {
      if (id !== reqId) return;
      // IBKR signals the end of a series by emitting a final row whose date is
      // "finished-<start>-<end>" rather than a timestamp. @stoqey/ib delivers it through
      // the same historicalData event as real bars, so it was being pushed into the
      // array: one junk row per chunk, inflating the count and making the reported date
      // range nonsense. Downstream parsers that require a leading yyyymmdd drop it
      // silently, which is exactly why it survived unnoticed.
      // That row is also the ONLY end signal @stoqey/ib 1.5.x sends — it never emits
      // historicalDataEnd for reqHistoricalData — so every request used to wait out the
      // 8 s timeout. Finish on it (Oct 2026).
      if (typeof date === 'string' && date.startsWith('finished')) { onEnd(id); return; }
      if (bars.length === 0) console.log('[BRIDGE] BAR DATA: date=' + date + ' o=' + open + ' h=' + high + ' l=' + low + ' c=' + close + ' v=' + volume);
      bars.push({ date, open, high, low, close, volume: volume || 0, count, WAP });
    };

    const onEnd = (id) => {
      if (id !== reqId || resolved) return;
      resolved = true;
      ib.removeListener(EventName.historicalData, onBar);
      ib.removeListener(EventName.historicalDataEnd, onEnd);
      resolve(bars);
    };

    ib.on(EventName.historicalData, onBar);
    ib.on(EventName.historicalDataEnd, onEnd);
    ib.reqHistoricalData(reqId, contract, endDateTime, duration, barSize, whatToShow, useRTH, formatDate, false);

    setTimeout(() => {
      if (!resolved) {
        resolved = true;
        ib.removeListener(EventName.historicalData, onBar);
        ib.removeListener(EventName.historicalDataEnd, onEnd);
        resolve(bars);
      }
    }, 8000);
  });
}

// ── Contract definitions ──
const contracts = {
  SPX: { symbol: 'SPX', secType: SecType.IND, exchange: 'CBOE', currency: 'USD' },
  XSP: { symbol: 'XSP', secType: SecType.IND, exchange: 'CBOE', currency: 'USD' },
  RUT: { symbol: 'RUT', secType: SecType.IND, exchange: 'RUSSELL', currency: 'USD' },
  SPY: { symbol: 'SPY', secType: SecType.STK, exchange: 'SMART', primaryExch: 'ARCA', currency: 'USD' },
  QQQ: { symbol: 'QQQ', secType: SecType.STK, exchange: 'SMART', primaryExch: 'NASDAQ', currency: 'USD' },
  IWM: { symbol: 'IWM', secType: SecType.STK, exchange: 'SMART', primaryExch: 'ARCA', currency: 'USD' },
  VIX: { symbol: 'VIX', secType: SecType.IND, exchange: 'CBOE', currency: 'USD' },
  VIX1D: { symbol: 'VIX1D', secType: SecType.IND, exchange: 'CBOE', currency: 'USD' },
  // 3-month VIX: VIX / VIX3M above 1 is index-level backwardation (Oct 2026).
  VIX3M: { symbol: 'VIX3M', secType: SecType.IND, exchange: 'CBOE', currency: 'USD' },
  ES: { symbol: 'ES', secType: SecType.FUT, exchange: 'CME', currency: 'USD', lastTradeDateOrContractMonth: '' },
};
// Any other ticker (AAPL, NVDA, TSLA, AMD, DIA ...) is a US stock or ETF on SMART.
// Before Oct 2026 an unknown symbol silently fell back to SPX, so a stock scan came
// back with SPX's numbers under AAPL's name.
function contractOf(underlying) {
  const u = String(underlying || '').toUpperCase();
  if (contracts[u]) return contracts[u];
  if (/^[A-Z][A-Z.]{0,5}$/.test(u)) return { symbol: u, secType: SecType.STK, exchange: 'SMART', currency: 'USD' };
  return null;
}

// Get front-month ES contract
function getESContract() {
  const now = new Date();
  const month = now.getMonth(); // 0-11
  const year = now.getFullYear();
  // ES quarterly months: Mar(2), Jun(5), Sep(8), Dec(11)
  const qMonths = [2, 5, 8, 11];
  let nextQ = qMonths.find(m => m > month);
  if (nextQ === undefined) { nextQ = 2; } // wrap to March next year
  let contractYear = nextQ <= month ? year + 1 : year;
  // If we're in the expiry month, check if past 3rd Friday
  if (qMonths.includes(month)) {
    const thirdFri = new Date(year, month, 1);
    while (thirdFri.getDay() !== 5) thirdFri.setDate(thirdFri.getDate() + 1);
    thirdFri.setDate(thirdFri.getDate() + 14);
    if (now <= thirdFri) {
      nextQ = month;
      contractYear = year;
    }
  }
  const ym = contractYear.toString() + String(nextQ + 1).padStart(2, '0');
  console.log('[BRIDGE] ES contract month:', ym);
  return {
    symbol: 'ES',
    secType: SecType.FUT,
    exchange: 'CME',
    currency: 'USD',
    lastTradeDateOrContractMonth: ym
  };
}

// ── Calculate ATR from bars ──
function calcATR(bars, period) {
  if (!bars || bars.length < 2) return 0;
  const trs = [];
  for (let i = 1; i < bars.length; i++) {
    const b = bars[i];
    const prev = bars[i - 1];
    // @stoqey/ib returns bars as array-like objects with numeric keys
    // Format: {0: date, 1: open, 2: high, 3: low, 4: close, 5: volume, 6: WAP, 7: count}
    const h = b.high ?? b[2] ?? 0;
    const l = b.low ?? b[3] ?? 0;
    const pc = prev.close ?? prev[4] ?? 0;
    if (h > 0 && l > 0 && pc > 0) {
      trs.push(Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc)));
    }
  }
  if (trs.length === 0) return 0;
  const n = Math.min(period, trs.length);
  return trs.slice(-n).reduce((s, v) => s + v, 0) / n;
}

// ── Bar field accessors (bars arrive as objects or as positional arrays) ──
const barTyp = b => (((b.high ?? b[2] ?? 0) + (b.low ?? b[3] ?? 0) + (b.close ?? b[4] ?? 0)) / 3);
const barVol = b => (b.volume ?? b[5] ?? 0);
const barClose = b => (b.close ?? b[4] ?? 0);

// ── Cumulative (anchored) session VWAP, one value per bar ──
// This is the classic "VWAP line" and is the right ruler for PRICE POSITION
// (above/below, distance). It is the WRONG ruler for trend: its rate of change is
// (volume in the window / cumulative volume) x (window price - VWAP), and that
// leading fraction decays through the session, so the same tape reads "strong" at
// 10:00 and "flat" from 11:30 to the close. Use vwapWindow() for trend instead.
function calcVWAP(bars) {
  let cumVP = 0, cumV = 0;
  const vwaps = [];
  bars.forEach(b => {
    const vol = barVol(b);
    cumVP += barTyp(b) * vol;
    cumV += vol;
    vwaps.push(cumV > 0 ? cumVP / cumV : barClose(b));
  });
  return vwaps;
}

// ── Rolling-window VWAP over bars[from, to) ──
// Not anchored to the open, so its value does not depend on how much of the
// session has already elapsed. Comparing two adjacent windows gives a trend
// reading whose statistical distribution is constant all day. (Aug 2026)
function vwapWindow(bars, from, to) {
  if (from < 0 || to > bars.length || to - from <= 0) return 0;
  let vp = 0, v = 0;
  for (let i = from; i < to; i++) { const vol = barVol(bars[i]); vp += barTyp(bars[i]) * vol; v += vol; }
  if (v > 0) return vp / v;
  // Zero-volume slice (thin index feed): fall back to an unweighted mean so the
  // window still returns a usable level rather than 0, which would read as a
  // gigantic false slope downstream.
  let s = 0; for (let i = from; i < to; i++) s += barTyp(bars[i]);
  return s / (to - from);
}

// ── VWAP acceptance: share of the last `len` bars that CLOSED above session VWAP ──
// Returns 0..1 (1 = every bar closed above). Aggregates the sign of `len` bars
// rather than the magnitude of one shift, so it is far less noise-dominated than
// any single slope reading, and it distinguishes "flat because balanced" from
// "flat because the VWAP line has gone inert" — which a slope alone cannot.
function calcAcceptance(bars, vwaps, len) {
  const n = Math.min(len, bars.length, vwaps.length);
  if (n <= 0) return -1;               // -1 = unavailable (0 is a real reading)
  let above = 0;
  for (let i = bars.length - n; i < bars.length; i++) {
    const c = barClose(bars[i]);
    const v = vwaps[i];
    if (c > 0 && v > 0 && c > v) above++;
  }
  return above / n;
}

const SQRT252 = Math.sqrt(252);

// ================================================================
//  MAIN ENDPOINT — GET /api/market-data?underlying=SPX
// ================================================================
app.get('/api/market-data', async (req, res) => {
  try {
    await connectTWS();
    // Delayed(3): keeps real-time where we're entitled but falls back to delayed for
    // instruments we're NOT subscribed to (VIX/VIX1D indices, ES futures). Frozen(2)
    // returns nothing for those, which is why VIX and the ES rows came back blank.
    try { ib.reqMarketDataType(3); } catch (e) {}
    const underlying = (req.query.underlying || 'SPX').toUpperCase();
    const usesSPYVwap = underlying === 'SPX' || underlying === 'XSP';
    const usesIWMVwap = underlying === 'RUT';

    // 1. Get snapshots in parallel
    const mainContract = contractOf(underlying);
    if (!mainContract) return res.status(400).json({ error: `Unknown underlying ${underlying}` });
    const esContract = getESContract();
    const vwapContract = usesSPYVwap ? contracts.SPY : mainContract;

    const [mainSnap, vixSnap, vix1dSnap, esSnap] = await Promise.all([
      getSnapshot(mainContract),
      getSnapshot(contracts.VIX),
      getSnapshot(contracts.VIX1D).catch(() => ({})),
      getSnapshot(esContract)
    ]);

    // Price chain: mid → last → session close (prevClose). ETFs on a delayed-
    // frozen feed (reqMarketDataType 3) often deliver ONLY the close tick with no
    // streaming bid/ask/last, so without the close fallback price came back 0 for
    // SPY/QQQ/IWM. SPX was masked from this because it also derives price from
    // SPY bars ×10 below.
    let priceSource = 'mid';
    let price = (mainSnap.mid && mainSnap.mid > 0) ? mainSnap.mid : 0;
    if (!price && mainSnap.last > 0) { price = mainSnap.last; priceSource = 'last'; }
    if (!price && mainSnap.prevClose > 0) { price = mainSnap.prevClose; priceSource = 'close(prevClose — stale)'; }
    if (price) console.log(`[BRIDGE] ${underlying} price=${price} via ${priceSource}`);
    const high = mainSnap.high > 0 ? mainSnap.high : 0;
    const low = mainSnap.low > 0 ? mainSnap.low : 0;
    const cashOpen = mainSnap.open > 0 ? mainSnap.open : 0;
    const vix = vixSnap.mid || vixSnap.last || 0;
    const vix1d = vix1dSnap.mid || vix1dSnap.last || 0;

    // ES overnight data — from 5-min Globex bars when they arrive, so the values
    // are the same whatever time Auto-fill is clicked (see esOvernight.js). The
    // snapshot is the fallback only: its close flips at the session end, its mid is
    // "now" rather than 08:45, and its high/low span the whole session.
    let esClose = esSnap.last || esSnap.mid || 0;
    let esPrevClose = esSnap.prevClose || 0;
    let esHigh = esSnap.high || 0;
    let esLow = esSnap.low || 0;
    let esOn = null, esSource = 'snapshot';
    try {
      const esBars = await getHistoricalBars(esContract, '5 D', BarSizeSetting.MINUTES_FIVE, WhatToShow.TRADES, '', 0, 2);
      esOn = computeOvernight(esBars, Date.now() / 1000);
      console.log('[BRIDGE] ES bars=' + esBars.length + ' overnight=' + JSON.stringify(esOn));
    } catch (e) { console.log('[BRIDGE] ES bars error:', e.message); }
    if (esOn) {
      esClose = esOn.preOpen; esPrevClose = esOn.priorClose;
      esHigh = esOn.overnightHigh; esLow = esOn.overnightLow;
      esSource = 'bars';
    }
    // ES trades above cash by carry until expiry (~60 pts in late Sep for Dec), so
    // an SPX chart and the ES fields never line up without it. Latest ES vs latest
    // cash; both are last/close after hours, so it holds then too.
    const esNow = esSnap.last || esSnap.mid || 0;
    const esBasis = (esNow > 0 && price > 0 && (underlying === 'SPX' || underlying === 'XSP'))
      ? Math.round((esNow - price * (underlying === 'XSP' ? 10 : 1)) * 100) / 100 : null;

    // 2. Calculate EM — VIX/√252 model estimate (fast, always available).
    // The straddle EM (market-priced, preferred) is fetched SEPARATELY by the
    // client via /api/atm-straddle so a slow/after-hours option fetch never
    // blocks this essential price+VIX response.
    const em = price > 0 && vix > 0 ? Math.round(price * (vix / 100) / SQRT252 * 10) / 10 : 0;
    const emVix = em;
    const esEM = esClose > 0 && vix > 0 ? Math.round(esClose * (vix / 100) / SQRT252 * 10) / 10 : 0;

    // 3. Get historical bars for ATR calculations
    // SPX index has no MIDPOINT historical data — use SPY bars and scale ×10
    // RUT index — use IWM bars and scale by RUT/IWM ratio
    const histContract = (underlying === 'SPX' || underlying === 'XSP') ? contracts.SPY : (underlying === 'RUT') ? contracts.IWM : mainContract;
    const histWhat = (histContract.secType === SecType.IND) ? WhatToShow.MIDPOINT : WhatToShow.TRADES;
    // XSP mirrors SPX (SPY bars as proxy), but SPY trades ~0.3-0.5% below XSP
    // (dividend drift) and a constant offset corrupts the VWAP-distance signal,
    // so XSP starts at 1 and switches to a dynamic xspSpot/spyRef ratio below
    // once the SPY bars arrive.
    let atrScale = (underlying === 'SPX') ? 10 : (underlying === 'RUT') ? 1 : 1;
    console.log('[BRIDGE] Requesting historical bars for', underlying, 'using', histContract.symbol, 'scale:', atrScale);
    const [bars1D, bars5m, bars2h] = await Promise.all([
      getHistoricalBars(histContract, '20 D', BarSizeSetting.DAYS_ONE, histWhat).catch(e => { console.log('[BRIDGE] bars1D error:', e.message); return []; }),
      getHistoricalBars(histContract, '1 D', BarSizeSetting.MINUTES_FIVE, histWhat).catch(e => { console.log('[BRIDGE] bars5m error:', e.message); return []; }),
      getHistoricalBars(histContract, '5 D', BarSizeSetting.HOURS_TWO, histWhat).catch(e => { console.log('[BRIDGE] bars2h error:', e.message); return []; })
    ]);
    console.log('[BRIDGE] Bars received: 1D=' + bars1D.length + ' 5m=' + bars5m.length + ' 2h=' + bars2h.length);
    if (underlying === 'XSP') {
      const spyRef = (bars5m.length > 0 ? bars5m[bars5m.length - 1].close : 0) ||
                     (bars1D.length > 0 ? bars1D[bars1D.length - 1].close : 0) || 0;
      if (price > 0 && spyRef > 0) {
        atrScale = price / spyRef;
        console.log('[BRIDGE] XSP dynamic scale: xspSpot=' + price + ' / spyRef=' + spyRef + ' = ' + atrScale.toFixed(5));
      } else {
        console.log('[BRIDGE] XSP: no spot/SPY reference (spot=' + price + ' spyRef=' + spyRef + ') — returning RAW SPY-derived values (~0.5% low, degraded)');
      }
    }
    if (bars1D.length > 0) {
      const b = bars1D[0];
      console.log('[BRIDGE] Bar sample: date=' + (b[0]||b.date) + ' open=' + (b[1]||b.open) + ' high=' + (b[2]||b.high) + ' low=' + (b[3]||b.low) + ' close=' + (b[4]||b.close));
    }

    const atr1d = calcATR(bars1D, 14) * atrScale;
    const atr5m = calcATR(bars5m, 14) * atrScale;
    const atr2h = calcATR(bars2h, 14) * atrScale;
    console.log('[BRIDGE] ATR calculated: 1d=' + atr1d.toFixed(2) + ' 5m=' + atr5m.toFixed(4) + ' 2h=' + atr2h.toFixed(2));

    // Derive Open from first 5m bar if not available from snapshot
    let derivedOpen = cashOpen;
    if (!derivedOpen && bars5m.length > 0) {
      derivedOpen = (bars5m[0].open || 0) * atrScale;
    }

    // 4. Fallback prices — start with snapshot, override later if needed
    let finalPrice = price;
    let finalHigh = high;
    let finalLow = low;

    // Derive from ATR bars if snapshot was 0
    if (!finalPrice && bars5m.length > 0) {
      const lastBar = bars5m[bars5m.length - 1];
      const barClose = (lastBar.close || 0) * atrScale;
      if (barClose > 0) {
        finalPrice = barClose;
        console.log('[BRIDGE] Price derived from last 5m bar:', finalPrice);
      }
    }
    if (!finalHigh && bars1D.length > 0) {
      const barHigh = (bars1D[bars1D.length - 1].high || 0) * atrScale;
      if (barHigh > 0) finalHigh = barHigh;
    }
    if (!finalLow && bars1D.length > 0) {
      const barLow = (bars1D[bars1D.length - 1].low || 0) * atrScale;
      if (barLow > 0) finalLow = barLow;
    }

    // 5. VWAP from 5-min bars
    // Indices need SPY/QQQ for volume. If unavailable, skip VWAP.
    // vwap5      = cumulative session VWAP now          (position / distance)
    // vwap5_30   = cumulative session VWAP 30 min ago   (reference only)
    // vwapRoll30 = VWAP of the last 30 min              (trend, time-invariant)
    // vwapRoll30Prior = VWAP of the 30 min before that  (trend, time-invariant)
    // vwapAccept = share of last 12 bars closing above session VWAP, -1 = n/a
    // vwap15/vwap15_30 are GONE (Aug 2026): they were assigned `= vwap5` and
    // `= vwap5_30`, so the engine's "15m confirmation" compared a series with
    // itself — `diverges` could never fire and `confirmed` was always true,
    // handing every non-flat day a free conviction bump.
    let vwap5 = 0, vwap5_30 = 0, vwapRoll30 = 0, vwapRoll30Prior = 0, vwapAccept = -1;
    try {
      // For VWAP we need volume data — use stocks directly, skip for indices if subscription missing
      const vwapContract = usesSPYVwap ? contracts.SPY : usesIWMVwap ? contracts.IWM : mainContract;
      const vwapWhat = (vwapContract.secType === SecType.IND) ? WhatToShow.BID_ASK : WhatToShow.TRADES;
      const vwapBars = await getHistoricalBars(vwapContract, '1 D', BarSizeSetting.MINUTES_FIVE, vwapWhat);
      if (vwapBars.length > 0) {
        const todayBars = vwapBars;
        const vwaps = calcVWAP(todayBars);

        const nb = todayBars.length;
        vwap5 = vwaps.length > 0 ? vwaps[vwaps.length - 1] : 0;
        vwap5_30 = vwaps.length > 6 ? vwaps[vwaps.length - 7] : vwap5;

        // Two adjacent 30-minute windows (6 five-minute bars each). Needs 12 bars
        // of session, i.e. valid from ~10:30 ET. Before that both stay 0 and the
        // engine degrades to a neutral trend reading rather than a wrong one.
        if (nb >= 12) {
          vwapRoll30      = vwapWindow(todayBars, nb - 6, nb);
          vwapRoll30Prior = vwapWindow(todayBars, nb - 12, nb - 6);
        }
        vwapAccept = calcAcceptance(todayBars, vwaps, 12);

        // Derive price from last VWAP bar close if snapshot failed
        if (!finalPrice || finalPrice <= 0) {
          const lastVwapBar = todayBars[todayBars.length - 1];
          const vwapClose = lastVwapBar.close || 0;
          if (vwapClose > 0) {
            finalPrice = vwapClose;
            console.log('[BRIDGE] Price derived from VWAP bar close:', finalPrice);
          }
        }
        // Derive high/low from today's VWAP bars
        if (!finalHigh || finalHigh <= 0) {
          const highs = todayBars.map(b => b.high || 0).filter(v => v > 0);
          if (highs.length > 0) finalHigh = Math.max(...highs);
        }
        if (!finalLow || finalLow <= 0) {
          const lows = todayBars.map(b => b.low || 0).filter(v => v > 0);
          if (lows.length > 0) finalLow = Math.min(...lows);
        }
      }
    } catch (e) {
      console.error('[BRIDGE] VWAP calc error:', e.message);
    }

    // ── 5-minute EMA 8/21 trend (Nov 2026) ──
    // Replaces the 30-minute VWAP windows as the engine's short-term trend input. Over
    // 877 sessions (Apr 2023 – Nov 2026) neither predicts SPY's direction to 15:00 (EMA
    // 51%), so the engine only TILTS on it; but the EMA, seeded from the prior session,
    // reads from 09:35 and never comes back empty, where the VWAP windows need 12 bars
    // (10:30). Same proxy as VWAP (SPY for SPX/XSP, IWM for RUT). Units don't matter:
    // only the order of price, EMA 8 and EMA 21 is sent, plus the 21's 30-min slope in bps.
    let emaTrend = '', ema21SlopeBps = null;
    try {
      const vc = usesSPYVwap ? contracts.SPY : usesIWMVwap ? contracts.IWM : mainContract;
      const vw = (vc.secType === SecType.IND) ? WhatToShow.BID_ASK : WhatToShow.TRADES;
      const eb = await getHistoricalBars(vc, '2 D', BarSizeSetting.MINUTES_FIVE, vw);
      const closes = eb.map(barClose).filter(c => c > 0);
      if (closes.length >= 30) {
        const k8 = 2 / 9, k21 = 2 / 22;
        let e8 = null, e21 = null; const e21s = [];
        for (const c of closes) { e8 = e8 == null ? c : c * k8 + e8 * (1 - k8); e21 = e21 == null ? c : c * k21 + e21 * (1 - k21); e21s.push(e21); }
        const c = closes[closes.length - 1];
        emaTrend = c > e8 && e8 > e21 ? 'up' : c < e8 && e8 < e21 ? 'down' : 'mixed';
        if (e21s.length > 6) ema21SlopeBps = Math.round((e21 - e21s[e21s.length - 7]) / c * 1e5) / 10;
      }
    } catch (e) {
      console.error('[BRIDGE] EMA trend error:', e.message);
    }

    // XSP: SPX sends RAW SPY VWAPs and the client rescales ×10 client-side; the
    // client does NOT rescale XSP, so scale to index points here bridge-side.
    // vwapAccept is a 0..1 ratio, never a price — it is deliberately not scaled.
    if (underlying === 'XSP' && atrScale !== 1) {
      vwap5 *= atrScale; vwap5_30 *= atrScale;
      vwapRoll30 *= atrScale; vwapRoll30Prior *= atrScale;
    }
    // SPX (Nov 2026): the same dividend drift. SPX is not SPY × 10 but ~SPY × 10.02–10.05,
    // so the client's flat ×10 put SPX's VWAP 20–35 points below where it really sits —
    // enough to read "above VWAP" on a day SPY was below it. Scale by the live ratio here
    // and send index points; the client's ×10 only fires on SPY-sized numbers, so it
    // stands down. No live ratio (no SPX print or no SPY bar) → raw SPY values as before.
    if (underlying === 'SPX' && vwap5 > 0) {
      const spyNow = bars5m.length > 0 ? (bars5m[bars5m.length - 1].close || 0) : 0;
      const ratio = finalPrice > 0 && spyNow > 0 ? finalPrice / spyNow : 0;
      if (ratio > 9.5 && ratio < 10.5) {
        vwap5 *= ratio; vwap5_30 *= ratio;
        if (vwapRoll30 > 0) vwapRoll30 *= ratio;
        if (vwapRoll30Prior > 0) vwapRoll30Prior *= ratio;
        console.log('[BRIDGE] SPX VWAP scaled by live SPX/SPY ' + ratio.toFixed(4));
      }
    }

    // Data freshness, derived from the main price snapshot's IBKR market-data type
    // (1=real-time, 2=frozen, 3/4=delayed). Lets a caller tell at a glance whether
    // `price` is a live tick or the last close (e.g. outside US market hours).
    const _frozen = !!mainSnap.frozen, _delayed = !!mainSnap.delayed;
    const _gotPrice = (Math.round(finalPrice * 100) / 100) > 0;
    let dataType, dataTypeLabel;
    if (_delayed && _frozen) { dataType = 'delayed-frozen'; dataTypeLabel = 'Delayed, frozen (last close)'; }
    else if (_delayed)       { dataType = 'delayed';        dataTypeLabel = 'Delayed (~10-15 min lag)'; }
    else if (_frozen)        { dataType = 'frozen';         dataTypeLabel = 'Frozen \u2014 last close (market closed)'; }
    else if (_gotPrice)      { dataType = 'realtime';       dataTypeLabel = 'Real-time'; }
    else                     { dataType = 'unknown';        dataTypeLabel = 'No live tick (market closed / no data)'; }
    const isLive = dataType === 'realtime';

    // 6. Return all data
    const result = {
      underlying,
      price: Math.round(finalPrice * 100) / 100,
      high: Math.round(finalHigh * 100) / 100,
      low: Math.round(finalLow * 100) / 100,
      cashOpen: Math.round((derivedOpen || cashOpen) * 100) / 100,
      vix: Math.round(vix * 100) / 100,
      vix1d: Math.round(vix1d * 100) / 100,
      em: Math.round(em * 10) / 10,
      atr: Math.round(atr1d * 100) / 100,
      atr5: Math.round(atr5m * 100) / 100,
      atr2h: Math.round(atr2h * 100) / 100,
      // VWAP (SPY values for SPX — engine handles x10 scaling)
      vwap5: Math.round(vwap5 * 100) / 100,
      vwap5_30: Math.round(vwap5_30 * 100) / 100,
      // Rolling 30-min windows for the trend read (see block above)
      vwapRoll30: Math.round(vwapRoll30 * 100) / 100,
      vwapRoll30Prior: Math.round(vwapRoll30Prior * 100) / 100,
      // Ratio 0..1, or -1 when unavailable. NOT price-scaled.
      vwapAccept: vwapAccept < 0 ? -1 : Math.round(vwapAccept * 1000) / 1000,
      emaTrend, ema21SlopeBps,
      // ES overnight
      esClose: Math.round(esClose * 100) / 100,
      priorDayClose: Math.round(esPrevClose * 100) / 100,
      esOvernightHigh: Math.round(esHigh * 100) / 100,
      esOvernightLow: Math.round(esLow * 100) / 100,
      esEM: Math.round(esEM * 10) / 10,
      // Where the four ES values came from and what time each one is.
      esSource,                                   // 'bars' | 'snapshot'
      esPriorCloseLabel: esOn?.priorCloseLabel || '',
      esPreOpenLabel: esOn?.preOpenLabel || '',
      esPreOpenFinal: esOn ? esOn.preOpenFinal : null,
      esOvernightLabel: esOn?.overnightLabel || '',
      // The RTH session these overnight values belong to. esOvernight resolves it as
      // "the session whose 08:45 pre-open has passed", so after the close it is the
      // session just traded — correct for what this block measures, and NOT the
      // session a ticket built at that hour is for. The client compares the two.
      esSessionDate: esOn?.sessionDate || '',
      esNow: Math.round(esNow * 100) / 100,
      esBasis,                                    // ES − cash (index points), SPX/XSP only
      // Which ES futures contract these overnight values come from (e.g. "Sep 2026")
      esContractMonth: esContract.lastTradeDateOrContractMonth || '',
      esContractLabel: (() => { const _y = esContract.lastTradeDateOrContractMonth || ''; const _M = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec']; return _y.length === 6 ? (_M[parseInt(_y.slice(4,6),10)-1] + ' ' + _y.slice(0,4)) : _y; })(),
      // Data-quality flags: true = TWS served delayed (~10 min) data, meaning no
      // real-time subscription for that instrument. ES needs CME real-time;
      // SPX/index needs its own real-time feed.
      esDelayed: !!esSnap.delayed,
      priceDelayed: !!mainSnap.delayed,
      vixDelayed: !!vixSnap.delayed,
      emVix, // VIX-derived EM estimate
      // Meta
      timestamp: new Date().toISOString(),
      source: 'IBKR TWS',
      // Data-freshness indicator (see derivation above)
      dataType,        // realtime | frozen | delayed | delayed-frozen | unknown
      dataTypeLabel,   // human-readable
      isLive,          // true only when price is a live real-time tick
      asOf: new Date().toISOString(),
      spyVwap: usesSPYVwap
    };

    // Delayed index, live options (Nov 2026): a login without real-time index data
    // (paper) gets SPX/XSP ~15 min late while OPRA quotes are real-time. In the session,
    // put–call parity at today's at-the-money strike gives the spot the options are
    // pricing now; it replaces the late price, and the late one is kept beside it.
    // VWAP, high/low and ATR stay on the delayed feed and say so.
    if (result.priceDelayed && DAILY_GRID[underlying] && result.price > 0) {
      const rth = nyRth();
      if (rth.open) {
        try {
          const grid = DAILY_GRID[underlying], K = Math.round(result.price / grid) * grid;
          const leg = r => liveGreeksFor(underlying, rth.ymd, K, r)
            || Promise.race([getOptionGreeks(buildOptionContract(underlying, rth.ymd, K, r)), new Promise(z => setTimeout(() => z(null), 5000))]);
          try { ib.reqMarketDataType(2); } catch (e) {}
          const [c, p] = await Promise.all([leg('C'), leg('P')]);
          const S = parityspot({ call: c, put: p, strike: K, expiry: rth.ymd, q: ['SPX', 'XSP'].includes(underlying) ? 0.013 : 0 });
          if (S > 0 && Math.abs(S - result.price) / result.price < 0.03) {
            result.priceDelayedValue = result.price;
            result.price = Math.round(S * 100) / 100;
            result.priceSource = 'parity';
            result.priceDelayed = false;
            result.isLive = true;
            result.dataType = 'implied';
            result.dataTypeLabel = `Real-time, from the ${K} call and put (index feed delayed)`;
          }
        } catch (e) { /* keep the delayed price */ }
      }
    }

    console.log(`[BRIDGE] ${underlying}: price=${result.price}${result.priceSource === 'parity' ? ' (parity)' : ''} vix=${result.vix} em=${result.em} atr=${result.atr}`);
    res.json(result);
  } catch (err) {
    console.error('[BRIDGE] Error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Health check
// ── Historical intraday bars, for backtesting ────────────────────────────────
// GET /api/history?underlying=QQQ&barSize=5%20mins&months=3
//
// IBKR will not serve a long span of intraday bars in one request — the duration it
// accepts shrinks as the bar size does, and asking for too much returns an error or a
// pacing violation rather than a short answer. So this walks backwards in one-month
// chunks and merges. Pacing matters too: IBKR allows roughly 6 historical requests per
// 2 seconds and 60 per 10 minutes, so there is a deliberate delay between chunks.
//
// Bars come back with formatDate=1 and useRTH=1: "yyyymmdd  hh:mm:ss" strings in the
// INSTRUMENT's timezone (US/Eastern for QQQ), regular hours only. That is already the
// timezone the engines reason in, so no conversion — but it does mean these timestamps
// are exchange-local, not UTC, and must not be parsed as if they were.
app.get('/api/history', async (req, res) => {
  try {
    await connectTWS();
    if (!connected) return res.status(503).json({ error: 'Not connected to TWS' });

    const underlying = (req.query.underlying || 'QQQ').toUpperCase();
    const barSize = req.query.barSize || '5 mins';
    const months = Math.max(1, Math.min(12, parseInt(req.query.months || '3', 10)));
    const contract = contractOf(underlying);
    if (!contract) return res.status(400).json({ error: `Unknown underlying ${underlying}` });
    const isIndex = contract.secType === SecType.IND;

    // WHICH SERIES TO ASK FOR, and why there is a fallback.
    //
    // Every SPX and XSP request through this route came back with 0 bars, which is why
    // the shadow loop has never settled an index verdict: settleShadows asks here for
    // the expiry-day close, gets nothing, and leaves those rows pending for ever while
    // the equity underlyings in the same pass settle normally. (23 Oct 2026.)
    //
    // The repo disagreed with itself about the cause. getVolHistory said "Indices have no
    // TRADES history here"; /api/market-data said "SPX index has no MIDPOINT historical
    // data". This route had picked MIDPOINT. Measured, rather than argued:
    //
    //   /api/history?underlying=SPX&barSize=1 day&months=1  ->  22 bars, TRADES, no errors
    //
    // TRADES is what an index serves. An index has no bid or ask, so MIDPOINT has nothing
    // to be the middle OF; the index print comes through as TRADES. The getVolHistory
    // comment was simply wrong and has been corrected at its source.
    //
    // The fallback stays. It costs nothing when the first series answers, it keeps this
    // route working if IBKR ever changes which series an instrument serves, and the
    // response says which one produced the bars so nobody has to re-derive the argument.
    const ALLOWED = { TRADES: WhatToShow.TRADES, MIDPOINT: WhatToShow.MIDPOINT };
    const asked = String(req.query.whatToShow || '').toUpperCase();
    const explicit = ALLOWED[asked] || null;
    const order = explicit ? [explicit]
      : isIndex ? [WhatToShow.TRADES, WhatToShow.MIDPOINT]
      : [WhatToShow.TRADES];

    const pad = n => String(n).padStart(2, '0');
    const stamp = d => `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;

    const errors = [];
    // One pass over the month chunks for a given series.
    const pull = async (whatToShow) => {
      const seen = new Set();
      const all = [];
      // ?end=yyyymmdd (Nov 2026): step further back than 12 months, one year per call,
      // for longer intraday backtests. Default: now.
      const endQ = String(req.query.end || '');
      let end = /^\d{8}$/.test(endQ)
        ? new Date(+endQ.slice(0, 4), +endQ.slice(4, 6) - 1, +endQ.slice(6, 8), 23, 59, 0)
        : new Date();
      for (let i = 0; i < months; i++) {
        try {
          const chunk = await getHistoricalBars(contract, '1 M', barSize, whatToShow, stamp(end));
          // The symbol and the series were missing from this line, so a log full of
          // "0 bars" could not say WHICH underlying was failing. That cost a round trip.
          console.log(`[BRIDGE] history ${underlying}/${barSize}/${whatToShow} chunk ${i + 1}/${months}`
            + ` ending ${stamp(end)}: ${chunk.length} bars`);
          for (const b of chunk) { if (!seen.has(b.date)) { seen.add(b.date); all.push(b); } }
          if (!chunk.length) { errors.push(`${whatToShow}: chunk ending ${stamp(end)} returned no bars`); break; }
        } catch (e) {
          errors.push(`${whatToShow}: chunk ending ${stamp(end)}: ${e.message}`);
        }
        end = new Date(end.getTime() - 30 * 24 * 3600 * 1000);
        if (i < months - 1) await new Promise(r => setTimeout(r, 2000));  // IBKR pacing
      }
      return all;
    };

    let all = [], used = null;
    for (const what of order) {
      all = await pull(what);
      used = what;
      if (all.length) break;
      if (order.length > 1) console.log(`[BRIDGE] history ${underlying}: ${what} gave nothing — trying the other series`);
    }

    all.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    res.json({
      underlying, barSize, months, bars: all, count: all.length,
      // Which series produced these bars. An index that answers on one and not the other
      // is the whole story here, so the caller should not have to guess.
      whatToShow: used, triedSeries: order,
      first: all[0]?.date || null, last: all[all.length - 1]?.date || null,
      // Partial results are returned WITH their errors rather than thrown away — a short
      // history is usable for a backtest as long as you know it is short.
      errors: errors.length ? errors : undefined,
      timezone: 'exchange-local (US/Eastern for US equities), RTH only',
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Trade replay ──────────────────────────────────────────────────────────
// GET /api/trade-replay?underlying=SPY&expiry=20260930&legs=759C:1,763C:-2,768C:1
//                      &date=20260929[&barSize=5 mins][&entry=11:35][&exit=15:35]
//
// Returns the structure's own value series, rebuilt from per-leg BID and ASK bars
// rather than from TWS's synthetic COMBO quote — see bridge/replay.js for why that
// distinction is the whole point of this endpoint.
//
// IBKR serves historical data for an option only while the contract lives. Once it
// expires the bars are gone, so this is a same-day / pre-expiry tool: pull the
// replay when the trade closes, not next week.
// ── Spread by time of day ─────────────────────────────────────────────────
// GET /api/spread-profile?underlying=QQQ&expiry=20261120
//     &legs=695P:1,705P:-1,805C:-1,815C:1[&days=5][&barSize=15 mins][&refPrice=2.60]
//
// Answers one question with data instead of folklore: for THESE strikes on THIS
// underlying, when is the combo cheapest to cross? The received wisdom — wide at
// the open, tight mid-morning, widening into the close — is a statement about
// options markets in general. A 6-8% OTM monthly condor is its own market.
//
// Cheap in IBKR's terms: one request per leg per side covers the whole lookback,
// so a four-leg structure over five sessions is eight requests, not forty.
app.get('/api/spread-profile', async (req, res) => {
  try {
    await connectTWS();
    if (!connected) return res.status(503).json({ error: 'Not connected to TWS' });

    const underlying = (req.query.underlying || '').toUpperCase();
    const expiry = String(req.query.expiry || '');
    const barSize = req.query.barSize || '15 mins';
    const days = Math.max(1, Math.min(10, parseInt(req.query.days || '5', 10)));
    const refPrice = req.query.refPrice != null ? Math.abs(parseFloat(req.query.refPrice)) : null;
    if (!contractOf(underlying)) return res.status(400).json({ error: `Unknown underlying ${underlying}` });
    if (!/^\d{8}$/.test(expiry)) return res.status(400).json({ error: 'expiry must be YYYYMMDD' });

    let legs;
    try { legs = parseLegs(req.query.legs); }
    catch (e) { return res.status(400).json({ error: e.message }); }
    if (!legs.length) return res.status(400).json({ error: 'legs required, e.g. 695P:1,705P:-1,805C:-1,815C:1' });
    if (legs.length > 6) return res.status(400).json({ error: 'at most 6 legs' });

    const warnings = [];
    const pace = () => new Promise(r => setTimeout(r, 1100));
    const pull = async (contract, what, label) => {
      const bars = await getHistoricalBars(contract, `${days} D`, barSize, what, '', 1, 2);
      if (!bars.length) warnings.push(`${label} ${what}: no bars returned`);
      await pace();
      return bars;
    };

    const legBars = {};
    for (const l of legs) {
      const c = buildOptionContract(underlying, expiry, l.strike, l.right);
      const k = legKey(l);
      legBars[k] = { bid: await pull(c, WhatToShow.BID, k), ask: await pull(c, WhatToShow.ASK, k) };
    }

    // No underlying series here: the spread question does not need spot, and every
    // request saved is a request IBKR's pacing limit does not have to absorb.
    const { bars, dropped } = composeCombo(legs, legBars, []);
    if (dropped) warnings.push(`${dropped} bars dropped — a leg was unquoted or crossed at those times`);
    const profile = spreadProfile(bars, { refPrice });
    if (!profile) {
      return res.status(502).json({
        error: 'No usable quotes. An expired contract, or a strike IBKR does not quote.',
        warnings, legs, underlying, expiry, days
      });
    }

    res.json({
      underlying, expiry, days, barSize, refPrice,
      legs: legs.map(l => ({ ...l, key: legKey(l) })),
      ...profile,
      dropped,
      warnings: warnings.length ? warnings : undefined,
      source: 'per-leg BID/ASK historical bars, summed by ratio; regular session only',
      pulledAt: new Date().toISOString(),
    });
  } catch (err) {
    console.error('[BRIDGE] spread-profile error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/trade-replay', async (req, res) => {
  try {
    await connectTWS();
    if (!connected) return res.status(503).json({ error: 'Not connected to TWS' });

    const underlying = (req.query.underlying || '').toUpperCase();
    const expiry = String(req.query.expiry || '');
    const date = String(req.query.date || '');
    const barSize = req.query.barSize || '5 mins';
    if (!contractOf(underlying)) return res.status(400).json({ error: `Unknown underlying ${underlying}` });
    if (!/^\d{8}$/.test(expiry)) return res.status(400).json({ error: 'expiry must be YYYYMMDD' });
    if (!/^\d{8}$/.test(date)) return res.status(400).json({ error: 'date must be YYYYMMDD' });

    let legs;
    try { legs = parseLegs(req.query.legs); }
    catch (e) { return res.status(400).json({ error: e.message }); }
    if (!legs.length) return res.status(400).json({ error: 'legs required, e.g. 759C:1,763C:-2,768C:1' });
    if (legs.length > 6) return res.status(400).json({ error: 'at most 6 legs' });

    // End of the session being replayed, in IBKR's local-exchange form.
    const endDateTime = `${date} 16:00:00`;
    const warnings = [];

    // IBKR paces historical requests hard (roughly 6 in 2 seconds, 60 in 10 min).
    // Two requests per leg plus the underlying, spaced, is well inside that.
    const pace = () => new Promise(r => setTimeout(r, 1100));
    const pull = async (contract, what, label) => {
      const bars = await getHistoricalBars(contract, '1 D', barSize, what, endDateTime, 1, 2);
      if (!bars.length) warnings.push(`${label} ${what}: no bars returned`);
      await pace();
      return bars;
    };

    const legBars = {};
    for (const l of legs) {
      const c = buildOptionContract(underlying, expiry, l.strike, l.right);
      const k = legKey(l);
      legBars[k] = {
        bid: await pull(c, WhatToShow.BID, k),
        ask: await pull(c, WhatToShow.ASK, k),
      };
    }
    const und = await pull(contractOf(underlying),
      contractOf(underlying).secType === SecType.IND ? WhatToShow.MIDPOINT : WhatToShow.TRADES,
      underlying);

    const { bars, dropped } = composeCombo(legs, legBars, und);
    if (dropped) warnings.push(`${dropped} bars dropped — a leg was unquoted or crossed at those times`);
    if (!bars.length) {
      return res.status(502).json({
        error: 'No aligned bars. If the expiry has passed, IBKR no longer serves this contract.',
        warnings, legs, underlying, expiry, date
      });
    }

    // Optional entry/exit clock times (ET, HH:MM) mark the hold inside the session.
    const clockToEpoch = (hhmm) => {
      if (!/^\d{1,2}:\d{2}$/.test(hhmm || '')) return null;
      const [h, m] = hhmm.split(':').map(Number);
      // Bars carry epoch seconds; find the bar whose ET wall clock matches.
      const want = h * 60 + m;
      let best = null, bestGap = Infinity;
      for (const b of bars) {
        const d = new Date(b.t * 1000);
        const et = new Date(d.toLocaleString('en-US', { timeZone: 'America/New_York' }));
        const gap = Math.abs(et.getHours() * 60 + et.getMinutes() - want);
        if (gap < bestGap) { bestGap = gap; best = b.t; }
      }
      return best;
    };
    const entryEpoch = clockToEpoch(req.query.entry);
    const exitEpoch = clockToEpoch(req.query.exit);

    res.json({
      underlying, expiry, date, barSize,
      legs: legs.map(l => ({ ...l, key: legKey(l) })),
      geometry: geometry(legs),
      summary: summarise(legs, bars, { entryEpoch, exitEpoch }),
      bars,
      dropped,
      warnings: warnings.length ? warnings : undefined,
      source: 'per-leg BID/ASK historical bars, summed by ratio — not the TWS COMBO quote',
      pulledAt: new Date().toISOString(),
    });
  } catch (err) {
    console.error('[BRIDGE] trade-replay error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Debug view of the ES overnight derivation: what the bars say vs the snapshot.
app.get('/api/es-overnight', async (req, res) => {
  try {
    await connectTWS();
    try { ib.reqMarketDataType(3); } catch (e) {}
    const esContract = getESContract();
    const [snap, bars] = await Promise.all([
      getSnapshot(esContract),
      getHistoricalBars(esContract, '5 D', BarSizeSetting.MINUTES_FIVE, WhatToShow.TRADES, '', 0, 2).catch(() => [])
    ]);
    res.json({
      contract: esContract.lastTradeDateOrContractMonth,
      bars: bars.length,
      firstBar: bars[0]?.date ? new Date(Number(bars[0].date) * 1000).toISOString() : null,
      lastBar: bars.length ? new Date(Number(bars[bars.length - 1].date) * 1000).toISOString() : null,
      fromBars: computeOvernight(bars, Date.now() / 1000),
      snapshot: { last: snap.last, mid: snap.mid, bid: snap.bid, ask: snap.ask, close: snap.prevClose, high: snap.high, low: snap.low, delayed: !!snap.delayed }
    });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── Earnings dates for tickets on single stocks (and an index's biggest names) ──
// GET /api/earnings?symbols=TSLA,NVDA&from=YYYY-MM-DD&to=YYYY-MM-DD
//   → { events: [{ symbol, name, date, time: bmo|amc|unknown }], checked, failed, complete }
// From Nasdaq's public calendar (see earnings.js); not from TWS, so it works with
// TWS closed. A day that could not be read is listed in `failed`.
app.get('/api/earnings', async (req, res) => {
  try {
    const symbols = String(req.query.symbols || '').split(',').map(s => s.trim()).filter(Boolean);
    const from = /^\d{4}-\d{2}-\d{2}$/.test(req.query.from || '') ? req.query.from : new Date().toISOString().slice(0, 10);
    const to = /^\d{4}-\d{2}-\d{2}$/.test(req.query.to || '') ? req.query.to : from;
    if (!symbols.length) return res.status(400).json({ error: 'symbols required' });
    const out = await earningsBetween(symbols, from, to);
    if (out.failed.length || out.unchecked.length) console.log(`[BRIDGE] earnings: ${out.failed.length}/${out.checked} days unreadable, unchecked ${out.unchecked.join(',') || '-'}${out.why ? ' — ' + out.why : ''}`);
    res.json({ ...out, from, to, source: 'nasdaq' });
  } catch (err) {
    console.log('[BRIDGE] earnings error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// The code this process loaded, and what is on disk now (Nov 2026): when they differ,
// a git pull happened and a restart is needed to load it. Settings shows it.
function gitHead() {
  try { return execSync('git rev-parse --short HEAD', { cwd: path.dirname(fileURLToPath(import.meta.url)), stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000 }).toString().trim(); }
  catch (e) { return null; }
}
const STARTED_COMMIT = gitHead();
let headCache = { at: 0, head: STARTED_COMMIT };
function headNow() { if (Date.now() - headCache.at > 30000) headCache = { at: Date.now(), head: gitHead() }; return headCache.head; }
app.get('/api/health', (req, res) => {
  res.json({ ok: true, connected, timestamp: new Date().toISOString(),
    startedAt: STARTED_AT, commit: STARTED_COMMIT, headOnDisk: headNow(), lastError: connected ? '' : lastConnectError,
    reconnecting: !!reconnectTimer, canRestart: true,
    app: connected ? session.app : '', mode: connected ? session.mode : '',
    port: connected ? session.port : null, accounts: connected ? session.accounts : [],
    live: { lines: book.lines(), maxLines: LIVE_MAX_LINES, clients: streamClients.size, positionsReady: livePositionsReady },
    recentErrors: recentIbErrors.slice(-12), lastContractLookupFail: lastConIdFail });
});

// ── Control from the app (Oct 2026) ──
// Reconnect: throw away the IBKR connection and make a fresh one — the fix for
// "Bridge up, TWS not connected" after TWS restarts or re-logs in.
app.post('/api/reconnect', async (req, res) => {
  resetIB();
  try { await connectTWS(); res.json({ ok: true, connected }); }
  catch (e) { lastConnectError = e.message; scheduleReconnect(); res.json({ ok: false, connected: false, error: e.message }); }
});

// Restart: exit the process. The LaunchAgent has KeepAlive=true, so launchd
// starts it again within ~10 s — running whatever code is now on disk, which is
// what a `launchctl unload/load` after a git pull was for. Answers first, then exits.
app.post('/api/restart', (req, res) => {
  res.json({ ok: true, restarting: true });
  console.log('[BRIDGE] Restart requested from the app');
  setTimeout(() => { resetIB(); process.exit(0); }, 400);
});

// ── Fetch model Greeks for one or more option legs ──
// GET /api/option-greeks?underlying=SPX&expiry=YYYYMMDD&strike=7480&right=C
// For multi-leg positions, pass legs as JSON: ?legs=[{strike,right},...]
// Returns single-leg greeks, and (if multiple legs) net position greeks.
app.get('/api/option-greeks', async (req, res) => {
  try {
    await connectTWS();
    if (!connected) return res.status(503).json({ error: 'Not connected to TWS' });
    // Frozen(2) for options: real-time via OPRA in RTH, last snapshot after hours.
    try { ib.reqMarketDataType(2); } catch (e) {}
    const underlying = (req.query.underlying || 'SPX').toUpperCase();
    const expiry = req.query.expiry; // YYYYMMDD
    if (!expiry) return res.status(400).json({ error: 'expiry (YYYYMMDD) required' });

    // Parse legs: either a single strike/right, or a legs=[...] array with qty.
    let legs;
    if (req.query.legs) {
      legs = JSON.parse(req.query.legs); // [{ strike, right, qty }]
    } else {
      legs = [{ strike: Number(req.query.strike), right: req.query.right || 'C', qty: 1 }];
    }

    const results = [];
    let anyNotSubscribed = false;
    for (const leg of legs) {
      // A leg may carry its own expiry (calendars and diagonals); the query's
      // expiry is the default for every other structure. (Oct 2026.)
      const legExp = /^\d{8}$/.test(String(leg.expiry || '')) ? String(leg.expiry) : expiry;
      const contract = buildOptionContract(underlying, legExp, leg.strike, leg.right);
      // The live book first (Nov 2026): a leg it holds with a fresh quote answers at
      // once — the app's ticket legs and every open leg are in it — instead of a new
      // subscription and up to 7 s per leg.
      const g = liveGreeksFor(underlying, legExp, leg.strike, leg.right) || await getOptionGreeks(contract);
      if (g && g.notSubscribed) { anyNotSubscribed = true; results.push({ strike: leg.strike, right: leg.right, expiry: legExp, qty: leg.qty || 1, greeks: null }); }
      else results.push({ strike: leg.strike, right: leg.right, expiry: legExp, qty: leg.qty || 1, greeks: g });
    }

    // The underlying's price, needed below to compute greeks for legs TWS sent only a
    // quote for: the live book's, else any leg's model tick, else a snapshot.
    let _und = null, _undSource = null;
    {
      const bq = book.has(underlying) ? book.snapshot().quotes[underlying] : null;
      const bm = bq && bq.ts && Date.now() - bq.ts < 120000 ? (bq.bid > 0 && bq.ask > 0 ? (bq.bid + bq.ask) / 2 : bq.last) : null;
      if (bm > 0) { _und = +Number(bm).toFixed(2); _undSource = 'stream'; }
    }
    if (!_und) {
      const m = results.find(r => r.greeks && r.greeks.undPrice > 0);
      if (m) { _und = m.greeks.undPrice; _undSource = 'model'; }
    }
    // A delayed underlying (paper: index data ~15 min late) is no base for greeks on
    // real-time option quotes. Put–call parity at the leg strike nearest the money
    // gives the spot the option market is pricing right now. (Nov 2026.)
    const needCompute = results.some(r => r.greeks && !r.greeks.notSubscribed && !Number.isFinite(r.greeks.delta));
    const undDelayed = (() => { const bq = book.has(underlying) ? book.snapshot().quotes[underlying] : null; return !bq || !!bq.delayed || bq.mdType === 3 || bq.mdType === 4; })();
    if (needCompute && undDelayed && results.length) {
      const ref = _und || (results.find(r => r.strike) || {}).strike;
      const near = [...results].sort((a, b) => Math.abs(a.strike - ref) - Math.abs(b.strike - ref))[0];
      if (near && near.greeks && near.greeks.bid != null && near.greeks.ask != null) {
        const other = near.right === 'P' ? 'C' : 'P';
        const og = liveGreeksFor(underlying, near.expiry, near.strike, other)
          || await getOptionGreeks(buildOptionContract(underlying, near.expiry, near.strike, other)).catch(() => null);
        if (og && og.bid != null && og.ask != null) {
          const legQ = { bid: near.greeks.bid, ask: near.greeks.ask };
          const S = parityspot({ call: other === 'C' ? og : legQ, put: other === 'P' ? og : legQ, strike: near.strike, expiry: near.expiry,
            q: ['SPX', 'XSP', 'RUT', 'NDX'].includes(underlying) ? 0.013 : 0 });
          if (S > 0 && (!_und || Math.abs(S - _und) / _und < 0.05)) { _und = +S.toFixed(2); _undSource = 'parity'; }
        }
      }
    }
    if (!_und) {
      try {
        const uc = contractOf(underlying);
        if (uc) {
          try { ib.reqMarketDataType(3); } catch (e) {}
          const sn = await Promise.race([getSnapshot(uc), new Promise(r => setTimeout(() => r(null), 4000))]).catch(() => null);
          const v = sn && (sn.mid > 0 ? sn.mid : sn.last > 0 ? sn.last : 0);
          if (v > 0) { _und = +Number(v).toFixed(2); _undSource = sn.mid > 0 ? 'mid' : 'last'; }
        }
      } catch (e) { /* the app falls back to its own price read */ }
    }
    // Greeks for legs that came with a quote and no computation: implied vol from the
    // mid, Black–Scholes on calendar time to the 16:00 close (bsModel.js). Marked
    // tickType 'bs' so the app can say they are computed, not TWS's. (Nov 2026.)
    for (const r of results) {
      const g0 = r.greeks;
      if (!g0 || g0.notSubscribed || Number.isFinite(g0.delta)) continue;
      const c = _und ? greeksFromQuote({ bid: g0.bid, ask: g0.ask, und: _und, strike: r.strike, right: r.right, expiry: r.expiry,
        q: ['SPX', 'XSP', 'RUT', 'NDX'].includes(underlying) ? 0.013 : 0 }) : null;
      r.greeks = c ? { ...g0, ...c, bid: g0.bid, ask: g0.ask, mdType: g0.mdType, priceOnly: undefined } : g0;
    }
    // One leg computed, another off TWS's model: a sum across two models is the
    // "mixed" case the app warns about. Put every quoted leg on the computed model so
    // the net greeks are one consistent sum. (Nov 2026: QQQ 650/660 came back 13 + bs.)
    const tts = new Set(results.filter(r => r.greeks && Number.isFinite(r.greeks.delta)).map(r => r.greeks.tickType));
    if (tts.has('bs') && tts.size > 1 && _und) {
      for (const r of results) {
        const g0 = r.greeks;
        if (!g0 || g0.tickType === 'bs' || g0.bid == null && g0.ask == null) continue;
        const c = greeksFromQuote({ bid: g0.bid, ask: g0.ask, und: _und, strike: r.strike, right: r.right, expiry: r.expiry,
          q: ['SPX', 'XSP', 'RUT', 'NDX'].includes(underlying) ? 0.013 : 0 });
        if (c) r.greeks = { ...g0, ...c, bid: g0.bid, ask: g0.ask, mdType: g0.mdType, modelDelta: g0.delta };
      }
    }

    // Net position greeks (sum of qty × per-contract greek). For a butterfly the
    // engine mainly wants |delta|, theta, gamma of the whole structure.
    const net = { delta: 0, gamma: 0, theta: 0, vega: 0 };
    let haveAny = false;
    for (const r of results) {
      if (!r.greeks || !Number.isFinite(r.greeks.delta)) continue;
      haveAny = true;
      const q = r.qty || 1;
      net.delta += (r.greeks.delta || 0) * q * 100; // ×100 → position dollars per $1 move
      net.gamma += (r.greeks.gamma || 0) * q * 100;
      net.theta += (r.greeks.theta || 0) * q * 100; // per-day position theta ($)
      net.vega  += (r.greeks.vega  || 0) * q * 100;
    }
    // Theta keeps its sign. q above is signed (+ long, - short) and IB reports
    // per-contract theta negative, so the sum is already in the engine's convention:
    // POSITIVE = the structure collects decay, NEGATIVE = it pays decay. Absing it
    // here handed the engine a decay-EARNED number for every position, including the
    // ones bleeding theta every hour - which is how a long fly came back looking like
    // a premium seller. (Jul 2026.)
    // Combo bid/ask from the per-leg quotes. Buying a spread pays the ask on the
    // legs you are long and receives the bid on the ones you are short; selling it
    // is the mirror. Reproduces the TWS combo quote to the cent on flies, verticals
    // and condors. Null unless EVERY leg quoted - a partial sum is a wrong number,
    // not an approximate one. (Sep 2026.)
    let comboBid = 0, comboAsk = 0, comboOk = results.length > 0;
    for (const r of results) {
      const a = r.greeks && r.greeks.ask, q = r.qty || 1;
      // A far wing with an ask and no bid (nobody bidding 0.01) has a bid of zero.
      const b = r.greeks && (r.greeks.bid != null ? r.greeks.bid : (a != null && a <= 0.1 ? 0 : null));
      if (b == null || a == null || !isFinite(b) || !isFinite(a)) { comboOk = false; break; }
      comboAsk += q > 0 ? q * a : q * b;
      comboBid += q > 0 ? q * b : q * a;
    }
    const netOut = haveAny ? {
      delta: +net.delta.toFixed(2),
      gamma: +net.gamma.toFixed(2),
      theta: +net.theta.toFixed(2),
      vega: +net.vega.toFixed(2),
      bid: comboOk ? +comboBid.toFixed(2) : null,
      ask: comboOk ? +comboAsk.toFixed(2) : null
    } : null;

    // Feed freshness: which IBKR data type actually served these greeks, plus the
    // underlying price the model used — lets the app show real-time vs delayed.
    // Which computation actually served each leg. A net position greek is only a
    // valid sum when every leg came off the same one; say so when it did not.
    const _tt = results.filter(r => r.greeks && Number.isFinite(r.greeks.delta)).map(r => r.greeks.tickType);
    const _TTLBL = { 13: 'model', 12: 'last', 11: 'ask', 10: 'bid', bs: 'computed' };
    // 'computed' = every leg's greeks from its own quote on one model (bsModel.js):
    // a consistent sum, just not TWS's numbers.
    const greekSource = _tt.length === 0 ? null
      : _tt.every(t => t === 13) ? 'model'
      : _tt.every(t => t === 'bs') ? 'computed'
      : new Set(_tt).size > 1 ? 'mixed'
      : (_TTLBL[_tt[0]] || 'non-model');
    const greeksMixed = greekSource != null && greekSource !== 'model' && greekSource !== 'computed';

    const _leg0 = results.find(r => r.greeks);
    const _md = _leg0 && _leg0.greeks ? _leg0.greeks.mdType : null;
    // The underlying's price: TWS puts it on the model-greeks tick, but on some lines
    // (QQQ on the paper account, Oct 2026) that field arrives empty while the quotes
    // are real-time — and the app then drew the payoff at the ENTRY price. Any leg's
    // value will do; failing that, a quick snapshot of the underlying itself.
    const _MDLBL = { 1: 'Real-time', 2: 'Frozen (last)', 3: 'Delayed ~15m', 4: 'Delayed-frozen' };
    const dataType = _md === 1 ? 'realtime' : _md === 2 ? 'frozen' : _md === 3 ? 'delayed' : _md === 4 ? 'delayed-frozen' : 'unknown';
    res.json({ underlying, expiry, legs: results, net: netOut,
      greekSource, greeksMixed,
      dataType, dataTypeLabel: _MDLBL[_md] || 'Unknown',
      undPrice: _und, undPriceSource: _undSource,
      asOf: new Date().toISOString(),
      notSubscribed: anyNotSubscribed && !netOut,
      message: (anyNotSubscribed && !netOut)
        ? 'TWS returned no Greeks — your IBKR account is not subscribed to options market data for ' + underlying + '. Enable the OPRA / US options data subscription in IBKR Account Management, or enter Greeks manually.'
        : undefined });
  } catch (err) {
    console.log('[BRIDGE] option-greeks error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── ATM straddle expected move ──
// EM ≈ (ATM call mid + ATM put mid) × haircut. This is the market's own priced
// expected move to the given expiry — bakes in skew, events, term structure —
// far better than annualised-VIX/√252. Returns the leg prices used so the UI
// can show them. Needs OPRA option-data subscription (like /api/option-greeks).
app.get('/api/atm-straddle', async (req, res) => {
  try {
    await connectTWS();
    if (!connected) return res.status(503).json({ error: 'Not connected to TWS' });
    // Delayed(3) for the cash snapshot, frozen(2) for the option legs — the same split
    // as /api/vol-surface, and for the same reason. The note below about SPY/QQQ/IWM
    // returning nothing was this bug seen from outside and worked around with ?spot=.
    try { ib.reqMarketDataType(3); } catch (e) {}
    const underlying = (req.query.underlying || 'SPX').toUpperCase();
    const expiry = req.query.expiry; // YYYYMMDD
    // Straddle -> 1 SD. Black-Scholes ATM identity: straddle ~= 0.7979 * S * sigma * sqrt(T),
    // so 1 SD = straddle * 1/0.7979 = straddle * 1.2533. The old 0.85 default was an
    // inverted haircut that landed on 0.68 SD, roughly half the true expected move.
    const haircut = req.query.haircut ? Number(req.query.haircut) : 1.2533;
    if (!expiry) return res.status(400).json({ error: 'expiry (YYYYMMDD) required' });

    // 1) Spot: use a caller-supplied hint when present, else the index/stock
    // snapshot. The multi-scan passes its resolved VWAP-fallback price as ?spot=,
    // which lets the straddle price even when the live STK snapshot returns nothing
    // (SPY/QQQ/IWM) and skips a ~6s snapshot when spot is already known.
    const spotContract = contractOf(underlying) || { symbol: underlying, secType: SecType.IND, exchange: 'CBOE', currency: 'USD' };
    const spotHint = req.query.spot ? Number(req.query.spot) : 0;
    let spot = spotHint > 0 ? spotHint : 0;
    if (!spot) {
      const spotSnap = await getSnapshot(spotContract);
      spot = spotSnap.mid || spotSnap.last || spotSnap.prevClose;  // close = last-resort anchor
      if (!spot || spot <= 0) {
        console.log(`[BRIDGE] atm-straddle ${underlying}: no spot (mid=${spotSnap.mid||0} last=${spotSnap.last||0} close=${spotSnap.prevClose||0})`);
        return res.status(502).json({ error: 'Could not read spot price' });
      }
    }
    // Cash snapshot done; the legs below want frozen.
    try { ib.reqMarketDataType(2); } catch (e) {}

    // 2) Nearest strike. Strike increments differ by product.
    const inc = (underlying === 'SPX' || underlying === 'NDX') ? 5
      : (underlying === 'RUT') ? 5
      : 1; // SPY/QQQ/IWM = 1
    const atmStrike = Math.round(spot / inc) * inc;

    // 3) Fetch ATM call and put mids for the expiry.
    const callC = buildOptionContract(underlying, expiry, atmStrike, 'C');
    const putC  = buildOptionContract(underlying, expiry, atmStrike, 'P');
    const [callSnap, putSnap] = await Promise.all([getSnapshot(callC), getSnapshot(putC)]);
    const callPrice = callSnap.mid || callSnap.last || callSnap.prevClose;  // close = prior settle
    const putPrice  = putSnap.mid  || putSnap.last  || putSnap.prevClose;
    console.log(`[BRIDGE] atm-straddle ${underlying} spot=${spot} atm=${atmStrike} inc=${inc}: call=${callPrice||0} put=${putPrice||0}`);

    if (!callPrice || !putPrice || callPrice <= 0 || putPrice <= 0) {
      return res.json({ notSubscribed: true, error: 'No option prices — check OPRA/options market-data subscription', spot, atmStrike });
    }

    const straddle = callPrice + putPrice;
    // For SPX the straddle price IS in index points (EM in points). For ETFs the
    // option price is in $, which for a $1-multiplier equals points too.
    const expectedMove = straddle * haircut;
    res.json({
      spot: +spot.toFixed(2),
      atmStrike,
      expiry,
      callPrice: +callPrice.toFixed(2),
      putPrice: +putPrice.toFixed(2),
      straddle: +straddle.toFixed(2),
      haircut,
      expectedMove: +expectedMove.toFixed(2),
      source: 'straddle'
    });
  } catch (err) {
    console.log('[BRIDGE] atm-straddle error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ================================================================
//  VOL SURFACE — GET /api/vol-surface?underlying=SPX&expiry=YYYYMMDD[&spot=]
//  Fills the 45DTE Vol Surface panel (Oct 2026). Everything comes off TWS:
//    iv       ATM model IV at the trade's expiry (mean of call + put)
//    ivFront  ATM model IV at the listed expiry nearest 30 DTE
//    ivBack   ATM model IV at the listed expiry nearest 90 DTE
//    termBias derived from ivFront / ivBack (same ratio as VIX/VIX3M)
//    skew     25Δ put IV − 25Δ call IV at the trade's expiry, vol points
//    ivr      IV Rank off IB's 1-year daily OPTION_IMPLIED_VOLATILITY series
//    hv       IB's 30-day HISTORICAL_VOLATILITY (close-to-close fallback)
//  Each piece is fetched independently; whatever fails is listed in `missing`
//  and the rest still returns, so one dead leg never blanks the panel.
// ================================================================
const vsCache = { chain: {}, hist: {} };
let lastConIdFail = null;   // why the last contract lookup failed, for the error text
// How long a history pull stays cached: see histTtl in volSurface.js (30 min when the
// IV series came back, 2 min when it didn't, so IV rank is retried soon).

function getConId(contract) {
  return new Promise((resolve) => {
    const reqId = getReqId();
    let conId = null, done = false;
    const finish = () => {
      if (done) return; done = true;
      ib.removeListener(EventName.contractDetails, onDet);
      ib.removeListener(EventName.contractDetailsEnd, onEnd);
      resolve(conId);
    };
    const onDet = (id, det) => { if (id === reqId && !conId && det && det.contract) conId = det.contract.conId; };
    const onEnd = (id) => { if (id === reqId) finish(); };
    ib.on(EventName.contractDetails, onDet);
    ib.on(EventName.contractDetailsEnd, onEnd);
    ib.reqContractDetails(reqId, contract);
    setTimeout(() => {
      if (!done && !conId) {
        const e = recentIbErrors.filter(x => x.reqId === reqId).pop();
        lastConIdFail = { at: new Date().toISOString(), symbol: contract && contract.symbol, why: e ? `${e.code}: ${e.msg}` : 'no answer from TWS in 6 s' };
      }
      finish();
    }, 6000);
  });
}

// Listed expirations + strikes for the trading class the app trades
// (SPXW for SPX, RUTW for RUT, the symbol itself for ETFs). Cached per NY day.
async function getOptionChain(underlying) {
  const key = underlying + ':' + nyToday();
  if (vsCache.chain[key]) return vsCache.chain[key];
  const base = contractOf(underlying);
  if (!base) return null;
  const conId = await getConId(base);
  if (!conId) return null;
  const want = underlying === 'SPX' ? 'SPXW' : underlying === 'RUT' ? 'RUTW' : underlying;
  const rows = await new Promise((resolve) => {
    const reqId = getReqId();
    const out = []; let done = false;
    const finish = () => {
      if (done) return; done = true;
      ib.removeListener(EventName.securityDefinitionOptionParameter, onRow);
      ib.removeListener(EventName.securityDefinitionOptionParameterEnd, onEnd);
      resolve(out);
    };
    const onRow = (id, exchange, uConId, tradingClass, multiplier, expirations, strikes) => {
      if (id === reqId) out.push({ exchange, tradingClass, expirations: [...(expirations || [])], strikes: [...(strikes || [])] });
    };
    const onEnd = (id) => { if (id === reqId) finish(); };
    ib.on(EventName.securityDefinitionOptionParameter, onRow);
    ib.on(EventName.securityDefinitionOptionParameterEnd, onEnd);
    ib.reqSecDefOptParams(reqId, base.symbol, '', base.secType, conId);
    setTimeout(finish, 8000);
  });
  const mine = rows.filter(r => r.tradingClass === want);
  const pick = mine.length ? mine : rows;
  if (!pick.length) return null;
  const exps = [...new Set(pick.flatMap(r => r.expirations))].sort();
  const strikes = [...new Set(pick.flatMap(r => r.strikes))].sort((a, b) => a - b);
  const chain = { tradingClass: mine.length ? want : (pick[0].tradingClass || undefined), expirations: exps, strikes };
  vsCache.chain[key] = chain;
  console.log(`[BRIDGE] chain ${underlying}/${chain.tradingClass}: ${exps.length} expiries, ${strikes.length} strikes`);
  return chain;
}

// IB's own daily vol series for the underlying, as % (it sends decimals).
async function getVolHistory(underlying) {
  const hit = vsCache.hist[underlying];
  if (hit && Date.now() - hit.at < histTtl(hit)) return hit;
  const c = contractOf(underlying);
  const pct = bars => bars.map(b => barClose(b)).filter(x => x > 0).map(x => x * 100);
  let iv = [], hv = [], closes = [], daily = [];
  try { iv = pct(await getHistoricalBars(c, '1 Y', '1 day', WhatToShow.OPTION_IMPLIED_VOLATILITY)); } catch (e) { console.log('[BRIDGE] vol-surface IV history:', e.message); }
  try { hv = pct(await getHistoricalBars(c, '3 M', '1 day', WhatToShow.HISTORICAL_VOLATILITY)); } catch (e) { console.log('[BRIDGE] vol-surface HV history:', e.message); }
  // Daily OHLC for the 45DTE trend read (SMA 20/50, ADX 14, stretch, HV10/HV60).
  //
  // The comment that stood here said "Indices have no TRADES history here, so SPX/XSP
  // read SPY and RUT reads IWM". That is FALSE, and it was load-bearing: it is why
  // /api/history asked for MIDPOINT on an index, which returns nothing, which is why the
  // shadow loop never settled an SPX or XSP verdict. Measured 23 Oct 2026:
  //
  //   /api/history?underlying=SPX&barSize=1 day&months=1  ->  22 bars, TRADES, no errors
  //
  // An index has no bid or ask, so MIDPOINT has nothing to be the middle of; TRADES
  // carries the index print. /api/market-data's comment — "SPX index has no MIDPOINT
  // historical data" — was the accurate one of the pair.
  //
  // So ask the index for its OWN bars and keep the proxy only as a fallback. It matters
  // beyond the trend read, where a proxy was harmless because every number there is a
  // ratio: resolveSpot will only accept a daily close as a spot fallback when the bars
  // are the underlying's own, since SPY x10 is not SPX. With real SPX bars, SPX finally
  // gets the same stale-but-labelled price fallback QQQ got.
  const proxyFor = u => (u === 'SPX' || u === 'XSP') ? 'SPY' : u === 'RUT' ? 'IWM' : null;
  let dailySource = underlying;
  const readDaily = async (sym) => {
    const bars = await getHistoricalBars(contracts[sym] || contractOf(sym) || c, '1 Y', '1 day', WhatToShow.TRADES);
    return bars.filter(b => b && b.close > 0 && b.high > 0 && b.low > 0)
      .map(b => [String(b.date).slice(0, 8), +b.open || +b.close, +b.high, +b.low, +b.close]);
  };
  try { daily = await readDaily(underlying); } catch (e) { console.log('[BRIDGE] vol-surface daily bars:', e.message); }
  if (!daily.length && proxyFor(underlying)) {
    dailySource = proxyFor(underlying);
    console.log(`[BRIDGE] vol-surface daily: ${underlying} gave no bars — falling back to ${dailySource} (trend only; not a price)`);
    try { daily = await readDaily(dailySource); } catch (e) { console.log('[BRIDGE] vol-surface daily proxy:', e.message); }
  }
  if (!hv.length) {
    closes = daily.length ? daily.map(b => b[4]) : [];
    if (!closes.length) {
      try { closes = (await getHistoricalBars(c, '3 M', '1 day', WhatToShow.TRADES)).map(barClose); } catch (e) { /* fallback only */ }
    }
  }
  const out = { at: Date.now(), iv, hv, closes, daily, dailySource };
  if (iv.length || hv.length || closes.length || daily.length) vsCache.hist[underlying] = out;
  return out;
}

// Listed expiries (and strikes) for an underlying, so the app can offer the real
// near/far dates for a calendar or diagonal instead of guessing. Future expiries
// within ~14 months; cached per NY day by getOptionChain. (Oct 2026.)
app.get('/api/option-chain', async (req, res) => {
  try {
    await connectTWS();
    if (!connected) return res.status(503).json({ error: 'Not connected to TWS' });
    const underlying = (req.query.underlying || 'SPX').toUpperCase();
    if (!contractOf(underlying)) return res.status(400).json({ error: `No option chain for ${underlying}` });
    const chain = await getOptionChain(underlying);
    if (!chain) return res.status(502).json({ error: 'TWS returned no option chain'
      + (lastConIdFail && lastConIdFail.symbol === underlying ? ` (contract lookup: ${lastConIdFail.why})` : '') });
    const today = nyToday();
    const limit = addDays(today, 430);
    res.json({
      underlying, tradingClass: chain.tradingClass || null, today,
      expirations: chain.expirations.filter(e => e > today && e <= limit),
      // Today's included (Oct 2026): the 0DTE ticket asks "does this expire today?",
      // and single stocks mostly do not (TSLA, AAPL: weeklies, not dailies).
      expirationsAll: chain.expirations.filter(e => e >= today && e <= limit),
      strikes: chain.strikes
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Strikes listed for ONE expiry, calls and puts apart (Oct 2026). The chain above is
// the union over every expiry, which hides that e.g. QQQ 20 Nov lists puts every $1
// but calls every $5 that far out. reqContractDetails with no strike returns every
// contract of the expiry. Cached per NY day.
const listedCache = {};
function getListedStrikes(underlying, expiry) {
  const key = underlying + ':' + expiry + ':' + nyToday();
  if (listedCache[key]) return Promise.resolve(listedCache[key]);
  const base = buildOptionContract(underlying, expiry, 0, 'C');
  delete base.strike; delete base.right;
  if (underlying === 'RUT') base.tradingClass = 'RUTW';
  return new Promise((resolve) => {
    const reqId = getReqId();
    const C = new Set(), P = new Set();
    let done = false, rows = 0;
    // complete = TWS said contractDetailsEnd. A timeout returns what arrived but is
    // never cached, and the app will not fit strikes to it.
    const finish = (complete) => {
      if (done) return; done = true;
      ib.removeListener(EventName.contractDetails, onDet);
      ib.removeListener(EventName.contractDetailsEnd, onEnd);
      const out = { calls: [...C].sort((a, b) => a - b), puts: [...P].sort((a, b) => a - b), complete: !!complete, rows };
      if (complete && out.calls.length && out.puts.length) listedCache[key] = out;
      console.log(`[BRIDGE] listed ${underlying} ${expiry}: ${rows} contracts, ${out.puts.length} puts, ${out.calls.length} calls${complete ? '' : ' (TIMED OUT)'}`);
      resolve(out);
    };
    const onDet = (id, det) => {
      if (id !== reqId || !det || !det.contract) return;
      rows++;
      const k = Number(det.contract.strike), r = String(det.contract.right || '').toUpperCase();
      if (!(k > 0)) return;
      if (r.startsWith('C')) C.add(k); else if (r.startsWith('P')) P.add(k);
    };
    const onEnd = (id) => { if (id === reqId) finish(true); };
    ib.on(EventName.contractDetails, onDet);
    ib.on(EventName.contractDetailsEnd, onEnd);
    ib.reqContractDetails(reqId, base);
    setTimeout(() => finish(false), 30000);
  });
}

app.get('/api/listed-strikes', async (req, res) => {
  try {
    await connectTWS();
    if (!connected) return res.status(503).json({ error: 'Not connected to TWS' });
    const underlying = (req.query.underlying || 'SPX').toUpperCase();
    const expiry = String(req.query.expiry || '');
    if (!/^\d{8}$/.test(expiry)) return res.status(400).json({ error: 'expiry (YYYYMMDD) required' });
    const out = await getListedStrikes(underlying, expiry);
    if (!out.calls.length && !out.puts.length) return res.status(404).json({ error: `No listed strikes for ${underlying} ${expiry}` });
    res.json({ underlying, expiry, ...out });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/vol-surface', async (req, res) => {
  try {
    await connectTWS();
    if (!connected) return res.status(503).json({ error: 'Not connected to TWS' });
    // Delayed(3) for the cash and VIX snapshots, frozen(2) for the option pulls below.
    // reqMarketDataType is connection-level, so one setting used to govern both halves
    // of this route and the two halves want opposite things: frozen keeps model greeks
    // resolving after the close, and frozen returns nothing at all for an instrument
    // held delayed-only — which is every US ETF line on this account. See resolveSpot.
    try { ib.reqMarketDataType(3); } catch (e) {}
    const underlying = (req.query.underlying || 'SPX').toUpperCase();
    if (!contractOf(underlying) || ['VIX', 'VIX1D', 'ES'].includes(underlying)) {
      return res.status(400).json({ error: `Vol surface not supported for ${underlying}` });
    }
    const today = nyToday();
    const reqExpiry = /^\d{8}$/.test(req.query.expiry || '') ? req.query.expiry : addDays(today, 45);
    const missing = [], notes = [];

    // History runs alongside the option pulls — it is the slow, cacheable half.
    const histP = getVolHistory(underlying).catch(() => ({ iv: [], hv: [], closes: [], daily: [] }));
    const lvl = s => (s && (s.mid > 0 ? s.mid : s.last > 0 ? s.last : s.prevClose > 0 ? s.prevClose : 0)) || 0;
    const vixP = Promise.all([getSnapshot(contracts.VIX).catch(() => null), getSnapshot(contracts.VIX3M).catch(() => null)])
      .then(([a, b]) => ({ vix: lvl(a), vix3m: lvl(b) }));

    // 1) Spot — see resolveSpot in volSurface.js for why this route needs a fallback
    // that /api/market-data already has. The daily bars are in flight above and were
    // being used for the trend read alone; the last close is the fallback.
    const caller = Number(req.query.spot) || 0;
    const uc = contractOf(underlying);
    const snap = caller > 0 ? null : await getSnapshot(uc);
    const h = caller > 0 || (snap && (snap.mid || snap.last || snap.prevClose)) ? null : await histP;
    const sp = resolveSpot({ caller, snap, daily: h && h.daily, dailySource: h && h.dailySource,
      underlying, secType: uc && uc.secType, requestedType: 3 });
    const spot = sp.spot, spotSource = sp.source, spotAsOf = sp.asOf;
    if (sp.note) notes.push(sp.note);

    // Cash snapshot is in; the option lines want frozen from here on. Subscriptions
    // already open keep the type they were opened with, so this only affects what follows.
    try { ib.reqMarketDataType(2); } catch (e) {}

    // 2) Expiries off the real chain; Friday-nearest if the chain lookup fails.
    const chain = await getOptionChain(underlying).catch(() => null);
    if (!chain) notes.push('Option chain lookup failed — expiries snapped to the nearest Friday');
    // Monthlies first (Nov 2026): full strike grid and the liquidity. An explicit
    // ?expiry= is honoured as asked.
    const explicit = /^\d{8}$/.test(req.query.expiry || '');
    const pickExp = (target, minDte, monthly = true) => chain
      ? (monthly ? nearestMonthly(chain.expirations, target, today, minDte) : nearestExpiry(chain.expirations, target, today, minDte))
      : fridayNear(target);
    const tradeExp = pickExp(reqExpiry, 1, !explicit);
    const frontExp = pickExp(addDays(today, 30), 14);
    let backExp = pickExp(addDays(today, 90), 45);
    if (backExp && frontExp && backExp <= frontExp) backExp = null;
    const inc = ['SPX', 'NDX', 'RUT'].includes(underlying) ? 5 : 1;
    // Strikes LISTED for each expiry (Nov 2026). The chain's strike list is the union over
    // every expiry, so the nearest strike to spot from it often does not exist at the
    // expiry asked — NVDA 154 at 31 Dec, 154 at 19 Feb — and the option request came
    // back empty: the scan's blank IV, IV front/back and skew. One contract-details
    // request per expiry, cached for the day.
    const listedP = {};
    const listedFor = exp => {
      if (!exp) return Promise.resolve(null);
      if (!listedP[exp]) listedP[exp] = getListedStrikes(underlying, exp).then(l => (l && l.calls.length && l.puts.length ? l : null)).catch(() => null);
      return listedP[exp];
    };
    const strikeAt = async (exp, x, right) => {
      const L = await listedFor(exp);
      if (L) {
        const arr = right === 'C' ? L.calls : right === 'P' ? L.puts : null;
        const k = arr ? nearestStrike(arr, x) : nearestListed(L, x);
        if (k != null) return k;
      }
      return nearestStrike(chain && chain.strikes, x, inc);
    };

    const opt = (exp, strike, right) => {
      const c = buildOptionContract(underlying, exp, strike, right);
      if (chain && chain.tradingClass) c.tradingClass = chain.tradingClass;
      return c;
    };
    const atmIV = async (exp) => {
      if (!exp || !(spot > 0)) return null;
      const k = await strikeAt(exp, spot, null);
      const [c, p] = await Promise.all([getOptionGreeks(opt(exp, k, 'C')), getOptionGreeks(opt(exp, k, 'P'))]);
      const iv = avgIV(c && c.iv, p && p.iv);
      return { expiry: exp, dte: daysBetween(today, exp), strike: k, iv: iv != null ? +iv.toFixed(2) : null,
        callIV: c && c.iv, putIV: p && p.iv, mdType: (c && c.mdType) || (p && p.mdType) || null,
        notSubscribed: !!((c && c.notSubscribed) && (p && p.notSubscribed)) };
    };

    // 3) ATM IV at the three expiries, in parallel (6 market-data lines).
    const [tradeAtm, frontAtm, backAtm] = spot > 0
      ? await Promise.all([atmIV(tradeExp), atmIV(frontExp), atmIV(backExp)])
      : [null, null, null];
    if (!(spot > 0)) notes.push('No spot price — option IVs skipped');

    // 4) 25Δ skew at the trade expiry. Two strikes per side bracket the real 25Δ
    // (skew pushes it past the flat-vol estimate), then interpolate in delta.
    let skew = null, skewDetail = null;
    if (tradeAtm && tradeAtm.iv > 0) {
      const sig = tradeAtm.iv / 100, T = Math.max(tradeAtm.dte, 1) / 365, step = 0.25 * sig * Math.sqrt(T) * spot;
      const kP = strikeForDelta(spot, sig, T, 'P'), kC = strikeForDelta(spot, sig, T, 'C');
      const ks = {
        P: [await strikeAt(tradeExp, kP, 'P'), await strikeAt(tradeExp, kP - step, 'P')],
        C: [await strikeAt(tradeExp, kC, 'C'), await strikeAt(tradeExp, kC - step, 'C')],
      };
      const legs = [['P', ks.P[0]], ['P', ks.P[1]], ['C', ks.C[0]], ['C', ks.C[1]]];
      const got = await Promise.all(legs.map(([r, k]) => getOptionGreeks(opt(tradeExp, k, r))));
      const pts = r => legs.map((l, i) => l[0] === r && got[i] ? { strike: l[1], iv: got[i].iv, delta: got[i].delta } : null);
      const p25 = interpAtDelta(pts('P')), c25 = interpAtDelta(pts('C'));
      if (p25 && c25) {
        skew = +(p25.iv - c25.iv).toFixed(2);
        skewDetail = {
          put: { strike: Math.round(p25.strike), delta: +p25.delta.toFixed(3), iv: +p25.iv.toFixed(2), interpolated: p25.interpolated },
          call: { strike: Math.round(c25.strike), delta: +c25.delta.toFixed(3), iv: +c25.iv.toFixed(2), interpolated: c25.interpolated },
        };
        if (!p25.interpolated || !c25.interpolated) notes.push('25Δ not bracketed on one side — skew read off the nearest fetched delta');
      }
    }

    // 5) IVR + HV from history.
    const hist = await histP;
    const ivStats = ivRankStats(hist.iv);
    let hv = hist.hv.length ? +hist.hv[hist.hv.length - 1].toFixed(2) : null, hvSource = hv != null ? 'ib-30d' : null;
    if (hv == null) { hv = realisedVol(hist.closes, 30); if (hv != null) hvSource = 'close-to-close-30d'; }

    const term = termBiasFromIV(frontAtm && frontAtm.iv, backAtm && backAtm.iv);
    const out = {
      underlying, spot: spot > 0 ? +spot.toFixed(2) : null, today,
      spotSource, spotAsOf, spotStale: spotSource === 'daily-close' || spotSource === 'close',
      expiries: { requested: reqExpiry, trade: tradeExp, front: frontExp, back: backExp,
        tradeDte: tradeExp ? daysBetween(today, tradeExp) : null,
        frontDte: frontExp ? daysBetween(today, frontExp) : null,
        backDte: backExp ? daysBetween(today, backExp) : null },
      iv: tradeAtm ? tradeAtm.iv : null, atm: tradeAtm,
      ivFront: frontAtm ? frontAtm.iv : null, ivBack: backAtm ? backAtm.iv : null,
      termBias: term.bias || null, termRatio: term.ratio,
      skew, skewDetail,
      ivr: ivStats ? ivStats.rank : null, ivPctl: ivStats ? ivStats.pctl : null,
      iv30: ivStats ? +ivStats.current.toFixed(2) : null,
      iv52wLow: ivStats ? +ivStats.low.toFixed(2) : null, iv52wHigh: ivStats ? +ivStats.high.toFixed(2) : null,
      hv, hvSource,
      // Daily bars [yyyymmdd, o, h, l, c] (last ~260) for the client's trend read.
      daily: (hist.daily || []).slice(-260), dailySource: hist.dailySource || null,
      asOf: new Date().toISOString(),
    };
    const vx = await vixP;
    out.vix = vx.vix > 0 ? +vx.vix.toFixed(2) : null;
    out.vix3m = vx.vix3m > 0 ? +vx.vix3m.toFixed(2) : null;
    out.vixTermRatio = out.vix && out.vix3m ? +(out.vix / out.vix3m).toFixed(3) : null;
    ['iv', 'ivFront', 'ivBack', 'skew', 'ivr', 'hv'].forEach(k => { if (out[k] == null) missing.push(k); });
    if (!term.bias) missing.push('termBias');
    const md = (tradeAtm && tradeAtm.mdType) || (frontAtm && frontAtm.mdType) || null;
    out.dataType = md === 1 ? 'realtime' : md === 2 ? 'frozen' : md === 3 ? 'delayed' : md === 4 ? 'delayed-frozen' : 'unknown';
    out.notSubscribed = !!(tradeAtm && tradeAtm.notSubscribed && out.iv == null);
    out.missing = missing; out.notes = notes;
    console.log(`[BRIDGE] vol-surface ${underlying} ${tradeExp}: iv=${out.iv} front=${out.ivFront} back=${out.ivBack} (${out.termBias}) skew=${skew} ivr=${out.ivr} hv=${hv} missing=${missing.join(',') || '-'}`);
    res.json(out);
  } catch (err) {
    console.log('[BRIDGE] vol-surface error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── Stage an order in TWS, untransmitted (Nov 2026) ────────────────────────
// POST /api/stage-order  { underlying, legs, lots, side, entry, targets, tif, entryTif, account, orderRef }
// entryTif: 'CUTOFF' (0DTE — DAY, and the bridge cancels it at 12:30 ET if unfilled; 'GTD'
// is read the same, since TWS rejects GTD on inter-exchange combos) | 'GTC' (45DTE) | 'DAY'.
// The combo + its profit target(s) go to TWS with transmit = false: they appear in the
// order window for the trader to check and Transmit there. No stop is ever sent.
// Order ids: IB hands out the next valid id on request; the bridge keeps a counter above
// the highest it has used so two quick stagings never collide.
let lastOrderId = 0;
function nextOrderIds(n) {
  return new Promise((resolve, reject) => {
    let done = false;
    const onId = id => {
      if (done) return; done = true;
      ib.removeListener(EventName.nextValidId, onId);
      const base = Math.max(Number(id) || 0, lastOrderId + 1);
      lastOrderId = base + n - 1;
      resolve(Array.from({ length: n }, (_, i) => base + i));
    };
    ib.on(EventName.nextValidId, onId);
    ib.reqIds(1);
    setTimeout(() => { if (!done) { done = true; ib.removeListener(EventName.nextValidId, onId); reject(new Error('TWS did not hand out an order id')); } }, 5000);
  });
}

// ── Staged-order watch: 12:30 ET cut-off + the market at send and at fill (Nov 2026) ──
// See orderWatch.js. Both stores are small JSON files next to this script, so a
// restart keeps them: .staged-orders.json (what was staged, and when to pull it) and
// .fill-quotes.json (the combo quote when each fill was reported).
const HERE = path.dirname(fileURLToPath(import.meta.url));
const STAGED_FILE = path.join(HERE, '.staged-orders.json');
const QUOTES_FILE = path.join(HERE, '.fill-quotes.json');
const readJson = f => { try { return JSON.parse(fs.readFileSync(f, 'utf8')) || {}; } catch (e) { return {}; } };
const writeJson = (f, o) => { try { fs.writeFileSync(f, JSON.stringify(o, null, 1)); } catch (e) { console.log('[BRIDGE] could not write', f, e.message); } };
let stagedReg = prune(readJson(STAGED_FILE), Date.now(), 10, 'stagedAt');
let fillQuotes = prune(readJson(QUOTES_FILE), Date.now(), 30, 'at');

// Every execution the bridge sees, kept 120 days (see execJournal.js): TWS forgets
// yesterday's fills, the close ticket still needs them.
const EXEC_FILE = path.join(HERE, '.executions.json');
let execJournal = pruneJournal(readJson(EXEC_FILE), Date.now());
function journalAdd(execs, comms = {}) {
  const { journal, added } = mergeJournal(execJournal, execs, comms);
  execJournal = journal;
  if (added || execs.length) writeJson(EXEC_FILE, execJournal);
  return added;
}
// Whatever TWS holds right now (today, or up to 7 days with its Trade Log set so),
// into the journal. On connect and every 15 minutes while connected.
let sweepBusy = false;
function sweepExecutions() {
  if (sweepBusy || !connected || !ib) return Promise.resolve(0);
  sweepBusy = true;
  const reqId = nextReqId++;
  const got = [], comms = {};
  return new Promise(resolve => {
    const done = () => {
      ib.removeListener(EventName.execDetails, onExec); ib.removeListener(EventName.execDetailsEnd, onEnd);
      setTimeout(() => {
        ib.removeListener(EventName.commissionReport, onComm);
        const added = journalAdd(got, comms);
        if (added) console.log(`[BRIDGE] execution journal: +${added} (${Object.keys(execJournal).length} kept)`);
        sweepBusy = false; resolve(added);
      }, 1000);
    };
    const t = setTimeout(done, 10000);
    function onExec(rId, contract, execution) { if (rId === reqId) got.push(execRecord(contract, execution)); }
    function onComm(r) { if (r && r.execId) comms[r.execId] = { commission: r.commission, realizedPnl: r.realizedPNL }; }
    function onEnd(rId) { if (rId === reqId) { clearTimeout(t); done(); } }
    ib.on(EventName.execDetails, onExec); ib.on(EventName.execDetailsEnd, onEnd); ib.on(EventName.commissionReport, onComm);
    try { ib.reqExecutions(reqId, { clientId: 0, acctCode: '', time: '', symbol: '', secType: '', exchange: '', side: '' }); }
    catch (e) { clearTimeout(t); done(); }
  });
}
setInterval(() => { sweepExecutions().catch(() => {}); }, 15 * 60 * 1000);

// Leg quotes by conId → comboMidOf. bid 0 is a real quote on a far wing (getSnapshot
// drops zero ticks), so a leg with an ask and no bid reads bid 0.
// ── Batch option quotes (Nov 2026, autotrack) ──
// POST /api/quotes { contracts: [{ underlying, expiry, strike, right }], concurrency? }
// → { at, quotes: [{ …contract, bid, ask, last, mid, delayed, noTicks }], underlyings: { SYM: price }, asked, got, ms }
// Used by the scan recorder (one quote per leg at the scan), the autotrack tick (every
// tracked leg each minute) and the chain tape. A leg the live book already streams
// answers from it; the rest take a short line each, `concurrency` at a time (default 20,
// next to the live feed's 60 lines), finishing as soon as a bid and an ask are in
// rather than sitting out getSnapshot's 6 s wait for a prior close options rarely send.
function getOptionQuote(contract, ms = 4000) {
  return new Promise((resolve) => {
    const reqId = getReqId();
    const d = {};
    let done = false, mdType = null, sawDelayed = false, notSubscribed = false, grace = null, askOnly = null;
    const finish = () => {
      if (done) return; done = true;
      clearTimeout(grace); clearTimeout(askOnly); clearTimeout(hard);
      try { ib.cancelMktData(reqId); } catch (e) {}
      ib.removeListener(EventName.tickPrice, onTick);
      ib.removeListener(EventName.marketDataType, onMd);
      ib.removeListener(EventName.error, onErr);
      resolve({ ...d, delayed: sawDelayed || mdType === 3 || mdType === 4, frozen: mdType === 2 || mdType === 4, mdType, notSubscribed,
        noTicks: !(d.bid || d.ask || d.last) });
    };
    const onMd = (id, t) => { if (id === reqId) mdType = t; };
    const onErr = (err, code, id) => { if (id === reqId && NOT_SUBSCRIBED.includes(code)) { notSubscribed = true; finish(); } };
    const onTick = (id, field, value) => {
      if (id !== reqId || !(value > 0)) return;
      if (field >= 66 && field <= 76) sawDelayed = true;
      if (field === 1 || field === 66) d.bid = value;
      if (field === 2 || field === 67) d.ask = value;
      if (field === 4 || field === 68) d.last = value;
      if (d.bid && d.ask && !grace) grace = setTimeout(finish, 150);
      // A far wing nobody bids sends only an ask: give the bid a moment, then go.
      if (d.ask && !d.bid && !askOnly) askOnly = setTimeout(finish, 900);
    };
    ib.on(EventName.tickPrice, onTick);
    ib.on(EventName.marketDataType, onMd);
    ib.on(EventName.error, onErr);
    ib.reqMktData(reqId, contract, '', false, false);
    const hard = setTimeout(finish, ms);
  });
}

app.post('/api/quotes', async (req, res) => {
  const t0 = Date.now();
  try {
    await connectTWS();
    if (!connected) return res.status(503).json({ error: 'Not connected to TWS' });
    const list = normaliseContracts(req.body && req.body.contracts);
    const conc = Math.max(1, Math.min(40, Number(req.body && req.body.concurrency) || 20));
    // Frozen (2) for options, as every other option route: real-time in RTH, last after hours.
    try { ib.reqMarketDataType(2); } catch (e) {}
    const quotes = await inBatches(list, conc, async c => {
      try {
        const g = liveGreeksFor(c.underlying, c.expiry, c.strike, c.right);
        if (g && g.ask > 0) return { ...quoteOut(c, { bid: g.bid, ask: g.ask, delayed: g.mdType === 3 || g.mdType === 4, frozen: g.mdType === 2 || g.mdType === 4 }), live: true };
        return quoteOut(c, await getOptionQuote(buildOptionContract(c.underlying, c.expiry, c.strike, c.right)));
      } catch (e) { return { ...c, error: String(e && e.message || e) }; }
    });
    const underlyings = {};
    const snap = book.snapshot();
    for (const u of new Set(list.map(c => c.underlying))) {
      const q = snap.quotes[u];
      const px = q && q.ts && Date.now() - q.ts < 10 * 60000 ? (q.bid > 0 && q.ask > 0 ? (q.bid + q.ask) / 2 : q.last) : null;
      if (px > 0) underlyings[u] = +Number(px).toFixed(2);
    }
    const got = quotes.filter(q => q && q.ask > 0).length;
    console.log(`[BRIDGE] quotes: ${got}/${list.length} in ${Date.now() - t0} ms (x${conc})`);
    res.json({ at: new Date().toISOString(), quotes, underlyings, asked: list.length, got, ms: Date.now() - t0 });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

async function quoteLegs(legs, lots) {
  try { ib.reqMarketDataType(2); } catch (e) {}
  const snaps = await Promise.all(legs.map(l => getSnapshot({ conId: l.conId, exchange: 'SMART', currency: 'USD', secType: SecType.OPT, symbol: l.symbol })
    .catch(() => ({}))));
  const q = legs.map((l, i) => ({ sign: l.sign, qty: l.qty, bid: snaps[i].bid || (snaps[i].ask ? 0 : undefined), ask: snaps[i].ask, delayed: !!snaps[i].delayed }));
  const c = comboMidOf(q, lots);
  return c ? { ...c, delayed: q.some(x => x.delayed), legs: q.map(x => ({ bid: x.bid ?? null, ask: x.ask ?? null })) } : null;
}

// Fills arrive one leg at a time; the legs of one fill share an execId stem. Gather
// for a moment, then quote every leg once.
const pendingFills = {};
function onLiveExec(reqId, contract, execution) {
  try {
    if (reqId === -1 && contract && execution && execution.execId) journalAdd([execRecord(contract, execution)]);
    if (reqId !== -1 || !contract || contract.secType !== 'OPT' || !execution) return;
    const stem = execStem(execution.execId);
    if (fillQuotes[stem]) return;
    const p = pendingFills[stem] || (pendingFills[stem] = { legs: [], orderId: execution.orderId, orderRef: execution.orderRef || '' });
    if (p.legs.some(l => l.execId === execution.execId)) return;
    p.legs.push({ execId: execution.execId, conId: contract.conId, symbol: contract.symbol, sign: execSign(execution.side), qty: Number(execution.shares) || 0, price: Number(execution.price) });
    clearTimeout(p.timer);
    p.timer = setTimeout(async () => {
      delete pendingFills[stem];
      const at = new Date().toISOString();
      const q = await quoteLegs(p.legs).catch(() => null);
      const fill = comboMidOf(p.legs.map(l => ({ sign: l.sign, qty: l.qty, bid: l.price, ask: l.price })));
      fillQuotes[stem] = { at, orderId: p.orderId, orderRef: p.orderRef, fill: fill ? fill.mid : null, ...(q || { mid: null }) };
      writeJson(QUOTES_FILE, fillQuotes);
      console.log(`[BRIDGE] fill ${stem} ${p.orderRef || p.orderId}: got ${fill && fill.mid} vs mid ${q && q.mid} (spread ${q && q.spread})`);
    }, 1200);
  } catch (e) { console.log('[BRIDGE] live exec error:', e.message); }
}

// This client's open orders → { orderId: { status, filled } }.
function openOrderStatus() {
  return new Promise(resolve => {
    const out = {};
    const onOpen = (orderId, contract, order, state) => { out[orderId] = { ...(out[orderId] || {}), status: (state && state.status) || (out[orderId] || {}).status || '', found: true }; };
    const onStatus = (orderId, status, filled) => { out[orderId] = { ...(out[orderId] || {}), status, filled: Number(filled) || 0, found: true }; };
    let done = false;
    const finish = () => { if (done) return; done = true; ib.removeListener(EventName.openOrder, onOpen); ib.removeListener(EventName.orderStatus, onStatus); ib.removeListener(EventName.openOrderEnd, onEnd); resolve(out); };
    const t = setTimeout(finish, 6000);
    const onEnd = () => { clearTimeout(t); setTimeout(finish, 600); };
    ib.on(EventName.openOrder, onOpen); ib.on(EventName.orderStatus, onStatus);
    ib.on(EventName.openOrderEnd, onEnd);
    ib.reqOpenOrders();
  });
}

let cutoffBusy = false;
async function checkCutoffs() {
  const due = dueCutoffs(stagedReg, Date.now());
  if (!due.length || cutoffBusy || !connected || !ib) return;
  cutoffBusy = true;
  try {
    const st = await openOrderStatus();
    for (const e of due) {
      const act = cutoffAction(st[e.parentId]);
      if (act === 'cancel') {
        try { ib.cancelOrder(e.parentId); } catch (err) { console.log('[BRIDGE] cancel failed', e.parentId, err.message); continue; }
        // TWS cancels attached targets with their parent; pull any left anyway.
        for (const c of e.childIds || []) { const cs = st[c]; if (cs && cs.found && !(cs.filled > 0)) { try { ib.cancelOrder(c); } catch (err) {} } }
      }
      stagedReg[e.parentId] = { ...e, done: act, doneAt: new Date().toISOString() };
      console.log(`[BRIDGE] cut-off ${e.orderRef || e.parentId}: ${act === 'cancel' ? 'unfilled at ' + e.cutoffLabel + ' — cancelled' : act}`);
    }
    writeJson(STAGED_FILE, stagedReg);
  } catch (err) {
    console.log('[BRIDGE] cut-off check error:', err.message);
  } finally { cutoffBusy = false; }
}
setInterval(() => { checkCutoffs(); }, 20000);

// GET /api/staged  → what the bridge is watching (for the app and for a check by hand).
app.get('/api/staged', (req, res) => {
  res.json({ staged: Object.values(stagedReg).sort((a, b) => String(b.stagedAt).localeCompare(String(a.stagedAt))), fillQuotes });
});

// Resolve each leg of a planned combo to its conId (trading class from the chain:
// SPXW, RUTW, XSP…) and build the BAG contract. Shared by staging and what-if.
async function resolveCombo(u, plan, legs) {
  const chain = await getOptionChain(u).catch(() => null);
  const comboLegs = [];
  const conByKey = {};
  for (const l of plan.comboLegs) {
    const [expiry, strike, right] = l.legKey.split('|');
    const c = buildOptionContract(u, expiry, Number(strike), right);
    if (chain && chain.tradingClass) c.tradingClass = chain.tradingClass;
    const conId = await getConId(c);
    if (!conId) return { error: `TWS could not find ${u} ${expiry} ${strike}${right}` };
    comboLegs.push({ conId, ratio: l.ratio, action: l.action, exchange: l.exchange });
    conByKey[l.legKey] = conId;
  }
  const legConIds = (legs || []).map(l => conByKey[`${String(l.expiry)}|${Number(l.strike)}|${String(l.right).toUpperCase()[0]}`] || null);
  return { bag: { symbol: u, secType: SecType.BAG, currency: 'USD', exchange: 'SMART', comboLegs }, legConIds };
}

// ── Cancel / amend a working order from the app (Dec 2026) ──
// Rule: opening orders are staged untransmitted; cancels, and amendments to working
// closing orders, are sent on an explicit confirm in the app. Only this bridge's own
// orders (client id CLIENT_ID) can be changed — TWS allows nothing else.
function bookOrder(id) { return (book.snapshot().orders || []).find(o => Number(o.orderId) === Number(id)) || null; }
function waitOrder(id, test, ms = 5000) {
  return new Promise(resolve => {
    let done = false;
    const finish = v => { if (done) return; done = true; ib.removeListener(EventName.orderStatus, onSt); ib.removeListener(EventName.openOrder, onOpen); ib.removeListener(EventName.error, onErr); resolve(v); };
    const onSt = (oid, status) => { if (Number(oid) === Number(id) && test({ status })) finish({ status }); };
    const onOpen = (oid, c, o, st) => { if (Number(oid) === Number(id) && test({ order: o, status: st && st.status })) finish({ order: o, status: st && st.status }); };
    // 202 is TWS confirming a cancel; 399 / 21xx come with a good order.
    const onErr = (err, code, reqId) => { if (Number(reqId) === Number(id) && !isOrderWarning(code) && code !== 202) finish({ error: `${code}: ${(err && err.message) || err}` }); };
    ib.on(EventName.orderStatus, onSt); ib.on(EventName.openOrder, onOpen); ib.on(EventName.error, onErr);
    setTimeout(() => finish({ timeout: true }), ms);
  });
}

app.post('/api/cancel-order', async (req, res) => {
  try {
    await connectTWS();
    if (!connected) return res.status(503).json({ error: 'Not connected to TWS' });
    const id = Number((req.body || {}).orderId);
    const o = bookOrder(id);
    if (!o) return res.status(404).json({ error: 'No such order in TWS' });
    if (Number(o.clientId) !== Number(CLIENT_ID)) return res.status(400).json({ error: 'This order was placed outside the app — cancel it in TWS' });
    if (req.body.account && o.account && String(req.body.account) !== String(o.account)) return res.status(400).json({ error: `Order ${id} is in ${o.account}, not ${req.body.account}` });
    const wait = waitOrder(id, x => /^(Cancelled|ApiCancelled)$/.test(x.status || ''));
    ib.cancelOrder(id);
    const r = await wait;
    console.log(`[BRIDGE] cancel order ${id} (${(o.ref || '').trim()}) → ${r.status || r.error || 'no answer in 5 s'}`);
    if (r.error) return res.status(400).json({ error: r.error });
    res.json({ ok: !!r.status, status: r.status || 'sent — TWS has not confirmed yet', orderId: id });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/amend-order', async (req, res) => {
  try {
    await connectTWS();
    if (!connected) return res.status(503).json({ error: 'Not connected to TWS' });
    const b = req.body || {};
    const id = Number(b.orderId);
    const o = bookOrder(id);
    if (!o) return res.status(404).json({ error: 'No such order in TWS' });
    if (b.account && o.account && String(b.account) !== String(o.account)) return res.status(400).json({ error: `Order ${id} is in ${o.account}, not ${b.account}` });
    const change = {};
    if (b.lmtPrice != null) change.lmtPrice = Number(b.lmtPrice);
    if (b.totalQuantity != null) change.totalQuantity = Number(b.totalQuantity);
    const chk = amendCheck({ order: o, parent: Number(o.parentId) > 0 ? bookOrder(o.parentId) : null, raw: orderRaw.get(id), positions: book.snapshot().positions, change, clientId: CLIENT_ID,
      tick: comboTick(o.symbol), bounds: b.bounds || {}, intent: b.intent || 'close' });
    if (chk.error) return res.status(400).json({ error: chk.error });
    const { contract } = orderRaw.get(id);
    const next = { ...chk.next, orderId: id };
    delete next.whatIf;
    const wait = waitOrder(id, x => x.order && (change.lmtPrice == null || Math.abs(Number(x.order.lmtPrice) - change.lmtPrice) < 1e-6)
      && (change.totalQuantity == null || Number(x.order.totalQuantity) === change.totalQuantity));
    ib.placeOrder(id, contract, next);
    const r = await wait;
    console.log(`[BRIDGE] amend order ${id} ${JSON.stringify(change)} transmit=${chk.transmit} → ${r.error || (r.timeout ? 'no answer in 5 s' : 'ok')}`);
    if (r.error) return res.status(400).json({ error: r.error });
    res.json({ ok: !r.timeout, transmitted: chk.transmit, orderId: id, change, note: r.timeout ? 'sent — TWS has not confirmed yet' : '' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /api/what-if — same body as /api/stage-order (targets ignored). Asks TWS what
// the ENTRY would do to margin and what it would cost, without placing anything:
// order.whatIf = true is a preview TWS answers and never routes. (Nov 2026.)
// Order ids used for what-if previews: their status events stay out of the live book.
const whatIfIds = new Set();

app.post('/api/what-if', async (req, res) => {
  try {
    await connectTWS();
    if (!connected) return res.status(503).json({ error: 'Not connected to TWS' });
    const p = req.body || {};
    const u = String(p.underlying || '').toUpperCase();
    const plan = buildStage({ ...p, underlying: u, targets: [] });
    if (plan.error) return res.status(400).json({ error: plan.error });
    if (p.account && session.accounts.length && !session.accounts.includes(String(p.account))) {
      return res.status(400).json({ error: `Account ${p.account} is not in this TWS login (${session.accounts.join(', ')})` });
    }
    const resolved = await resolveCombo(u, plan, p.legs);
    if (resolved.error) return res.status(400).json({ error: resolved.error });
    const [id] = await nextOrderIds(1);
    // whatIf must be true or this would be a live order: build it here, check it, and
    // never let a caller's fields override it.
    const order = { ...plan.parent, orderId: id, whatIf: true, transmit: true, parentId: 0 };
    if (order.whatIf !== true) return res.status(500).json({ error: 'what-if flag missing — refused' });
    whatIfIds.add(id);
    // TWS can answer a what-if more than once: first a warning-only state (the
    // price-cap notice, no margin yet), then the margin figures. Keep the fullest
    // state and stop once margin is in, or 3 s after the first answer. (Nov 2026.)
    const out = await new Promise(resolve => {
      let done = false, best = null, bestScore = -1, grace = null, answers = 0;
      const score = st => Object.values(whatIfSummary(st)).filter(v => typeof v === 'number').length;
      const finish = v => {
        if (done) return; done = true; clearTimeout(t); clearTimeout(grace);
        ib.removeListener(EventName.openOrder, onOpen); ib.removeListener(EventName.error, onErr); resolve(v);
      };
      const onOpen = (orderId, contract, ord, state) => {
        if (orderId !== id || !state) return;
        answers++;
        const sc = score(state);
        if (sc > bestScore) { best = state; bestScore = sc; }
        if (whatIfSummary(state).initMarginChange != null) return finish({ state, answers });
        if (!grace) grace = setTimeout(() => finish({ state: best, answers }), 3000);
      };
      const onErr = (err, code, reqId) => { if (reqId === id && !(code >= 2100 && code < 2200)) finish({ error: `${code}: ${(err && err.message) || err}` }); };
      const t = setTimeout(() => finish(best ? { state: best, answers } : { error: 'TWS did not answer the what-if within 8 s' }), 8000);
      ib.on(EventName.openOrder, onOpen);
      ib.on(EventName.error, onErr);
      ib.placeOrder(id, resolved.bag, order);
    });
    setTimeout(() => { whatIfIds.delete(id); book.dropOrder(id); }, 60000);
    if (out.error) return res.status(400).json({ error: out.error });
    const w = whatIfSummary(out.state);
    console.log(`[BRIDGE] what-if ${plan.summary[0]}: init margin ${w.initMarginChange} commission ${w.commission}`);
    res.json({ ok: true, whatIf: w, excessAfter: excessAfter(w), summary: plan.summary[0], account: p.account || null, answers: out.answers || 1,
      ...(w.initMarginChange == null ? { note: 'TWS gave no margin figures for this preview' } : {}) });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/stage-order', async (req, res) => {
  try {
    await connectTWS();
    if (!connected) return res.status(503).json({ error: 'Not connected to TWS' });
    const p = req.body || {};
    const u = String(p.underlying || '').toUpperCase();
    const plan = buildStage({ ...p, underlying: u });
    if (plan.error) return res.status(400).json({ error: plan.error });
    if (p.account && session.accounts.length && !session.accounts.includes(String(p.account))) {
      return res.status(400).json({ error: `Account ${p.account} is not in this TWS login (${session.accounts.join(', ')})` });
    }
    // A stand-alone target closes a position: refuse it unless that account holds the legs
    // (a closing order on legs not held would open a position). (Dec 2026)
    if (p.kind === 'target') {
      // No fallback to the login's first account: the ticket's own account or nothing.
      const why = heldCheck(p.legs, book.snapshot().positions, p.account || '', Math.round(Number(p.lots)) || 1, u);
      if (why) return res.status(400).json({ error: why });
    }
    const resolved = await resolveCombo(u, plan, p.legs);
    if (resolved.error) return res.status(400).json({ error: resolved.error });
    const { bag, legConIds } = resolved;
    const ids = await nextOrderIds(1 + plan.children.length);
    const errors = [];
    const onErr = (err, code, reqId) => {
      if (!ids.includes(reqId)) return;
      if (code >= 2100 && code < 2200) return;           // informational
      errors.push({ id: reqId, code, message: (err && err.message) || String(err) });
    };
    ib.on(EventName.error, onErr);
    const parent = { ...plan.parent, orderId: ids[0], transmit: false };
    ib.placeOrder(ids[0], bag, parent);
    plan.children.forEach((ch, i) => ib.placeOrder(ids[i + 1], bag, { ...ch, orderId: ids[i + 1], parentId: ids[0], transmit: false }));
    await new Promise(r => setTimeout(r, 1500));          // TWS reports a rejected order within ~1 s
    ib.removeListener(EventName.error, onErr);
    console.log(`[BRIDGE] staged (not transmitted) ${plan.summary.join(' | ')} ids ${ids.join(',')}${errors.length ? ' errors ' + JSON.stringify(errors) : ''}`);
    if (errors.length) return res.status(400).json({ error: errors.map(e => `${e.code}: ${e.message}`).join('; '), ids, staged: false });
    // The market as it was sent: the combo mid from the legs' own quotes, ticket-signed
    // (credit +). Best effort — a missing quote leaves it blank, never blocks the stage.
    const qLegs = (p.legs || []).map((l, i) => ({ conId: legConIds[i], symbol: u, sign: ticketSign(l.qty), qty: Math.abs(Number(l.qty) || 0) }));
    const atSend = qLegs.every(l => l.conId) ? await quoteLegs(qLegs, 1).catch(() => null) : null;
    stagedReg[ids[0]] = {
      parentId: ids[0], childIds: ids.slice(1), orderRef: p.orderRef || '', account: p.account || '',
      underlying: u, summary: plan.summary, stagedAt: new Date().toISOString(),
      cancelAt: plan.cancelAt || null, cutoffLabel: plan.cancelAt ? new Date(plan.cancelAt).toISOString() : '',
      midAtSend: atSend ? atSend.mid : null, spreadAtSend: atSend ? atSend.spread : null, limit: plan.parent.lmtPrice,
    };
    writeJson(STAGED_FILE, stagedReg);
    res.json({ ok: true, staged: true, transmitted: false, kind: p.kind === 'roll' || p.kind === 'target' ? p.kind : 'entry', ids, parentId: ids[0], summary: plan.summary, entryTif: plan.entryTif,
      cancelAt: plan.cancelAt || null, account: p.account || null,
      midAtSend: atSend ? atSend.mid : null, spreadAtSend: atSend ? atSend.spread : null, quoteDelayed: atSend ? atSend.delayed : null });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── Light IV Rank for the watchlist (Nov 2026) ─────────────────────────────
// GET /api/ivr?symbols=SPX,TSLA,NVDA   (up to 20)
//
// The watchlist ranks its 45DTE names by IV Rank, so it needs IVR for every name before
// it knows which ten to scan. /api/vol-surface would get it, but at 3–4 historical
// requests per name (IV 1Y, HV 3M, daily 1Y, plus option IVs) twenty names run straight
// into IBKR's ~60-requests-per-10-minutes pacing. This takes ONE request per name — the
// 1-year OPTION_IMPLIED_VOLATILITY daily series, whose last bar is today's IV — and
// keeps the answer for the NY day (refreshed after 4 h). A vol-surface pull in the last
// 30 minutes is reused for free.
const ivrCache = {};
app.get('/api/ivr', async (req, res) => {
  try {
    await connectTWS();
    if (!connected) return res.status(503).json({ error: 'Not connected to TWS' });
    const syms = [...new Set(String(req.query.symbols || '').toUpperCase().split(',').map(x => x.trim()).filter(Boolean))].slice(0, 20);
    const force = req.query.force === '1';
    const day = nyToday();
    const out = {};
    for (const sym of syms) {
      const hit = ivrCache[sym];
      if (!force && hit && hit.day === day && Date.now() - hit.at < 4 * 3600 * 1000) { out[sym] = { ...hit.out, cached: true }; continue; }
      const c = contractOf(sym);
      if (!c) { out[sym] = { error: 'unknown symbol' }; continue; }
      try {
        const vh = vsCache.hist[sym];
        let iv = vh && Date.now() - vh.at < HIST_TTL_MS && vh.iv && vh.iv.length ? vh.iv : null;
        if (!iv) {
          const bars = await getHistoricalBars(c, '1 Y', '1 day', WhatToShow.OPTION_IMPLIED_VOLATILITY);
          iv = bars.map(b => barClose(b)).filter(x => x > 0).map(x => x * 100);
        }
        const st = ivRankStats(iv);
        if (!st) { out[sym] = { error: 'no IV history' }; continue; }
        const r = { iv: +st.current.toFixed(2), ivr: Math.round(st.rank), ivPctl: Math.round(st.pctl), low: +st.low.toFixed(2), high: +st.high.toFixed(2), days: st.days };
        ivrCache[sym] = { day, at: Date.now(), out: r };
        out[sym] = r;
      } catch (e) {
        out[sym] = { error: e.message };
      }
    }
    console.log(`[BRIDGE] ivr ${syms.join(',')}: ` + syms.map(x => `${x}=${out[x] && out[x].ivr != null ? out[x].ivr : 'err'}`).join(' '));
    res.json({ day, asOf: new Date().toISOString(), ivr: out });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── Fetch today's executions (fills) from TWS ──
app.get('/api/executions', async (req, res) => {
  try {
    await connectTWS();
  } catch (e) {
    return res.status(503).json({ error: 'Not connected to TWS' });
  }
  if (!connected) return res.status(503).json({ error: 'Not connected to TWS' });

  const reqId = nextReqId++;
  const executions = [];
  const commissions = {};

  try {
    const result = await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        ib.removeListener(EventName.execDetails, onExec);
        ib.removeListener(EventName.execDetailsEnd, onEnd);
        ib.removeListener(EventName.commissionReport, onComm);
        resolve(executions);
      }, 10000);

      function onExec(rId, contract, execution) {
        if (rId !== reqId) return;
        executions.push(execRecord(contract, execution));
      }

      function onComm(report) {
        if (report.execId) {
          commissions[report.execId] = {
            commission: report.commission,
            realizedPnl: report.realizedPNL,
            yield: report.yield
          };
        }
      }

      function onEnd(rId) {
        if (rId !== reqId) return;
        clearTimeout(timeout);
        ib.removeListener(EventName.execDetails, onExec);
        ib.removeListener(EventName.execDetailsEnd, onEnd);
        // Wait a moment for commission reports to arrive
        setTimeout(() => {
          ib.removeListener(EventName.commissionReport, onComm);
          resolve(executions);
        }, 1000);
      }

      ib.on(EventName.execDetails, onExec);
      ib.on(EventName.execDetailsEnd, onEnd);
      ib.on(EventName.commissionReport, onComm);

      // The old filter was "midnight today" by THIS computer's clock — in Melbourne
      // that is already tomorrow's date for the whole US session. Unless TWS reads
      // the filter in Melbourne time, that asks for executions after a moment that
      // has not happened yet, and the reconcile screen came back empty for a QQQ
      // condor that had filled (Oct 2026).
      //   default  — from 05:00 on the current NEW YORK date. Whichever timezone TWS
      //              reads it in (UTC, New York or Melbourne), that is before the
      //              session opens, so the whole US day is in.
      //   ?all=1   — no filter: everything TWS still holds (the reconcile screen, for
      //              an order sent one evening that filled the next session).
      //   ?since=yyyymmdd-hh:mm:ss — as given.
      const since = /^\d{8}-\d{2}:\d{2}:\d{2}$/.test(String(req.query.since || '')) ? String(req.query.since)
        : req.query.all ? '' : nyToday() + '-05:00:00';
      const filter = { clientId: 0, acctCode: '', time: since, symbol: '', secType: '', exchange: '', side: '' };
      ib.reqExecutions(reqId, filter);
    });

    // Keep them (TWS forgets them tomorrow), then add what the journal holds that
    // TWS no longer does: ?all=1 → the last 120 days, ?days=N → the last N days.
    journalAdd(executions, commissions);
    const wantDays = req.query.days ? Math.max(1, Math.min(120, parseInt(req.query.days, 10) || 0)) : req.query.all ? 120 : 0;
    if (wantDays) {
      const d = new Date(Date.now() - wantDays * 864e5);
      const sinceYmd = `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}`;
      const older = journalFills(execJournal, { sinceYmd, exclude: new Set(executions.map(e => e.execId)) });
      for (const e of older) { executions.push(e); commissions[e.execId] = { commission: e.commission, realizedPnl: e.realizedPnl }; }
    }

    // Merge commissions with executions
    const merged = executions.map(e => ({
      ...e,
      // The combo quote when the bridge saw this fill live (staged orders only).
      quoteAtFill: (() => { const q = fillQuotes[execStem(e.execId)]; return q && q.mid != null ? { mid: q.mid, spread: q.spread, natural: q.natural, at: q.at, delayed: !!q.delayed } : null; })(),
      commission: commissions[e.execId]?.commission || 0,
      realizedPnl: commissions[e.execId]?.realizedPnl || e.realizedPnl || 0
    }));

    // Group by orderId to get net positions
    const orderGroups = {};
    merged.forEach(e => {
      const key = e.orderId || e.permId || e.execId;
      if (!orderGroups[key]) orderGroups[key] = { fills: [], symbol: e.symbol, side: e.side, totalQty: 0, totalCommission: 0, realizedPnl: 0 };
      orderGroups[key].fills.push(e);
      orderGroups[key].totalQty += e.qty;
      orderGroups[key].totalCommission += e.commission;
      if (e.realizedPnl && e.realizedPnl !== 1.7976931348623157e+308) {
        orderGroups[key].realizedPnl += e.realizedPnl;
      }
    });

    console.log(`[BRIDGE] Executions: ${merged.length} fills, ${Object.keys(orderGroups).length} orders`);
    res.json({
      fills: merged,
      orders: Object.values(orderGroups),
      count: merged.length,
      fromJournal: merged.filter(e => e.source === 'journal').length,
      timestamp: new Date().toISOString()
    });
  } catch (err) {
    console.error('[BRIDGE] Executions error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── Completed orders (Nov 2026) — see completedOrders.js ──
// GET /api/completed-orders?filled=1 → { orders: [...] } — up to the last 7 days TWS
// holds, combo legs resolved to strike/right/expiry (conId lookups cached).
const conIdContracts = {};
function contractOfConId(conId) {
  if (conIdContracts[conId]) return Promise.resolve(conIdContracts[conId]);
  return new Promise(resolve => {
    const reqId = getReqId();
    let got = null, done = false;
    const finish = () => { if (done) return; done = true; ib.removeListener(EventName.contractDetails, onDet); ib.removeListener(EventName.contractDetailsEnd, onEnd); if (got) conIdContracts[conId] = got; resolve(got); };
    const onDet = (id, det) => { if (id === reqId && !got && det && det.contract) got = det.contract; };
    const onEnd = id => { if (id === reqId) finish(); };
    ib.on(EventName.contractDetails, onDet); ib.on(EventName.contractDetailsEnd, onEnd);
    ib.reqContractDetails(reqId, { conId });
    setTimeout(finish, 6000);
  });
}
let completedBusy = null;
function fetchCompletedOrders() {
  if (completedBusy) return completedBusy;
  completedBusy = new Promise(resolve => {
    const out = [];
    let done = false;
    const finish = () => { if (done) return; done = true; ib.removeListener(EventName.completedOrder, onOrd); ib.removeListener(EventName.completedOrdersEnd, onEnd); resolve(out); };
    const onOrd = (contract, order, state) => { try { out.push(completedRecord(contract, order, state)); } catch (e) { /* skip a malformed row */ } };
    const onEnd = () => setTimeout(finish, 300);
    ib.on(EventName.completedOrder, onOrd); ib.on(EventName.completedOrdersEnd, onEnd);
    try { ib.reqCompletedOrders(false); } catch (e) { finish(); }
    setTimeout(finish, 10000);
  }).finally(() => { completedBusy = null; });
  return completedBusy;
}
app.get('/api/completed-orders', async (req, res) => {
  try {
    await connectTWS();
    if (!connected) return res.status(503).json({ error: 'Not connected to TWS' });
    let rows = await fetchCompletedOrders();
    if (req.query.filled) rows = rows.filter(isFilled);
    if (req.query.symbol) rows = rows.filter(r => r.symbol.toUpperCase() === String(req.query.symbol).toUpperCase());
    const ids = [...new Set(rows.flatMap(r => r.comboLegs.map(l => l.conId)).filter(Boolean))];
    const contracts = await Promise.all(ids.map(id => contractOfConId(id).catch(() => null)));
    const byConId = Object.fromEntries(ids.map((id, i) => [id, contracts[i] || {}]));
    const orders = rows.map(r => (r.comboLegs.length ? withLegs(r, byConId) : { ...r, legs: r.strike ? [{ strike: r.strike, right: r.right, expiry: r.expiry, ratio: 1, action: r.action }] : [], resolved: !!r.strike }));
    console.log(`[BRIDGE] completed orders: ${orders.length}${req.query.symbol ? ' ' + req.query.symbol : ''}`);
    res.json({ orders, count: orders.length, timestamp: new Date().toISOString() });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── Account summary: net liq, buying power, margin, cushion (Nov 2026) ──
// GET /api/account-summary → { accounts: { DU123: { netLiq, buyingPower, … } }, at }
// One reqAccountSummary at a time (TWS allows two), answered from a 30 s cache.
let summaryBusy = null, summaryCache = null;
function fetchAccountSummary() {
  if (summaryBusy) return summaryBusy;
  summaryBusy = new Promise(resolve => {
    const reqId = getReqId(), rows = [];
    let done = false;
    const finish = (ok) => {
      if (done) return; done = true;
      ib.removeListener(EventName.accountSummary, onRow); ib.removeListener(EventName.accountSummaryEnd, onEnd);
      try { ib.cancelAccountSummary(reqId); } catch (e) { /* already gone */ }
      resolve({ rows, ok });
    };
    const onRow = (id, account, tag, value, currency) => { if (id === reqId) rows.push({ account, tag, value, currency }); };
    const onEnd = (id) => { if (id === reqId) finish(true); };
    ib.on(EventName.accountSummary, onRow); ib.on(EventName.accountSummaryEnd, onEnd);
    try { ib.reqAccountSummary(reqId, 'All', SUMMARY_TAGS.join(',')); } catch (e) { finish(false); }
    setTimeout(() => finish(false), 8000);
  }).finally(() => { summaryBusy = null; });
  return summaryBusy;
}
app.get('/api/account-summary', async (req, res) => {
  try {
    await connectTWS();
    if (!connected) return res.status(503).json({ error: 'Not connected to TWS' });
    if (!req.query.fresh && summaryCache && Date.now() - summaryCache.ms < 30000) return res.json({ ...summaryCache.body, cached: true });
    const { rows, ok } = await fetchAccountSummary();
    const accounts = foldSummary(rows);
    if (!ok && !Object.keys(accounts).length) return res.status(504).json({ error: 'TWS sent no account summary in 8 s' });
    const body = { accounts, at: new Date().toISOString(), complete: ok };
    summaryCache = { ms: Date.now(), body };
    res.json(body);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── Current open option positions, grouped into multi-leg structures ──
// GET /api/positions  → { structures: [...], raw: [...] }
// Each structure groups legs by underlying+expiry so the Decision Engine can
// pre-fill strikes/qty/right. Net price sign: negative = net debit paid,
// positive = net credit received (per contract, ×100 for dollars).
app.get('/api/positions', async (req, res) => {
  try {
    await connectTWS();
    if (!connected) return res.status(503).json({ error: 'Not connected to TWS' });
    // The live book already holds every position, streamed by TWS — answer from it.
    if (livePositionsReady) return res.json(groupIntoStructures(livePositionLegs()));

    const positions = [];
    await new Promise((resolve) => {
      const timeout = setTimeout(() => {
        ib.removeListener(EventName.position, onPos);
        ib.removeListener(EventName.positionEnd, onEnd);
        // No cancelPositions: the live book keeps this one subscription open (liveBook.js).
        resolve();
      }, 8000);

      function onPos(account, contract, pos, avgCost) {
        // Only option legs with a live position
        if (contract.secType !== 'OPT' || !pos) return;
        positions.push({
          account,
          underlying: contract.symbol,
          expiry: contract.lastTradeDateOrContractMonth || '',
          strike: contract.strike || 0,
          right: contract.right || '',      // C or P
          qty: pos,                          // signed: + long, - short
          avgCost: avgCost || 0,             // per contract incl. multiplier
          multiplier: Number(contract.multiplier) || 100,
          perShare: legPerShare(avgCost, contract.multiplier, 'contract')
        });
      }
      function onEnd() {
        clearTimeout(timeout);
        ib.removeListener(EventName.position, onPos);
        ib.removeListener(EventName.positionEnd, onEnd);
        // No cancelPositions: the live book keeps this one subscription open (liveBook.js).
        resolve();
      }
      ib.on(EventName.position, onPos);
      ib.on(EventName.positionEnd, onEnd);
      ib.reqPositions();
    });

    res.json(groupIntoStructures(positions));
  } catch (err) {
    console.log('[BRIDGE] positions error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── Working orders not yet filled (so a ticket can pre-fill before the fill) ──
// GET /api/open-orders → { structures: [...], raw: [...] }
app.get('/api/open-orders', async (req, res) => {
  try {
    await connectTWS();
    if (!connected) return res.status(503).json({ error: 'Not connected to TWS' });

    const legs = [];
    await new Promise((resolve) => {
      const timeout = setTimeout(() => {
        ib.removeListener(EventName.openOrder, onOrder);
        ib.removeListener(EventName.openOrderEnd, onEnd);
        resolve();
      }, 8000);

      function onOrder(orderId, contract, order, orderState) {
        if (contract.secType !== 'OPT') return;
        // BUY → +qty (long leg), SELL → -qty (short leg)
        const signedQty = (order.action === 'SELL' ? -1 : 1) * (order.totalQuantity || 0);
        legs.push({
          orderId,
          underlying: contract.symbol,
          expiry: contract.lastTradeDateOrContractMonth || '',
          strike: contract.strike || 0,
          right: contract.right || '',
          qty: signedQty,
          avgCost: order.lmtPrice || 0,     // limit price for a working order
          multiplier: Number(contract.multiplier) || 100,
          perShare: legPerShare(order.lmtPrice, contract.multiplier, 'share'),
          status: orderState?.status || '',
          lmtPrice: order.lmtPrice || 0
        });
      }
      function onEnd() {
        clearTimeout(timeout);
        ib.removeListener(EventName.openOrder, onOrder);
        ib.removeListener(EventName.openOrderEnd, onEnd);
        resolve();
      }
      ib.on(EventName.openOrder, onOrder);
      ib.on(EventName.openOrderEnd, onEnd);
      ib.reqAllOpenOrders();
    });

    res.json(groupIntoStructures(legs));
  } catch (err) {
    console.log('[BRIDGE] open-orders error:', err.message);
    res.status(500).json({ error: err.message });
  }
});


// ================================================================
//  LIVE BOOK + PUSH STREAM (Nov 2026)
//  Always-on subscriptions for the watched underlyings, every open option leg and
//  the legs of whatever ticket the app has open, held in liveBook.js and pushed to
//  the app over one Server-Sent Events stream (/api/stream). The REST endpoints stay
//  for everything that is not a live quote (history, vol surface, chain scans).
// ================================================================
const LIVE_WATCH = (process.env.LIVE_WATCH || 'SPX,XSP,SPY,QQQ,IWM,VIX,VIX1D,VIX3M')
  .split(',').map(x => x.trim().toUpperCase()).filter(Boolean);
const LIVE_MAX_LINES = parseInt(process.env.LIVE_MAX_LINES || String(DEFAULT_MAX_LINES));
const LIVE_PUSH_MS = 250;      // at most 4 updates a second to each app
const LIVE_PING_MS = 15000;    // keeps ngrok and proxies from closing an idle stream
const book = createLiveBook({ maxLines: LIVE_MAX_LINES });
const liveReq = new Map();       // reqId → key
const liveReqOf = new Map();     // key → reqId
const liveSubAt = new Map();     // key → when this connection subscribed it
const liveContracts = new Map(); // key → TWS's own contract ({ conId, exchange }) when a position told us
const liveIndexFallback = new Set(); // index keys that got nothing on live (1) this connection
const liveIndexTries = new Map();    // index key → live attempts this connection
const streamClients = new Set();
let livePositionsReady = false;
for (const u of LIVE_WATCH) book.want(u, 'watch');

function liveContractOf(key) {
  if (liveContracts.has(key)) return liveContracts.get(key);
  const p = parseLiveKey(key);
  if (!p) return null;
  if (!p.expiry) return p.underlying === 'ES' ? null : contractOf(p.underlying);
  return buildOptionContract(p.underlying, p.expiry, p.strike, p.right);
}

function liveSubscribe(key) {
  if (!connected || !ib || liveReqOf.has(key)) return;
  const c = liveContractOf(key);
  if (!c) return;
  const reqId = getReqId();
  liveReq.set(reqId, key); liveReqOf.set(key, reqId); liveSubAt.set(key, Date.now());
  book.setSubscribed(key, true);
  const isOpt = c.secType === SecType.OPT || /\s[CP]$/.test(key);
  try {
    if (isOpt) ib.reqMktData(reqId, c, '106', false, false);
    else if (c.secType === SecType.IND && !liveIndexFallback.has(key)) {
      // Indexes ask for LIVE (1) first (Nov 2026): with CBOE Streaming Market Indexes
      // on the account, TWS sent nothing at all for VIX / SPX on delayed-frozen (4)
      // while TWS itself showed VIX live. If live brings no tick (not entitled), fall
      // back to delayed-frozen once, as before.
      ib.reqMarketDataType(1);
      ib.reqMktData(reqId, c, '', false, false);
      ib.reqMarketDataType(2);
      setTimeout(() => {
        const q = (book.snapshot().quotes || {})[key];
        const got = q && (q.last != null || q.mark != null || q.close != null || q.bid != null);
        if (liveReqOf.get(key) !== reqId || got) return;
        // Nothing yet. Not entitled → delayed-frozen as before. No word at all →
        // ask live once more (24 Nov: XSP sat blank after one slow start although a
        // live probe got ticks at once), then fall back.
        const tries = (liveIndexTries.get(key) || 0) + 1;
        liveIndexTries.set(key, tries);
        if ((q && q.notEntitled) || tries >= 2) {
          console.log(`[BRIDGE] ${key}: nothing on live, falling back to delayed-frozen`);
          liveIndexFallback.add(key);
        } else console.log(`[BRIDGE] ${key}: nothing on live yet, asking again`);
        liveUnsubscribe(key);
        liveSubscribe(key);
      }, 8000);
    }
    else {
      // Underlyings go out as DELAYED-FROZEN (4), as every cash snapshot here already
      // does: an account without a real-time index / stock subscription (the paper
      // login) gets nothing at all on frozen (2), while with a subscription IBKR sends
      // real-time anyway. The ticks say which (delayed field ids, marketDataType), so
      // the app shows delayed honestly. Options stay on frozen (2) — OPRA is real-time.
      ib.reqMarketDataType(4);
      ib.reqMktData(reqId, c, '', false, false);
      ib.reqMarketDataType(2);
    }
  }
  catch (e) { console.log('[BRIDGE] live subscribe failed', key, e.message); liveReq.delete(reqId); liveReqOf.delete(key); }
}

function liveUnsubscribe(key) {
  const reqId = liveReqOf.get(key);
  if (reqId == null) return;
  liveReqOf.delete(key); liveReq.delete(reqId); liveSubAt.delete(key);
  try { if (ib && connected) ib.cancelMktData(reqId); } catch (e) {}
}

// Watchdog (25 Nov 2026): a watched underlying with no tick for 5 minutes while the
// US market is open is resubscribed on live, its fallback and retry count cleared.
// XSP sat at 723.72 for 18 hours after a closed-market start pushed it onto the
// delayed-frozen fallback, which sends nothing once the account is subscribed.
function usMarketOpen(at = new Date()) {
  const et = new Date(at.toLocaleString('en-US', { timeZone: 'America/New_York' }));
  const d = et.getDay(), m = et.getHours() * 60 + et.getMinutes();
  return d >= 1 && d <= 5 && m >= 9 * 60 + 30 && m < 16 * 60;
}
const liveHealAt = new Map();
setInterval(() => {
  if (!connected || !ib || !usMarketOpen()) return;
  const quotes = book.snapshot().quotes || {};
  for (const key of LIVE_WATCH) {
    const q = quotes[key];
    const age = q && q.ts ? Date.now() - q.ts : Infinity;
    if (age < 5 * 60000 || Date.now() - (liveHealAt.get(key) || 0) < 5 * 60000) continue;
    liveHealAt.set(key, Date.now());
    console.log(`[BRIDGE] ${key}: no tick for ${Number.isFinite(age) ? Math.round(age / 60000) + ' min' : 'ever'} in market hours, resubscribing live`);
    liveIndexFallback.delete(key); liveIndexTries.delete(key);
    liveUnsubscribe(key);
    liveSubscribe(key);
  }
}, 60000).unref?.();

function liveWant(key, reason, ttl = Infinity) {
  const r = book.want(key, reason, ttl);
  if (r !== 'refused' && !liveReqOf.has(key)) liveSubscribe(key);
  return r;
}
function liveRelease(key, reason) { if (book.release(key, reason)) liveUnsubscribe(key); }

// An option leg from the live book, in getOptionGreeks' shape: TWS's model greeks
// when the book has them (tick 13), else the quote alone for the route to compute
// greeks from. Null when the book does not hold the leg or its quote is over 30 s old.
function liveGreeksFor(underlying, expiry, strike, right) {
  const key = liveKey(underlying, expiry, strike, right);
  if (!book.has(key)) return null;
  const q = book.snapshot().quotes[key];
  if (!q || !q.ts || Date.now() - q.ts > 30000) return null;
  if (!(q.bid != null && q.ask != null) && !(q.last > 0)) return null;
  const model = Number.isFinite(q.delta);
  return {
    iv: model && q.iv > 0 ? q.iv : null, delta: model ? q.delta : null, gamma: model ? q.gamma ?? null : null,
    theta: model ? q.theta ?? null : null, vega: model ? q.vega ?? null : null,
    optPrice: q.mark ?? markOf(q), undPrice: q.und ?? null, tickType: model ? 13 : null, mdType: q.mdType ?? null,
    bid: q.bid ?? null, ask: q.ask ?? null, priceOnly: !model || undefined, fromBook: true,
  };
}

// A fresh quote from the book saves getSnapshot a new subscription and its 0.5–6 s wait.
function liveSnapshotFor(contract) {
  if (!contract || contract.secType === SecType.OPT || contract.secType === SecType.FUT) return null;
  const key = String(contract.symbol || '').toUpperCase();
  const at = liveSubAt.get(key);
  if (!at || !book.has(key)) return null;
  const q = book.snapshot().quotes[key];
  // A not-subscribed warning can come with real ticks (10090 "part of the data is not
  // subscribed"); only the ticks decide.
  if (!q || !q.ts || q.ts < at) return null;
  const hasPrice = (q.bid && q.ask) || q.last;
  if (!hasPrice || !q.close) return null;
  return { bid: q.bid, ask: q.ask, last: q.last, high: q.high, low: q.low, prevClose: q.close, open: q.open,
    mid: (q.bid && q.ask) ? (q.bid + q.ask) / 2 : q.last, delayed: !!q.delayed || q.mdType === 3 || q.mdType === 4,
    frozen: q.mdType === 2 || q.mdType === 4, mdType: q.mdType ?? null, notSubscribed: false, noTicks: false, live: true };
}

function livePositionLegs() {
  return book.snapshot().positions.map(p => {
    const k = parseLiveKey(p.key) || {};
    return { account: p.account, underlying: k.underlying, expiry: k.expiry || '', strike: k.strike || 0, right: k.right || '',
      qty: p.qty, avgCost: p.avgCost, multiplier: p.multiplier, perShare: legPerShare(p.avgCost, p.multiplier, 'contract') };
  });
}

// Every new IBApi instance (each connect / reconnect) gets these listeners and the
// whole book re-subscribed. resetIB() strips them with the dead instance.
function liveOnConnect() {
  if (!ib) return;
  liveReq.clear(); liveReqOf.clear(); liveSubAt.clear(); liveIndexFallback.clear(); liveIndexTries.clear();
  livePositionsReady = false;
  for (const k of book.keys()) book.setSubscribed(k, false);
  ib.on(EventName.tickPrice, (id, field, value) => { const k = liveReq.get(id); if (k) book.applyTick(k, field, value); });
  // (reqId, tickType, impliedVol, delta, optPrice, pvDividend, gamma, vega, theta, undPrice) — 13 = IB's model.
  ib.on(EventName.tickOptionComputation, (id, tickType, iv, delta, optPrice, pvDividend, gamma, vega, theta, und) => {
    const k = liveReq.get(id);
    if (!k || tickType !== 13 || delta == null || Number.isNaN(delta)) return;
    book.applyGreeks(k, { iv: iv > 0 ? +(iv * 100).toFixed(2) : null, delta, gamma, theta, vega, und: und > 0 ? und : null });
  });
  ib.on(EventName.marketDataType, (id, type) => { const k = liveReq.get(id); if (k) book.applyMdType(k, type); });
  ib.on(EventName.error, (err, code, id) => {
    const k = liveReq.get(id);
    if (k && NOT_SUBSCRIBED.includes(code)) book.markNotEntitled(k, code);
    if (k && code === 200) book.markNoContract(k);   // not a listed contract
    if (code === 2103 || code === 2105 || code === 2157) book.setStatus({ farmOk: false });   // data farm lost
    if (code === 2104 || code === 2106 || code === 2158) book.setStatus({ farmOk: true });    // data farm back
  });
  ib.on(EventName.position, (account, contract, pos, avgCost) => {
    if (!contract || contract.secType !== 'OPT') return;
    const key = liveKey(contract.symbol, contract.lastTradeDateOrContractMonth, contract.strike, contract.right);
    if (contract.conId) liveContracts.set(key, { conId: contract.conId, exchange: 'SMART', secType: SecType.OPT });
    book.setPosition(account, key, pos, avgCost, contract.multiplier);
    if (pos) liveWant(key, 'position'); else liveRelease(key, 'position');
  });
  ib.on(EventName.positionEnd, () => { livePositionsReady = true; book.setStatus({ positionsReady: true }); });
  ib.on(EventName.openOrder, (orderId, contract, order, state) => {
    if (order && order.whatIf) return;   // a what-if preview is not an order
    // Kept whole so an amend can re-place the same order (Dec 2026).
    orderRaw.set(orderId, { contract, order });
    book.setOrder(orderId, { symbol: contract && contract.symbol, secType: contract && contract.secType,
      action: order && order.action, totalQty: order && order.totalQuantity, lmtPrice: order && order.lmtPrice,
      orderType: order && order.orderType, tif: order && order.tif, ref: (order && order.orderRef) || '',
      parentId: (order && order.parentId) || 0, status: state && state.status ? state.status : undefined,
      clientId: order && order.clientId != null ? Number(order.clientId) : undefined,
      permId: order && order.permId ? Number(order.permId) : undefined,
      account: (order && order.account) || undefined,
      staged: stagedIdsOf(stagedReg).has(Number(orderId)) && !/^(Submitted|Filled)$/.test((state && state.status) || '') });
    setOrderLegs(orderId, contract, order);
  });
  ib.on(EventName.orderStatus, (orderId, status, filled, remaining, avgFillPrice) => {
    if (whatIfIds.has(orderId)) return;   // a preview, never a working order
    book.setOrder(orderId, { status, filled: Number(filled) || 0, remaining: Number(remaining) || 0, avgFillPrice: Number(avgFillPrice) || 0 });
  });
  book.setStatus({ connected: true, farmOk: true, positionsReady: false, app: session.app, mode: session.mode, accounts: session.accounts, clientId: CLIENT_ID });
  for (const k of book.keys()) liveSubscribe(k);
  try { ib.reqPositions(); } catch (e) { console.log('[BRIDGE] live reqPositions failed', e.message); }
  try { ib.reqAllOpenOrders(); } catch (e) {}
  console.log(`[BRIDGE] Live book: ${book.lines()} lines subscribed (max ${LIVE_MAX_LINES})`);
}

// Order legs for the live book (Dec 2026): combo legs come as conIds; each is resolved
// once (cached) so the app can match an order to its ticket by legs.
const orderRaw = new Map();   // orderId → { contract, order } as TWS last reported it
async function setOrderLegs(orderId, contract, order) {
  try {
    const ids = contract && contract.secType === 'BAG' ? (contract.comboLegs || []).map(l => Number(l.conId)) : [];
    const map = new Map();
    for (const id of ids) {
      const c = conIdContracts[id] || await contractOfConId(id);
      const key = legKeyOfContract(c);
      if (key) map.set(id, key);
    }
    const legs = orderLegsSigned(comboLegsOf(contract, map), order && order.action);
    if (legs) book.setOrder(orderId, { legs, clientId: order && order.clientId != null ? Number(order.clientId) : undefined });
  } catch (e) { /* legs stay unknown; the app shows the order unmatched */ }
}

function liveOnDisconnect() {
  liveReq.clear(); liveReqOf.clear(); liveSubAt.clear();
  livePositionsReady = false;
  for (const k of book.keys()) book.setSubscribed(k, false);
  book.setStatus({ connected: false, positionsReady: false });
}

// Housekeeping: expire tickets nobody renewed, forget old finished orders, and pick up
// orders placed in TWS itself (only this client's orders report on their own).
setInterval(() => {
  for (const k of book.expire()) liveUnsubscribe(k);
  book.pruneOrders();
}, 5000);
setInterval(() => { if (connected && ib) { try { ib.reqAllOpenOrders(); } catch (e) {} } }, 15000);
// Accounts arrive just after connect; keep the status the app sees in step.
setInterval(() => { if (connected) book.setStatus({ connected: true, app: session.app, mode: session.mode, accounts: session.accounts, clientId: CLIENT_ID }); }, 30000);

function liveOut(snap) { return { ...snap, session: { connected, app: session.app, mode: session.mode, accounts: session.accounts, port: session.port } }; }

// GET /api/stream — one push stream per app tab. First frame: the whole book. Then
// only what changed, at most every 250 ms, and a ping every 15 s.
app.get('/api/stream', (req, res) => {
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  if (res.flushHeaders) res.flushHeaders();
  const snap = liveOut(book.snapshot());
  const client = { res, seq: snap.seq, known: new Set(Object.keys(snap.quotes)) };
  res.write('retry: 3000\n\n' + sseFrame('snapshot', snap, snap.seq));
  streamClients.add(client);
  req.on('close', () => streamClients.delete(client));
});

setInterval(() => {
  if (!streamClients.size) return;
  for (const c of streamClients) {
    if (book.seq <= c.seq) continue;
    const d = book.changesSince(c.seq, c.known);
    c.seq = d.seq;
    for (const k of Object.keys(d.quotes)) c.known.add(k);
    for (const k of d.removed) c.known.delete(k);
    try { c.res.write(sseFrame('delta', d, d.seq)); } catch (e) { streamClients.delete(c); }
  }
}, LIVE_PUSH_MS);

setInterval(() => {
  for (const c of streamClients) {
    try { c.res.write(sseFrame('ping', { at: Date.now(), status: { ...book.snapshot().status }, session: { connected, mode: session.mode } })); }
    catch (e) { streamClients.delete(c); }
  }
}, LIVE_PING_MS);

// GET /api/live → the whole book as JSON (a fallback, and a check by hand).
app.get('/api/live', (req, res) => res.json(liveOut(book.snapshot())));
// Diagnostic (Nov 2026): what TWS sends for one symbol on a chosen market data type.
// GET /api/probe-quote?symbol=VIX&type=1&ms=6000 → { ticks, mdType, errors }
app.get('/api/probe-quote', async (req, res) => {
  try {
    await connectTWS();
    if (!connected) return res.status(503).json({ error: 'Not connected to TWS' });
    const sym = String(req.query.symbol || 'VIX').toUpperCase();
    const type = Math.max(1, Math.min(4, parseInt(req.query.type || '1', 10) || 1));
    const ms = Math.max(1000, Math.min(15000, parseInt(req.query.ms || '6000', 10) || 6000));
    const c = contractOf(sym);
    if (!c) return res.status(400).json({ error: `Unknown symbol ${sym}` });
    const reqId = getReqId(), ticks = [], errors = []; let mdType = null;
    const onTick = (id, field, value) => { if (id === reqId) ticks.push({ field, value }); };
    const onType = (id, t) => { if (id === reqId) mdType = t; };
    const onErr = (err, code, id) => { if (id === reqId) errors.push({ code, msg: String(err?.message || err).slice(0, 160) }); };
    ib.on(EventName.tickPrice, onTick); ib.on(EventName.marketDataType, onType); ib.on(EventName.error, onErr);
    try { ib.reqMarketDataType(type); ib.reqMktData(reqId, c, '', false, false); ib.reqMarketDataType(2); } catch (e) { errors.push({ code: 'throw', msg: e.message }); }
    await new Promise(r => setTimeout(r, ms));
    try { ib.cancelMktData(reqId); } catch (e) { /* gone */ }
    ib.removeListener(EventName.tickPrice, onTick); ib.removeListener(EventName.marketDataType, onType); ib.removeListener(EventName.error, onErr);
    res.json({ symbol: sym, requestedType: type, mdType, ticks: ticks.slice(0, 40), errors });
  } catch (e) { res.status(500).json({ error: e.message }); }
});


// POST /api/live/watch  { legs: [{ underlying, expiry, strike, right }], underlyings: ['SPX'], ttlMs }
// Legs of an open ticket. They expire after ttlMs (default 2 min) unless the app asks
// again, so closing the tab gives the data lines back.
app.post('/api/live/watch', (req, res) => {
  const b = req.body || {};
  const ttl = Math.min(Math.max(Number(b.ttlMs) || TICKET_TTL_MS, 10000), 10 * 60000);
  const keys = [
    ...(Array.isArray(b.underlyings) ? b.underlyings.map(u => liveKey(u)) : []),
    ...(Array.isArray(b.legs) ? b.legs.filter(l => l && l.underlying && l.expiry && l.strike && l.right)
      .map(l => liveKey(l.underlying, l.expiry, l.strike, l.right)) : []),
    ...(Array.isArray(b.keys) ? b.keys.map(String) : []),
  ].filter(k => parseLiveKey(k));
  const held = [], refused = [];
  for (const k of [...new Set(keys)]) (liveWant(k, 'ticket', ttl) === 'refused' ? refused : held).push(k);
  const snap = book.snapshot();
  const legs = Array.isArray(b.legs) ? b.legs.map(l => ({ key: liveKey(l.underlying, l.expiry, l.strike, l.right), qty: Number(l.qty) || 0 })) : [];
  res.json({ ok: true, held, refused, combo: legs.length ? comboQuote(legs, snap.quotes) : null,
    status: { ...snap.status }, note: refused.length ? `Data-line budget (${LIVE_MAX_LINES}) is full — ${refused.length} leg(s) not streamed.` : '' });
});

app.post('/api/live/unwatch', (req, res) => {
  const keys = Array.isArray(req.body && req.body.keys) ? req.body.keys.map(String) : [];
  for (const k of keys) liveRelease(k, 'ticket');
  res.json({ ok: true, lines: book.lines() });
});

// Group option legs by underlying+expiry into structures the engine can read.
// Infers a strategy shape and a net price (credit +, debit −) per contract.
// groupIntoStructures lives in ./structures.js (pure, tested).

// Disconnect
app.post('/api/disconnect', (req, res) => {
  if (ib) { ib.disconnect(); connected = false; }
  res.json({ ok: true });
});

app.listen(PORT, () => {
  console.log(`[BRIDGE] IB Bridge running on http://localhost:${PORT}`);
  console.log(`[BRIDGE] Target: ${TWS_HOST} ports ${candidatePorts().join('/')} (TWS/IB Gateway auto-detect)...`);
  connectTWS().catch(e => { lastConnectError = e.message; console.error('[BRIDGE] Initial connect failed:', e.message); scheduleReconnect(); });
});
