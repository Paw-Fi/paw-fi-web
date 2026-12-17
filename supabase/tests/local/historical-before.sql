-- Run immediately after applying only the production schema baseline.
begin;
insert into auth.users (id, email)
values ('d1150000-0000-4000-8000-000000000011', 'upgrade-fixture@example.test');

insert into public.accounts (id, user_id, name, icon, color, currency, opening_balance_cents)
values ('d1150000-0000-4000-8000-000000000012', 'd1150000-0000-4000-8000-000000000011',
  'Historical wallet', 'wallet', '#6B7280', 'EUR', 10550);

insert into public.user_contacts (id, user_id)
values ('d1150000-0000-4000-8000-000000000013', 'd1150000-0000-4000-8000-000000000011'),
       ('d1150000-0000-4000-8000-000000000014', null);

insert into public.expenses (id, contact_id, account_id, date, amount_cents, currency, category, created_at)
values ('d1150000-0000-4000-8000-000000000015', 'd1150000-0000-4000-8000-000000000013',
  'd1150000-0000-4000-8000-000000000012', '2026-10-25', 1234, 'EUR', 'groceries', '2026-10-25T02:30:00+02:00'),
       ('d1150000-0000-4000-8000-000000000016', 'd1150000-0000-4000-8000-000000000014',
   null, '2026-10-25', 456, 'CHF', 'groceries', '2026-10-25T02:30:00+01:00');

insert into public.chat_sessions (id, user_id, session_id, model, is_active)
values ('d1150000-0000-4000-8000-000000000017', 'd1150000-0000-4000-8000-000000000011',
  'historical-chat', 'financial_advisor', false);
insert into public.chat_messages (id, chat_session_id, role, content, metadata, timestamp)
values ('d1150000-0000-4000-8000-000000000018', 'd1150000-0000-4000-8000-000000000017',
  'user', 'Synthetic historical chat', '{"fixture":true}', '2026-10-25T02:30:00.123456+01:00');

-- Recurring templates whose excluded_dates a 6.0.0 edit replaced
-- (20261220091000_recurring_excluded_dates_ledger.sql restores ledger dates).
-- 0021: manual template; the list kept 07-01 (skipped) and a legacy exclusion
-- 10-01 (no ledger row) but lost 06-01 (paid late, for more) and 08-01
-- (skipped); 09-01 was confirmed and undone (ledger back to pending).
-- 0024: nothing missing. 0025: deleted. 0026: provider-managed.
insert into public.expenses (id, user_id, account_id, date, amount_cents, currency, category,
  is_recurring, recurrence_rule, provider_fields, deleted_at, created_at, updated_at)
values
  ('d1150000-0000-4000-8000-000000000021', 'd1150000-0000-4000-8000-000000000011',
   'd1150000-0000-4000-8000-000000000012', '2026-06-01', 2500, 'EUR', 'housing', true,
   '{"frequency":"monthly","interval":1,"anchor_date":"2026-06-01","end_date":"2026-11-01","excluded_dates":["2026-07-01","2026-10-01"]}',
   null, null, '2026-06-01T08:00:00Z', '2026-09-05T08:00:00Z'),
  ('d1150000-0000-4000-8000-000000000024', 'd1150000-0000-4000-8000-000000000011',
   'd1150000-0000-4000-8000-000000000012', '2026-06-01', 900, 'EUR', 'health', true,
   '{"frequency":"monthly","interval":1,"anchor_date":"2026-06-01","end_date":"2026-07-01","excluded_dates":["2026-06-01"]}',
   null, null, '2026-06-01T08:00:00Z', '2026-06-01T08:00:00Z'),
  ('d1150000-0000-4000-8000-000000000025', 'd1150000-0000-4000-8000-000000000011',
   'd1150000-0000-4000-8000-000000000012', '2026-06-01', 700, 'EUR', 'health', true,
   '{"frequency":"monthly","interval":1,"anchor_date":"2026-06-01","end_date":"2026-07-01"}',
   null, '2026-06-20T08:00:00Z', '2026-06-01T08:00:00Z', '2026-06-20T08:00:00Z'),
  ('d1150000-0000-4000-8000-000000000026', 'd1150000-0000-4000-8000-000000000011',
   'd1150000-0000-4000-8000-000000000012', '2026-06-01', 1100, 'EUR', 'utilities', true,
   '{"frequency":"monthly","interval":1,"anchor_date":"2026-06-01","end_date":"2026-07-01"}',
   '{"source":"bank_recurring_template"}', null, '2026-06-01T08:00:00Z', '2026-06-01T08:00:00Z');

