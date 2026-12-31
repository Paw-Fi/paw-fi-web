-- One odd payment no longer stops a whole bank.
--
-- A sync stored everything the bank had sent or nothing. One payment that could
-- not be stored stopped the bank for good: the cursor stayed, so every later
-- sync met the same payment again. Seen: a currency code of four letters, an
-- account the bank had not listed, a payment whose pending one the bank named
-- only later, two payments naming the same pending one, a recurring bill whose
-- payment did not fit. The person saw no new payments at all, and no reason.
--
-- Now each payment is stored on its own terms. One that cannot be stored waits
-- in bank_transaction_raw with the reason, the others are saved, and every later
-- sync tries it again. Errors that pass (a lock, a deadlock, a full disk) still
-- stop the sync, which is repeated as a whole.
--
-- The database decides which stored row a payment belongs to:
--   1. the row with its id;
--   2. the row of the pending payment it names;
--   3. a pending payment that vanished in the last 14 days without the bank
--      saying what became of it: the same account, amount and payee. One the
--      user deleted only when it vanishes in the same sync, and one whose amount
--      or day they changed likewise: later it can be another purchase;
--   4. a new row.
-- Two rows that turn out to be one payment become one, and the one the user has
-- worked on stays. What the user changed is never overwritten. A payment split
-- between members takes the bank's final amount in the same proportions, unless
-- a share is settled.
--
-- After the payments come, each on its own: what the user had recorded
-- themselves (20261229110100), recurring bills, and transfers (20261229110000).
-- When one of them fails or time runs out, the payments stay, and the next sync
-- does it for all of them ('unsettled_from' in the connection's metadata).
--
-- An account gets its wallet here as well (create_bank_wallets_v1). Until now the
-- app made it on the page after connecting, so whoever left that page early had
-- payments without a wallet.
--
-- News that arrives while a sync is reading the bank asks for one more sync
-- (needs_resync). A sync took that mark off at its end, also when it had not seen
-- the news. The mark now remembers when it was set (resync_requested_at), and a
-- sync takes off only what was asked for before it began.
--
-- apply_plaid_sync_batch_v2 keeps its parameters. It treats inserts and updates
-- as one list and ignores the ids and classes in them, so the Edge Function in
-- use goes on working until the new one is deployed. The result has two more
-- keys: 'matched', and 'problems' with what could not be done.
--
-- Three transactions: a running sync writes both tables of the first two, so
-- they are never locked together. The first two can run again.
-- Rollback: re-create apply_plaid_sync_batch_v2 and
-- reconcile_bank_recurring_occurrences_v1 from the baseline, _v2_legacy from
-- 20261219104000 and _v1 from 20261228133000, and drop what is new here.

begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

alter table public.bank_transaction_raw
  add column if not exists failure_code text,
  add column if not exists failure_message text,
  add column if not exists failed_at timestamptz;
comment on column public.bank_transaction_raw.failed_at is
  'Set while the payment could not be stored in expenses. Without a bank_account_id: the bank had not listed the account.';
create index if not exists bank_transaction_raw_failed_idx
  on public.bank_transaction_raw (bank_connection_id) where failed_at is not null;

commit;

begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

alter table public.bank_connections
  add column if not exists resync_requested_at timestamptz;
comment on column public.bank_connections.resync_requested_at is
  'When needs_resync was last set. Kept by the trigger note_bank_resync_request.';

-- Every writer of the mark is covered: the queue, a new sign-in at the bank
-- (complete_plaid_update_mode_v1) and a cursor reset.
create or replace function public.note_bank_resync_request_v1() returns trigger
    language plpgsql
    set search_path to ''
    as $$
begin
  new.resync_requested_at := clock_timestamp();
  return new;
end;
$$;
revoke all on function public.note_bank_resync_request_v1() from public, anon, authenticated;

create or replace trigger note_bank_resync_request
before update of needs_resync on public.bank_connections
for each row when (new.needs_resync)
execute function public.note_bank_resync_request_v1();

commit;

begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

drop function public.apply_plaid_sync_batch_v2_legacy(
  uuid, uuid, integer, text, jsonb, jsonb, text[], uuid[], uuid[], jsonb, uuid[], jsonb, jsonb, boolean, boolean, uuid, uuid
);
drop function public.apply_plaid_sync_batch_v1(
  uuid, uuid, integer, text, jsonb, jsonb, text[], uuid[], uuid[], uuid, uuid
);

-- Errors that pass by themselves (a lock, a deadlock, a full disk, a restart).
-- They say nothing about the payment, so the whole sync is repeated.
create function public.is_transient_error_v1(p_sqlstate text)
returns boolean
language plpgsql
immutable
set search_path = ''
as $$
begin
  return left(p_sqlstate, 2) in ('40', '53', '55', '57', '58');
end;
$$;

-- Gives every connected account that has none its wallet, with the bank's name,
-- logo and color. An account whose wallet the user deleted is switched off, and
-- one whose wallet is archived has one: neither gets another.
create function public.create_bank_wallets_v1(p_user_id uuid, p_bank_connection_id uuid)
returns void
language plpgsql
set search_path = ''
as $$
declare
  v_connection public.bank_connections%rowtype;
begin
  -- Two at a time would give an account two wallets.
  select * into v_connection
  from public.bank_connections
  where id = p_bank_connection_id and user_id = p_user_id and removed_at is null
  for update;

  insert into public.accounts (
    user_id, household_id, name, icon, color, logo_url, currency, is_default, linked_bank_account_id
  )
  select p_user_id, v_connection.household_id,
    -- Two accounts are often called the same.
    account.name || case
      when account.mask <> '' and (
        count(*) over (partition by lower(account.name)) > 1
        or exists (
          select 1
          from public.accounts wallet
          where lower(trim(wallet.name)) = lower(account.name)
            and not wallet.is_archived
            and wallet.household_id is not distinct from v_connection.household_id
            and (wallet.household_id is not null or wallet.user_id = p_user_id)
        )
      ) then ' ••••' || account.mask
      else ''
    end,
    case
      when account.type = 'credit' then 'card'
      when account.subtype = 'savings' then 'savings'
      when account.type = 'depository' then 'checking'
      when account.type in ('loan', 'investment') then account.type
      else 'bank'
    end,
    coalesce(
      nullif(trim(v_connection.metadata ->> 'institution_primary_color'), ''),
      (array['#6B7280', '#3B82F6', '#10B981', '#8B5CF6', '#F59E0B', '#EF4444'])[1 + abs(hashtext(account.id::text) % 6)]
    ),
    case
      when v_connection.metadata ->> 'institution_logo_url'
        like '%/storage/v1/object/public/public/' || p_user_id || '/wallet-logos/%'
        then trim(v_connection.metadata ->> 'institution_logo_url')
    end,
    account.currency,
    -- The account for everyday payments becomes the default.
    row_number() over (
      partition by account.currency
      order by account.subtype is not distinct from 'checking' desc, account.type is not distinct from 'depository' desc,
        account.created_at, account.name, account.id
    ) = 1
      and not exists (
        select 1
        from public.accounts wallet
        where wallet.is_default
          and not wallet.is_archived
          and upper(trim(wallet.currency)) = account.currency
          and wallet.household_id is not distinct from v_connection.household_id
          and (wallet.household_id is not null or wallet.user_id = p_user_id)
      ),
    account.id
  from (
    select bank.id, trim(bank.name) as name, trim(bank.mask) as mask, upper(trim(bank.currency)) as currency,
      lower(trim(bank.type)) as type, lower(trim(bank.subtype)) as subtype, bank.created_at
    from public.bank_accounts bank
    where bank.bank_connection_id = v_connection.id
      and coalesce(bank.status, 'active') = 'active'
      -- Wallets hold money in an official currency, no crypto coins.
      and length(trim(bank.currency)) = 3
      and bank.raw_provider_payload ->> 'unofficial_currency_code' is null
      and not exists (
        select 1 from public.accounts wallet where wallet.user_id = p_user_id and wallet.linked_bank_account_id = bank.id
      )
  ) account;
end;
$$;

-- What went wrong, for the event log and the caller. Business rules raise their
-- code as the message.
create function public.bank_sync_problem_v1(p_step text, p_sqlstate text, p_message text, p_id text)
returns jsonb
language plpgsql
immutable
set search_path = ''
as $$
begin
  return jsonb_build_object(
    'step', p_step,
    'code', case when p_sqlstate = 'P0001' then left(p_message, 100) else p_sqlstate end,
    'message', left(p_message, 300),
    'id', p_id
  );
end;
$$;

-- A bill the user has confirmed by hand and the payment the bank has found for
-- it are one, whatever the day and the amount: it is paid once. The payment
-- stays in the wallet the user chose. They stay two when the bank has found
-- several, or when the user paid from another account that a bank reports.
create function public.match_confirmed_bills_v1(p_series_id uuid)
returns void
language plpgsql
set search_path = ''
as $$
declare
  v_bill record;
begin
  -- A payment as close to one due date as to the next belongs to none.
  perform set_config('moneko.defer_ambiguous_bank_cycles', 'on', true);
  for v_bill in
    select own.id as own_id, min(bank.id::text)::uuid as bank_id
    from public.expenses series
    join public.recurring_occurrences due on due.recurring_id = series.id and due.status = 'confirmed'
    join public.expenses own on own.id = due.actual_transaction_id
    left join public.accounts wallet on wallet.id = own.account_id
    cross join lateral jsonb_array_elements_text(case
      when jsonb_typeof(series.provider_fields -> 'transaction_ids') = 'array'
        then series.provider_fields -> 'transaction_ids'
      else '[]'::jsonb
    end) found(id)
    join public.expenses bank
      on bank.user_id = series.user_id
      and bank.provider is not null
      and bank.bank_account_id::text = series.provider_fields ->> 'bank_account_id'
      and bank.provider_transaction_id = found.id
    where series.id = p_series_id
      and own.provider is null
      and own.deleted_at is null
      and bank.deleted_at is null
      and bank.is_recurring is not true
      and bank.parent_recurring_id is null
      and bank.type = own.type
      and upper(bank.currency) = upper(own.currency)
      and bank.household_id is not distinct from own.household_id
      and (own.split_group_id is null or own.amount_cents = bank.amount_cents)
      and (wallet.linked_bank_account_id is null or wallet.linked_bank_account_id = bank.bank_account_id)
      and public.bank_recurring_cycle_date_for_reconciliation_v1(series.recurrence_rule, bank.date)
        = due.scheduled_occurrence_date
      and not exists (
        select 1
        from public.bank_payment_matches apart
        where apart.expense_id = own.id and apart.bank_expense_id = bank.id
      )
    group by own.id
    having count(*) = 1
  loop
    -- Waits for whoever is writing one of them: the merge would leave it.
    perform 1 from public.expenses where id in (v_bill.own_id, v_bill.bank_id) order by id for update;
    perform public.merge_bank_payment_v1(v_bill.own_id, v_bill.bank_id, 'bill', true);
  end loop;
end;
$$;

-- "Not the same payment" also holds for a bill: the bank's payment is not
-- matched with it again. Changes two conditions of the definition from
-- 20261205000000_production_schema_baseline.sql.
do $migration$
declare
  fn constant regprocedure := 'public.reconcile_bank_recurring_occurrences_v1(uuid, uuid[], uuid[])'::regprocedure;
  anchor constant text := $old$and e.provider = 'plaid' and e.is_recurring is false and e.deleted_at is null$old$;
  ddl constant text := pg_get_functiondef(fn);
begin
  if cardinality(string_to_array(ddl, anchor)) <> 3 then
    raise exception 'Unexpected definition of %', fn;
  end if;
  execute replace(ddl, anchor, anchor || $new$
        and not exists (select 1 from public.bank_payment_matches apart
          join public.recurring_occurrences paid on paid.actual_transaction_id = apart.expense_id
          where apart.bank_expense_id = e.id and apart.separated_at is not null
            and paid.recurring_id = v_template.id)$new$);
end;
$migration$;

-- Matches a bank's payments with recurring bills. One bill that does not fit
-- must not hold up the others. Returns what could not be done.
create function public.reconcile_bank_series_v1(p_user_id uuid, p_bank_account_ids uuid[])
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  v_series_id uuid;
  v_step integer;
  v_problems jsonb := '[]'::jsonb;
begin
  for v_series_id, v_step in
    select series.id, step
    from public.expenses series
    cross join generate_series(1, 2) step
    where series.user_id = p_user_id
      and series.is_recurring is true
      and series.deleted_at is null
      and series.provider_fields ->> 'source' = 'plaid_recurring_template'
      and series.provider_fields ->> 'bank_account_id' in (select id::text from unnest(p_bank_account_ids) id)
    order by series.id, step
  loop
    begin
      if v_step = 1 then
        perform public.match_confirmed_bills_v1(v_series_id);
      else
        perform public.reconcile_bank_recurring_occurrences_for_sync_v1(p_user_id, array[v_series_id], p_bank_account_ids);
      end if;
    exception when others then
      if public.is_transient_error_v1(sqlstate) then raise; end if;
      v_problems := v_problems || public.bank_sync_problem_v1('series', sqlstate, sqlerrm, v_series_id::text);
    end;
  end loop;
  return v_problems;
end;
$$;

-- The first day of which a payment could not be stored so far. One in no official
-- currency never will be.
create function public.first_missing_bank_day_v1(p_bank_account_id uuid)
returns date
language plpgsql
stable
set search_path = ''
as $$
declare
  v_day text;
  v_first date;
begin
  for v_day in
    select raw.payload ->> 'date'
    from public.bank_transaction_raw raw
    where raw.bank_account_id = p_bank_account_id
      and raw.failed_at is not null
      and raw.failure_code <> 'unsupported_currency'
  loop
    begin
      v_first := least(v_first, v_day::date);
    exception when data_exception then
      null; -- It waits because its day is none.
    end;
  end loop;
  return v_first;
end;
$$;

-- An account that is connected again looks for its payments one by one from two
-- weeks before the last day it had imported. When some are missing, from there
-- on. Changes two expressions of the definition from
-- 20261226010200_overpaid_card_balance_at_disconnect.sql.
do $migration$
declare
  fn constant regprocedure := 'public.bank_account_removal_keeps_wallet_v1()'::regprocedure;
  day_before constant text := $old$max(coalesce(nullif(expense.provider_fields ->> 'date', '')::date, expense.date))$old$;
  last_before constant text := $old$greatest(v_imported_through, old.history_imported_through)$old$;
  ddl constant text := pg_get_functiondef(fn);
begin
  if cardinality(string_to_array(ddl, day_before)) <> 2 or cardinality(string_to_array(ddl, last_before)) <> 2 then
    raise exception 'Unexpected definition of %', fn;
  end if;
  execute replace(replace(ddl, day_before, 'max(public.bank_payment_day_v1(expense))'),
    last_before, 'least(' || last_before || ', public.first_missing_bank_day_v1(old.id))');
end;
$migration$;

-- Which stored pending payments the payments of a sync take the place of. The
-- bank names most of them. Some banks do not: there a pending payment vanishes
-- and an equal one arrives. One the user deleted comes after every equal one
-- that was left: of two that are alike they deleted either, and the payment must
-- not be gone with it. Everything is compared as text here, because one
-- malformed value must not stop the sync.
create function public.replaced_bank_payments_v1(p_user_id uuid, p_payments jsonb, p_removed_ids text[])
returns table (provider_transaction_id text, expense_id uuid)
language plpgsql
stable
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_pair record;
  v_taken text[] := '{}';
begin
  for v_pair in
    with sent as materialized (
      select payment.place,
        payment.value ->> 'provider_transaction_id' as id,
        nullif(payment.value ->> 'provider_pending_transaction_id', '') as pending_id,
        payment.value ->> 'bank_account_id' as account,
        payment.value ->> 'amount_cents' as cents,
        upper(payment.value ->> 'currency') as currency,
        payment.value ->> 'merchant' as merchant,
        payment.value ->> 'raw_text' as raw_text,
        left(payment.value ->> 'date', 10) as day,
        payment.value #>> '{raw_provider_payload,amount}' like '-%' as is_in
      from jsonb_array_elements(p_payments) with ordinality payment(value, place)
    ), named as (
      select sent.place, sent.id, e.id as expense_id,
        case when e.deleted_at is not null and e.deleted_reason = 'user_deleted' then 3 else 1 end as rank,
        e.provider_fields ->> 'amount_cents' = sent.cents as is_better
      from sent
      join public.expenses e
        on e.provider = 'plaid'
        and e.provider_transaction_id = sent.pending_id
        and e.user_id = p_user_id
        and e.bank_account_id::text = sent.account
      where sent.pending_id <> sent.id
    ), vanished as materialized (
      select e.id, e.bank_account_id::text as account,
        coalesce(e.provider_fields ->> 'amount_cents', e.amount_cents::text) as cents,
        upper(coalesce(e.provider_fields ->> 'currency', e.currency)) as currency,
        coalesce(e.provider_fields ->> 'merchant', e.merchant) as merchant,
        coalesce(e.provider_fields ->> 'raw_text', e.raw_text) as raw_text,
        public.bank_payment_day_v1(e) as day,
        e.raw_provider_payload ->> 'amount' like '-%' as is_in,
        e.deleted_at is null or e.deleted_reason = 'bank_account_inactive' as is_removed_now,
        e.deleted_at is not null and e.deleted_reason = 'user_deleted' as is_deleted
      from public.expenses e
      where e.user_id = p_user_id
        and e.provider = 'plaid'
        and e.provider_pending
        and e.bank_account_id::text in (select sent.account from sent)
        and ((e.provider_transaction_id = any(p_removed_ids)
            and (e.deleted_at is null or e.deleted_reason in ('user_deleted', 'bank_account_inactive')))
          or (e.deleted_reason = 'provider_removed'
            and e.provider_deleted_at > now() - interval '14 days'
            and not e.user_overrides ?| array['amount_cents', 'currency', 'date']))
        and not exists (
          select 1 from sent where e.provider_transaction_id in (sent.id, sent.pending_id)
        )
    ), equal_ones as (
      select sent.place, sent.id, vanished.id as expense_id, vanished.is_removed_now, vanished.is_deleted,
        sent.day = to_char(vanished.day, 'YYYY-MM-DD') as is_same_day,
        exists (
          select 1
          from unnest(array[sent.merchant, sent.raw_text]) new_name
          cross join unnest(array[vanished.merchant, vanished.raw_text]) old_name
          where new_name = old_name or public.payee_names_agree_v1(new_name, old_name)
        ) as is_same_payee,
        count(*) over (partition by sent.id) as choices,
        count(*) over (partition by vanished.id) as other_choices
      from vanished
      join sent
        on sent.account = vanished.account
        and sent.cents = vanished.cents
        and sent.currency = vanished.currency
        and sent.is_in is not distinct from vanished.is_in
      where sent.day between to_char(vanished.day - 14, 'YYYY-MM-DD') and to_char(vanished.day + 14, 'YYYY-MM-DD')
        and not exists (
          select 1
          from public.expenses e
          where e.user_id = p_user_id and e.provider = 'plaid'
            and e.provider_transaction_id in (sent.id, sent.pending_id)
            and not (e.provider_transaction_id <> sent.id and e.deleted_at is not null and e.deleted_reason = 'user_deleted')
        )
    )
    select named.place, named.id, named.expense_id, named.rank, named.is_better, true as is_removed_now
    from named
    union all
    select equal_ones.place, equal_ones.id, equal_ones.expense_id,
      case when not equal_ones.is_same_payee then 5 when equal_ones.is_deleted then 4 else 2 end,
      equal_ones.is_same_day, equal_ones.is_removed_now
    from equal_ones
    -- Another name counts only when both changed in this sync and nothing else
    -- fits either of them.
    where equal_ones.is_same_payee
      or (equal_ones.is_removed_now and equal_ones.choices = 1 and equal_ones.other_choices = 1)
    order by rank, is_better desc nulls last, is_removed_now desc, place, expense_id
  loop
    continue when v_pair.id = any(v_taken) or v_pair.expense_id::text = any(v_taken);
    v_taken := v_taken || array[v_pair.id, v_pair.expense_id::text];
    provider_transaction_id := v_pair.id;
    expense_id := v_pair.expense_id;
    return next;
  end loop;
end;
$$;

-- Stores one payment. p_payment is what the bank says, as the Edge Function maps
-- it, and what the sync knows about its account: is_shared, account_type,
-- account_subtype, wallet_id, archived_wallet_ids, and the stored row it
-- replaces. Values are converted here and not before, so a malformed one fails
-- this payment alone.
create function public.store_bank_payment_v1(
  p_user_id uuid,
  p_household_id uuid,
  p_generation integer,
  p_payment jsonb,
  out expense_id uuid,
  out outcome text,
  -- Not only a detail is new: the payment is, or it is posted now, is back, or the
  -- bank gives it another name or type.
  out is_news boolean
)
language plpgsql
set search_path = ''
as $$
declare
  v_id constant text := p_payment ->> 'provider_transaction_id';
  v_account constant uuid := (p_payment ->> 'bank_account_id')::uuid;
  v_is_shared constant boolean := (p_payment ->> 'is_shared')::boolean;
  v_payload constant jsonb := p_payment -> 'raw_provider_payload';
  v_amount constant numeric := case
    when jsonb_typeof(v_payload -> 'amount') = 'number' then (v_payload ->> 'amount')::numeric
  end;
  v_cents constant bigint := (p_payment ->> 'amount_cents')::bigint;
  v_currency constant text := upper(trim(p_payment ->> 'currency'));
  v_posted constant date := coalesce(p_payment ->> 'posted_date', p_payment ->> 'date')::date;
  v_date date := (p_payment ->> 'date')::date;
  v_category text := nullif(trim(p_payment ->> 'category'), 'uncategorized');
  v_category_source text := p_payment ->> 'category_source';
  v_wallet uuid := (p_payment ->> 'wallet_id')::uuid;
  v_replaced uuid := (p_payment ->> 'replaces')::uuid;
  v_type public.transaction_type;
  v_old public.expenses%rowtype;
  v_other public.expenses%rowtype;
  v_edits jsonb := '{}'::jsonb;
  v_known_category text;
  v_bank jsonb;
  v_pending_id text;
  -- A split, and a payment the user turned into a series, keep their terms.
  v_is_fixed boolean := false;
  v_returns boolean := false;
begin
  select * into v_old
  from public.expenses e
  where e.user_id = p_user_id and e.provider = 'plaid' and e.bank_account_id = v_account
    and e.provider_transaction_id = v_id
  for update;

  if v_replaced <> v_old.id then
    -- Two rows for one payment. The one the user has worked on stays, also when
    -- the bank had taken it back meanwhile.
    select e.id into v_replaced
    from public.expenses e
    where e.id in (v_old.id, v_replaced)
    order by e.deleted_at is null or e.deleted_reason is not distinct from 'provider_removed' desc,
      exists (
        select 1 from public.bank_payment_matches held where held.expense_id = e.id and held.separated_at is null
      ) desc,
      e.split_group_id is not null desc,
      e.user_overrides <> '{}'::jsonb or e.classification_source = 'user_override' or e.classification_reviewed_at is not null
        or e.receipt_image_url is not null or e.parent_recurring_id is not null desc,
      e.deleted_at is null desc,
      e.id = v_old.id desc
    limit 1;
    select * into v_other
    from public.expenses e
    where e.id in (v_old.id, (p_payment ->> 'replaces')::uuid) and e.id <> v_replaced
    for update;
    update public.expenses e
    set provider_transaction_id = null,
      deleted_at = coalesce(e.deleted_at, now()),
      deleted_reason = coalesce(e.deleted_reason, 'provider_removed'),
      provider_deleted_at = coalesce(e.provider_deleted_at, now()),
      updated_at = now()
    where e.id = coalesce(public.release_bank_payment_v1(v_other, 'withdrawn'), v_other.id);
  end if;
  if v_replaced is not null then
    select * into v_old from public.expenses e where e.id = v_replaced for update;
  end if;

  -- A bank counts money that leaves the account as positive.
  v_type := case
    when v_amount > 0 then 'expense'
    when v_amount < 0 then 'income'
    else coalesce(p_payment ->> 'type', 'expense')
  end;

  if v_old.id is not null then
    v_edits := v_old.user_overrides;
    v_is_fixed := v_old.split_group_id is not null or v_old.is_recurring is true;
    v_returns := coalesce(v_old.deleted_reason = 'provider_removed', false);
    -- The same posting day: a payment does not move because dates are read
    -- differently now, only when the bank names another day of the purchase.
    -- It can do that seconds after it has sent the payment.
    if v_posted = public.bank_payment_day_v1(v_old) and (
      not coalesce(v_old.raw_provider_payload ? 'authorized_date', false)
      or coalesce(v_payload ->> 'authorized_date', v_old.raw_provider_payload ->> 'authorized_date')
        is not distinct from v_old.raw_provider_payload ->> 'authorized_date'
    ) then
      v_date := coalesce((v_old.provider_fields ->> 'date')::date, v_date);
    end if;
    -- A category stays until the bank itself says something else.
    v_known_category := nullif(trim(
      case when v_edits ? 'category' then v_old.provider_fields ->> 'category' else v_old.category end
    ), 'uncategorized');
    if v_known_category <> '' and (
      coalesce(v_category, '') = ''
      or upper(coalesce(v_payload #>> '{personal_finance_category,detailed}', ''))
        = coalesce(v_old.provider_pfc_detailed, '')
    ) then
      v_category := v_known_category;
      v_category_source := v_old.provider_fields ->> 'category_source';
    end if;
    -- An archived wallet takes no new payments, but keeps the ones it has.
    if v_wallet is null and v_currency = upper(v_old.currency)
      and p_payment -> 'archived_wallet_ids' ? v_old.account_id::text then
      v_wallet := v_old.account_id;
    end if;
  end if;

  v_pending_id := coalesce(
    nullif(nullif(p_payment ->> 'provider_pending_transaction_id', ''), v_id),
    nullif(v_old.provider_transaction_id, v_id),
    v_old.provider_pending_transaction_id
  );
  -- update-expense compares these with what the payment shows, and what differs
  -- is the user's change.
  v_bank := jsonb_build_object(
    'amount_cents', v_cents,
    'currency', v_currency,
    'date', v_date,
    'posted_date', v_posted,
    'type', v_type,
    'category', coalesce(v_category, 'uncategorized'),
    'category_source', v_category_source,
    'raw_text', p_payment -> 'raw_text',
    'merchant', p_payment -> 'merchant',
    'merchant_structured_name', p_payment -> 'merchant_structured_name',
    'source', p_payment -> 'source',
    'is_recurring', false,
    'recurrence_rule', null,
    'raw_provider_payload', v_payload,
    'normalized_amount_cents', v_cents,
    'base_currency', v_currency,
    'fx_rate', 1,
    'bank_account_id', v_account,
    'account_type', p_payment -> 'account_type',
    'account_subtype', p_payment -> 'account_subtype',
    'household_id', p_household_id,
    'account_id', v_wallet,
    'contact_id', null
  );

  if v_old.id is null then
    insert into public.expenses (
      user_id, household_id, bank_account_id, account_id, provider, provider_transaction_id,
      provider_pending_transaction_id, provider_posted_from_pending_transaction_id, provider_sync_cursor_generation,
      amount_cents, currency, normalized_amount_cents, base_currency, fx_rate,
      date, type, category, raw_text, merchant, source,
      raw_provider_payload, provider_fields, sync_version, classification_source, deleted_at, deleted_reason
    )
    values (
      p_user_id, p_household_id, v_account, v_wallet, 'plaid', v_id,
      v_pending_id, v_pending_id, p_generation,
      v_cents, v_currency, v_cents, v_currency, 1,
      v_date, v_type, v_bank ->> 'category', p_payment ->> 'raw_text', p_payment ->> 'merchant', p_payment ->> 'source',
      v_payload, v_bank, 1, 'bank',
      case when not v_is_shared then now() end, case when not v_is_shared then 'bank_account_inactive' end
    )
    returning id into expense_id;
    outcome := 'inserted';
    is_news := true;
    return;
  end if;

  expense_id := v_old.id;
  if v_old.provider_transaction_id = v_id and not v_returns and v_old.classification_version >= 3
    and v_old.provider_fields - array['recurring_reconciliation', 'ai_checked_at'] = v_bank then
    outcome := 'unchanged';
    is_news := false;
    return;
  end if;
  if v_old.provider_fields ? 'recurring_reconciliation' then
    v_bank := v_bank || jsonb_build_object('recurring_reconciliation', v_old.provider_fields -> 'recurring_reconciliation');
  end if;

  update public.expenses e
  set provider_transaction_id = v_id,
    provider_pending_transaction_id = v_pending_id,
    provider_posted_from_pending_transaction_id = v_pending_id,
    provider_sync_cursor_generation = p_generation,
    raw_provider_payload = v_payload,
    provider_fields = v_bank,
    sync_version = e.sync_version + 1,
    amount_cents = case when v_is_fixed or v_edits ? 'amount_cents' then e.amount_cents else v_cents end,
    currency = case when v_is_fixed or v_edits ? 'currency' then e.currency else v_currency end,
    normalized_amount_cents = case
      when v_is_fixed or v_edits ?| array['amount_cents', 'currency'] then e.normalized_amount_cents
      else v_cents
    end,
    base_currency = case when v_is_fixed or v_edits ? 'currency' then e.base_currency else v_currency end,
    fx_rate = case when v_is_fixed or v_edits ? 'currency' then e.fx_rate else 1 end,
    date = case when e.is_recurring is true or v_edits ? 'date' then e.date else v_date end,
    type = case when e.is_recurring is true or v_edits ? 'type' then e.type else v_type end,
    category = case when e.is_recurring is true or v_edits ? 'category' then e.category else v_bank ->> 'category' end,
    raw_text = case when e.is_recurring is true or v_edits ? 'raw_text' then e.raw_text else p_payment ->> 'raw_text' end,
    merchant = case when e.is_recurring is true or v_edits ? 'merchant' then e.merchant else p_payment ->> 'merchant' end,
    source = case when e.is_recurring is true or v_edits ? 'source' then e.source else p_payment ->> 'source' end,
    household_id = case when v_is_fixed or v_edits ? 'household_id' then e.household_id else p_household_id end,
    account_id = case
      when v_is_fixed or v_edits ? 'account_id' then e.account_id
      -- The wallet of the account cannot hold a payment the user moved to
      -- another Space or currency.
      when v_edits ?| array['household_id', 'currency'] then null
      else v_wallet
    end,
    deleted_at = case when v_returns then case when not v_is_shared then now() end else e.deleted_at end,
    deleted_reason = case
      when v_returns then case when not v_is_shared then 'bank_account_inactive' end
      else e.deleted_reason
    end,
    provider_deleted_at = case when v_returns then null else e.provider_deleted_at end,
    updated_at = now()
  where e.id = v_old.id
  returning v_returns or v_old.provider_pending
    or (e.provider_fields ->> 'merchant', e.provider_fields ->> 'raw_text', e.analytics_class, e.analytics_direction)
      is distinct from (
        v_old.provider_fields ->> 'merchant', v_old.provider_fields ->> 'raw_text', v_old.analytics_class,
        v_old.analytics_direction
      )
  into is_news;

  if v_old.split_group_id is not null and v_old.amount_cents <> v_cents
    and upper(v_old.currency) = v_currency and not v_edits ? 'amount_cents' then
    perform public.set_split_expense_amount_v1(v_old.id, v_cents);
  end if;
  -- A changed amount drops what was paid in another currency, because that
  -- belongs to an amount somebody typed. Here only the bank's figure is newer.
  if v_old.original_amount_cents is not null and v_old.amount_cents <> v_cents then
    update public.expenses e
    set original_amount_cents = v_old.original_amount_cents, original_currency = v_old.original_currency
    where e.id = v_old.id and e.original_amount_cents is null;
  end if;
  outcome := 'updated';
end;
$$;

-- Stores what one sync of a bank has found.
create or replace function public.apply_plaid_sync_batch_v2(p_user_id uuid, p_bank_connection_id uuid, p_expected_cursor_generation integer, p_next_cursor text, p_expense_inserts jsonb, p_expense_updates jsonb, p_removed_provider_transaction_ids text[], p_removed_bank_account_ids uuid[], p_processed_bank_account_ids uuid[], p_account_upserts jsonb, p_inactive_bank_account_ids uuid[], p_raw_transactions jsonb, p_sync_status jsonb, p_is_ready boolean, p_recurring_refresh_required boolean, p_lock_token uuid, p_audit_id uuid default null::uuid) returns jsonb
    language plpgsql security definer
    set search_path to ''
    set statement_timeout to '60s'
    as $$
declare
  v_now constant timestamptz := now();
  v_generation constant integer := coalesce(p_expected_cursor_generation, 0);
  v_accounts constant uuid[] := coalesce(p_processed_bank_account_ids, '{}');
  v_removed_ids constant text[] := coalesce(p_removed_provider_transaction_ids, '{}');
  v_connection public.bank_connections%rowtype;
  v_metadata jsonb;
  v_item jsonb;
  v_account public.bank_accounts%rowtype;
  v_sent jsonb;
  v_payments jsonb[];
  v_payment jsonb;
  v_place integer := 1;
  v_last integer;
  v_alone_until integer := 0;
  v_stored record;
  v_part_changed uuid[];
  v_part_news uuid[];
  v_part_new integer[];
  v_part_updated integer;
  v_changed uuid[] := '{}';
  v_news uuid[] := '{}';
  v_new integer[] := '{}';
  v_updated integer := 0;
  v_removed integer := 0;
  v_matched uuid[] := '{}';
  v_failures jsonb := '[]'::jsonb;
  v_problems jsonb := '[]'::jsonb;
  v_row public.expenses%rowtype;
  v_from date;
  v_unsettled_from date;
  v_is_settled boolean := true;
  v_records jsonb;
begin
  if coalesce(auth.jwt() ->> 'role', '') <> 'service_role' then
    raise exception 'OCCURRENCE_UNAUTHORIZED';
  end if;
  if jsonb_typeof(coalesce(p_expense_inserts, '[]'::jsonb)) <> 'array'
    or jsonb_typeof(coalesce(p_expense_updates, '[]'::jsonb)) <> 'array'
    or jsonb_typeof(coalesce(p_account_upserts, '[]'::jsonb)) <> 'array'
    or jsonb_typeof(coalesce(p_raw_transactions, '[]'::jsonb)) <> 'array'
    or jsonb_typeof(coalesce(p_sync_status, '{}'::jsonb)) <> 'object' then
    raise exception 'Plaid sync payloads are invalid' using errcode = '22023';
  end if;

  -- 1. Locks, always in this order: the user's bank payments, their series, the
  -- connection. The first is also taken to match and to settle payments.
  perform pg_advisory_xact_lock(hashtextextended('bank_payments:' || p_user_id::text, 0));
  perform t.id
  from public.expenses t
  where t.user_id = p_user_id
    and t.is_recurring is true
    and t.deleted_at is null
    and t.provider_fields ->> 'source' = 'plaid_recurring_template'
  order by t.id
  for update;

  select * into v_connection
  from public.bank_connections
  where id = p_bank_connection_id
    and user_id = p_user_id
    and provider = 'plaid'
    and removed_at is null
    and status <> 'disabled'
    and coalesce(item_status, '') not in ('removed', 'pending_removal')
  for update;
  if v_connection.id is null then
    raise exception 'Plaid connection not found' using errcode = 'P0002';
  end if;
  if coalesce(v_connection.cursor_generation, 0) <> v_generation then
    raise exception 'Plaid cursor generation changed during sync' using errcode = '40001';
  end if;
  perform 1
  from public.bank_sync_locks
  where bank_connection_id = p_bank_connection_id
    and lock_token = p_lock_token
    and locked_until > v_now
  for update;
  if not found then
    raise exception 'Plaid sync lock lease was lost' using errcode = '40001';
  end if;
  if v_connection.household_id is not null and not exists (
    select 1
    from public.household_members member
    where member.household_id = v_connection.household_id and member.user_id = p_user_id
  ) then
    raise exception 'Plaid batch contains an unauthorized household' using errcode = '42501';
  end if;

  v_metadata := coalesce(v_connection.metadata, '{}'::jsonb);
  v_unsettled_from := (v_metadata ->> 'unsettled_from')::date;
  if coalesce(p_sync_status, '{}'::jsonb) <> '{}'::jsonb or not coalesce(p_is_ready, false) then
    v_metadata := v_metadata || (
      select jsonb_build_object(
        'initial_update_complete', progress.is_initial_done,
        'historical_update_complete', progress.is_history_done,
        'sync_status_updated_at', v_now,
        'plaid_sync_status', coalesce(v_metadata -> 'plaid_sync_status', '{}'::jsonb) || jsonb_build_object(
          'initial_update_complete', progress.is_initial_done,
          'historical_update_complete', progress.is_history_done,
          'transactions_update_status', p_sync_status ->> 'transactions_update_status',
          'updated_at', v_now
        )
      )
      from (
        select
          coalesce((v_metadata #>> '{plaid_sync_status,initial_update_complete}')::boolean, false)
            or coalesce((p_sync_status ->> 'initial_update_complete')::boolean, false) as is_initial_done,
          coalesce((v_metadata #>> '{plaid_sync_status,historical_update_complete}')::boolean, false)
            or coalesce((p_sync_status ->> 'historical_update_complete')::boolean, false) as is_history_done
      ) progress
    );
  end if;

  -- The bank is still collecting: nothing is stored, and the cursor stays.
  if not coalesce(p_is_ready, false) then
    update public.bank_connections
    set metadata = v_metadata,
      last_sync_attempt_at = v_now,
      status = 'pending',
      item_status = 'initial_sync_in_progress',
      updated_at = v_now
    where id = p_bank_connection_id;
    update public.bank_sync_audit
    set status = 'deferred', synced_accounts = 0, inserted_transactions = 0, updated_transactions = 0,
      finished_at = v_now, error_message = null
    where id = p_audit_id and bank_connection_id = p_bank_connection_id;
    insert into public.plaid_sync_events (bank_connection_id, bank_sync_audit_id, event_type, payload)
    values (p_bank_connection_id, p_audit_id, 'batch_not_ready', jsonb_build_object(
      'cursor_generation', v_generation,
      'transactions_update_status', p_sync_status ->> 'transactions_update_status'
    ));
    return jsonb_build_object(
      'inserted', 0, 'updated', 0, 'removed', 0, 'matched', 0, 'accounts_processed', 0,
      'inserted_records', '[]'::jsonb, 'problems', '[]'::jsonb,
      'cursor_generation', v_generation, 'is_ready', false, 'recurring_refresh_required', false
    );
  end if;

  -- 2. Accounts and their wallets
  for v_item in select value from jsonb_array_elements(coalesce(p_account_upserts, '[]'::jsonb)) loop
    begin
      v_account := jsonb_populate_record(null::public.bank_accounts, v_item);
      if v_account.user_id is distinct from p_user_id
        or v_account.bank_connection_id is distinct from p_bank_connection_id
        or v_account.provider is distinct from 'plaid'
        or v_account.provider_account_id is null
        or exists (
          select 1
          from public.bank_accounts existing
          where existing.id = v_account.id
            and (existing.user_id, existing.bank_connection_id, existing.provider)
              is distinct from (p_user_id, p_bank_connection_id, 'plaid')
        ) then
        raise exception 'Plaid account payload is outside the connection scope' using errcode = '42501';
      end if;
      insert into public.bank_accounts as stored (
        id, user_id, bank_connection_id, provider, plaid_account_id, provider_account_id,
        provider_persistent_account_id, name, official_name, mask, currency, type, subtype, status,
        provider_balance_current_cents, provider_balance_available_cents, provider_balance_limit_cents,
        provider_balance_updated_at, raw_provider_payload
      )
      values (
        v_account.id, p_user_id, p_bank_connection_id, 'plaid', v_account.plaid_account_id, v_account.provider_account_id,
        v_account.provider_persistent_account_id, v_account.name, v_account.official_name, v_account.mask,
        v_account.currency, v_account.type, v_account.subtype, v_account.status,
        v_account.provider_balance_current_cents, v_account.provider_balance_available_cents,
        v_account.provider_balance_limit_cents, v_account.provider_balance_updated_at, v_account.raw_provider_payload
      )
      on conflict (id) do update set
        plaid_account_id = excluded.plaid_account_id,
        provider_account_id = excluded.provider_account_id,
        provider_persistent_account_id = excluded.provider_persistent_account_id,
        name = excluded.name,
        official_name = excluded.official_name,
        mask = excluded.mask,
        currency = excluded.currency,
        type = excluded.type,
        subtype = excluded.subtype,
        -- The user stopped it (its wallet was deleted), maybe after this sync
        -- had begun.
        status = case when stored.status = 'disabled' then stored.status else excluded.status end,
        provider_balance_current_cents = excluded.provider_balance_current_cents,
        provider_balance_available_cents = excluded.provider_balance_available_cents,
        provider_balance_limit_cents = excluded.provider_balance_limit_cents,
        provider_balance_updated_at = excluded.provider_balance_updated_at,
        raw_provider_payload = excluded.raw_provider_payload,
        updated_at = v_now
      where (
          stored.plaid_account_id, stored.provider_account_id, stored.provider_persistent_account_id, stored.name,
          stored.official_name, stored.mask, stored.currency, stored.type, stored.subtype, stored.status,
          stored.provider_balance_current_cents, stored.provider_balance_available_cents,
          stored.provider_balance_limit_cents, stored.provider_balance_updated_at, stored.raw_provider_payload
        ) is distinct from (
          excluded.plaid_account_id, excluded.provider_account_id, excluded.provider_persistent_account_id, excluded.name,
          excluded.official_name, excluded.mask, excluded.currency, excluded.type, excluded.subtype, excluded.status,
          excluded.provider_balance_current_cents, excluded.provider_balance_available_cents,
          excluded.provider_balance_limit_cents, excluded.provider_balance_updated_at, excluded.raw_provider_payload
        );
    exception when others then
      -- One account that is connected twice must not stop the others.
      if sqlstate = '42501' or public.is_transient_error_v1(sqlstate) then raise; end if;
      v_problems := v_problems || public.bank_sync_problem_v1('account', sqlstate, sqlerrm, v_item ->> 'id');
    end;
  end loop;

  if exists (
    select 1
    from unnest(
      v_accounts || coalesce(p_removed_bank_account_ids, '{}') || coalesce(p_inactive_bank_account_ids, '{}')
    ) as named(id)
    where not exists (
      select 1
      from public.bank_accounts account
      where account.id = named.id
        and account.bank_connection_id = p_bank_connection_id
        and account.user_id = p_user_id
        and account.provider = 'plaid'
    )
  ) then
    raise exception 'Plaid batch contains an account outside the connection' using errcode = '42501';
  end if;

  update public.bank_accounts
  set status = 'inactive', updated_at = v_now
  where id = any(p_inactive_bank_account_ids)
    and status is distinct from 'disabled'
    and status is distinct from 'inactive';

  begin
    perform public.create_bank_wallets_v1(p_user_id, p_bank_connection_id);
  exception when others then
    if public.is_transient_error_v1(sqlstate) then raise; end if;
    v_problems := v_problems || public.bank_sync_problem_v1('wallets', sqlstate, sqlerrm, null);
  end;

  begin
    with returned as (
      update public.expenses e
      set deleted_at = null, deleted_reason = null, updated_at = v_now
      from public.bank_accounts account
      where account.id = any(v_accounts)
        and account.status = 'active'
        and e.bank_account_id = account.id
        and e.user_id = p_user_id
        and e.provider = 'plaid'
        and e.deleted_reason = 'bank_account_inactive'
      returning e.id
    )
    select coalesce(array_agg(returned.id), '{}') into v_changed from returned;
  exception when others then
    if public.is_transient_error_v1(sqlstate) then raise; end if;
    v_problems := v_problems || public.bank_sync_problem_v1('account_returns', sqlstate, sqlerrm, null);
  end;

  -- 3. What the bank sent, word for word. Before the payments: storing one reads
  -- the merchant from here.
  delete from public.bank_transaction_raw raw
  where raw.bank_connection_id = p_bank_connection_id
    and raw.provider = 'plaid'
    and (
      (raw.bank_account_id = any(p_removed_bank_account_ids) and raw.provider_transaction_id = any(v_removed_ids))
      or (raw.failed_at is not null and raw.bank_account_id is null and (
        raw.provider_transaction_id = any(v_removed_ids)
        or raw.provider_transaction_id in (
          select sent.value ->> 'provider_transaction_id'
          from jsonb_array_elements(coalesce(p_raw_transactions, '[]'::jsonb)) sent(value)
        )
      ))
    );
  insert into public.bank_transaction_raw as stored (
    bank_connection_id, bank_account_id, provider, provider_transaction_id, payload,
    failure_code, failure_message, failed_at
  )
  select p_bank_connection_id, account.id, 'plaid', sent.value ->> 'provider_transaction_id', sent.value -> 'payload',
    case when account.id is null then 'unknown_account' end,
    case when account.id is null then 'The bank had not listed this account' end,
    case when account.id is null then v_now end
  from (
    select distinct on (item.value ->> 'bank_account_id', item.value ->> 'provider_transaction_id') item.value
    from jsonb_array_elements(coalesce(p_raw_transactions, '[]'::jsonb)) with ordinality item(value, place)
    where coalesce(item.value ->> 'provider_transaction_id', '') <> ''
      and jsonb_typeof(item.value -> 'payload') = 'object'
      and not (item.value ->> 'provider_transaction_id' = any(v_removed_ids))
    order by item.value ->> 'bank_account_id', item.value ->> 'provider_transaction_id', item.place desc
  ) sent
  left join public.bank_accounts account
    on account.id::text = sent.value ->> 'bank_account_id' and account.bank_connection_id = p_bank_connection_id
  on conflict (bank_account_id, provider, provider_transaction_id) do update
  set payload = excluded.payload, failure_code = null, failure_message = null, failed_at = null
  where stored.payload is distinct from excluded.payload or stored.failed_at is not null;

  -- 4. Payments, with what is the same for all of one account looked up once.
  -- The Edge Function before this release puts the user's changes into the
  -- visible fields, so provider_fields has the bank's own word.
  select coalesce(jsonb_agg(
    case when jsonb_typeof(item.value -> 'provider_fields') = 'object'
      then (item.value - 'provider_fields') || (item.value -> 'provider_fields')
      else item.value
    end order by item.place), '[]'::jsonb)
  into v_sent
  from jsonb_array_elements(
    coalesce(p_expense_inserts, '[]'::jsonb) || coalesce(p_expense_updates, '[]'::jsonb)
  ) with ordinality item(value, place);

  with places as materialized (
    select account.id, upper(trim(account.currency)) as currency, jsonb_build_object(
        'is_shared', coalesce(account.status, 'active') = 'active',
        'account_type', lower(trim(account.type)),
        'account_subtype', lower(trim(account.subtype)),
        'archived_wallet_ids', coalesce((
          select jsonb_agg(wallet.id)
          from public.accounts wallet
          where wallet.user_id = p_user_id and wallet.linked_bank_account_id = account.id and wallet.is_archived
        ), '[]'::jsonb)
      ) as facts,
      (
        select wallet.id
        from public.accounts wallet
        where wallet.user_id = p_user_id
          and wallet.linked_bank_account_id = account.id
          and not wallet.is_archived
          and upper(trim(wallet.currency)) = upper(trim(account.currency))
          and wallet.household_id is not distinct from v_connection.household_id
        order by wallet.created_at, wallet.id
        limit 1
      ) as wallet_id
    from public.bank_accounts account
    where account.bank_connection_id = p_bank_connection_id
  )
  select coalesce(array_agg(
      sent.value || coalesce(places.facts, '{}'::jsonb) || jsonb_build_object(
        'is_known', places.id is not null,
        'wallet_id', case when upper(trim(sent.value ->> 'currency')) = places.currency then places.wallet_id end,
        'replaces', replaced.expense_id
      ) order by sent.place), '{}')
  into v_payments
  from jsonb_array_elements(v_sent) with ordinality sent(value, place)
  left join places on places.id::text = sent.value ->> 'bank_account_id'
  left join public.replaced_bank_payments_v1(p_user_id, v_sent, v_removed_ids) replaced
    on replaced.provider_transaction_id = sent.value ->> 'provider_transaction_id'
  -- A pending payment whose posted one is here as well.
  where not exists (
    select 1
    from jsonb_array_elements(v_sent) posted(value)
    where posted.value ->> 'provider_pending_transaction_id' = sent.value ->> 'provider_transaction_id'
      and posted.value ->> 'provider_transaction_id' <> all(array[
        sent.value ->> 'provider_transaction_id', coalesce(sent.value ->> 'provider_pending_transaction_id', '')
      ])
  );

  -- Many at a time, because every part that can fail alone has its price. A part
  -- with an odd payment is repeated one by one.
  while v_place <= cardinality(v_payments) loop
    v_last := case when v_place <= v_alone_until then v_place else least(v_place + 499, cardinality(v_payments)) end;
    begin
      v_part_changed := '{}';
      v_part_news := '{}';
      v_part_new := '{}';
      v_part_updated := 0;
      for v_index in v_place..v_last loop
        v_payment := v_payments[v_index];
        if not (v_payment ->> 'is_known')::boolean then
          raise exception 'The bank had not listed this account' using errcode = 'MB001';
        elsif length(coalesce(trim(v_payment ->> 'currency'), '')) <> 3
          or (v_payment ->> 'has_official_currency')::boolean is false then
          raise exception 'Currency % is not supported', v_payment ->> 'currency' using errcode = 'MB002';
        end if;
        select * into v_stored
        from public.store_bank_payment_v1(p_user_id, v_connection.household_id, v_generation, v_payment);
        if v_stored.outcome <> 'unchanged' then
          v_part_changed := v_part_changed || v_stored.expense_id;
        end if;
        if v_stored.is_news then
          v_part_news := v_part_news || v_stored.expense_id;
        end if;
        if v_stored.outcome = 'inserted' then
          v_part_new := v_part_new || v_index;
        elsif v_stored.outcome = 'updated' then
          v_part_updated := v_part_updated + 1;
        end if;
      end loop;
      perform public.apply_payee_answers_v1(p_user_id, v_part_news, true);
      v_changed := v_changed || v_part_changed;
      v_news := v_news || v_part_news;
      v_new := v_new || v_part_new;
      v_updated := v_updated + v_part_updated;
      v_place := v_last + 1;
    exception when others then
      if public.is_transient_error_v1(sqlstate) then raise; end if;
      if v_last > v_place then
        v_alone_until := v_last;
      else
        v_payment := v_payments[v_place];
        v_failures := v_failures || jsonb_build_object(
          'bank_account_id', case when (v_payment ->> 'is_known')::boolean then v_payment ->> 'bank_account_id' end,
          'provider_transaction_id', v_payment ->> 'provider_transaction_id',
          'payload', v_payment -> 'raw_provider_payload',
          'code', case sqlstate when 'MB001' then 'unknown_account' when 'MB002' then 'unsupported_currency' else sqlstate end,
          'message', left(sqlerrm, 300)
        );
        v_place := v_place + 1;
      end if;
    end;
  end loop;

  -- What the bank took back, also while its account is not shared. An entry of the
  -- user that held the payment stays.
  for v_row in
    select e.*
    from public.expenses e
    where e.user_id = p_user_id
      and e.provider = 'plaid'
      and e.bank_account_id = any(p_removed_bank_account_ids)
      and e.provider_transaction_id = any(v_removed_ids)
      and (e.deleted_at is null or e.deleted_reason = 'bank_account_inactive')
    order by e.id
    for update
  loop
    begin
      if public.release_bank_payment_v1(v_row, 'withdrawn') is null then
        update public.expenses
        set deleted_at = v_now, deleted_reason = 'provider_removed', provider_deleted_at = v_now, updated_at = v_now
        where id = v_row.id;
      end if;
      v_removed := v_removed + 1;
    exception when others then
      if public.is_transient_error_v1(sqlstate) then raise; end if;
      v_problems := v_problems || public.bank_sync_problem_v1('removal', sqlstate, sqlerrm, v_row.id::text);
    end;
  end loop;

  -- Kept for the next sync, which sends them again.
  insert into public.bank_transaction_raw as stored (
    bank_connection_id, bank_account_id, provider, provider_transaction_id, payload,
    failure_code, failure_message, failed_at
  )
  select p_bank_connection_id, failed.bank_account_id, 'plaid', failed.provider_transaction_id,
    coalesce(failed.payload, '{}'::jsonb), failed.code, failed.message, v_now
  from jsonb_to_recordset(v_failures) failed(
    bank_account_id uuid, provider_transaction_id text, payload jsonb, code text, message text
  )
  where failed.provider_transaction_id <> ''
    and (failed.bank_account_id is not null or not exists (
      select 1
      from public.bank_transaction_raw raw
      where raw.bank_connection_id = p_bank_connection_id
        and raw.failed_at is not null
        and raw.provider_transaction_id = failed.provider_transaction_id
    ))
  on conflict (bank_account_id, provider, provider_transaction_id) do update
  set failure_code = excluded.failure_code, failure_message = excluded.failure_message, failed_at = excluded.failed_at;
  select v_problems || coalesce(jsonb_agg(jsonb_build_object(
      'step', 'payment', 'code', raw.failure_code, 'message', raw.failure_message, 'id', raw.provider_transaction_id
    ) order by raw.provider_transaction_id), '[]'::jsonb)
  into v_problems
  from public.bank_transaction_raw raw
  where raw.bank_connection_id = p_bank_connection_id and raw.failed_at = v_now;

  -- 5. What the user had recorded before. The last days are always looked at, so
  -- what failed once is made good, and so is what was saved or changed since the
  -- last sync: another one may have been running then.
  select least(
    v_now::date - 30,
    v_unsettled_from,
    (select min(e.date) - 7 from public.expenses e where e.id = any(v_changed)),
    (
      select min(e.date)
      from public.expenses e
      where e.user_id = p_user_id and e.provider is null and e.deleted_at is null and e.is_recurring is not true
        and greatest(e.created_at, e.updated_at) > v_connection.last_successful_sync_at - interval '1 hour'
    )
  ) into v_from;
  begin
    v_matched := public.match_bank_payments_v1(p_user_id, v_from, null);
    perform public.bills_follow_payments_v1(v_changed || v_matched);
  exception when query_canceled or others then
    if sqlstate <> '57014' and public.is_transient_error_v1(sqlstate) then raise; end if;
    v_problems := v_problems || public.bank_sync_problem_v1('entries', sqlstate, sqlerrm, null);
    v_is_settled := false;
  end;

  -- 6. Recurring bills
  if cardinality(v_accounts) > 0 then
    begin
      v_problems := v_problems || public.reconcile_bank_series_v1(p_user_id, v_accounts);
    exception when query_canceled then
      v_problems := v_problems || public.bank_sync_problem_v1('series', sqlstate, sqlerrm, null);
    end;
  end if;

  -- 7. Transfers, and what other payments of a payee say. One that was stored
  -- later can have brought an answer for the name of another. The same days and
  -- changes as in step 5.
  begin
    perform public.apply_payee_answers_v1(p_user_id, v_news);
    perform public.settle_bank_transactions_v1(p_user_id, case
      when v_unsettled_from is null then v_changed || v_matched || array(
        select e.id
        from public.expenses e
        where e.user_id = p_user_id and e.provider = 'plaid'
          and (e.date >= v_now::date - 30 or e.updated_at > v_connection.last_successful_sync_at - interval '1 hour')
      )
    end);
  exception when query_canceled or others then
    if sqlstate <> '57014' and public.is_transient_error_v1(sqlstate) then raise; end if;
    v_problems := v_problems || public.bank_sync_problem_v1('transfers', sqlstate, sqlerrm, null);
    v_is_settled := false;
  end;

  -- 8. The connection
  -- Of an account that is not shared the bank may say nothing. Once it is shared
  -- again, its history is read from the start.
  update public.bank_accounts
  set last_synced_at = case when coalesce(status, 'active') = 'active' then v_now end
  where id = any(v_accounts);
  update public.bank_connections
  set cursor = p_next_cursor,
    plaid_cursor = p_next_cursor,
    cursor_generation = v_generation + 1,
    metadata = (v_metadata - 'unsettled_from')
      || case when v_is_settled then '{}'::jsonb else jsonb_build_object('unsettled_from', v_from) end,
    last_sync_attempt_at = v_now,
    last_successful_sync_at = v_now,
    last_synced_at = v_now,
    status = 'active',
    item_status = case
      when item_status in (
        'pending_relink', 'newly_connected', 'initial_sync_in_progress', 'reconnected', 'accounts_updated',
        'degraded_unhealthy', 'stale_but_healthy'
      ) then 'active'
      else coalesce(item_status, 'active')
    end,
    item_health_state = 'healthy',
    -- What was asked for after this sync began may be news it has not seen. Its
    -- audit row is written before the first request to the bank.
    needs_resync = needs_resync and coalesce(resync_requested_at >= (
      select audit.started_at
      from public.bank_sync_audit audit
      where audit.id = p_audit_id and audit.bank_connection_id = p_bank_connection_id
    ), false),
    -- The bank's seven-day notice ends with a new sign-in, not with a sync.
    relink_state = case
      when relink_state = 'required' and error_code in ('PENDING_EXPIRATION', 'PENDING_DISCONNECT') then 'required'
      when relink_state = 'new_accounts_available' then 'new_accounts_available'
    end,
    error_code = case
      when relink_state = 'required' and error_code in ('PENDING_EXPIRATION', 'PENDING_DISCONNECT') then error_code
    end,
    error_message = null,
    plaid_recurring_refresh_pending = plaid_recurring_refresh_pending or coalesce(p_recurring_refresh_required, false),
    updated_at = v_now
  where id = p_bank_connection_id;

  update public.bank_sync_audit
  set status = 'succeeded', synced_accounts = cardinality(v_accounts), inserted_transactions = cardinality(v_new),
    updated_transactions = v_updated, finished_at = v_now, error_message = null
  where id = p_audit_id and bank_connection_id = p_bank_connection_id;
  insert into public.plaid_sync_events (bank_connection_id, bank_sync_audit_id, event_type, severity, payload)
  values (
    p_bank_connection_id, p_audit_id, 'batch_applied',
    case when v_problems = '[]'::jsonb then 'info' else 'warning' end,
    jsonb_build_object(
      'inserted', cardinality(v_new),
      'updated', v_updated,
      'removed', v_removed,
      'matched', cardinality(v_matched),
      'accounts', cardinality(v_accounts),
      'cursor_generation', v_generation + 1,
      'problems', v_problems
    )
  );

  -- The new payments as they are now: one that was matched is the user's entry.
  select coalesce(jsonb_agg(jsonb_build_object(
      'id', e.id, 'provider_transaction_id', e.provider_transaction_id, 'amount_cents', e.amount_cents,
      'currency', e.currency, 'date', e.date, 'type', e.type, 'category', e.category, 'raw_text', e.raw_text,
      'merchant', e.merchant, 'is_recurring', e.is_recurring, 'recurrence_rule', e.recurrence_rule,
      'created_at', e.created_at, 'updated_at', e.updated_at, 'bank_account_id', e.bank_account_id,
      'account_id', e.account_id, 'user_id', e.user_id, 'household_id', e.household_id, 'contact_id', e.contact_id,
      'analytics_class', e.analytics_class, 'classification_source', e.classification_source,
      'classification_review_state', e.classification_review_state,
      'classification_review_reason', e.classification_review_reason,
      'provider_pfc_confidence', e.provider_pfc_confidence, 'parent_recurring_id', e.parent_recurring_id,
      'scheduled_occurrence_date', e.scheduled_occurrence_date, 'recurring_confirmed_at', e.recurring_confirmed_at,
      'recurring_confirmation_source', e.recurring_confirmation_source
    ) order by stored.place), '[]'::jsonb)
  into v_records
  from (
    select new_payment.place, v_payments[new_payment.place] ->> 'provider_transaction_id' as id
    from unnest(v_new) new_payment(place)
  ) stored
  join public.expenses e
    on e.user_id = p_user_id and e.provider = 'plaid' and e.provider_transaction_id = stored.id
  where e.deleted_at is null and e.bank_account_id = any(v_accounts);

  return jsonb_build_object(
    'inserted', cardinality(v_new),
    'updated', v_updated,
    'removed', v_removed,
    'matched', cardinality(v_matched),
    'accounts_processed', cardinality(v_accounts),
    'inserted_records', v_records,
    'problems', v_problems,
    'cursor_generation', v_generation + 1,
    'is_ready', true,
    'recurring_refresh_required', coalesce(p_recurring_refresh_required, false)
  );
end;
$$;

revoke all on function public.is_transient_error_v1(text) from public, anon, authenticated;
revoke all on function public.bank_sync_problem_v1(text, text, text, text) from public, anon, authenticated;
revoke all on function public.create_bank_wallets_v1(uuid, uuid) from public, anon, authenticated;
grant execute on function public.create_bank_wallets_v1(uuid, uuid) to service_role;
revoke all on function public.match_confirmed_bills_v1(uuid) from public, anon, authenticated;
revoke all on function public.reconcile_bank_series_v1(uuid, uuid[]) from public, anon, authenticated;
grant execute on function public.reconcile_bank_series_v1(uuid, uuid[]) to service_role;
revoke all on function public.first_missing_bank_day_v1(uuid) from public, anon, authenticated;
revoke all on function public.replaced_bank_payments_v1(uuid, jsonb, text[]) from public, anon, authenticated;
revoke all on function public.store_bank_payment_v1(uuid, uuid, integer, jsonb) from public, anon, authenticated;

commit;
