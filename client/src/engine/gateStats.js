// ── Statistics for testing an engine gate on a few sessions (Dec 2026) ──
//
// The learning loop picked gate thresholds by "most total R on the earlier two-thirds,
// checked on the latest third". With ~19 sessions that hold-out is ~6 sessions: its
// standard error on a blocked-vs-passed difference is 0.2–0.5R, so passing or failing
// it says little, and maximising total R chases the few left-tail losers. Verdicts in
// one session share a market, so they are not independent: the unit is the session.
// (Gamma gate review, claude/gamma-gate-review-dec2026.md.)
//
// What is here:
//   • sessionMeanTest   mean R of a set, with a t(G−1) range over session means
//   • clusterOLS        R on a few regressors, session-clustered (CR1) errors
//   • wildClusterTest   wild cluster bootstrap (restricted, Rademacher weights; Webb's
//                       six-point weights under 10 sessions) for one coefficient
//   • sessionsNeeded    sessions to detect an effect at 80% power, from the data's own
//                       spread and within-session correlation
//   • walkForward       threshold picked on the sessions before each test session,
//                       scored on that session; gain over the current setting with a
//                       session bootstrap
// All deterministic: the bootstraps use a seeded generator.

export function rng(seed = 7) {
  let s = seed >>> 0 || 1;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
}

// Student t quantile (two-sided 97.5%) for small df; normal beyond 30.
const T975 = [NaN, 12.706, 4.303, 3.182, 2.776, 2.571, 2.447, 2.365, 2.306, 2.262, 2.228,
  2.201, 2.179, 2.16, 2.145, 2.131, 2.12, 2.11, 2.101, 2.093, 2.086, 2.08, 2.074, 2.069,
  2.064, 2.06, 2.056, 2.052, 2.048, 2.045, 2.042];
export const t975 = df => (df >= 1 && df <= 30 ? T975[Math.floor(df)] : 1.96);

const mean = a => a.reduce((x, y) => x + y, 0) / (a.length || 1);
const bySession = rows => {
  const m = new Map();
  for (const r of rows) { const k = r.session; if (!m.has(k)) m.set(k, []); m.get(k).push(r); }
  return m;
};

/** rows: [{ session, R }]. Mean of session means with a t(G−1) 95% range. */
export function sessionMeanTest(rows) {
  const g = [...bySession(rows).values()].map(list => mean(list.map(r => r.R)));
  const G = g.length;
  if (G < 2) return { G, n: rows.length, m: G ? g[0] : null, lo: null, hi: null };
  const m = mean(g);
  const sd = Math.sqrt(g.reduce((a, x) => a + (x - m) ** 2, 0) / (G - 1));
  const h = t975(G - 1) * sd / Math.sqrt(G);
  return { G, n: rows.length, m, lo: m - h, hi: m + h, perTrade: mean(rows.map(r => r.R)) };
}

// ── Small linear algebra (k ≤ ~8 regressors) ──
function solve(A, b) {
  const n = A.length, M = A.map((r, i) => [...r, b[i]]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    if (Math.abs(M[p][c]) < 1e-12) return null;
    [M[c], M[p]] = [M[p], M[c]];
    for (let r = 0; r < n; r++) if (r !== c) {
      const f = M[r][c] / M[c][c];
      for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k];
    }
  }
  return M.map((r, i) => r[n] / r[i]);
}
function inverse(A) {
  const n = A.length, cols = [];
  for (let j = 0; j < n; j++) { const e = Array(n).fill(0); e[j] = 1; const c = solve(A, e); if (!c) return null; cols.push(c); }
  return A.map((_, i) => cols.map(c => c[i]));
}
const xtx = X => X[0].map((_, i) => X[0].map((__, j) => X.reduce((a, r) => a + r[i] * r[j], 0)));
const xty = (X, y) => X[0].map((_, i) => X.reduce((a, r, k) => a + r[i] * y[k], 0));

/**
 * OLS of y on X with session-clustered (CR1) standard errors.
 * X rows include the intercept. Returns null when singular or too few sessions.
 */
