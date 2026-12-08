// ── The engine inputs a scan runs with (Dec 2026) ──
// Moved out of utils/multiScan.js so the confidence pass (engine/scanConfidence.js) can
// re-run the engine on exactly the inputs the scan used — in the app and in the Mac's
// autotrack daemon. `rowData` is a computeScan row's `data`: the processed inputs for
// 0DTE, or { price, vix, …vol } for 45DTE.

export function scanCalcInputs(mode, underlying, rowData) {
  const d = rowData || {};
  const f = k => parseFloat(d[k]) || 0;
  if (mode === '0dte') {
    return {
      price: f('price'), high: f('high'), low: f('low'), cashOpen: f('cashOpen'),
      em: f('em'), emSource: d.emSource || (d.em ? 'vix' : undefined),
      straddleCall: f('straddleCall') || undefined, straddlePut: f('straddlePut') || undefined,
      atr: f('atr'), atr5: f('atr5'), atr2h: f('atr2h'), vix: f('vix'), vix1d: f('vix1d'),
      vwap5: f('vwap5'), vwap5_30: f('vwap5_30'), vwapRoll30: f('vwapRoll30'), vwapRoll30Prior: f('vwapRoll30Prior'),
      vwapAccept: (d.vwapAccept == null || d.vwapAccept === '' || parseFloat(d.vwapAccept) < 0) ? null : parseFloat(d.vwapAccept),
      emaTrend: /^(up|down|mixed)$/.test(String(d.emaTrend || '')) ? d.emaTrend : '',
      esClose: f('esClose'), priorDayClose: f('priorDayClose'), esOvernightHigh: f('esOvernightHigh'),
      esOvernightLow: f('esOvernightLow'), esEM: f('esEM'),
      gamStrike: 0, bankroll: 3000, startBR: 3000, risk: 0, maxLoss: 300, win: 0, maxOpen: 450,
      // The hours left when the scan ran (computeScan's session); 6.5 = a whole session.
      pop: 0, theta: 0, delta: 0, gamma: 0, hours: f('hours') > 0 ? f('hours') : 6.5,
      ...(f('hoursToBell') > 0 ? { hoursToBell: f('hoursToBell') } : {}),
      underlying, overrideStrategy: null,
    };
  }
  return {
    price: f('price'), vix: f('vix'),
    ivr: f('ivr'), iv: f('iv'), hv: f('hv'), ivFront: f('ivFront'), ivBack: f('ivBack'), skew: f('skew'),
    termBias: d.termBias || '',          // no invented contango
    dte: 45, pop: 0, win: 0, risk: 0, bankroll: 3000, startBR: 3000, maxLoss: 300, maxOpen: 450, bpr: 0,
    theta: 0, vega: 0, delta: 0, underlying,
    outlook: d.outlook || 'neutral', trend: d._trend || null, vixTermRatio: d.vixTermRatio || null,
    overrideStrategy: null,
  };
}
