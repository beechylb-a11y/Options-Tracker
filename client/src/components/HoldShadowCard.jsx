import React, { useEffect, useMemo, useState } from 'react';
import { api } from '../utils/api';
import { holdSummary } from '../engine/holdShadow';

// After the target (Dec 2026): what each 45DTE winner would have made if it had been kept.
// The Mac keeps pricing every 45DTE ticket closed in profit before its 21-DTE close-by,
// every 30 minutes until it expires (engine/holdShadow.js, options.hold_shadows), so
// closing at the target can be judged on many trades, not on the one that ran on.
// Research: claude/45dte-early-profit-target-dec2026.md.
export const MIN_HITS = 30;

const money = v => v == null ? '—' : (v >= 0 ? '+$' : '−$') + Math.abs(Math.round(v)).toLocaleString('en-US');
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const day = y => { const s = String(y || ''); return s.length >= 8 ? `${+s.slice(6, 8)} ${MON[+s.slice(4, 6) - 1]}` : '—'; };
const tone = (v, ref) => v == null || ref == null ? '' : v > ref ? 'win' : v < ref ? 'loss' : '';
const strikes = legs => (legs || []).map(l => l.strike).sort((a, b) => a - b).join('/');

/** The read-out under the totals: too few, or which way the finished target hits lean. */
export function holdRead(s) {
  if (!s.n) return { tone: 'muted', text: s.watching ? `${s.watching} being priced — nothing finished yet. Each one finishes at its expiry.` : 'Nothing yet. The first one appears the next 45DTE mark after a winner closes before its close-by.' };
  const lead = s.ext > s.actual ? `letting them run to the next target would have made ${money(s.ext - s.actual)} more` : `closing at the target made ${money(s.actual - s.ext)} more than letting them run`;
  if (s.n < MIN_HITS) return { tone: 'muted', text: `${s.n} of ${MIN_HITS} target hits finished — too few to change the rule. So far ${lead}.` };
  return { tone: s.ext > s.actual ? 'amber' : 'ok', text: `${s.n} target hits finished: ${lead} (${s.extBetter} of ${s.n} better held). Worth a look at the default.` };
}

