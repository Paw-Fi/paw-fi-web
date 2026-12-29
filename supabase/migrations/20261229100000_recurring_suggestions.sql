-- Suggested recurring bills and income.
--
-- The Recurring page suggests series from payments the user already recorded
-- (by hand, AI, bank sync, notification, Apple Pay, file). Detection itself is
-- one pure module in the Edge Functions (shared/recurring-suggestions.ts); it
-- runs on demand over the last 400 days (800 for a payee paid a few times, so
-- a yearly bill is found), so there is nothing to backfill and a stored
-- suggestion can never disagree with the transactions. The database owns what
-- must be exact: which rows are evidence, the permanent dismissals, and
-- turning a suggestion into a series.
--
-- * list_recurring_suggestion_evidence_v1 answers the actor's own ordinary
--   payments of one scope (Personal or one Space), the series that scope
--   already has and the actor's dismissals. Another member's payments are
--   never read, and payments of a different privacy never share a suggestion.
-- * accept_recurring_suggestion_v1 creates one ordinary recurring template and
--   links its past payments through the existing ledger, in one transaction.
--   A linked payment keeps its id, date, amount, category, pocket, wallet,
--   currency, Space, split and merchant. Dates of the schedule before the last
--   payment that no payment paid are excluded dates, not skipped occurrences:
--   they were never due. A repeated or concurrent accept answers the series
--   the first one created.
-- * dismiss_recurring_suggestion_v1 remembers the series for good: its
--   payments, and its merchant, amount and last payment for the time when
--   detection no longer reads those payments. A dismissal wins over a late accept.
-- * The confirmation source 'linked', in the ledger and on the transaction,
--   marks a payment that existed before its series. It stays the user's ordinary
--   transaction: it keeps its own merchant when the series is renamed, the ledger
--   follows its edits, and it leaves the series when either moves to another
--   Space or privacy. Undo detaches it; undoing any other payment
--   deletes the transaction the series recorded, which here would be the
--   user's own. Whether it is detached or deleted, its date was never due in
--   this series and does not become due: paying it again would count it twice.
-- * A series that so far holds nothing but its linked payments can be deleted
--   (can_delete, although has_history locks its schedule): its payments become
--   ordinary again and the series is not suggested again. Once it has recorded
--   a payment or a skipped date itself it is stopped, like any other series.
-- * Bank sync: a payment confirmed in a series the user manages belongs to that
--   series. reconcile_bank_recurring_occurrences_v1 raised for one that a bank
--   stream also names, which would have stopped the user's bank sync, and the
--   sync would have created a second series for the same bill
--   (bank_payments_in_own_series_v1, shared/plaid-recurring.ts).
-- * A dismissal follows its payments out of a deleted Space. A financial reset
--   clears the dismissals of the scopes it erases.
--
-- Redefined, otherwise unchanged: align_recurring_occurrence_merchant_evidence,
-- propagate_recurring_merchant_identity and is_confirmed_bank_recurring_link_v1
-- (20261205000000), unconfirm_recurring_occurrence_v1 and
-- reset_deleted_recurring_payment_v1 (20261222165000),
-- list_recurring_series_lifecycle_context_v1 (20261210120000) and
-- delete_recurring_series_v1 (20261222120000).
--
-- Release order: this migration, then recurring-read, recurring-lifecycle,
-- update-expense and plaid-sync-transactions, then the apps. Rollback: the
-- previous Edge Functions. Accepted series stay valid series, and the redefined
-- functions behave as before for every payment that is not linked.

-- 1. What is stored ----------------------------------------------------------

-- Each table in a transaction of its own, with a time limit: a request that has
-- written one of them may be waiting for another. If a step fails, the whole
-- file can run again.

-- 'linked': the payment existed before its series. Clients cannot write the
-- ledger, so its value decides; the transaction carries it to the apps. Stored
-- rows are checked in the step after, while people can write.
begin;
set local lock_timeout = '10s';

alter table public.recurring_occurrences
  drop constraint if exists recurring_occurrences_confirmation_source_check,
  add constraint recurring_occurrences_confirmation_source_check check (
    confirmation_source is null or confirmation_source in ('user', 'legacy_migration', 'system', 'linked')) not valid;

commit;

begin;
set local lock_timeout = '10s';

alter table public.expenses
  drop constraint if exists expenses_recurring_confirmation_source_check,
  add constraint expenses_recurring_confirmation_source_check check (
    recurring_confirmation_source is null
    or recurring_confirmation_source in ('user', 'legacy_migration', 'system', 'linked')) not valid;

commit;

begin;
set local lock_timeout = '10s';

alter table public.recurring_occurrences validate constraint recurring_occurrences_confirmation_source_check;
alter table public.expenses validate constraint expenses_recurring_confirmation_source_check;

commit;

begin;
set local lock_timeout = '10s';

-- The suggestions a user dismissed, for good. suggestion_id is the first
-- payment of the dismissed series, so a repeated dismissal is one row.
create table if not exists public.recurring_suggestion_dismissals (
  user_id uuid not null references auth.users(id) on delete cascade,
  suggestion_id uuid not null,
  -- A deleted Space leaves its payments to whoever recorded them, in Personal.
  household_id uuid references public.households(id) on delete set null,
  type text not null,
  currency text not null,
  merchant_key text,
  merchant_id uuid,
  amount_cents bigint not null,
  amount_varies boolean not null,
  last_date date not null,
  transaction_ids uuid[] not null,
  dismissed_at timestamptz not null default clock_timestamp(),
  primary key (user_id, suggestion_id)
);
create index if not exists recurring_suggestion_dismissals_household_idx
  on public.recurring_suggestion_dismissals (household_id) where household_id is not null;
alter table public.recurring_suggestion_dismissals enable row level security;
revoke all on public.recurring_suggestion_dismissals from public, anon, authenticated, service_role;

commit;

-- 2. Functions ---------------------------------------------------------------

begin;

-- Whether a stored transaction can be evidence of a recurring payment: real,
-- final, positive, in no series, and spending or income rather than a
-- transfer, refund, debt payment, fee or a bank row whose series is in review.
-- Instalments of a purchase are none either, even where they count as spending:
-- they end by themselves, many after the third.
create or replace function public.recurring_suggestion_eligible_v1(p_payment public.expenses)
returns boolean
language sql stable set search_path = ''
as $$
  select p_payment.deleted_at is null
    and p_payment.is_recurring is not true
    and p_payment.recurrence_rule is null
    and p_payment.parent_recurring_id is null
    and p_payment.scheduled_occurrence_date is null
    and p_payment.amount_cents > 0
    and p_payment.provider_pending is false
    and p_payment.analytics_is_final is true
    and p_payment.transfer_fee_transfer_id is null
    and (p_payment.provider is null or p_payment.analytics_class =
      case when p_payment.type::text = 'income' then 'income' else 'consumer_spend' end)
    and p_payment.provider_pfc_detailed is distinct from 'LOAN_PAYMENTS_BNPL'
    and coalesce(p_payment.provider_fields -> 'recurring_reconciliation', 'null'::jsonb) = 'null'::jsonb
    and lower(btrim(coalesce(p_payment.category, ''))) not in ('transfers', 'refunds', 'cashback');
