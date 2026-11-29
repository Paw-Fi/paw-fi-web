create role anon;
create role authenticated;
create role service_role;
create schema auth;
create table auth.users (id uuid primary key);
create function auth.jwt() returns jsonb language sql as $$select '{"role":"service_role"}'::jsonb$$;
create table public.household_members (id uuid default gen_random_uuid(), household_id uuid, user_id uuid);
create type public.transaction_type as enum ('expense','income');
create type public.transaction_owner as enum ('me','partner','household');
create type public.privacy_scope as enum ('private','balances_only','full');
create table public.expenses (
  id uuid primary key default gen_random_uuid(), user_id uuid references auth.users on delete cascade,
  type transaction_type default 'expense', amount_cents bigint not null, currency text, date date,
  household_id uuid, account_id uuid, idempotency_key text, created_at timestamptz default now(),
  deleted_at timestamptz, contact_id uuid, category text, raw_text text, merchant text, merchant_id uuid,
  merchant_structured_name text, user_overrides jsonb default '{}', breakdown jsonb, receipt_image_url text,
  is_recurring boolean default false, recurrence_rule jsonb, wallet_capture_idempotency_key text,
  import_request_key text, import_semantic_key text, owner_type transaction_owner default 'me',
  privacy_scope privacy_scope default 'full', attachments jsonb default '[]', source text, fx_rate numeric,
  base_currency text, split_group_id uuid
);
create unique index idx_expenses_idempotency on public.expenses(household_id,user_id,idempotency_key)
  where idempotency_key is not null;
-- Exercise the production split-create wrappers. This stand-in tests failure after the parent
-- has been inserted and records the downstream split writes inside the same transaction.
create table fixture_lines (expense_id uuid, split_group_id uuid, line jsonb);
create function public.households_commit_expense_split_write_v3(
  uuid,uuid,uuid,uuid,uuid,text,text,bigint,text,jsonb,jsonb,uuid,uuid
) returns void language plpgsql as $$
begin
  insert into public.fixture_lines select $2,$3,value from jsonb_array_elements($10);
  if $10 @> '[{"fail":true}]' then raise exception 'simulated split write failure'; end if;
  update public.expenses set split_group_id = $3 where id = $2;
end;
$$;
