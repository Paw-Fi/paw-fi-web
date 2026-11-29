-- Deploy this migration before the save-expense and save-income functions.
-- Account deletion removes receipts. Expense deletion deliberately leaves the save key spent.
begin;
set local lock_timeout = '5s';
-- Bound the write pause on a large ledger. A timeout rolls the entire migration back.
set local statement_timeout = '20s';

create table public.transaction_save_receipts (
  user_id uuid not null references auth.users(id) on delete cascade,
  save_key text not null,
  expense_id uuid, -- NULL quarantines a key already used by multiple ledger rows.
  transaction_kind text,
  legacy_value_hash bytea, -- Observed amount and currency for historical/old-handler rows.
  intent_hash bytea, -- Pre-migration rows have no trustworthy original request.
  primary key (user_id, save_key)
);
alter table public.transaction_save_receipts enable row level security;
revoke all on public.transaction_save_receipts from public, anon, authenticated, service_role;

-- Cover in-flight calls from the old Edge Functions during deployment. Other ingestion
-- paths have independent deduplication rules (e.g. bank recurring templates).
create function public.capture_legacy_transaction_save() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if coalesce(nullif(current_setting('request.headers', true), ''), '{}')::jsonb
       ->> 'x-client-info' in ('moneko-save-expense', 'moneko-save-income') then
    insert into public.transaction_save_receipts(user_id, save_key, expense_id, transaction_kind, legacy_value_hash)
      values (new.user_id, new.idempotency_key, new.id, new.type::text,
        sha256(convert_to(jsonb_build_array(new.amount_cents, upper(new.currency))::text, 'UTF8')))
      on conflict (user_id, save_key) do nothing;
    if not found and not exists (
      select 1 from public.transaction_save_receipts
      where user_id = new.user_id and save_key = new.idempotency_key and expense_id = new.id
    ) then
      raise exception 'Transaction save key already used' using errcode = '23505';
    end if;
  end if;
  return new;
end;
$$;
revoke all on function public.capture_legacy_transaction_save() from public, anon, authenticated;

-- This lock also makes the backfill and rolling-deployment trigger one consistent cutover.
lock table public.expenses in share row exclusive mode;
create trigger capture_legacy_transaction_save after insert on public.expenses
  for each row when (new.user_id is not null and new.idempotency_key is not null)
  execute function public.capture_legacy_transaction_save();
insert into public.transaction_save_receipts(user_id, save_key, expense_id, transaction_kind, legacy_value_hash)
select user_id, idempotency_key,
       case when count(*) = 1 then min(id::text)::uuid end,
       case when count(*) = 1 then min(type::text) end,
       case when count(*) = 1 then
         sha256(convert_to(jsonb_build_array(min(amount_cents), upper(min(currency)))::text, 'UTF8')) end
from public.expenses where user_id is not null and idempotency_key is not null
group by user_id, idempotency_key;

