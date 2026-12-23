-- File import of a detected recurring series (owner decisions OD5/OD10,
-- 2026-12-22): the series' past payments become CONFIRMED occurrences of the
-- series, so they count everywhere under the confirmed-only rule
-- (20261220110000) and are linked to it.
--
-- Before, Mobile saved the first row of a series as a recurring template and
-- dropped the others (paid rows counted nowhere), and Desktop saved every row
-- as a plain expense with no series.
--
-- save-transactions-batch (manualImportMode) now sends the rows of each
-- series, with the series the planning read detected, to
-- import_recurring_series_v1, one atomic call per series:
--
-- * New series: one template (date and anchor_date = the first payment; terms
--   of the latest payment the request holds), one actual per payment with
--   parent_recurring_id/scheduled_occurrence_date (the row's own amount,
--   category, description and wallet), and a confirmed ledger row per slot
--   (source 'user'). The slot of a payment is the nearest scheduled date
--   (bank_recurring_cycle_date_v1, the bank-reconciliation mapping). A second
--   payment in a slot already paid, a payment whose slot is ambiguous or
--   unscheduled, or a payment dated after the user's local today is saved as a plain
--   transaction (never lost).
-- * Slots between the first and the last payment without one are recorded as
--   skipped (source 'system'): they never become overdue.
-- * A series whose last payment is two or more slots before the user's local
--   today is created already ended (end_date = the last payment's slot).
-- * That the import set the end is recorded in import_ended_recurring_series.
--   A later file whose payments continue such a series (same matching rules
--   and schedule) moves or removes the end by the same rule, and the slots
--   between the files without a payment are recorded as skipped, as a gap
--   inside one file is. Any change of the series' end, schedule, amount,
--   currency, type, wallet or scope, a stop or a delete removes the record:
--   a series the user ended is never reopened. Only who may edit the series
--   (its creator, the Space owner or an admin) continues it.
-- * A row already stored as a plain transaction (a skipped duplicate) is
--   linked as its slot's occurrence when the actor may edit it (the import
--   semantic key embeds the user, so it is the actor's own row) and it is not
--   settled, split, a template or in a series; otherwise it is left as it is
--   and its free slot is recorded as skipped.
-- * Rows of an existing series (existing_recurring_id) are confirmed in that
--   series; a row that is the payment a slot already records is a duplicate,
--   which is not saved. Any other row in that slot is saved as a plain
--   transaction, also when it is not certain.
-- * A series key ('import-recurring-series:v1:<series id>' in the template's
--   idempotency_key, unique per user and scope) makes a resend after a lost
--   reply, or a later request of the same import, append to the same series.
--
-- plan_import_recurring_series_v1 gives the planning read (in the Edge
-- Function) the merchant key of each row, computed here from the database's
-- normalize_import_dedupe_text (script-agnostic: it strips space and
-- punctuation as the database locale classifies them, keeps every letter and
-- digit), and the series of the scope a row may belong to.
-- import_recurring_series_outlook_v1 answers the next slot and whether a
-- detected series ends, for the preview and for the save.
--
-- One existing function is redefined, expense_import_semantic_key_occurrences
-- (see its comment below); the rest is new. Rollback (after the Edge Function):
-- drop the new triggers, functions, tables and index and rerun that function's definition
-- from 20261222130000; series already created stay valid series.

set lock_timeout = '10s';

create unique index if not exists idx_expenses_import_recurring_series_key
  on public.expenses (user_id, coalesce(household_id, '00000000-0000-0000-0000-000000000000'::uuid), idempotency_key)
  where idempotency_key like 'import-recurring-series:v1:%';

-- The key a series is recognised by: the merchant, or the description when
-- there is none, as the import duplicate key normalizes text.
create function public.import_recurring_merchant_key_v1(p_text text)
returns text
language sql stable set search_path = ''
as $$
  select nullif(public.normalize_import_dedupe_text(p_text), '');
$$;

-- The scheduled slot a payment on p_date belongs to, or null when it has none
-- (ambiguous between two slots, before the anchor, after the end, or a
-- frequency the scheduler does not expand).
create function public.import_recurring_slot_for_date_v1(p_rule jsonb, p_date date)
returns date
language plpgsql stable set search_path = ''
as $$
declare
  v_slot date;
begin
  if p_rule is null or p_date is null then return null; end if;
  begin
    v_slot := public.bank_recurring_cycle_date_v1(p_rule, p_date);
  exception when raise_exception or invalid_text_representation or invalid_datetime_format
    or datetime_field_overflow or numeric_value_out_of_range then
    return null;
  end;
  if v_slot is null or not public.recurring_occurrence_is_scheduled_v1(p_rule, v_slot) then
    return null;
  end if;
  return v_slot;
end;
$$;

-- An occurrence takes its series' merchant
-- (align_recurring_occurrence_merchant_evidence). When the series names none,
-- the payment keeps its own instead of losing it.
create function public.import_recurring_own_merchant_v1(p_overrides jsonb, p_merchant text, p_series_merchant text)
returns jsonb
language sql immutable set search_path = ''
as $$
  select case
    when nullif(btrim(p_series_merchant), '') is null and nullif(btrim(p_merchant), '') is not null
      then coalesce(p_overrides, '{}'::jsonb) || jsonb_build_object('merchant', p_merchant)
    else coalesce(p_overrides, '{}'::jsonb) end;
$$;

-- The series whose current end an import set. No client reads or writes it.
create table public.import_ended_recurring_series (
  recurring_id uuid primary key references public.expenses(id) on delete cascade,
  ended_on date not null,
  recorded_at timestamptz not null default clock_timestamp()
);
alter table public.import_ended_recurring_series enable row level security;
revoke all on public.import_ended_recurring_series from public, anon, authenticated, service_role;

-- Whoever changes the series afterwards decides its end from then on. Paid and
-- skipped slots (excluded_dates) are its history, not a change of the series.
create function public.forget_import_ended_recurring_series_v1()
returns trigger
language plpgsql security definer set search_path = ''
as $$
begin
  delete from public.import_ended_recurring_series where recurring_id = new.id;
  return null;
end;
$$;

create trigger forget_import_ended_recurring_series
after update on public.expenses
for each row
when (
  old.is_recurring is true
  and old.idempotency_key like 'import-recurring-series:v1:%'
  and (
    old.recurrence_rule - 'excluded_dates' is distinct from new.recurrence_rule - 'excluded_dates'
    or old.is_recurring is distinct from new.is_recurring
    or old.deleted_at is distinct from new.deleted_at
    or old.date is distinct from new.date
    or old.amount_cents is distinct from new.amount_cents
    or old.currency is distinct from new.currency
    or old.type is distinct from new.type
    or old.account_id is distinct from new.account_id
    or old.household_id is distinct from new.household_id
    or old.user_id is distinct from new.user_id
  )
)
execute function public.forget_import_ended_recurring_series_v1();

-- Whether an import by this actor may continue the series past its end.
create function public.import_recurring_series_continuable_v1(p_template public.expenses, p_actor_user_id uuid)
returns boolean
language sql stable security definer set search_path = ''
as $$
  select exists (
      select 1 from public.import_ended_recurring_series ended
      where ended.recurring_id = p_template.id
        and ended.ended_on = nullif(p_template.recurrence_rule ->> 'end_date', '')::date)
    and (p_template.user_id = p_actor_user_id
      or (p_template.household_id is not null
        and public.is_admin_or_owner_of_household(p_template.household_id, p_actor_user_id)));
$$;

-- Whether a slot already records another payment than one of this date and
-- amount: that one is then a separate purchase, not the slot's payment.
create function public.import_recurring_slot_paid_otherwise_v1(
  p_recurring_id uuid, p_slot date, p_date date, p_amount_cents bigint
) returns boolean
language sql stable set search_path = ''
as $$
  select exists (
    select 1 from public.expenses actual
    where actual.parent_recurring_id = p_recurring_id and actual.scheduled_occurrence_date = p_slot
      and actual.is_recurring is false and actual.deleted_at is null
      and (actual.date, actual.amount_cents) is distinct from (p_date, p_amount_cents));
$$;

-- The file row a payment recorded without a file stands for, once an import
-- answered one as already recorded. No client reads or writes it. Not a column
-- or the payment's import key: clients read and rewrite the payment and its
-- ledger row, and the import key answers a resent request ("saved before").
create table public.import_matched_recurring_payments (
  transaction_id uuid primary key references public.expenses(id) on delete cascade,
  row_date date not null,
  amount_cents bigint not null,
  recorded_at timestamptz not null default clock_timestamp()
);
alter table public.import_matched_recurring_payments enable row level security;
revoke all on public.import_matched_recurring_payments from public, anon, authenticated, service_role;

-- A payment that is deleted, undone, or moved to another slot or Space stands
-- for no file row any more (a removed row cascades).
create function public.forget_import_matched_recurring_payment_v1()
returns trigger
language plpgsql security definer set search_path = ''
as $$
begin
  delete from public.import_matched_recurring_payments where transaction_id = new.id;
  return null;
end;
$$;

create trigger forget_import_matched_recurring_payment
after update on public.expenses
for each row
when (
  old.parent_recurring_id is not null
  and (
    old.deleted_at is distinct from new.deleted_at
    or old.parent_recurring_id is distinct from new.parent_recurring_id
    or old.scheduled_occurrence_date is distinct from new.scheduled_occurrence_date
    or old.household_id is distinct from new.household_id
    or old.user_id is distinct from new.user_id
  )
)
execute function public.forget_import_matched_recurring_payment_v1();

-- Whether a paid slot's recorded payment is the one in the file. Never with
-- another wallet. The same date and amount is; so is, for a payment recorded
-- without a file (no import key: by hand, or by an older app), one row of
-- nearly the same amount a few days away, as a bank books one. Any other row is
-- another purchase: when in doubt it is stored, never dropped.
create function public.import_recurring_slot_records_payment_v1(
  p_recurring_id uuid, p_slot date, p_date date, p_amount_cents bigint, p_account_id uuid, p_frequency text
) returns boolean
language sql stable security definer set search_path = ''
as $$
  select exists (
    select 1 from public.expenses actual
    where actual.parent_recurring_id = p_recurring_id and actual.scheduled_occurrence_date = p_slot
      and actual.is_recurring is false and actual.deleted_at is null
      and (actual.account_id is null or p_account_id is null or actual.account_id = p_account_id)
      and case
        when exists (select 1 from public.import_matched_recurring_payments matched where matched.transaction_id = actual.id)
          then exists (select 1 from public.import_matched_recurring_payments matched
            where matched.transaction_id = actual.id and matched.row_date = p_date and matched.amount_cents = p_amount_cents)
        when actual.date = p_date and actual.amount_cents = p_amount_cents then true
        else actual.import_request_key is null
          and abs(actual.amount_cents - p_amount_cents) <= greatest(1, round(greatest(actual.amount_cents, p_amount_cents) * 0.01))
          and abs(actual.date - p_date) <=
            case lower(coalesce(nullif(btrim(p_frequency), ''), 'monthly'))
              when 'daily' then 0 when 'weekly' then 2 when 'biweekly' then 3 else 7 end
        end);
$$;

-- For a series whose last known payment is p_last_payment_date: the user's
-- local today, that payment's slot, the slots due since then, whether the
-- series ends at that slot (two or more due slots without a payment) and the
-- next slot when it does not.
create function public.import_recurring_series_outlook_v1(
  p_actor_user_id uuid, p_rule jsonb, p_last_payment_date date
) returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
declare
  v_today date;
  v_anchor date;
  v_frequency text;
  v_interval integer;
  v_end date;
  v_last_slot date;
  v_missed integer := 0;
  v_next date;
  v_horizon integer;
begin
  if p_actor_user_id is null or p_rule is null or p_last_payment_date is null then
    raise exception 'IMPORT_RECURRING_INVALID_INPUT';
  end if;
  v_today := public.recurring_user_wall_now_v1(p_actor_user_id)::date;
  v_anchor := nullif(p_rule ->> 'anchor_date', '')::date;
  v_frequency := lower(coalesce(nullif(btrim(p_rule ->> 'frequency'), ''), 'monthly'));
  v_interval := case when jsonb_typeof(p_rule -> 'interval') = 'number'
    then greatest((p_rule ->> 'interval')::numeric::integer, 1) else 1 end;
  v_end := nullif(p_rule ->> 'end_date', '')::date;
  v_last_slot := coalesce(public.import_recurring_slot_for_date_v1(p_rule, p_last_payment_date), p_last_payment_date);
  -- A payment dated later has not happened: the next slot is after today.
  if p_last_payment_date > v_today then v_last_slot := v_today; end if;
  if v_last_slot < v_today then
    select count(*) into v_missed
    from public.project_recurring_occurrence_dates_v1(
      v_anchor, v_frequency, v_interval, v_last_slot + 1, v_today, v_end, '{}'::date[]) slot;
  end if;
  if v_missed < 2 then
    v_horizon := case v_frequency
      when 'daily' then v_interval
      when 'weekly' then 7 * v_interval
      when 'biweekly' then 14
      when 'yearly' then 367 * v_interval
      else 32 * v_interval end;
    select min(slot) into v_next
    from public.project_recurring_occurrence_dates_v1(
      v_anchor, v_frequency, v_interval, v_last_slot + 1, v_last_slot + v_horizon, v_end, '{}'::date[]) slot
    where not coalesce(p_rule -> 'excluded_dates', '[]'::jsonb) ? to_char(slot, 'YYYY-MM-DD');
  end if;
  return jsonb_build_object(
    'today', v_today,
    'last_slot', v_last_slot,
    'missed_slots', v_missed,
    'ended', v_missed >= 2,
    'next_occurrence_date', v_next
  );
end;
$$;

-- Planning read: the merchant key of every text (in order) and the series of
-- the scope rows may belong to (manually managed, financial, not retired).
create function public.plan_import_recurring_series_v1(
  p_actor_user_id uuid, p_household_id uuid, p_texts jsonb
) returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
declare
  v_role text := coalesce(nullif(auth.jwt() ->> 'role', ''), nullif(current_setting('request.jwt.claim.role', true), ''), '');
begin
  if v_role <> 'service_role' then raise exception 'IMPORT_RECURRING_UNAUTHORIZED'; end if;
  if p_actor_user_id is null or jsonb_typeof(p_texts) is distinct from 'array' then
    raise exception 'IMPORT_RECURRING_INVALID_INPUT';
  end if;
  if p_household_id is not null and not public.is_member_of_household(p_household_id, p_actor_user_id) then
    raise exception 'IMPORT_RECURRING_UNAUTHORIZED';
  end if;
  return jsonb_build_object(
    'today', public.recurring_user_wall_now_v1(p_actor_user_id)::date,
    'merchant_keys', (
      select coalesce(jsonb_agg(to_jsonb(public.import_recurring_merchant_key_v1(text_value.value)) order by text_value.ordinality), '[]'::jsonb)
      from jsonb_array_elements_text(p_texts) with ordinality text_value(value, ordinality)
    ),
    'templates', (
      select coalesce(jsonb_agg(jsonb_build_object(
          'id', t.id,
          'type', lower(coalesce(t.type::text, 'expense')),
          'currency', upper(coalesce(t.currency, '')),
          'account_id', t.account_id,
          'amount_cents', t.amount_cents,
          'merchant_key', public.import_recurring_merchant_key_v1(coalesce(nullif(btrim(t.merchant), ''), t.raw_text)),
          'frequency', lower(coalesce(nullif(btrim(t.recurrence_rule ->> 'frequency'), ''), 'monthly')),
          'interval', case when jsonb_typeof(t.recurrence_rule -> 'interval') = 'number'
            then greatest((t.recurrence_rule ->> 'interval')::numeric::integer, 1) else 1 end,
          'anchor_date', coalesce(nullif(t.recurrence_rule ->> 'anchor_date', '')::date, t.date),
          'end_date', nullif(t.recurrence_rule ->> 'end_date', '')::date,
          'import_ended', exists (
            select 1 from public.import_ended_recurring_series ended
            where ended.recurring_id = t.id
              and ended.ended_on = nullif(t.recurrence_rule ->> 'end_date', '')::date),
          'can_continue', public.import_recurring_series_continuable_v1(t, p_actor_user_id)
        ) order by t.id), '[]'::jsonb)
      from public.expenses t
      where t.deleted_at is null
        and t.is_recurring is true
        and t.recurrence_rule is not null
        and not public.recurring_series_is_provider_managed_v1(t)
        and coalesce(t.recurrence_rule -> 'is_reminder' = 'true'::jsonb, false) = false
        and lower(coalesce(nullif(btrim(t.recurrence_rule ->> 'frequency'), ''), 'monthly'))
          in ('daily', 'weekly', 'biweekly', 'monthly', 'yearly')
        and not exists (
          select 1 from public.recurring_series_associations association
          where association.replacement_recurring_id = t.id)
        and (
          (p_household_id is null and t.household_id is null and t.user_id = p_actor_user_id)
          or (p_household_id is not null and t.household_id = p_household_id
            and (t.user_id = p_actor_user_id or t.privacy_scope::text = 'full'))
        )
    )
  );
end;
$$;

-- Planning read: which of the rows alike to an existing series are its
-- payments, at most one per slot: the one the slot's recorded payment already
-- stands for, else the one that is that payment (same date and amount, and the same text when several are), otherwise the
-- nearest to the slot. Every other row
-- is an ordinary transaction, however the file is later split into requests.
create function public.import_recurring_series_rows_v1(
  p_actor_user_id uuid, p_recurring_id uuid, p_rows jsonb
) returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
declare
  v_role text := coalesce(nullif(auth.jwt() ->> 'role', ''), nullif(current_setting('request.jwt.claim.role', true), ''), '');
  v_template public.expenses%rowtype;
  v_rule jsonb;
  v_end date;
  v_today date;
begin
  if v_role <> 'service_role' then raise exception 'IMPORT_RECURRING_UNAUTHORIZED'; end if;
  if p_actor_user_id is null or p_recurring_id is null or jsonb_typeof(p_rows) is distinct from 'array' then
    raise exception 'IMPORT_RECURRING_INVALID_INPUT';
  end if;
  select * into v_template from public.expenses t
  where t.id = p_recurring_id and t.is_recurring is true and t.deleted_at is null
    and (t.user_id = p_actor_user_id or (t.household_id is not null and t.privacy_scope::text = 'full'))
    and (t.household_id is null or public.is_member_of_household(t.household_id, p_actor_user_id));
  if not found then return '[]'::jsonb; end if;
  v_end := nullif(v_template.recurrence_rule ->> 'end_date', '')::date;
  v_rule := v_template.recurrence_rule
    - case when public.import_recurring_series_continuable_v1(v_template, p_actor_user_id) then 'end_date' else '' end;
  v_today := public.recurring_user_wall_now_v1(p_actor_user_id)::date;
  return (
    with candidate as (
      select (item.value ->> 'index')::integer as row_index, (item.value ->> 'date')::date as row_date,
        (item.value ->> 'amount_cents')::bigint as amount_cents,
        public.normalize_import_dedupe_text(item.value ->> 'description') as description,
        public.import_recurring_slot_for_date_v1(v_rule, (item.value ->> 'date')::date) as slot
      from jsonb_array_elements(p_rows) item
    ), ranked as (
      select candidate.row_index, row_number() over (
          partition by candidate.slot
          order by exists (
              select 1 from public.expenses actual
              join public.import_matched_recurring_payments matched on matched.transaction_id = actual.id
              where actual.parent_recurring_id = v_template.id and actual.scheduled_occurrence_date = candidate.slot
                and actual.is_recurring is false and actual.deleted_at is null
                and matched.row_date = candidate.row_date and matched.amount_cents = candidate.amount_cents) desc,
            exists (
              select 1 from public.expenses actual
              where actual.parent_recurring_id = v_template.id and actual.scheduled_occurrence_date = candidate.slot
                and actual.is_recurring is false and actual.deleted_at is null
                and actual.date = candidate.row_date and actual.amount_cents = candidate.amount_cents) desc,
            exists (
              select 1 from public.expenses actual
              where actual.parent_recurring_id = v_template.id and actual.scheduled_occurrence_date = candidate.slot
                and actual.is_recurring is false and actual.deleted_at is null
                and actual.date = candidate.row_date and actual.amount_cents = candidate.amount_cents
                and public.normalize_import_dedupe_text(actual.raw_text) = candidate.description) desc,
            abs(candidate.row_date - candidate.slot), candidate.row_date, candidate.row_index) as position
      from candidate
      where candidate.slot is not null and candidate.row_date <= v_today
        -- After the end, a slot before it is only for its own late payment.
        and not (candidate.row_date > coalesce(v_end, 'infinity'::date) and candidate.slot <= v_end
          and public.import_recurring_slot_paid_otherwise_v1(
            v_template.id, candidate.slot, candidate.row_date, candidate.amount_cents))
    )
    select coalesce(jsonb_agg(ranked.row_index order by ranked.row_index), '[]'::jsonb)
    from ranked where ranked.position = 1
  );
end;
$$;

-- Inserts an expenses row from a jsonb object with only the columns the object
-- names, so every other column keeps its database default (as a PostgREST
-- insert of the same object does).
create function public.import_recurring_insert_expense_v1(p_record jsonb)
returns public.expenses
language plpgsql security definer set search_path = ''
as $$
declare
  v_columns text;
  v_row public.expenses%rowtype;
begin
  select string_agg(quote_ident(attribute.attname), ', ' order by attribute.attnum)
  into v_columns
  from pg_catalog.pg_attribute attribute
  where attribute.attrelid = 'public.expenses'::regclass
    and attribute.attnum > 0
    and not attribute.attisdropped
    and attribute.attgenerated <> 's'
    and p_record ? attribute.attname::text;
  if v_columns is null then raise exception 'IMPORT_RECURRING_INVALID_INPUT'; end if;
  execute format(
    'insert into public.expenses (%1$s) select %1$s from jsonb_populate_record(null::public.expenses, $1) returning *',
    v_columns)
  using p_record into v_row;
  return v_row;
end;
$$;

-- One detected series of a file import, atomically. Called by
-- save-transactions-batch (service role) with the rows exactly as it would
-- insert them (scope, wallet and category already resolved).
--
-- p_series:   {series_id, frequency, interval, first_date, last_date,
--              existing_recurring_id}
-- p_template: the template row to insert for a new series (latest payment's
--             terms; id, user_id, household_id, ...), or null
-- p_template_split: {group, lines} for a split Space template, or null
-- p_rows:     [{index, kind: 'new'|'stored', date, record, split, semantic_key}]
--             'new' rows are inserted (record, split {group, lines} or null);
--             'stored' rows were skipped as stored duplicates; semantic_key is
--             optional for 'new' rows.
-- p_request_keys: the request's import keys (its own rows are never "stored").
create function public.import_recurring_series_v1(
  p_actor_user_id uuid,
  p_household_id uuid,
  p_series jsonb,
  p_template jsonb,
  p_template_split jsonb,
  p_rows jsonb,
  p_request_keys text[] default '{}'::text[]
) returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
  v_role text := coalesce(nullif(auth.jwt() ->> 'role', ''), nullif(current_setting('request.jwt.claim.role', true), ''), '');
  v_zero constant uuid := '00000000-0000-0000-0000-000000000000';
  v_series_id uuid;
  v_existing_id uuid;
  v_first date;
  v_last date;
  v_frequency text;
  v_interval integer;
  v_key text;
  v_mode text;
  v_reason text;
  v_template public.expenses%rowtype;
  v_rule jsonb;
  v_outlook jsonb;
  v_today date;
  v_type text;
  v_currency text;
  v_item jsonb;
  v_index integer;
  v_kind text;
  v_date date;
  v_raw_slot date;
  v_slot date;
  v_action text;
  v_candidate uuid;
  v_status text;
  v_planned jsonb := '[]'::jsonb;
  v_planned_slots date[] := '{}'::date[];
  v_accounted_slots date[] := '{}'::date[];
  v_used uuid[] := '{}'::uuid[];
  v_has_link boolean := false;
  v_record jsonb;
  v_split jsonb;
  v_result jsonb;
  v_actual public.expenses%rowtype;
  v_occurrence public.recurring_occurrences%rowtype;
  v_rows_out jsonb := '[]'::jsonb;
  v_last_slot date;
  v_excluded jsonb;
  v_ledger_changed boolean := false;
  -- Set while the request continues a series past the end an import gave it.
  v_continued_end date;
  v_joined boolean := false;
  v_counts jsonb := '{}'::jsonb;
begin
  if v_role <> 'service_role' then raise exception 'IMPORT_RECURRING_UNAUTHORIZED'; end if;
  begin
    v_series_id := (p_series ->> 'series_id')::uuid;
    v_existing_id := nullif(p_series ->> 'existing_recurring_id', '')::uuid;
    v_first := (p_series ->> 'first_date')::date;
    v_last := (p_series ->> 'last_date')::date;
    v_frequency := lower(nullif(btrim(p_series ->> 'frequency'), ''));
    v_interval := case when jsonb_typeof(p_series -> 'interval') = 'number'
      then (p_series ->> 'interval')::numeric::integer else 1 end;
  exception when invalid_text_representation or invalid_datetime_format or datetime_field_overflow
    or numeric_value_out_of_range then
    raise exception 'IMPORT_RECURRING_INVALID_INPUT';
  end;
  if p_actor_user_id is null or v_series_id is null or v_first is null or v_last is null or v_first > v_last
    or jsonb_typeof(p_rows) is distinct from 'array' or jsonb_array_length(p_rows) = 0 then
    raise exception 'IMPORT_RECURRING_INVALID_INPUT';
  end if;
  -- Every row is the actor's, in the requested scope, of one type and currency.
  if exists (
    select 1 from jsonb_array_elements(p_rows) row_item
    where jsonb_typeof(row_item.value -> 'record') is distinct from 'object'
      or (row_item.value ->> 'kind') not in ('new', 'stored')
      or (row_item.value -> 'record' ->> 'user_id')::uuid is distinct from p_actor_user_id
      or nullif(row_item.value -> 'record' ->> 'household_id', '')::uuid is distinct from p_household_id
      or nullif(row_item.value ->> 'date', '')::date is null
      or (row_item.value ->> 'date')::date < v_first or (row_item.value ->> 'date')::date > v_last
      or ((row_item.value ->> 'kind') = 'stored' and nullif(row_item.value ->> 'semantic_key', '') is null)
  ) then
    raise exception 'IMPORT_RECURRING_INVALID_INPUT';
  end if;
  select min(lower(coalesce(row_item.value -> 'record' ->> 'type', 'expense'))),
    min(upper(row_item.value -> 'record' ->> 'currency'))
  into v_type, v_currency
  from jsonb_array_elements(p_rows) row_item;
  if exists (
    select 1 from jsonb_array_elements(p_rows) row_item
    where lower(coalesce(row_item.value -> 'record' ->> 'type', 'expense')) <> v_type
      or upper(row_item.value -> 'record' ->> 'currency') is distinct from v_currency
  ) then
    raise exception 'IMPORT_RECURRING_INVALID_INPUT';
  end if;

  -- Space writes take the Space lock first (as confirm and split writes do);
  -- one series key is written by one call at a time.
  if p_household_id is not null then
    if not public.is_member_of_household(p_household_id, p_actor_user_id) then
      raise exception 'IMPORT_RECURRING_UNAUTHORIZED';
    end if;
    perform pg_advisory_xact_lock(hashtextextended('household:' || p_household_id::text, 0));
  end if;
  v_key := 'import-recurring-series:v1:' || v_series_id::text;
  -- One at a time per user and scope, so the check below sees what another
  -- import of the user saved.
  perform pg_advisory_xact_lock(hashtextextended(
    'import-recurring-series:v1:' || p_actor_user_id::text || ':' || coalesce(p_household_id, v_zero)::text, 0));
  -- The caller matched the rows with the stored copies it read before this
  -- lock. A copy stored since (the same file saved twice at once) would be
  -- taken for another purchase: nothing is written, and a retry reads it.
  if exists (
    select 1
    from (
      select row_item.value ->> 'semantic_key' as semantic_key,
        min((row_item.value ->> 'stored_seen')::bigint) as seen
      from jsonb_array_elements(p_rows) row_item
      where nullif(row_item.value ->> 'semantic_key', '') is not null
        and jsonb_typeof(row_item.value -> 'stored_seen') = 'number'
      group by 1
    ) sent
    where sent.seen < (
      select count(*) from public.expenses stored_row
      where stored_row.import_semantic_key = sent.semantic_key
        and stored_row.deleted_at is null
        and stored_row.is_recurring is not true
        and not (stored_row.user_id is not distinct from p_actor_user_id
          and coalesce(stored_row.import_request_key = any(p_request_keys), false)))
  ) then
    raise exception 'IMPORT_RECURRING_CONCURRENT_SAVE';
  end if;
  v_today := public.recurring_user_wall_now_v1(p_actor_user_id)::date;

  -- The same file planned and saved twice at once names its series twice:
  -- the second save joins the series the first one just created. Another
  -- subscription may look the same, so no row is a duplicate there: rows
  -- already stored were recognized by their import key above.
  if v_existing_id is null and jsonb_typeof(p_template) = 'object' and not exists (
    select 1 from public.expenses own
    where own.user_id = p_actor_user_id and own.household_id is not distinct from p_household_id
      and own.idempotency_key = v_key
  ) then
    select twin.id into v_existing_id
    from public.expenses twin
    where twin.user_id = p_actor_user_id and twin.household_id is not distinct from p_household_id
      and twin.idempotency_key like 'import-recurring-series:v1:%'
      and twin.is_recurring is true and twin.deleted_at is null
      and lower(coalesce(twin.type::text, 'expense')) = v_type and upper(twin.currency) = v_currency
      and twin.account_id is not distinct from nullif(p_template ->> 'account_id', '')::uuid
      and nullif(twin.recurrence_rule ->> 'anchor_date', '')::date = v_first
      and lower(twin.recurrence_rule ->> 'frequency') = v_frequency
      and coalesce((twin.recurrence_rule ->> 'interval')::numeric, 1) = v_interval
      and abs(twin.amount_cents - (p_template ->> 'amount_cents')::bigint)
        <= greatest(1, round(greatest(twin.amount_cents, (p_template ->> 'amount_cents')::bigint) * 0.01))
      and public.import_recurring_merchant_key_v1(coalesce(nullif(btrim(twin.merchant), ''), twin.raw_text))
        = public.import_recurring_merchant_key_v1(coalesce(nullif(btrim(p_template ->> 'merchant'), ''), p_template ->> 'raw_text'))
    order by twin.created_at, twin.id
    limit 1;
    v_joined := v_existing_id is not null;
  end if;

  if v_existing_id is not null then
    begin
      v_template := public.recurring_occurrence_authorize_v1(v_existing_id, p_actor_user_id);
      v_mode := 'attached';
    exception when raise_exception then
      v_mode := 'unavailable';
      v_reason := case when sqlerrm = 'OCCURRENCE_UNAUTHORIZED' then 'RECURRING_SERIES_UNAUTHORIZED'
        else 'RECURRING_SERIES_NOT_FOUND' end;
    end;
    if v_mode = 'attached' and (
      v_template.household_id is distinct from p_household_id
      or v_template.recurrence_rule is null
      or public.recurring_series_is_provider_managed_v1(v_template)
      or v_template.recurrence_rule -> 'is_reminder' = 'true'::jsonb
      or lower(coalesce(v_template.type::text, 'expense')) <> v_type
      or upper(v_template.currency) is distinct from v_currency
      or exists (select 1 from public.recurring_series_associations association
        where association.replacement_recurring_id = v_template.id)
    ) then
      v_mode := 'unavailable';
      v_reason := 'RECURRING_SERIES_NOT_ELIGIBLE';
    end if;
    if v_mode = 'attached' then
      v_rule := v_template.recurrence_rule;
      -- The end the whole series of the file leads to, whichever of its
      -- requests comes first.
      if v_last > nullif(v_rule ->> 'end_date', '')::date
        and public.import_recurring_series_continuable_v1(v_template, p_actor_user_id) then
        v_continued_end := (v_rule ->> 'end_date')::date;
        v_rule := v_rule - 'end_date';
        v_outlook := public.import_recurring_series_outlook_v1(p_actor_user_id, v_rule, v_last);
        if (v_outlook ->> 'ended')::boolean then
          v_rule := v_rule || jsonb_build_object('end_date', v_outlook -> 'last_slot');
        end if;
      end if;
    end if;
  else
    select * into v_template from public.expenses
    where user_id = p_actor_user_id
      and coalesce(household_id, v_zero) = coalesce(p_household_id, v_zero)
      and idempotency_key = v_key
    for update;
    if found then
      if v_template.deleted_at is not null or v_template.is_recurring is not true or v_template.recurrence_rule is null then
        v_mode := 'unavailable';
        v_reason := 'RECURRING_SERIES_NOT_FOUND';
      else
        v_mode := 'appended';
        v_rule := v_template.recurrence_rule;
      end if;
    else
      if v_frequency is null or v_frequency not in ('daily', 'weekly', 'biweekly', 'monthly', 'yearly')
        or v_interval < 1 or v_interval > 366 or (v_frequency = 'biweekly' and v_interval <> 1)
        or jsonb_typeof(p_template) is distinct from 'object'
        or (p_template ->> 'user_id')::uuid is distinct from p_actor_user_id
        or nullif(p_template ->> 'household_id', '')::uuid is distinct from p_household_id
        or lower(coalesce(p_template ->> 'type', 'expense')) <> v_type
        or upper(p_template ->> 'currency') is distinct from v_currency then
        raise exception 'IMPORT_RECURRING_INVALID_INPUT';
      end if;
      v_mode := 'created';
      v_rule := jsonb_build_object('frequency', v_frequency, 'anchor_date', v_first)
        || case when v_interval > 1 then jsonb_build_object('interval', v_interval) else '{}'::jsonb end;
      v_outlook := public.import_recurring_series_outlook_v1(p_actor_user_id, v_rule, v_last);
      if (v_outlook ->> 'ended')::boolean then
        v_rule := v_rule || jsonb_build_object('end_date', v_outlook -> 'last_slot');
      end if;
    end if;
  end if;

  -- Slots of an existing series whose payment this request already accounts
  -- for: a row with that payment's import key (a 'stored' row is that payment;
  -- a 'new' one was sent because every stored copy already matched another row
  -- of the request), or a row an earlier attempt saved. Any other row in such
  -- a slot is another purchase, not a duplicate.
  if v_mode = 'attached' then
    select coalesce(array_agg(actual.scheduled_occurrence_date), '{}'::date[]) into v_accounted_slots
    from public.expenses actual
    where actual.parent_recurring_id = v_template.id
      and actual.scheduled_occurrence_date is not null
      and actual.is_recurring is false and actual.deleted_at is null
      and (actual.import_request_key = any(coalesce(p_request_keys, '{}'::text[]))
        -- Taken by an ordinary row of the request.
        or p_series -> 'matched_semantic_keys' ? actual.import_semantic_key
        or actual.import_semantic_key in (
          select row_item.value ->> 'semantic_key' from jsonb_array_elements(p_rows) row_item));
  end if;

  -- A payment an ordinary row of the request already took stands for that row.
  if v_mode = 'attached' then
    insert into public.import_matched_recurring_payments (transaction_id, row_date, amount_cents)
    select actual.id, actual.date, actual.amount_cents
    from public.expenses actual
    where actual.parent_recurring_id = v_template.id and actual.is_recurring is false
      and actual.deleted_at is null and actual.import_request_key is null
      and p_series -> 'matched_semantic_keys' ? actual.import_semantic_key
    on conflict (transaction_id) do nothing;
  end if;

  -- 1. Decide every row (no other writes): its slot and what happens to it. In date
  -- order the first payment of a slot takes it.
  for v_item in
    select row_item.value from jsonb_array_elements(p_rows) row_item
    order by (row_item.value ->> 'date')::date, (row_item.value ->> 'index')::integer
  loop
    v_index := (v_item ->> 'index')::integer;
    v_kind := v_item ->> 'kind';
    v_date := (v_item ->> 'date')::date;
    v_raw_slot := null;
    v_slot := null;
    v_candidate := null;
    v_status := null;
    if v_mode <> 'unavailable' then
      v_raw_slot := public.import_recurring_slot_for_date_v1(v_rule, v_date);
      -- After the previous end, a slot before it is only for its own late payment.
      if v_date > v_continued_end and v_raw_slot <= v_continued_end
        and public.import_recurring_slot_paid_otherwise_v1(
          v_template.id, v_raw_slot, v_date, (v_item -> 'record' ->> 'amount_cents')::bigint) then
        v_raw_slot := null;
      end if;
      -- A payment made by today may be of the next slot (paid early, as the
      -- user can confirm it); one dated later has not happened yet.
      v_slot := case when v_date <= v_today then v_raw_slot end;
    end if;
    if v_slot is not null and v_mode <> 'created' then
      -- Paid means a live payment. A confirmed slot whose transaction was
      -- deleted is open again.
      select occurrence.status into v_status from public.recurring_occurrences occurrence
      where occurrence.recurring_id = v_template.id and occurrence.scheduled_occurrence_date = v_slot
        and occurrence.status = 'completed_no_transaction';
      if exists (
        select 1 from public.expenses actual
        where actual.parent_recurring_id = v_template.id and actual.scheduled_occurrence_date = v_slot
          and actual.is_recurring is false and actual.deleted_at is null
      ) then
        v_status := 'confirmed';
      end if;
    end if;

    if v_kind = 'new' then
      v_action := case
        when v_mode = 'unavailable' then 'plain_series_unavailable'
        when v_raw_slot is null then 'plain_unscheduled'
        when v_slot is null then 'plain_future'
        when v_status is not null and (v_joined or not public.import_recurring_slot_records_payment_v1(
          v_template.id, v_slot, v_date, (v_item -> 'record' ->> 'amount_cents')::bigint,
          nullif(v_item -> 'record' ->> 'account_id', '')::uuid, v_rule ->> 'frequency'))
          then 'plain_same_slot'
        when v_status in ('confirmed', 'completed_no_transaction') then
          -- One row is the recorded payment; any other is saved.
          case when v_mode = 'attached' and not (v_slot = any(v_planned_slots || v_accounted_slots))
            then 'duplicate_occurrence' else 'plain_same_slot' end
        when v_slot = any(v_planned_slots) then 'plain_same_slot'
        else 'confirmed' end;
    else
      v_action := case
        when v_mode = 'unavailable' then 'stored_series_unavailable'
        when v_slot is null then 'stored_unscheduled'
        when v_status in ('confirmed', 'completed_no_transaction') or v_slot = any(v_planned_slots) then 'stored_slot_taken'
        else 'stored' end;
      if v_action = 'stored' then
        select stored_row.id into v_candidate
        from public.expenses stored_row
        where stored_row.import_semantic_key = v_item ->> 'semantic_key'
          and stored_row.user_id = p_actor_user_id
          and stored_row.household_id is not distinct from p_household_id
          and stored_row.deleted_at is null
          and coalesce(stored_row.is_recurring, false) = false
          and stored_row.parent_recurring_id is null
          and stored_row.scheduled_occurrence_date is null
          and stored_row.split_group_id is null
          and not (stored_row.id = any(v_used))
          and (stored_row.import_request_key is null or not (stored_row.import_request_key = any(coalesce(p_request_keys, '{}'::text[]))))
          and not exists (select 1 from public.recurring_occurrences occurrence
            where occurrence.actual_transaction_id = stored_row.id)
          and not public.recurring_occurrence_has_settlement_activity_v1(stored_row.id, null)
        order by stored_row.date, stored_row.created_at, stored_row.id
        limit 1
        for update of stored_row;
        if v_candidate is not null then
          v_action := 'linked_stored';
          v_used := v_used || v_candidate;
        else
          v_action := 'stored_unlinked';
        end if;
      end if;
    end if;
    if v_action in ('confirmed', 'linked_stored', 'stored_unlinked', 'duplicate_occurrence') then
      v_planned_slots := v_planned_slots || v_slot;
    end if;
    v_has_link := v_has_link or v_action in ('confirmed', 'linked_stored');
    v_planned := v_planned || jsonb_build_object('item', v_item, 'action', v_action, 'slot', v_slot, 'candidate', v_candidate);
  end loop;

  -- A new series holds at least one payment; otherwise its rows stay plain.
  if v_mode = 'created' and not v_has_link then
    v_mode := 'unavailable';
    v_reason := 'RECURRING_SERIES_NOTHING_TO_LINK';
    select coalesce(jsonb_agg(planned.value || jsonb_build_object(
        'action', case when planned.value -> 'item' ->> 'kind' = 'stored'
          then 'stored_series_unavailable' else 'plain_series_unavailable' end,
        'slot', null)), '[]'::jsonb)
    into v_planned
    from jsonb_array_elements(v_planned) planned;
  end if;

  -- Only a payment after its end continues an ended series; without one it
  -- stays as it is and the later rows are not its payments.
  if v_continued_end is not null and not exists (
    select 1 from jsonb_array_elements(v_planned) planned
    where planned.value ->> 'action' in ('confirmed', 'linked_stored')
      and (planned.value ->> 'slot')::date > v_continued_end
  ) then
    select coalesce(jsonb_agg(case when (planned.value ->> 'slot')::date > v_continued_end
        then planned.value || jsonb_build_object('slot', null, 'action',
          case when planned.value -> 'item' ->> 'kind' = 'stored' then 'stored_unscheduled' else 'plain_unscheduled' end)
        else planned.value end), '[]'::jsonb)
    into v_planned
    from jsonb_array_elements(v_planned) planned;
    v_continued_end := null;
  end if;
  if v_continued_end is not null then
    update public.expenses
    set recurrence_rule = v_rule, updated_at = clock_timestamp()
    where id = v_template.id
    returning * into strict v_template;
  end if;

  -- 2. The template of a new series.
  if v_mode = 'created' then
    v_record := p_template - 'parent_recurring_id' - 'scheduled_occurrence_date' - 'recurring_confirmed_at'
      - 'recurring_confirmation_source' - 'split_group_id'
      || jsonb_build_object('date', v_first, 'is_recurring', true, 'recurrence_rule', v_rule,
        'idempotency_key', v_key, 'import_request_key', null);
    if jsonb_typeof(p_template_split) = 'object' then
      v_result := public.households_create_transaction_with_split_v1(
        p_actor_user_id, v_record, (p_template_split -> 'group' ->> 'id')::uuid, p_household_id,
        (p_template_split -> 'group' ->> 'payer_user_id')::uuid, p_template_split -> 'group' ->> 'split_type',
        p_template_split -> 'group' ->> 'currency', (p_template_split -> 'group' ->> 'total_amount_cents')::bigint,
        p_template_split -> 'group' ->> 'description', p_template_split -> 'lines',
        nullif(v_record ->> 'account_id', '')::uuid, true);
      select * into strict v_template from public.expenses where id = (v_result -> 'expense' ->> 'id')::uuid;
    else
      v_template := public.import_recurring_insert_expense_v1(v_record);
    end if;
  end if;
  if (v_mode = 'created' or v_continued_end is not null) and v_rule ? 'end_date' then
    insert into public.import_ended_recurring_series (recurring_id, ended_on)
    values (v_template.id, (v_rule ->> 'end_date')::date)
    on conflict (recurring_id) do update set ended_on = excluded.ended_on, recorded_at = excluded.recorded_at;
  end if;

  -- 3. Write every row.
  for v_item in select planned.value from jsonb_array_elements(v_planned) planned loop
    v_action := v_item ->> 'action';
    v_slot := nullif(v_item ->> 'slot', '')::date;
    v_index := (v_item -> 'item' ->> 'index')::integer;
    v_actual := null;
    if v_action in ('confirmed', 'plain_unscheduled', 'plain_future', 'plain_same_slot', 'plain_series_unavailable') then
      v_record := v_item -> 'item' -> 'record';
      v_split := v_item -> 'item' -> 'split';
      if v_action = 'confirmed' then
        -- An undone payment keeps its row as a tombstone; it gives up the slot key.
        update public.expenses
        set idempotency_key = null
        where parent_recurring_id = v_template.id
          and scheduled_occurrence_date = v_slot
          and deleted_at is not null
          and idempotency_key = 'recurring-occurrence:v1:' || v_template.id::text || ':' || v_slot::text;
        v_record := v_record || jsonb_build_object('is_recurring', false, 'recurrence_rule', null,
          'idempotency_key', 'recurring-occurrence:v1:' || v_template.id::text || ':' || v_slot::text);
      else
        v_record := v_record || jsonb_build_object('is_recurring', false, 'recurrence_rule', null);
      end if;
      if jsonb_typeof(v_split) = 'object' then
        v_result := public.households_create_transaction_with_split_v1(
          p_actor_user_id, v_record, (v_split -> 'group' ->> 'id')::uuid, p_household_id,
          (v_split -> 'group' ->> 'payer_user_id')::uuid, v_split -> 'group' ->> 'split_type',
          v_split -> 'group' ->> 'currency', (v_split -> 'group' ->> 'total_amount_cents')::bigint,
          v_split -> 'group' ->> 'description', v_split -> 'lines',
          nullif(v_record ->> 'account_id', '')::uuid, false);
        v_actual := jsonb_populate_record(null::public.expenses, v_result -> 'expense');
        if v_action = 'confirmed' then
          update public.expenses
          set parent_recurring_id = v_template.id, scheduled_occurrence_date = v_slot,
            user_overrides = public.import_recurring_own_merchant_v1(user_overrides, merchant, v_template.merchant),
            recurring_confirmed_at = clock_timestamp(), recurring_confirmation_source = 'user'
          where id = v_actual.id
          returning * into strict v_actual;
        end if;
      elsif v_action = 'confirmed' then
        v_actual := public.import_recurring_insert_expense_v1(v_record || jsonb_build_object(
          'parent_recurring_id', v_template.id, 'scheduled_occurrence_date', v_slot,
          'user_overrides', public.import_recurring_own_merchant_v1(
            case when jsonb_typeof(v_record -> 'user_overrides') = 'object' then v_record -> 'user_overrides' end,
            v_record ->> 'merchant', v_template.merchant),
          'recurring_confirmed_at', clock_timestamp(), 'recurring_confirmation_source', 'user'));
      else
        v_actual := public.import_recurring_insert_expense_v1(v_record);
      end if;
    elsif v_action = 'linked_stored' then
      update public.expenses
      set parent_recurring_id = v_template.id, scheduled_occurrence_date = v_slot,
        user_overrides = public.import_recurring_own_merchant_v1(user_overrides, merchant, v_template.merchant),
        recurring_confirmed_at = clock_timestamp(), recurring_confirmation_source = 'user',
        updated_at = clock_timestamp()
      where id = (v_item ->> 'candidate')::uuid
      returning * into strict v_actual;
      insert into public.import_matched_recurring_payments (transaction_id, row_date, amount_cents)
      select v_actual.id, v_actual.date, v_actual.amount_cents where v_actual.import_request_key is null
      on conflict (transaction_id) do nothing;
    elsif v_action in ('duplicate_occurrence', 'stored_slot_taken') then
      -- From now on this payment stands for this row only.
      insert into public.import_matched_recurring_payments (transaction_id, row_date, amount_cents)
      select actual.id, (v_item -> 'item' ->> 'date')::date, (v_item -> 'item' -> 'record' ->> 'amount_cents')::bigint
      from public.expenses actual
      where actual.parent_recurring_id = v_template.id and actual.scheduled_occurrence_date = v_slot
        and actual.is_recurring is false and actual.deleted_at is null and actual.import_request_key is null
        and (v_action = 'duplicate_occurrence' or actual.import_semantic_key = v_item -> 'item' ->> 'semantic_key')
      on conflict (transaction_id) do nothing;
    end if;
    if v_action = 'duplicate_occurrence' then
      select * into v_actual from public.expenses actual
      where actual.parent_recurring_id = v_template.id and actual.scheduled_occurrence_date = v_slot
        and actual.is_recurring is false and actual.deleted_at is null;
    end if;

    if v_action in ('confirmed', 'linked_stored') then
      -- A gap an earlier part of the file recorded was never the user's skip:
      -- replaced, not updated, so undoing or deleting this payment makes the
      -- slot unconfirmed (recurring_occurrence_preserve_skip_v1).
      delete from public.recurring_occurrences
      where recurring_id = v_template.id and scheduled_occurrence_date = v_slot
        and status = 'skipped' and confirmation_source = 'system';
      insert into public.recurring_occurrences (
        recurring_id, scheduled_occurrence_date, status, confirmation_source, actual_transaction_id,
        split_group_id, paid_date, amount_cents, currency, confirmed_at, confirmed_by_user_id
      ) values (
        v_template.id, v_slot, 'confirmed', 'user', v_actual.id, v_actual.split_group_id, v_actual.date,
        v_actual.amount_cents, upper(v_actual.currency), clock_timestamp(), p_actor_user_id
      )
      on conflict (recurring_id, scheduled_occurrence_date) do update set
        status = excluded.status, confirmation_source = excluded.confirmation_source,
        actual_transaction_id = excluded.actual_transaction_id, split_group_id = excluded.split_group_id,
        paid_date = excluded.paid_date, amount_cents = excluded.amount_cents, currency = excluded.currency,
        confirmed_at = excluded.confirmed_at, confirmed_by_user_id = excluded.confirmed_by_user_id,
        idempotency_key = null, request_fingerprint = null, updated_at = clock_timestamp()
      returning * into v_occurrence;
      if v_actual.split_group_id is not null then
        update public.expense_split_groups set recurring_occurrence_id = v_occurrence.id
        where id = v_actual.split_group_id;
      end if;
      delete from public.recurring_transaction_reminders_sent
      where expense_id = v_template.id and occurrence_date = v_slot;
      delete from public.notification_events
      where event_type = 'recurring_reminder' and is_sent is false
        and payload ->> 'expense_id' = v_template.id::text
        and payload ->> 'occurrence_date' = v_slot::text;
      v_ledger_changed := true;
    elsif v_action = 'stored_unlinked' then
      insert into public.recurring_occurrences (recurring_id, scheduled_occurrence_date, status, confirmation_source)
      values (v_template.id, v_slot, 'skipped', 'system')
      on conflict (recurring_id, scheduled_occurrence_date) do nothing;
      v_ledger_changed := true;
    end if;

    v_counts := jsonb_set(v_counts, array[v_action],
      to_jsonb(coalesce((v_counts ->> v_action)::integer, 0) + 1), true);
    v_rows_out := v_rows_out || jsonb_build_object(
      'index', v_index,
      'kind', v_item -> 'item' ->> 'kind',
      'link', v_action,
      'scheduled_occurrence_date', case when v_action in ('confirmed', 'linked_stored', 'duplicate_occurrence') then v_slot end,
      'transaction', case when v_actual.id is not null then to_jsonb(v_actual) end
    );
  end loop;

  -- 4. A new or continued series: the slots between its first (or its previous
  -- end) and last payment without one never become overdue (a later part of
  -- the file still confirms its own slots). Then the template's excluded dates
  -- take every slot the ledger records.
  if v_mode = 'created' or v_continued_end is not null then
    v_last_slot := (v_outlook ->> 'last_slot')::date;
    if v_last_slot is not null then
      insert into public.recurring_occurrences (recurring_id, scheduled_occurrence_date, status, confirmation_source)
      select v_template.id, slot, 'skipped', 'system'
      from public.project_recurring_occurrence_dates_v1(
        nullif(v_rule ->> 'anchor_date', '')::date,
        lower(coalesce(nullif(btrim(v_rule ->> 'frequency'), ''), 'monthly')),
        case when jsonb_typeof(v_rule -> 'interval') = 'number' then (v_rule ->> 'interval')::numeric::integer else 1 end,
        coalesce(v_continued_end + 1, nullif(v_rule ->> 'anchor_date', '')::date),
        least(v_last_slot, v_today),
        nullif(v_rule ->> 'end_date', '')::date,
        '{}'::date[]) slot
      on conflict (recurring_id, scheduled_occurrence_date) do nothing;
      v_ledger_changed := true;
    end if;
  end if;
  if v_ledger_changed then
    select coalesce(jsonb_agg(to_jsonb(slot_date) order by slot_date), '[]'::jsonb)
    into v_excluded
    from (
      select excluded.value as slot_date
      from jsonb_array_elements_text(case when jsonb_typeof(v_template.recurrence_rule -> 'excluded_dates') = 'array'
        then v_template.recurrence_rule -> 'excluded_dates' else '[]'::jsonb end) excluded
      union
      select to_char(occurrence.scheduled_occurrence_date, 'YYYY-MM-DD')
      from public.recurring_occurrences occurrence
      where occurrence.recurring_id = v_template.id
        and occurrence.status in ('confirmed', 'skipped', 'completed_no_transaction')
    ) slots;
    update public.expenses
    set recurrence_rule = jsonb_set(recurrence_rule, '{excluded_dates}', v_excluded, true)
    where id = v_template.id
      and recurrence_rule -> 'excluded_dates' is distinct from v_excluded;
    select * into strict v_template from public.expenses where id = v_template.id;
  end if;

  -- The next slot of a series this import created or continued (an existing
  -- series keeps its own schedule and due slots).
  v_outlook := null;
  if v_mode in ('created', 'appended') or v_continued_end is not null then
    v_outlook := public.import_recurring_series_outlook_v1(p_actor_user_id, v_template.recurrence_rule, v_last);
  end if;

  return jsonb_build_object(
    'series_id', v_series_id,
    'status', v_mode,
    'reason', v_reason,
    'recurring_id', case when v_mode <> 'unavailable' then v_template.id end,
    'template', case when v_mode = 'created' then to_jsonb(v_template) end,
    'end_date', case when v_mode <> 'unavailable' then nullif(v_template.recurrence_rule ->> 'end_date', '') end,
    'next_occurrence_date', case when v_outlook is not null and nullif(v_template.recurrence_rule ->> 'end_date', '') is null
      then v_outlook -> 'next_occurrence_date' end,
    'counts', v_counts,
    'rows', v_rows_out
  );