$$;

-- The definition from 20261205000000_production_schema_baseline.sql, except
-- that a linked payment keeps its own merchant.
create or replace function public.align_recurring_occurrence_merchant_evidence()
returns trigger
language plpgsql set search_path to 'public'
as $$
declare v_template public.expenses%rowtype;
begin
  if new.parent_recurring_id is not null and coalesce(new.is_recurring, false) is false
    and new.recurring_confirmation_source is distinct from 'linked' then
    -- Explicit occurrence evidence and independent abstention remain row-owned.
    if coalesce(new.user_overrides, '{}'::jsonb) ?| array['merchant', 'merchant_id', 'merchant_structured_name']
       or (new.user_overrides -> 'merchant_auto_resolution_blocked' = 'true'::jsonb
         and (new.user_overrides ->> 'merchant_auto_resolution_blocked_inherited_from')
           is distinct from new.parent_recurring_id::text) then
      return new;
    end if;
    select * into v_template from public.expenses
    where id = new.parent_recurring_id and user_id = new.user_id
      and is_recurring is true and deleted_at is null;
    if found then
      if v_template.user_overrides -> 'merchant_auto_resolution_blocked' = 'true'::jsonb then
        new.user_overrides := coalesce(new.user_overrides, '{}'::jsonb) || jsonb_build_object(
          'merchant_auto_resolution_blocked', true,
          'merchant_auto_resolution_blocked_inherited_from', v_template.id::text);
      elsif new.user_overrides ->> 'merchant_auto_resolution_blocked_inherited_from' = v_template.id::text then
        new.user_overrides := new.user_overrides
          - 'merchant_auto_resolution_blocked' - 'merchant_auto_resolution_blocked_inherited_from';
      end if;
      -- Preserve the existing template-owned raw/structured identity relationship.
      new.merchant_id := v_template.merchant_id;
      new.merchant_structured_name := v_template.merchant_structured_name;
      new.merchant := v_template.merchant;
    end if;
  end if;
  return new;
end;
$$;

-- The definition from 20261205000000_production_schema_baseline.sql, except
-- that a linked payment is left alone.
create or replace function public.propagate_recurring_merchant_identity()
returns trigger
language plpgsql set search_path to 'public'
as $$
begin
  if new.is_recurring is true and (
    new.merchant is distinct from old.merchant or
    new.merchant_id is distinct from old.merchant_id or
    new.merchant_structured_name is distinct from old.merchant_structured_name or
    (new.user_overrides -> 'merchant_auto_resolution_blocked')
      is distinct from (old.user_overrides -> 'merchant_auto_resolution_blocked')
  ) then
    -- Alignment copies identity. Do not disguise propagation as a manual edit.
    update public.expenses
    set user_overrides = case
          when new.user_overrides -> 'merchant_auto_resolution_blocked' = 'true'::jsonb
          then coalesce(user_overrides, '{}'::jsonb) || jsonb_build_object(
            'merchant_auto_resolution_blocked', true,
            'merchant_auto_resolution_blocked_inherited_from', new.id::text)
          else coalesce(user_overrides, '{}'::jsonb)
            - 'merchant_auto_resolution_blocked' - 'merchant_auto_resolution_blocked_inherited_from'
        end,
        updated_at = now()
    where parent_recurring_id = new.id and user_id = new.user_id
      and recurring_confirmation_source is distinct from 'linked'
      and coalesce(is_recurring, false) is false and deleted_at is null
      and not (coalesce(user_overrides, '{}'::jsonb) ?| array['merchant', 'merchant_id', 'merchant_structured_name'])
      and ((user_overrides -> 'merchant_auto_resolution_blocked') is distinct from 'true'::jsonb
        or user_overrides ->> 'merchant_auto_resolution_blocked_inherited_from' = new.id::text);
  end if;
  return new;
end;
$$;

-- With p_transaction_ids (an accept) also the older payments of those payees,
-- marked older: they are linked too, but never decide what is suggested. All
-- others are the ones a list reads, its latest 5000, so both find the same.
create or replace function public.list_recurring_suggestion_evidence_v1(
  p_actor_user_id uuid, p_household_id uuid default null, p_transaction_ids uuid[] default null
) returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
declare
  v_role text := coalesce(nullif(auth.jwt() ->> 'role', ''), nullif(current_setting('request.jwt.claim.role', true), ''), '');
  v_today date;
