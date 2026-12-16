import React, { useState, useEffect, useRef } from 'react';
import { Upload, Filter, ChevronDown, ChevronUp, RefreshCw, AlertTriangle, Check, Edit3, Trash2, Save, X, DollarSign } from 'lucide-react';
import { api } from '../utils/api';
import OpenPositions from '../components/OpenPositions';
import CloseTradeModal from '../components/CloseTradeModal';
import ErrorBanner from '../components/ErrorBanner';
import { fmt$, fmtDate, pnlColor, filterByAccount } from '../utils/format';
import { statusOf, isArchivedId, pickableAccounts, archivedAccounts } from '../utils/accountStatus';
import { storyTrades, fillTicketRows } from '../utils/tradeStory';
import { EquityRiver, ConfidenceScatter, TradeCards, StoryCard, ViewTabs } from '../components/StoryViews';

const VIEW_KEY = 'ot_trades_view';
const loadView = () => { try { return localStorage.getItem(VIEW_KEY) === 'table' ? 'table' : 'story'; } catch { return 'story'; } };

// Stable identity for a tracker row — survives filter changes (array indexes
// don't). Sheet _rowIndex is unique per row; fall back to a composite string.
function rowKey(t) {
  return t._rowIndex != null
    ? `r${t._rowIndex}`
    : [t['Order #'], t['Entry Date'], t.Underlying, t['Strategy (OIC)'], t.Account].join('|');
}

// --- Filter / sort persistence ---
const FILTER_KEY = 'ot_trades_filters';
const FILTER_DEFAULTS = { status: 'All', ticker: '', strategy: 'All', from: '', to: '', sortBy: 'entry', sortDir: 'desc' };

function loadFilters() {
  try {
    return { ...FILTER_DEFAULTS, ...(JSON.parse(localStorage.getItem(FILTER_KEY)) || {}) };
  } catch {
    return { ...FILTER_DEFAULTS };
  }
}

// --- Account dot colors (stable hash of id across a theme-ish palette) ---
const ACCT_COLORS = ['var(--c-58a6ff)', 'var(--c-3fb950)', 'var(--c-d29922)', 'var(--c-bc8cff)', 'var(--c-39c5cf)', 'var(--c-ff7b72)', 'var(--c-7ee787)', 'var(--c-f778ba)'];
function acctColor(id) {
  const s = String(id || '');
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return ACCT_COLORS[h % ACCT_COLORS.length];
}
function acctName(id, accounts) {
  return (accounts || []).find(a => a.id === id)?.name || id || '';
}

// --- Derived columns ---
// 'Net Credit ($)' is already total dollars (displayed directly via fmt$), so ROC = P&L / |Net Credit ($)|.
function rocPct(t) {
  const credit = parseFloat(t['Net Credit ($)']);
  const pnl = parseFloat(t['Total P&L ($)']);
  if (!credit || isNaN(pnl)) return null;
  return (pnl / Math.abs(credit)) * 100;
}
function daysHeld(t) {
  const entry = t['Entry Date'] ? new Date(t['Entry Date']) : null;
  if (!entry || isNaN(entry)) return null;
  const end = t.Status === 'Open' ? new Date() : (t['Close Date'] ? new Date(t['Close Date']) : null);
  if (!end || isNaN(end)) return null;
  return Math.max(0, Math.round((end - entry) / 86400000));
}

// --- Sorting ---
const STRING_SORTS = ['ticker', 'strategy', 'status', 'account'];
function sortValue(t, key, accounts) {
  switch (key) {
    case 'entry': return t['Entry Date'] ? new Date(t['Entry Date']).getTime() : -Infinity;
    case 'ticker': return (t.Underlying || '').toLowerCase();
    case 'strategy': return (t['Strategy (OIC)'] || '').toLowerCase();
    case 'qty': return parseFloat(t.Qty) || 0;
    case 'dte': return t['Expiry Date'] ? new Date(t['Expiry Date']).getTime() : -Infinity;
    case 'credit': return parseFloat(t['Net Credit ($)']) || 0;
    case 'pnl': return parseFloat(t['Total P&L ($)']) || 0;
    case 'roc': { const r = rocPct(t); return r == null ? -Infinity : r; }
    case 'held': { const d = daysHeld(t); return d == null ? -Infinity : d; }
    case 'status': return (t.Status || '').toLowerCase();
    case 'account': return acctName(t.Account, accounts).toLowerCase();
    default: return 0;
  }
}

function Th({ label, col, sortBy, sortDir, onSort, align = 'left', title }) {
  const alignCls = align === 'right' ? 'text-right' : align === 'center' ? 'text-center' : 'text-left';
  return (
    <th className={`${alignCls} py-3 px-4 cursor-pointer select-none hover:text-text transition-colors`}
      onClick={() => onSort(col)} title={title}>
      {label}{sortBy === col && <span className="ml-1 text-accent">{sortDir === 'asc' ? '▲' : '▼'}</span>}
    </th>
  );
}