export function clusterOLS(X, y, sessions) {
  const n = y.length, k = X[0] ? X[0].length : 0;
  if (!n || n <= k) return null;
  const XtXi = inverse(xtx(X));
  if (!XtXi) return null;
  const Xty = xty(X, y);
  const beta = XtXi.map(row => row.reduce((a, v, j) => a + v * Xty[j], 0));
  const e = y.map((v, i) => v - X[i].reduce((a, x, j) => a + x * beta[j], 0));
  const groups = new Map();
  sessions.forEach((s, i) => { if (!groups.has(s)) groups.set(s, []); groups.get(s).push(i); });
  const G = groups.size;
  if (G < 3) return null;
  const meat = Array.from({ length: k }, () => Array(k).fill(0));
  for (const idx of groups.values()) {
    const u = Array(k).fill(0);
    for (const i of idx) for (let j = 0; j < k; j++) u[j] += X[i][j] * e[i];
    for (let a = 0; a < k; a++) for (let b = 0; b < k; b++) meat[a][b] += u[a] * u[b];
  }
  const c = (G / (G - 1)) * ((n - 1) / (n - k));
  // Only the diagonal of (X'X)⁻¹ · meat · (X'X)⁻¹ is needed.
  const se = XtXi.map((r, i) => {
    let v = 0;
    for (let p = 0; p < k; p++) for (let q = 0; q < k; q++) v += r[p] * meat[p][q] * XtXi[q][i];
    return Math.sqrt(Math.max(0, c * v));
  });
  return { beta, se, t: beta.map((b, i) => (se[i] > 0 ? b / se[i] : 0)), resid: e, G, n };
}

const WEBB = [-Math.sqrt(1.5), -1, -Math.sqrt(0.5), Math.sqrt(0.5), 1, Math.sqrt(1.5)];

/**
 * Wild cluster bootstrap (restricted) for coefficient j: p-value for β_j = 0 and a
 * 95% range from the unrestricted percentile-t. Rademacher weights, Webb's six-point
 * weights under 10 sessions (Cameron & Miller; Webb 2013).
 */
export function wildClusterTest(X, y, sessions, j, { draws = 999, seed = 11 } = {}) {
  const full = clusterOLS(X, y, sessions);
  if (!full) return null;
  const Xr = X.map(r => r.filter((_, i) => i !== j));
  const restr = clusterOLS(Xr, y, sessions);
  if (!restr) return null;
  const fitR = Xr.map(r => r.reduce((a, x, i) => a + x * restr.beta[i], 0));
  const fitU = X.map(r => r.reduce((a, x, i) => a + x * full.beta[i], 0));
  const ids = [...new Set(sessions)];
  const webb = ids.length < 10;
  const rnd = rng(seed);
  const t0 = full.t[j];
  let extreme = 0, ok = 0;
  const tU = [];
  for (let b = 0; b < draws; b++) {
    const w = new Map(ids.map(s => [s, webb ? WEBB[Math.floor(rnd() * 6)] : (rnd() < 0.5 ? -1 : 1)]));
    const yR = y.map((_, i) => fitR[i] + w.get(sessions[i]) * restr.resid[i]);
    const yU = y.map((_, i) => fitU[i] + w.get(sessions[i]) * full.resid[i]);
    const fr = clusterOLS(X, yR, sessions), fu = clusterOLS(X, yU, sessions);
    if (!fr || !fu) continue;
    ok++;
    if (Math.abs(fr.t[j]) >= Math.abs(t0)) extreme++;
    if (fu.se[j] > 0) tU.push((fu.beta[j] - full.beta[j]) / fu.se[j]);
  }
  if (!ok) return null;
  tU.sort((a, b) => a - b);
  const q = p => tU[Math.min(tU.length - 1, Math.max(0, Math.floor(p * tU.length)))];
  const b0 = full.beta[j], se = full.se[j];
  return { b: b0, se, t: t0, p: (extreme + 1) / (ok + 1), lo: b0 - q(0.975) * se, hi: b0 - q(0.025) * se, G: full.G, n: full.n, webb };
}

/**
 * Sessions needed to detect `delta` R per trade between two groups at 80% power
 * (two-sided 5%), with `m` verdicts a session, a share `p` in the first group, R
 * spread `sd` and within-session correlation `icc`.
 */