begin
  if v_role <> 'service_role' then raise exception 'OCCURRENCE_UNAUTHORIZED'; end if;
  if p_actor_user_id is null then raise exception 'OCCURRENCE_INVALID_INPUT'; end if;
  if p_household_id is not null and not public.is_member_of_household(p_household_id, p_actor_user_id) then
    raise exception 'OCCURRENCE_UNAUTHORIZED';
  end if;
  v_today := public.recurring_user_wall_now_v1(p_actor_user_id)::date;

  return (
    with payment as (
      select e.id, e.date, e.amount_cents, e.type::text as type, upper(btrim(e.currency)) as currency,
        coalesce(e.privacy_scope::text, 'full') as privacy_scope, e.category, e.merchant_id,
        nullif(btrim(e.merchant), '') as merchant, e.raw_text,
        public.import_recurring_merchant_key_v1(coalesce(nullif(btrim(e.merchant), ''), e.raw_text)) as merchant_key,
        row_number() over (order by e.date desc, e.id) <= 5000 as listed
      from public.expenses e
      where e.user_id = p_actor_user_id
        and ((p_household_id is null and e.household_id is null) or e.household_id = p_household_id)
        and coalesce(e.is_recurring, false) = false
        and e.date <= v_today
        and (e.date >= v_today - 800 or p_transaction_ids is not null)
        and public.recurring_suggestion_eligible_v1(e)
      order by e.date desc, e.id
      limit case when p_transaction_ids is null then 5000 else 50000 end
    ), counted as (
      -- A payee paid once cannot recur. Payee names that are alike start alike.
      select payment.*, left(payment.merchant_key, 4) as key_start,
        count(*) over (partition by payment.type, payment.currency, left(payment.merchant_key, 4)) as same_start,
        case when payment.merchant_id is not null then
          count(*) over (partition by payment.type, payment.currency, payment.merchant_id) else 0 end as same_merchant,
        not payment.listed or payment.date < v_today - 400 and (payment.date < v_today - 800
          or count(*) filter (where payment.listed and payment.date >= v_today - 800)
          over (partition by payment.type, payment.currency, coalesce(payment.merchant_id::text, payment.merchant_key)) > 6) as older
      from payment
      where payment.merchant_key is not null
    ), accepted as materialized (
      -- Once, not for each of the older payments.
      select distinct counted.key_start, counted.merchant_id from counted
      where counted.id = any(p_transaction_ids)
    ), kept as (
      select * from counted
      where (counted.same_start > 1 or counted.same_merchant > 1)
        and (not counted.older or exists (
          select 1 from accepted
          where accepted.key_start = counted.key_start or accepted.merchant_id = counted.merchant_id))
    )
    select jsonb_build_object(
      'today', v_today,
      'payments', (
        select coalesce(jsonb_agg(jsonb_build_object(
          'id', kept.id, 'date', kept.date, 'amount_cents', kept.amount_cents, 'type', kept.type,
          'currency', kept.currency, 'privacy_scope', kept.privacy_scope, 'category', kept.category,
          'merchant_id', kept.merchant_id, 'merchant', kept.merchant, 'merchant_key', kept.merchant_key,
          'description', case when kept.merchant is null then kept.raw_text end, 'older', kept.older
        ) order by kept.date, kept.id), '[]'::jsonb) from kept),
      'series', (
        select coalesce(jsonb_agg(jsonb_build_object(
          'type', lower(coalesce(series.type::text, 'expense')),
          'currency', upper(coalesce(series.currency, '')),
          'merchant_id', series.merchant_id,
          'merchant_key', public.import_recurring_merchant_key_v1(
            coalesce(nullif(btrim(series.merchant), ''), series.raw_text)),
          'amount_cents', series.amount_cents,
          'frequency', lower(coalesce(nullif(btrim(series.recurrence_rule ->> 'frequency'), ''), 'monthly')),
          'interval', case when jsonb_typeof(series.recurrence_rule -> 'interval') = 'number'
            then greatest((series.recurrence_rule ->> 'interval')::numeric::integer, 1) else 1 end,
          'anchor_date', coalesce(nullif(series.recurrence_rule ->> 'anchor_date', '')::date, series.date),
          'end_date', nullif(series.recurrence_rule ->> 'end_date', '')::date,
          'payments', own.payments
        ) order by series.id), '[]'::jsonb)
        from public.expenses series
        cross join lateral (
          -- They tell its own bill from another one of the same payee. Those the
          -- user confirmed have the day and amount they expected (not recorded),
          -- the others what was really paid.
          select coalesce(jsonb_agg(jsonb_build_object(
            'date', occurrence.paid_date, 'amount_cents', occurrence.amount_cents,
            'recorded', coalesce(occurrence.confirmation_source in ('linked', 'system'), false)
          ) order by occurrence.paid_date, occurrence.id), '[]'::jsonb) as payments
          from public.recurring_occurrences occurrence
          where occurrence.recurring_id = series.id and occurrence.status = 'confirmed'
            and occurrence.paid_date >= v_today - 800
        ) own
        where series.is_recurring is true
          and series.recurrence_rule is not null
          and series.deleted_at is null
          and coalesce(series.recurrence_rule -> 'is_reminder' = 'true'::jsonb, false) = false
          and ((p_household_id is null and series.household_id is null and series.user_id = p_actor_user_id)
            or (series.household_id = p_household_id
              and (series.user_id = p_actor_user_id or series.privacy_scope::text = 'full')))),
      'dismissals', (
        select coalesce(jsonb_agg(jsonb_build_object(
          'type', dismissal.type, 'currency', dismissal.currency, 'merchant_id', dismissal.merchant_id,
          'merchant_key', dismissal.merchant_key, 'amount_cents', dismissal.amount_cents,
          'amount_varies', dismissal.amount_varies, 'last_date', dismissal.last_date
        ) order by dismissal.suggestion_id), '[]'::jsonb)
        from public.recurring_suggestion_dismissals dismissal
        where dismissal.user_id = p_actor_user_id
          and dismissal.household_id is not distinct from p_household_id),
      -- In any scope: a dismissed payment may have moved to another one.
      'dismissed_payment_ids', (
        select coalesce(jsonb_agg(kept.id order by kept.id), '[]'::jsonb)
        from kept
        where kept.id in (
          select unnest(dismissal.transaction_ids) from public.recurring_suggestion_dismissals dismissal
          where dismissal.user_id = p_actor_user_id))
    )
  );
end;
$$;

-- Everything a dismissal needs is read from the payments themselves, so it
-- does not depend on what the suggestion looked like on the device.
create or replace function public.record_recurring_suggestion_dismissal_v1(
  p_user_id uuid, p_household_id uuid, p_transaction_ids uuid[]
) returns void
language sql security definer set search_path = ''
as $$
  insert into public.recurring_suggestion_dismissals (
    user_id, suggestion_id, household_id, type, currency, merchant_key, merchant_id,
    amount_cents, amount_varies, last_date, transaction_ids)
  select p_user_id, (array_agg(payment.id order by payment.date, payment.id))[1], p_household_id,
    (array_agg(payment.type::text order by payment.date desc, payment.id desc))[1],
    (array_agg(upper(btrim(payment.currency)) order by payment.date desc, payment.id desc))[1],
    (array_agg(public.import_recurring_merchant_key_v1(
      coalesce(nullif(btrim(payment.merchant), ''), payment.raw_text))
      order by payment.date desc, payment.id desc))[1],
    (array_agg(payment.merchant_id order by payment.date desc, payment.id desc)
      filter (where payment.merchant_id is not null))[1],
    (array_agg(payment.amount_cents order by payment.date desc, payment.id desc))[1],
    max(payment.amount_cents) - min(payment.amount_cents) > greatest(1, round(max(payment.amount_cents) * 0.01)),
    max(payment.date), array_agg(payment.id order by payment.date, payment.id)
  from public.expenses payment
  where payment.id = any(p_transaction_ids) and payment.user_id = p_user_id
    and payment.household_id is not distinct from p_household_id
  having count(*) > 0
  on conflict (user_id, suggestion_id) do update set
    household_id = excluded.household_id, type = excluded.type, currency = excluded.currency,
    merchant_key = excluded.merchant_key, merchant_id = excluded.merchant_id,
    amount_cents = excluded.amount_cents, amount_varies = excluded.amount_varies,
    last_date = excluded.last_date, transaction_ids = excluded.transaction_ids;
$$;

-- One accept or dismiss of a user and scope at a time. Space writes take the
-- Space lock first, as confirm and split writes do.
create or replace function public.lock_recurring_suggestions_v1(p_actor_user_id uuid, p_household_id uuid)
returns void
language plpgsql security definer set search_path = ''
as $$
begin
  if p_household_id is not null then
    if not public.is_member_of_household(p_household_id, p_actor_user_id) then
      raise exception 'OCCURRENCE_UNAUTHORIZED';
    end if;
    perform pg_advisory_xact_lock(hashtextextended('household:' || p_household_id::text, 0));
  end if;
  perform pg_advisory_xact_lock(hashtextextended('recurring-suggestions:' || p_actor_user_id::text || ':'
    || coalesce(p_household_id::text, 'personal'), 0));
end;
$$;

create or replace function public.dismiss_recurring_suggestion_v1(
  p_actor_user_id uuid, p_household_id uuid, p_transaction_ids uuid[]
) returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
  v_role text := coalesce(nullif(auth.jwt() ->> 'role', ''), nullif(current_setting('request.jwt.claim.role', true), ''), '');
