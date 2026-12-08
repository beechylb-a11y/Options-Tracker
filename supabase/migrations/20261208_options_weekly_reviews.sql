-- Weekly review as data (Dec 2026). The Saturday weekly review emails Vasa its findings;
-- this table keeps the same content in structured form, one row per week, so FRANK's
-- Portfolio desk (Investments) can read it with a SELECT instead of parsing the email.
-- The review upserts its row on week_ending when it sends the email (a resend replaces it).
create table if not exists options.weekly_reviews (
  week_ending text primary key,            -- w/e Friday, YYYY-MM-DD (same as review_corrections.review_week)
  sent_at     timestamptz not null default now(),
  subject     text,                        -- the email subject
  review      jsonb not null               -- shape below
);
-- review json:
-- {paper, headline, verdict,
--  pnl: {zeroDte: {netUsd, trades, wins, losses}, fortyFiveDte: {realisedUsd}, live},
--  corrections, needsYou: [text],
--  taught: [{text, n}],
--  flaws: [{key, rank (1-4 for P1-P4), title, status ('new'|'repeat'), repeats, evidence, fix, size}],
--  fixed: [{key, text, ref}],
--  compliance: {breaches, items: [{rule, text, breach}]},
--  questions: [text], running}
-- key: a stable kebab-case slug per flaw, kept from week to week, so a repeat is matched exactly.
create index if not exists weekly_reviews_sent on options.weekly_reviews (sent_at desc);

-- Same as every other options table: RLS on, the app role may read and write.
alter table options.weekly_reviews enable row level security;
grant select, insert, update, delete on options.weekly_reviews to options_app;
drop policy if exists app_all on options.weekly_reviews;
create policy app_all on options.weekly_reviews as permissive for all to options_app using (true) with check (true);