export function sessionsNeeded({ delta, sd, icc = 0, m = 6, p = 0.5 }) {
  if (!(delta > 0) || !(sd > 0) || !(m > 0) || !(p > 0 && p < 1)) return null;
  const z = 1.96 + 0.8416;
  const deff = 1 + (m - 1) * Math.max(0, icc);
  return Math.ceil(z * z * sd * sd * deff / (m * p * (1 - p) * delta * delta));
}

/** Within-session correlation of R (one-way ANOVA estimator, floored at 0). */
export function iccOf(rows) {
  const g = [...bySession(rows).values()].filter(l => l.length > 0);
  const N = rows.length, G = g.length;
  if (G < 2 || N <= G) return 0;
  const all = mean(rows.map(r => r.R));
  const ssb = g.reduce((a, l) => a + l.length * (mean(l.map(r => r.R)) - all) ** 2, 0);
  const ssw = g.reduce((a, l) => { const m = mean(l.map(r => r.R)); return a + l.reduce((s, r) => s + (r.R - m) ** 2, 0); }, 0);
  const msb = ssb / (G - 1), msw = ssw / (N - G);
  const m0 = (N - g.reduce((a, l) => a + l.length ** 2, 0) / N) / (G - 1);
  const icc = (msb - msw) / (msb + (m0 - 1) * msw);
  return Number.isFinite(icc) ? Math.max(0, icc) : 0;
}

/**
 * Walk-forward threshold test. rows: [{ session, R, x }] where `x` is what the gate
 * reads; allow(x, t) says whether a trade passes at threshold t. For each session
 * after the first `minTrain`, the threshold with the most total R on all earlier
 * sessions (at least `minSide` passing trades) is picked and scored on that session,
 * next to the current threshold. Returns the held-out totals and the share of
 * session resamples in which the picked rule beats the current one.
 */
/** Share of session resamples in which the summed per-session gains are positive. */
export function bootShare(gains, { draws = 2000, seed = 5 } = {}) {
  if (!gains.length) return 0;
  const rnd = rng(seed);
  let wins = 0;
  for (let b = 0; b < draws; b++) {
    let s = 0;
    for (let k = 0; k < gains.length; k++) s += gains[Math.floor(rnd() * gains.length)];
    if (s > 0) wins++;
  }
  return wins / draws;
}

export function walkForward(rows, { candidates, allow, current, minTrain = 8, minSide = 10, draws = 2000, seed = 5 }) {
  const sessions = [...new Set(rows.map(r => r.session))].sort();
  if (sessions.length <= minTrain) return null;
  const tot = (set, t) => set.filter(r => allow(r.x, t)).reduce((a, r) => a + r.R, 0);
  const folds = [];
  for (let i = minTrain; i < sessions.length; i++) {
    const train = rows.filter(r => r.session < sessions[i]), test = rows.filter(r => r.session === sessions[i]);
    let best = null;
    for (const t of candidates) {
      if (train.filter(r => allow(r.x, t)).length < minSide) continue;
      const R = tot(train, t);
      if (!best || R > best.R + 1e-9) best = { t, R };
    }
    if (!best) continue;
    folds.push({ session: sessions[i], picked: best.t, R: tot(test, best.t), Rcur: tot(test, current),
      n: test.filter(r => allow(r.x, best.t)).length, ncur: test.filter(r => allow(r.x, current)).length });
  }
  if (!folds.length) return null;
  const wins = bootShare(folds.map(f => f.R - f.Rcur), { draws, seed }) * draws;
  const count = new Map();
  folds.forEach(f => count.set(f.picked, (count.get(f.picked) || 0) + 1));
  const last = folds[folds.length - 1].picked;
  return {
    folds: folds.length, tried: candidates.length,
    R: folds.reduce((a, f) => a + f.R, 0), Rcur: folds.reduce((a, f) => a + f.Rcur, 0),
    n: folds.reduce((a, f) => a + f.n, 0), ncur: folds.reduce((a, f) => a + f.ncur, 0),
    beatShare: wins / draws, picked: last, pickedMost: [...count.entries()].sort((a, b) => b[1] - a[1])[0][0],
    perSession: folds,
  };
}
