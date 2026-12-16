import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import multer from 'multer';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  ensureDatabase, verifyUser, publicAuthConfig,
  getConfig, updateConfig, getAccounts, saveAccounts, backfillAccountColumn, retagAccountsByDate, retagDecisionAccountsByDate,
  appendTrades, getTrades, clearTrades,
  writeTradeTracker, getTradeTracker, getStrategyHistory, appendTradeTrackerRow,
  updateTradeTrackerRow, deleteTradeTrackerRow,
  logDecision, getDecisions,
  getBattingAverage, updateBattingAverage,
  appendJournalEntry, getJournal,
  calculateStats,
  updateTrackerStrategy, updateTradesStrategy,
  closeTradeTicket, updateTradeNotes, updateTradeStatus, backfillDecisionVol, editDecision, editFill, deleteFill,
  getTradeLog, rebuildTradeLog, getOpenPositions, getCloses,
  getFills, getFillsForTicket, appendFill,
  uploadDocument, listDocuments, deleteDocument, getDocumentUrl,
  getClosesList, upsertShadow, listShadow, settleShadow, listHoldShadows
} from './db.js';
import { pnlFromFills, commissionRate } from '../client/src/utils/commission.js';
import { captureStats } from '../client/src/engine/capture.js';
import { parseCSV, processCSV } from './csvParser.js';
import { finnhubEarnings } from './earnings.js';
import { realisedItems, withLiveBankroll, stripLive } from './bankroll.js';
import { statusOf, archivedIds, openCounts, archiveBlocks } from './accountStatus.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const upload = multer({ storage: multer.memoryStorage() });
const PORT = process.env.PORT || 3001;

app.use(cors({
  origin: process.env.CLIENT_URL || 'http://localhost:5173',
  credentials: true
}));
app.use(express.json({ limit: '10mb' }));

// Serve static React build in production
app.use(express.static(path.join(__dirname, '../client/dist')));

// ================================================================
//  AUTH — Supabase Auth (email + password), single-user allowlist
//  (Sep 2026: replaces Google OAuth. Every /api route now requires a valid
//  Supabase session whose email is in options.allowed_users.)
// ================================================================

// Public: the client needs the project URL + publishable key to sign in.
// Both are designed to be public; access is enforced server-side and by RLS.
app.get('/auth/config', (req, res) => {
  res.json(publicAuthConfig());
});

async function requireAuth(req, res, next) {
  try {
    const h = req.headers.authorization || '';
    const token = h.startsWith('Bearer ') ? h.slice(7) : '';
    const email = await verifyUser(token);
    if (!email) return res.status(401).json({ error: 'Not authenticated' });
    req.userToken = token;
    req.userEmail = email;
    next();
  } catch (e) {
    res.status(500).json({ error: 'Auth check failed: ' + e.message });
  }
}

app.get('/auth/status', requireAuth, (req, res) => {
  res.json({ authenticated: true, email: req.userEmail });
});

// Startup: make sure the database is reachable and seeded, then rebuild the
// TradeLog projection once (it is rebuilt on every log and close, but a deploy
// that changed the projection would otherwise leave it stale).
(async () => {
  try {
    await ensureDatabase();
    console.log('[DB] Connected, options schema ready.');
    try {
      const n = await rebuildTradeLog();
      console.log('[TRADELOG] Startup: rebuilt', n, 'rows.');
    } catch (e) { console.log('[TRADELOG] Startup rebuild failed:', e.message); }
  } catch (e) {
    console.error('[DB] Startup check failed — is DATABASE_URL set correctly?', e.message);
  }
})();

