-- A recurring series template's split could be rewritten over a settled
-- line. households_commit_recurring_template_split_v1 upserts every line with
-- is_settled = false and settled_at = null, and only its callers looked for
-- settled lines, before calling it: update-expense read the split, then
-- committed; a line settled in between was silently unsettled. The RPC now
-- refuses a settled line itself, under its Space and template locks, with the
-- message the ordinary split writer (households_commit_expense_split_write_v3)
-- raises: settlement_split_group_with_settled_lines_is_immutable.
-- update-expense already answers it with a final 400 VALIDATION_ERROR;
-- recurring_template_split_future_amount_v1 (20261222140000) with
-- OCCURRENCE_SHARED_SPLIT_REVIEW_REQUIRED, after its own pre-check.
--
-- The function is the 20261221110000 definition (the latest) with only that
-- check added, after the payer check and before anything is written. It
-- covers the group being written and the group the template links, as the
-- ordinary writer covers its target and previous group. Settlement no longer
-- sets is_settled (the v2 ledger records allocations), so this guards legacy
-- settled lines and direct writes. Production (read-only, 2026-12-22): no
-- template group has a settled line, so no current series changes behaviour;
-- 63 live ordinary split expenses do, and update-expense now refuses their
-- amount edits with the same final 400 instead of a retried 500. No data is
-- changed here.
--
-- CREATE OR REPLACE keeps owner and grants (service_role only).
-- Rollback: re-run the households_commit_recurring_template_split_v1
-- definition from 20261221110000_relink_recurring_template_splits.sql.

set lock_timeout = '10s';

CREATE OR REPLACE FUNCTION public.households_commit_recurring_template_split_v1(p_actor_user_id uuid, p_expense_id uuid, p_split_group_id uuid, p_household_id uuid, p_payer_user_id uuid, p_split_type text, p_currency text, p_total_amount_cents bigint, p_description text, p_lines jsonb, p_expected_parent jsonb, p_target_account_id uuid DEFAULT NULL::uuid, p_expense_patch jsonb DEFAULT '{}'::jsonb) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare v_expense public.expenses%rowtype;
declare v_stale_group_id uuid;
declare v_role text := coalesce(nullif((select auth.jwt() ->> 'role'), ''), nullif(current_setting('request.jwt.claim.role', true), ''), '');
begin
  if v_role <> 'service_role'
    or not public.is_member_of_household(p_household_id, p_actor_user_id) then
    raise exception 'recurring_template_split_unauthorized';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('household:' || p_household_id::text, 0));
  select * into strict v_expense from public.expenses
  where id = p_expense_id and deleted_at is null for update;
  -- The split owns the template's amount and currency (update-expense leaves
  -- them out of the patch). The stored row must still be the one the caller
  -- read; without a snapshot the template must already carry the new total.
  if v_expense.is_recurring is not true or v_expense.household_id is distinct from p_household_id
    or p_total_amount_cents is null or p_total_amount_cents <= 0 or nullif(btrim(p_currency), '') is null
    or (jsonb_typeof(p_expected_parent) = 'object' and (
      v_expense.amount_cents is distinct from (p_expected_parent ->> 'amount_cents')::bigint
      or upper(v_expense.currency) is distinct from upper(p_expected_parent ->> 'currency')))
    or (jsonb_typeof(p_expected_parent) is distinct from 'object' and (
      v_expense.amount_cents <> p_total_amount_cents or upper(v_expense.currency) <> upper(p_currency))) then
    raise exception 'recurring_template_split_parent_mismatch';
  end if;
  if not exists (select 1 from public.household_members where household_id = p_household_id and user_id = p_payer_user_id) then
    raise exception 'recurring_template_split_payer_not_member';
  end if;
  -- A settled line is settlement history: the split cannot be re-split or
  -- relinked away from it (as in households_commit_expense_split_write_v3).
  -- Checked under the Space lock, which every split line write takes
  -- (households_prepare_split_line_cycle_v3), so a line settled after the
  -- caller read the split is seen here and never silently unsettled below.
  if exists (select 1 from public.expense_split_lines line
    where line.split_group_id in (p_split_group_id, v_expense.split_group_id)
      and line.is_settled is true) then
    raise exception 'settlement_split_group_with_settled_lines_is_immutable';
  end if;
  perform set_config('moneko.settlement_split_write_expense_id', p_expense_id::text, true);
  -- A template group the template does not link (one relink_recurring_template_splits_v1
  -- could not link) is replaced by the caller's group, never duplicated. A
  -- linked group is the one the caller reuses and is never removed here.
  -- Removal never touches payment history: a group with settlement
  -- activity or other references is refused (a final 400 in update-expense).
  select stale.id into v_stale_group_id from public.expense_split_groups stale
  where stale.expense_id = p_expense_id and stale.id <> p_split_group_id
    and stale.is_recurring_template
    and v_expense.split_group_id is distinct from stale.id;
  if v_stale_group_id is not null then
    if public.recurring_occurrence_has_settlement_activity_v1(p_expense_id, v_stale_group_id)
      or exists (select 1 from public.recurring_occurrences occurrence
        where occurrence.split_group_id = v_stale_group_id)
      or exists (select 1 from public.expenses other
        where other.split_group_id = v_stale_group_id) then
      raise exception 'settlement_split_group_with_payments_cannot_be_removed';
    end if;
    delete from public.expense_split_groups where id = v_stale_group_id;
  end if;
  insert into public.expense_split_groups (
    id, household_id, expense_id, payer_user_id, split_type, currency,
    total_amount_cents, description, is_recurring_template
  ) values (
    p_split_group_id, p_household_id, p_expense_id, p_payer_user_id,
    p_split_type::public.split_type, upper(p_currency), p_total_amount_cents,
    p_description, true
  ) on conflict (id) do update set
    payer_user_id = excluded.payer_user_id, split_type = excluded.split_type,
    currency = excluded.currency, total_amount_cents = excluded.total_amount_cents,
    description = excluded.description, is_recurring_template = true;
  insert into public.expense_split_lines (
    split_group_id, user_id, amount_cents, percentage, shares, is_settled, settled_at
  ) select p_split_group_id, line.user_id, line.amount_cents, line.percentage,
    line.shares, false, null
  from jsonb_to_recordset(p_lines) as line(user_id uuid, amount_cents bigint, percentage numeric, shares integer)
  on conflict (split_group_id, user_id) do update set
    amount_cents = excluded.amount_cents, percentage = excluded.percentage,
    shares = excluded.shares, is_settled = false, settled_at = null;
  delete from public.expense_split_lines line where line.split_group_id = p_split_group_id
    and not exists (select 1 from jsonb_to_recordset(p_lines) as input(user_id uuid) where input.user_id = line.user_id);
  update public.expenses set split_group_id = p_split_group_id,
    amount_cents = p_total_amount_cents, currency = upper(btrim(p_currency)),
    account_id = coalesce(p_target_account_id, account_id) where id = p_expense_id;
  perform public.households_apply_expense_patch_v3(
    p_expense_id,
    coalesce(p_expense_patch, '{}'::jsonb)
  );
  return jsonb_build_object('split_group_id', p_split_group_id);
end; $$;

reset lock_timeout;
