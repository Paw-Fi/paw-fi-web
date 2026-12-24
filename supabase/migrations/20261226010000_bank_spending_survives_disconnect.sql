-- Bank spending survives a disconnect.
--
-- A bank row's classification (spending, income, transfer, ...) was worked out
-- again from raw_provider_payload and the type of its bank account on every
-- write that touched one of them. A disconnect, the removal of one account by
-- the bank and the retention cleanup clear the payload, and the first two also
-- take the row off its bank account, so each of them turned the row into
-- 'unknown', which counts as 0 in every total.
--
-- Now a write that brings no bank details keeps the stored classification.
-- When the row must be classified again without them (the user goes back to the
-- bank's own classification, or a possible transfer is released), the copy of
-- the payload the import keeps in provider_fields is used.
--
-- Unchanged: a row with its payload and account is classified as before, a
-- user's own classification always wins, a row the bank never gave a category
-- stays 'unknown', and a charge still pending at the disconnect stays pending
-- (it counts once the user classifies it or confirms it as a recurring payment).
--
-- set_expense_analytics_classification_v1 and
-- apply_correlated_plaid_classification_v1 start from 20261205000000.
-- Rows changed before this migration are repaired by 20261226010100.
-- Rollback: restore both functions from 20261205000000, drop the two helpers.
begin;

-- The details the bank sent about a payment: the payload itself, or the copy
-- the import stored with the bank's own values. Merchant enrichment is added
-- later and says nothing about the kind of payment.
create or replace function public.plaid_classification_details_v1(p_payload jsonb, p_provider_fields jsonb)
returns jsonb
language sql
immutable
set search_path = ''
as $$
  select case
    when jsonb_typeof(p_payload) = 'object' and p_payload - 'merchant_enrichment' <> '{}'::jsonb
      then p_payload
    when jsonb_typeof(p_provider_fields -> 'raw_provider_payload') = 'object'
      and (p_provider_fields -> 'raw_provider_payload') - 'merchant_enrichment' <> '{}'::jsonb
      then p_provider_fields -> 'raw_provider_payload'
  end;
$$;

-- True for an update of a bank row that comes without the bank's details (no
-- payload, or no bank account to read the type of) and does not ask for another
-- classification source.
create or replace function public.plaid_update_keeps_classification_v1(p_old public.expenses, p_new public.expenses)
returns boolean
language sql
stable
set search_path = ''
as $$
  select coalesce(
    p_old.provider = 'plaid'
      and p_new.provider = 'plaid'
      and p_new.classification_source = p_old.classification_source
      and p_new.classification_source not in ('user_override', 'plaid_possible_transfer')
      and not (
        public.plaid_classification_details_v1(p_new.raw_provider_payload, null) is not null
        and exists (select 1 from public.bank_accounts ba where ba.id = p_new.bank_account_id)
      ),
    false
  );
$$;

-- The triggers run as the writing role, so it needs both helpers.
revoke all on function public.plaid_classification_details_v1(jsonb, jsonb) from public;
revoke all on function public.plaid_update_keeps_classification_v1(public.expenses, public.expenses) from public;
grant execute on function public.plaid_classification_details_v1(jsonb, jsonb) to anon, authenticated, service_role;
grant execute on function public.plaid_update_keeps_classification_v1(public.expenses, public.expenses) to anon, authenticated, service_role;

create or replace function public.set_expense_analytics_classification_v1() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $_$
declare
  v_account_type text;
  v_amount numeric;
  v_classification record;
  v_bank_pending boolean;
  v_details jsonb;
