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

//
// 0DTE only (16 Dec 2026). The 75 was measured on 0DTE setups: 67 of the 68 settled
// rows at 75+ were 0DTE, and no 45DTE scan verdict had settled. The 45DTE setup score
// is another formula on another scale (IV rank, IV/HV, term structure, theta
// efficiency, tail), and from 4 to 15 Dec it never passed 67 — 172 of 175 45DTE
// verdicts were a pass and none a trade. Until 45DTE has settled evidence of its own
// it keeps the engine's own line: under 50 is "No setup".
// (claude/45dte-pass-no-greeks-dec2026.md)

export const EDGE_PASS_BELOW = 75;
export const EDGE_PASS_BELOW_45 = 50;

const is45 = engine => /45/.test(String(engine || ''));

/** The pass line for an engine ('0DTE' / '45DTE', or a scan mode '0dte' / '45dte'). */
export function edgeFloorOf(engine) {
  return is45(engine) ? EDGE_PASS_BELOW_45 : EDGE_PASS_BELOW;
}

/** True when an edge score is known and under the engine's floor. */
export function edgeTooLow(score, engine) {
  const s = Number(score);
  return score != null && score !== '' && Number.isFinite(s) && s < edgeFloorOf(engine);
}

/** The ticket's verdict for a low edge score, or null when the score clears the floor. */
export function edgePassVerdict(score, engine) {
  if (!edgeTooLow(score, engine)) return null;
  const n = Math.round(Number(score));
  return { word: 'Pass on this one', tone: 'pass',
    sub: is45(engine)
      ? `Setup score ${n} is under ${EDGE_PASS_BELOW_45} — no setup in this vol regime.`
      : `Setup score ${n} is under ${EDGE_PASS_BELOW} — settled setups under ${EDGE_PASS_BELOW} lost money.` };
}
