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

-- A connected bank, as the releases up to 6.0.5 stored its payments
-- (20261229110400_stored_bank_payments_follow_the_rules.sql decides them again).
insert into auth.users (id, email)
values ('d1150000-0000-4000-8000-000000000051', 'upgrade-bank-fixture@example.test');
insert into public.bank_connections (id, user_id, provider, plaid_item_id, provider_item_id, status, item_status,
  item_health_state, last_successful_sync_at)
values ('d1150000-0000-4000-8000-000000000052', 'd1150000-0000-4000-8000-000000000051', 'plaid',
  'historical-item', 'historical-item', 'active', 'active', 'healthy', '2026-11-20T08:00:00Z');
insert into public.bank_accounts (id, user_id, bank_connection_id, provider, plaid_account_id, provider_account_id, name,
  mask, currency, type, subtype, status, provider_balance_current_cents)
values
  ('d1150000-0000-4000-8000-000000000053', 'd1150000-0000-4000-8000-000000000051', 'd1150000-0000-4000-8000-000000000052',
   'plaid', 'historical-checking', 'historical-checking', 'Girokonto', '1111', 'EUR', 'depository', 'checking', 'active', 150000),
  ('d1150000-0000-4000-8000-000000000054', 'd1150000-0000-4000-8000-000000000051', 'd1150000-0000-4000-8000-000000000052',
   'plaid', 'historical-savings', 'historical-savings', 'Tagesgeld', '2222', 'EUR', 'depository', 'savings', 'active', 900000);
insert into public.accounts (id, user_id, name, icon, color, currency, opening_balance_cents, linked_bank_account_id)
values
  ('d1150000-0000-4000-8000-000000000055', 'd1150000-0000-4000-8000-000000000051', 'Girokonto', 'bank', '#6B7280', 'EUR', 0,
   'd1150000-0000-4000-8000-000000000053'),
  ('d1150000-0000-4000-8000-000000000056', 'd1150000-0000-4000-8000-000000000051', 'Tagesgeld', 'bank', '#6B7280', 'EUR', 0,
   'd1150000-0000-4000-8000-000000000054'),
  ('d1150000-0000-4000-8000-000000000057', 'd1150000-0000-4000-8000-000000000051', 'Haushaltsbuch', 'wallet', '#6B7280', 'EUR', 50000, null);

