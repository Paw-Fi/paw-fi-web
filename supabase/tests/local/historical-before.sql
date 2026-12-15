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
commit;
