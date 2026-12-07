import React from 'react';
import { fmtDay, fmtDow } from '../utils/expiryTimeline';
import '../styles/expiry.css';

// ── Expiring tab: calendar (Dec 2026) ──
// The same model as the timeline, as trading days Monday to Friday: close-bys as
// filled pills, expiries outlined, macro events in red, closures hatched, days past
// the end of the event calendar striped "events not loaded".

const DOW = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'];

function Pill({ l, kind, onOpen }) {
  const cls = kind === 'close' ? `xc-close${l.timeSpread ? ' v' : ''}${l.working ? ' w' : ''}` : `xc-exp${l.working ? ' w' : ''}`;
  const title = `${l.underlying} ${l.strategy}${l.legs ? ' · ' + l.legs : ''}\n${kind === 'close' ? `close by ${fmtDow(l.closeBy)}${l.moved ? ` (moved from ${fmtDay(l.moved.from)})` : ''}` : `expires ${fmtDow(l.expiry)}`}${l.working ? '\nworking order, not filled' : ''}`;
  return (
    <button type="button" className={`xc-pill ${cls}`} title={title} onClick={onOpen ? () => onOpen(l) : undefined} disabled={!onOpen}>
      {l.underlying} {kind === 'close' ? 'close' : 'expiry'}
    </button>
  );
}

export default function ExpiryCalendar({ model, onOpen = null }) {
  return (
    <div className="xc" data-testid="expiry-calendar">
      <div className="xc-grid">
        <div />
        {DOW.map(d => <div key={d} className="xc-dow">{d}</div>)}
        {model.days.map(week => (
          <React.Fragment key={week[0].ymd}>
            <div className="xc-wk">{fmtDay(week[0].ymd)}</div>
            {week.map(d => {
              const busy = d.closes.length + d.expiries.length >= 2;
              const cls = ['xc-day', d.past && 'past', d.today && 'today', d.closed && 'off', busy && 'hot', d.blind && !d.closed && 'blind'].filter(Boolean).join(' ');
              return (
                <div key={d.ymd} className={cls} data-testid="xc-day"
                  title={d.blind ? model.gaps.filter(g => d.ymd > g.after).map(g => `${g.name}: not scheduled past ${fmtDay(g.after)}`).join('\n') : undefined}>
                  <div data-testid={`xc-${d.ymd}`} className="xc-in">
                    <span className="xc-n">{+d.ymd.slice(6)}{d.ymd.slice(6) === '01' ? ` ${fmtDay(d.ymd).split(' ')[1]}` : ''}
                      {d.today && ' · today'}
                      {d.closed && <> · Closed</>}
                      {d.earlyClose && <span className="xt-amber"> · {d.earlyClose} close</span>}</span>
                    {d.closed && <span className="xc-small">{d.closed}</span>}
                    {d.events.map(e => <span key={e.kind} className={`xc-ev${e.big ? '' : ' g'}`} title={`${e.label}${e.time ? ' ' + e.time + ' ET' : ''}`}>{e.short}{e.time ? ' ' + e.time : ''}</span>)}
                    {d.closes.map(l => <Pill key={'c' + l.key} l={l} kind="close" onOpen={onOpen} />)}
                    {d.expiries.map(l => <Pill key={'x' + l.key} l={l} kind="expiry" onOpen={onOpen} />)}
                    {d.movedHere.length > 0 && <span className="xc-ghost" title={d.movedHere.map(l => `${l.underlying} → ${fmtDow(l.closeBy)}`).join('\n')}>
                      {d.movedHere.length} close-by{d.movedHere.length === 1 ? '' : 's'} moved to {fmtDay(d.movedHere[0].closeBy)}</span>}
                  </div>
                </div>
              );
            })}
          </React.Fragment>
        ))}
      </div>
      {model.gaps.length > 0 && (
        <div className="xt-note amber">
          Striped days are past the end of the event calendar: {model.gaps.map(g => `${g.name} after ${fmtDay(g.after)}`).join(' · ')}. Not checked, not clear. Refresh: node tools/refresh-calendar.mjs
        </div>
      )}
    </div>
  );
}
