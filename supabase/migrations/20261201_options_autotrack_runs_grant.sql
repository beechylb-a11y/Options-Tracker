-- Autotrack run log: let the app role write it (applied 1 Dec 2026, Melbourne 07:13).
-- 20261130_options_shadow_autotrack created options.autotrack_runs with RLS on and no
-- grant for options_app — the role in DATABASE_URL the Mac's autotrack daemon and the
-- server use. information_schema hides a table the role has no rights on, so the
-- daemon's check found no run table and skipped the log without an error, while
-- scans and real marks (on shadow_verdicts, already granted) worked. Same pattern as
-- every other options table: DML grant + the app_all policy.
grant select, insert, update, delete on options.autotrack_runs to options_app;
grant usage, select on sequence options.autotrack_runs_id_seq to options_app;
drop policy if exists app_all on options.autotrack_runs;
create policy app_all on options.autotrack_runs as permissive for all to options_app using (true) with check (true);