begin
  if new.provider = 'plaid' then
    -- Without the bank's details there is nothing to classify again.
    if public.plaid_update_keeps_classification_v1(old, new) then
      new.provider_pfc_primary := old.provider_pfc_primary;
      new.provider_pfc_detailed := old.provider_pfc_detailed;
      new.provider_pfc_confidence := old.provider_pfc_confidence;
      new.provider_pfc_version := old.provider_pfc_version;
      new.provider_transaction_code := old.provider_transaction_code;
      new.provider_pending := old.provider_pending;
      new.analytics_class := old.analytics_class;
      new.analytics_direction := old.analytics_direction;
      new.analytics_is_final := not old.provider_pending or exists (
        select 1 from public.recurring_occurrences o
        where o.actual_transaction_id = new.id
          and o.recurring_id = new.parent_recurring_id
          and o.status = 'confirmed'
      );
      new.analytics_spending_multiplier := case
        when not new.analytics_is_final then 0
        when new.analytics_class = 'consumer_spend' then 1
        when new.analytics_class = 'refund_or_reversal' then -1
        else 0
      end;
      new.analytics_counts_toward_income := new.analytics_is_final and new.analytics_class = 'income';
      new.classification_version := old.classification_version;
      return new;
    end if;

    v_details := public.plaid_classification_details_v1(new.raw_provider_payload, new.provider_fields);
    select ba.type into v_account_type
    from public.bank_accounts ba
    where ba.id = coalesce(
      new.bank_account_id, nullif(new.provider_fields ->> 'bank_account_id', '')::uuid
    );
    if not found and tg_op = 'UPDATE' then
      -- The account is gone. Card and deposit accounts classify the same, and
      -- a kept row (above) never gets here.
      v_account_type := 'depository';
    end if;

    v_amount := case
      when jsonb_typeof(v_details -> 'amount') = 'number'
        then (v_details ->> 'amount')::numeric
      when lower(coalesce(new.type::text, 'expense')) = 'income'
        then -(abs(new.amount_cents)::numeric / 100.0)
      else abs(new.amount_cents)::numeric / 100.0
    end;

    new.provider_pfc_primary := upper(nullif(trim(v_details #>> '{personal_finance_category,primary}'), ''));
    new.provider_pfc_detailed := upper(nullif(trim(v_details #>> '{personal_finance_category,detailed}'), ''));
    new.provider_pfc_confidence := upper(nullif(trim(v_details #>> '{personal_finance_category,confidence_level}'), ''));
    new.provider_pfc_version := lower(coalesce(nullif(trim(v_details #>> '{personal_finance_category,version}'), ''), 'v2'));
    new.provider_transaction_code := lower(nullif(trim(v_details ->> 'transaction_code'), ''));
    new.provider_pending := case
      when jsonb_typeof(new.raw_provider_payload -> 'pending') = 'boolean'
        then (new.raw_provider_payload ->> 'pending')::boolean
      else false
    end;
  else
    new.provider_pending := false;
  end if;

  v_bank_pending := new.provider_pending;
  if new.provider = 'plaid' and new.parent_recurring_id is not null and exists (select 1 from public.recurring_occurrences o where o.actual_transaction_id = new.id and o.recurring_id = new.parent_recurring_id and o.status = 'confirmed') then new.provider_pending := false; end if;
  if new.classification_source = 'user_override' then
    if new.analytics_class not in (
      'consumer_spend', 'income', 'transfer_in', 'transfer_out',
      'debt_payment', 'loan_disbursement', 'refund_or_reversal',
      'bank_fee', 'cash_movement', 'unknown'
    ) then
      raise exception 'Invalid transaction analytics class' using errcode = '22023';
    end if;

    new.analytics_direction := case
      when new.analytics_class in ('income', 'transfer_in', 'loan_disbursement', 'refund_or_reversal') then 'in'
      when new.analytics_class in ('consumer_spend', 'transfer_out', 'debt_payment', 'bank_fee', 'cash_movement') then 'out'
      else 'none'
    end;
    new.analytics_is_final := not new.provider_pending;
    new.analytics_spending_multiplier := case
      when new.provider_pending then 0
      when new.analytics_class = 'consumer_spend' then 1
      when new.analytics_class = 'refund_or_reversal' then -1
      else 0
    end;
    new.analytics_counts_toward_income := not new.provider_pending and new.analytics_class = 'income';
    new.classification_version := 2;
    new.provider_pending := v_bank_pending; return new;
  end if;

  if new.classification_source = 'plaid_possible_transfer' then
    new.analytics_class := 'unknown';
    new.analytics_direction := 'none';
    new.analytics_is_final := not new.provider_pending;
    new.analytics_spending_multiplier := 0;
    new.analytics_counts_toward_income := false;
    new.classification_version := 2;
    new.provider_pending := v_bank_pending; return new;
  end if;

  if new.provider = 'plaid' then

    select * into v_classification
    from public.classify_plaid_transaction_v1(
      v_amount,
      new.provider_pending,
      new.provider_pfc_primary,
      new.provider_transaction_code,
      v_account_type
    );

    if coalesce(new.provider_transaction_code, '') not in (
        'atm', 'cash', 'cash advance', 'cashback', 'transfer', 'refund',
        'bank charge', 'late fee', 'membership fee', 'returned item fee',
        'adjustment', 'purchase'
      ) and (
        v_details @? '$.counterparties[*] ? (@.type == "financial_institution" || @.type == "payment_app")'
        or v_details @? '$.counterparty_types[*] ? (@ == "financial_institution" || @ == "payment_app")'
      ) then
      new.analytics_class := 'unknown';
      new.analytics_direction := 'none';
      new.analytics_is_final := not new.provider_pending;
      new.analytics_spending_multiplier := 0;
      new.analytics_counts_toward_income := false;
      new.classification_source := 'plaid_structured_counterparty';
      new.classification_version := 2;
      new.provider_pending := v_bank_pending; return new;
    end if;

    if upper(coalesce(new.provider_pfc_confidence, '')) in ('LOW', 'UNKNOWN')
      and coalesce(new.provider_transaction_code, '') not in (
        'atm', 'cash', 'cash advance', 'cashback', 'transfer', 'refund',
        'bank charge', 'late fee', 'membership fee', 'returned item fee',
        'adjustment', 'purchase'
      ) then
      new.analytics_class := 'unknown';
      new.analytics_direction := 'none';
      new.analytics_is_final := not new.provider_pending;
      new.analytics_spending_multiplier := 0;
      new.analytics_counts_toward_income := false;
      new.classification_source := 'plaid_low_confidence';
      new.classification_version := 2;
      new.provider_pending := v_bank_pending; return new;
    end if;

    new.analytics_class := v_classification.analytics_class;
    new.analytics_direction := v_classification.analytics_direction;
    new.analytics_is_final := v_classification.analytics_is_final;
    new.analytics_spending_multiplier := v_classification.analytics_spending_multiplier;
    new.analytics_counts_toward_income := v_classification.analytics_counts_toward_income;
    new.classification_source := case
      when coalesce(new.provider_transaction_code, '') in (
        'atm', 'cash', 'cash advance', 'cashback', 'transfer', 'refund',
        'bank charge', 'late fee', 'membership fee', 'returned item fee',
        'adjustment', 'purchase'
      ) then 'plaid_transaction_code'
      else 'plaid_pfc_' || coalesce(new.provider_pfc_version, 'v2')
    end;
    new.classification_version := 2;
    new.provider_pending := v_bank_pending; return new;
  end if;

  new.analytics_is_final := true;
  new.classification_source := 'manual';
  new.classification_version := 2;
  if lower(coalesce(new.type::text, 'expense')) = 'income' then
    new.analytics_class := 'income';
    new.analytics_direction := 'in';
    new.analytics_spending_multiplier := 0;
    new.analytics_counts_toward_income := true;
  else
    new.analytics_class := 'consumer_spend';
    new.analytics_direction := 'out';
    new.analytics_spending_multiplier := 1;
    new.analytics_counts_toward_income := false;
  end if;
  new.provider_pending := v_bank_pending; return new;
end;
$_$;

create or replace function public.apply_correlated_plaid_classification_v1() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $_$
declare
  v_account_type text;
  v_details jsonb;
  v_amount numeric;
  v_classification record;
  v_has_correlated_transfer boolean;
  v_has_correlated_merchant_spend boolean;
begin
  if new.provider is distinct from 'plaid'
    or new.classification_source = 'user_override'
    or coalesce(new.provider_transaction_code, '') in (
      'atm', 'cash', 'cash advance', 'cashback', 'transfer', 'refund',
      'bank charge', 'late fee', 'membership fee', 'returned item fee',
      'adjustment', 'purchase'
    ) then
    return new;
  end if;

  if public.plaid_update_keeps_classification_v1(old, new) then
    return new;
  end if;

  v_details := public.plaid_classification_details_v1(new.raw_provider_payload, new.provider_fields);
  select ba.type into v_account_type
  from public.bank_accounts ba
  where ba.id = coalesce(
    new.bank_account_id, nullif(new.provider_fields ->> 'bank_account_id', '')::uuid
  );
  if not found and tg_op = 'UPDATE' then
    v_account_type := 'depository';
  end if;

  v_amount := case
    when jsonb_typeof(v_details -> 'amount') = 'number'
      then (v_details ->> 'amount')::numeric
    when lower(coalesce(new.type::text, 'expense')) = 'income'
      then -(abs(new.amount_cents)::numeric / 100.0)
    else abs(new.amount_cents)::numeric / 100.0
  end;

  select * into v_classification
  from public.classify_plaid_transaction_v1(
    v_amount,
    coalesce(new.provider_pending, false),
    new.provider_pfc_primary,
    new.provider_transaction_code,
    v_account_type
  );

  v_has_correlated_transfer :=
    (
      v_classification.analytics_class = 'transfer_in'
      and new.provider_pfc_primary = 'TRANSFER_IN'
      and position('TRANSFER_IN_' in coalesce(new.provider_pfc_detailed, '')) = 1
    ) or (
      v_classification.analytics_class = 'transfer_out'
      and new.provider_pfc_primary = 'TRANSFER_OUT'
      and position('TRANSFER_OUT_' in coalesce(new.provider_pfc_detailed, '')) = 1
    );

  v_has_correlated_merchant_spend :=
    upper(coalesce(new.provider_pfc_confidence, '')) in ('LOW', 'UNKNOWN')
    and v_classification.analytics_class in (
      'consumer_spend', 'refund_or_reversal'
    )
    and v_details @? '$.counterparty_types[*] ? (@ == "merchant" || @ == "marketplace" || @ == "payment_terminal")';

  if not v_has_correlated_transfer and not v_has_correlated_merchant_spend then
    return new;
  end if;

  new.analytics_class := v_classification.analytics_class;
  new.analytics_direction := v_classification.analytics_direction;
  new.analytics_is_final := v_classification.analytics_is_final;
  new.analytics_spending_multiplier :=
    v_classification.analytics_spending_multiplier;
  new.analytics_counts_toward_income :=
    v_classification.analytics_counts_toward_income;
  new.classification_source :=
    'plaid_pfc_' || coalesce(new.provider_pfc_version, 'v2');
  new.classification_version := 2;
  new.classification_review_state := 'not_required';
  new.classification_review_reason := null;
  return new;
end;
$_$;

commit;