begin
  if v_role <> 'service_role' then raise exception 'OCCURRENCE_UNAUTHORIZED'; end if;
  if p_actor_user_id is null or coalesce(cardinality(p_transaction_ids), 0) = 0 then
    raise exception 'OCCURRENCE_INVALID_INPUT';
  end if;
  perform public.lock_recurring_suggestions_v1(p_actor_user_id, p_household_id);
  perform public.record_recurring_suggestion_dismissal_v1(p_actor_user_id, p_household_id, p_transaction_ids);
  return jsonb_build_object('status', 'dismissed');
end;
$$;

-- p_transaction_ids: the payments of the suggestion the user accepted.
-- p_plan: the series detected from the stored payments just now, or null when
-- there is none any more:
--   {type, currency, privacy_scope, category, frequency, interval, anchor_date,
--    through_date, payments: [{id, date, amount_cents}]}
-- anchor_date is the first date of the schedule; every date up to through_date
-- is past and never becomes due.
create or replace function public.accept_recurring_suggestion_v1(
  p_actor_user_id uuid, p_household_id uuid, p_transaction_ids uuid[], p_plan jsonb default null
) returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
  v_role text := coalesce(nullif(auth.jwt() ->> 'role', ''), nullif(current_setting('request.jwt.claim.role', true), ''), '');
  v_series_id uuid;
  v_plan_ids uuid[];
  v_type text;
  v_currency text;
  v_anchor date;
  v_through date;
  v_rule jsonb;
  v_payment public.expenses%rowtype;
  v_latest public.expenses%rowtype;
  v_template public.expenses%rowtype;
  v_slot date;
  v_slots date[] := '{}'::date[];
  v_ids uuid[] := '{}'::uuid[];
  v_account_id uuid;
  v_icon text;
  v_record jsonb;
  v_split public.expense_split_groups%rowtype;
  v_lines jsonb;
  v_result jsonb;
begin
  if v_role <> 'service_role' then raise exception 'OCCURRENCE_UNAUTHORIZED'; end if;
  if p_actor_user_id is null or coalesce(cardinality(p_transaction_ids), 0) = 0 then
    raise exception 'OCCURRENCE_INVALID_INPUT';
  end if;
  perform public.lock_recurring_suggestions_v1(p_actor_user_id, p_household_id);

  -- A retry, or the same suggestion accepted on another device.
  select occurrence.recurring_id into v_series_id
  from public.recurring_occurrences occurrence
  join public.expenses payment on payment.id = occurrence.actual_transaction_id
  join public.expenses series on series.id = occurrence.recurring_id and series.deleted_at is null
  where occurrence.actual_transaction_id = any(p_transaction_ids)
    and occurrence.confirmation_source = 'linked'
    and payment.user_id = p_actor_user_id
    and payment.household_id is not distinct from p_household_id
  group by occurrence.recurring_id
  order by count(*) desc, occurrence.recurring_id
  limit 1;
  if v_series_id is not null then
    return jsonb_build_object('status', 'already_accepted', 'recurring_id', v_series_id);
  end if;

  if jsonb_typeof(p_plan) is distinct from 'object' then
    raise exception 'OCCURRENCE_SUGGESTION_UNAVAILABLE';
  end if;
  begin
    v_type := p_plan ->> 'type';
    v_currency := p_plan ->> 'currency';
    v_anchor := (p_plan ->> 'anchor_date')::date;
    v_through := (p_plan ->> 'through_date')::date;
    v_rule := jsonb_build_object('frequency', p_plan ->> 'frequency', 'interval', (p_plan ->> 'interval')::integer,
      'anchor_date', v_anchor, 'reminder', '{"enabled": true, "value": 1, "unit": "days"}'::jsonb);
    select array_agg((planned.value ->> 'id')::uuid) into v_plan_ids
    from jsonb_array_elements(p_plan -> 'payments') planned;
  exception when data_exception then
    raise exception 'OCCURRENCE_INVALID_INPUT';
  end;
  if v_type is null or v_type not in ('expense', 'income') or v_currency is null or v_anchor is null
    or v_through is null or v_through < v_anchor or coalesce(cardinality(v_plan_ids), 0) < 2
    or coalesce(p_plan ->> 'frequency', '') not in ('weekly', 'biweekly', 'monthly', 'yearly')
    or coalesce((p_plan ->> 'interval')::integer, 0) not between 1 and 12 then
    raise exception 'OCCURRENCE_INVALID_INPUT';
  end if;
  if exists (
    select 1 from public.recurring_suggestion_dismissals dismissal
    where dismissal.user_id = p_actor_user_id and dismissal.transaction_ids && (p_transaction_ids || v_plan_ids)
  ) then
    raise exception 'OCCURRENCE_SUGGESTION_UNAVAILABLE';
  end if;

  -- The payments exactly as the plan read them. One that changed since (an
  -- edit, a bank correction, a link to another series) stops the whole accept
  -- with nothing written; a retry detects from the new state.
  perform 1 from public.expenses payment where payment.id = any(v_plan_ids) order by payment.id for update;
  if (
    select count(*)
    from jsonb_to_recordset(p_plan -> 'payments') planned(id uuid, date date, amount_cents bigint)
    join public.expenses payment on payment.id = planned.id
      and payment.date = planned.date and payment.amount_cents = planned.amount_cents
    where payment.user_id = p_actor_user_id
      and payment.household_id is not distinct from p_household_id
      and payment.type::text = v_type
      and upper(btrim(payment.currency)) = v_currency
      and coalesce(payment.privacy_scope::text, 'full') = p_plan ->> 'privacy_scope'
      and public.recurring_suggestion_eligible_v1(payment)
  ) <> cardinality(v_plan_ids) then
    raise exception 'recurring_suggestion_changed_retry';
  end if;

  -- The scheduler decides which date each payment paid: one payment per date.
  for v_payment in
    select * from public.expenses payment where payment.id = any(v_plan_ids) order by payment.date, payment.id
  loop
    v_slot := public.import_recurring_slot_for_date_v1(v_rule, v_payment.date);
    if v_slot is null or v_slot > v_through or v_slot = any(v_slots) then
      raise exception 'OCCURRENCE_INVALID_INPUT';
    end if;
    v_slots := v_slots || v_slot;
    v_ids := v_ids || v_payment.id;
    v_latest := v_payment;
  end loop;

  v_rule := v_rule || jsonb_build_object('excluded_dates', (
    select jsonb_agg(to_char(slot, 'YYYY-MM-DD') order by slot)
    from public.project_recurring_occurrence_dates_v1(
      v_anchor, v_rule ->> 'frequency', (v_rule ->> 'interval')::integer, v_anchor, v_through, null, '{}'::date[]) slot));

  -- The series continues as its latest payment was made.
  select account.id into v_account_id from public.accounts account
  where account.id = v_latest.account_id and account.is_archived is not true
    and upper(account.currency) = v_currency
    and account.household_id is not distinct from p_household_id
    and (p_household_id is not null or account.user_id = p_actor_user_id)
  for key share;
  select payment.category_icon_key into v_icon from public.expenses payment
  where payment.id = any(v_ids) and payment.category_icon_key is not null
    and payment.category is not distinct from p_plan ->> 'category'
  order by payment.date desc, payment.id desc limit 1;

  v_record := jsonb_build_object(
    'id', gen_random_uuid(), 'user_id', p_actor_user_id, 'household_id', p_household_id,
    'type', v_type, 'amount_cents', v_latest.amount_cents, 'currency', v_currency,
    'category', p_plan ->> 'category', 'date', v_anchor,
    -- The words of one payment are no note for every later one.
    'raw_text', case when nullif(btrim(v_latest.merchant), '') is null then v_latest.raw_text end,
    'merchant', v_latest.merchant, 'merchant_id', v_latest.merchant_id,
    'merchant_structured_name', v_latest.merchant_structured_name,
    'account_id', v_account_id,
    'owner_type', coalesce(v_latest.owner_type::text, 'me'),
    'privacy_scope', coalesce(v_latest.privacy_scope::text, 'full'),
    'is_recurring', true, 'recurrence_rule', v_rule,
    'created_at', clock_timestamp(), 'updated_at', clock_timestamp(),
    'user_overrides', case when v_icon is null then '{}'::jsonb
        else jsonb_build_object('transaction_category_icon_key', v_icon) end
      || case when v_latest.user_overrides -> 'merchant_auto_resolution_blocked' = 'true'::jsonb
        then '{"merchant_auto_resolution_blocked": true}'::jsonb else '{}'::jsonb end);

  -- A split Space payment continues with the same split, unless one of its
  -- participants has left the Space.
  if v_latest.split_group_id is not null and v_type = 'expense' then
    select * into v_split from public.expense_split_groups where id = v_latest.split_group_id;
    select jsonb_agg(jsonb_build_object('user_id', line.user_id, 'amount_cents', line.amount_cents,
        'percentage', line.percentage, 'shares', line.shares) order by line.user_id)
    into v_lines
    from public.expense_split_lines line
    where line.split_group_id = v_split.id
    having bool_and(public.is_member_of_household(p_household_id, line.user_id))
      and sum(line.amount_cents) = v_latest.amount_cents;
    if v_split.total_amount_cents is distinct from v_latest.amount_cents
      or upper(v_split.currency) is distinct from v_currency
      or not public.is_member_of_household(p_household_id, v_split.payer_user_id) then
      v_lines := null;
    end if;
  end if;
  if v_lines is not null then
    v_result := public.households_create_transaction_with_split_v1(
      p_actor_user_id, v_record, gen_random_uuid(), p_household_id, v_split.payer_user_id,
      v_split.split_type::text, v_currency, v_latest.amount_cents, coalesce(v_split.description, ''),
      v_lines, v_account_id, true);
    select * into strict v_template from public.expenses where id = (v_result -> 'expense' ->> 'id')::uuid;
  else
    v_template := public.import_recurring_insert_expense_v1(v_record);
  end if;

  update public.expenses payment set
    parent_recurring_id = v_template.id, scheduled_occurrence_date = link.slot,
    recurring_confirmed_at = clock_timestamp(), recurring_confirmation_source = 'linked',
    updated_at = clock_timestamp()
  from unnest(v_ids, v_slots) as link(id, slot)
  where payment.id = link.id;
  insert into public.recurring_occurrences (
    recurring_id, scheduled_occurrence_date, status, confirmation_source, actual_transaction_id,
    split_group_id, paid_date, amount_cents, currency, confirmed_at, confirmed_by_user_id)
  select v_template.id, payment.scheduled_occurrence_date, 'confirmed', 'linked', payment.id,
    payment.split_group_id, payment.date, payment.amount_cents, v_currency, clock_timestamp(), p_actor_user_id
  from public.expenses payment where payment.id = any(v_ids);
  update public.expense_split_groups split_group set recurring_occurrence_id = occurrence.id
  from public.recurring_occurrences occurrence
  where occurrence.recurring_id = v_template.id and occurrence.split_group_id = split_group.id;

  return jsonb_build_object('status', 'accepted', 'recurring_id', v_template.id,
    'linked_transaction_ids', to_jsonb(v_ids));
