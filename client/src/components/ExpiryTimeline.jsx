import React, { useEffect, useRef, useState } from 'react';
import { fmtDay, fmtDow } from '../utils/expiryTimeline';
import '../styles/expiry.css';

// ── Expiring tab: timeline (Dec 2026) ──
// One lane per open trade across whole weeks from today's Monday: hold window to the
// close-by (white pin), the stretch past the close hatched amber, the expiry as a
// diamond. Macro events draw a red line through every lane, market closures hatch
// their day, and past the date the event calendar stops the track is marked "events
// not loaded" so a quiet week can't pass for a clear one.

const pct = v => `${(v * 100).toFixed(3)}%`;
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;

/** Events close together share one chip (FOMC 9 · CPI 10). */
export function clusterEvents(events, gap = 0.04) {
  const out = [];
  for (const e of events) {
    const last = out[out.length - 1];
    if (last && e.at - last.first < gap) { last.items.push(e); last.last = e.at; last.big = last.big || e.big; }
    else out.push({ at: e.at, first: e.at, last: e.at, big: e.big, items: [e] });
  }
  return out.map(c => ({ ...c, at: (c.at + c.last) / 2, label: c.items.map(e => `${e.short} ${+e.ymd.slice(6)}`).join(' · ') }));
}

function lookLines(model) {
  const out = [];
  const byMove = {};
  for (const l of model.lanes) if (l.moved) (byMove[l.moved.from] = byMove[l.moved.from] || []).push(l);
  for (const [from, ls] of Object.entries(byMove)) {
    const l = ls[0];
    const why = l.moved.reason === 'weekend' ? `${fmtDay(from)} is a weekend` : `${fmtDay(from)}, when the market is closed (${l.moved.reason})`;
    out.push(`${ls.map(x => x.underlying).join(', ')}: the ${l.closeDte}-DTE close-by falls on ${why}. Moved to ${fmtDow(l.closeBy)}${l.earlyClose ? ` (${l.earlyClose} close)` : ''}.`);
  }
  for (const l of model.lanes) {
    if (l.expired) out.push(`${l.underlying} ${l.strategy}: expired ${fmtDay(l.expiry)} — record the close.`);
    else if (l.pastClose) out.push(`${l.underlying} ${l.strategy}: past its ${l.closeDte}-DTE close (${fmtDay(l.closeBy)}) — manage or close.`);
    else if (!l.expiry) out.push(`${l.underlying} ${l.strategy}: expiry not known — log the legs, or open it with the bridge on.`);
  }
  return out;
}