end;
$$;

-- The stored-duplicate count of 20261222130000, with one change: a recurring
-- template is no stored copy of an ordinary row. A template carries its first
-- payment's import key, so an import skipped a real payment (one of two
-- identical first payments of a series, or the payment of a series the user
-- added by hand) that was stored nowhere. A row that is itself a template
-- still matches stored templates. Signature, grants and stored keys unchanged.
create or replace function public.expense_import_semantic_key_occurrences(
  p_rows jsonb,
  p_user_id uuid,
  p_request_keys text[]
)
returns table(ordinal integer, semantic_key text, stored_occurrences bigint)
language plpgsql
stable
set search_path = ''
as $$
begin
  if jsonb_typeof(p_rows) is distinct from 'array' then
    raise exception 'expense_import_semantic_key_occurrences: rows must be an array'
      using errcode = '22023';
  end if;
  if p_user_id is null then
    raise exception 'expense_import_semantic_key_occurrences: user is required'
      using errcode = '22023';
  end if;
  -- save-transactions-batch asks for at most 500 rows per call.
  if jsonb_array_length(p_rows) > 500 then
    raise exception 'expense_import_semantic_key_occurrences: at most 500 rows'
      using errcode = '22023';
  end if;
  if exists (
    select 1 from jsonb_array_elements(p_rows) as input(value)
    where jsonb_typeof(input.value) is distinct from 'object'
  ) then
    raise exception 'expense_import_semantic_key_occurrences: each row must be an object'
      using errcode = '22023';
  end if;

  return query
  with keyed as (
    select
      input.position::integer as row_position,
      public.build_expense_import_semantic_key(
        (input.value ->> 'user_id')::uuid,
        (input.value ->> 'household_id')::uuid,
        (input.value ->> 'account_id')::uuid,
        input.value ->> 'type',
        (input.value ->> 'date')::date,
        (input.value ->> 'amount_cents')::bigint,
        input.value ->> 'currency',
        input.value ->> 'category',
        input.value ->> 'raw_text'
      ) as row_key,
      -- Only a caller that says the row is an ordinary transaction.
      input.value -> 'is_recurring' is not distinct from 'false'::jsonb as is_ordinary
    from jsonb_array_elements(p_rows) with ordinality as input(value, position)
  ),
  stored as (
    select distinct_keys.row_key, distinct_keys.is_ordinary, counted.occurrences
    from (select distinct keyed.row_key, keyed.is_ordinary from keyed) as distinct_keys
    cross join lateral (
      select count(*) as occurrences
      from public.expenses as e
      where e.import_semantic_key = distinct_keys.row_key
        and e.deleted_at is null
        -- A recurring template is a schedule, not a stored payment.
        and not (distinct_keys.is_ordinary and e.is_recurring is true)
        -- Null-safe: an unknown comparison must not drop a stored row.
        and not (
          e.user_id is not distinct from p_user_id
          and coalesce(e.import_request_key = any(p_request_keys), false)
        )
    ) as counted
  )
  select keyed.row_position, keyed.row_key, stored.occurrences
  from keyed
  join stored on stored.row_key = keyed.row_key and stored.is_ordinary = keyed.is_ordinary
  order by keyed.row_position;
