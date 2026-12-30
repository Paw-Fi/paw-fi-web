-- Bank notices that could not be processed are found by index.
--
-- bank-sync-processor asks every 2 minutes for notices it gave up on and has
-- not reported yet. There are hardly ever any (9 in all, all reported), and each
-- time the database read the whole table (10,000 rows, 7 MB, 14 ms).
--
-- Rollback: drop index if exists public.idx_bank_webhook_events_unreported_dead_letter;

begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

create index if not exists idx_bank_webhook_events_unreported_dead_letter
  on public.bank_webhook_events (dead_lettered_at)
  where recovery_status = 'dead_letter' and dead_letter_alerted_at is null;

commit;