end;
$$;

-- A linked payment (or all of a series) leaves the series as it was before. Its
-- dates stay excluded, so none becomes due. The payment before its ledger row,
-- as an edit of the payment locks them.
create or replace function public.detach_linked_recurring_payments_v1(p_recurring_id uuid, p_transaction_id uuid default null)
returns void
language sql security definer set search_path = ''
as $$
  update public.expenses payment set parent_recurring_id = null, scheduled_occurrence_date = null,
    recurring_confirmed_at = null, recurring_confirmation_source = null, updated_at = clock_timestamp()
  where payment.parent_recurring_id = p_recurring_id and payment.recurring_confirmation_source = 'linked'
    and (p_transaction_id is null or payment.id = p_transaction_id);
  delete from public.recurring_occurrences occurrence
  where occurrence.recurring_id = p_recurring_id and occurrence.confirmation_source = 'linked'
    and (p_transaction_id is null or occurrence.actual_transaction_id = p_transaction_id);
$$;

-- A linked payment is still edited as the ordinary transaction it is, so the
-- ledger follows it. It leaves the series when either of them moves to another
-- Space, owner or privacy: whoever reads the series could otherwise read a
-- payment they have no access to. Checked at the end of the transaction, so a
-- payment that moves together with its series stays linked. A hidden or deleted
-- payment is no exception: it may come back. Payments left behind by their
-- series are not suggested again.
create or replace function public.follow_linked_recurring_payment_v1()
returns trigger
language plpgsql security definer set search_path = ''
as $$
declare
  v_series_id uuid := case when new.is_recurring is true then new.id else new.parent_recurring_id end;
  v_moved uuid[];
  v_user_id uuid;
  v_household_id uuid;
begin
  select array_agg(payment.id), (array_agg(payment.user_id))[1], (array_agg(payment.household_id))[1]
  into v_moved, v_user_id, v_household_id
  from public.expenses payment
  join public.expenses series on series.id = payment.parent_recurring_id
  where payment.parent_recurring_id = v_series_id and payment.recurring_confirmation_source = 'linked'
    and (new.is_recurring is true or payment.id = new.id)
    and (payment.household_id, payment.user_id, coalesce(payment.privacy_scope::text, 'full'))
      is distinct from (series.household_id, series.user_id, coalesce(series.privacy_scope::text, 'full'));
  if v_moved is not null then
    perform public.detach_linked_recurring_payments_v1(v_series_id, moved.id) from unnest(v_moved) moved(id);
    if new.is_recurring is true then
      perform public.record_recurring_suggestion_dismissal_v1(v_user_id, v_household_id, v_moved);
    end if;
  end if;
  update public.recurring_occurrences occurrence set paid_date = payment.date,
    amount_cents = payment.amount_cents, currency = upper(btrim(payment.currency)),
    split_group_id = payment.split_group_id
  from public.expenses payment
  where payment.id = new.id and payment.deleted_at is null and payment.amount_cents > 0
    and occurrence.actual_transaction_id = payment.id and occurrence.confirmation_source = 'linked'
    and (occurrence.paid_date, occurrence.amount_cents, occurrence.currency, occurrence.split_group_id)
      is distinct from (payment.date, payment.amount_cents, upper(btrim(payment.currency)), payment.split_group_id);
  return null;
