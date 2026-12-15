// Analytics › Rolling stats › Risk-adjusted return (Dec 2026).
// Sharpe and Sortino on daily return on bankroll, flat days counted, above cash, set
// beside other risk assets over the same days (utils/riskRatios.js), with the likely
// range of each ratio and a rolling 30-day trend. Benchmark closes come from the
// bridge's /api/benchmarks and are kept per browser for 12 hours, so the panel still
// reads when the Mac is asleep.
import { useEffect, useMemo, useState } from 'react';
import { LineChart, Line, XAxis, YAxis, Tooltip, ResponsiveContainer, ReferenceLine, ReferenceArea } from 'recharts';
import { compare, monthsNeeded, BOOK_COLOR, ROLL_WINDOW, MIN_DAYS } from '../utils/riskRatios';

const CACHE_KEY = 'benchBars.v1';
const CACHE_MS = 12 * 3600 * 1000;
const C = { muted: 'var(--c-8b949e, #8b949e)', amber: '#f0d37c', track: 'rgba(128,128,128,.28)' };
const f2 = v => (v == null || !Number.isFinite(v) ? '--' : v.toFixed(2));
const f1 = v => (v == null || !Number.isFinite(v) ? '' : v.toFixed(1));
const dm = d => { const [y, m, dd] = String(d).split('-'); return new Date(Date.UTC(+y, +m - 1, +dd, 12)).toLocaleDateString('en-AU', { day: 'numeric', month: 'short', timeZone: 'UTC' }); };

function readCache() {
  try { const j = JSON.parse(localStorage.getItem(CACHE_KEY) || 'null'); return j && j.series ? j : null; } catch (e) { return null; }
}

/** Benchmark closes from the bridge. → { series, at, stale, error, loading } */
export function useBenchmarks(bridgeUrl, months) {
  const [state, setState] = useState(() => { const c = readCache(); return { series: c ? c.series : null, at: c ? c.at : null, months: c ? c.months : 0, error: null, loading: false }; });
  useEffect(() => {
    const c = readCache();
    const fresh = c && c.months >= months && Date.now() - new Date(c.at).getTime() < CACHE_MS;
    if (fresh || !bridgeUrl) return undefined;
    let dead = false;
    setState(s => ({ ...s, loading: true }));
    (async () => {
      try {
        const r = await fetch(`${bridgeUrl.replace(/\/+$/, '')}/api/benchmarks?months=${months}`, { headers: { 'ngrok-skip-browser-warning': '1' } });
        const txt = await r.text();
        let j; try { j = JSON.parse(txt); } catch (e) { j = { error: txt.trim().startsWith('<') ? 'the bridge has no benchmark route yet: pull and restart it on the Mac' : txt.slice(0, 120) }; }
        if (dead) return;
        if (j.error || !j.series) { setState(s => ({ ...s, loading: false, error: j.error || 'no benchmark data' })); return; }
        try { localStorage.setItem(CACHE_KEY, JSON.stringify({ series: j.series, at: j.at, months: j.months })); } catch (e) { /* private mode */ }
        setState({ series: j.series, at: j.at, months: j.months, error: null, loading: false });
      } catch (e) { if (!dead) setState(s => ({ ...s, loading: false, error: e.message })); }
    })();
    return () => { dead = true; };
  }, [bridgeUrl, months]);
  return state;
}

