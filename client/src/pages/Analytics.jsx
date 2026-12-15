import React, { useState, useEffect, useMemo } from 'react';
import { BarChart, Bar, LineChart, Line, XAxis, YAxis, Tooltip, ResponsiveContainer, Cell, ReferenceLine, ScatterChart, Scatter, ZAxis } from 'recharts';
import { TrendingUp, Calendar, Clock, Layers, Activity } from 'lucide-react';
import { api } from '../utils/api';
import { fmt$, pnlColor, localISODate } from '../utils/format';
import { filterTracker, mergeClosedTrades, rowWl, BA_GREEN, BA_RED } from '../utils/stats';
import ErrorBanner from '../components/ErrorBanner';
import { blendCapture, CAPTURE_K } from '../engine/capture';
import { assumedCapture0 } from '../engine/calc0dte';
import { assumedCapture45 } from '../engine/calc45dte';
import { EXIT_RULES } from '../engine/data';
import { shadowSummary } from '../engine/shadow';
import { calibrate, headlines, DIMENSIONS, MIN_N, SOLID_N } from '../engine/calibration';
import { suggestions as suggestFrom, SUGGEST_N } from '../engine/suggest';
import { gridTable, exitTable, REGIMES, EXIT_LABEL, EXITS } from '../engine/learn';
import { settleShadows } from '../utils/shadowSettle';
import { fillQualitySummary } from '../engine/fills';
import { storyTrades, normStrategy, verdictTrades, verdictConf } from '../utils/tradeStory';
import { StoryCard, EdgeBars, CalibrationBars, RHistogram, StructureGrid } from '../components/StoryViews';
import AutotrackCard from '../components/AutotrackCard';
import HoldShadowCard from '../components/HoldShadowCard';
import HonestyPanel from '../components/HonestyPanel';
import { takeAnalyticsSection } from '../utils/analyticsJump';
import { CONFIG_KEY as DECISIONS_KEY, WAIT_DAYS, WAIT_MORE, keyOf, parseDecisions, decide, placeSuggestions } from '../utils/suggestionDecisions';

export default function Analytics({ authenticated, account, accounts = [] }) {
  const [tracker, setTracker] = useState([]);
  const [decisions, setDecisions] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [section, setSection] = useState(() => takeAnalyticsSection() || 'edge');
  const [tradeLog, setTradeLog] = useState([]);

  function loadData() {
    setError(null);
    Promise.all([
      api.getTracker(),
      api.getDecisions().catch(() => []),
      Promise.resolve().then(() => api.getTradeLog()).catch(() => [])
    ]).then(([t, d, tl]) => {
      setTracker(t);
      setTradeLog(Array.isArray(tl) ? tl : []);
      // Decisions arrive as objects (with _rowIndex) from the API; legacy
      // header-array form is still handled. Same normalization as Dashboard.
      if (Array.isArray(d) && d.length > 0 && d[0]._rowIndex !== undefined) {
        setDecisions(d);
      } else if (Array.isArray(d) && d.length > 1 && Array.isArray(d[0])) {
        const headers = d[0];
        setDecisions(d.slice(1).map(row => {
          const obj = {};
          headers.forEach((h, i) => { obj[h] = row[i] || ''; });
          return obj;
        }));
      } else {
        setDecisions([]);
      }
      setLoading(false);
    }).catch(e => {
      console.error(e);
      setError(e.message || 'Failed to load analytics data');
      setLoading(false);
    });
  }

  useEffect(() => {
    if (!authenticated) { setLoading(false); return; }
    loadData();
  }, [authenticated]);

  const closed = useMemo(() =>
    // The same closed-trade set as the Dashboard: imported trades plus closed engine
    // tickets, each engine trade once. Analytics read the tracker alone, so engine
    // tickets were missing and their per-tranche TICKET- rows counted as trades.
    mergeClosedTrades(tracker, decisions, account, accounts)
      .map(t => ({
        ...t,
        pnl: parseFloat(t['Total P&L ($)']) || 0,
        entryDate: t['Entry Date'] ? new Date(t['Entry Date']) : null,
        closeDate: t['Close Date'] ? new Date(t['Close Date']) : null,
        // "Bull put spread" and "Bull Put Spread" were two rows (Nov 2026).
        strategy: normStrategy(t['Strategy (OIC)']),
        underlying: t.Underlying || '',
        wl: rowWl(t),
        dte: t['Expiry Date'] && t['Entry Date']
          ? Math.ceil((new Date(t['Expiry Date']) - new Date(t['Entry Date'])) / 86400000) : null
      }))
      .filter(t => t.entryDate)
      .sort((a, b) => a.entryDate - b.entryDate)
  , [tracker, decisions, account, accounts]);

  if (!authenticated) {
    return (
      <div className="fade-in">
        <h2 className="page-title font-display text-2xl font-bold mb-2">Analytics</h2>
        <p className="text-text-muted">Connect Google to view performance analytics.</p>
      </div>
    );
  }
  if (loading) return <div className="text-text-muted text-sm">Loading analytics...</div>;

  const SECTIONS = [
    { id: 'edge', label: 'Edge', icon: TrendingUp },
    { id: 'strategy', label: 'Strategy', icon: TrendingUp },
    { id: 'time', label: 'Time patterns', icon: Clock },
    { id: 'regime', label: 'Regime performance', icon: Layers },
    { id: 'decay', label: 'DTE analysis', icon: Calendar },
    { id: 'rolling', label: 'Rolling stats', icon: Activity },
    { id: 'capture', label: 'Capture', icon: Layers },
    { id: 'verdicts', label: 'Engine verdicts', icon: Activity },
    { id: 'fills', label: 'Fills', icon: Activity },
  ];

  return (
    <div className="fade-in">
      {error && <ErrorBanner message={error} onRetry={loadData} />}
      <div className="flex items-center justify-between mb-6">
        <div>
          <h2 className="page-title font-display text-2xl font-bold">Analytics</h2>
          <p className="text-text-muted text-sm mt-0.5">{closed.length} closed trades analysed</p>
        </div>
        <div className="flex border border-bg-border rounded-lg overflow-hidden">
          {SECTIONS.map(s => (
            <button key={s.id} onClick={() => setSection(s.id)}
              className={`flex items-center gap-1.5 px-3 py-2 text-xs font-medium transition-colors ${section === s.id ? 'bg-accent text-white' : 'text-text-muted hover:text-text hover:bg-bg-hover'}`}>
              <s.icon size={12} /> {s.label}
            </button>
          ))}
        </div>
      </div>

      {section === 'edge' && <EdgeView trades={storyTrades(tradeLog, account, accounts)} account={account} />}
      {section === 'strategy' && <StrategyBreakdown closed={closed} accounts={accounts} />}
      {section === 'time' && <TimePatterns closed={closed} />}
      {section === 'regime' && <RegimePerformance closed={closed} decisions={decisions} />}
      {section === 'decay' && <DTEAnalysis closed={closed} />}
      {section === 'rolling' && <RollingStats closed={closed} />}
      {section === 'capture' && <><CaptureTracker account={account} /><HoldShadowCard account={account} /></>}
      {section === 'verdicts' && <ShadowVerdicts account={account} />}
      {section === 'fills' && <FillQuality account={account} />}
    </div>
  );
}

// ═══════════════════════════════════════════
//  EDGE (Nov 2026) — one question per card, the answer as a picture, from the trade
//  log (engine tickets, every tranche summed). The tables are in the other sections.
// ═══════════════════════════════════════════
function EdgeView({ trades, account }) {
  if (!trades.length) return <div className="card py-8 text-center text-text-faint text-sm">No closed engine tickets yet</div>;
  return (
    <div className="space-y-4" data-testid="analytics-edge">
      <div className="grid gap-4 lg:grid-cols-2">
        <StoryCard eyebrow="Where the edge is" title="Average win vs average loss, per structure"
          sub="Left: what a typical trade loses, spread over every trade. Right: what it wins. The number is expectancy per trade.">
          <EdgeBars trades={trades} />
        </StoryCard>
        <ConfidenceBandsCard trades={trades} account={account} />
      </div>
      <div className="grid gap-4 lg:grid-cols-2">
        <StoryCard eyebrow="What a trade looks like" title="Results in R" sub="Every closed ticket by its result as a multiple of the risk it carried.">
          <RHistogram trades={trades} />
        </StoryCard>
        <StoryCard eyebrow="Structure × underlying" title="Where each structure works" sub="Total P&L and trade count per cell; blank: never traded.">
          <StructureGrid trades={trades} />
        </StoryCard>
      </div>
      <p className="text-[12.5px] text-text-faint">{trades.length} closed engine tickets from the trade log.</p>
    </div>
  );
}

// Confidence bands on two samples (Dec 2026). Your trades: the closed tickets you logged.
// All verdicts: every autotrack verdict — scans taken or not, and tickets — scored on real
// TWS marks with the exit rules applied, so the score is tested on hundreds of outcomes,
// not the few you traded. Defaults to verdicts once 40 are scored.
export function ConfidenceBandsCard({ trades, account, fetchShadow = a => api.getShadow(a) }) {
  const [src, setSrc] = useState(null);
  const [rows, setRows] = useState(null);
  const [fill, setFill] = useState('real');
  const [err, setErr] = useState(null);
  useEffect(() => {
    let dead = false;
    setRows(null);
    Promise.resolve().then(() => fetchShadow(account))
      .then(d => { if (!dead) setRows(Array.isArray(d) ? d : []); })
      .catch(e => { if (!dead) { setRows([]); setErr(e.message); } });
    return () => { dead = true; };
  }, [account]);   // eslint-disable-line react-hooks/exhaustive-deps
  const verdicts = useMemo(() => verdictTrades(rows || [], fill), [rows, fill]);
  const recorded = useMemo(() => (rows || []).filter(r => verdictConf(r) != null).length, [rows]);
  const source = src || (verdicts.length >= 40 ? 'verdicts' : 'trades');
  const isV = source === 'verdicts';
  const pill = on => `px-2.5 py-1 rounded-full text-[12px] ${on ? 'bg-accent text-white' : 'text-text-muted hover:text-text'}`;
  return (
    <StoryCard eyebrow="Is the engine calibrated?" title="Win rate and R by confidence band"
      sub={isV
        ? `Every autotrack verdict with a confidence score, taken or not, on real TWS marks with the exit rules applied (${fill === 'real' ? 'filled at the touch' : 'filled at mid'}). If the score works, the R numbers climb left to right.`
        : 'Your closed tickets. Bar height is the win rate. If the score works, the R numbers climb left to right.'}>
      <div className="flex flex-wrap items-center gap-2 mb-3" data-testid="conf-src">
        <div className="flex gap-1 rounded-full p-0.5" style={{ background: 'var(--c-21262d)' }}>
          <button type="button" className={pill(!isV)} onClick={() => setSrc('trades')} data-testid="conf-src-trades">Your trades · {trades.filter(t => t.conf != null && t.r != null).length}</button>
          <button type="button" className={pill(isV)} onClick={() => setSrc('verdicts')} data-testid="conf-src-verdicts">All verdicts · {rows ? verdicts.length : '…'}</button>
        </div>
        {isV && (
          <div className="flex gap-1 rounded-full p-0.5" style={{ background: 'var(--c-21262d)' }}>
            <button type="button" className={pill(fill === 'real')} onClick={() => setFill('real')}>At the touch</button>
            <button type="button" className={pill(fill === 'real-mid')} onClick={() => setFill('real-mid')}>At mid</button>
          </div>
        )}
      </div>
      {isV
        ? <CalibrationBars trades={verdicts} noun="verdicts"
            empty={err ? `Couldn't load verdicts: ${err}` : !rows ? 'Loading verdicts…'
              : `${recorded} verdict${recorded === 1 ? '' : 's'} recorded with a confidence score so far, ${verdicts.length} with a finished real-mark track. Scores are recorded from 4 Dec 2026; the timed scans add about 70 a day.`} />
        : <CalibrationBars trades={trades} />}
    </StoryCard>
  );
}

