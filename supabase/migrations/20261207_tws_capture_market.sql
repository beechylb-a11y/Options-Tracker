-- TWS capture market hours (7 Dec 2026). TWS is normally closed outside NYSE regular
-- sessions (weekends, nights, holidays), and every hourly run then logged a failure,
-- which read as "Shadowbook stopped recording" every weekend. captureTws.js now writes:
--   ok            true = captured, false = TWS down during a session (a real gap),
--                 null = TWS down while the market is closed (expected)
--   market        open | pre | post | weekend | holiday   (bridge/marketHours.js)
--   tws_connected whether the bridge saw TWS connected (null = bridge not running)
-- Existing queries keep working: `where not ok` and `filter (where ok)` skip nulls.
-- Until this runs, captureTws.js falls back to the old columns with ok = false.

alter table options.tws_capture_runs alter column ok drop not null;
alter table options.tws_capture_runs add column if not exists market text;
alter table options.tws_capture_runs add column if not exists tws_connected boolean;

comment on column options.tws_capture_runs.ok is 'true captured · false TWS down during a NYSE session · null TWS down while the market is closed (expected)';
comment on column options.tws_capture_runs.market is 'open | pre | post | weekend | holiday (New York, bridge/marketHours.js)';
comment on column options.tws_capture_runs.tws_connected is 'bridge saw TWS connected; null when the bridge itself was not running';
