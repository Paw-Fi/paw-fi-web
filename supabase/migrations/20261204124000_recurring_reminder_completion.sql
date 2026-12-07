set lock_timeout = '10s';

alter table public.recurring_occurrences
  add column completion_date date,
  add column completion_notes text;

alter table public.recurring_occurrences
  drop constraint recurring_occurrences_status_check,
  add constraint recurring_occurrences_status_check
    check (status in ('pending', 'confirmed', 'skipped', 'completed_no_transaction')),
  add constraint recurring_occurrences_nonfinancial_shape_check check (
    (status = 'completed_no_transaction' and actual_transaction_id is null
      and split_group_id is null and amount_cents is null and currency is null
      and paid_date is null and completion_date is not null and confirmed_at is not null
      and completion_notes is not null)
    or (status <> 'completed_no_transaction' and completion_date is null and completion_notes is null)
  );

-- Receipt identity survives later edits and undo. Actor references are the only
-- fields the database may anonymize when the corresponding auth user is erased.
create table public.recurring_reminder_receipts (
  recurring_id uuid not null references public.expenses(id) on delete cascade,
  request_id text not null,
  scheduled_date date not null,
  operation text not null check (operation in ('complete', 'edit', 'undo', 'skip')),
  actor_id uuid references auth.users(id) on delete set null,
  confirmer_id uuid references auth.users(id) on delete set null,
  fingerprint text not null,
  outcome jsonb not null,
  recorded_at timestamptz not null default clock_timestamp(),
  primary key (recurring_id, request_id)
);
alter table public.recurring_reminder_receipts enable row level security;
revoke all on public.recurring_reminder_receipts from public, anon, authenticated, service_role;
create index recurring_reminder_receipts_actor_idx on public.recurring_reminder_receipts(actor_id) where actor_id is not null;
create index recurring_reminder_receipts_confirmer_idx on public.recurring_reminder_receipts(confirmer_id) where confirmer_id is not null;

create function public.replay_recurring_reminder_receipt_v1(
  p_series uuid, p_request text, p_actor uuid, p_fingerprint text
) returns jsonb language plpgsql stable set search_path = '' as $$
declare
  v_receipt public.recurring_reminder_receipts%rowtype;
begin
  select * into v_receipt from public.recurring_reminder_receipts
  where recurring_id = p_series and request_id = p_request;
  if not found then return null; end if;
  if v_receipt.actor_id is distinct from p_actor or v_receipt.fingerprint is distinct from p_fingerprint then
    raise exception 'OCCURRENCE_CONFLICT';
  end if;
  return v_receipt.outcome || jsonb_build_object('confirmed_by_user_id', v_receipt.confirmer_id);
end;
$$;
revoke all on function public.replay_recurring_reminder_receipt_v1(uuid,text,uuid,text)
  from public, anon, authenticated, service_role;

create or replace function public.complete_recurring_reminder_v1(
  p_actor uuid, p_series uuid, p_scheduled date, p_completion_date date,
  p_notes text, p_request_id text
) returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
  v_series public.expenses%rowtype;
  v_occurrence public.recurring_occurrences%rowtype;
  v_fingerprint text;
  v_now timestamptz;
  v_wall_now timestamp;
  v_rule jsonb;
  v_notes text := coalesce(p_notes, '');
  v_replay jsonb;