export default function Trades({ authenticated, account, accounts }) {
  const [tracker, setTracker] = useState([]);
  const [rawTrades, setRawTrades] = useState([]);
  const [filter, setFilter] = useState(() => loadFilters().status);
  const [tickerFilter, setTickerFilter] = useState(() => loadFilters().ticker);
  const [strategyFilter, setStrategyFilter] = useState(() => loadFilters().strategy);
  const [dateFrom, setDateFrom] = useState(() => loadFilters().from);
  const [dateTo, setDateTo] = useState(() => loadFilters().to);
  const [sortBy, setSortBy] = useState(() => loadFilters().sortBy);
  const [sortDir, setSortDir] = useState(() => loadFilters().sortDir);
  const [showAll, setShowAll] = useState(false);
  const [hlRow, setHlRow] = useState(-1);
  const [expandedRow, setExpandedRow] = useState(null);
  const [uploading, setUploading] = useState(false);
  const [uploadResult, setUploadResult] = useState(null);
  const [uploadAccount, setUploadAccount] = useState(account || '');
  // Archived accounts' trades stay out of the list until this is on (Dec 2026).
  const [showArchived, setShowArchived] = useState(false);
  const archived = archivedAccounts(accounts);
  const pickable = pickableAccounts(accounts);
  const [view, setViewState] = useState(loadView);
  const setView = v => { setViewState(v); try { localStorage.setItem(VIEW_KEY, v); } catch { /* ignore */ } };
  const [tradeLog, setTradeLog] = useState([]);
  const [decisions, setDecisions] = useState([]);
  const [closes, setCloses] = useState([]);

  // Sync upload account with sidebar selection
  useEffect(() => {
    if (account && account !== 'all') setUploadAccount(account);
  }, [account]);
  // Uploads only go to an account that can be picked.
  useEffect(() => {
    if (pickable.length && !pickable.some(a => a.id === uploadAccount)) setUploadAccount(pickable[0].id);
  }, [pickable.map(a => a.id).join(','), uploadAccount]); // eslint-disable-line react-hooks/exhaustive-deps
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [uncategorised, setUncategorised] = useState([]);
  const [showReview, setShowReview] = useState(false);
  const [savingRow, setSavingRow] = useState(null);
  const [closingTrade, setClosingTrade] = useState(null);
  const [editingRow, setEditingRow] = useState(null);
  const [editForm, setEditForm] = useState({});
  const [deleting, setDeleting] = useState(null);
  const [saving, setSaving] = useState(false);
  const [comparing, setComparing] = useState(false);
  const [compareResult, setCompareResult] = useState(null);
  const [compareFilter, setCompareFilter] = useState('all');
  const compareRef = useRef();
  const fileRef = useRef();
  const visibleRef = useRef([]);
  const hlRef = useRef(-1);

  useEffect(() => {
    if (!authenticated) { setLoading(false); return; }
    loadData();
  }, [authenticated]);

  // Persist filter + sort state
  useEffect(() => {
    try {
      localStorage.setItem(FILTER_KEY, JSON.stringify({
        status: filter, ticker: tickerFilter, strategy: strategyFilter,
        from: dateFrom, to: dateTo, sortBy, sortDir
      }));
    } catch { /* ignore */ }
  }, [filter, tickerFilter, strategyFilter, dateFrom, dateTo, sortBy, sortDir]);

  // Keyboard nav: j/k moves highlight, Enter toggles expansion
  useEffect(() => {
    function onKey(e) {
      const el = e.target;
      if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable)) return;
      if (e.key === 'j' || e.key === 'k') {
        e.preventDefault();
        const max = visibleRef.current.length - 1;
        if (max < 0) return;
        setHlRow(i => Math.min(max, Math.max(0, i + (e.key === 'j' ? 1 : -1))));
      } else if (e.key === 'Enter') {
        const t = visibleRef.current[hlRef.current];
        if (t) {
          e.preventDefault();
          const k = rowKey(t);
          setExpandedRow(prev => (prev === k ? null : k));
        }
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  async function loadData() {
    setLoading(true);
    setError(null);
    try {
      let [t, r, u, tl, d, cl] = await Promise.all([
        api.getTracker(),
        api.getTrades().catch(() => []),
        api.getUncategorised().catch(() => []),
        Promise.resolve().then(() => api.getTradeLog()).catch(() => []),
        Promise.resolve().then(() => api.getDecisions()).catch(() => []),
        Promise.resolve().then(() => api.getCloses()).catch(() => []),
      ]);
      const log = Array.isArray(tl) ? tl : [];
      setTradeLog(log);
      setDecisions(Array.isArray(d) && d.length && d[0]._rowIndex !== undefined ? d : []);
      setCloses(Array.isArray(cl) ? cl : []);
      // Engine closes land here as TICKET-<n> rows with no credit or expiry: fill both
      // from the ticket so Credit, ROC and DTE read.
      t = fillTicketRows(t, log);
      setTracker(t);
      setRawTrades(r);
      setUncategorised(u);
    } catch (e) {
      console.error(e);
      setError(e.message || 'Failed to load trades');
    }
    setLoading(false);
  }

  async function handleUpload(e) {
    const file = e.target.files?.[0];
    if (!file) return;
    setUploading(true);
    setUploadResult(null);
    try {
      const result = await api.uploadCSV(file, uploadAccount);
      setUploadResult(result);
      await loadData();
    } catch (err) {
      setUploadResult({ error: err.message });
    }
    setUploading(false);
    if (fileRef.current) fileRef.current.value = '';
  }

  // With "Show archived" on, archived accounts read as live ones for this page only.
  const viewAccounts = showArchived ? (accounts || []).map(a => (statusOf(a) === 'archived' ? { ...a, status: 'active' } : a)) : accounts;
  const story = storyTrades(tradeLog, account, viewAccounts);
  const storyTotal = story.reduce((a, t) => a + t.pnl, 0);
  const filters = ['All', 'Open', 'Closed', 'Expired', 'Assigned', 'Cash Settled'];
  const accountFiltered = filterByAccount(tracker, account).filter(t => showArchived || !isArchivedId(t.Account || '', accounts));
  const strategies = [...new Set(accountFiltered.map(t => t['Strategy (OIC)']).filter(Boolean))].sort();
  const filtered = accountFiltered.filter(t => {
    if (filter !== 'All' && t.Status !== filter) return false;
    if (tickerFilter && !t.Underlying?.toLowerCase().includes(tickerFilter.toLowerCase())) return false;
    if (strategyFilter !== 'All' && t['Strategy (OIC)'] !== strategyFilter) return false;
    if (dateFrom || dateTo) {
      const ed = t['Entry Date'] ? new Date(t['Entry Date']) : null;
      if (dateFrom && (!ed || isNaN(ed) || ed < new Date(dateFrom))) return false;
      if (dateTo && (!ed || isNaN(ed) || ed > new Date(dateTo + 'T23:59:59'))) return false;
    }
    return true;
  });
  const filteredPnl = filtered.reduce((s, t) => s + (parseFloat(t['Total P&L ($)']) || 0), 0);
  const sorted = [...filtered].sort((a, b) => {
    const va = sortValue(a, sortBy, accounts);
    const vb = sortValue(b, sortBy, accounts);
    const cmp = typeof va === 'string' ? va.localeCompare(vb) : va - vb;
    return sortDir === 'asc' ? cmp : -cmp;
  });
  const visible = showAll ? sorted : sorted.slice(0, 100);
  visibleRef.current = visible;
  hlRef.current = hlRow;

  function handleSort(col) {
    if (sortBy === col) {
      setSortDir(d => (d === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortBy(col);
      setSortDir(STRING_SORTS.includes(col) ? 'asc' : 'desc');
    }
  }

  function resetFilters() {
    setFilter(FILTER_DEFAULTS.status);
    setTickerFilter(FILTER_DEFAULTS.ticker);
    setStrategyFilter(FILTER_DEFAULTS.strategy);
    setDateFrom(FILTER_DEFAULTS.from);
    setDateTo(FILTER_DEFAULTS.to);
    setSortBy(FILTER_DEFAULTS.sortBy);
    setSortDir(FILTER_DEFAULTS.sortDir);
  }

  // Get legs for a specific trade (matching by Order #)
  function getLegsForTrade(trade) {
    const oids = (trade['Order #'] || '').split(',').map(s => s.trim());
    return rawTrades.filter(row => {
      const rowOid = row[1]; // Order # column
      return oids.some(oid => rowOid && rowOid.includes(oid));
    });
  }

  if (!authenticated) {
    return (
      <div className="fade-in">
        <h2 className="page-title font-display text-2xl font-bold mb-2">Trades</h2>
        <p className="text-text-muted">Connect Google to view and upload trades.</p>
      </div>
    );
  }

  const header = (
      <div className="flex items-center justify-between mb-6">
        <div>
          <h2 className="page-title font-display text-2xl font-bold">Trades</h2>
          <p className="text-text-muted text-sm mt-0.5">{view === 'story' ? `${story.length} closed engine tickets` : `${filtered.length} positions tracked`}</p>
        </div>
        <div className="flex items-center gap-3">
          <button onClick={loadData} className="flex items-center gap-2 px-3 py-2 text-sm border border-bg-border rounded-lg hover:bg-bg-hover transition-colors">
            <RefreshCw size={14} />
            Refresh
          </button>
          {pickable.length > 0 && (
            <select value={uploadAccount} onChange={e => setUploadAccount(e.target.value)}
              className="px-2 py-2 bg-[var(--c-0d1117)] border border-[var(--c-30363d)] rounded-lg text-xs text-white outline-none"
              title="Account for uploaded trades">
              {pickable.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
            </select>
          )}
          <label className="flex items-center gap-2 px-4 py-2 bg-accent hover:bg-accent-hover text-white text-sm font-medium rounded-lg cursor-pointer transition-colors">
            <Upload size={14} />
            {uploading ? 'Uploading...' : 'Upload CSV'}
            <input ref={fileRef} type="file" accept=".csv" onChange={handleUpload} className="hidden" disabled={uploading} />
          </label>
          <label className="flex items-center gap-2 px-3 py-2 text-sm border border-bg-border rounded-lg hover:bg-bg-hover cursor-pointer transition-colors text-text-muted">
            {comparing ? 'Comparing...' : 'Compare CSV'}
            <input ref={compareRef} type="file" accept=".csv" className="hidden" disabled={comparing}
              onChange={async (e) => {
                const file = e.target.files?.[0];
                if (!file) return;
                setComparing(true);
                try {
                  const result = await api.compareCSV(file);
                  setCompareResult(result);
                } catch (err) { setCompareResult({ error: err.message }); }
                setComparing(false);
                if (compareRef.current) compareRef.current.value = '';
              }} />
          </label>
        </div>
      </div>
  );
  const tabs = <ViewTabs value={view} onChange={setView} options={[['story', 'Story'], ['table', 'Table']]} testid="trades-view" />;

  if (view === 'story') {
    return (
      <div className="fade-in">
        {header}
        {tabs}
        {error && <ErrorBanner message={error} onRetry={loadData} />}
        {loading ? <div className="text-text-muted text-sm py-8 text-center">Loading trades...</div> : (
          <div className="space-y-4" data-testid="trades-story">
            <StoryCard eyebrow="The equity line" title="Every trade on one line"
              sub="Running P&L. Each dot is a trade, sized by the risk it carried; red is a loss. Hover for the ticket."
              right={<div className="text-right shrink-0"><div className="story-big num">{story.length ? (storyTotal >= 0 ? '+' : '−') + '$' + Math.abs(Math.round(storyTotal)).toLocaleString('en-US') : '—'}</div><div className="text-[12.5px] text-text-muted">{story.length ? `${story.length} tickets since ${fmtDate(story[0].closeDate)}` : ''}</div></div>}>
              <EquityRiver trades={story} />
            </StoryCard>
            <div className="grid gap-4 lg:grid-cols-2">
              <StoryCard eyebrow="Process vs outcome" title="Did good tickets make money?"
                sub="Engine confidence at entry against the result in R (P&L ÷ max risk).">
                <ConfidenceScatter trades={story} />
              </StoryCard>
              <StoryCard eyebrow="Trade cards" title="Recent trades"
                sub="Shape, result, R, the engine's score at entry, and the roll story where there is one.">
                <TradeCards trades={story} decisions={decisions} closes={closes} limit={6} />
              </StoryCard>
            </div>
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="fade-in">
      {header}
      {tabs}

      {/* What is still at risk, and where a part-closed position stands. The
          tracker table below is positions as BOOKED; this is positions as they
          are right now. (Sep 2026.) */}
      <div className="mb-4">
        <OpenPositions authenticated={authenticated} account={account} />
      </div>

      {error && <ErrorBanner message={error} onRetry={loadData} />}

      {/* Upload result */}
      {uploadResult && (
        <div className={`card mb-4 text-sm ${uploadResult.error ? 'border-red' : 'border-green'}`}>
          {uploadResult.error
            ? <span className="text-red">{uploadResult.error}</span>
            : <span className="text-green">Uploaded: {uploadResult.rawRows} rows parsed, {uploadResult.trackerWritten} positions tracked. BA: {uploadResult.stats?.battingAvg}%</span>
          }
        </div>
      )}

      {/* CSV Compare Results */}
      {compareResult && !compareResult.error && (
        <div className="card mb-4 fade-in">
          <div className="flex items-center justify-between mb-3">
            <h3 className="text-sm font-medium text-text flex items-center gap-2">
              CSV Comparison Results
            </h3>
            <button onClick={() => setCompareResult(null)} className="text-text-faint hover:text-text"><X size={14} /></button>
          </div>
          {/* Summary KPIs */}
          <div className="grid grid-cols-5 gap-2 mb-3">
            <div className="text-center p-2 rounded-lg border border-bg-border">
              <div className="text-lg font-bold mono text-text">{compareResult.summary.total}</div>
              <div className="text-[12px] text-text-faint">Total</div>
            </div>
            <div className="text-center p-2 rounded-lg border border-green/30 bg-green/5">
              <div className="text-lg font-bold mono text-green">{compareResult.summary.matched}</div>
              <div className="text-[12px] text-text-faint">Matched</div>
            </div>
            <div className="text-center p-2 rounded-lg border border-amber/30 bg-amber/5">
              <div className="text-lg font-bold mono text-amber">{compareResult.summary.mismatched}</div>
              <div className="text-[12px] text-text-faint">Mismatched</div>
            </div>
            <div className="text-center p-2 rounded-lg border border-accent/30 bg-accent/5">
              <div className="text-lg font-bold mono text-accent">{compareResult.summary.csvOnly}</div>
              <div className="text-[12px] text-text-faint">CSV only</div>
            </div>
            <div className="text-center p-2 rounded-lg border border-red/30 bg-red/5">
              <div className="text-lg font-bold mono text-red">{compareResult.summary.trackerOnly}</div>
              <div className="text-[12px] text-text-faint">Tracker only</div>
            </div>
          </div>
          {compareResult.summary.totalPnlDiff !== 0 && (
            <div className="text-xs text-text-muted mb-3">Total P&L difference: <span className="mono font-bold" style={{ color: pnlColor(compareResult.summary.totalPnlDiff) }}>{fmt$(compareResult.summary.totalPnlDiff)}</span></div>
          )}
          {/* Filter */}
          <div className="flex gap-1.5 mb-3">
            {[['all','All'],['mismatch','Mismatched'],['csv_only','CSV only'],['tracker_only','Tracker only'],['match','Matched']].map(([v,l]) => (
              <button key={v} onClick={() => setCompareFilter(v)}
                className={`px-2.5 py-1 text-[12px] rounded-lg border transition-colors ${compareFilter === v ? 'border-accent bg-accent/10 text-accent' : 'border-bg-border text-text-faint hover:bg-bg-hover'}`}>{l}</button>
            ))}
          </div>
          {/* Results table */}
          <div className="max-h-80 overflow-y-auto">
            <table className="w-full text-xs">
              <thead className="sticky top-0 bg-bg-card">
                <tr className="text-text-faint text-[11px] uppercase tracking-wider">
                  <th className="text-left py-1.5 pr-2">Status</th>
                  <th className="text-left py-1.5 pr-2">Date</th>
                  <th className="text-left py-1.5 pr-2">Ticker</th>
                  <th className="text-left py-1.5 pr-2">Strategy</th>
                  <th className="text-right py-1.5 pr-2">CSV P&L</th>
                  <th className="text-right py-1.5 pr-2">Tracker P&L</th>
                  <th className="text-right py-1.5">Diff</th>
                </tr>
              </thead>
              <tbody>
                {compareResult.results
                  .filter(r => compareFilter === 'all' || r.status === compareFilter)
                  .map((r, i) => {
                    const badgeCls = r.status === 'match' ? 'badge-green' : r.status === 'mismatch' ? 'badge-amber' : r.status === 'csv_only' ? 'badge-blue' : 'badge-red';
                    const csv = r.csv;
                    const ex = r.existing;
                    return (
                      <tr key={i} className="border-b border-bg-border last:border-0">
                        <td className="py-1.5 pr-2"><span className={`badge text-[11px] ${badgeCls}`}>{r.status.replace('_', ' ')}</span></td>
                        <td className="py-1.5 pr-2 mono text-text-muted">{csv?.entryDate || (ex?.['Entry Date'] || '').split('T')[0]}</td>
                        <td className="py-1.5 pr-2 font-medium">{csv?.underlying || ex?.Underlying}</td>
                        <td className="py-1.5 pr-2 text-text-muted">{r.diffs?.strategy ? <><span className="text-amber">{r.diffs.strategy.csv}</span> / <span className="text-text-faint">{r.diffs.strategy.existing}</span></> : (csv?.strategy || ex?.['Strategy (OIC)'])}</td>
                        <td className="py-1.5 pr-2 text-right mono" style={{ color: csv ? pnlColor(csv.totalPnl) : 'var(--c-8b949e)' }}>{csv ? fmt$(csv.totalPnl) : '--'}</td>
                        <td className="py-1.5 pr-2 text-right mono" style={{ color: ex ? pnlColor(parseFloat(ex['Total P&L ($)']) || 0) : 'var(--c-8b949e)' }}>{ex ? fmt$(parseFloat(ex['Total P&L ($)']) || 0) : '--'}</td>
                        <td className="py-1.5 text-right mono font-medium" style={{ color: Math.abs(r.pnlDiff) >= 1 ? pnlColor(r.pnlDiff) : 'var(--c-8b949e)' }}>{Math.abs(r.pnlDiff) >= 1 ? fmt$(r.pnlDiff) : '—'}</td>
                      </tr>
                    );
                  })}
              </tbody>
            </table>
          </div>
        </div>
      )}
      {compareResult?.error && (
        <div className="card mb-4 text-sm border-red"><span className="text-red">{compareResult.error}</span></div>
      )}

      {/* Uncategorised trades review */}
      {uncategorised.length > 0 && (
        <div className="mb-4">
          <button onClick={() => setShowReview(!showReview)}
            className={`flex items-center gap-2 px-3 py-2 text-sm border rounded-lg transition-colors ${
              showReview ? 'border-amber bg-amber-bg text-amber' : 'border-amber/50 text-amber hover:bg-amber-bg'
            }`}>
            <AlertTriangle size={14} />
            {uncategorised.length} uncategorised trade{uncategorised.length !== 1 ? 's' : ''} — click to review
          </button>
        </div>
      )}

      {showReview && uncategorised.length > 0 && (
        <div className="card mb-4 fade-in" style={{ maxHeight: '400px', overflowY: 'auto' }}>
          <div className="flex items-center justify-between mb-3">
            <div>
              <h3 className="text-sm font-medium text-text">Manual Strategy Assignment</h3>
              <p className="text-xs text-text-muted mt-0.5">These trades couldn't be auto-classified. Select the correct strategy.</p>
            </div>
          </div>
          <table className="w-full text-sm">
            <thead>
              <tr className="text-text-faint text-[12px] uppercase tracking-wider">
                <th className="text-left py-2 px-2">Date</th>
                <th className="text-left py-2 px-2">Ticker</th>
                <th className="text-left py-2 px-2">Current</th>
                <th className="text-right py-2 px-2">P&L</th>
                <th className="text-left py-2 px-2">Assign strategy</th>
                <th className="text-center py-2 px-2">Save</th>
              </tr>
            </thead>
            <tbody>
              {uncategorised.map((t, i) => {
                const pnl = parseFloat(t['Total P&L ($)']) || 0;
                return (
                  <tr key={i} className="table-row">
                    <td className="py-2 px-2 text-text-muted mono text-xs">{fmtDate(t['Entry Date'])}</td>
                    <td className="py-2 px-2 font-medium">{t.Underlying}</td>
                    <td className="py-2 px-2 text-text-faint text-xs">{t['Strategy (OIC)'] || '(none)'}</td>
                    <td className="py-2 px-2 text-right mono" style={{ color: pnlColor(pnl) }}>{fmt$(pnl)}</td>
                    <td className="py-2 px-2">
                      <select
                        id={`strat-${i}`}
                        defaultValue=""
                        className="w-full px-2 py-1 bg-bg border border-bg-border rounded text-xs text-text outline-none focus:border-accent"
                      >
                        <option value="">Select...</option>
                        <optgroup label="Credit strategies">
                          <option value="Short Iron Condor">Iron Condor (Short)</option>
                          <option value="Short Iron Butterfly">Iron Butterfly (Short)</option>
                          <option value="Bull Put Spread">Bull Put Spread</option>
                          <option value="Bear Call Spread">Bear Call Spread</option>
                          <option value="Short Strangle">Short Strangle</option>
                          <option value="Short Straddle">Short Straddle</option>
                          <option value="Covered Call">Covered Call</option>
                          <option value="Cash-Secured Put">Cash-Secured Put</option>
                          <option value="Naked Put">Naked Put</option>
                          <option value="Naked Call">Naked Call</option>
                        </optgroup>
                        <optgroup label="Debit strategies">
                          <option value="Long Call Butterfly">Long Call Butterfly</option>
                          <option value="Long Put Butterfly">Long Put Butterfly</option>
                          <option value="Long Iron Condor">Long Condor</option>
                          <option value="Bull Call Spread">Bull Call Spread</option>
                          <option value="Bear Put Spread">Bear Put Spread</option>
                          <option value="Long Straddle">Long Straddle</option>
                          <option value="Long Strangle">Long Strangle</option>
                          <option value="Long Call">Long Call</option>
                          <option value="Long Put">Long Put</option>
                        </optgroup>
                        <optgroup label="Other">
                          <option value="Collar">Collar</option>
                          <option value="Protective Put">Protective Put</option>
                          <option value="Long Call Calendar Spread">Call Calendar</option>
                          <option value="Long Put Calendar Spread">Put Calendar</option>
                          <option value="Long Ratio Call Spread">Ratio Call Spread</option>
                          <option value="Long Ratio Put Spread">Ratio Put Spread</option>
                        </optgroup>
                      </select>
                    </td>
                    <td className="py-2 px-2 text-center">
                      <button
                        disabled={savingRow === i}
                        onClick={async () => {
                          const sel = document.getElementById(`strat-${i}`);
                          const strategy = sel?.value;
                          if (!strategy) return;
                          setSavingRow(i);
                          try {
                            await api.categoriseTrade(t._rowIndex, strategy, t['Order #']);
                            // Remove from list
                            setUncategorised(prev => prev.filter((_, idx) => idx !== i));
                            // Refresh tracker
                            const updated = await api.getTracker();
                            setTracker(updated);
                          } catch (e) { console.error(e); }
                          setSavingRow(null);
                        }}
                        className="p-1 rounded hover:bg-bg-hover transition-colors text-green disabled:opacity-50"
                      >
                        {savingRow === i ? '...' : <Check size={14} />}
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {/* Filters */}
      <div className="flex items-center gap-3 mb-4 flex-wrap">
        <div className="flex border border-bg-border rounded-lg overflow-hidden">
          {filters.map(f => (
            <button key={f} onClick={() => setFilter(f)}
              className={`px-3 py-1.5 text-xs font-medium transition-colors ${filter === f ? 'bg-accent text-white' : 'text-text-muted hover:text-text hover:bg-bg-hover'}`}>
              {f}
            </button>
          ))}
        </div>
        <div className="relative">
          <Filter size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-text-faint" />
          <input
            type="text" placeholder="Filter ticker..."
            value={tickerFilter} onChange={e => setTickerFilter(e.target.value)}
            className="pl-8 pr-3 py-1.5 text-sm bg-bg border border-bg-border rounded-lg text-text placeholder-text-faint focus:border-accent outline-none"
          />
        </div>
        <select value={strategyFilter} onChange={e => setStrategyFilter(e.target.value)}
          className="px-2 py-1.5 text-xs bg-bg border border-bg-border rounded-lg text-text focus:border-accent outline-none"
          title="Filter by strategy">
          <option value="All">All strategies</option>
          {strategies.map(s => <option key={s} value={s}>{s}</option>)}
        </select>
        <div className="flex items-center gap-1.5 text-xs text-text-faint">
          <span>From</span>
          <input type="date" value={dateFrom} onChange={e => setDateFrom(e.target.value)}
            className="px-2 py-1.5 text-xs mono bg-bg border border-bg-border rounded-lg text-text focus:border-accent outline-none" />
          <span>To</span>
          <input type="date" value={dateTo} onChange={e => setDateTo(e.target.value)}
            className="px-2 py-1.5 text-xs mono bg-bg border border-bg-border rounded-lg text-text focus:border-accent outline-none" />
        </div>
        <button onClick={resetFilters}
          className="px-2.5 py-1.5 text-xs text-text-faint hover:text-text border border-bg-border rounded-lg hover:bg-bg-hover transition-colors">
          Reset
        </button>
        {archived.length > 0 && (
          <label className="flex items-center gap-2 text-xs text-text-muted cursor-pointer select-none ml-auto" data-testid="show-archived"
            title={`Archived: ${archived.map(a => a.name).join(', ')}. Their trades are kept but left out of this list and of All accounts totals.`}>
            <input type="checkbox" role="switch" checked={showArchived} onChange={e => setShowArchived(e.target.checked)} />
            Show archived ({archived.length})
          </label>
        )}
      </div>

      {/* Trade Table */}
      {loading ? (
        <div className="text-text-muted text-sm py-8 text-center">Loading trades...</div>
      ) : filtered.length > 0 ? (
        <div className="card p-0 overflow-hidden">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-text-faint text-[12.5px] uppercase tracking-wider bg-bg">
                <th className="text-left py-3 px-4"></th>
                <Th label="Date" col="entry" sortBy={sortBy} sortDir={sortDir} onSort={handleSort} />
                <Th label="Ticker" col="ticker" sortBy={sortBy} sortDir={sortDir} onSort={handleSort} />
                <Th label="Strategy" col="strategy" sortBy={sortBy} sortDir={sortDir} onSort={handleSort} />
                <Th label="Qty" col="qty" align="center" sortBy={sortBy} sortDir={sortDir} onSort={handleSort} />
                <Th label="Credit" col="credit" align="right" sortBy={sortBy} sortDir={sortDir} onSort={handleSort} />
                <Th label="P&L" col="pnl" align="right" sortBy={sortBy} sortDir={sortDir} onSort={handleSort} />
                <Th label="ROC %" col="roc" align="right" title="ROC % = Total P&L ($) ÷ |Net Credit ($)|" sortBy={sortBy} sortDir={sortDir} onSort={handleSort} />
                <th className="text-center py-3 px-4">W/L</th>
                <Th label="Status" col="status" sortBy={sortBy} sortDir={sortDir} onSort={handleSort} />
                <Th label="DTE" col="dte" sortBy={sortBy} sortDir={sortDir} onSort={handleSort} />
                <Th label="Days" col="held" align="center" title="Days held: Close Date − Entry Date (open trades: days since entry)" sortBy={sortBy} sortDir={sortDir} onSort={handleSort} />
                <Th label="Account" col="account" sortBy={sortBy} sortDir={sortDir} onSort={handleSort} />
              </tr>
            </thead>
            <tbody>
              {visible.map((t, i) => {
                const key = rowKey(t);
                const pnl = parseFloat(t['Total P&L ($)']) || 0;
                const credit = parseFloat(t['Net Credit ($)']) || 0;
                const isOpen = t.Status === 'Open';
                const expanded = expandedRow === key;
                const dte = t['Expiry Date'] ? Math.ceil((new Date(t['Expiry Date']) - new Date()) / (1000 * 60 * 60 * 24)) : '';
                const roc = rocPct(t);
                const held = daysHeld(t);

                return (
                  <React.Fragment key={key}>
                    <tr className={`table-row cursor-pointer ${hlRow === i ? 'bg-bg-hover' : ''}`} onClick={() => setExpandedRow(expanded ? null : key)}>
                      <td className="py-2.5 px-4 text-text-faint">
                        {expanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
                      </td>
                      <td className="py-2.5 px-4 text-text-muted mono text-xs">{fmtDate(t['Entry Date'])}</td>
                      <td className="py-2.5 px-4 font-medium">{t.Underlying}</td>
                      <td className="py-2.5 px-4 text-text-muted">{t['Strategy (OIC)']}</td>
                      <td className="py-2.5 px-4 text-center mono">{t.Qty}</td>
                      <td className="py-2.5 px-4 text-right mono" style={{ color: pnlColor(credit) }}>{fmt$(credit)}</td>
                      <td className="py-2.5 px-4 text-right mono font-medium" style={{ color: pnlColor(pnl) }}>{fmt$(pnl)}</td>
                      <td className="py-2.5 px-4 text-right mono text-xs" style={{ color: roc != null ? pnlColor(roc) : undefined }}>
                        {roc != null ? `${roc.toFixed(1)}%` : ''}
                      </td>
                      <td className="py-2.5 px-4 text-center">
                        {t['W / L'] && <span className={`badge ${t['W / L'] === 'Win' ? 'badge-green' : 'badge-red'}`}>{t['W / L']}</span>}
                      </td>
                      <td className="py-2.5 px-4">
                        <div className="flex items-center gap-2">
                          {/* Status is state, not result: green/red belong to the W/L column. A closed
                              loser showed a green "Closed". (Oct 2026.) */}
                          <span className={`badge ${isOpen ? 'badge-blue' : t.Status === 'Assigned' ? 'badge-amber' : ''}`} style={!isOpen && t.Status !== 'Assigned' ? { color: 'var(--c-8b949e)', border: '1px solid var(--c-30363d)' } : undefined}>
                            {t.Status}
                          </span>
                          {isOpen && (
                            <button onClick={(e) => { e.stopPropagation(); setClosingTrade(t); }}
                              className="text-[12px] px-2 py-0.5 border border-[var(--c-238636)] rounded text-[var(--c-3fb950)] hover:bg-[var(--c-0d2818)]">
                              Close
                            </button>
                          )}
                        </div>
                      </td>
                      <td className="py-2.5 px-4 mono text-xs text-text-muted">
                        {isOpen && dte ? <span className={dte <= 3 ? 'text-red' : dte <= 7 ? 'text-amber' : ''}>{dte}d</span> : ''}
                      </td>
                      <td className="py-2.5 px-4 text-center mono text-xs text-text-muted">{held != null ? `${held}d` : ''}</td>
                      <td className="py-2.5 px-4 text-xs text-text-muted whitespace-nowrap">
                        {t.Account ? (
                          <span className="inline-flex items-center gap-1.5">
                            <span className="w-2 h-2 rounded-full inline-block shrink-0" style={{ background: acctColor(t.Account) }} />
                            {acctName(t.Account, accounts)}
                          </span>
                        ) : ''}
                      </td>
                    </tr>
                    {/* Expanded trade ticket */}
                    {expanded && (
                      <tr>
                        <td colSpan="13" className="bg-bg p-4">
                          {deleting === key ? (
                            <div className="fade-in text-center py-4">
                              <p className="text-sm text-text mb-2">Delete this trade?</p>
                              <p className="text-xs text-text-muted mb-3">{t.Underlying} — {t['Strategy (OIC)']} — {fmt$(parseFloat(t['Total P&L ($)']) || 0)}</p>
                              <div className="flex gap-2 justify-center">
                                <button onClick={() => setDeleting(null)}
                                  className="px-4 py-1.5 text-xs border border-bg-border rounded-lg hover:bg-bg-hover text-text-muted">Cancel</button>
                                <button onClick={async () => {
                                  setSaving(true);
                                  try {
                                    await api.deleteTrade(t._rowIndex);
                                    setDeleting(null);
                                    setExpandedRow(null);
                                    await loadData();
                                  } catch (e) { console.error(e); }
                                  setSaving(false);
                                }} disabled={saving}
                                  className="px-4 py-1.5 text-xs bg-red-dim hover:bg-red text-white rounded-lg disabled:opacity-50">
                                  {saving ? 'Deleting...' : 'Confirm delete'}
                                </button>
                              </div>
                            </div>
                          ) : (
                            <TradeTicket trade={t} legs={getLegsForTrade(t)} tradeIdx={key} accounts={accounts}
                              editingRow={editingRow} editForm={editForm} setEditForm={setEditForm} saving={saving}
                              onEdit={(action, idx) => {
                                if (action === null) { setEditingRow(null); return; }
                                if (action === 'save') {
                                  (async () => {
                                    setSaving(true);
                                    try {
                                      await api.updateTrade(t._rowIndex, editForm);
                                      setEditingRow(null);
                                      await loadData();
                                    } catch (e) { console.error(e); }
                                    setSaving(false);
                                  })();
                                  return;
                                }
                                // Start editing
                                setEditForm({
                                  underlying: action.Underlying || '',
                                  strategy: action['Strategy (OIC)'] || '',
                                  entryDate: (action['Entry Date'] || '').split('T')[0],
                                  closeDate: (action['Close Date'] || '').split('T')[0],
                                  expiryDate: (action['Expiry Date'] || '').split('T')[0],
                                  totalPnl: action['Total P&L ($)'] || '',
                                  netCredit: action['Net Credit ($)'] || '',
                                  qty: action.Qty || '',
                                  status: action.Status || 'Open',
                                  account: action.Account || ''
                                });
                                setEditingRow(idx);
                              }}
                              onDelete={(trade, idx) => setDeleting(idx)}
                            />
                          )}
                        </td>
                      </tr>
                    )}
                  </React.Fragment>
                );
              })}
            </tbody>
            <tfoot>
              <tr className="border-t border-bg-border bg-bg">
                <td className="py-2.5 px-4 text-xs text-text-muted" colSpan={6}>
                  Subtotal — {filtered.length} position{filtered.length !== 1 ? 's' : ''} (filtered)
                </td>
                <td className="py-2.5 px-4 text-right mono font-bold" style={{ color: pnlColor(filteredPnl) }}>{fmt$(filteredPnl)}</td>
                <td colSpan={6}></td>
              </tr>
            </tfoot>
          </table>
          {!showAll && sorted.length > 100 && (
            <div className="text-center py-3 border-t border-bg-border">
              <button onClick={() => setShowAll(true)}
                className="px-4 py-1.5 text-xs border border-bg-border rounded-lg hover:bg-bg-hover text-text-muted transition-colors">
                Show all {sorted.length}
              </button>
            </div>
          )}
        </div>
      ) : accountFiltered.length > 0 ? (
        <div className="card text-center py-12">
          <p className="text-text-faint">No trades match the current filters</p>
        </div>
      ) : (
        <div className="card text-center py-12">
          <p className="text-text-faint mb-4">No trades to show</p>
          <p className="text-text-muted text-sm">Upload a CSV to import trades to this account</p>
        </div>
      )}
      {closingTrade && (
        <CloseTradeModal
          trade={closingTrade}
          type="tracker"
          onClose={() => setClosingTrade(null)}
          onClosed={() => { setClosingTrade(null); loadData(); }}
        />
      )}
    </div>
  );
}

function TradeTicket({ trade, legs, onEdit, onDelete, editingRow, editForm, setEditForm, saving, tradeIdx, accounts }) {
  const pnl = parseFloat(trade['Total P&L ($)']) || 0;
  const isEditing = editingRow === tradeIdx;

  return (
    <div className="fade-in">
      {!isEditing ? (
        <div className="grid grid-cols-2 gap-4">
          <div>
            <h4 className="text-xs text-text-faint uppercase tracking-wider mb-2">Trade Details</h4>
            <div className="grid grid-cols-2 gap-y-1.5 text-sm">
              <span className="text-text-muted">Entry</span><span className="mono">{fmtDate(trade['Entry Date'])}</span>
              <span className="text-text-muted">Expiry</span><span className="mono">{fmtDate(trade['Expiry Date'])}</span>
              <span className="text-text-muted">Close</span><span className="mono">{fmtDate(trade['Close Date'])}</span>
              <span className="text-text-muted">Strategy</span><span>{trade['Strategy (OIC)']}</span>
              <span className="text-text-muted">Underlying</span><span className="font-medium">{trade.Underlying}</span>
              <span className="text-text-muted">Status</span><span>{trade.Status}</span>
              <span className="text-text-muted">Net credit</span><span className="mono" style={{ color: pnlColor(parseFloat(trade['Net Credit ($)'])) }}>{fmt$(parseFloat(trade['Net Credit ($)']))}</span>
              <span className="text-text-muted">Total P&L</span><span className="mono font-bold text-base" style={{ color: pnlColor(pnl) }}>{fmt$(pnl)}</span>
            </div>
            <div className="flex gap-2 mt-3">
              <button onClick={() => onEdit(trade, tradeIdx)}
                className="flex items-center gap-1.5 px-3 py-1.5 text-xs border border-bg-border rounded-lg hover:bg-bg-hover text-text-muted transition-colors">
                <Edit3 size={12} /> Edit
              </button>
              <button onClick={() => onDelete(trade, tradeIdx)}
                className="flex items-center gap-1.5 px-3 py-1.5 text-xs border border-red/30 rounded-lg hover:bg-red/10 text-red transition-colors">
                <Trash2 size={12} /> Delete
              </button>
            </div>
          </div>
          <div>
            <h4 className="text-xs text-text-faint uppercase tracking-wider mb-2">Individual Legs</h4>
            {legs.length > 0 ? (
              <div className="space-y-1">
                {legs.map((leg, i) => (
                  <div key={i} className="flex items-center gap-3 text-xs py-1 border-b border-bg-border last:border-0">
                    <span className="text-text-faint w-16">{(leg[0] || '').split(' ')[0]}</span>
                    <span className="text-text-muted flex-1">{leg[5]}</span>
                    <span className="mono" style={{ color: pnlColor(parseFloat(leg[14])) }}>{fmt$(parseFloat(leg[14]))}</span>
                  </div>
                ))}
              </div>
            ) : (
              <p className="text-text-faint text-xs">No leg detail available</p>
            )}
          </div>
        </div>
      ) : (
        <div className="fade-in">
          <h4 className="text-xs text-text-faint uppercase tracking-wider mb-3">Edit Trade</h4>
          <div className="grid grid-cols-4 gap-3">
            <EditField label="Underlying" value={editForm.underlying} onChange={v => setEditForm(f => ({ ...f, underlying: v }))} />
            <EditField label="Strategy" value={editForm.strategy} onChange={v => setEditForm(f => ({ ...f, strategy: v }))} />
            <EditField label="Entry Date" value={editForm.entryDate} onChange={v => setEditForm(f => ({ ...f, entryDate: v }))} type="date" />
            <EditField label="Close Date" value={editForm.closeDate} onChange={v => setEditForm(f => ({ ...f, closeDate: v }))} type="date" />
            <EditField label="Expiry Date" value={editForm.expiryDate} onChange={v => setEditForm(f => ({ ...f, expiryDate: v }))} type="date" />
            <EditField label="Total P&L ($)" value={editForm.totalPnl} onChange={v => setEditForm(f => ({ ...f, totalPnl: v }))} type="number" />
            <EditField label="Net Credit ($)" value={editForm.netCredit} onChange={v => setEditForm(f => ({ ...f, netCredit: v }))} type="number" />
            <EditField label="Qty" value={editForm.qty} onChange={v => setEditForm(f => ({ ...f, qty: v }))} type="number" />
            <div>
              <label className="text-[12px] text-text-muted block mb-1">Status</label>
              <select value={editForm.status} onChange={e => setEditForm(f => ({ ...f, status: e.target.value }))}
                className="w-full px-2 py-1.5 bg-bg border border-bg-border rounded text-xs text-text outline-none focus:border-accent">
                <option value="Open">Open</option>
                <option value="Closed">Closed</option>
                <option value="Expired">Expired</option>
                <option value="Assigned">Assigned</option>
              </select>
            </div>
            <div>
              <label className="text-[12px] text-text-muted block mb-1">Account</label>
              <select value={editForm.account || ''} onChange={e => setEditForm(f => ({ ...f, account: e.target.value }))}
                className="w-full px-2 py-1.5 bg-bg border border-bg-border rounded text-xs text-text outline-none focus:border-accent">
                <option value="">No account</option>
                {(accounts || []).filter(a => statusOf(a) === 'active' || a.id === editForm.account).map(a => <option key={a.id} value={a.id}>{a.name}{statusOf(a) === 'active' ? '' : ` (${statusOf(a)})`}</option>)}
              </select>
            </div>
          </div>
          <div className="flex gap-2 mt-3">
            <button onClick={() => onEdit(null, null)} disabled={saving}
              className="flex items-center gap-1.5 px-3 py-1.5 text-xs border border-bg-border rounded-lg hover:bg-bg-hover text-text-muted transition-colors">
              <X size={12} /> Cancel
            </button>
            <button onClick={() => onEdit('save', tradeIdx)} disabled={saving}
              className="flex items-center gap-1.5 px-3 py-1.5 text-xs bg-accent hover:bg-accent-hover text-white rounded-lg transition-colors disabled:opacity-50">
              <Save size={12} /> {saving ? 'Saving...' : 'Save changes'}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function EditField({ label, value, onChange, type = 'text' }) {
  return (
    <div>
      <label className="text-[12px] text-text-muted block mb-1">{label}</label>
      <input type={type} step={type === 'number' ? '0.01' : undefined} value={value || ''}
        onChange={e => onChange(e.target.value)}
        className="w-full px-2 py-1.5 bg-bg border border-bg-border rounded text-xs text-text mono outline-none focus:border-accent" />
    </div>
  );
}