export default function HoldShadowCard({ account, rows: given }) {
  const [rows, setRows] = useState(given || null);
  const [err, setErr] = useState(null);
  useEffect(() => {
    if (given) { setRows(given); return; }
    let live = true;
    api.getHoldShadows(account).then(r => live && setRows(Array.isArray(r) ? r : [])).catch(e => live && setErr(e.message || 'Failed to load'));
    return () => { live = false; };
  }, [account, given]);
  const sum = useMemo(() => holdSummary(rows || [], { reason: 'target' }), [rows]);
  const read = holdRead(sum);
  if (err) return null;
  return (
    <div className="card mt-4" data-testid="hold-shadows">
      <div className="font-semibold mb-1">After the target — what holding would have made</div>
      <div className="text-text-muted text-xs mb-3" style={{ maxWidth: 820 }}>
        Every 45DTE trade closed in profit before its 21-DTE close-by keeps being priced from TWS every 30 minutes until it
        expires. <b>Extended</b> is the next target up (75% after a 50% target) or the close-by, whichever came first. Exits
        are filled at the touch, after commission. One trade can't settle close-versus-run; {MIN_HITS} finished target hits can.
      </div>
      {rows == null ? <div className="text-text-muted text-sm">Loading…</div> : (
        <>
          <table className="w-full text-sm mb-2" data-testid="hold-summary">
            <thead><tr className="text-text-faint text-[12px] uppercase tracking-wider">
              <th className="text-left py-1.5">Target hits finished</th><th className="text-right">Closed at target</th>
              <th className="text-right">Extended</th><th className="text-right">Held to close-by</th><th className="text-right">Held to expiry</th></tr></thead>
            <tbody><tr style={{ borderTop: '1px solid var(--c-21262d)' }}>
              <td className="py-1.5 mono">{sum.n}{sum.watching ? <span className="text-text-faint"> · {sum.watching} being priced</span> : null}</td>
              <td className="text-right mono">{sum.n ? money(sum.actual) : '—'}</td>
              <td className={'text-right mono ' + tone(sum.ext, sum.actual)}>{sum.n ? money(sum.ext) : '—'}{sum.n ? <span className="text-text-faint"> · {sum.extBetter} better</span> : null}</td>
              <td className={'text-right mono ' + tone(sum.d21, sum.actual)}>{sum.n ? money(sum.d21) : '—'}{sum.n ? <span className="text-text-faint"> · {sum.d21Better} better</span> : null}</td>
              <td className={'text-right mono ' + tone(sum.exp, sum.actual)}>{sum.n ? money(sum.exp) : '—'}{sum.n ? <span className="text-text-faint"> · {sum.expBetter} better</span> : null}</td>
            </tr></tbody>
          </table>
          <div data-testid="hold-read" className="text-sm mb-3" style={{ color: read.tone === 'amber' ? 'var(--c-d29922)' : read.tone === 'ok' ? 'var(--c-3fb950)' : 'var(--c-8b949e)' }}>{read.text}</div>
          {rows.length > 0 && (
            <div style={{ overflowX: 'auto' }}>
              <table className="w-full text-sm" data-testid="hold-rows">
                <thead><tr className="text-text-faint text-[12px] uppercase tracking-wider">
                  <th className="text-left py-1.5">Trade</th><th className="text-left pl-3">Closed</th><th className="text-right pl-3 whitespace-nowrap">Made</th>
                  <th className="text-right pl-3 whitespace-nowrap">Extended</th><th className="text-right pl-3 whitespace-nowrap">Close-by</th><th className="text-right pl-3 whitespace-nowrap">Expiry</th>
                  <th className="text-right pl-3 whitespace-nowrap">Worst after</th><th className="text-left pl-4 whitespace-nowrap">Now</th></tr></thead>
                <tbody>
                  {rows.map(r => {
                    const o = r.outcome || {};
                    const actual = Number(r.realised_pnl);
                    return (
                      <tr key={r.ticket_ref} style={{ borderTop: '1px solid var(--c-21262d)' }} data-testid={`hold-${r.ticket_ref}`}>
                        <td className="py-1.5">{r.underlying} {strikes(r.legs)} <span className="text-text-faint">{r.strategy} · exp {day(r.expiry)}{Number(r.contracts) > 1 ? ` · ${r.contracts} ct` : ''}</span></td>
                        <td className="pl-3 whitespace-nowrap">{day(r.closed_at)} <span className="text-text-faint">{r.close_reason === 'target' ? 'at target' : 'by hand'}</span></td>
                        <td className="text-right mono pl-3 whitespace-nowrap">{money(actual)}</td>
                        <td className={'text-right mono pl-3 whitespace-nowrap ' + tone(o.ext && o.ext.pnl, actual)} title={o.ext ? `${o.ext.reason}, ${day(o.ext.at)}` : 'not reached yet'}>{o.ext ? money(o.ext.pnl) : '—'}</td>
                        <td className={'text-right mono pl-3 whitespace-nowrap ' + tone(o.d21 && o.d21.pnl, actual)}>{o.d21 ? money(o.d21.pnl) : '—'}</td>
                        <td className={'text-right mono pl-3 whitespace-nowrap ' + tone(o.exp && o.exp.pnl, actual)}>{o.exp ? money(o.exp.pnl) : '—'}</td>
                        <td className={'text-right mono pl-3 whitespace-nowrap ' + (o.worst && o.worst.pnl < 0 ? 'loss' : '')}>{o.worst ? money(o.worst.pnl) : '—'}</td>
                        <td className="pl-4 text-text-muted">
                          {r.done ? 'finished' : o.now ? <>open {money(o.now.pnl)} <span className="text-text-faint">{day(o.now.at)}</span></> : 'waiting for the first mark'}
                          {o.late ? <span className="text-text-faint" title="Pricing started after the close; what happened in between isn't known"> · priced from {day(o.firstMark)}</span> : null}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </div>
  );
}
