// ── Which score a verdict's edge_score is (Dec 2026) ──
//
// `edge_score` holds two different scales: the SETUP score (before pricing) on scans
// and unpriced tickets, and the COMPOSITE edge (setup blended with sizing) on priced
// tickets. Banding the column as one number mixed them. These two readers pull each
// scale out on its own, from wherever the row keeps it.

/** A verdict's setup score (before pricing), or NaN when only a priced composite is on the row. */
export function setupScoreOf(row) {
  const inp = (row && row.inputs) || {};
  if (inp.setupScore != null && inp.setupScore !== '') return Number(inp.setupScore);
  if (inp.edgeParts && inp.edgeParts.setup != null) return Number(inp.edgeParts.setup);
  if (inp.scan) return Number(row.edge_score);                       // scans record the setup score
  if (row && (row.win == null || row.risk == null) && row.edge_score != null) return Number(row.edge_score); // unpriced ticket
  return NaN;
}

/** A verdict's composite edge (priced), or NaN when the row was never priced. */
export function compositeEdgeOf(row) {
  const inp = (row && row.inputs) || {};
  if (inp.scan) {                                                    // scans: priced by scanConfidence since 4 Dec
    const c = inp.confidence;
    return c && c.composite != null && c.composite !== '' ? Number(c.composite) : NaN;
  }
  if (row && row.win != null && row.risk != null && row.edge_score != null && row.edge_score !== '') return Number(row.edge_score);
  return NaN;
}

/** EV per dollar of max loss, per contract: how far the price gate was from zero. NaN when either is missing. */
export function evPerRiskOf(row, riskOf) {
  const inp = (row && row.inputs) || {};
  const c = inp.confidence || {};
  const ev = row && row.ev != null && row.ev !== '' ? Number(row.ev) : (c.ev != null ? Number(c.ev) : NaN);
  let risk = inp.edgeParts || !inp.scan ? Number(riskOf ? riskOf(row) : row && row.risk) : NaN;
  if (!(risk > 0) && c.risk != null) risk = Number(c.risk);
  if (!(risk > 0) && riskOf) risk = Number(riskOf(row));
  return Number.isFinite(ev) && risk > 0 ? ev / risk : NaN;
}