function Ruler({ value, range, marks }) {
  const pts = [value, ...marks.map(m => m.v)].filter(v => v != null && Number.isFinite(v));
  const lo = Math.min(-1, Math.floor(Math.min(...pts)));
  const hi = Math.max(3, Math.ceil(Math.max(...pts) + 1));
  const pos = v => Math.max(0, Math.min(100, (v - lo) / (hi - lo) * 100));
  const step = hi - lo > 12 ? 2 : 1;
  const ticks = []; for (let t = lo; t <= hi; t += step) ticks.push(t);
  const sorted = [...marks].filter(m => m.v != null && Number.isFinite(m.v)).sort((a, b) => b.v - a.v);
  const rLo = range ? pos(range[0]) : null;
  const rHi = range ? pos(range[1] == null ? hi : range[1]) : null;
  return (
    <div className="mt-5" data-testid="ratio-ruler">
      <div className="relative mx-3" style={{ height: 34 }}>
        {ticks.map(t => <span key={t} className="absolute text-[11px]" style={{ left: `${pos(t)}%`, top: -14, transform: 'translateX(-50%)', color: C.muted }}>{t}</span>)}
        <div className="absolute left-0 right-0 rounded-full" style={{ top: 8, height: 10, background: C.track }} />
        {range && <div className="absolute rounded-full" title="Likely range (95%)" style={{ left: `${rLo}%`, width: `${Math.max(0, rHi - rLo)}%`, top: 10, height: 6, background: 'rgba(155,232,180,.38)' }} />}
        {sorted.map(m => <div key={m.id} className="absolute rounded-full" title={`${m.label} ${f2(m.v)}`} style={{ left: `${pos(m.v)}%`, top: 2, width: 4, height: 22, marginLeft: -2, background: m.color }} />)}
        {value != null && <div className="absolute rounded-full" title="This book" style={{ left: `${pos(value)}%`, top: 1, width: 24, height: 24, marginLeft: -12, background: BOOK_COLOR, border: '3px solid #fff', boxSizing: 'border-box' }} />}
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-1 text-[12px]">
        {sorted.map(m => (
          <div key={m.id} className="flex items-center justify-between gap-2">
            <span className="truncate"><span className="inline-block rounded-full mr-1.5" style={{ width: 8, height: 8, background: m.color }} />{m.label}</span>
            <b className="font-mono">{f2(m.v)}</b>
          </div>
        ))}
      </div>
    </div>
  );
}

function RatioCard({ title, what, value, range, marks, days, testid }) {
  const early = days < 120;
  const rangeTxt = range ? `${f1(range[0])} to ${range[1] == null ? 'no upper limit' : f1(range[1])}` : null;
  const beats = marks.filter(m => m.v != null && value != null && value > m.v).length;
  const have = marks.filter(m => m.v != null).length;
  return (
    <div className="card" data-testid={testid}>
      <div className="flex items-baseline justify-between gap-3 flex-wrap">
        <h3 className="text-sm font-medium text-text-muted">{title}</h3>
        <span className="text-[12px] text-text-faint">{days} trading days · annualised</span>
      </div>
      <div className="flex items-baseline gap-3 flex-wrap mt-1">
        <span className={`kpi-value ${value == null ? '' : value >= 0 ? 'text-green' : 'text-red'}`} style={{ fontSize: 40, lineHeight: 1.1 }}>{f2(value)}</span>
        {rangeTxt && <span className="text-[12px] rounded-full px-2.5 py-0.5" style={{ color: C.amber, border: '1px solid rgba(240,211,124,.6)' }} data-testid={`${testid}-range`}>{early ? 'Early · ' : ''}likely range {rangeTxt}</span>}
      </div>
      <p className="text-[12px] text-text-faint mt-1">
        {what}{value != null && have > 0 ? ` Ahead of ${beats} of ${have} benchmarks over the same days.` : ''}
        {range && range[0] < 0 && value > 0 ? ' The range still reaches below zero.' : ''}
      </p>
      {value == null
        ? <div className="text-[12px] text-text-faint mt-3">Need {MIN_DAYS}+ trading days{title.startsWith('Sortino') ? ' and at least one losing day' : ''}.</div>
        : <Ruler value={value} range={range} marks={marks} />}
    </div>
  );
}

const TREND = [
  { id: 'you', label: 'This book', color: BOOK_COLOR, w: 3 },
  { id: 'shares', label: 'US shares', color: '#9cc2ff', w: 1.8 },
  { id: 'putwrite', label: 'Option selling (PutWrite)', color: '#f0d37c', w: 1.8, dash: '6 5' },
  { id: 'es', label: 'Long ES', color: '#8fd6d0', w: 1.4, dash: '2 4' },
];