end;
$$;
-- The definition from 20261222165000_deleted_recurring_payment_is_unpaid.sql,
-- except that a deleted linked payment leaves no date to pay.
create or replace function public.reset_deleted_recurring_payment_v1(p_transaction_id uuid)
returns public.recurring_occurrences
language plpgsql security definer set search_path = ''
as $$
declare
  v_recurring_id uuid;
  v_occurrence public.recurring_occurrences%rowtype;
begin
  select occurrence.recurring_id into v_recurring_id
  from public.recurring_occurrences occurrence
  where occurrence.actual_transaction_id = p_transaction_id and occurrence.status = 'confirmed';
  if not found then return null; end if;

  -- Series before slot, like every occurrence command.
  perform 1 from public.expenses where id = v_recurring_id for update;
  select * into v_occurrence from public.recurring_occurrences
  where actual_transaction_id = p_transaction_id and status = 'confirmed' for update;
  if not found then return null; end if;

  if v_occurrence.confirmation_source = 'linked' then
    delete from public.recurring_occurrences where id = v_occurrence.id;
    return v_occurrence;
  end if;

  update public.recurring_occurrences set
    status = case when v_occurrence.was_skipped_before_confirmation then 'skipped' else 'pending' end,
    confirmation_source = case when v_occurrence.was_skipped_before_confirmation then 'user' else null end,
    actual_transaction_id = null, split_group_id = null, paid_date = null, amount_cents = null,
    currency = null, confirmed_at = null, confirmed_by_user_id = null, idempotency_key = null,
    request_fingerprint = null
  where id = v_occurrence.id returning * into v_occurrence;

  -- After the ledger: guard_recurring_series_v1 keeps recorded slots excluded.
  update public.expenses series set recurrence_rule = case
      when v_occurrence.was_skipped_before_confirmation
        or jsonb_typeof(series.recurrence_rule -> 'excluded_dates') is distinct from 'array'
        then series.recurrence_rule
      else jsonb_set(series.recurrence_rule, '{excluded_dates}', coalesce((
        select jsonb_agg(excluded.value order by excluded.ordinality)
        from jsonb_array_elements_text(series.recurrence_rule -> 'excluded_dates')
          with ordinality excluded(value, ordinality)
        where excluded.value <> v_occurrence.scheduled_occurrence_date::text), '[]'::jsonb))
      end
  where series.id = v_occurrence.recurring_id;

  delete from public.recurring_transaction_reminders_sent
  where expense_id = v_occurrence.recurring_id
    and occurrence_date = v_occurrence.scheduled_occurrence_date;
  return v_occurrence;
end;
$$;

-- The definition from 20261222165000_deleted_recurring_payment_is_unpaid.sql,
-- except that a linked payment is detached, not deleted.
create or replace function public.unconfirm_recurring_occurrence_v1(
  p_actor_user_id uuid, p_recurring_id uuid, p_scheduled_occurrence_date date
) returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
  v_household_id uuid;
  v_template public.expenses%rowtype;
  v_role text := coalesce(nullif(auth.jwt() ->> 'role', ''), nullif(current_setting('request.jwt.claim.role', true), ''), '');
  v_occurrence public.recurring_occurrences%rowtype;
  v_actual public.expenses%rowtype;
begin
  if v_role <> 'service_role' then raise exception 'OCCURRENCE_UNAUTHORIZED'; end if;
  if p_actor_user_id is null or p_recurring_id is null or p_scheduled_occurrence_date is null then raise exception 'OCCURRENCE_INVALID_INPUT'; end if;
  -- The Space lock before the series row, as confirm and update do: the split
  -- and deletion writes below take the Space lock.
  select household_id into v_household_id from public.expenses where id = p_recurring_id;
  if v_household_id is not null then
    perform pg_advisory_xact_lock(hashtextextended('household:' || v_household_id::text, 0));
  end if;
  v_template := public.recurring_occurrence_authorize_v1(p_recurring_id, p_actor_user_id);
  if v_template.household_id is distinct from v_household_id then
    raise exception 'recurring_series_scope_changed_retry';
  end if;
  select * into v_occurrence from public.recurring_occurrences where recurring_id = p_recurring_id and scheduled_occurrence_date = p_scheduled_occurrence_date for update;
  if not found or v_occurrence.status <> 'confirmed' then raise exception 'OCCURRENCE_NOT_CONFIRMED'; end if;
  select * into v_actual from public.expenses where id = v_occurrence.actual_transaction_id and deleted_at is null for update;
  -- The recorded payment is gone: final, not the retryable no_data_found.
  if not found then raise exception 'OCCURRENCE_NOT_CONFIRMED'; end if;
  -- Its amount, split and settlement are not touched, so none of them locks it.
  if v_occurrence.confirmation_source = 'linked' then
    perform public.detach_linked_recurring_payments_v1(p_recurring_id, v_actual.id);
    return jsonb_build_object('occurrence', to_jsonb(v_occurrence), 'restored_projection', false,
      'detached_transaction_id', v_actual.id);
  end if;
  if public.recurring_occurrence_has_settlement_activity_v1(v_actual.id, v_occurrence.split_group_id) then raise exception 'OCCURRENCE_SETTLEMENT_LOCKED'; end if;
  if v_occurrence.split_group_id is not null then
    perform set_config('moneko.settlement_split_write_expense_id', v_actual.id::text, true);
    update public.expenses set split_group_id = null where id = v_actual.id;
    delete from public.expense_split_groups where id = v_occurrence.split_group_id;
    perform set_config('moneko.settlement_split_write_expense_id', '', true);
  end if;
  update public.expenses set deleted_at = clock_timestamp(), deleted_reason = 'recurring_occurrence_unconfirmed' where id = v_actual.id;
  v_occurrence := public.reset_deleted_recurring_payment_v1(v_actual.id);
  return jsonb_build_object('occurrence', to_jsonb(v_occurrence), 'restored_projection', not v_occurrence.was_skipped_before_confirmation);
end;
$$;

-- Whether a series was made of linked payments and has recorded nothing itself:
-- deleting it then takes back the accept and loses nothing, also while its next
-- payment is late or after the user has deleted the payments.
create or replace function public.recurring_series_only_links_history_v1(p_series public.expenses)
returns boolean
language sql stable security definer set search_path = ''
as $$
  select coalesce((
      select bool_and(actual.recurring_confirmation_source is not distinct from 'linked')
      from public.expenses actual where actual.parent_recurring_id = p_series.id
    ), false)
    and not exists (
      select 1 from public.recurring_occurrences occurrence
      where occurrence.recurring_id = p_series.id and occurrence.confirmation_source is distinct from 'linked');
