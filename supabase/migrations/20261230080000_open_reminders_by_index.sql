-- Confirming a recurring payment no longer reads every reminder ever sent.
--
-- Confirming, skipping, ending, deleting or changing a recurring payment takes
-- back its reminders that were not sent yet (twelve functions, all with
-- "is_sent is false"). The two partial indexes on open notifications say
-- "is_sent = false", which PostgreSQL 15 does not recognise as the same, so each
-- time all 13,040 reminders were read, 25 MB: 7 ms, and 426 ms when they were
-- not in memory. This index holds only the reminders that wait to be sent,
-- hardly ever more than ten.
--
-- Building it reads the table once (67,000 rows, 29 MB); new notifications wait
-- for that moment.
--
-- Rollback: drop index if exists public.idx_notification_events_open_recurring_reminders;

begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

create index if not exists idx_notification_events_open_recurring_reminders
  on public.notification_events ((payload ->> 'expense_id'))
  where event_type = 'recurring_reminder' and is_sent is false;

commit;