begin
  if coalesce(auth.jwt() ->> 'role', '') <> 'service_role' or p_actor is null then
    raise exception 'OCCURRENCE_UNAUTHORIZED';
  end if;
  if p_scheduled is null or p_completion_date is null or nullif(btrim(p_request_id), '') is null
    or char_length(p_request_id) > 128 or char_length(v_notes) > 4000 then
    raise exception 'OCCURRENCE_INVALID_INPUT';
  end if;
  select * into v_series from public.expenses
  where id = p_series and is_recurring is true and deleted_at is null for update;
  if not found then raise exception 'OCCURRENCE_NOT_FOUND'; end if;
  if (v_series.household_id is null and v_series.user_id is distinct from p_actor)
    or (v_series.household_id is not null and (
      public.is_member_of_household(v_series.household_id, p_actor) is not true
      or (v_series.user_id is distinct from p_actor and v_series.privacy_scope::text is distinct from 'full')
    )) then raise exception 'OCCURRENCE_UNAUTHORIZED'; end if;

  v_fingerprint := encode(sha256(convert_to(jsonb_build_array('complete', p_scheduled,
    p_completion_date, v_notes)::text, 'UTF8')), 'hex');
  v_replay := public.replay_recurring_reminder_receipt_v1(p_series, p_request_id, p_actor, v_fingerprint);
  if v_replay is not null then return v_replay; end if;
  select * into v_occurrence from public.recurring_occurrences
  where recurring_id = p_series and scheduled_occurrence_date = p_scheduled for update;
  if found and v_occurrence.status = 'completed_no_transaction'
    and v_occurrence.idempotency_key = p_request_id
    and v_occurrence.request_fingerprint = v_fingerprint then
    return to_jsonb(v_occurrence);
  end if;
  if v_occurrence.status in ('confirmed', 'completed_no_transaction', 'skipped') or exists (
    select 1 from public.recurring_occurrences
    where recurring_id = p_series and idempotency_key = p_request_id
  ) then raise exception 'OCCURRENCE_CONFLICT'; end if;

  v_rule := v_series.recurrence_rule;
  if v_rule -> 'is_reminder' is distinct from 'true'::jsonb or v_series.amount_cents <> 0 then
    raise exception 'OCCURRENCE_NOT_A_REMINDER';
  end if;
  if not public.recurring_occurrence_is_scheduled_v1(v_rule, p_scheduled)
    or coalesce(v_rule -> 'excluded_dates', '[]'::jsonb) ? p_scheduled::text then
    raise exception 'OCCURRENCE_NOT_SCHEDULED';
  end if;
  v_now := clock_timestamp();
  v_wall_now := public.recurring_recipient_wall_now_v1(v_series.user_id, v_now);
  if p_completion_date > v_wall_now::date then raise exception 'OCCURRENCE_PAID_DATE_IN_FUTURE'; end if;
  if p_scheduled + coalesce(nullif(v_rule ->> 'due_time', '')::time, time '00:00') > v_wall_now then
    raise exception 'OCCURRENCE_NOT_DUE';
  end if;

  insert into public.recurring_occurrences (
    recurring_id, scheduled_occurrence_date, status, confirmation_source, confirmed_at,
    confirmed_by_user_id, completion_date, completion_notes, idempotency_key, request_fingerprint
  ) values (p_series, p_scheduled, 'completed_no_transaction', 'user', v_now,
    p_actor, p_completion_date, v_notes, p_request_id, v_fingerprint)
  on conflict (recurring_id, scheduled_occurrence_date) do update set
    status = excluded.status, confirmation_source = excluded.confirmation_source,
    confirmed_at = excluded.confirmed_at, confirmed_by_user_id = excluded.confirmed_by_user_id,
    completion_date = excluded.completion_date, completion_notes = excluded.completion_notes,
    idempotency_key = excluded.idempotency_key, request_fingerprint = excluded.request_fingerprint
  returning * into v_occurrence;

  update public.expenses set recurrence_rule = jsonb_set(v_rule, '{excluded_dates}',
    coalesce(v_rule -> 'excluded_dates', '[]'::jsonb) || to_jsonb(p_scheduled))
  where id = p_series;
  delete from public.recurring_transaction_reminders_sent
    where expense_id = p_series and occurrence_date = p_scheduled;
  delete from public.notification_events where event_type = 'recurring_reminder' and is_sent is false
    and payload ->> 'expense_id' = p_series::text and payload ->> 'occurrence_date' = p_scheduled::text;
  insert into public.recurring_reminder_receipts
    (recurring_id, request_id, scheduled_date, operation, actor_id, confirmer_id, fingerprint, outcome)
  values (p_series, p_request_id, p_scheduled, 'complete', p_actor, p_actor, v_fingerprint,
    to_jsonb(v_occurrence) - 'confirmed_by_user_id');
  return to_jsonb(v_occurrence);
end;
$$;

-- No admission until dated terms, legacy readers, and all lifecycle commands are ready.
revoke all on function public.complete_recurring_reminder_v1(uuid, uuid, date, date, text, text)
  from public, anon, authenticated, service_role;

create or replace function public.guard_completed_recurring_reminder_v1()
returns trigger
language plpgsql set search_path = ''
as $$
begin
  if new.status is distinct from old.status
    or new.completion_date is distinct from old.completion_date
    or new.completion_notes is distinct from old.completion_notes
    or new.confirmed_by_user_id is distinct from old.confirmed_by_user_id
    or new.confirmed_at is distinct from old.confirmed_at then
    raise exception 'OCCURRENCE_CONFLICT';
  end if;
  return new;
end;
$$;

create trigger guard_completed_recurring_reminder
before update on public.recurring_occurrences
for each row when (old.status = 'completed_no_transaction')
execute function public.guard_completed_recurring_reminder_v1();

reset lock_timeout;
