begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select plan(9);

insert into auth.users (id, email)
values ('d1150000-0000-4000-8000-000000000001', 'db-fixture@example.test');
select is(
  (select email from public.users where id = 'd1150000-0000-4000-8000-000000000001'),
  'db-fixture@example.test'::text,
  'the auth insert trigger creates the matching application user'
);

insert into public.accounts (id, user_id, name, icon, color, currency)
values ('d1150000-0000-4000-8000-000000000002', 'd1150000-0000-4000-8000-000000000001',
  'Fixture', 'wallet', '#6B7280', 'EUR');
select is(
  (select opening_balance_cents from public.accounts where id = 'd1150000-0000-4000-8000-000000000002'),
  0::bigint,
  'wallet starts at exactly zero minor units'
);
select throws_ok($$
  update public.accounts set name = '  ' where id = 'd1150000-0000-4000-8000-000000000002'
$$, '23514', null, 'blank wallet names are rejected by a database CHECK');
update public.accounts set currency = ' eur ' where id = 'd1150000-0000-4000-8000-000000000002';
select is(
  (select currency from public.accounts where id = 'd1150000-0000-4000-8000-000000000002'),
  'EUR'::text,
  'wallet currency is normalized by the database before storage'
);
select throws_ok($$
  update public.accounts set currency = 'EURO' where id = 'd1150000-0000-4000-8000-000000000002'
$$, '23514', null, 'a code that is invalid after normalization is rejected');

insert into public.expenses (id, user_id, account_id, date, amount_cents, currency)
values ('d1150000-0000-4000-8000-000000000003', 'd1150000-0000-4000-8000-000000000001',
  'd1150000-0000-4000-8000-000000000002', '2026-10-04', 9007199254740993, 'EUR');
select is(
  (select amount_cents from public.expenses where id = 'd1150000-0000-4000-8000-000000000003'),
  9007199254740993::bigint,
  'PostgreSQL preserves exact minor units without floating-point rounding'
);
select throws_ok($$
  delete from public.accounts where id = 'd1150000-0000-4000-8000-000000000002'
$$, '23503', null, 'deleting a wallet cannot orphan an existing expense');
select throws_ok($$
  insert into public.recurring_occurrences (recurring_id, scheduled_occurrence_date, status)
  values ('d1150000-0000-4000-8000-000000000003', '2026-11-04', 'confirmed')
$$, '23514', null, 'a confirmed occurrence must reference the actual financial record and confirmation data');
select is(
  (select account_id from public.expenses where id = 'd1150000-0000-4000-8000-000000000003'),
  'd1150000-0000-4000-8000-000000000002'::uuid,
  'any rejected mutation leaves the original wallet binding intact'
);
select * from finish();
rollback;