end;
$$;

revoke all on function public.import_recurring_merchant_key_v1(text) from public, anon, authenticated;
revoke all on function public.import_recurring_own_merchant_v1(jsonb, text, text) from public, anon, authenticated;
revoke all on function public.import_recurring_slot_for_date_v1(jsonb, date) from public, anon, authenticated;
revoke all on function public.forget_import_matched_recurring_payment_v1() from public, anon, authenticated;
revoke all on function public.forget_import_ended_recurring_series_v1() from public, anon, authenticated;
revoke all on function public.import_recurring_slot_records_payment_v1(uuid, date, date, bigint, uuid, text) from public, anon, authenticated;
revoke all on function public.import_recurring_slot_paid_otherwise_v1(uuid, date, date, bigint) from public, anon, authenticated;
revoke all on function public.import_recurring_series_continuable_v1(public.expenses, uuid) from public, anon, authenticated;
revoke all on function public.import_recurring_series_outlook_v1(uuid, jsonb, date) from public, anon, authenticated;
revoke all on function public.plan_import_recurring_series_v1(uuid, uuid, jsonb) from public, anon, authenticated;
revoke all on function public.import_recurring_series_rows_v1(uuid, uuid, jsonb) from public, anon, authenticated;
revoke all on function public.import_recurring_insert_expense_v1(jsonb) from public, anon, authenticated;
revoke all on function public.import_recurring_series_v1(uuid, uuid, jsonb, jsonb, jsonb, jsonb, text[]) from public, anon, authenticated;
grant execute on function public.import_recurring_merchant_key_v1(text) to service_role;
grant execute on function public.import_recurring_own_merchant_v1(jsonb, text, text) to service_role;
grant execute on function public.import_recurring_slot_for_date_v1(jsonb, date) to service_role;
grant execute on function public.import_recurring_series_outlook_v1(uuid, jsonb, date) to service_role;
grant execute on function public.plan_import_recurring_series_v1(uuid, uuid, jsonb) to service_role;
grant execute on function public.import_recurring_series_rows_v1(uuid, uuid, jsonb) to service_role;
grant execute on function public.import_recurring_series_v1(uuid, uuid, jsonb, jsonb, jsonb, jsonb, text[]) to service_role;
