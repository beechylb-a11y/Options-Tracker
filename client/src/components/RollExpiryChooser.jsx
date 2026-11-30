import React, { useEffect, useMemo, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { tradingSession } from '../engine/session';
import { buildRollOrder, priceRollOrder, fmtExp } from '../engine/rollOrder';
import { rollExpiryChoices, breakEvens, isoOf } from '../engine/rollExpiry';

// ── Where to roll out to (Dec 2026) ──
// The two listed monthly expiries nearest ~45 DTE after the one held, each priced from
// TWS as the whole roll at the strikes in the legs box (same strikes = out in time;
// change a strike first for up/down and out). Shows what each pays at mid and natural,
// the running credit after it and the new break-even; "Use" puts the date in the box.

const C = { text: 'var(--c-e6edf3)', muted: 'var(--c-8b949e)', faint: 'var(--c-6e7681)', border: 'var(--c-30363d)',
  green: 'var(--c-3fb950)', red: 'var(--c-f85149)', amber: 'var(--c-d29922)', blue: 'var(--c-58a6ff)' };
const H = { 'ngrok-skip-browser-warning': '1' };

async function getJson(fetchImpl, url, ms = 30000) {
  const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), ms);
  try { const r = await fetchImpl(url, { headers: H, signal: ctrl.signal }); return JSON.parse(await r.text()); }
  catch (e) { return { error: e.name === 'AbortError' ? 'timed out' : e.message }; }
  finally { clearTimeout(t); }
}

/** Price one candidate expiry: listed check, quotes, the roll at mid / natural, the position after. */
export async function priceChoice({ fetchImpl = fetch, bridgeUrl, underlying, legs, oldStrikes, strikes, choice }) {
  const order = buildRollOrder({ oldLegs: legs, oldStrikes, newStrikes: strikes, newExpiry: choice.expiry, lots: 1 });
  if (!order.legs.length) return { ...choice, error: 'nothing moves' };
  const ls = await getJson(fetchImpl, `${bridgeUrl}/api/listed-strikes?underlying=${encodeURIComponent(underlying)}&expiry=${choice.expiry}`, 35000);
  if (ls && !ls.error) {
    const missing = order.legs.filter(l => l.role === 'open' && !(l.right === 'C' ? ls.calls : ls.puts).includes(Number(l.strike)))
      .map(l => `${l.strike}${l.right}`);
    if (missing.length) return { ...choice, error: `${missing.join(', ')} not listed on ${fmtExp(choice.expiry)}` };
  }
  const g = await getJson(fetchImpl, `${bridgeUrl}/api/option-greeks?underlying=${encodeURIComponent(underlying)}&expiry=${choice.expiry}&legs=`
    + encodeURIComponent(JSON.stringify(order.legs.map(l => ({ strike: l.strike, right: l.right, qty: 1, expiry: l.expiry })))), 40000);
  if (!g || g.error || !Array.isArray(g.legs)) return { ...choice, error: `no quotes: ${(g && g.error) || 'no reply'}` };
  const price = priceRollOrder(order.legs, g.legs.map(x => (x && x.greeks) || {}), 1);
  if (!price.complete) return { ...choice, error: 'TWS gave no price for every leg' };
  const after = [...order.carried.map(l => ({ strike: Number(l.strike), right: l.right, qty: l.qty })),
    ...order.legs.filter(l => l.role === 'open').map(l => ({ strike: Number(l.strike), right: l.right, qty: l.action === 'SELL' ? -l.qty : l.qty }))];
  return { ...choice, price, after };
}