create function public.lookup_transaction_save_v1(p_actor uuid, p_key text, p_intent jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  receipt public.transaction_save_receipts%rowtype;
  saved public.expenses%rowtype;
begin
  select * into receipt from public.transaction_save_receipts
   where user_id = p_actor and save_key = p_key;
  if not found then return jsonb_build_object('outcome', 'missing'); end if;
  if receipt.expense_id is null then return jsonb_build_object('outcome', 'ambiguous'); end if;
  if receipt.transaction_kind is distinct from (p_intent->>'kind')
    or (receipt.intent_hash is not null and receipt.intent_hash is distinct from
        sha256(convert_to(p_intent::text, 'UTF8'))) then
    return jsonb_build_object('outcome', 'conflict');
  end if;
  if receipt.legacy_value_hash is not null and receipt.legacy_value_hash is distinct from
     sha256(convert_to(jsonb_build_array((p_intent->>'amount_cents')::bigint, upper(p_intent->>'currency'))::text, 'UTF8')) then
    return jsonb_build_object('outcome', 'unverified_legacy');
  end if;
  select * into saved from public.expenses where id = receipt.expense_id for share;
  if not found or saved.deleted_at is not null then return jsonb_build_object('outcome', 'deleted'); end if;
  if saved.user_id is distinct from p_actor or
     (saved.household_id is not null and not exists (
       select 1 from public.household_members where user_id = p_actor and household_id = saved.household_id for share
     )) then return jsonb_build_object('outcome', 'unavailable'); end if;
  return jsonb_build_object('outcome', 'duplicate', 'expense', to_jsonb(saved));
end;
$$;

create function public.create_transaction_save_v1(
  p_actor uuid, p_key text, p_intent jsonb, p_expense jsonb, p_group jsonb, p_lines jsonb
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  new_id uuid := (p_expense->>'id')::uuid;
  target_scope uuid := (p_expense->>'household_id')::uuid;
  fields text;
  saved jsonb;
begin
  if p_actor is null or nullif(p_key, '') is null or new_id is null or
     jsonb_typeof(p_intent) is distinct from 'object' or
     (p_expense->>'user_id')::uuid is distinct from p_actor or
     p_expense->>'idempotency_key' is distinct from p_key or
     p_intent->>'kind' is null or p_intent->>'kind' not in ('expense','income') or
     p_intent->>'kind' is distinct from coalesce(p_expense->>'type', 'expense') or
     (p_intent->>'amount_cents')::bigint is distinct from (p_expense->>'amount_cents')::bigint or
     p_intent->>'currency' is distinct from p_expense->>'currency' or
     p_intent->>'date' is distinct from p_expense->>'date' or
     (p_intent->>'account_id' is not null and
       (p_intent->>'account_id')::uuid is distinct from (p_expense->>'account_id')::uuid) or
     (p_intent->>'is_recurring')::boolean is distinct from coalesce((p_expense->>'is_recurring')::boolean,false) then
    raise exception 'Inconsistent transaction save request' using errcode = '22023';
  end if;

  insert into public.transaction_save_receipts(user_id, save_key, expense_id, transaction_kind, intent_hash)
    values (p_actor, p_key, new_id, p_intent->>'kind', sha256(convert_to(p_intent::text, 'UTF8')))
    on conflict (user_id, save_key) do nothing;
  if not found then return public.lookup_transaction_save_v1(p_actor, p_key, p_intent); end if;

  -- A requested Space cannot silently become Personal if membership changes.
  if target_scope is distinct from (p_intent->>'household_id')::uuid then
    raise exception 'Requested Space is unavailable' using errcode = '42501';
  end if;
  if target_scope is not null then
    perform 1 from public.household_members where household_id = target_scope and user_id = p_actor for share;
    if not found then raise exception 'Requested Space is unavailable' using errcode = '42501'; end if;
  end if;

  if p_group is not null then
    saved := public.households_create_transaction_with_split_v1(
      p_actor, p_expense, (p_group->>'id')::uuid, (p_group->>'household_id')::uuid,
      (p_group->>'payer_user_id')::uuid, p_group->>'split_type', p_group->>'currency',
      (p_group->>'total_amount_cents')::bigint, p_group->>'description', p_lines,
      (p_expense->>'account_id')::uuid, coalesce((p_expense->>'is_recurring')::boolean,false)
    )->'expense';
  else
    -- Only insert explicitly supplied fields, preserving the ledger defaults for all other columns.
    -- The allowlist is the union of the two Edge create payloads. Values remain bound parameters.
    if exists (select 1 from jsonb_object_keys(p_expense) k where k <> all(array[
      'id','user_id','contact_id','type','amount_cents','category','date','raw_text','merchant',
      'merchant_structured_name','merchant_id','user_overrides','currency','breakdown','receipt_image_url',
      'created_at','is_recurring','recurrence_rule','household_id','account_id','idempotency_key',
      'owner_type','privacy_scope','attachments','fx_rate'
    ])) then raise exception 'Unexpected transaction create field' using errcode = '22023'; end if;
    select string_agg(format('%I', k), ', ' order by k) into fields from jsonb_object_keys(p_expense) k;
    execute format('insert into public.expenses as e (%1$s) select %1$s from jsonb_populate_record(null::public.expenses, $1) returning to_jsonb(e)', fields)
      using p_expense into strict saved;
  end if;
  if (saved->>'id')::uuid is distinct from new_id then raise exception 'Incomplete transaction save'; end if;
  return jsonb_build_object('outcome','created','expense',saved);
end;
$$;
revoke all on function public.lookup_transaction_save_v1(uuid,text,jsonb),
  public.create_transaction_save_v1(uuid,text,jsonb,jsonb,jsonb,jsonb) from public, anon, authenticated;
grant execute on function public.lookup_transaction_save_v1(uuid,text,jsonb),
  public.create_transaction_save_v1(uuid,text,jsonb,jsonb,jsonb,jsonb) to service_role;
commit;