/**
 * events: [{ date, pnl }] closed P&L by close date · bankroll: starting bankroll ($)
 * bench: { series, at, error, loading } from useBenchmarks (passed in so tests can feed it)
 * today: 'YYYY-MM-DD'
 */
export default function RiskRatioPanel({ events = [], bankroll = 0, bench = {}, today, hasBridge = true }) {
  const [metric, setMetric] = useState('Sharpe');
  const r = useMemo(() => compare({ events, bankroll, series: bench.series || null, today }), [events, bankroll, bench.series, today]);
  const marks = key => r.rows.filter(x => !x.missing).map(x => ({ id: x.id, label: x.label, color: x.color, v: x[key] }));
  const trendLines = TREND.filter(t => t.id === 'you' || r.trend.some(p => p[t.id + metric] != null));
  const longRun = r.rows.filter(x => x.longRun).map(x => x.longRun.sharpe);
  const notes = [];
  if (r.base === 'dollars') notes.push('No bankroll is set for this account, so the book is measured on dollars a day and not above cash. Set the bankroll in Settings › Accounts.');
  else if (!r.cashUsed) notes.push('No cash-rate series yet, so the book is not measured above cash.');
  if (!r.haveBench) notes.push(bench.loading ? 'Asking TWS for benchmark closes…'
    : !hasBridge ? 'Benchmarks need the TWS bridge: set its URL in Settings.'
    : `Benchmarks not loaded${bench.error ? ` (${bench.error})` : ''}. Flat days are counted on a Mon–Fri calendar until they are.`);
  const missing = r.rows.filter(x => x.missing);
  return (
    <div className="space-y-4" data-testid="risk-ratio-panel">
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <RatioCard testid="sharpe-card" title="Sharpe ratio" what="Return per unit of all volatility." value={r.you.sharpe} range={r.you.sharpeRange} marks={marks('sharpe')} days={r.days} />
        <RatioCard testid="sortino-card" title="Sortino ratio" what="Return per unit of losing-day volatility only." value={r.you.sortino} range={r.you.sortinoRange} marks={marks('sortino')} days={r.days} />
      </div>
      {notes.length > 0 && <div className="text-[12px]" style={{ color: C.amber }} data-testid="ratio-notes">{notes.join(' ')}</div>}

      <div className="card">
        <div className="flex items-center justify-between gap-3 flex-wrap mb-2">
          <h3 className="text-sm font-medium text-text-muted">Trend · rolling {ROLL_WINDOW} trading days</h3>
          <div className="flex border border-bg-border rounded-lg overflow-hidden" role="group" aria-label="Ratio shown">
            {['Sharpe', 'Sortino'].map(m => (
              <button key={m} type="button" onClick={() => setMetric(m)} aria-pressed={metric === m}
                className={`px-3 py-1.5 text-xs font-medium ${metric === m ? 'bg-accent text-white' : 'text-text-muted hover:text-text hover:bg-bg-hover'}`}>{m}</button>
            ))}
          </div>
        </div>
        {r.trend.length > 2 ? (
          <>
            <div className="flex gap-4 flex-wrap text-[12px] mb-1">
              {trendLines.map(t => <span key={t.id}><span className="inline-block align-middle mr-1.5" style={{ width: 18, borderTop: `3px ${t.dash ? 'dashed' : 'solid'} ${t.color}` }} />{t.label}</span>)}
              {metric === 'Sharpe' && longRun.length > 1 && <span className="text-text-faint">Shaded: published long-run Sharpe of shares, managed futures and option selling ({f2(Math.min(...longRun))} to {f2(Math.max(...longRun))})</span>}
            </div>
            <ResponsiveContainer width="100%" height={240}>
              <LineChart data={r.trend}>
                <XAxis dataKey="date" tickFormatter={dm} tick={{ fontSize: 9, fill: '#484f58' }} axisLine={false} tickLine={false} minTickGap={40} />
                <YAxis tick={{ fontSize: 10, fill: '#484f58' }} axisLine={false} tickLine={false} tickFormatter={v => v.toFixed(0)} />
                <Tooltip labelFormatter={dm} formatter={(v, name) => [f2(v), name]} contentStyle={{ background: '#161b22', border: '1px solid #30363d', borderRadius: 8, fontSize: 12 }} />
                {metric === 'Sharpe' && longRun.length > 1 && <ReferenceArea y1={Math.min(...longRun)} y2={Math.max(...longRun)} fill="#8b949e" fillOpacity={0.25} />}
                <ReferenceLine y={0} stroke="#30363d" strokeDasharray="3 3" />
                {trendLines.slice().reverse().map(t => <Line key={t.id} type="monotone" name={t.label} dataKey={t.id + metric} stroke={t.color} strokeWidth={t.w} strokeDasharray={t.dash} dot={false} connectNulls />)}
              </LineChart>
            </ResponsiveContainer>
          </>
        ) : <div className="h-[120px] flex items-center justify-center text-text-faint text-sm">Need {ROLL_WINDOW + 2}+ trading days for a trend ({r.days} so far)</div>}
      </div>

      <div className="card">
        <h3 className="text-sm font-medium text-text-muted mb-2">Against other risk assets</h3>
        <div className="overflow-x-auto">
          <table className="w-full text-[13px]" style={{ minWidth: 560 }} data-testid="ratio-table">
            <thead>
              <tr className="text-text-faint text-[12px]">
                <th className="text-left font-medium py-1.5 pr-3">Asset</th>
                <th className="text-right font-medium py-1.5 px-3">Sharpe · same {r.days} days</th>
                <th className="text-right font-medium py-1.5 px-3">Sortino · same {r.days} days</th>
                <th className="text-right font-medium py-1.5 pl-3">Sharpe · long run</th>
              </tr>
            </thead>
            <tbody>
              <tr className="border-t border-bg-border">
                <td className="py-2 pr-3"><span className="inline-block rounded-full mr-2" style={{ width: 8, height: 8, background: BOOK_COLOR }} />This book</td>
                <td className="text-right font-mono px-3">{f2(r.you.sharpe)}</td>
                <td className="text-right font-mono px-3">{f2(r.you.sortino)}</td>
                <td className="text-right pl-3 text-text-faint">—</td>
              </tr>
              {r.rows.map(x => (
                <tr key={x.id} className="border-t border-bg-border">
                  <td className="py-2 pr-3"><span className="inline-block rounded-full mr-2" style={{ width: 8, height: 8, background: x.color }} />{x.label}{x.via && <span className="text-text-faint"> · {x.via}</span>}</td>
                  <td className="text-right font-mono px-3">{x.missing ? '—' : f2(x.sharpe)}</td>
                  <td className="text-right font-mono px-3">{x.missing ? '—' : f2(x.sortino)}</td>
                  <td className="text-right font-mono pl-3" title={x.longRun ? x.longRun.note : 'No sourced figure'}>{x.longRun ? f2(x.longRun.sharpe) : '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="text-[12px] text-text-faint mt-3" style={{ maxWidth: '84ch' }}>
          Daily return on bankroll, a day with no close counted as 0%, {r.cashUsed ? `above cash (${r.cashVia})` : 'cash rate not subtracted'}, annualised with √252
          {r.from ? `, ${dm(r.from)} to ${dm(r.to)} (${r.activeDays} days with a close)` : ''}. Benchmarks use the same days and the same formula, from TWS daily closes
          {bench.at ? ` pulled ${new Date(bench.at).toLocaleString('en-AU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}` : ''}.
          Long run: published figures (hover for the source); a dash means none is sourced.
          {missing.length > 0 ? ` No data for: ${missing.map(m => m.label).join(', ')}.` : ''}
        </p>
      </div>
    </div>
  );
}

export { monthsNeeded };
