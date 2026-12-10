// Overrides (Dec 2026, Vasa 11 Dec: "the block for after 11am 0DTE should have override,
// overrides should be tracked"). Every time a rule is set aside on a ticket it is kept
// with the trade: in the logged notes (one "Overrides:" line, searchable) and in the
// shadow verdict's inputs.overrides, which settles against the close, so a month of
// overrides can be judged against the rule they broke.
//
//   late-entry  a 0DTE entry staged or logged after the 11:00 ET cut-off (rules0.js)
//   blocker     a ticket logged with "Log anyway" over the engine's blockers
import { ENTRY0, BELL0_MIN } from './rules0.js';

const hhmm = m => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;

/** True from the 11:00 ET cut-off to the 16:00 bell: a 0DTE entry now is an override. */
export function lateEntry0(nyMin) {
  return Number.isFinite(nyMin) && nyMin >= ENTRY0.toMin && nyMin < BELL0_MIN;
}

/** The record for a late 0DTE entry at `nyMin`, staged or logged (`how`). */
export function lateEntryOverride(nyMin, how = 'staged', now = new Date()) {
  return { kind: 'late-entry', at: now.toISOString(), et: hhmm(nyMin), how,
    rule: `0DTE entry ${ENTRY0.from}–${ENTRY0.to} ET`, detail: `${hhmm(nyMin)} ET, past the ${ENTRY0.to} cut-off` };
}

/** The record for "Log anyway" over the engine's blockers. */
export function blockerOverride(blockers, now = new Date()) {
  const list = (blockers || []).filter(Boolean);
  return { kind: 'blocker', at: now.toISOString(), how: 'logged', rule: 'engine blockers', detail: list.join('; ') };
}

/** Adds `o` unless one of the same kind is already on the list (the first time it was set aside counts). */
export function addOverride(list, o) {
  const cur = Array.isArray(list) ? list : [];
  return o && !cur.some(x => x.kind === o.kind) ? [...cur, o] : cur;
}

/** One line for the logged notes, or '' when nothing was overridden. */
export function overridesLine(list) {
  if (!Array.isArray(list) || !list.length) return '';
  return 'Overrides: ' + list.map(o => (o.kind === 'late-entry' ? `late entry — ${o.detail} (${o.how})`
    : o.kind === 'blocker' ? `logged over blocker — ${o.detail}` : `${o.kind} — ${o.detail || ''}`)).join(' · ') + '\n';
}