$$;

-- The definition from 20261210120000_recurring_lifecycle.sql, plus can_delete:
-- whether the apps offer Delete rather than only Stop.
create or replace function public.list_recurring_series_lifecycle_context_v1(
  p_actor_user_id uuid, p_series_ids uuid[]
) returns jsonb
language sql volatile security definer set search_path = ''
as $$
  select coalesce(jsonb_object_agg(series.id, jsonb_build_object(
    'has_history', public.recurring_series_has_history_v1(series),
    'can_delete', not public.recurring_series_has_history_v1(series)
      or public.recurring_series_only_links_history_v1(series),
    'scheduled_elapsed', case when series.recurrence_rule ? 'occurrence_count' then
      public.recurring_calendar_ordinal_v1(
        nullif(series.recurrence_rule ->> 'anchor_date', '')::date, series.recurrence_rule ->> 'frequency',
        nullif(series.recurrence_rule ->> 'interval', '')::integer,
        least(nullif(series.recurrence_rule ->> 'end_date', '')::date,
          public.recurring_owner_due_cutoff_v1(series.user_id, series.recurrence_rule))) end,
    'effective_terms', case when series.recurrence_rule -> 'has_dated_terms' = 'true'::jsonb then (
      select coalesce(jsonb_agg(terms.terms || jsonb_build_object('through_date', terms.through_date)
        order by terms.through_date), '[]'::jsonb)
      from public.recurring_series_terms terms where terms.series_id = series.id) end
  )), '{}'::jsonb)
  from public.expenses series
  where p_actor_user_id is not null
    and (auth.uid() = p_actor_user_id or coalesce(auth.jwt() ->> 'role', '') = 'service_role')
    and cardinality(p_series_ids) <= 200
    and series.id = any(p_series_ids)
    and series.deleted_at is null and series.is_recurring is true
    and ((series.household_id is null and series.user_id = p_actor_user_id)
      or (series.household_id is not null
        and public.is_member_of_household(series.household_id, p_actor_user_id)
        and (series.user_id = p_actor_user_id or series.privacy_scope::text = 'full')));
$$;

