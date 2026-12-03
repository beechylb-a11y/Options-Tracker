import React, { useMemo, useState } from 'react';
import { modelVsReal, modelVsRealRead, trackState, stampLabel, stampYmd, stampMin, etStamp } from '../engine/realMarks';
import { sourceOf } from '../engine/calibration';

// Autotrack (Nov 2026): what the timed scans recorded today, how many verdicts are being
// marked from real TWS quotes, and — once tracks finish — how far the modelled managed
// exit sat from what the real quotes paid. Reads the shadow rows the page already has.
const SRC = { 'scan-auto': 'Timed scan', 'scan-app': 'App scan', ticket: 'Ticket' };
const nyToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date());

const SESSION_OPEN = 9 * 60 + 30, BELL = 16 * 60;
const NO_MARKS = 'no marks before the bell';
/**
 * Have the real marks stopped? (Dec 2026.) From 30 Nov 14:55 ET the Mac's tracker marked
 * nothing while scans kept recording, and the card read "34 without an entry quote" for
 * tracks that were closed with no marks at all. Stalled = in the session, a verdict with a
 * real entry quote has been waiting 15+ minutes, and the last mark anywhere is 10+ minutes old.
 */
export function marksStalled(rows, nowStamp = etStamp()) {
  const ymd = stampYmd(nowStamp), now = stampMin(nowStamp);
  if (now < SESSION_OPEN + 15 || now >= BELL) return null;
  let last = 0, waiting = false;
  for (const r of rows || []) {
    const tr = r.track, p = tr && tr.path && tr.path[tr.path.length - 1];
    if (p && p[0] > last) last = p[0];
    const seen = r.first_seen ? etStamp(r.first_seen) : null;
    if (r.entry_source === 'quote' && seen && stampYmd(seen) === ymd && now - stampMin(seen) >= 15 && !(tr && (tr.done || tr.skipped))) waiting = true;
  }
  if (!waiting) return null;
  const lastToday = last && stampYmd(last) === ymd;
  if (lastToday && now - stampMin(last) < 10) return null;
  return { last: last || null, lastToday: !!lastToday };
}

export function autotrackToday(rows, today = nyToday()) {
  const day = (rows || []).filter(r => r.session_date === today);
  const by = { 'scan-auto': 0, 'scan-app': 0, ticket: 0 };
  const tracks = { live: 0, done: 0, skipped: 0, none: 0 };
  let noMarks = 0;
  const slots = new Set();
  let quoted = 0;
  for (const r of day) {
    by[sourceOf(r)] = (by[sourceOf(r)] || 0) + 1;
    tracks[trackState(r)]++;
    if (r.track && r.track.skipped === NO_MARKS) noMarks++;
    if (r.entry_source === 'quote') quoted++;
    const s = r.inputs && r.inputs.scan;
    if (s && s.source === 'scan-auto' && s.slot) slots.add(s.slot);
  }
  // A live column that never fills means the migration is not on or the Mac job is off.
  const anyTrack = (rows || []).some(r => r.track != null);
  return { n: day.length, by, tracks, quoted, slots: [...slots].sort(), anyTrack, noMarks };
}