with stored (id, account, wallet, day, amount, type, category, name, label, confidence, class, source, reason, overrides) as (
  values
    -- Nobody knows what it is: it waited for an answer and counted as nothing.
    ('d1150000-0000-4000-8000-000000000061'::uuid, 'checking', '55', date '2026-11-02', 21.50, 'expense', null,
      'Überweisung 4711', null, null, 'unknown', 'plaid_pfc_v2', 'unknown_provider_intent', '{}'::jsonb),
    -- The bank named it without being sure.
    ('d1150000-0000-4000-8000-000000000062', 'checking', '55', '2026-11-03', 34.20, 'expense', 'groceries',
      'スーパー丸山', 'FOOD_AND_DRINK_GROCERIES', 'LOW', 'unknown', 'plaid_low_confidence', 'low_provider_confidence', '{}'),
    -- Money that left, stored as income.
    ('d1150000-0000-4000-8000-000000000063', 'checking', '55', '2026-11-04', 12.00, 'income', 'income',
      'Rückruf Gehalt', 'INCOME_OTHER_INCOME', 'LOW', 'unknown', 'plaid_low_confidence', 'low_provider_confidence', '{}'),
    ('d1150000-0000-4000-8000-000000000064', 'checking', '55', '2026-11-05', 80.00, 'expense', null,
      'Privatkredit', null, null, 'debt_payment', 'user_override', null,
      '{"analytics_class": "debt_payment", "classification_source": "user_override", "classification_review_state": "user_override"}'),
    -- Both sides of money moved between two accounts of the user.
    ('d1150000-0000-4000-8000-000000000065', 'checking', '55', '2026-11-06', 300.00, 'expense', 'transfers',
      'Übertrag', 'TRANSFER_OUT_ACCOUNT_TRANSFER', 'HIGH', 'unknown', 'plaid_possible_transfer', 'possible_transfer_match', '{}'),
    ('d1150000-0000-4000-8000-000000000066', 'savings', '56', '2026-11-07', -300.00, 'income', 'transfers',
      'Übertrag', 'TRANSFER_IN_ACCOUNT_TRANSFER', 'HIGH', 'unknown', 'plaid_possible_transfer', 'possible_transfer_match', '{}'),
    ('d1150000-0000-4000-8000-000000000067', 'checking', '55', '2026-11-08', 4.90, 'expense', 'fees & charges',
      'Kontoführung', 'BANK_FEES_OTHER_BANK_FEES', 'HIGH', 'bank_fee', 'plaid_pfc_v2', null, '{}'),
    -- The user has written this one down as well, see below.
    ('d1150000-0000-4000-8000-000000000068', 'checking', '55', '2026-11-09', 45.00, 'expense', 'groceries',
      'Bäckerei Krüger', 'FOOD_AND_DRINK_GROCERIES', 'HIGH', 'consumer_spend', 'plaid_pfc_v2', null, '{}')
), shown as (
  select stored.*, jsonb_build_object(
      'transaction_id', 'historical-' || right(stored.id::text, 2), 'account_id', 'historical-' || stored.account,
      'amount', stored.amount, 'pending', false, 'counterparties', '[]'::jsonb, 'counterparty_types', '[]'::jsonb,
      'personal_finance_category', case when stored.label is not null then jsonb_build_object(
        'primary', regexp_replace(stored.label, '^(FOOD_AND_DRINK|INCOME|TRANSFER_OUT|TRANSFER_IN|BANK_FEES)_.*$', '\1'),
        'detailed', stored.label, 'confidence_level', stored.confidence, 'version', 'v2') end
    ) as payload
  from stored
)
insert into public.expenses (id, user_id, bank_account_id, account_id, date, amount_cents, currency, type, category, merchant,
  raw_text, provider, provider_transaction_id, raw_provider_payload, provider_fields, analytics_class, classification_source,
  classification_review_state, classification_review_reason, user_overrides, created_at)
select shown.id, 'd1150000-0000-4000-8000-000000000051',
  case shown.account when 'checking' then 'd1150000-0000-4000-8000-000000000053'::uuid else 'd1150000-0000-4000-8000-000000000054' end,
  ('d1150000-0000-4000-8000-0000000000' || shown.wallet)::uuid, shown.day, round(abs(shown.amount) * 100), 'EUR',
  shown.type::public.transaction_type, shown.category, shown.name, shown.name, 'plaid', shown.payload ->> 'transaction_id', shown.payload,
  jsonb_build_object('amount_cents', round(abs(shown.amount) * 100), 'currency', 'EUR', 'date', shown.day, 'type', shown.type,
    'category', shown.category, 'merchant', shown.name, 'raw_text', shown.name, 'raw_provider_payload', shown.payload),
  shown.class, shown.source,
  case when shown.reason is not null then 'needs_review' when shown.source = 'user_override' then 'user_override' else 'not_required' end,
  shown.reason, shown.overrides, '2026-11-20T08:00:00Z'
from shown;

insert into public.expenses (id, user_id, account_id, date, amount_cents, currency, type, category, merchant, raw_text, created_at)
values ('d1150000-0000-4000-8000-000000000069', 'd1150000-0000-4000-8000-000000000051',
  'd1150000-0000-4000-8000-000000000057', '2026-11-09', 4500, 'EUR', 'expense', 'Sonntagsfrühstück', 'Bäckerei Krüger',
  'Brötchen', '2026-11-09T09:00:00Z');
commit;
