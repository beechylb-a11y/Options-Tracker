// ── Your decisions on the engine's suggested changes (Dec 2026) ──
//
// Analytics › Engine verdicts › Suggested changes proposes changes from settled
// verdicts; nothing is applied by itself. Each proposal now takes a decision, kept in
// the config table under `suggestionDecisions` (JSON) so every device sees the same:
//   accepted — queued for Claude to build, test and deploy (the master session reads
//              the queue); the engine doesn't change until that ships;
//   declined — hidden until the proposal itself changes (a different title, e.g. a new
//              threshold), so a stronger case comes back on its own;
//   waiting  — asked again after WAIT_DAYS days or WAIT_MORE more settled verdicts,
//              whichever comes first.
// A decision is keyed on the proposal's id and title together.

export const CONFIG_KEY = 'suggestionDecisions';
export const WAIT_DAYS = 7;
export const WAIT_MORE = 30;

export const keyOf = s => `${s.id}|${s.title}`;

export function parseDecisions(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try { const v = JSON.parse(raw); return v && typeof v === 'object' ? v : {}; } catch (e) { return {}; }
}

/** A new decisions map with this suggestion's decision set (kind null clears it). */
export function decide(decisions, s, kind, { now = new Date(), settled = 0 } = {}) {
  const next = { ...(decisions || {}) };
  const k = keyOf(s);
  if (!kind) { delete next[k]; return next; }
  const at = new Date(now).toISOString();
  next[k] = {
    decision: kind, id: s.id, title: s.title, tone: s.tone, evidence: s.evidence, at, settled,
    ...(kind === 'waiting' ? { until: new Date(new Date(now).getTime() + WAIT_DAYS * 864e5).toISOString(), untilSettled: settled + WAIT_MORE } : {}),
  };
  return next;
}

/** Is a wait over? */
export function waitOver(d, { now = new Date(), settled = 0 } = {}) {
  return !!d && d.decision === 'waiting'
    && (new Date(now) >= new Date(d.until) || (Number.isFinite(d.untilSettled) && settled >= d.untilSettled));
}

/**
 * Sort the live suggestions by your decisions.
 * @returns { open, accepted, waiting, declined } — each [{ s, d }]; accepted also lists
 *   accepted proposals that the engine no longer shows (still queued until built).
 */
/**
 * The latest accepted-and-built decision for a suggestion id, or null. Decisions are
 * keyed on id + title, so a reworded proposal about a rule already live (e.g. "Keep
 * passing on setups under 75" after "Pass on tickets under 75" was built) has no
 * decision of its own; this finds what was built under the same id.
 */
export function builtFor(decisions, id) {
  let best = null;
  for (const d of Object.values(decisions || {})) {
    if (!d || d.id !== id || d.decision !== 'accepted' || !d.built) continue;
    if (!best || String(d.builtAt || d.at) > String(best.builtAt || best.at)) best = d;
  }
  return best;
}

export function placeSuggestions(suggestions, decisions, ctx = {}) {
  const out = { open: [], accepted: [], waiting: [], declined: [] };
  const seen = new Set();
  for (const s of suggestions || []) {
    const k = keyOf(s);
    seen.add(k);
    const d = (decisions || {})[k];
    const prior = d ? null : builtFor(decisions, s.id);
    // A "keep" of a rule you already accepted and had built: nothing to decide, it is live.
    if (!d && prior && s.tone === 'keep') out.accepted.push({ s, d: { ...prior, confirms: true } });
    // A change to a rule you had built: say what it would replace.
    else if (!d && prior) out.open.push({ s, d: null, prior });
    else if (!d) out.open.push({ s, d: null });
    else if (d.decision === 'accepted') out.accepted.push({ s, d });
    else if (d.decision === 'declined') out.declined.push({ s, d });
    else if (d.decision === 'waiting') (waitOver(d, ctx) ? out.open : out.waiting).push({ s, d: waitOver(d, ctx) ? { ...d, back: true } : d });
    else out.open.push({ s, d: null });
  }
  for (const [k, d] of Object.entries(decisions || {})) {
    if (!seen.has(k) && d && d.decision === 'accepted' && !d.built) out.accepted.push({ s: { id: d.id, title: d.title, tone: d.tone, evidence: d.evidence }, d: { ...d, gone: true } });
  }
  return out;
}