// ================================================================
//  CONFIG
// ================================================================
app.get('/api/config', requireAuth, async (req, res) => {
  try {
    const config = await getConfig();
    res.json(config);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/config/:key', requireAuth, async (req, res) => {
  try {
    await updateConfig(req.params.key, req.body.value);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ================================================================
//  ACCOUNTS
// ================================================================

// One-time data repair: re-tag TradeTracker Account column by date.
// Defaults to the agreed rule: June 2026 -> PaperTrade, everything else -> TastyTrade.
// Use ?dryRun=true first to preview, then POST/GET without it to apply.
app.get('/api/accounts/retag-by-date', requireAuth, async (req, res) => {
  try {
    const dryRun = req.query.dryRun === 'true';
    const result = await retagAccountsByDate({
      monthAccountName: req.query.monthAccount || 'PaperTrade',
      defaultAccountName: req.query.defaultAccount || 'TastyTrade',
      year: Number(req.query.year) || 2026,
      month: Number(req.query.month) || 6,
      dryRun
    });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Companion: re-tag blank-account Decision tickets by date (same rule).
app.get('/api/accounts/retag-decisions-by-date', requireAuth, async (req, res) => {
  try {
    const result = await retagDecisionAccountsByDate({
      monthAccountName: req.query.monthAccount || 'PaperTrade',
      defaultAccountName: req.query.defaultAccount || 'TastyTrade',
      year: Number(req.query.year) || 2026,
      month: Number(req.query.month) || 6,
      onlyBlank: req.query.onlyBlank !== 'false',
      dryRun: req.query.dryRun === 'true'
    });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Diagnostic: list distinct Account values actually stored in the sheets vs the
// configured accounts, so account-filter mismatches are easy to spot.
app.get('/api/accounts/diagnostic', requireAuth, async (req, res) => {
  try {
    const accounts = await getAccounts();
    const trackerRows = await getTradeTracker();
    const decisionRows = await getDecisions();

    const tally = (rows, colIndex) => {
      const counts = {};
      rows.slice(1).forEach(row => {
        const raw = row[colIndex];
        const key = (raw === undefined || raw === null || raw === '')
          ? '(blank)'
          : JSON.stringify(raw); // JSON.stringify exposes hidden whitespace/casing
        counts[key] = (counts[key] || 0) + 1;
      });
      return counts;
    };

    // TradeTracker Account = column M (index 12). Decisions Account = col 27
    // (index 26 = AA), now defined in the header.
    res.json({
      configuredAccounts: accounts.map(a => ({ id: a.id, name: a.name })),
      trackerAccountValues: tally(trackerRows, 12),
      decisionAccountValues: tally(decisionRows, 26),
      decisionHeaderLength: (decisionRows[0] || []).length,
      note: 'Values are JSON-encoded so trailing spaces / case differences are visible. Both filters match configuredAccounts.id with strict equality (tracker col 12, decisions col 26).'
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Accounts with live bankrolls: starting bankroll + realised P&L since the account's
// start date (see bankroll.js). Every reader of a bankroll goes through this.
async function liveAccounts() {
  const [accounts, decRows, closeRows, trackerRows] = await Promise.all([getAccounts(), getDecisions(), getCloses(), getTradeTracker()]);
  return withLiveBankroll(accounts, realisedItems({ decRows, closeRows, trackerRows }));
}

app.get('/api/accounts', requireAuth, async (req, res) => {
  try {
    const accounts = await liveAccounts();
    res.json(accounts);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Open positions per account: Settings greys out "Archived" for an account with any.
async function accountOpenCounts() {
  const [positions, trackerRows] = await Promise.all([getOpenPositions(), getTradeTracker()]);
  return openCounts(positions, trackerRows);
}
app.get('/api/accounts/open-counts', requireAuth, async (req, res) => {
  try { res.json(await accountOpenCounts()); }
  catch (err) { res.status(500).json({ error: err.message }); }
});

app.put('/api/accounts', requireAuth, async (req, res) => {
  try {
    const next = stripLive(req.body.accounts);
    // An account with an open position cannot be archived (Dec 2026). Checked here as
    // well as in Settings, so no other caller can archive around it.
    const prev = await getAccounts();
    if (next.some(a => statusOf(a) === 'archived' && statusOf(prev.find(p => p.id === a.id)) !== 'archived')) {
      const blocks = archiveBlocks(prev, next, await accountOpenCounts());
      if (blocks.length) {
        return res.status(409).json({ error: blocks.map(b => `${b.name} has ${b.open} open position${b.open === 1 ? '' : 's'}: close ${b.open === 1 ? 'it' : 'them'} before archiving.`).join(' '), blocks });
      }
    }
    await saveAccounts(next);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/accounts/backfill', requireAuth, async (req, res) => {
  try {
    const accountId = req.body.accountId;
    if (!accountId) return res.status(400).json({ error: 'No accountId provided' });
    const updated = await backfillAccountColumn(accountId, req.body.force || false);
    res.json({ ok: true, updated });
  } catch (err) {
    console.error('Backfill error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ================================================================
//  CSV UPLOAD + PROCESSING
// ================================================================
app.post('/api/upload-csv', requireAuth, upload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
    const account = req.body?.account || '';

    const text = req.file.buffer.toString('utf-8');
    const rawRows = parseCSV(text);

    if (!rawRows.length) return res.status(400).json({ error: 'Empty or invalid CSV' });

    // Process into cleaned trades + trade tracker
    const { outputRows, trackerRows } = processCSV(rawRows);

    // Tag each tracker row with account
    const taggedRows = trackerRows.map(row => {
      const r = [...row];
      while (r.length < 13) r.push('');
      r[12] = account;
      return r;
    });

    // Write to Google Sheet
    await clearTrades();
    const tradesWritten = await appendTrades(outputRows);
    const trackerWritten = await writeTradeTracker(taggedRows);

    // Calculate and update stats
    const stats = calculateStats([['header'], ...trackerRows]);
    await updateBattingAverage(stats);

    // Journal no longer populated from CSV — all P&L data is derived from TradeTracker
    // Journal sheet is now only for user-written daily review notes

    res.json({
      ok: true,
      rawRows: rawRows.length,
      tradesWritten,
      trackerWritten,
      stats
    });
  } catch (err) {
    console.error('Upload error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ================================================================
//  CSV COMPARE — compare fresh TastyTrade CSV against TradeTracker
// ================================================================
app.post('/api/compare-csv', requireAuth, upload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
    const text = req.file.buffer.toString('utf-8');
    const rawRows = parseCSV(text);
    const { trackerRows } = processCSV(rawRows);

    // Get existing TradeTracker data
    const existing = await getTradeTracker();
    const headers = existing[0] || [];
    const existingTrades = existing.slice(1).map(row => {
      const obj = {};
      headers.forEach((h, i) => { obj[h] = row[i] || ''; });
      return obj;
    });

    // Compare: match CSV trades to existing by underlying + close date + strategy
    const csvTrades = trackerRows.map(row => ({
      orderId: row[0], entryDate: (row[1] || '').split('T')[0],
      expiryDate: (row[2] || '').split('T')[0], closeDate: (row[3] || '').split('T')[0],
      strategy: row[4], underlying: row[5], qty: parseInt(row[6]) || 0,
      netCredit: parseFloat(row[7]) || 0, totalPnl: parseFloat(row[8]) || 0,
      wl: row[9], status: row[11]
    }));

    const results = [];
    const matchedExisting = new Set();

    csvTrades.forEach(csv => {
      // Find best match in existing
      let bestMatch = null, bestScore = 0;
      existingTrades.forEach((ex, idx) => {
        if (matchedExisting.has(idx)) return;
        let score = 0;
        if (ex.Underlying === csv.underlying) score += 3;
        const exEntry = (ex['Entry Date'] || '').split('T')[0];
        const exClose = (ex['Close Date'] || '').split('T')[0];
        if (exEntry === csv.entryDate) score += 2;
        if (exClose === csv.closeDate) score += 2;
        if (ex['Strategy (OIC)'] === csv.strategy) score += 2;
        const exPnl = parseFloat(ex['Total P&L ($)']) || 0;
        if (Math.abs(exPnl - csv.totalPnl) < 1) score += 3;
        else if (Math.abs(exPnl - csv.totalPnl) < 10) score += 1;
        if (score >= 5 && score > bestScore) { bestMatch = { ...ex, _idx: idx }; bestScore = score; }
      });

      if (bestMatch) {
        matchedExisting.add(bestMatch._idx);
        const exPnl = parseFloat(bestMatch['Total P&L ($)']) || 0;
        const pnlDiff = csv.totalPnl - exPnl;
        const hasDiff = Math.abs(pnlDiff) >= 1 || bestMatch['Strategy (OIC)'] !== csv.strategy || bestMatch.Status !== csv.status;
        results.push({
          status: hasDiff ? 'mismatch' : 'match',
          csv, existing: bestMatch, pnlDiff: Math.round(pnlDiff * 100) / 100,
          diffs: hasDiff ? {
            pnl: Math.abs(pnlDiff) >= 1 ? { csv: csv.totalPnl, existing: exPnl } : null,
            strategy: bestMatch['Strategy (OIC)'] !== csv.strategy ? { csv: csv.strategy, existing: bestMatch['Strategy (OIC)'] } : null,
            status: bestMatch.Status !== csv.status ? { csv: csv.status, existing: bestMatch.Status } : null
          } : null
        });
      } else {
        results.push({ status: 'csv_only', csv, existing: null, pnlDiff: 0, diffs: null });
      }
    });

    // Find tracker-only trades (in existing but not in CSV)
    existingTrades.forEach((ex, idx) => {
      if (!matchedExisting.has(idx)) {
        results.push({
          status: 'tracker_only',
          csv: null,
          existing: ex,
          pnlDiff: 0, diffs: null
        });
      }
    });

    const summary = {
      total: results.length,
      matched: results.filter(r => r.status === 'match').length,
      mismatched: results.filter(r => r.status === 'mismatch').length,
      csvOnly: results.filter(r => r.status === 'csv_only').length,
      trackerOnly: results.filter(r => r.status === 'tracker_only').length,
      totalPnlDiff: Math.round(results.reduce((s, r) => s + (r.pnlDiff || 0), 0) * 100) / 100
    };

    res.json({ results, summary });
  } catch (err) {
    console.error('Compare error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ================================================================
//  TRADES
// ================================================================
app.get('/api/trades', requireAuth, async (req, res) => {
  try {
    const rows = await getTrades();
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ================================================================
//  TRADE TRACKER
// ================================================================
// Per-strategy realized expectancy (for EV measured-mode in the engines).
// Optional ?account=<id> to scope to one account.
app.get('/api/strategy-history', requireAuth, async (req, res) => {
  try {
    const account = req.query.account && req.query.account !== 'all' ? req.query.account : null;
    const history = await getStrategyHistory(account);
    res.json({ account: account || 'all', history });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/tracker', requireAuth, async (req, res) => {
  try {
    const rows = await getTradeTracker();
    // Parse into objects for frontend
    const headers = rows[0] || [];
    const data = rows.slice(1).map((row, idx) => {
      const obj = { _rowIndex: idx + 2 };
      headers.forEach((h, i) => { obj[h] = row[i] || ''; });
      return obj;
    });
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ================================================================
//  TRADE EDIT / DELETE
// ================================================================
app.put('/api/tracker/:rowIndex', requireAuth, async (req, res) => {
  try {
    const rowIndex = parseInt(req.params.rowIndex);
    if (isNaN(rowIndex) || rowIndex < 2) return res.status(400).json({ error: 'Invalid row index' });
    await updateTradeTrackerRow(rowIndex, req.body);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Close a trade in TradeTracker (full or partial)
app.put('/api/tracker/:rowIndex/close', requireAuth, async (req, res) => {
  try {
    const rowIndex = parseInt(req.params.rowIndex);
    if (isNaN(rowIndex) || rowIndex < 2) return res.status(400).json({ error: 'Invalid row index' });
    const { closeDate, closePnl, closePrice, notes, partial, partialQty } = req.body;

    const rows = await getTradeTracker();
    const headers = rows[0] || [];
    const row = rows[rowIndex - 1];
    if (!row) return res.status(404).json({ error: 'Row not found' });

    const cDate = closeDate || new Date().toISOString().split('T')[0];
    const pnl = parseFloat(closePnl) || 0;
    const isWin = pnl >= 0;

    if (partial && partialQty) {
      // Partial close: reduce qty, log partial P&L, keep status Open
      const origQty = parseInt(row[headers.indexOf('Qty')] || 1);
      const closeQty = parseInt(partialQty);
      const remainQty = Math.max(0, origQty - closeQty);
      const origPnl = parseFloat(row[headers.indexOf('Total P&L ($)')] || 0);

      // Update original row with remaining qty
      const updates = {};
      updates[headers.indexOf('Qty')] = remainQty;
      updates[headers.indexOf('Total P&L ($)')] = origPnl + pnl;
      if (remainQty <= 0) {
        updates[headers.indexOf('Status')] = 'Closed';
        updates[headers.indexOf('Close Date')] = cDate;
        updates[headers.indexOf('W / L')] = (origPnl + pnl) >= 0 ? 'Win' : 'Loss';
      }
      await updateTradeTrackerRow(rowIndex, updates);

      // Append a partial close record
      const partialRow = [
        `PARTIAL-${rowIndex}-${Date.now()}`,
        row[headers.indexOf('Entry Date')] || '',
        row[headers.indexOf('Expiry Date')] || '',
        cDate,
        row[headers.indexOf('Strategy (OIC)')] || '',
        row[headers.indexOf('Underlying')] || '',
        closeQty,
        closePrice || '',
        pnl,
        isWin ? 'Win' : 'Loss',
        '',
        'Closed',
        row[headers.indexOf('Account')] || ''
      ];
      await appendTradeTrackerRow(partialRow);

      res.json({ ok: true, action: 'partial', remaining: remainQty });
    } else {
      // Full close
      const updates = {};
      updates[headers.indexOf('Close Date')] = cDate;
      updates[headers.indexOf('Total P&L ($)')] = pnl;
      updates[headers.indexOf('W / L')] = isWin ? 'Win' : 'Loss';
      updates[headers.indexOf('Status')] = 'Closed';
      await updateTradeTrackerRow(rowIndex, updates);

      res.json({ ok: true, action: 'closed' });
    }
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/tracker/:rowIndex', requireAuth, async (req, res) => {
  try {
    const rowIndex = parseInt(req.params.rowIndex);
    if (isNaN(rowIndex) || rowIndex < 2) return res.status(400).json({ error: 'Invalid row index' });
    await deleteTradeTrackerRow(rowIndex);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ================================================================
//  STATS / BATTING AVERAGE
// ================================================================
// PaperTrade rows are excluded from aggregated "All accounts" stats so paper
// fills never distort real-money P&L. Mirrors client-side utils/stats.js.
const isPaperAccountId = id => String(id || '').toLowerCase().startsWith('papertrade');

app.get('/api/stats', requireAuth, async (req, res) => {
  try {
    const trackerRows = await getTradeTracker();
    const account = req.query.account;
    const headers = trackerRows[0] || [];
    let filtered;
    if (account && account !== 'all') {
      filtered = [headers, ...trackerRows.slice(1).filter(row => (row[12] || '') === account)];
    } else {
      const gone = archivedIds(await getAccounts());
      filtered = [headers, ...trackerRows.slice(1).filter(row => !isPaperAccountId(row[12]) && !gone.has(row[12]))];
    }
    const stats = calculateStats(filtered);
    const config = await getConfig();
    // If account selected, merge account-specific config (bankrolls live: starting
    // bankroll + realised P&L, Oct 2026)
    const accounts = await liveAccounts();
    const acct = accounts.find(a => a.id === account);
    if (acct) {
      // Single account selected: use its own bankroll + risk limits
      config.currentBankroll = Number(acct.bankroll) || 0;
      config.startingBankroll = Number(acct.startingBankroll) || 0;
      config.realisedPnl = acct.realisedPnl;
      config.bankrollSince = acct.bankrollSince;
      config.maxDailyLoss = acct.maxDailyLoss;
      config.maxOpenRisk = acct.maxOpenRisk;
      config.aggregated = false;
      config.activeAccount = acct.id;
    } else {
      // "All accounts" (or unknown): aggregate bankrolls across real-money
      // accounts. PaperTrade is excluded so it never inflates the totals.
      // Match by name OR id (ids look like 'papertrade-xxxx').
      const isPaper = (a) =>
        (a.name || '').toLowerCase() === 'papertrade' ||
        (a.id || '').toLowerCase().startsWith('papertrade');
      // Archived accounts are left out as well (Dec 2026); hidden ones count.
      const realAccounts = accounts.filter(a => !isPaper(a) && statusOf(a) !== 'archived');
      // Bankroll and limits come from the accounts only (Nov 2026): the old global
      // "Default Risk Configuration" is gone from Settings, so with no real-money
      // account the totals are 0 rather than whatever was last typed there.
      config.currentBankroll = realAccounts.reduce((s, a) => s + (Number(a.bankroll) || 0), 0);
      config.startingBankroll = realAccounts.reduce((s, a) => s + (Number(a.startingBankroll) || 0), 0);
      // Risk limits don't aggregate meaningfully; surface as combined dollar caps.
      config.maxDailyLoss = realAccounts.reduce((s, a) => s + (Number(a.maxDailyLoss) || 0), 0);
      config.maxOpenRisk = realAccounts.reduce((s, a) => s + (Number(a.maxOpenRisk) || 0), 0);
      config.noRealAccounts = realAccounts.length === 0;
      config.aggregated = true;
      config.activeAccount = 'all';
      config.aggregatedAccounts = realAccounts.map(a => a.id);
    }
    res.json({ stats, config });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ================================================================
//  DECISIONS
// ================================================================
app.post('/api/decisions', requireAuth, async (req, res) => {
  try {
    const row = await logDecision(req.body);
    // TradeLog is a materialised view; rebuilding it here is what stops the log
    // and the tickets from drifting. Best-effort — a failed projection must never
    // cost the user the trade they just logged.
    let logRows = null;
    try { logRows = await rebuildTradeLog(); } catch (e) { console.log('[TRADELOG]', e.message); }
    res.json({ ok: true, row, tradeLogRows: logRows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Trade log / sale log / open positions ────────────────────────────────
app.get('/api/tradelog', requireAuth, async (req, res) => {
  try {
    const rows = await getTradeLog();
    const headers = rows[0] || [];
    res.json(rows.slice(1).map(r => Object.fromEntries(headers.map((h, i) => [h, r[i] ?? '']))));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Capture tracker (Oct 2026): realised share of max profit (winners) and of max
// risk (losers), per engine and strategy, from closed TradeLog tickets. The
// engines blend their assumed capture fractions toward these as closes build up.
app.get('/api/capture-stats', requireAuth, async (req, res) => {
  try {
    const rows = await getTradeLog();
    const headers = rows[0] || [];
    const objs = rows.slice(1).map(r => Object.fromEntries(headers.map((h, i) => [h, r[i] ?? ''])));
    const account = req.query.account && req.query.account !== 'all' ? req.query.account : null;
    res.json({ account: account || 'all', stats: captureStats(objs, { account }) });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/tradelog/rebuild', requireAuth, async (req, res) => {
  try { res.json({ ok: true, rows: await rebuildTradeLog() }); }
  catch (err) { res.status(500).json({ error: err.message }); }
});

// The sale log: every tranche, newest first.
// ── Earnings dates (Oct 2026) ──
// From Finnhub when FINNHUB_KEY is set (see earnings.js); otherwise 501 and the
// client asks the bridge (Nasdaq) instead.
app.get('/api/earnings', requireAuth, async (req, res) => {
  try {
    const symbols = String(req.query.symbols || '').split(',').map(s => s.trim()).filter(Boolean);
    const iso = /^\d{4}-\d{2}-\d{2}$/;
    const from = iso.test(req.query.from || '') ? req.query.from : new Date().toISOString().slice(0, 10);
    const to = iso.test(req.query.to || '') ? req.query.to : from;
    if (!symbols.length) return res.status(400).json({ error: 'symbols required' });
    if (!process.env.FINNHUB_KEY) return res.status(501).json({ error: 'FINNHUB_KEY not set' });
    res.json({ ...(await finnhubEarnings(symbols, from, to)), from, to });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/closes', requireAuth, async (req, res) => {
  try {
    const rows = await getCloses();
    const headers = rows[0] || [];
    const out = rows.slice(1).map(r => Object.fromEntries(headers.map((h, i) => [h, r[i] ?? ''])));
    const acct = req.query.account;
    res.json((acct && acct !== 'all' ? out.filter(o => o.Account === acct) : out).reverse());
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── Entry fills ───────────────────────────────────────────────────────────
// The mirror of /api/closes. A logged trade used to be assumed filled; these are
// the pieces that actually came back, each carrying what was asked for alongside
// what was got. (Oct 2026.)
app.get('/api/fills', requireAuth, async (req, res) => {
  try {
    const rows = await getFills();
    const headers = rows[0] || [];
    const out = rows.slice(1).map(r => Object.fromEntries(headers.map((h, i) => [h, r[i] ?? ''])));
    const acct = req.query.account;
    const ticket = req.query.ticketRef;
    let list = acct && acct !== 'all' ? out.filter(o => o.Account === acct) : out;
    if (ticket) list = list.filter(o => String(o['Ticket Ref']) === String(ticket));
    res.json(list.reverse());
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Correct or remove an entry fill (Oct 2026); the trade log is rebuilt either way.
app.put('/api/fills/:fillId', requireAuth, async (req, res) => {
  try {
    const b = req.body || {};
    if (b.qtyFilled !== undefined && !(Number(b.qtyFilled) > 0)) return res.status(400).json({ error: 'Quantity must be more than zero' });
    if (b.fillPrice !== undefined && !isFinite(Number(b.fillPrice))) return res.status(400).json({ error: 'Price must be a number' });
    const r = await editFill(req.params.fillId, b);
    if (r.changed.length) { try { await rebuildTradeLog(); } catch (e) { console.log('[TRADELOG]', e.message); } }
    res.json({ ok: true, ...r });
  } catch (err) { res.status(500).json({ error: err.message }); }
});
app.delete('/api/fills/:fillId', requireAuth, async (req, res) => {
  try {
    const r = await deleteFill(req.params.fillId);
    try { await rebuildTradeLog(); } catch (e) { console.log('[TRADELOG]', e.message); }
    res.json({ ok: true, ...r });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Shadow verdicts (Oct 2026): every engine verdict, settled later against the close.
app.post('/api/shadow', requireAuth, async (req, res) => {
  try { res.json({ ok: true, ...(await upsertShadow(req.body || {})) }); }
  catch (err) { res.status(400).json({ error: err.message }); }
});
// An archived account is left out of All accounts here too (Dec 2026): the tracker, the
// engine history and the stats already drop it, and the verdict analytics were the last
// place it still counted. Asking for that account by name still returns its rows.
const archivedNow = async () => [...archivedIds(await getAccounts())];
app.get('/api/shadow', requireAuth, async (req, res) => {
  try { res.json(await listShadow({ account: req.query.account, unsettled: req.query.unsettled === '1', limit: req.query.limit, excludeAccounts: await archivedNow() })); }
  catch (err) { res.status(500).json({ error: err.message }); }
});
app.get('/api/hold-shadows', requireAuth, async (req, res) => {
  try { res.json(await listHoldShadows({ account: req.query.account, excludeAccounts: await archivedNow() })); }
  catch (err) { res.status(500).json({ error: err.message }); }
});
app.post('/api/shadow/settle', requireAuth, async (req, res) => {
  try { res.json({ ok: true, settled: await settleShadow((req.body || {}).items) }); }
  catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/fills', requireAuth, async (req, res) => {
  try {
    const b = req.body || {};
    if (!b.ticketRef) return res.status(400).json({ error: 'ticketRef required' });
    const qty = Number(b.qtyFilled);
    if (!(qty > 0)) return res.status(400).json({ error: 'qtyFilled must be greater than zero' });
    if (b.fillPrice == null || b.fillPrice === '' || !isFinite(Number(b.fillPrice))) {
      return res.status(400).json({ error: 'fillPrice required' });
    }
    // What is left to fill is derived here, not trusted from the client: the client
    // may be looking at a stale ticket, and a wrong remaining quantity would make
    // the position read as open when contracts are still resting.
    const prior = await getFillsForTicket(b.ticketRef);
    const already = prior.reduce((a, f) => a + (Number(f['Qty Filled']) || 0), 0);
    const ordered = Number(b.qtyOrdered) || 0;
    const remaining = ordered > 0 ? Math.max(0, ordered - already - qty) : '';

    const row = await appendFill({ ...b, qtyFilled: qty, qtyRemaining: remaining });
    let logRows = null;
    try { logRows = await rebuildTradeLog(); } catch (e) { console.log('[TRADELOG]', e.message); }
    res.json({ ok: true, row, priorFills: prior.length, qtyFilledTotal: already + qty,
      qtyRemaining: remaining, tradeLogRows: logRows });
  } catch (err) {
    // The reconcile button sends a fill id built from the TWS execution, so running
    // it twice over the same fills lands here rather than double-counting the entry.
    // A duplicate is a no-op the caller should be told about, not a failure.
    if (err.code === '23505' || /duplicate key|fills_fill_id_key/i.test(err.message)) {
      return res.status(409).json({ error: 'That fill is already recorded', duplicate: true });
    }
    res.status(500).json({ error: err.message });
  }
});

// Open and partially-closed positions with their tranches attached.
app.get('/api/positions/open', requireAuth, async (req, res) => {
  try {
    const all = await getOpenPositions();
    const acct = req.query.account;
    res.json(acct && acct !== 'all' ? all.filter(p => p.account === acct) : all);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/decisions', requireAuth, async (req, res) => {
  try {
    const rows = await getDecisions();
    const headers = rows[0] || [];
    const data = rows.slice(1).map((row, idx) => {
      const obj = { _rowIndex: idx + 2, _raw: row };
      headers.forEach((h, i) => { obj[h] = row[i] || ''; });
      return obj;
    });
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ================================================================
//  JOURNAL
// ================================================================
app.get('/api/journal', requireAuth, async (req, res) => {
  try {
    const rows = await getJournal();
    const headers = rows[0] || [];
    const data = rows.slice(1).map(row => {
      const obj = {};
      headers.forEach((h, i) => { obj[h] = row[i] || ''; });
      return obj;
    });
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/journal', requireAuth, async (req, res) => {
  try {
    await appendJournalEntry(req.body);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ================================================================
//  DECISION ↔ TRADE COMPARISON
//  Matches logged decision engine entries to actual tastytrade trades
//  by underlying + date (±1 day) + strategy similarity.
// ================================================================
app.get('/api/comparison', requireAuth, async (req, res) => {
  try {
    const [decisionRows, trackerRows] = await Promise.all([
      getDecisions(),
      getTradeTracker()
    ]);

    const decHeaders = decisionRows[0] || [];
    const decisions = decisionRows.slice(1).map(row => {
      const obj = {};
      decHeaders.forEach((h, i) => { obj[h] = row[i] || ''; });
      return obj;
    });

    const trkHeaders = trackerRows[0] || [];
    const trades = trackerRows.slice(1).map(row => {
      const obj = {};
      trkHeaders.forEach((h, i) => { obj[h] = row[i] || ''; });
      return obj;
    });

    // Normalise strategy names for fuzzy matching
    function normStrat(s) {
      return (s || '').toLowerCase()
        .replace(/iron condor.*normal/i, 'iron condor')
        .replace(/long.*condor.*reversed/i, 'long condor')
        .replace(/short iron condor/i, 'iron condor')
        .replace(/long iron condor/i, 'long condor')
        .replace(/short iron butterfly/i, 'iron butterfly')
        .replace(/long call butterfly/i, 'butterfly')
        .replace(/long put butterfly/i, 'butterfly')
        .replace(/short call butterfly/i, 'butterfly')
        .replace(/bull put spread/i, 'bull put')
        .replace(/bear call spread/i, 'bear call')
        .replace(/bull call spread/i, 'bull call')
        .replace(/bear put spread/i, 'bear put')
        .replace(/[^a-z ]/g, '').trim();
    }

    // Match each decision to the best trade
    const matches = decisions.map(dec => {
      const decDate = dec.Timestamp ? new Date(dec.Timestamp) : null;
      const decUnd = (dec.Underlying || '').toUpperCase();
      const decStrat = normStrat(dec.Strategy);
      // Extract the actual strategy name from the decision text (e.g. "SPX - Iron Condor - Normal - 2 contracts")
      const stratParts = (dec.Strategy || '').split(' - ').map(s => s.trim());
      const decStratClean = normStrat(stratParts.length > 1 ? stratParts.slice(1, -1).join(' ') : dec.Strategy);

      let bestMatch = null;
      let bestScore = 0;

      trades.forEach(trade => {
        const tradeDate = trade['Entry Date'] ? new Date(trade['Entry Date']) : null;
        const tradeUnd = (trade.Underlying || '').toUpperCase();
        const tradeStrat = normStrat(trade['Strategy (OIC)']);

        // Score the match
        let score = 0;

        // Underlying must match
        if (decUnd && tradeUnd && decUnd === tradeUnd) score += 40;
        else return;

        // Date within ±1 day
        if (decDate && tradeDate) {
          const dayDiff = Math.abs(decDate - tradeDate) / (1000 * 60 * 60 * 24);
          if (dayDiff < 1) score += 40;
          else if (dayDiff < 2) score += 25;
          else if (dayDiff < 3) score += 10;
          else return; // too far apart
        }

        // Strategy similarity
        if (decStratClean && tradeStrat) {
          if (decStratClean === tradeStrat) score += 20;
          else if (decStratClean.includes(tradeStrat) || tradeStrat.includes(decStratClean)) score += 12;
          else {
            // Check for partial word matches
            const decWords = decStratClean.split(' ');
            const tradeWords = tradeStrat.split(' ');
            const overlap = decWords.filter(w => tradeWords.includes(w)).length;
            score += overlap * 4;
          }
        }

        if (score > bestScore) {
          bestScore = score;
          bestMatch = trade;
        }
      });

      return {
        decision: {
          timestamp: dec.Timestamp,
          engine: dec.Engine,
          underlying: dec.Underlying,
          strategy: dec.Strategy,
          direction: dec.Direction,
          contracts: dec.Contracts,
          kellyDollar: dec['Kelly $'],
          popMargin: dec['POP Margin'],
          setupScore: dec['Setup Score'],
          setupGrade: dec['Setup Grade'],
          regime: dec.Regime,
          notes: dec.Notes,
          price: dec.Price,
          vix: dec.VIX
        },
        matchedTrade: bestMatch ? {
          entryDate: bestMatch['Entry Date'],
          underlying: bestMatch.Underlying,
          strategy: bestMatch['Strategy (OIC)'],
          qty: bestMatch.Qty,
          netCredit: parseFloat(bestMatch['Net Credit ($)']) || 0,
          totalPnl: parseFloat(bestMatch['Total P&L ($)']) || 0,
          wl: bestMatch['W / L'],
          status: bestMatch.Status
        } : null,
        matchScore: bestScore,
        matched: bestScore >= 60
      };
    });

    // Summary stats
    const matched = matches.filter(m => m.matched);
    const engineWins = matched.filter(m => m.decision.direction === 'Trade' && m.matchedTrade?.wl === 'Win').length;
    const engineTotal = matched.filter(m => m.decision.direction === 'Trade' && m.matchedTrade?.wl).length;
    const totalEngPnl = matched.reduce((s, m) => s + (m.matchedTrade?.totalPnl || 0), 0);

    res.json({
      matches,
      summary: {
        totalDecisions: decisions.length,
        totalMatched: matched.length,
        engineAccuracy: engineTotal > 0 ? Math.round(engineWins / engineTotal * 100) : 0,
        enginePnl: Math.round(totalEngPnl * 100) / 100
      }
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ================================================================
//  STRATEGY PERFORMANCE (computed from tracker)
// ================================================================
app.get('/api/performance', requireAuth, async (req, res) => {
  try {
    const rows = await getTradeTracker();
    const account = req.query.account;
    let data = rows.slice(1);
    if (account && account !== 'all') {
      data = data.filter(row => (row[12] || '') === account);
    } else {
      // Aggregate view: exclude PaperTrade (same rule as /api/stats)
      const gone = archivedIds(await getAccounts());
      data = data.filter(row => !isPaperAccountId(row[12]) && !gone.has(row[12]));
    }
    if (!data.length) return res.json({ byStrategy: {}, byUnderlying: {}, overall: {} });

    const byStrategy = {};
    const byUnderlying = {};

    data.forEach(row => {
      const strategy = row[4] || 'Unknown';
      const underlying = row[5] || 'Unknown';
      const pnl = parseFloat(row[8]) || 0;
      const wl = row[9];

      // By strategy
      if (!byStrategy[strategy]) byStrategy[strategy] = { trades: 0, wins: 0, losses: 0, pnl: 0 };
      if (wl) {
        byStrategy[strategy].trades++;
        if (wl === 'Win') byStrategy[strategy].wins++;
        if (wl === 'Loss') byStrategy[strategy].losses++;
        byStrategy[strategy].pnl += pnl;
      }

      // By underlying
      if (!byUnderlying[underlying]) byUnderlying[underlying] = { trades: 0, wins: 0, losses: 0, pnl: 0 };
      if (wl) {
        byUnderlying[underlying].trades++;
        if (wl === 'Win') byUnderlying[underlying].wins++;
        if (wl === 'Loss') byUnderlying[underlying].losses++;
        byUnderlying[underlying].pnl += pnl;
      }
    });

    // Calculate batting averages
    Object.values(byStrategy).forEach(s => {
      s.ba = s.trades > 0 ? Math.round(s.wins / s.trades * 1000) / 10 : 0;
      s.pnl = Math.round(s.pnl * 100) / 100;
    });
    Object.values(byUnderlying).forEach(u => {
      u.ba = u.trades > 0 ? Math.round(u.wins / u.trades * 1000) / 10 : 0;
      u.pnl = Math.round(u.pnl * 100) / 100;
    });

    // Overall KPIs now respect the same account filter/paper exclusion as the
    // breakdowns (previously computed from ALL rows regardless of account).
    const overall = calculateStats([rows[0] || [], ...data]);
    res.json({ byStrategy, byUnderlying, overall });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ================================================================
//  TRADE TICKET LIFECYCLE
// ================================================================
app.put('/api/decisions/:rowIndex/close', requireAuth, async (req, res) => {
  try {
    const rowIndex = parseInt(req.params.rowIndex);
    if (isNaN(rowIndex) || rowIndex < 2) return res.status(400).json({ error: 'Invalid row index' });
    const { closeDate, closePrice, actualPnl, grossPnl, netPnl, closeIV, closeVix, sessionHigh, sessionLow,
      closeUnderlyingPrice, closeVix1d, qtyClosed, fees, notes } = req.body;

    // 0. Check if already closed (prevent duplicate writes)
    const decRowsPre = await getDecisions();
    const headersPre = decRowsPre[0] || [];
    const statusIdx = headersPre.indexOf('Status');
    const existingRow = decRowsPre[rowIndex - 1];
    // Only a FULLY closed ticket is a duplicate. 'Partial' must fall through, or
    // the second tranche would be rejected as a double-write. (Sep 2026.)
    if (existingRow && statusIdx >= 0 && existingRow[statusIdx] === 'Closed') {
      return res.json({ ok: true, note: 'Already closed' });
    }

    // 1. Update the Decisions sheet. The account's commission rate prices any
    // commission the caller didn't send (Oct 2026).
    const acctId = req.body.account || (existingRow && existingRow[26]) || '';
    let commRate;
    try { commRate = commissionRate((await getAccounts()).find(a => a.id === acctId)); } catch (e) { commRate = undefined; }
    const closeResult = await closeTradeTicket(rowIndex, { closeDate, closePrice, actualPnl, grossPnl, netPnl,
      closeIV, closeVix, sessionHigh, sessionLow, closeUnderlyingPrice, closeVix1d,
      qtyClosed, fees, notes, commissionRate: commRate });

    // 2. Get the decision row to extract details for TradeTracker + Journal
    const decRows = await getDecisions();
    const headers = decRows[0] || [];
    const row = decRows[rowIndex - 1];
    const dec = {};
    if (row) headers.forEach((h, i) => { dec[h] = row[i] || ''; });

    // The tracker row carries this tranche NET of commission, like the CSV-imported
    // rows already are, so every P&L figure in the app is on one basis.
    const pnl = closeResult.tranche ? closeResult.tranche.net : (parseFloat(actualPnl) || 0);
    const isWin = pnl >= 0;
    const cDate = closeDate || new Date().toISOString().split('T')[0];
    const underlying = dec.Underlying || '';
    const strategy = dec.Strategy || '';
    // Extract strategy name from "SPX - Iron Condor - Normal - 1 contract"
    const stratParts = strategy.split(' - ');
    const stratName = stratParts.length > 2 ? stratParts.slice(1, -1).join(' - ') : strategy;
    const contracts = parseInt(dec.Contracts) || 1;

    // 3. Append to TradeTracker so it shows in Dashboard/Summary/Analytics
    const trackerRow = [
      `TICKET-${rowIndex}`,       // Order #
      dec.Timestamp ? dec.Timestamp.split('T')[0] : cDate, // Entry Date
      '',                          // Expiry Date
      cDate,                       // Close Date
      stratName,                   // Strategy (OIC)
      underlying,                  // Underlying
      contracts,                   // Qty
      '',                          // Net Credit ($)
      pnl,                         // Total P&L ($)
      isWin ? 'Win' : 'Loss',     // W / L
      '',                          // Cumul BA (%)
      'Closed',                    // Status
      req.body.account || ''       // Account
    ];
    await appendTradeTrackerRow(trackerRow);

    // Journal no longer populated from close ticket — P&L derived from TradeTracker

    console.log(`[CLOSE TICKET] rowIndex=${rowIndex}, statusAfterClose=${dec.Status}, rowLen=${row?.length}, headerLen=${headers.length}, statusIdx=${headers.indexOf('Status')}`);
    try { await rebuildTradeLog(); } catch (e) { console.log('[TRADELOG]', e.message); }
    res.json({ ok: true, ...closeResult,
      debug: { rowIndex, statusAfterClose: dec.Status, rowLen: row?.length, headerLen: headers.length } });
  } catch (err) {
    console.error('[CLOSE TICKET ERROR]', err);
    res.status(500).json({ error: err.message });
  }
});

// Vol-snapshot backfill for closes that happened without a capture window
// (reconcile "Accept & close"). Fill-only-blank — never overwrites.
app.put('/api/decisions/:rowIndex/vol', requireAuth, async (req, res) => {
  try {
    const rowIndex = parseInt(req.params.rowIndex);
    if (isNaN(rowIndex) || rowIndex < 2) return res.status(400).json({ error: 'Invalid row index' });
    const result = await backfillDecisionVol(rowIndex, req.body || {});
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/decisions/:rowIndex/notes', requireAuth, async (req, res) => {
  try {
    const rowIndex = parseInt(req.params.rowIndex);
    const { notes } = req.body;
    await updateTradeNotes(rowIndex, notes);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Correct a logged ticket (Oct 2026): contracts, strikes, entry price, limit, max
// risk/profit, strategy name. Changes are noted on the ticket; the trade log is
// rebuilt so the open-positions table shows the corrected numbers straight away.
app.put('/api/decisions/:rowIndex/edit', requireAuth, async (req, res) => {
  try {
    const rowIndex = parseInt(req.params.rowIndex);
    if (isNaN(rowIndex) || rowIndex < 2) return res.status(400).json({ error: 'Invalid row index' });
    const b = req.body || {};
    if (b.contracts !== undefined && !(Number(b.contracts) > 0)) return res.status(400).json({ error: 'Contracts must be more than zero' });
    for (const k of ['netCreditDebit', 'limitPrice', 'maxRisk', 'maxProfit']) {
      if (b[k] !== undefined && b[k] !== '' && !isFinite(Number(b[k]))) return res.status(400).json({ error: `${k} must be a number` });
    }
    const result = await editDecision(rowIndex, b);
    let logRows = null;
    if (result.changed.length) { try { logRows = await rebuildTradeLog(); } catch (e) { console.log('[TRADELOG]', e.message); } }
    res.json({ ok: true, ...result, tradeLogRows: logRows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/decisions/:rowIndex/status', requireAuth, async (req, res) => {
  try {
    const rowIndex = parseInt(req.params.rowIndex);
    const { status } = req.body;
    await updateTradeStatus(rowIndex, status);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ================================================================
//  UNKNOWN TRADE CATEGORISATION
//  Returns trades with empty or unclassified strategies for manual review.
//  Allows updating strategy via PUT.
// ================================================================
app.get('/api/uncategorised', requireAuth, async (req, res) => {
  try {
    const rows = await getTradeTracker();
    const headers = rows[0] || [];
    const data = rows.slice(1).map((row, idx) => {
      const obj = { _rowIndex: idx + 2 }; // 1-based sheet row (header=1, data starts at 2)
      headers.forEach((h, i) => { obj[h] = row[i] || ''; });
      return obj;
    });
    // Filter to uncategorised: empty strategy, or generic single-leg names
    const uncategorised = data.filter(t => {
      const strat = (t['Strategy (OIC)'] || '').trim();
      return !strat ||
        strat === 'Long Call' || strat === 'Long Put' ||
        strat === 'Naked Call' || strat === 'Naked Put' ||
        strat === 'Short Stock' || strat === 'Long Stock';
    });
    res.json(uncategorised);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/categorise/:rowIndex', requireAuth, async (req, res) => {
  try {
    const rowIndex = parseInt(req.params.rowIndex);
    const { strategy, orderId } = req.body;
    if (!strategy || !rowIndex) return res.status(400).json({ error: 'Missing strategy or rowIndex' });

    // Update TradeTracker sheet
    await updateTrackerStrategy(rowIndex, strategy);

    // Also update matching rows in raw Trades sheet
    let tradesUpdated = 0;
    if (orderId) {
      tradesUpdated = await updateTradesStrategy(orderId, strategy);
    }

    res.json({ ok: true, tradesUpdated });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ================================================================
//  DOCUMENTS
// ================================================================
app.post('/api/documents', requireAuth, upload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
    const meta = {
      type: req.body.type || 'other',
      tradeDate: req.body.tradeDate || '',
      underlying: req.body.underlying || '',
      notes: req.body.notes || '',
      uploadedAt: new Date().toISOString()
    };
    const result = await uploadDocument(req.file.buffer, req.file.originalname, req.file.mimetype, meta, req.userToken);
    res.json({ ok: true, file: result });
  } catch (err) {
    console.error('Document upload error:', err);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/documents', requireAuth, async (req, res) => {
  try {
    const docs = await listDocuments();
    res.json(docs);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/documents/:fileId', requireAuth, async (req, res) => {
  try {
    await deleteDocument(req.params.fileId, req.userToken);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/documents/:fileId/url', requireAuth, async (req, res) => {
  try {
    const urls = await getDocumentUrl(req.params.fileId, req.userToken);
    res.json(urls);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ================================================================
//  SPA FALLBACK
// ================================================================
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, '../client/dist/index.html'));
});

// Every close tranche with its net P&L and commission — the tax report's source
// for commissions on engine tickets. (Oct 2026.)
app.get('/api/closes', requireAuth, async (req, res) => {
  try { res.json(await getClosesList()); }
  catch (err) { res.status(500).json({ error: err.message }); }
});

// ================================================================
//  AUTO-RECONCILE — Match TWS fills to open tickets
// ================================================================
app.post('/api/reconcile', requireAuth, async (req, res) => {
  try {
    const { fills } = req.body; // TWS fills passed from client
    if (!fills || !fills.length) return res.json({ matches: [], unmatched: [] });

    // Get open decisions and open tracker trades
    const decRows = await getDecisions();
    const decHeaders = decRows[0] || [];
    const decisions = decRows.slice(1).map((row, idx) => {
      const obj = { _rowIndex: idx + 2, _raw: row, _type: 'decision' };
      decHeaders.forEach((h, i) => { obj[h] = row[i] || ''; });
      return obj;
    }).filter(d => d.Status !== 'Closed');

    const trkRows = await getTradeTracker();
    const trkHeaders = trkRows[0] || [];
    const trades = trkRows.slice(1).map((row, idx) => {
      const obj = { _rowIndex: idx + 2, _raw: row, _type: 'tracker' };
      trkHeaders.forEach((h, i) => { obj[h] = row[i] || ''; });
      return obj;
    }).filter(t => t.Status === 'Open');

    // Group fills by symbol
    const fillsBySymbol = {};
    fills.forEach(f => {
      const sym = (f.symbol || '').toUpperCase();
      if (!fillsBySymbol[sym]) fillsBySymbol[sym] = [];
      fillsBySymbol[sym].push(f);
    });

    // SPX/SPY equivalence
    if (fillsBySymbol['SPY']) {
      if (!fillsBySymbol['SPX']) fillsBySymbol['SPX'] = [];
      // SPY fills could match SPX trades (different contracts but same direction)
    }

    const matches = [];
    const matchedFillIds = new Set();
    const matchedTicketIds = new Set();

    // Try to match each open ticket to fills
    const allOpen = [...decisions, ...trades];
    for (const ticket of allOpen) {
      const sym = (ticket.Underlying || '').toUpperCase();
      const ticketFills = fillsBySymbol[sym] || [];
      if (ticketFills.length === 0) continue;

      // Parse strikes from ticket
      const strikesStr = ticket['Wing Strikes'] || '';
      const ticketStrikes = strikesStr.split(/[\/|,\s]+/).map(Number).filter(n => n > 0);

      // Match fills by strike overlap
      let matchedLegs = [];
      let totalPnl = 0;
      let totalComm = 0;
      let matchQty = 0;

      for (const fill of ticketFills) {
        if (matchedFillIds.has(fill.execId)) continue;

        // Match by strike if available
        const fillStrike = fill.strike || 0;
        const strikeMatch = ticketStrikes.length === 0 || fillStrike === 0 || ticketStrikes.includes(fillStrike);

        if (strikeMatch && fill.symbol.toUpperCase() === sym) {
          matchedLegs.push(fill);
          matchedFillIds.add(fill.execId);
          if (fill.realizedPnl && fill.realizedPnl < 1e300) totalPnl += fill.realizedPnl;
          totalComm += fill.commission || 0;
          matchQty += fill.qty || 0;
        }
      }

      if (matchedLegs.length > 0) {
        matchedTicketIds.add(ticket._rowIndex + ticket._type);
        // Gross from prices when the fills open and close every contract; else
        // IBKR's realised P&L, which is already after commission. The old sum took
        // commission off realised P&L a second time. (Oct 2026.)
        const split = pnlFromFills(matchedLegs)
          || { gross: totalPnl, commission: totalComm, net: totalPnl, basis: 'ib-realised' };
        matches.push({
          ticket: {
            type: ticket._type,
            rowIndex: ticket._rowIndex,
            underlying: sym,
            strategy: ticket.Strategy || ticket['Strategy (OIC)'] || '',
            strikes: strikesStr,
            qty: parseInt(ticket.Qty || ticket.Contracts || 1),
            entryDate: ticket['Entry Date'] || ticket.Timestamp?.split('T')[0] || ''
          },
          fills: matchedLegs,
          totalPnl: split.net,
          grossPnl: split.gross,
          totalComm: split.commission,
          pnlBasis: split.basis,
          fillCount: matchedLegs.length,
          matchQty
        });
      }
    }

    // Unmatched fills
    const unmatched = fills.filter(f => !matchedFillIds.has(f.execId));

    res.json({ matches, unmatched, matchCount: matches.length, unmatchedCount: unmatched.length });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.listen(PORT, () => {
  console.log(`Shadowbook server running on port ${PORT}`);
});
