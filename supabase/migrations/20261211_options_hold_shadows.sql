-- Shadow holds (Dec 2026): what a 45DTE winner would have made if it had been kept.
-- Every 45DTE ticket closed in profit before its 21-DTE close-by (not by a roll) gets a
-- row; the Mac's autotrack keeps pricing its legs from TWS every 30 minutes until expiry
-- and writes the alternatives (75% / close-by / expiry) into `outcome`
-- (client/src/engine/holdShadow.js). Read by Analytics › "After the target".
create table if not exists options.hold_shadows (
  ticket_ref    integer primary key,          -- options.decisions.row_no
  account       text,
  engine        text not null default '45DTE',
  underlying    text not null,
  strategy      text,                         -- "Credit spread", "Iron Condor - Normal" …
  legs          jsonb not null,               -- [{ qty, strike, right }], one expiry
  expiry        text not null,                -- YYYYMMDD
  close_by      text,                         -- YYYYMMDD, the trading 21-DTE close-by
  entry_net     numeric not null,             -- per share, + credit / − debit
  contracts     integer not null default 1,
  closed_at     text not null,                -- YYYYMMDD
  close_price   numeric,
  realised_pnl  numeric,                      -- what closing made, $
  close_reason  text,                         -- 'target' | 'manual'
  track         jsonb,                        -- { v, path: [[etStamp, markCents, spreadCents]], startedAt, ticks, missing, lastAt }
  outcome       jsonb,                        -- holdOutcome(): { ext, t75, d21, exp, worst, best, late, … }
  done          boolean not null default false,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);
create index if not exists hold_shadows_open on options.hold_shadows (done, expiry);

alter table options.hold_shadows enable row level security;
grant select, insert, update, delete on options.hold_shadows to options_app;
drop policy if exists app_all on options.hold_shadows;
create policy app_all on options.hold_shadows as permissive for all to options_app using (true) with check (true);