function Lane({ l, model, onOpen }) {
  const { x } = l;
  const end = x.close != null ? x.close : x.expiry;
  const tone = l.expired || l.pastClose ? 'red' : l.daysToClose != null && l.daysToClose <= 5 ? 'amber' : l.moved || l.earlyClose ? 'red' : '';
  const sub = [
    l.daysToClose != null && l.daysToClose >= 0 ? `${l.daysToClose}d` : null,
    l.eventsBefore.length ? `${l.eventsBefore.length}${l.blindBefore ? '+' : ''} event${l.eventsBefore.length === 1 && !l.blindBefore ? '' : 's'} before` : l.blindBefore ? 'events not loaded' : null,
  ].filter(Boolean).join(' · ');
  const title = [`${l.underlying} ${l.strategy}`, l.legs, l.entry ? `opened ${fmtDay(l.entry)}` : null,
    l.closeBy ? `close by ${fmtDow(l.closeBy)}${l.closeDte ? ` (${l.closeDte} DTE)` : ''}` : null,
    l.expiry ? `expires ${fmtDow(l.expiry)}` : null,
    l.eventsBefore.length ? `before the close: ${l.eventsBefore.map(e => `${e.short} ${fmtDay(e.ymd)}`).join(', ')}` : null].filter(Boolean).join('\n');
  return (
    <div className={`xt-row xt-lane${onOpen ? ' xt-click' : ''}`} data-testid="xt-lane" title={title}
      role={onOpen ? 'button' : undefined} tabIndex={onOpen ? 0 : undefined}
      onClick={onOpen ? () => onOpen(l) : undefined} onKeyDown={onOpen ? e => { if (e.key === 'Enter') onOpen(l); } : undefined}>
      <div className="xt-lab">
        <b>{l.underlying} <span>{l.strategy}</span></b>
        <small className={l.working ? 'xt-violet' : ''}>{l.working ? 'working order · not filled' : `${l.account || ''}${l.qtyOpen ? ` · ${l.qtyOpen} ct` : ''}`}</small>
      </div>
      <div className="xt-track">
        {model.closed.map(c => <i key={c.ymd} className="xt-closed" style={{ left: pct(c.at), width: pct(1 / model.span) }} />)}
        {model.blindAt != null && <i className="xt-blind" style={{ left: pct(model.blindAt), right: 0 }} />}
        {model.events.filter(e => e.big).map(e => <i key={e.ymd + e.kind} className="xt-evline" style={{ left: pct(e.at) }} />)}
        {end != null && <i className={`xt-hold${l.timeSpread ? ' v' : ''}${l.working ? ' w' : ''}${x.cutLeft ? ' cut' : ''}`} style={{ left: pct(x.from), width: pct(Math.max(0, end - x.from)) }} />}
        {x.close != null && x.expiry != null && x.expiry > x.close && <i className="xt-zone" style={{ left: pct(x.close), width: pct(x.expiry - x.close) }} />}
        {x.close != null && l.closeBy !== l.expiry && <i className={`xt-pin${l.working ? ' xt-violet-bg' : ''}`} style={{ left: pct(x.close) }} />}
        {x.expiry != null && !x.cutRight && <i className={`xt-dia${l.working ? ' w' : ''}`} style={{ left: pct(x.expiry) }} />}
        {x.cutRight && <span className="xt-more">expiry {fmtDay(l.expiry)} →</span>}
        {l.moved && <span className="xt-flag" style={{ left: pct(Math.min(0.97, x.close + 1 / model.span)) }}>{fmtDay(l.moved.from)} closed</span>}
        <i className="xt-todayline" style={{ left: pct(model.today) }} />
      </div>
      <div className="xt-right">
        <span className={`xt-d ${tone ? 'xt-' + tone : ''}${l.working ? ' xt-violet' : ''}`}>
          {l.expired ? `expired ${fmtDay(l.expiry)}` : l.closeBy ? (l.closeBy === l.expiry ? `expires ${fmtDay(l.expiry)}` : `close ${fmtDay(l.closeBy)}`) : 'expiry not known'}
        </span>
        <small title={l.blindBefore ? `The event calendar stops ${fmtDay(model.blindFrom)}: events after that are not checked` : undefined}>{sub}</small>
      </div>
    </div>
  );
}