insert into public.expenses (id, user_id, account_id, date, amount_cents, currency, category,
  parent_recurring_id, scheduled_occurrence_date, recurring_confirmed_at, recurring_confirmation_source,
  deleted_at, deleted_reason, created_at, updated_at)
values
  ('d1150000-0000-4000-8000-000000000022', 'd1150000-0000-4000-8000-000000000011',
   'd1150000-0000-4000-8000-000000000012', '2026-06-03', 2600, 'EUR', 'housing',
   'd1150000-0000-4000-8000-000000000021', '2026-06-01', '2026-06-03T09:00:00Z', 'user',
   null, null, '2026-06-03T09:00:00Z', '2026-06-03T09:00:00Z'),
  ('d1150000-0000-4000-8000-000000000023', 'd1150000-0000-4000-8000-000000000011',
   'd1150000-0000-4000-8000-000000000012', '2026-09-01', 2500, 'EUR', 'housing',
   'd1150000-0000-4000-8000-000000000021', '2026-09-01', '2026-09-01T09:00:00Z', 'user',
   '2026-09-02T09:00:00Z', 'recurring_occurrence_unconfirmed', '2026-09-01T09:00:00Z', '2026-09-02T09:00:00Z');

insert into public.recurring_occurrences (id, recurring_id, scheduled_occurrence_date, status,
  confirmation_source, actual_transaction_id, paid_date, amount_cents, currency, confirmed_at,
  confirmed_by_user_id, was_skipped_before_confirmation, created_at, updated_at)
values
  ('d1150000-0000-4000-8000-000000000031', 'd1150000-0000-4000-8000-000000000021', '2026-06-01', 'confirmed',
   'user', 'd1150000-0000-4000-8000-000000000022', '2026-06-03', 2600, 'EUR', '2026-06-03T09:00:00Z',
   'd1150000-0000-4000-8000-000000000011', false, '2026-06-03T09:00:00Z', '2026-06-03T09:00:00Z'),
  ('d1150000-0000-4000-8000-000000000032', 'd1150000-0000-4000-8000-000000000021', '2026-07-01', 'skipped',
   'user', null, null, null, null, null,
   'd1150000-0000-4000-8000-000000000011', true, '2026-07-01T09:00:00Z', '2026-07-01T09:00:00Z'),
  ('d1150000-0000-4000-8000-000000000033', 'd1150000-0000-4000-8000-000000000021', '2026-08-01', 'skipped',
   'user', null, null, null, null, null,
   'd1150000-0000-4000-8000-000000000011', true, '2026-08-01T09:00:00Z', '2026-08-01T09:00:00Z'),
  ('d1150000-0000-4000-8000-000000000034', 'd1150000-0000-4000-8000-000000000021', '2026-09-01', 'pending',
   null, null, null, null, null, null, null, false, '2026-09-01T09:00:00Z', '2026-09-02T09:00:00Z'),
  ('d1150000-0000-4000-8000-000000000035', 'd1150000-0000-4000-8000-000000000024', '2026-06-01', 'skipped',
   'user', null, null, null, null, null,
   'd1150000-0000-4000-8000-000000000011', true, '2026-06-01T09:00:00Z', '2026-06-01T09:00:00Z'),
  ('d1150000-0000-4000-8000-000000000036', 'd1150000-0000-4000-8000-000000000025', '2026-06-01', 'skipped',
   'user', null, null, null, null, null,
   'd1150000-0000-4000-8000-000000000011', true, '2026-06-01T09:00:00Z', '2026-06-01T09:00:00Z'),
  ('d1150000-0000-4000-8000-000000000037', 'd1150000-0000-4000-8000-000000000026', '2026-06-01', 'skipped',
   'user', null, null, null, null, null,
   'd1150000-0000-4000-8000-000000000011', true, '2026-06-01T09:00:00Z', '2026-06-01T09:00:00Z');
commit;
