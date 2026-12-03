// ── Minimum edge score (Dec 2026, accepted suggestion "edge") ──
//
// Lew accepted "Pass on tickets with an edge score under 75" on the evidence that,
// on the latest third of the settled verdicts, tickets at 75+ made +0.58R total (21)
// against −58.66R for all of them (107). The floor is on the SETUP score, before
// pricing (fixed 4 Dec, the day it shipped): 67 of the 68 settled rows at 75+ were
// setup scores (scans and unpriced tickets), while a priced ticket records its
// composite (40% setup + 60% sizing), which reached 75 once in 132. A floor on the
// composite passed nearly every priced ticket. Under the floor the verdict is a pass,
// through the engine's existing pass path (category 'pass'), never a blocker.

export const EDGE_PASS_BELOW = 75;

/** True when an edge score is known and under the floor. */
export function edgeTooLow(score) {
  const s = Number(score);
  return score != null && score !== '' && Number.isFinite(s) && s < EDGE_PASS_BELOW;
}

/** The ticket's verdict for a low edge score, or null when the score clears the floor. */
export function edgePassVerdict(score) {
  if (!edgeTooLow(score)) return null;
  return { word: 'Pass on this one', tone: 'pass',
    sub: `Setup score ${Math.round(Number(score))} is under ${EDGE_PASS_BELOW} — settled setups under ${EDGE_PASS_BELOW} lost money.` };
}
