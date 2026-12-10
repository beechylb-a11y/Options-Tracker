// Autotrack — database side (Nov 2026). Writes straight to Supabase from the Mac with the
// DATABASE_URL the hourly TWS capture already uses (bridge/.env); the app's server is not
// in the path, so nothing here needs a login.
//
// Works before the migration too: until options.shadow_verdicts has `track` and
// `tracked_at` (supabase/migrations/20261130_options_shadow_autotrack.sql), the timed scans
// still record their verdicts and the tracker says it is waiting for the columns.

const SHADOW_COLS = ['account', 'engine', 'session_date', 'underlying', 'strategy', 'legs', 'expiry', 'spot', 'category',
  'verdict', 'blockers', 'edge_score', 'ev', 'kelly_usd', 'contracts', 'entry_net', 'entry_source', 'win', 'risk', 'pop',
  'p_max_loss', 'move_cost', 'inputs', 'decision_ts', 'entry_half_spread'];
const camel = c => c.replace(/_([a-z])/g, (_, x) => x.toUpperCase());

export function createStore(db) {
  let cols = { at: 0, have: new Set() };
  async function columns() {
    if (Date.now() - cols.at < 10 * 60000) return cols.have;
    const { rows } = await db.query(`select column_name from information_schema.columns
      where table_schema = 'options' and table_name = 'shadow_verdicts'`);
    let runs = false;
    try {
      const r = await db.query(`select 1 from information_schema.tables where table_schema = 'options' and table_name = 'autotrack_runs'`);
      runs = r.rows.length > 0;
    } catch { runs = false; }
    cols = { at: Date.now(), have: new Set(rows.map(r => r.column_name)), runs };
    return cols.have;
  }
  const canTrack = async () => { const c = await columns(); return c.has('track') && c.has('tracked_at'); };

  /** One scan verdict. The sig carries the scan slot, so a re-run of the same slot changes nothing. */
  async function insertShadow(v) {
    const have = await columns();
    const list = [...SHADOW_COLS, ...['engine_commit', 'rules_hash'].filter(c => have.has(c))];
    const vals = list.map(c => {
      const x = v[camel(c)];
      if (x === undefined || x === '' || (typeof x === 'number' && !Number.isFinite(x))) return null;
      return (c === 'legs' || c === 'inputs') ? JSON.stringify(x) : x;
    });
    const all = ['sig', ...list];
    const { rows } = await db.query(`insert into options.shadow_verdicts (${all.join(', ')})
      values (${all.map((_, i) => '$' + (i + 1)).join(', ')}) on conflict (sig) do nothing returning id`, [v.sig, ...vals]);
    return rows[0] || null;
  }

  /** Verdicts still being marked: 0DTE expiring today, 45DTE not yet expired; recent ones without a track yet. */
  async function trackable(todayYmd) {
    const { rows } = await db.query(`select id, engine, underlying, strategy, legs, expiry, entry_net, entry_half_spread, inputs,
        first_seen, session_date, track
      from options.shadow_verdicts
      where tracked_at is null
        and ((engine = '0DTE' and expiry = $1) or (engine = '45DTE' and expiry > $1))
        and (track is not null or first_seen > now() - interval '2 days')
      order by first_seen`, [todayYmd]);
    return rows;
  }

  async function saveTrack(id, track) {
    const finished = !!(track && (track.done || track.skipped));
    await db.query(`update options.shadow_verdicts set track = $2${finished ? ', tracked_at = now()' : ''} where id = $1 and tracked_at is null`,
      [id, JSON.stringify(track)]);
  }

  async function config(keys) {
    const { rows } = await db.query(`select key, value from options.config where key = any($1)`, [keys]);
    return Object.fromEntries(rows.map(r => [r.key, r.value]));
  }

  async function logRun(run) {
    await columns();
    if (!cols.runs) return;
    try {
      await db.query(`insert into options.autotrack_runs (kind, slot, ok, n_results, n_recorded, n_quoted, n_tracked, quotes_asked, quotes_got, ms, error)
        values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [run.kind, run.slot || null, !!run.ok, run.results ?? null, run.recorded ?? null, run.quoted ?? null, run.tracked ?? null,
         run.asked ?? null, run.got ?? null, run.ms ?? null, run.error ? String(run.error).slice(0, 500) : null]);
    } catch (e) { console.error('[autotrack] run log failed:', e.message); }
  }

  // ── Shadow holds (Dec 2026, holdShadow.js): closed 45DTE winners priced on to expiry ──
  let holdsAt = 0, holdsOk = false;
  async function canHold() {
    if (Date.now() - holdsAt < 10 * 60000) return holdsOk;
    const { rows } = await db.query(`select 1 from information_schema.tables where table_schema = 'options' and table_name = 'hold_shadows'`);
    holdsAt = Date.now(); holdsOk = rows.length > 0;
    return holdsOk;
  }
  /** Closed 45DTE tickets of the last `days` and their close rows, for holdCandidates(). */
  async function holdSources(days = 60) {
    const { rows: decisions } = await db.query(`select row_no, engine, status, underlying, strategy, contracts, net_debit_credit, close_date,
        close_price, actual_pnl, account, notes, wing_strikes
      from options.decisions
      where engine = '45DTE' and (status = 'Closed' or notes ~ 'Legs:') and (close_date is null or close_date >= (current_date - $1::int)::text)`, [days]);
    const refs = decisions.filter(d => d.status === 'Closed').map(d => String(d.row_no));
    const { rows: closes } = refs.length
      ? await db.query(`select ticket_ref, notes, close_date from options.closes where ticket_ref = any($1)`, [refs])
      : { rows: [] };
    return { decisions, closes };
  }
  /** New shadow holds; an existing ticket is left alone. Returns how many were added. */
  async function insertHolds(list) {
    let n = 0;
    for (const h of list || []) {
      const { rowCount } = await db.query(`insert into options.hold_shadows (ticket_ref, account, engine, underlying, strategy, legs, expiry, close_by,
          entry_net, contracts, closed_at, close_price, realised_pnl, close_reason)
        values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) on conflict (ticket_ref) do nothing`,
        [h.ticketRef, h.account, h.engine, h.underlying, h.strategy, JSON.stringify(h.legs), h.expiry, h.closeBy,
         h.entryNet, h.contracts, h.closedAt, Number.isFinite(h.closePrice) ? h.closePrice : null, h.realisedPnl, h.closeReason]);
      n += rowCount;
    }
    return n;
  }
  async function openHolds() {
    const { rows } = await db.query(`select * from options.hold_shadows where not done order by ticket_ref`);
    return rows.map(r => ({ ...r, entryNet: Number(r.entry_net), closeBy: r.close_by, closedAt: r.closed_at, realisedPnl: Number(r.realised_pnl) }));
  }
  async function saveHold(ticketRef, track, outcome, done) {
    await db.query(`update options.hold_shadows set track = $2, outcome = $3, done = $4, updated_at = now() where ticket_ref = $1`,
      [ticketRef, JSON.stringify(track), outcome ? JSON.stringify(outcome) : null, !!done]);
  }

  return { columns, canTrack, insertShadow, trackable, saveTrack, config, logRun, canHold, holdSources, insertHolds, openHolds, saveHold };
}
