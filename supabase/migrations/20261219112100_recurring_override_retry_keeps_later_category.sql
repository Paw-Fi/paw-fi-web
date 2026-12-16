-- A retried "record payment with changes" no longer undoes a later category
-- correction.
--
-- save_recurring_occurrence_override_v1 confirms the slot through
-- confirm_recurring_occurrence_v1 and then writes p_category/p_source onto the
-- paid transaction. On a retry of the same request (the device lost the reply
-- and resends it with the same idempotency key) the confirmation is an
-- idempotent duplicate, but the wrapper still wrote the request's category:
-- a category the user changed in the meantime (another device, Desktop) went
-- back to the recorded one (tests/local/qa-category-edits.local.mjs).
--
-- The write is now skipped only for such a retry: the confirmation is a
-- duplicate of a slot the user confirmed, and the paid transaction changed
-- after that confirmation (its updated_at, which update-expense and batch
-- edits set, is later than confirmed_at; at confirmation it is earlier). A
-- category rename (manage-user-categories) does not set updated_at, so a
-- retry after a rename still writes the request's category. Mobile derives the
-- idempotency key from the slot, so the key cannot tell a retry from a new
-- request; Mobile edits a recorded payment through update-recurring-occurrence,
-- not through this function. A first confirmation, an unedited duplicate and
-- a system-confirmed slot apply category and source as before. The
-- definition is otherwise the one from
-- 20261217141000_recurring_template_edits_keep_due_terms.sql (no later
-- migration redefines it); CREATE OR REPLACE keeps its privileges. No existing
-- rows change.
--
-- Rollback: re-run the definition from
-- 20261217141000_recurring_template_edits_keep_due_terms.sql.

set lock_timeout = '10s';

create or replace function public.save_recurring_occurrence_override_v1(
  p_actor_user_id uuid, p_recurring_id uuid, p_scheduled_occurrence_date date, p_paid_date date,
  p_amount_cents bigint, p_account_id uuid default null, p_merchant text default null,
  p_description text default null, p_custom_splits jsonb default null, p_payer_user_id uuid default null,
  p_update_future_amount boolean default false, p_idempotency_key text default null,
  p_category text default null, p_currency text default null, p_source text default null
) returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
  v_result jsonb;
  v_actual_id uuid;
  v_template public.expenses%rowtype;
  v_terms public.expenses%rowtype;
begin
  if nullif(btrim(p_category), '') is not null and char_length(btrim(p_category)) > 255 then
    raise exception 'OCCURRENCE_INVALID_CATEGORY';
  end if;
  if nullif(btrim(p_source), '') is not null and char_length(btrim(p_source)) > 255 then
    raise exception 'OCCURRENCE_INVALID_SOURCE';
  end if;
  select * into v_template from public.expenses where id = p_recurring_id;
  v_terms := public.recurring_slot_terms_v1(v_template, p_scheduled_occurrence_date);
  if p_currency is not null and upper(btrim(p_currency)) <> upper(v_terms.currency) then
    raise exception 'OCCURRENCE_CURRENCY_MISMATCH';
  end if;
  v_result := public.confirm_recurring_occurrence_v1(
    p_actor_user_id, p_recurring_id, p_scheduled_occurrence_date, p_paid_date, p_amount_cents,
    p_account_id, p_merchant, p_description, p_custom_splits, p_payer_user_id,
    p_update_future_amount, null, p_idempotency_key,
    case when v_template.id is not null then jsonb_build_object(
      'amount_cents', v_terms.amount_cents, 'currency', v_terms.currency, 'account_id', v_terms.account_id) end);
  v_actual_id := (v_result -> 'transaction' ->> 'id')::uuid;
  -- A retry of a payment the user already recorded (lost reply) reports the
  -- payment as it is now: when the paid transaction changed after the slot
  -- was confirmed, re-applying the request's category would undo that change.
  if (nullif(btrim(p_category), '') is not null or nullif(btrim(p_source), '') is not null)
    and not (
      coalesce((v_result ->> 'duplicate')::boolean, false)
      and v_result -> 'occurrence' ->> 'confirmation_source' = 'user'
      and (v_result -> 'transaction' ->> 'updated_at')::timestamptz
        > (v_result -> 'occurrence' ->> 'confirmed_at')::timestamptz
    ) then
    update public.expenses
    set category = coalesce(nullif(btrim(p_category), ''), category),
        source = coalesce(nullif(btrim(p_source), ''), source)
    where id = v_actual_id;
  end if;
  return jsonb_set(v_result, '{transaction}',
    (select to_jsonb(actual) from public.expenses actual where actual.id = v_actual_id), true);
end;
$$;

reset lock_timeout;