// ═══════════════════════════════════════════
//  FILL QUALITY (Nov 2026)
//  Are the results repeatable? Every recorded entry fill against the market at the
//  moment it printed (the bridge's quote) or, failing that, when it was sent. Fills
//  outside the market — paper-simulator prints — are listed and left out of the
//  average, so the review stops counting an artifact as edge.
// ═══════════════════════════════════════════
function FillQuality({ account }) {
  const [rows, setRows] = useState(null);
  const [err, setErr] = useState(null);
  useEffect(() => { api.getFills(account || 'all').then(setRows).catch(e => setErr(e.message || 'could not load fills')); }, [account]);
  if (err) return <ErrorBanner message={err} />;
  if (!rows) return <div className="text-text-muted text-sm">Loading fills…</div>;
  const s = fillQualitySummary(rows);
  if (!s) return <div className="card text-text-muted text-sm">No recorded fills yet — reconcile with TWS from the Decision Engine.</div>;
  const c = v => v == null ? '—' : `${v > 0 ? '+' : ''}${v.toFixed(2)}`;
  return (
    <div className="card" data-testid="fill-quality">
      <h3 className="text-sm font-semibold mb-1">Fill quality</h3>
      <p className="text-text-muted text-xs mb-3" style={{ lineHeight: 1.5 }}>
        Mid minus fill, per contract — positive is what the spread cost you. Measured against the combo mid the bridge read when TWS reported the fill, or the mid when the order was sent.
        A fill more than half a spread from the mid is outside the market: on paper that is the simulator, not an edge, so it is listed below and kept out of the average.
      </p>
      <table className="w-full text-xs mono mb-3">
        <thead><tr className="text-text-muted text-left"><th className="py-1 pr-3">Engine</th><th className="pr-3">Fills</th><th className="pr-3">Measured</th><th className="pr-3">Avg vs mid</th><th className="pr-3">$ given to the spread</th><th>Outside the market</th></tr></thead>
        <tbody>
          {[['All', s], ...Object.entries(s.byEngine)].map(([k, x]) => (
            <tr key={k} className="border-t border-bg-border">
              <td className="py-1 pr-3">{k}</td><td className="pr-3">{x.fills}</td><td className="pr-3">{x.measured}</td>
              <td className="pr-3">{c(x.avgVsMid)}</td><td className="pr-3">{x.measured ? fmt$(x.dollars) : '—'}</td>
              <td style={{ color: x.suspect ? 'var(--c-d29922)' : undefined }}>{x.suspect || 0}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="text-text-muted text-xs mb-2">{s.atFill} of {s.measured} measured against the quote at the fill; the rest against the quote at send. Fills with no market recorded are counted but not measured.</p>
      {s.suspectFills.length ? (
        <div>
          <div className="text-xs font-semibold mb-1" style={{ color: 'var(--c-d29922)' }}>Outside the market — leave these out of any edge</div>
          {s.suspectFills.map(f => (
            <div key={f.fillId} className="text-xs mono text-text-muted">#{f.ticketRef} {f.underlying} {f.date} · filled {f.fill?.toFixed(2)}{f.mid != null ? ` vs mid ${f.mid.toFixed(2)} (${c(f.vsMid)})` : ''} · {f.why === 'better' ? 'better than the market' : f.why === 'worse' ? 'worse than the natural price' : 'flagged at reconcile'}</div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

// ═══════════════════════════════════════════
//  ENGINE VERDICTS (Oct 2026)
//  Every verdict the engine reached — taken, skipped, passed, blocked — and what
//  it would have made held to expiry. Step 1 of the learning loop: the evidence.
//  Calibration by blocker and score band comes next, once outcomes accumulate.
// ═══════════════════════════════════════════
// Avg R (Dec 2026): anything that rounds to zero reads as flat, never as a loss.
const FLAT_R = 0.005;
const fmtAvgR = v => v == null ? '—' : Math.abs(v) < FLAT_R ? '0.00R' : (v > 0 ? '+' : '−') + Math.abs(v).toFixed(2) + 'R';
const rTone = v => (v == null || Math.abs(v) < FLAT_R ? '' : v > 0 ? 'win' : 'loss');
const CAT_LABEL = { taken: 'Taken', trade: 'Engine said trade, not taken', pass: 'Engine said pass', blocked: 'Blocked', unsized: 'Not sized' };
function ShadowVerdicts({ account }) {
  const [rows, setRows] = useState(null);
  const [err, setErr] = useState(null);
  const [settling, setSettling] = useState(false);
  const [note, setNote] = useState('');
  const load = () => api.getShadow(account).then(d => { setRows(Array.isArray(d) ? d : []); setErr(null); }).catch(e => setErr(e.message));
  useEffect(() => { load(); /* eslint-disable-next-line */ }, [account]);
  async function settle() {
    setSettling(true); setNote('');
    const res = await settleShadows(account);
    // A pending row reads the same whether the trade has not expired yet or the bridge
    // returned no bars for its underlying. Name the ones that came back empty.
    const blind = (res.noBars || []).length ? ` · no bars for ${res.noBars.join(', ')} — those stay pending until the bridge serves their history` : '';
    setNote(res.error === 'no bridge' ? `${res.pending} waiting — set the bridge URL to settle against the close.`
      : res.error ? `Settle failed: ${res.error}`
      : `${res.settled} settled${res.pending ? ` · ${res.pending} still waiting for a close` : ''}${blind}.`);
    setSettling(false);
    load();
  }
  if (err) return <div className="card text-red text-sm">{err}</div>;
  if (!rows) return <div className="card text-text-muted text-sm">Loading…</div>;
  const sum = shadowSummary(rows);
  const money = v => (v >= 0 ? '+$' : '−$') + Math.abs(v).toFixed(0);
  return (
    <div className="space-y-4">
    {rows.length > 0 && <HonestyPanel rows={rows} />}
    <div className="card" data-testid="shadow-verdicts">
      <div className="flex items-center justify-between mb-3 gap-3 flex-wrap">
        <div>
          <div className="font-semibold">Engine verdicts</div>
          <div className="text-text-muted text-xs mt-0.5" style={{ maxWidth: 720 }}>
            Every verdict the engine reached on a ticket, including the ones not taken, settled two ways: a managed exit along the day's
            actual path, and held to expiry against the close. Entry is your typed fill when there was one, otherwise the model's fair
            price less half the combo spread; commission is taken off both outcomes. <b>Avg R</b> is the same outcome against what each
            verdict had at risk, so a big index and an ETF count the same — read it before the dollar column, which follows notional size.
          </div>
        </div>
        <div className="flex items-center gap-2">
          {note && <span className="text-xs text-text-muted">{note}</span>}
          <button onClick={settle} disabled={settling} className="text-xs px-3 py-1.5 rounded border border-bg-border hover:bg-bg-hover">
            {settling ? 'Settling…' : 'Settle expired'}</button>
        </div>
      </div>
      <table className="w-full text-sm mb-4" data-testid="shadow-summary">
        <thead><tr className="text-text-faint text-[12px] uppercase tracking-wider">
          <th className="text-left py-1.5">Verdict</th><th className="text-right">Recorded</th><th className="text-right">Settled</th>
          <th className="text-right">Win rate</th><th className="text-right">Avg R</th><th className="text-right">Avg / contract</th></tr></thead>
        <tbody>
          {['taken', 'trade', 'pass', 'blocked', 'unsized'].filter(k => sum[k]).map(k => (
            <tr key={k} style={{ borderTop: '1px solid var(--c-21262d)' }}>
              <td className="py-1.5">{CAT_LABEL[k]}</td>
              <td className="text-right mono">{sum[k].n}</td>
              <td className="text-right mono">{sum[k].settled}</td>
              <td className="text-right mono">{sum[k].winRate == null ? '—' : (sum[k].winRate * 100).toFixed(0) + '%'}</td>
              <td className={'text-right mono ' + rTone(sum[k].avgR)}
                  title={sum[k].avgR == null ? 'No defined max loss on these' : `${sum[k].rN} of ${sum[k].settled} have a max loss to measure against`}>
                {fmtAvgR(sum[k].avgR)}</td>
              <td className={'text-right mono ' + (sum[k].avg == null ? '' : sum[k].avg >= 0 ? 'win' : 'loss')}>{sum[k].avg == null ? '—' : money(sum[k].avg)}</td>
            </tr>
          ))}
          {!rows.length && <tr><td colSpan={6} className="py-3 text-text-muted">Nothing recorded yet. A verdict is kept once a ticket has sat unchanged for 20 seconds.</td></tr>}
        </tbody>
      </table>
      {rows.length > 0 && <AutotrackCard rows={rows} />}
      {rows.length > 0 && <Calibration rows={rows} />}
      {rows.length > 0 && <LearnCard rows={rows} />}
      {rows.length > 0 && (
        <div style={{ overflowX: 'auto' }}>
          <div className="font-semibold mt-6 mb-2">Recent verdicts</div>
          <table className="w-full text-sm">
            <thead><tr className="text-text-faint text-[12px] uppercase tracking-wider">
              <th className="text-left py-1.5">Session</th><th className="text-left">Ticket</th><th className="text-left">Verdict</th>
              <th className="text-right">EV</th><th className="text-right">Entry</th><th className="text-right">Managed exit</th><th className="text-right">Close</th><th className="text-right">Held to expiry</th></tr></thead>
            <tbody>
              {rows.slice(0, 60).map(r => {
                const e = Number(r.entry_net), p = Number(r.pnl_per_ct);
                return (
                  <tr key={r.id} style={{ borderTop: '1px solid var(--c-21262d)' }}>
                    <td className="py-1.5 text-text-muted mono">{r.session_date}</td>
                    <td><b>{r.underlying}</b> <span className="text-text-muted">{r.engine} · {r.strategy}</span></td>
                    <td title={r.blockers || ''}>{CAT_LABEL[r.category] || r.category}{r.blockers ? <span className="text-text-faint"> · {String(r.blockers).split(';')[0]}</span> : ''}</td>
                    <td className="text-right mono">{r.ev == null ? '—' : money(Number(r.ev))}</td>
                    <td className="text-right mono" title={r.entry_source === 'model' ? 'Model fair price' : 'Your typed fill'}>
                      {Number.isFinite(e) ? `${e >= 0 ? 'cr' : 'db'} ${Math.abs(e).toFixed(2)}${r.entry_source === 'model' ? '*' : ''}` : '—'}</td>
                    <td className={'text-right mono ' + (r.managed_at ? (Number(r.pnl_managed) >= 0 ? 'win' : 'loss') : 'text-text-faint')}
                      title={r.managed_at ? `${r.exit_reason} at ${r.exit_at}` : ''}>
                      {r.managed_at ? <>{money(Number(r.pnl_managed))} <span className="text-text-faint">{r.exit_reason}</span></> : 'pending'}</td>
                    <td className="text-right mono text-text-muted">{r.settle_price == null ? '—' : Number(r.settle_price).toFixed(2)}</td>
                    <td className={'text-right mono ' + (r.settled_at && Number.isFinite(p) ? (p >= 0 ? 'win' : 'loss') : 'text-text-faint')}>
                      {r.settled_at && Number.isFinite(p) ? money(p) : 'pending'}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <div className="text-text-faint text-xs mt-2">* entry priced at the model's fair value — no fill was typed on the ticket.</div>
        </div>
      )}
    </div>
    </div>
  );
}

// Suggested changes (Oct 2026, step 3): proposals with their evidence, never applied
// automatically. Thresholds must win on the latest third of verdicts after being
// chosen on the earlier two-thirds. Dec 2026: Accept / Decline / Wait on each — kept in
// config `suggestionDecisions` (utils/suggestionDecisions.js). Accepted ones are queued
// for Claude to build; the engine doesn't change by itself.
const fmtDay = iso => { try { return new Date(iso).toLocaleDateString('en-AU', { day: 'numeric', month: 'short' }); } catch (e) { return ''; } };
export function SuggestionsCard({ sg, load = () => api.getConfig(), save = (k, v) => api.updateConfig(k, v), now }) {
  const [dec, setDec] = useState(null);
  const [err, setErr] = useState(null);
  const [showDone, setShowDone] = useState(false);
  useEffect(() => {
    let dead = false;
    Promise.resolve().then(load).then(c => { if (!dead) setDec(parseDecisions(c && c[DECISIONS_KEY])); })
      .catch(() => { if (!dead) setDec({}); });
    return () => { dead = true; };
  }, []);   // eslint-disable-line react-hooks/exhaustive-deps
  const ctx = { now: now || new Date(), settled: sg.settled || 0 };
  const placed = placeSuggestions(sg.suggestions, dec || {}, ctx);
  async function set(s, kind) {
    const prev = dec || {};
    const next = decide(prev, s, kind, ctx);
    setDec(next); setErr(null);
    try { await save(DECISIONS_KEY, JSON.stringify(next)); }
    catch (e) { setDec(prev); setErr(`Couldn't save: ${e.message}`); }
  }
  const btn = (on, tone) => `px-2.5 py-1 rounded-full text-[12px] border ${on ? 'border-transparent text-white' : 'border-bg-border text-text-muted hover:text-text'}`
    + (on ? (tone === 'accept' ? ' bg-green' : tone === 'decline' ? ' bg-red' : ' bg-accent') : '');
  const Row = ({ s, d, done, prior }) => (
    <div className="py-2 flex flex-wrap items-start gap-x-4 gap-y-2" style={{ borderTop: '1px solid var(--c-21262d)' }} data-testid="suggestion" data-id={s.id}>
      <div style={{ flex: '1 1 420px', minWidth: 0 }}>
        <span className={s.tone === 'change' ? 'loss font-semibold' : 'win font-semibold'}>{s.tone === 'change' ? 'Change · ' : 'Keep · '}</span>
        <b>{s.title}</b>
        <div className="text-xs text-text-muted mt-0.5">{s.evidence}</div>
        {prior && (
          <div className="text-xs mt-1" style={{ color: 'var(--c-d29922)' }} data-testid="suggestion-replaces">
            Would replace what you accepted {fmtDay(prior.at)} and had built{prior.builtIn ? ` in ${prior.builtIn}` : ''}: “{prior.title}”
          </div>
        )}
        {d && d.confirms && (
          <div className="text-xs mt-1" style={{ color: 'var(--c-3fb950)' }} data-testid="suggestion-status">
            Live since {fmtDay(d.builtAt || d.at)}{d.builtIn ? ` (${d.builtIn})` : ''}: “{d.title}” · the latest verdicts still back it, nothing to decide
          </div>
        )}
        {d && !d.confirms && d.decision === 'accepted' && (
          <div className="text-xs mt-1" style={{ color: 'var(--c-3fb950)' }} data-testid="suggestion-status">
            {d.built
              ? <>Built {fmtDay(d.builtAt || d.at)}{d.builtIn ? ` (${d.builtIn})` : ''} · live in the engine</>
              : <>Accepted {fmtDay(d.at)} · {s.tone === 'change' ? 'queued for Claude to build, test and deploy — the engine doesn’t change until then' : 'noted: the engine stays as it is'}</>}
            {d.gone ? ' · no longer proposed by the latest verdicts' : ''}
          </div>
        )}
        {d && d.decision === 'waiting' && <div className="text-xs mt-1 text-text-faint" data-testid="suggestion-status">Waiting · asks again {fmtDay(d.until)} or after {d.untilSettled} settled verdicts (now {ctx.settled})</div>}
        {d && d.decision === 'declined' && <div className="text-xs mt-1 text-text-faint" data-testid="suggestion-status">Declined {fmtDay(d.at)} · back only if the proposal changes</div>}
        {d && d.back && <div className="text-xs mt-1" style={{ color: 'var(--c-d29922)' }} data-testid="suggestion-status">Back after your wait from {fmtDay(d.at)}</div>}
      </div>
      <div className="flex gap-1.5 flex-none" data-testid="suggestion-actions">
        {done ? (d && d.built ? null :
          <button type="button" className={btn(false)} onClick={() => set(s, null)} data-testid="suggestion-undo">Undo</button>
        ) : (<>
          <button type="button" className={btn(false, 'accept')} onClick={() => set(s, 'accepted')} data-testid="suggestion-accept">Accept</button>
          <button type="button" className={btn(false, 'decline')} onClick={() => set(s, 'declined')} data-testid="suggestion-decline">Decline</button>
          <button type="button" className={btn(false, 'wait')} onClick={() => set(s, 'waiting')} data-testid="suggestion-wait" title={`Ask again in ${WAIT_DAYS} days or after ${WAIT_MORE} more settled verdicts`}>Wait</button>
        </>)}
      </div>
    </div>
  );
  const later = placed.waiting.length + placed.declined.length;
  const queued = placed.accepted.filter(x => x.s.tone === 'change' && !(x.d && (x.d.built || x.d.confirms))).length;
  return (
    <div data-testid="suggestions" className="mb-4 rounded-lg border border-bg-border p-3" style={{ background: 'var(--c-0d1117)' }}>
      <div className="font-semibold text-sm mb-1">Suggested changes</div>
      <div className="text-text-muted text-xs mb-2">
        Proposed from settled verdicts and checked out of sample. <b>Accept</b> queues a change for Claude to build, test and deploy;
        nothing in the engine changes until then. <b>Decline</b> hides it until the proposal changes. <b>Wait</b> asks again in {WAIT_DAYS} days or after {WAIT_MORE} more settled verdicts.
      </div>
      <div className="text-text-faint text-xs mb-2" data-testid="suggestions-legend">
        Each is judged against what the engine does today. R = profit or loss ÷ the trade’s max loss (−1R is a full loss). A look = one underlying on one day, so one day with five underlyings counts five times.
      </div>
      {err && <div className="text-xs mb-2" style={{ color: 'var(--c-f85149)' }}>{err}</div>}
      {dec == null ? <div className="text-xs text-text-muted">Loading…</div> : (<>
        {placed.open.map(x => <Row key={keyOf(x.s)} s={x.s} d={x.d} prior={x.prior} />)}
        {!placed.open.length && sg.suggestions.length > 0 && <div className="text-xs text-text-muted py-1.5" style={{ borderTop: '1px solid var(--c-21262d)' }}>Nothing waiting on you.</div>}
        {!sg.suggestions.length && !placed.accepted.length && <div className="text-xs text-text-muted">None yet — {sg.settled} verdicts settled.</div>}
        {placed.accepted.length > 0 && (
          <div className="mt-2" data-testid="suggestions-accepted">
            <div className="text-xs font-semibold mt-1" style={{ color: 'var(--c-3fb950)' }}>Accepted{queued ? ` · ${queued} change${queued === 1 ? '' : 's'} queued — say “build the accepted suggestions” to Claude` : ''}</div>
            {placed.accepted.map(x => <Row key={keyOf(x.s)} s={x.s} d={x.d} done />)}
          </div>
        )}
        {later > 0 && (
          <div className="mt-2">
            <button type="button" className="text-xs text-text-muted hover:text-text" onClick={() => setShowDone(v => !v)} data-testid="suggestions-later">
              {showDone ? '▾' : '▸'} Waiting {placed.waiting.length} · Declined {placed.declined.length}
            </button>
            {showDone && [...placed.waiting, ...placed.declined].map(x => <Row key={keyOf(x.s)} s={x.s} d={x.d} done />)}
          </div>
        )}
      </>)}
      {sg.waiting.length > 0 && (
        <div className="text-xs text-text-faint mt-2">
          Waiting for settled verdicts: {sg.waiting.map(w => `${w.what} ${w.n}/${w.need || SUGGEST_N}${w.unit ? ' ' + w.unit : ''}`).join(' · ')}
        </div>
      )}
    </div>
  );
}

// Calibration (Oct 2026, learning loop step 2): settled verdicts grouped by what the
// engine said, in R (P&L ÷ max loss) with 95% intervals and a plain read per group.
function Calibration({ rows }) {
  const [dim, setDim] = useState('blocker');
  const [engine, setEngine] = useState(null);
  const [entry, setEntry] = useState(null);
  // Managed (target / stop / planned time, after spread and commission) is how the
  // trades are run; held to expiry is kept for comparison. (Step 3, Oct 2026.)
  const [outcome, setOutcome] = useState('managed');
  // Autotrack (Nov 2026): Timed scan = the same names at the same times every day.
  const [source, setSource] = useState(null);
  const filter = { engine, entry, outcome, source };
  const groups = useMemo(() => calibrate(rows, dim, filter), [rows, dim, engine, entry, outcome, source]);   // eslint-disable-line react-hooks/exhaustive-deps
  const h = useMemo(() => headlines(rows, filter), [rows, engine, entry, outcome, source]);                  // eslint-disable-line react-hooks/exhaustive-deps
  // Suggestions are fitted on the modelled outcomes they were built for.
  const sg = useMemo(() => suggestFrom(rows, { outcome: /^real/.test(outcome) ? 'managed' : outcome }), [rows, outcome]);
  const pill = on => `text-xs px-2.5 py-1 rounded border ${on ? 'border-accent text-text bg-accent/20' : 'border-bg-border text-text-muted hover:bg-bg-hover'}`;
  const r2 = v => (v >= 0 ? '+' : '−') + Math.abs(v).toFixed(2) + 'R';
  const money = v => (v >= 0 ? '+$' : '−$') + Math.abs(v).toFixed(0);
  const toneCls = t => t === 'good' ? 'win' : t === 'bad' ? 'loss' : 'text-text-muted';
  return (
    <div data-testid="calibration" className="mt-2">
      <div className="font-semibold mb-1">Calibration</div>
      <div className="text-text-muted text-xs mb-3" style={{ maxWidth: 760 }}>
        What each part of the engine's judgement went on to make. Managed exit = the strategy's profit target, the 100%-of-premium
        stop or the planned time (0DTE 15:00 on 5-minute bars; 45DTE the planned close on daily closes), after spread and commission;
        held to expiry is shown for comparison. R = P&amp;L ÷ the trade's max loss, so different
        underlyings compare on one scale. Ranges are 95% intervals; under {MIN_N} settled a group is not read, and under {SOLID_N} it is marked early.
      </div>
      <div className="text-sm mb-3" data-testid="calibration-headline">
        {h.blocked && h.allowed
          ? <>Blocked trades averaged <b className={h.blocked.R < 0 ? 'win' : 'loss'}>{r2(h.blocked.R)}</b> over {h.blocked.n};
              trades the engine allowed averaged <b className={h.allowed.R >= 0 ? 'win' : 'loss'}>{r2(h.allowed.R)}</b> over {h.allowed.n}.
              {h.blocked.R < h.allowed.R ? ' The blocks are, on the whole, removing the worse trades.' : ' The blocks are not yet removing worse trades than the ones allowed.'}</>
          : <span className="text-text-muted">Once blocked and allowed verdicts have both settled, the comparison shows here.</span>}
        {h.edgeMonotone != null && <> {h.edgeMonotone
          ? <span> Higher edge-score bands are doing better, as they should.</span>
          : <span className="loss"> Higher edge-score bands are not doing better — the score is not sorting outcomes yet.</span>}</>}
      </div>
      <div className="flex flex-wrap gap-1.5 mb-2 items-center">
        <span className="text-xs text-text-faint mr-1">Group by</span>
        {Object.entries(DIMENSIONS).map(([k, d]) => <button key={k} className={pill(dim === k)} onClick={() => setDim(k)}>{d.label}</button>)}
      </div>
      <div className="flex flex-wrap gap-1.5 mb-3 items-center">
        <span className="text-xs text-text-faint mr-1">Engine</span>
        {[[null, 'All'], ['0DTE', '0DTE'], ['45DTE', '45DTE']].map(([v, l]) => <button key={l} className={pill(engine === v)} onClick={() => setEngine(v)}>{l}</button>)}
        <span className="text-xs text-text-faint ml-3 mr-1">Outcome</span>
        {[['managed', 'Managed exit'], ['real', 'Real quotes · touch'], ['real-mid', 'Real quotes · mid'], ['held', 'Held to expiry']].map(([v, l]) => <button key={v} className={pill(outcome === v)} onClick={() => setOutcome(v)}>{l}</button>)}
        <span className="text-xs text-text-faint ml-3 mr-1">Entry</span>
        {[[null, 'All'], ['ticket', 'Typed fills only'], ['quote', 'Quoted at scan']].map(([v, l]) => <button key={l} className={pill(entry === v)} onClick={() => setEntry(v)}>{l}</button>)}
        <span className="text-xs text-text-faint ml-3 mr-1">Source</span>
        {[[null, 'All'], ['scan-auto', 'Timed scans'], ['scan-app', 'App scans'], ['ticket', 'Tickets']].map(([v, l]) => <button key={l} className={pill(source === v)} onClick={() => setSource(v)}>{l}</button>)}
      </div>
      <div style={{ overflowX: 'auto' }}>
        <SuggestionsCard sg={sg} />
        <table className="w-full text-sm" data-testid="calibration-table">
          <thead><tr className="text-text-faint text-[12px] uppercase tracking-wider">
            <th className="text-left py-1.5">{DIMENSIONS[dim].label}</th><th className="text-right">Settled / recorded</th>
            <th className="text-right">Win rate</th><th className="text-right">Avg R (95%)</th><th className="text-right">Avg $/ct</th>
            <th className="text-right">Total $/ct</th><th className="text-left pl-4">Read</th></tr></thead>
          <tbody>
            {groups.map(g => (
              <tr key={g.key} style={{ borderTop: '1px solid var(--c-21262d)' }}>
                <td className="py-1.5">{g.key}</td>
                <td className="text-right mono">{g.n} / {g.recorded}</td>
                <td className="text-right mono">{g.winRate ? `${(g.winRate.p * 100).toFixed(0)}%` : '—'}
                  {g.winRate && g.n >= 2 && <span className="text-text-faint"> ({(g.winRate.lo * 100).toFixed(0)}–{(g.winRate.hi * 100).toFixed(0)})</span>}</td>
                <td className={'text-right mono ' + (g.R ? (g.R.m >= 0 ? 'win' : 'loss') : '')}>{g.R ? r2(g.R.m) : '—'}
                  {g.R && g.R.lo != null && <span className="text-text-faint"> ({r2(g.R.lo)} to {r2(g.R.hi)})</span>}</td>
                <td className="text-right mono">{g.pnl ? money(g.pnl.m) : '—'}</td>
                <td className={'text-right mono ' + (g.total >= 0 ? 'win' : 'loss')}>{g.n ? money(g.total) : '—'}</td>
                <td className={'pl-4 ' + toneCls(g.read.tone)}>{g.read.text}</td>
              </tr>
            ))}
            {!groups.length && <tr><td colSpan={7} className="py-3 text-text-muted">
              {dim === 'blocker' ? 'No blocked verdicts recorded yet.' : 'Nothing recorded on this dimension yet.'}</td></tr>}
          </tbody>
        </table>
      </div>
    </div>
  );
}

// Strike distance × exit, learned from our own 0DTE sessions (Oct 2026, step 4).
// The questions of the tastylive strike-distance study, answered on the engine's own
// looks: where a credit spread's short belongs and whether to close at 25%, 50% or
// hold — and the same three exits on every verdict's own legs.
function LearnCard({ rows }) {
  const [regime, setRegime] = useState('all');
  const g = useMemo(() => gridTable(rows, { regime }), [rows, regime]);
  const ex = useMemo(() => exitTable(rows), [rows]);
  const pill = on => `text-xs px-2.5 py-1 rounded border ${on ? 'border-accent text-text bg-accent/20' : 'border-bg-border text-text-muted hover:bg-bg-hover'}`;
  const money = v => (v >= 0 ? '+$' : '−$') + Math.abs(v).toFixed(0);
  const r2 = v => (v >= 0 ? '+' : '−') + Math.abs(v).toFixed(2) + 'R';
  const tone = c => c.read.tone === 'good' ? 'win' : c.read.tone === 'bad' ? 'loss' : '';
  // Best exit per row once there is enough to read, so the eye lands on it.
  const bestOf = row => { const ok = EXITS.filter(e => row[e].n >= 10 && row[e].pnl); return ok.length ? ok.reduce((a, b) => (row[b].pnl.m > row[a].pnl.m ? b : a)) : null; };
  return (
    <div data-testid="learn-card" className="mt-6">
      <div className="font-semibold mb-1">Strike distance × exit — learned from your sessions</div>
      <div className="text-text-muted text-xs mb-3" style={{ maxWidth: 780 }}>
        Every settled 0DTE look also prices what a credit spread would have done that day with its short at
        ½ the VIX1D expected move, the IVX expected move, or a full VIX1D move — put side and call side, a fixed width ($20 SPX,
        $2 XSP/SPY/QQQ) — closed at 25%, at 50%, or held. The path is the day's real 5-minute bars; prices are modelled
        from the ticket's own remaining-session move (the 0DTE straddle when there was one), at mid with commission. One look per
        session and underlying counts. The tastylive study and our 2024–26 replay are the prior; this is where your own data
        confirms or overturns them. Not read under 10 sessions; early under 30.
      </div>
      <div className="flex flex-wrap gap-1.5 mb-2 items-center">
        <span className="text-xs text-text-faint mr-1">Regime</span>
        {Object.entries(REGIMES).map(([k, d]) => <button key={k} className={pill(regime === k)} onClick={() => setRegime(k)}>{d.label}</button>)}
        <span className="text-xs text-text-muted ml-2">{g.sessions} session{g.sessions === 1 ? '' : 's'} learned</span>
      </div>
      <div style={{ overflowX: 'auto' }}>
        <table className="w-full text-sm" data-testid="learn-grid">
          <thead><tr className="text-text-faint text-[12px] uppercase tracking-wider">
            <th className="text-left py-1.5">Side</th><th className="text-left">Short at</th><th className="text-right">Avg credit</th>
            {EXITS.map(e => <th key={e} className="text-right">{EXIT_LABEL[e]}</th>)}</tr></thead>
          <tbody>
            {g.rows.map(row => {
              const best = bestOf(row);
              return (
                <tr key={row.side + row.anchor} style={{ borderTop: '1px solid var(--c-21262d)' }}>
                  <td className="py-1.5">{row.side === 'put' ? 'Bull put' : 'Bear call'}</td>
                  <td>{row.anchor} EM{row.anchor === 'IVX' ? <span className="text-text-faint"> · engine default</span> : null}</td>
                  <td className="text-right mono">{row.credit == null ? '—' : row.credit.toFixed(2)}</td>
                  {EXITS.map(e => {
                    const c = row[e];
                    return (
                      <td key={e} className={'text-right mono ' + tone(c)} title={c.R && c.R.lo != null ? `${r2(c.R.m)} (95% ${r2(c.R.lo)} to ${r2(c.R.hi)}) · ${c.read.text}` : c.read.text}
                        style={best === e ? { fontWeight: 700, textDecoration: 'underline' } : null}>
                        {c.n ? <>{money(c.pnl.m)} <span className="text-text-faint">{(c.win.p * 100).toFixed(0)}% · {c.n}</span></> : '—'}
                      </td>
                    );
                  })}
                </tr>
              );
            })}
            {!g.sessions && <tr><td colSpan={6} className="py-3 text-text-muted">Nothing learned yet — press Settle expired once a 0DTE session has closed.</td></tr>}
          </tbody>
        </table>
      </div>
      <div className="font-semibold text-sm mt-4 mb-1">Your verdicts' own legs: when to close</div>
      <div className="text-text-muted text-xs mb-2">The structure the engine actually showed, closed at 25% or 50% of the entry premium (else held), against holding and against the current managed rule. Average R per trade.</div>
      <table className="w-full text-sm" data-testid="learn-exits">
        <thead><tr className="text-text-faint text-[12px] uppercase tracking-wider">
          <th className="text-left py-1.5">Structure</th>{['t25', 't50', 'hold', 'current'].map(e => <th key={e} className="text-right">{EXIT_LABEL[e]}</th>)}</tr></thead>
        <tbody>
          {ex.map(x => (
            <tr key={x.group} style={{ borderTop: '1px solid var(--c-21262d)' }}>
              <td className="py-1.5">{x.group}</td>
              {['t25', 't50', 'hold', 'current'].map(e => (
                <td key={e} className={'text-right mono ' + tone(x[e])} title={x[e].read.text}>
                  {x[e].n && x[e].R ? <>{r2(x[e].R.m)} <span className="text-text-faint">· {x[e].n}</span></> : '—'}</td>
              ))}
            </tr>
          ))}
          {!ex.length && <tr><td colSpan={5} className="py-3 text-text-muted">Nothing learned yet.</td></tr>}
        </tbody>
      </table>
    </div>
  );
}

// ═══════════════════════════════════════════
//  CAPTURE TRACKER (Oct 2026)
//  What share of max profit winners actually bank, and what share of max risk
//  losers give back, per engine × strategy — against what the engine assumes.
//  The engine blends toward the measured number: (n·measured + 10·assumed)/(n+10).
// ═══════════════════════════════════════════
function priorFor(engine, strat) {
  if (engine === '0DTE') {
    const r = EXIT_RULES['0DTE'][strat];
    const a = assumedCapture0(strat);
    // The engine scores on the historic prior; the exit target is shown, not applied.
    return { win: a.winCap, loss: a.lossCap, winNote: r ? `target ${r.target}% not applied` : '' };
  }
  const a = assumedCapture45(strat);
  const r = EXIT_RULES['45DTE'][strat];
  return { win: a.winCap, loss: a.lossCap, winNote: r && r.basis === 'entry' ? `${r.target}% of debit` : '' };
}

function CaptureTracker({ account }) {
  const [stats, setStats] = useState(null);
  const [err, setErr] = useState(null);
  useEffect(() => {
    setErr(null);
    api.getCaptureStats(account).then(r => setStats(r?.stats || {})).catch(e => setErr(e.message || 'Failed to load'));
  }, [account]);
  if (err) return <ErrorBanner message={err} />;
  if (!stats) return <div className="text-text-muted text-sm">Loading capture stats…</div>;
  const pc = v => v == null ? '—' : (v * 100).toFixed(0) + '%';
  const rows = [];
  ['0DTE', '45DTE'].forEach(eng => Object.entries(stats[eng] || {}).forEach(([strat, st]) => {
    const pr = priorFor(eng, strat);
    const w = blendCapture(pr.win, st.winCap, st.winSamples);
    // Losses start at the 100% stop (premium ÷ max risk, per ticket); the column uses
    // the average stop share of these tickets where known.
    const lossPrior = st.stopFrac != null ? st.stopFrac : pr.loss;
    const l = blendCapture(lossPrior, st.lossCap, st.lossSamples);
    pr.lossStop = st.stopFrac != null;
    pr.loss = lossPrior;
    rows.push({ eng, strat, st, pr, w, l });
  }));
  rows.sort((a, b) => a.eng.localeCompare(b.eng) || b.st.closed - a.st.closed);
  const flag = (measured, prior) => measured == null ? '' : Math.abs(measured - prior) >= 0.10 ? (measured < prior ? ' ▼' : ' ▲') : '';
  return (
    <div className="card" data-testid="capture-tracker">
      <h3 className="text-sm font-semibold mb-1">Capture tracker</h3>
      <p className="text-text-muted text-xs mb-3" style={{ lineHeight: 1.5 }}>
        Win capture = realised P&L per contract ÷ max profit per contract, on closed winners. Loss capture = realised loss ÷ max risk, on closed losers.
        The engine's EV starts from the assumed win capture and, for losers, from the 100% stop (the premium), and moves toward yours: {CAPTURE_K} closes move it halfway. ▼/▲ = yours differs by 10 points or more.
        Needs Max Profit / Max Risk on the logged ticket — engine-logged trades have both.
      </p>
      {rows.length === 0 ? <div className="text-text-muted text-sm">No closed engine tickets with max profit/risk yet.</div> : (
        <div style={{ overflowX: 'auto' }}>
          <table className="w-full text-xs mono">
            <thead><tr className="text-text-muted text-left">
              <th className="py-1 pr-3">Engine</th><th className="pr-3">Strategy</th><th className="pr-3">Closed</th><th className="pr-3">Win rate</th>
              <th className="pr-3">Win capture: assumed</th><th className="pr-3">yours (n, median)</th><th className="pr-3">engine uses</th>
              <th className="pr-3" title="Losses start at the stop guide: 100% of the entry premium, as a share of max risk (average over these tickets)">Loss: stop at 100% of premium</th><th className="pr-3">yours (n)</th>
              <th className="pr-3" title="Average loss ÷ entry premium. 1.0× = losers closed exactly at the stop; above 1 = gave back more than the premium">yours ÷ premium (worst)</th><th className="pr-3">engine uses</th>
            </tr></thead>
            <tbody>{rows.map(({ eng, strat, st, pr, w, l }) => (
              <tr key={eng + strat} className="border-t border-bg-border">
                <td className="py-1 pr-3">{eng}</td><td className="pr-3" style={{ fontFamily: 'inherit' }}>{strat}</td>
                <td className="pr-3">{st.closed}</td><td className="pr-3">{pc(st.winRate)}</td>
                <td className="pr-3">{pc(pr.win)}{pr.winNote ? ` (${pr.winNote})` : ''}</td>
                <td className="pr-3" style={{ color: flag(st.winCap, pr.win) ? 'var(--c-d29922)' : undefined }}>
                  {st.winSamples ? `${pc(st.winCap)} (${st.winSamples}, ${pc(st.winCapMedian)})${flag(st.winCap, pr.win)}` : '—'}</td>
                <td className="pr-3" style={{ color: 'var(--c-e6edf3)' }}>{pc(w.value)}</td>
                <td className="pr-3">{pc(pr.loss)}{pr.lossStop ? '' : ' (no entry price — strategy default)'}</td>
                <td className="pr-3" style={{ color: flag(st.lossCap, pr.loss) ? 'var(--c-d29922)' : undefined }}>
                  {st.lossSamples ? `${pc(st.lossCap)} (${st.lossSamples})${flag(st.lossCap, pr.loss)}` : '—'}</td>
                <td className="pr-3" style={{ color: st.lossXPremium > 1.1 ? 'var(--c-f85149)' : undefined }}>
                  {st.lossXPremium != null ? `${st.lossXPremium.toFixed(2)}× (${st.lossXPremiumMax.toFixed(1)}×)` : '—'}</td>
                <td className="pr-3" style={{ color: 'var(--c-e6edf3)' }}>{pc(l.value)}</td>
              </tr>
            ))}</tbody>
          </table>
        </div>
      )}
    </div>
  );
}

// ═══════════════════════════════════════════
//  STRATEGY BREAKDOWN (merged from the old Summary page)
// ═══════════════════════════════════════════
const GROUPINGS = [
  { id: 'strategy', label: 'By Strategy' },
  { id: 'underlying', label: 'By Underlying' },
  { id: 'account', label: 'By Account' },
];

function StrategyBreakdown({ closed, accounts = [] }) {
  const [groupBy, setGroupBy] = useState('strategy');
  const [sort, setSort] = useState({ key: 'pnl', dir: 'desc' });

  const accName = id => accounts.find(a => a.id === id)?.name || id || 'Unknown';
  const keyFor = t => groupBy === 'strategy' ? (t.strategy || 'Unknown')
    : groupBy === 'underlying' ? (t.underlying || 'Unknown')
    : accName(t.Account);

  const groups = {};
  closed.forEach(t => {
    const k = keyFor(t);
    if (!groups[k]) groups[k] = { name: k, trades: 0, wins: 0, losses: 0, pnl: 0, winSum: 0, lossSum: 0, daysSum: 0, daysN: 0 };
    const g = groups[k];
    g.trades++;
    g.pnl += t.pnl;
    if (t.wl === 'Win') { g.wins++; g.winSum += t.pnl; }
    else if (t.wl === 'Loss') { g.losses++; g.lossSum += t.pnl; }
    if (t.closeDate && t.entryDate) { g.daysSum += Math.max(0, Math.ceil((t.closeDate - t.entryDate) / 86400000)); g.daysN++; }
  });

  const rows = Object.values(groups).map(g => ({
    ...g,
    ba: g.trades > 0 ? Math.round(g.wins / g.trades * 100) : 0,
    avgPnl: g.trades > 0 ? g.pnl / g.trades : 0,
    avgWin: g.wins > 0 ? g.winSum / g.wins : 0,
    avgLoss: g.losses > 0 ? g.lossSum / g.losses : 0,
    pf: g.lossSum < 0 ? g.winSum / Math.abs(g.lossSum) : (g.winSum > 0 ? Infinity : 0),
    avgDays: g.daysN > 0 ? g.daysSum / g.daysN : null,
  }));

  const dirMul = sort.dir === 'desc' ? -1 : 1;
  rows.sort((a, b) => {
    const av = a[sort.key], bv = b[sort.key];
    if (typeof av === 'string' || typeof bv === 'string') return String(av).localeCompare(String(bv)) * dirMul;
    const an = av === null ? -Infinity : av, bn = bv === null ? -Infinity : bv;
    return (an > bn ? 1 : an < bn ? -1 : 0) * dirMul;
  });

  const chartData = [...rows].sort((a, b) => b.pnl - a.pnl);
  const chartHeight = Math.max(160, chartData.length * 28 + 40);

  const setSortKey = key => setSort(s => s.key === key
    ? { key, dir: s.dir === 'desc' ? 'asc' : 'desc' }
    : { key, dir: key === 'name' ? 'asc' : 'desc' });

  const HEADERS = [
    { key: 'name', label: GROUPINGS.find(g => g.id === groupBy).label.replace('By ', ''), align: 'text-left' },
    { key: 'trades', label: 'Trades', align: 'text-center' },
    { key: 'wins', label: 'W-L', align: 'text-center' },
    { key: 'ba', label: 'BA %', align: 'text-center' },
    { key: 'pnl', label: 'Total P&L', align: 'text-right' },
    { key: 'avgPnl', label: 'Avg P&L', align: 'text-right' },
    { key: 'avgWin', label: 'Avg Win', align: 'text-right' },
    { key: 'avgLoss', label: 'Avg Loss', align: 'text-right' },
    { key: 'pf', label: 'PF', align: 'text-right' },
    { key: 'avgDays', label: 'Avg Days', align: 'text-right' },
  ];

  if (closed.length === 0) {
    return <div className="card py-8 text-center text-text-faint text-sm">No closed trades to break down</div>;
  }

  return (
    <div className="space-y-4">
      <div className="flex justify-end">
        <div className="flex border border-bg-border rounded-lg overflow-hidden">
          {GROUPINGS.map(g => (
            <button key={g.id} onClick={() => setGroupBy(g.id)}
              className={`px-3 py-1.5 text-xs font-medium transition-colors ${groupBy === g.id ? 'bg-accent text-white' : 'text-text-muted hover:text-text hover:bg-bg-hover'}`}>
              {g.label}
            </button>
          ))}
        </div>
      </div>

      {/* P&L bar chart */}
      <div className="card">
        <h3 className="text-sm font-medium text-text-muted mb-3">P&L {GROUPINGS.find(g => g.id === groupBy).label.toLowerCase()}</h3>
        <ResponsiveContainer width="100%" height={chartHeight}>
          <BarChart data={chartData} layout="vertical" margin={{ left: 120 }}>
            <XAxis type="number" tick={{ fontSize: 10, fill: 'var(--c-8b949e)' }} axisLine={false} tickLine={false} tickFormatter={v => '$' + v} />
            <YAxis type="category" dataKey="name" tick={{ fontSize: 11, fill: 'var(--c-a8b2be)' }} axisLine={false} tickLine={false} width={120} />
            <Tooltip contentStyle={ttStyle} formatter={(v, n, p) => {
              const d = p.payload;
              return [<span style={{ color: v >= 0 ? 'var(--c-3fb950)' : 'var(--c-f85149)', fontWeight: 600, fontFamily: 'JetBrains Mono' }}>
                {fmt$(v)} ({d.trades}t, {d.ba}% BA)
              </span>, 'P&L'];
            }} />
            <ReferenceLine x={0} stroke="var(--c-30363d)" />
            <Bar dataKey="pnl" radius={[0, 4, 4, 0]}>
              {chartData.map((d, i) => <Cell key={i} fill={d.pnl >= 0 ? 'var(--c-238636)' : 'var(--c-da3633)'} />)}
            </Bar>
          </BarChart>
        </ResponsiveContainer>
      </div>

      {/* Sortable breakdown table */}
      <div className="card">
        <h3 className="text-sm font-medium text-text-muted mb-3">Detailed Breakdown</h3>
        <table className="w-full text-sm">
          <thead>
            <tr className="text-text-faint text-[12.5px] uppercase tracking-wider">
              {HEADERS.map(h => (
                <th key={h.key} onClick={() => setSortKey(h.key)}
                  className={`${h.align} py-2 cursor-pointer select-none hover:text-text-muted`}>
                  {h.label}{sort.key === h.key ? (sort.dir === 'desc' ? ' ↓' : ' ↑') : ''}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((d, i) => (
              <tr key={i} className="table-row"
                style={d.trades < 10 ? { opacity: 0.6 } : undefined}
                title={d.trades < 10 ? 'Small sample (n<10)' : undefined}>
                <td className="py-2 font-medium">{d.name}</td>
                <td className="py-2 text-center mono">{d.trades}</td>
                <td className="py-2 text-center mono"><span className="text-green">{d.wins}</span><span className="text-text-faint">-</span><span className="text-red">{d.losses}</span></td>
                <td className="py-2 text-center">
                  <span className={`mono font-medium ${d.ba >= BA_GREEN ? 'text-green' : d.ba >= BA_RED ? 'text-amber' : 'text-red'}`}>{d.ba}%</span>
                </td>
                <td className="py-2 text-right mono font-medium" style={{ color: pnlColor(d.pnl) }}>{fmt$(d.pnl)}</td>
                <td className="py-2 text-right mono" style={{ color: pnlColor(d.avgPnl) }}>{fmt$(d.avgPnl)}</td>
                <td className="py-2 text-right mono text-green">{d.wins > 0 ? fmt$(d.avgWin) : '--'}</td>
                <td className="py-2 text-right mono text-red">{d.losses > 0 ? fmt$(d.avgLoss) : '--'}</td>
                <td className="py-2 text-right mono">{d.pf === Infinity ? '∞' : d.pf.toFixed(2)}</td>
                <td className="py-2 text-right mono text-text-muted">{d.avgDays !== null ? d.avgDays.toFixed(1) : '--'}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="text-[12px] text-text-faint mt-2">
          PF = gross wins ÷ |gross losses|. Avg Days = entry to close. Faded rows have fewer than 10 trades (small sample).
        </p>
      </div>
    </div>
  );
}

// ═══════════════════════════════════════════
//  TIME PATTERNS
// ═══════════════════════════════════════════
function TimePatterns({ closed }) {
  // Day of week
  const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const byDow = DOW.map(d => ({ name: d, pnl: 0, trades: 0, wins: 0 }));
  closed.forEach(t => {
    const d = t.entryDate.getDay();
    byDow[d].pnl += t.pnl;
    byDow[d].trades++;
    if (t.wl === 'Win') byDow[d].wins++;
  });
  const dowData = byDow.filter(d => d.trades > 0).map(d => ({ ...d, ba: d.trades > 0 ? Math.round(d.wins / d.trades * 100) : 0 }));

  // Hour of day (from entry time if available). Entry dates are often
  // date-only, so getHours() collapses every trade into the same hour —
  // only trust hourly buckets when the raw dates carry a real time component.
  const hasTimeData = closed.some(t => /\d{1,2}:\d{2}/.test(t['Entry Date'] || ''));
  const byHour = {};
  closed.forEach(t => {
    const h = t.entryDate.getHours();
    if (!byHour[h]) byHour[h] = { hour: h, pnl: 0, trades: 0, wins: 0 };
    byHour[h].pnl += t.pnl;
    byHour[h].trades++;
    if (t.wl === 'Win') byHour[h].wins++;
  });
  const hourData = Object.values(byHour)
    .sort((a, b) => a.hour - b.hour)
    .map(h => ({ ...h, label: `${h.hour}:00`, ba: h.trades > 0 ? Math.round(h.wins / h.trades * 100) : 0 }));

  // Monthly performance
  const byMonth = {};
  closed.forEach(t => {
    const key = `${t.entryDate.getFullYear()}-${String(t.entryDate.getMonth() + 1).padStart(2, '0')}`;
    if (!byMonth[key]) byMonth[key] = { month: key, pnl: 0, trades: 0, wins: 0 };
    byMonth[key].pnl += t.pnl;
    byMonth[key].trades++;
    if (t.wl === 'Win') byMonth[key].wins++;
  });
  const monthData = Object.values(byMonth).sort((a, b) => a.month.localeCompare(b.month))
    .map(m => ({ ...m, ba: m.trades > 0 ? Math.round(m.wins / m.trades * 100) : 0 }));

  // Best and worst days of week (non-mutating — dowData/monthData keep chart order)
  const bestDow = dowData.reduce((best, d) => d.pnl > best.pnl ? d : best, { pnl: -Infinity, name: '--' });
  const worstDow = dowData.reduce((worst, d) => d.pnl < worst.pnl ? d : worst, { pnl: Infinity, name: '--' });
  const mostActiveDow = [...dowData].sort((a, b) => b.trades - a.trades)[0];
  const bestMonth = [...monthData].sort((a, b) => b.pnl - a.pnl)[0];

  return (
    <div className="space-y-4">
      {/* KPI row */}
      <div className="grid grid-cols-4 gap-3">
        {/* No trades: show a dash, not −$∞ from the reduce seed. */}
        <MiniKPI label="Best day of week" value={bestDow.name} sub={Number.isFinite(bestDow.pnl) ? fmt$(bestDow.pnl) : '—'} cls="text-green" />
        <MiniKPI label="Worst day of week" value={worstDow.name} sub={Number.isFinite(worstDow.pnl) ? fmt$(worstDow.pnl) : '—'} cls="text-red" />
        <MiniKPI label="Most active day" value={mostActiveDow?.name || '--'} sub={`${mostActiveDow?.trades || 0} trades`} />
        <MiniKPI label="Best month" value={bestMonth?.month || '--'} sub={fmt$(bestMonth?.pnl || 0)} cls="text-green" />
      </div>

      <div className="grid grid-cols-2 gap-4">
        {/* P&L by Day of Week */}
        <div className="card">
          <h3 className="text-sm font-medium text-text-muted mb-3">P&L by Day of Week</h3>
          <ResponsiveContainer width="100%" height={220}>
            <BarChart data={dowData}>
              <XAxis dataKey="name" tick={{ fontSize: 11, fill: 'var(--c-a8b2be)' }} axisLine={false} tickLine={false} />
              <YAxis tick={{ fontSize: 10, fill: 'var(--c-8b949e)' }} axisLine={false} tickLine={false} tickFormatter={v => '$' + v} />
              <Tooltip contentStyle={ttStyle} labelStyle={{ color: 'var(--c-a8b2be)' }}
                formatter={v => [<span style={{ color: v >= 0 ? 'var(--c-3fb950)' : 'var(--c-f85149)', fontWeight: 600, fontFamily: 'JetBrains Mono' }}>{fmt$(v)}</span>, 'P&L']} />
              <ReferenceLine y={0} stroke="var(--c-30363d)" strokeDasharray="3 3" />
              <Bar dataKey="pnl" radius={[4, 4, 0, 0]}>
                {dowData.map((d, i) => <Cell key={i} fill={d.pnl >= 0 ? 'var(--c-238636)' : 'var(--c-da3633)'} />)}
              </Bar>
            </BarChart>
          </ResponsiveContainer>
          <div className="flex gap-2 mt-2">
            {dowData.map((d, i) => (
              <div key={i} className="flex-1 text-center">
                <div className="text-[12px] text-text-muted">{d.trades}t</div>
                <div className={`text-[12px] mono font-medium ${d.ba >= 60 ? 'text-green' : d.ba >= 40 ? 'text-amber' : 'text-red'}`}>{d.ba}%</div>
              </div>
            ))}
          </div>
        </div>

        {/* P&L by Hour */}
        <div className="card">
          <h3 className="text-sm font-medium text-text-muted mb-3">P&L by Entry Hour</h3>
          {hasTimeData && hourData.length > 1 ? (
            <ResponsiveContainer width="100%" height={250}>
              <BarChart data={hourData}>
                <XAxis dataKey="label" tick={{ fontSize: 10, fill: 'var(--c-a8b2be)' }} axisLine={false} tickLine={false} />
                <YAxis tick={{ fontSize: 10, fill: 'var(--c-8b949e)' }} axisLine={false} tickLine={false} tickFormatter={v => '$' + v} />
                <Tooltip contentStyle={ttStyle} labelStyle={{ color: 'var(--c-a8b2be)' }}
                  formatter={(v, n, p) => {
                    const d = p.payload;
                    return [<span style={{ color: v >= 0 ? 'var(--c-3fb950)' : 'var(--c-f85149)', fontWeight: 600, fontFamily: 'JetBrains Mono' }}>
                      {fmt$(v)} ({d.trades}t, {d.ba}% BA)
                    </span>, 'P&L'];
                  }} />
                <ReferenceLine y={0} stroke="var(--c-30363d)" strokeDasharray="3 3" />
                <Bar dataKey="pnl" radius={[3, 3, 0, 0]}>
                  {hourData.map((d, i) => <Cell key={i} fill={d.pnl >= 0 ? 'var(--c-238636)' : 'var(--c-da3633)'} />)}
                </Bar>
              </BarChart>
            </ResponsiveContainer>
          ) : (
            <div className="h-[250px] flex items-center justify-center text-text-faint text-sm">
              Need trades with time-of-day data to show hourly patterns
            </div>
          )}
        </div>
      </div>

      {/* Monthly performance */}
      <div className="card">
        <h3 className="text-sm font-medium text-text-muted mb-3">Monthly Performance</h3>
        <ResponsiveContainer width="100%" height={200}>
          <BarChart data={monthData}>
            <XAxis dataKey="month" tick={{ fontSize: 10, fill: 'var(--c-a8b2be)' }} axisLine={false} tickLine={false} />
            <YAxis tick={{ fontSize: 10, fill: 'var(--c-8b949e)' }} axisLine={false} tickLine={false} tickFormatter={v => '$' + v} />
            <Tooltip contentStyle={ttStyle} labelStyle={{ color: 'var(--c-a8b2be)' }}
              formatter={(v, n, p) => {
                const d = p.payload;
                return [<span style={{ color: v >= 0 ? 'var(--c-3fb950)' : 'var(--c-f85149)', fontWeight: 600, fontFamily: 'JetBrains Mono' }}>
                  {fmt$(v)} ({d.trades}t, {d.ba}% BA)
                </span>, 'P&L'];
              }} />
            <ReferenceLine y={0} stroke="var(--c-30363d)" strokeDasharray="3 3" />
            <Bar dataKey="pnl" radius={[4, 4, 0, 0]}>
              {monthData.map((d, i) => <Cell key={i} fill={d.pnl >= 0 ? 'var(--c-238636)' : 'var(--c-da3633)'} />)}
            </Bar>
          </BarChart>
        </ResponsiveContainer>
      </div>
    </div>
  );
}

// ═══════════════════════════════════════════
//  REGIME PERFORMANCE
// ═══════════════════════════════════════════
function RegimePerformance({ closed, decisions }) {
  // Build regime map from decisions
  const decByKey = {};
  decisions.forEach(d => {
    if (!d.Timestamp || !d.Underlying) return;
    const date = localISODate(new Date(d.Timestamp));
    const key = `${d.Underlying}_${date}`;
    decByKey[key] = d;
  });

  // Match trades to their decision engine entries
  const tradesByRegime = {};
  const tradesBySetup = {};
  const tradesByDirection = {};

  closed.forEach(t => {
    const date = localISODate(t.entryDate);
    const key = `${t.underlying}_${date}`;
    const dec = decByKey[key];

    const regime = dec?.Regime || 'Unknown';
    const setup = dec?.['Setup Grade'] || 'No engine data';
    const direction = dec?.Direction || 'No engine data';

    // Plain bump — the old [map, key].reduce idiom iterated over BOTH array
    // elements, using the map object itself as a key ("[object Object]") and
    // double-counting every trade into that phantom bucket.
    const bump = (m, k) => { if (!m[k]) m[k] = { pnl: 0, trades: 0, wins: 0 }; m[k].pnl += t.pnl; m[k].trades++; if (t.wl === 'Win') m[k].wins++; };
    bump(tradesByRegime, regime);
    bump(tradesBySetup, setup);
    bump(tradesByDirection, direction);
  });

  const regimeData = Object.entries(tradesByRegime).map(([name, d]) => ({ name, ...d, ba: d.trades > 0 ? Math.round(d.wins / d.trades * 100) : 0 })).sort((a, b) => b.pnl - a.pnl);
  const setupData = Object.entries(tradesBySetup).map(([name, d]) => ({ name, ...d, ba: d.trades > 0 ? Math.round(d.wins / d.trades * 100) : 0 })).sort((a, b) => b.pnl - a.pnl);
  const dirData = Object.entries(tradesByDirection).map(([name, d]) => ({ name, ...d, ba: d.trades > 0 ? Math.round(d.wins / d.trades * 100) : 0 })).sort((a, b) => b.pnl - a.pnl);

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-3 gap-4">
        {/* By Regime */}
        <div className="card">
          <h3 className="text-sm font-medium text-text-muted mb-3">P&L by Regime</h3>
          <BreakdownTable data={regimeData} />
        </div>

        {/* By Setup Grade */}
        <div className="card">
          <h3 className="text-sm font-medium text-text-muted mb-3">P&L by Setup Grade</h3>
          <BreakdownTable data={setupData} />
        </div>

        {/* By Engine Direction */}
        <div className="card">
          <h3 className="text-sm font-medium text-text-muted mb-3">P&L by Engine Direction</h3>
          <BreakdownTable data={dirData} />
        </div>
      </div>

      {/* Regime chart */}
      {regimeData.length > 0 && (
        <div className="card">
          <h3 className="text-sm font-medium text-text-muted mb-3">Regime P&L Comparison</h3>
          <ResponsiveContainer width="100%" height={220}>
            <BarChart data={regimeData} layout="vertical" margin={{ left: 120 }}>
              <XAxis type="number" tick={{ fontSize: 10, fill: 'var(--c-8b949e)' }} axisLine={false} tickLine={false} tickFormatter={v => '$' + v} />
              <YAxis type="category" dataKey="name" tick={{ fontSize: 11, fill: 'var(--c-a8b2be)' }} axisLine={false} tickLine={false} width={120} />
              <Tooltip contentStyle={ttStyle} formatter={v => [<span style={{ color: v >= 0 ? 'var(--c-3fb950)' : 'var(--c-f85149)', fontWeight: 600, fontFamily: 'JetBrains Mono' }}>{fmt$(v)}</span>, 'P&L']} />
              <ReferenceLine x={0} stroke="var(--c-30363d)" />
              <Bar dataKey="pnl" radius={[0, 4, 4, 0]}>
                {regimeData.map((d, i) => <Cell key={i} fill={d.pnl >= 0 ? 'var(--c-238636)' : 'var(--c-da3633)'} />)}
              </Bar>
            </BarChart>
          </ResponsiveContainer>
        </div>
      )}

      {/* Setup quality edge */}
      {setupData.filter(d => d.name !== 'No engine data').length > 0 && (
        <div className="card">
          <h3 className="text-sm font-medium text-text-muted mb-3">Does Setup Quality Predict Wins?</h3>
          <div className="grid grid-cols-4 gap-3">
            {['A+ Setup', 'A Setup', 'B Setup', 'No setup'].map(grade => {
              const d = setupData.find(s => s.name === grade);
              if (!d) return <div key={grade} className="p-3 rounded-lg border border-bg-border text-center text-text-faint text-xs">{grade}: no data</div>;
              return (
                <div key={grade} className="p-3 rounded-lg border border-bg-border">
                  <div className="text-xs text-text-muted text-center mb-1">{grade}</div>
                  <div className="mono text-lg font-bold text-center" style={{ color: pnlColor(d.pnl) }}>{fmt$(d.pnl)}</div>
                  <div className="flex justify-center gap-3 mt-1 text-[12px]">
                    <span className="text-text-muted">{d.trades}t</span>
                    <span className={d.ba >= 60 ? 'text-green' : d.ba >= 40 ? 'text-amber' : 'text-red'}>{d.ba}% BA</span>
                  </div>
                  <div className="mt-2 h-1.5 rounded-full bg-bg-border overflow-hidden flex">
                    <div className="bg-green h-full" style={{ width: `${d.ba}%` }} />
                    <div className="bg-red h-full" style={{ width: `${100 - d.ba}%` }} />
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

// ═══════════════════════════════════════════
//  DTE ANALYSIS
// ═══════════════════════════════════════════
function DTEAnalysis({ closed }) {
  // Group by DTE buckets
  const dteBuckets = { '0DTE': { min: 0, max: 0 }, '1-7 DTE': { min: 1, max: 7 }, '8-21 DTE': { min: 8, max: 21 },
    '22-45 DTE': { min: 22, max: 45 }, '46+ DTE': { min: 46, max: 9999 } };

  const byBucket = {};
  Object.keys(dteBuckets).forEach(k => { byBucket[k] = { pnl: 0, trades: 0, wins: 0 }; });

  closed.forEach(t => {
    if (t.dte === null) return;
    for (const [name, range] of Object.entries(dteBuckets)) {
      if (t.dte >= range.min && t.dte <= range.max) {
        byBucket[name].pnl += t.pnl;
        byBucket[name].trades++;
        if (t.wl === 'Win') byBucket[name].wins++;
        break;
      }
    }
  });

  const bucketData = Object.entries(byBucket)
    .filter(([_, d]) => d.trades > 0)
    .map(([name, d]) => ({ name, ...d, ba: d.trades > 0 ? Math.round(d.wins / d.trades * 100) : 0, avgPnl: d.trades > 0 ? d.pnl / d.trades : 0 }));

  // P&L vs DTE scatter (individual trades)
  const scatterData = closed.filter(t => t.dte !== null).map(t => ({
    dte: t.dte, pnl: t.pnl, strategy: t.strategy, underlying: t.underlying
  }));

  // Holding period analysis (entry to close)
  const holdingPeriod = {};
  closed.forEach(t => {
    if (!t.closeDate || !t.entryDate) return;
    const days = Math.ceil((t.closeDate - t.entryDate) / 86400000);
    const bucket = days === 0 ? '0d (same day)' : days <= 3 ? '1-3 days' : days <= 7 ? '4-7 days'
      : days <= 14 ? '8-14 days' : days <= 30 ? '15-30 days' : '31+ days';
    if (!holdingPeriod[bucket]) holdingPeriod[bucket] = { pnl: 0, trades: 0, wins: 0 };
    holdingPeriod[bucket].pnl += t.pnl;
    holdingPeriod[bucket].trades++;
    if (t.wl === 'Win') holdingPeriod[bucket].wins++;
  });
  const holdData = Object.entries(holdingPeriod)
    .map(([name, d]) => ({ name, ...d, ba: d.trades > 0 ? Math.round(d.wins / d.trades * 100) : 0 }));

  // DTE bucket × entry day-of-week heatmap (Mon-Fri)
  const HEAT_DOWS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'];
  const heat = {};
  Object.keys(dteBuckets).forEach(k => { heat[k] = HEAT_DOWS.map(() => ({ pnl: 0, trades: 0 })); });
  let heatTrades = 0;
  closed.forEach(t => {
    if (t.dte === null) return;
    const dow = t.entryDate.getDay();
    if (dow < 1 || dow > 5) return;
    for (const [name, range] of Object.entries(dteBuckets)) {
      if (t.dte >= range.min && t.dte <= range.max) {
        heat[name][dow - 1].pnl += t.pnl;
        heat[name][dow - 1].trades++;
        heatTrades++;
        break;
      }
    }
  });
  const heatMaxAbs = Math.max(1, ...Object.values(heat).flatMap(row => row.map(c => Math.abs(c.pnl))));
  const heatCellStyle = c => {
    if (c.trades === 0) return { background: 'transparent' };
    const alpha = 0.1 + 0.55 * (Math.abs(c.pnl) / heatMaxAbs);
    return { background: `color-mix(in srgb, var(--c-${c.pnl >= 0 ? '238636' : 'da3633'}) ${Math.round(alpha * 100)}%, transparent)` };
  };
  const fmtShort$ = n => Math.abs(n) >= 1000
    ? `${n < 0 ? '-' : ''}$${(Math.abs(n) / 1000).toFixed(1)}k`
    : fmt$(n, 0);

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-4">
        {/* DTE bucket performance */}
        <div className="card">
          <h3 className="text-sm font-medium text-text-muted mb-3">P&L by DTE at Entry</h3>
          {bucketData.length > 0 ? (
            <>
              <ResponsiveContainer width="100%" height={200}>
                <BarChart data={bucketData}>
                  <XAxis dataKey="name" tick={{ fontSize: 10, fill: 'var(--c-a8b2be)' }} axisLine={false} tickLine={false} />
                  <YAxis tick={{ fontSize: 10, fill: 'var(--c-8b949e)' }} axisLine={false} tickLine={false} tickFormatter={v => '$' + v} />
                  <Tooltip contentStyle={ttStyle} formatter={(v, n, p) => {
                    const d = p.payload;
                    return [<span style={{ color: v >= 0 ? 'var(--c-3fb950)' : 'var(--c-f85149)', fontWeight: 600, fontFamily: 'JetBrains Mono' }}>
                      {fmt$(v)} ({d.trades}t, {d.ba}% BA)
                    </span>, 'P&L'];
                  }} />
                  <ReferenceLine y={0} stroke="var(--c-30363d)" strokeDasharray="3 3" />
                  <Bar dataKey="pnl" radius={[4, 4, 0, 0]}>
                    {bucketData.map((d, i) => <Cell key={i} fill={d.pnl >= 0 ? 'var(--c-238636)' : 'var(--c-da3633)'} />)}
                  </Bar>
                </BarChart>
              </ResponsiveContainer>
              <BreakdownTable data={bucketData} />
            </>
          ) : (
            <div className="h-[200px] flex items-center justify-center text-text-faint text-sm">No DTE data available</div>
          )}
        </div>

        {/* Holding period */}
        <div className="card">
          <h3 className="text-sm font-medium text-text-muted mb-3">P&L by Holding Period</h3>
          {holdData.length > 0 ? (
            <BreakdownTable data={holdData} />
          ) : (
            <div className="h-[200px] flex items-center justify-center text-text-faint text-sm">Need close dates to analyse holding periods</div>
          )}
        </div>
      </div>

      {/* P&L vs DTE Scatter */}
      {scatterData.length > 3 && (
        <div className="card">
          <h3 className="text-sm font-medium text-text-muted mb-3">P&L vs DTE at Entry (each dot = one trade)</h3>
          <ResponsiveContainer width="100%" height={250}>
            <ScatterChart>
              <XAxis dataKey="dte" name="DTE" tick={{ fontSize: 10, fill: 'var(--c-a8b2be)' }} axisLine={false} tickLine={false} />
              <YAxis dataKey="pnl" name="P&L" tick={{ fontSize: 10, fill: 'var(--c-8b949e)' }} axisLine={false} tickLine={false} tickFormatter={v => '$' + v} />
              <ZAxis range={[30, 30]} />
              <Tooltip contentStyle={ttStyle} formatter={(v, name) => [
                <span style={{ fontFamily: 'JetBrains Mono', fontWeight: 600, color: name === 'P&L' ? (v >= 0 ? 'var(--c-3fb950)' : 'var(--c-f85149)') : 'var(--c-a8b2be)' }}>
                  {name === 'P&L' ? fmt$(v) : v}
                </span>, name
              ]} />
              <ReferenceLine y={0} stroke="var(--c-30363d)" strokeDasharray="3 3" />
              <Scatter data={scatterData.filter(d => d.pnl >= 0)} fill="var(--c-238636)" opacity={0.7} />
              <Scatter data={scatterData.filter(d => d.pnl < 0)} fill="var(--c-da3633)" opacity={0.7} />
            </ScatterChart>
          </ResponsiveContainer>
        </div>
      )}

      {/* DTE × Day-of-week heatmap */}
      <div className="card">
        <h3 className="text-sm font-medium text-text-muted mb-3">P&L Heatmap: DTE Bucket × Entry Day</h3>
        {heatTrades > 0 ? (
          <>
            <div className="grid gap-1" style={{ gridTemplateColumns: '90px repeat(5, 1fr)' }}>
              <div />
              {HEAT_DOWS.map(d => (
                <div key={d} className="text-center text-[12px] text-text-faint uppercase tracking-wider pb-1">{d}</div>
              ))}
              {Object.keys(dteBuckets).map(bucket => (
                <React.Fragment key={bucket}>
                  <div className="flex items-center text-xs text-text-muted font-medium">{bucket}</div>
                  {heat[bucket].map((c, i) => (
                    <div key={i} className="rounded-md border border-bg-border py-2 text-center" style={heatCellStyle(c)}
                      title={c.trades > 0 ? `${bucket} · ${HEAT_DOWS[i]}: ${fmt$(c.pnl)} over ${c.trades} trade${c.trades === 1 ? '' : 's'}` : 'No trades'}>
                      {c.trades > 0 ? (
                        <>
                          <div className="mono text-xs font-medium" style={{ color: pnlColor(c.pnl) }}>{fmtShort$(c.pnl)}</div>
                          <div className="text-[11px] text-text-faint">{c.trades}t</div>
                        </>
                      ) : (
                        <div className="text-text-faint text-xs">--</div>
                      )}
                    </div>
                  ))}
                </React.Fragment>
              ))}
            </div>
            <p className="text-[12px] text-text-faint mt-2">Cell colour intensity scales with total P&L. Weekend entries are excluded.</p>
          </>
        ) : (
          <div className="h-[120px] flex items-center justify-center text-text-faint text-sm">Need weekday trades with DTE data</div>
        )}
      </div>
    </div>
  );
}

// ═══════════════════════════════════════════
//  ROLLING STATS
// ═══════════════════════════════════════════
function RollingStats({ closed }) {
  // Rolling 10-trade win rate
  const rollingBA = [];
  const rollingPnl = [];
  const WINDOW = 10;

  for (let i = WINDOW - 1; i < closed.length; i++) {
    const window = closed.slice(i - WINDOW + 1, i + 1);
    const wins = window.filter(t => t.wl === 'Win').length;
    const pnl = window.reduce((s, t) => s + t.pnl, 0);
    const label = closed[i].entryDate.toLocaleDateString('en-AU', { day: 'numeric', month: 'short' });
    rollingBA.push({ label, ba: Math.round(wins / WINDOW * 100), idx: i });
    rollingPnl.push({ label, pnl: Math.round(pnl * 100) / 100, idx: i });
  }

  // Cumulative stats
  let cumWins = 0, cumTrades = 0;
  const cumBA = closed.map((t, i) => {
    cumTrades++;
    if (t.wl === 'Win') cumWins++;
    return {
      label: t.entryDate.toLocaleDateString('en-AU', { day: 'numeric', month: 'short' }),
      ba: Math.round(cumWins / cumTrades * 100),
      idx: i
    };
  });

  // Win/loss run distribution
  const runs = [];
  let currentRun = { type: '', count: 0 };
  closed.forEach(t => {
    if (t.wl === currentRun.type) {
      currentRun.count++;
    } else {
      if (currentRun.count > 0) runs.push({ ...currentRun });
      currentRun = { type: t.wl, count: 1 };
    }
  });
  if (currentRun.count > 0) runs.push(currentRun);

  const winRuns = runs.filter(r => r.type === 'Win').map(r => r.count);
  const lossRuns = runs.filter(r => r.type === 'Loss').map(r => r.count);
  const avgWinRun = winRuns.length > 0 ? (winRuns.reduce((s, v) => s + v, 0) / winRuns.length).toFixed(1) : 0;
  const avgLossRun = lossRuns.length > 0 ? (lossRuns.reduce((s, v) => s + v, 0) / lossRuns.length).toFixed(1) : 0;
  const maxWinRun = winRuns.length > 0 ? Math.max(...winRuns) : 0;
  const maxLossRun = lossRuns.length > 0 ? Math.max(...lossRuns) : 0;

  // Expectancy over time
  let cumPnl = 0;
  const expectancyCurve = closed.map((t, i) => {
    cumPnl += t.pnl;
    return { label: t.entryDate.toLocaleDateString('en-AU', { day: 'numeric', month: 'short' }), expectancy: Math.round(cumPnl / (i + 1) * 100) / 100, idx: i };
  });

  // Daily Sharpe / Sortino — aggregate closed P&L by close-date day.
  // Computed on daily $ P&L (not % returns), annualised with √252.
  const dailyPnl = {};
  closed.forEach(t => {
    if (!t.closeDate) return;
    const k = localISODate(t.closeDate);
    dailyPnl[k] = (dailyPnl[k] || 0) + t.pnl;
  });
  const dailyVals = Object.values(dailyPnl);
  const nDays = dailyVals.length;
  let sharpe = null, sortino = null;
  if (nDays >= 10) {
    const mean = dailyVals.reduce((s, v) => s + v, 0) / nDays;
    const std = Math.sqrt(dailyVals.reduce((s, v) => s + (v - mean) ** 2, 0) / (nDays - 1));
    const downStd = Math.sqrt(dailyVals.reduce((s, v) => s + Math.min(0, v) ** 2, 0) / nDays);
    if (std > 0) sharpe = mean / std * Math.sqrt(252);
    if (downStd > 0) sortino = mean / downStd * Math.sqrt(252);
  }

  // R-multiple histogram. True per-trade risk isn't recorded, so R is proxied
  // as pnl / |average losing trade| of the filtered set.
  const lossTrades = closed.filter(t => t.wl === 'Loss');
  const avgLossAbs = lossTrades.length > 0
    ? Math.abs(lossTrades.reduce((s, t) => s + t.pnl, 0) / lossTrades.length) : 0;
  let rData = [];
  if (avgLossAbs > 0) {
    const buckets = [];
    for (let b = -3; b < 2.99; b += 0.5) {
      const start = Math.round(b * 10) / 10;
      buckets.push({ start, label: `${start}R`, count: 0 });
    }
    closed.forEach(t => {
      const r = t.pnl / avgLossAbs;
      let idx = Math.floor((r + 3) / 0.5);
      if (idx < 0) idx = 0;
      if (idx >= buckets.length) idx = buckets.length - 1;
      buckets[idx].count++;
    });
    rData = buckets;
  }

  return (
    <div className="space-y-4">
      {/* KPIs */}
      <div className="grid grid-cols-4 gap-3">
        <MiniKPI label="Avg win streak" value={`${avgWinRun} trades`} sub={`Max: ${maxWinRun}`} cls="text-green" />
        <MiniKPI label="Avg loss streak" value={`${avgLossRun} trades`} sub={`Max: ${maxLossRun}`} cls="text-red" />
        <MiniKPI label="Current rolling BA" value={rollingBA.length > 0 ? `${rollingBA[rollingBA.length - 1].ba}%` : '--'} sub={`Last ${WINDOW} trades`} />
        <MiniKPI label="Expectancy/trade" value={closed.length > 0 ? fmt$(cumPnl / closed.length) : '--'}
          cls={cumPnl > 0 ? 'text-green' : 'text-red'} />
      </div>

      {/* Daily risk-adjusted KPIs */}
      <div className="grid grid-cols-4 gap-3">
        <MiniKPI label="Daily Sharpe (ann.)" value={sharpe !== null ? sharpe.toFixed(2) : '--'}
          sub={nDays >= 10 ? `${nDays} trading days` : 'Need 10+ trading days'}
          cls={sharpe !== null ? (sharpe >= 0 ? 'text-green' : 'text-red') : ''} />
        <MiniKPI label="Daily Sortino (ann.)" value={sortino !== null ? sortino.toFixed(2) : '--'}
          sub={nDays >= 10 ? `${nDays} trading days` : 'Need 10+ trading days'}
          cls={sortino !== null ? (sortino >= 0 ? 'text-green' : 'text-red') : ''} />
        <div className="col-span-2 flex items-center text-[12px] text-text-faint px-2">
          Sharpe/Sortino are computed on daily $ P&L (grouped by close date), not % returns, annualised with √252.
        </div>
      </div>

      <div className="grid grid-cols-2 gap-4">
        {/* Rolling win rate */}
        <div className="card">
          <h3 className="text-sm font-medium text-text-muted mb-3">Rolling {WINDOW}-Trade Win Rate</h3>
          {rollingBA.length > 2 ? (
            <ResponsiveContainer width="100%" height={200}>
              <LineChart data={rollingBA}>
                <XAxis dataKey="label" tick={{ fontSize: 9, fill: 'var(--c-8b949e)' }} axisLine={false} tickLine={false} />
                <YAxis tick={{ fontSize: 10, fill: 'var(--c-8b949e)' }} axisLine={false} tickLine={false} domain={[0, 100]} tickFormatter={v => v + '%'} />
                <Tooltip contentStyle={ttStyle} formatter={v => [<span style={{ color: v >= 50 ? 'var(--c-3fb950)' : 'var(--c-f85149)', fontWeight: 600, fontFamily: 'JetBrains Mono' }}>{v}%</span>, 'Win rate']} />
                <ReferenceLine y={50} stroke="var(--c-d29922)" strokeDasharray="3 3" label={{ value: '50%', fill: 'var(--c-d29922)', fontSize: 10 }} />
                <Line type="monotone" dataKey="ba" stroke="var(--c-2f81f7)" strokeWidth={2} dot={false} />
              </LineChart>
            </ResponsiveContainer>
          ) : (
            <div className="h-[200px] flex items-center justify-center text-text-faint text-sm">Need {WINDOW}+ trades for rolling stats</div>
          )}
        </div>

        {/* Cumulative win rate */}
        <div className="card">
          <h3 className="text-sm font-medium text-text-muted mb-3">Cumulative Win Rate Over Time</h3>
          {cumBA.length > 2 ? (
            <ResponsiveContainer width="100%" height={200}>
              <LineChart data={cumBA}>
                <XAxis dataKey="label" tick={{ fontSize: 9, fill: 'var(--c-8b949e)' }} axisLine={false} tickLine={false} />
                <YAxis tick={{ fontSize: 10, fill: 'var(--c-8b949e)' }} axisLine={false} tickLine={false} domain={[0, 100]} tickFormatter={v => v + '%'} />
                <Tooltip contentStyle={ttStyle} formatter={v => [<span style={{ color: v >= 50 ? 'var(--c-3fb950)' : 'var(--c-f85149)', fontWeight: 600, fontFamily: 'JetBrains Mono' }}>{v}%</span>, 'Cumulative BA']} />
                <ReferenceLine y={50} stroke="var(--c-d29922)" strokeDasharray="3 3" />
                <Line type="monotone" dataKey="ba" stroke="var(--c-3fb950)" strokeWidth={2} dot={false} />
              </LineChart>
            </ResponsiveContainer>
          ) : (
            <div className="h-[200px] flex items-center justify-center text-text-faint text-sm">Need more trades</div>
          )}
        </div>
      </div>

      <div className="grid grid-cols-2 gap-4">
        {/* Rolling P&L */}
        <div className="card">
          <h3 className="text-sm font-medium text-text-muted mb-3">Rolling {WINDOW}-Trade P&L</h3>
          {rollingPnl.length > 2 ? (
            <ResponsiveContainer width="100%" height={200}>
              <LineChart data={rollingPnl}>
                <XAxis dataKey="label" tick={{ fontSize: 9, fill: 'var(--c-8b949e)' }} axisLine={false} tickLine={false} />
                <YAxis tick={{ fontSize: 10, fill: 'var(--c-8b949e)' }} axisLine={false} tickLine={false} tickFormatter={v => '$' + v} />
                <Tooltip contentStyle={ttStyle} formatter={v => [<span style={{ color: v >= 0 ? 'var(--c-3fb950)' : 'var(--c-f85149)', fontWeight: 600, fontFamily: 'JetBrains Mono' }}>{fmt$(v)}</span>, `Last ${WINDOW} trades`]} />
                <ReferenceLine y={0} stroke="var(--c-30363d)" strokeDasharray="3 3" />
                <Line type="monotone" dataKey="pnl" stroke="var(--c-2f81f7)" strokeWidth={2} dot={false} />
              </LineChart>
            </ResponsiveContainer>
          ) : (
            <div className="h-[200px] flex items-center justify-center text-text-faint text-sm">Need {WINDOW}+ trades</div>
          )}
        </div>

        {/* Expectancy curve */}
        <div className="card">
          <h3 className="text-sm font-medium text-text-muted mb-3">Expectancy Per Trade Over Time</h3>
          {expectancyCurve.length > 2 ? (
            <ResponsiveContainer width="100%" height={200}>
              <LineChart data={expectancyCurve}>
                <XAxis dataKey="label" tick={{ fontSize: 9, fill: 'var(--c-8b949e)' }} axisLine={false} tickLine={false} />
                <YAxis tick={{ fontSize: 10, fill: 'var(--c-8b949e)' }} axisLine={false} tickLine={false} tickFormatter={v => '$' + v} />
                <Tooltip contentStyle={ttStyle} formatter={v => [<span style={{ color: v >= 0 ? 'var(--c-3fb950)' : 'var(--c-f85149)', fontWeight: 600, fontFamily: 'JetBrains Mono' }}>{fmt$(v)}</span>, 'Expectancy/trade']} />
                <ReferenceLine y={0} stroke="var(--c-30363d)" strokeDasharray="3 3" />
                <Line type="monotone" dataKey="expectancy" stroke="var(--c-d29922)" strokeWidth={2} dot={false} />
              </LineChart>
            </ResponsiveContainer>
          ) : (
            <div className="h-[200px] flex items-center justify-center text-text-faint text-sm">Need more trades</div>
          )}
        </div>
      </div>

      {/* R-multiple distribution */}
      <div className="card">
        <h3 className="text-sm font-medium text-text-muted mb-3">R-Multiple Distribution</h3>
        {rData.length > 0 ? (
          <>
            <ResponsiveContainer width="100%" height={220}>
              <BarChart data={rData}>
                <XAxis dataKey="label" tick={{ fontSize: 10, fill: 'var(--c-a8b2be)' }} axisLine={false} tickLine={false} interval={0} />
                <YAxis allowDecimals={false} tick={{ fontSize: 10, fill: 'var(--c-8b949e)' }} axisLine={false} tickLine={false} />
                <Tooltip contentStyle={ttStyle} labelStyle={{ color: 'var(--c-a8b2be)' }}
                  formatter={v => [<span style={{ color: 'var(--c-e6edf3)', fontWeight: 600, fontFamily: 'JetBrains Mono' }}>{v} trades</span>, 'Count']} />
                <Bar dataKey="count" radius={[3, 3, 0, 0]}>
                  {rData.map((d, i) => <Cell key={i} fill={d.start >= 0 ? 'var(--c-238636)' : 'var(--c-da3633)'} />)}
                </Bar>
              </BarChart>
            </ResponsiveContainer>
            <p className="text-[12px] text-text-faint mt-2">
              True per-trade risk isn't recorded, so R is proxied as trade P&L ÷ |average losing trade| ({fmt$(avgLossAbs)}) of the current filtered set.
              Buckets are 0.5R wide from -3R to +3R; outliers are clamped into the edge buckets.
            </p>
          </>
        ) : (
          <div className="h-[120px] flex items-center justify-center text-text-faint text-sm">Need at least one losing trade to size R</div>
        )}
      </div>
    </div>
  );
}

// ═══════════════════════════════════════════
//  SHARED COMPONENTS
// ═══════════════════════════════════════════
const ttStyle = { background: 'var(--c-161b22)', border: '1px solid var(--c-30363d)', borderRadius: 8, fontSize: 12 };

function MiniKPI({ label, value, sub, cls }) {
  return (
    <div className="kpi">
      <div className="kpi-label">{label}</div>
      <div className={`kpi-value ${cls || ''}`}>{value}</div>
      {sub && <div className="text-[12px] text-text-faint mt-0.5">{sub}</div>}
    </div>
  );
}

function BreakdownTable({ data }) {
  return (
    <div className="space-y-1.5 mt-2">
      {data.map((d, i) => (
        <div key={i} className="flex items-center gap-2 py-1.5 border-b border-bg-border last:border-0">
          <span className="text-xs text-text w-28 truncate font-medium">{d.name}</span>
          <div className="flex-1 h-1.5 rounded-full bg-bg-border overflow-hidden flex">
            <div className="bg-green h-full" style={{ width: `${d.ba}%` }} />
            <div className="bg-red h-full" style={{ width: `${100 - d.ba}%` }} />
          </div>
          <span className="mono text-[12px] w-8 text-right">{d.ba}%</span>
          <span className="text-[12px] text-text-faint w-8 text-right">{d.trades}t</span>
          <span className="mono text-xs w-14 text-right font-medium" style={{ color: pnlColor(d.pnl) }}>{fmt$(d.pnl)}</span>
        </div>
      ))}
    </div>
  );
}