export default function ExpiryTimeline({ model, onOpen = null }) {
  const { kpis } = model;
  const known = model.lanes.filter(l => l.expiry);
  const unknown = model.lanes.filter(l => !l.expiry);
  const look = lookLines(model);
  // Chips need ~90px each: cluster by pixels, so a narrow card merges more.
  const axisRef = useRef(null);
  const [axisW, setAxisW] = useState(800);
  useEffect(() => {
    const el = axisRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(([e]) => { if (e.contentRect.width) setAxisW(e.contentRect.width); });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const evClusters = clusterEvents(model.events, Math.max(0.04, 90 / axisW));
  return (
    <div className="xt" data-testid="expiry-timeline">
      <div className="xt-kpis">
        <div className="xt-kpi" data-testid="xt-kpi-close"><small>Next close-by</small>
          <b>{kpis.nextClose ? fmtDow(kpis.nextClose.ymd) : '—'}</b>
          <span>{kpis.nextClose ? [plural(kpis.nextClose.n, 'trade'), `in ${kpis.nextClose.days}d`, kpis.nextClose.earlyClose ? `${kpis.nextClose.earlyClose} close` : null].filter(Boolean).join(' · ') : 'nothing to close'}</span></div>
        <div className="xt-kpi" data-testid="xt-kpi-exp"><small>Next expiry</small>
          <b>{kpis.nextExpiry ? fmtDow(kpis.nextExpiry.ymd) : '—'}</b>
          <span>{kpis.nextExpiry ? `${plural(kpis.nextExpiry.n, 'trade')} · in ${kpis.nextExpiry.days}d` : ''}</span></div>
        <div className="xt-kpi" data-testid="xt-kpi-events"><small>Events before the next close-by</small>
          <b className={kpis.eventsBeforeClose.length ? 'xt-redsoft' : ''}>{kpis.nextClose ? kpis.eventsBeforeClose.length : '—'}</b>
          <span>{kpis.eventsBeforeClose.map(e => e.short).join(' · ') || (kpis.nextClose ? 'none scheduled' : '')}</span></div>
        <div className={`xt-kpi${kpis.look.length ? ' alert' : ''}`} data-testid="xt-kpi-look"><small>Needs a look</small>
          <b className={kpis.look.length ? 'xt-red' : ''}>{kpis.look.length}</b>
          <span>{kpis.look.length ? kpis.look.map(l => l.underlying).join(' · ') : 'all on plan'}</span></div>
      </div>

      <div className="xt-row xt-axisrow">
        <div className="xt-lab" />
        <div className="xt-axis" ref={axisRef}>
          {evClusters.map(c => <span key={c.label} className={`xt-ev${c.big ? '' : ' g'}${c.items.every(e => e.past) ? ' past' : ''}`} style={{ left: pct(c.at) }}
            title={c.items.map(e => `${e.label} ${fmtDow(e.ymd)}${e.time ? ' ' + e.time + ' ET' : ''}`).join('\n')}>{c.label}</span>)}
          {model.closed.map(c => <span key={c.ymd} className="xt-hol" style={{ left: pct(c.at + 0.5 / model.span) }} title={`${c.name} · market closed`}>{c.name.replace(/’s Day| Jr\. Day|’s Birthday/, '').replace('Martin Luther King', 'MLK')}</span>)}
          {model.blindAt != null && <span className="xt-blindlab" style={{ left: pct(model.blindAt) }}
            title={model.gaps.map(g => `${g.name}: not scheduled after ${fmtDay(g.after)}`).join('\n')}>events not loaded →</span>}
          {model.ticks.filter(t => Math.abs(t.at - model.today) >= 0.04).map(t => <span key={t.ymd} className={`xt-wk${t.at === 1 ? ' last' : ''}`} style={{ left: pct(t.at) }}>{t.label}</span>)}
          <span className="xt-wk xt-todaylab" style={{ left: pct(model.today) }}>today</span>
          <i className="xt-todaytick" style={{ left: pct(model.today) }} />
        </div>
        <div className="xt-right" />
      </div>
      {known.map(l => <Lane key={l.key} l={l} model={model} onOpen={onOpen} />)}
      {unknown.length > 0 && <div className="xt-unknown">Expiry not known: {unknown.map(l => `${l.underlying} ${l.strategy}`).join(', ')} — log the legs, or open it with the bridge on.</div>}

      <div className="xt-legend">
        <span><i className="lg-hold" />hold window</span>
        <span><i className="lg-pin" />close-by (21 DTE; 7 on a time spread's front leg)</span>
        <span><i className="lg-zone" />past the close</span>
        <span><i className="lg-dia" />expiry</span>
        <span><i className="lg-ev" />macro event</span>
        <span><i className="lg-closed" />market closed</span>
        {model.blindAt != null && <span><i className="lg-blind" />events not loaded</span>}
      </div>
      {look.length > 0 && <div className="xt-note" data-testid="xt-look">{look.map(t => <div key={t}>{t}</div>)}</div>}
    </div>
  );
}