export default function RollExpiryChooser({ underlying, legs, oldStrikes, strikes, isCredit, basis, selected, onPick, fetchImpl = fetch, today }) {
  let bridgeUrl = '';
  try { bridgeUrl = (localStorage.getItem('bridgeUrl') || '').replace(/\/+$/, ''); } catch (e) { /* private mode */ }
  const [expirations, setExpirations] = useState(null);
  const [rows, setRows] = useState(null);
  const [status, setStatus] = useState('');
  const timer = useRef(null);
  const current = useMemo(() => (legs || []).reduce((m, l) => (String(l.expiry) > m ? String(l.expiry) : m), ''), [legs]);
  const nyToday = today || tradingSession().yyyymmdd;

  useEffect(() => {
    if (!bridgeUrl || !underlying) return undefined;
    let dead = false;
    getJson(fetchImpl, `${bridgeUrl}/api/option-chain?underlying=${encodeURIComponent(underlying)}`, 25000).then(d => {
      if (dead) return;
      if (d && Array.isArray(d.expirations)) setExpirations(d.expirations);
      else { setExpirations([]); setStatus(`No expiries from TWS: ${(d && d.error) || 'no reply'}`); }
    });
    return () => { dead = true; };
  }, [underlying, bridgeUrl]);   // eslint-disable-line react-hooks/exhaustive-deps

  const choices = useMemo(() => (expirations && current ? rollExpiryChoices({ expirations, currentExpiry: current, today: nyToday }) : []),
    [expirations, current, nyToday]);
  const key = JSON.stringify([choices.map(c => c.expiry), strikes]);

  async function run() {
    if (!choices.length || !legs || !legs.length) return;
    setStatus('Pricing the roll to each expiry from TWS…');
    const out = [];
    for (const c of choices) out.push(await priceChoice({ fetchImpl, bridgeUrl, underlying, legs, oldStrikes, strikes, choice: c }));
    setRows(out);
    setStatus(`Quotes ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })}`);
  }
  useEffect(() => {
    setRows(null);
    clearTimeout(timer.current);
    if (choices.length && legs && legs.length) timer.current = setTimeout(run, 600);
    return () => clearTimeout(timer.current);
  }, [key, legs]);   // eslint-disable-line react-hooks/exhaustive-deps

  if (!bridgeUrl || !legs || !legs.length || !current) return null;
  const pickedYmd = String(selected || '').replace(/-/g, '');
  return (
    <div data-testid="roll-expiry-chooser" style={{ marginBottom: 12, border: `1px solid ${C.border}`, borderRadius: 10, overflow: 'hidden' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '8px 12px', background: 'var(--c-161b22)', borderBottom: `1px solid ${C.border}`, flexWrap: 'wrap' }}>
        <b style={{ fontSize: 13.5, color: C.text }}>Where to roll out to</b>
        <span style={{ fontSize: 12, color: C.muted }}>listed monthlies nearest 45 days · at the strikes below · per combo</span>
        <button onClick={run} disabled={!choices.length} data-testid="roll-expiry-refresh" className="flex items-center gap-1"
          style={{ marginLeft: 'auto', fontSize: 12.5, color: C.blue }}><RefreshCw size={12} /> Refresh</button>
      </div>
      {!expirations ? <div style={{ padding: 12, fontSize: 12.5, color: C.muted }}>Asking TWS which expiries are listed…</div>
        : !choices.length ? <div style={{ padding: 12, fontSize: 12.5, color: C.muted }}>{status || `No listed expiry after ${fmtExp(current)}.`}</div>
        : (
          <div>
            {choices.map((c, i) => {
              const r = rows && rows[i];
              const p = r && r.price;
              const credit = p && p.mid >= 0;
              const total = p && Number.isFinite(basis) ? basis + p.mid : null;
              const bes = r && r.after && total != null ? breakEvens(r.after, total) : [];
              const picked = pickedYmd === c.expiry;
              const tone = !p ? C.muted : credit ? C.green : isCredit ? C.red : C.amber;
              return (
                <div key={c.expiry} data-testid="roll-expiry-row" data-expiry={c.expiry}
                  style={{ display: 'flex', alignItems: 'center', gap: 14, padding: '10px 12px', borderTop: i ? '1px solid var(--c-21262d)' : 'none',
                    background: picked ? 'color-mix(in srgb, var(--c-58a6ff) 8%, transparent)' : 'transparent', flexWrap: 'wrap' }}>
                  <div style={{ minWidth: 150 }}>
                    <div className="mono" style={{ fontSize: 14.5, fontWeight: 700, color: C.text }}>{fmtExp(c.expiry)}</div>
                    <div style={{ fontSize: 11.5, color: C.muted }}>{c.dte} days{c.extraDays != null ? ` · ${c.extraDays} more than ${fmtExp(current)}` : ''}{c.monthly ? '' : ' · weekly'}</div>
                  </div>
                  <div style={{ minWidth: 170 }} data-testid="roll-expiry-net">
                    {p ? (<>
                      <div className="mono" style={{ fontSize: 18, fontWeight: 800, color: tone }}>{Math.abs(p.mid).toFixed(2)} {credit ? 'CREDIT' : 'DEBIT'}</div>
                      <div style={{ fontSize: 11.5, color: C.faint }}>at mid · natural {p.natural >= 0 ? '' : '−'}{Math.abs(p.natural).toFixed(2)} · ${Math.abs(Math.round(p.mid * 100)).toLocaleString()} {credit ? 'in' : 'out'}</div>
                    </>) : <div style={{ fontSize: 12.5, color: r && r.error ? C.amber : C.muted }}>{r && r.error ? r.error : 'pricing…'}</div>}
                  </div>
                  <div style={{ flex: 1, minWidth: 180, fontSize: 12.5, color: C.muted, lineHeight: 1.5 }}>
                    {p && total != null && <>Running {total >= 0 ? 'credit' : 'debit'} <b className="mono" style={{ color: C.text }}>{Math.abs(total).toFixed(2)}</b>
                      {bes.length ? <> · break-even <b className="mono" style={{ color: C.text }}>{bes.map(b => b.toFixed(2)).join(' / ')}</b></> : null}</>}
                    {p && !credit && isCredit && <div style={{ color: C.red }}>Costs a debit: a new bet, not a repair. Close instead.</div>}
                  </div>
                  <button onClick={() => onPick && onPick(isoOf(c.expiry))} data-testid="roll-expiry-use"
                    style={{ padding: '6px 12px', borderRadius: 8, fontSize: 12.5, border: `1px solid ${picked ? 'var(--c-1f6feb)' : 'var(--c-9e6a03)'}`,
                      color: picked ? C.blue : 'var(--c-e3b341)', background: 'transparent' }}>{picked ? 'Chosen' : 'Use this date'}</button>
                </div>
              );
            })}
          </div>
        )}
      {status && expirations && choices.length > 0 && <div style={{ padding: '4px 12px 8px', fontSize: 11, color: C.faint }}>{status}</div>}
    </div>
  );
}