-- The definition from 20261222120000_recurring_series_space_manager_permissions.sql,
-- except for a series that only links older payments, and the Space lock taken
-- before the series row, as every occurrence command does.
CREATE OR REPLACE FUNCTION public.delete_recurring_series_v1(p_actor_user_id uuid, p_recurring_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_role text := coalesce(nullif(auth.jwt() ->> 'role', ''), nullif(current_setting('request.jwt.claim.role', true), ''), '');
  v_household_id uuid;
  v_template public.expenses%rowtype;
  v_linked_ids uuid[];
begin
  if v_role <> 'service_role' then raise exception 'RECURRING_DELETE_UNAUTHORIZED'; end if;
  select household_id into v_household_id from public.expenses where id = p_recurring_id;
  if v_household_id is not null then
    perform pg_advisory_xact_lock(hashtextextended('household:' || v_household_id::text, 0));
  end if;
  select * into v_template from public.expenses
  where id = p_recurring_id and deleted_at is null and is_recurring is true and recurrence_rule is not null
  for update;
  if not found then
    return jsonb_build_object('success', false, 'code', 'NOT_FOUND', 'error', 'Recurring template not found');
  end if;
  if (v_template.household_id is null and v_template.user_id is distinct from p_actor_user_id)
    or (v_template.household_id is not null and (
      not public.is_member_of_household(v_template.household_id, p_actor_user_id)
      or (v_template.user_id is distinct from p_actor_user_id and v_template.privacy_scope::text <> 'full'))) then
    return jsonb_build_object('success', false, 'code', 'UNAUTHORIZED', 'error', 'Not authorized to delete this recurring template');
  end if;
  -- Another member's series: its creator, the Space owner or a Space admin.
  if v_template.household_id is not null and v_template.user_id is distinct from p_actor_user_id
    and not public.is_admin_or_owner_of_household(v_template.household_id, p_actor_user_id) then
    return jsonb_build_object('success', false, 'code', 'SPACE_ROLE_REQUIRED',
      'error', 'Only the person who added this recurring payment, the Space owner or a Space admin can change it');
  end if;

  if public.recurring_series_only_links_history_v1(v_template) then
    -- The payments become ordinary transactions again, and whoever deletes the
    -- series does not want it suggested again.
    select array_agg(payment.id) into v_linked_ids
    from public.expenses payment where payment.parent_recurring_id = p_recurring_id;
    perform public.detach_linked_recurring_payments_v1(p_recurring_id);
    perform public.record_recurring_suggestion_dismissal_v1(
      v_template.user_id, v_template.household_id, v_linked_ids);
    if v_template.split_group_id is not null then
      perform set_config('moneko.settlement_split_write_expense_id', p_recurring_id::text, true);
      update public.expenses set split_group_id = null where id = p_recurring_id;
      delete from public.expense_split_groups where id = v_template.split_group_id;
      perform set_config('moneko.settlement_split_write_expense_id', '', true);
    end if;
  elsif not public.recurring_series_is_provider_managed_v1(v_template)
    and public.recurring_series_has_history_v1(v_template) then
    return jsonb_build_object('success', false, 'code', 'RECURRING_HAS_HISTORY',
      'error', 'A recurring series with history cannot be deleted. Stop it instead.');
  end if;

  delete from public.recurring_transaction_reminders_sent where expense_id = p_recurring_id;
  delete from public.notification_events
  where event_type = 'recurring_reminder' and is_sent is false and payload ->> 'expense_id' = p_recurring_id::text;
  update public.expenses
  set deleted_at = clock_timestamp(),
    -- guard_recurring_series_v1 refuses 'user_deleted' for a series that began in the past.
    deleted_reason = case when v_linked_ids is null then 'user_deleted' else 'recurring_suggestion_undone' end,
    updated_at = clock_timestamp()
  where id = p_recurring_id;
  return jsonb_build_object('success', true, 'deleted', true, 'deletedOccurrenceTransactionCount', 0);
end;
$function$;

-- The definition from 20261205000000_production_schema_baseline.sql, extended:
-- a bank payment confirmed in a series the user manages is a verified link too.
-- During a sync another stream's alias then leaves it alone, instead of
-- failing the whole sync (OCCURRENCE_AMBIGUOUS_BANK_SERIES).
create or replace function public.is_confirmed_bank_recurring_link_v1(p_transaction_id uuid) returns boolean
    language sql
    set search_path to ''
    as $$
  select exists (
    select 1 from public.expenses bank_row
    join public.expenses parent on parent.id = bank_row.parent_recurring_id
    join public.recurring_occurrences occurrence on occurrence.recurring_id = parent.id
      and occurrence.actual_transaction_id = bank_row.id
      and occurrence.scheduled_occurrence_date = bank_row.scheduled_occurrence_date
      and occurrence.status = 'confirmed'
    where bank_row.id = p_transaction_id and bank_row.provider = 'plaid'
      and bank_row.deleted_at is null and bank_row.is_recurring is false
      and parent.is_recurring is true and parent.user_id = bank_row.user_id
      and not public.recurring_series_is_provider_managed_v1(parent)
  ) or exists (
    select 1 from public.expenses bank_row
    join public.expenses parent on parent.id = bank_row.parent_recurring_id
    join public.recurring_occurrences occurrence on occurrence.recurring_id = parent.id
      and occurrence.actual_transaction_id = bank_row.id
      and occurrence.scheduled_occurrence_date = bank_row.scheduled_occurrence_date
      and occurrence.status = 'confirmed'
    where bank_row.id = p_transaction_id and bank_row.provider = 'plaid'
      and bank_row.deleted_at is null and bank_row.is_recurring is false and bank_row.amount_cents > 0
      and parent.is_recurring is true and parent.user_id = bank_row.user_id
      and parent.household_id is not distinct from bank_row.household_id
      and parent.privacy_scope is not distinct from bank_row.privacy_scope
      and upper(parent.currency) = upper(bank_row.currency) and parent.type = bank_row.type
      and parent.provider_fields ->> 'source' in ('plaid_recurring_template', 'bank_recurring_template')
      and coalesce(parent.provider_fields ->> 'provider',
        case when parent.provider_fields ->> 'source' = 'plaid_recurring_template' then 'plaid' end) = 'plaid'
      and parent.provider_fields ->> 'bank_account_id' = coalesce(bank_row.bank_account_id::text,
        nullif(bank_row.provider_fields ->> 'bank_account_id', ''))
      and (bank_row.account_id is null or exists (
        select 1 from public.accounts wallet where wallet.id = bank_row.account_id
          and wallet.household_id is not distinct from bank_row.household_id
          and (bank_row.household_id is not null or wallet.user_id = bank_row.user_id)
          and upper(wallet.currency) = upper(bank_row.currency)
      ))
      and (
        (bank_row.bank_account_id is not null and exists (
          select 1 from public.bank_accounts account
          join public.bank_connections connection on connection.id = account.bank_connection_id
          where account.id = bank_row.bank_account_id and account.user_id = bank_row.user_id
            and connection.user_id = bank_row.user_id
            and connection.household_id is not distinct from bank_row.household_id
        ))
        or (bank_row.bank_account_id is null and exists (
          select 1 from public.accounts wallet where wallet.id = bank_row.account_id
            and wallet.user_id = bank_row.user_id
            and wallet.household_id is not distinct from bank_row.household_id
            and upper(wallet.currency) = upper(bank_row.currency)
        ))
      )
  );
$$;

-- Which of these bank transactions are payments of a series the user manages.
-- A bank stream that names one is that series, so the sync adds no second one.
create or replace function public.bank_payments_in_own_series_v1(p_user_id uuid, p_provider_transaction_ids text[])
returns text[]
language sql stable security definer set search_path = ''
as $$
  select coalesce(array_agg(distinct payment.provider_transaction_id), '{}'::text[])
  from public.expenses payment
  join public.expenses series on series.id = payment.parent_recurring_id
  where payment.provider = 'plaid' and payment.provider_transaction_id = any(p_provider_transaction_ids)
    and payment.user_id = p_user_id and payment.deleted_at is null and payment.is_recurring is false
    and series.is_recurring is true and series.deleted_at is null
    and not public.recurring_series_is_provider_managed_v1(series);
$$;

create or replace function public.forget_recurring_suggestion_dismissals_v1()
returns trigger
language plpgsql security definer set search_path = ''
as $$
begin
  delete from public.recurring_suggestion_dismissals dismissal
  where dismissal.user_id = new.id
    and (dismissal.household_id is null
      or dismissal.household_id = any(public.financial_reset_space_ids_v1(new.id)));
  return null;
end;
$$;

revoke all on function public.recurring_suggestion_eligible_v1(public.expenses) from public, anon, authenticated, service_role;
revoke all on function public.record_recurring_suggestion_dismissal_v1(uuid, uuid, uuid[]) from public, anon, authenticated, service_role;
revoke all on function public.lock_recurring_suggestions_v1(uuid, uuid) from public, anon, authenticated, service_role;
revoke all on function public.detach_linked_recurring_payments_v1(uuid, uuid) from public, anon, authenticated, service_role;
revoke all on function public.recurring_series_only_links_history_v1(public.expenses) from public, anon, authenticated, service_role;
revoke all on function public.follow_linked_recurring_payment_v1() from public, anon, authenticated, service_role;
revoke all on function public.forget_recurring_suggestion_dismissals_v1() from public, anon, authenticated, service_role;
revoke all on function public.list_recurring_suggestion_evidence_v1(uuid, uuid, uuid[]) from public, anon, authenticated;
revoke all on function public.dismiss_recurring_suggestion_v1(uuid, uuid, uuid[]) from public, anon, authenticated;
revoke all on function public.accept_recurring_suggestion_v1(uuid, uuid, uuid[], jsonb) from public, anon, authenticated;
revoke all on function public.bank_payments_in_own_series_v1(uuid, text[]) from public, anon, authenticated;
grant execute on function public.list_recurring_suggestion_evidence_v1(uuid, uuid, uuid[]) to service_role;
grant execute on function public.dismiss_recurring_suggestion_v1(uuid, uuid, uuid[]) to service_role;
grant execute on function public.accept_recurring_suggestion_v1(uuid, uuid, uuid[], jsonb) to service_role;
grant execute on function public.bank_payments_in_own_series_v1(uuid, text[]) to service_role;

commit;

-- 3. Triggers ----------------------------------------------------------------

begin;
set local lock_timeout = '10s';

drop trigger if exists follow_linked_recurring_payment on public.expenses;
create constraint trigger follow_linked_recurring_payment
after update of household_id, user_id, privacy_scope, date, amount_cents, currency, split_group_id on public.expenses
deferrable initially deferred for each row
when ((new.is_recurring is true and (old.household_id, old.user_id, old.privacy_scope)
    is distinct from (new.household_id, new.user_id, new.privacy_scope))
  or (new.recurring_confirmation_source = 'linked' and (old.household_id, old.user_id, old.privacy_scope,
      old.date, old.amount_cents, old.currency, old.split_group_id)
    is distinct from (new.household_id, new.user_id, new.privacy_scope,
      new.date, new.amount_cents, new.currency, new.split_group_id)))
execute function public.follow_linked_recurring_payment_v1();

commit;

begin;
set local lock_timeout = '10s';

create or replace trigger forget_recurring_suggestion_dismissals
after update of financial_data_reset_at on public.users
for each row when (new.financial_data_reset_at is distinct from old.financial_data_reset_at)
execute function public.forget_recurring_suggestion_dismissals_v1();

commit;
