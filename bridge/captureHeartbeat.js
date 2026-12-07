// The capture's heartbeat row (Dec 2026), on its own so the client's test suite can
// test it without the bridge's packages (captureTws.js imports pg).

// Until the 20261207 migration is applied the table has no market / tws_connected
// columns and ok is not null: fall back to the old row, with ok = false.
export async function writeHeartbeat(db, run) {
  try {
    await db.query(`insert into options.tws_capture_runs (ok, market, tws_connected, mode, accounts, executions, new_executions, positions, positions_changed, error)
                    values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [run.ok, run.market, run.tws_connected, run.mode, run.accounts, run.executions, run.new_executions, run.positions, run.positions_changed, run.error]);
  } catch (e) {
    if (e.code !== '42703' && e.code !== '23502') throw e;   // undefined column / not-null
    await db.query(`insert into options.tws_capture_runs (ok, mode, accounts, executions, new_executions, positions, positions_changed, error)
                    values ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [run.ok === true, run.mode, run.accounts, run.executions, run.new_executions, run.positions, run.positions_changed, run.error]);
  }
}