export default function AutotrackCard({ rows }) {
  const [fill, setFill] = useState('natural');
  const t = useMemo(() => autotrackToday(rows), [rows]);
  const stalled = useMemo(() => marksStalled(rows), [rows]);
  const mvr = useMemo(() => modelVsReal(rows, fill), [rows, fill]);
  const money = v => (v == null || !Number.isFinite(v) ? '—' : (v >= 0 ? '+$' : '−$') + Math.abs(v).toFixed(0));
  const pill = on => `text-xs px-2.5 py-1 rounded border ${on ? 'border-accent text-text bg-accent/20' : 'border-bg-border text-text-muted hover:bg-bg-hover'}`;
  const toneCls = x => x === 'good' ? 'win' : x === 'bad' ? 'loss' : 'text-text-muted';
  const live = (rows || []).filter(r => trackState(r) === 'live').slice(0, 8);
  return (
    <div data-testid="autotrack-card" className="mt-2 mb-6">
      <div className="font-semibold mb-1">Autotrack — scans recorded and real marks</div>
      <div className="text-text-muted text-xs mb-3" style={{ maxWidth: 780 }}>
        Every scan result is recorded, low scores and blocked ones included, with a real TWS quote on its legs at the scan.
        The Mac then prices every recorded verdict once a minute (45DTE every 30 minutes) and runs the exit rules on those
        real marks — at the touch and at mid. Timed scans are the clean sample: the same names at the same times every day.
      </div>
      <div className="text-sm mb-2" data-testid="autotrack-today">
        Today: <b>{t.n}</b> recorded — {t.by['scan-auto']} from timed scans{t.slots.length ? ` (${t.slots.join(', ')} ET)` : ''},
        {' '}{t.by['scan-app']} from app scans, {t.by.ticket} from tickets · {t.quoted} with a real entry quote ·
        tracks: {t.tracks.live} live, {t.tracks.done} done{t.tracks.skipped - t.noMarks > 0 ? `, ${t.tracks.skipped - t.noMarks} without an entry quote` : ''}{t.noMarks ? `, ${t.noMarks} never marked` : ''}.
        {!t.anyTrack && <span className="text-text-faint"> No real marks yet: they start once the database change is applied and the Mac's autotrack job is running.</span>}
      </div>
      {stalled && (
        <div data-testid="autotrack-stalled" className="text-sm mb-3" style={{ color: 'var(--c-d29922)' }}>
          Real marks have stopped — {stalled.last ? `last mark ${stalled.lastToday ? 'at' : 'on'} ${stalled.lastToday ? stampLabel(stalled.last) + ' ET' : `${String(stalled.last).slice(6, 8)}/${String(stalled.last).slice(4, 6)} ${stampLabel(stalled.last)} ET`}` : 'none yet today'}, verdicts waiting.
          {' '}Restart the Mac's autotrack job: <span className="mono">launchctl kickstart -k gui/$(id -u)/com.options-tracker.autotrack</span>
        </div>
      )}
      {live.length > 0 && (
        <div className="text-xs text-text-muted mb-3" data-testid="autotrack-live">
          Marking now: {live.map(r => {
            const tr = r.track, last = tr.path && tr.path[tr.path.length - 1];
            const pnl = last ? (tr.entry.mid + last[1] / 100) * 100 : null;
            return `${r.underlying} ${r.strategy}${last ? ` ${money(pnl)} at ${stampLabel(last[0])}` : ''}`;
          }).join(' · ')}
        </div>
      )}
      <div className="flex flex-wrap gap-1.5 mb-2 items-center">
        <span className="text-xs font-semibold mr-2">Model vs real quotes</span>
        {[['natural', 'At the touch'], ['mid', 'At mid']].map(([v, l]) => <button key={v} className={pill(fill === v)} onClick={() => setFill(v)}>{l}</button>)}
      </div>
      <table className="w-full text-sm" data-testid="model-vs-real">
        <thead><tr className="text-text-faint text-[12px] uppercase tracking-wider">
          <th className="text-left py-1.5">Structures</th><th className="text-right">Both</th><th className="text-right">Model $/ct</th>
          <th className="text-right">Real $/ct</th><th className="text-right">Model − real (95%)</th><th className="text-right">Entry gap $/ct</th>
          <th className="text-left pl-4">Read</th></tr></thead>
        <tbody>
          {mvr.map(g => {
            const rd = modelVsRealRead(g);
            return (
              <tr key={g.group} style={{ borderTop: '1px solid var(--c-21262d)' }}>
                <td className="py-1.5">{g.group}</td>
                <td className="text-right mono">{g.n}</td>
                <td className="text-right mono">{money(g.model)}</td>
                <td className="text-right mono">{money(g.real)}</td>
                <td className="text-right mono">{money(g.diff.m)}{g.diff.lo != null && <span className="text-text-faint"> ({money(g.diff.lo)} to {money(g.diff.hi)})</span>}</td>
                <td className="text-right mono" title="Recorded entry minus the real natural entry the track opened at">{money(g.entryGap)}</td>
                <td className={'pl-4 ' + toneCls(rd.tone)}>{rd.text}</td>
              </tr>
            );
          })}
          {!mvr.length && <tr><td colSpan={7} className="py-3 text-text-muted">Nothing to compare yet: a verdict needs both its modelled managed exit and a finished real track.</td></tr>}
        </tbody>
      </table>
      <div className="text-[11px] text-text-faint mt-1">{Object.entries(SRC).map(([k, l]) => `${l}: ${t.by[k] || 0}`).join(' · ')} today</div>
    </div>
  );
}
