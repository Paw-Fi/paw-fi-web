-- A connected bank sorts its own payments, and every payment counts.
--
-- After connecting a bank, people had to confirm hundreds of payments one by
-- one, although the bank had named most of them. What they did not confirm
-- counted as nothing, so it was missing in every total.
--
-- Three things are told apart now:
--   * the direction, which is the sign of the bank's amount and always known;
--   * what the payment is (analytics_class);
--   * its category.
--
-- What it is comes from the first of these that says something:
--   1. the user's answer for this payment ('user_override');
--   2. the category the user gave it ('user_category');
--   3. the user's answer for the payee ('payee_answer'), unless the payment came
--      after it and reached another account of theirs, which is 6;
--   4. a category the user had remembered for the payee ('user_category');
--   5. the bank's transaction code;
--   6. the other half in another account of the user ('matched_transfer');
--   7. the bank's category, at any confidence;
--   8. what the bank calls the other payments of this payee ('payee_history');
--   9. a category found by AI ('ai_category');
--  10. nothing: 'unknown', which is asked about and never blocks anything.
-- Names and descriptions never decide what a payment is, only whether two
-- payments have the same payee.
--
-- What counts differently (expense_counting_v1):
--   * a payment nobody can explain counts by its direction, as spending or
--     income, until somebody says otherwise. It counted as nothing. The answer
--     "Exclude from budget totals", which is stored as 'unknown', still does;
--   * bank fees and charged interest are spending, and a fee that comes back
--     lowers it. They counted as nothing;
--   * a "transfer" to a shop, or from a credit card, is a purchase;
--   * what is bought counts once, also when it is paid for with borrowed money
--     (debt_account_kind_v1). Payments for a home, a car, studies and purchases
--     paid later are spending, because nothing else shows what they bought. They
--     counted as nothing. Interest and fees are in them, so the account of such
--     a loan does not count them again. Paying back a card, a credit line or a
--     personal loan still does not count: what was bought with it did, and its
--     interest and fees do. Borrowed money is no income, and money moved between
--     the user's own accounts is nothing.
--
-- One function and one trigger decide this now. Five did, each undoing parts of
-- the one before.
--
-- Unchanged: a user's answer is never overwritten; a pending payment counts
-- once it is posted; rows of a bank that is gone keep what they are
-- (20261226010000). Stored rows change when their bank sends them again, or
-- with 20261229110400.
--
-- Rollback: re-create set_expense_analytics_classification_v1,
-- plaid_update_keeps_classification_v1 and apply_correlated_plaid_classification_v1
-- from 20261226010000, the other functions and the five triggers from the
-- baseline, and drop what is new here.

begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

-- What Plaid's codes say, in words the codes of any bank can be put into:
--   purchase, refund, income, fee, interest, cash
--   transfer    money sent or received, also to and from other people
--   savings     money put aside, or taken back
--   debt        repays a card or a personal loan
--   instalment  pays for a home, a car or studies
--   pay_later   pays for a purchase later, or in parts
--   loan        borrowed money that is paid out
--   null        the bank does not say
-- Some banks call whatever is paid by debit card a purchase, also a credit card
-- bill, so a category that is sure goes before that code. is_conflict: it is not
-- sure. Then it counts as a purchase, unless the money arrived in another account.
-- In PL/pgSQL, like the next ones: a function in SQL is planned again for every
-- payment of an import, which costs more than all the rest.
create function public.plaid_payment_kind_v1(
  p_primary text,
  p_detailed text,
  p_confidence text,
  p_transaction_code text,
  p_direction text,
  out kind text,
  out decided_by text,
  out is_conflict boolean
)
language plpgsql
immutable
set search_path = ''
as $$
declare
  v_primary text := upper(trim(coalesce(p_primary, '')));
  v_detailed text := upper(trim(coalesce(p_detailed, '')));
  v_code text := lower(trim(coalesce(p_transaction_code, '')));
  v_by_code text;
begin
  kind := case
    when v_primary in ('', 'OTHER') then null
    when v_primary = 'INCOME' then 'income'
    when v_detailed = 'BANK_FEES_INTEREST_CHARGE' then 'interest'
    when v_primary = 'BANK_FEES' then 'fee'
    when v_primary = 'LOAN_DISBURSEMENTS' or v_detailed = 'TRANSFER_IN_CASH_ADVANCES_AND_LOANS' then 'loan'
    when v_detailed in (
      'LOAN_PAYMENTS_CAR_PAYMENT', 'LOAN_PAYMENTS_MORTGAGE_PAYMENT', 'LOAN_PAYMENTS_STUDENT_LOAN_PAYMENT'
    ) then 'instalment'
    when v_detailed = 'LOAN_PAYMENTS_BNPL' then 'pay_later'
    when v_primary = 'LOAN_PAYMENTS' then 'debt'
    when v_detailed = 'TRANSFER_OUT_WITHDRAWAL' then 'cash'
    when v_detailed in (
      'TRANSFER_IN_SAVINGS', 'TRANSFER_OUT_SAVINGS', 'TRANSFER_OUT_CRYPTO',
      'TRANSFER_IN_INVESTMENT_AND_RETIREMENT_FUNDS', 'TRANSFER_OUT_INVESTMENT_AND_RETIREMENT_FUNDS'
    ) then 'savings'
    when v_primary in ('TRANSFER_IN', 'TRANSFER_OUT') then 'transfer'
    else 'purchase'
  end;
  is_conflict := v_code = 'purchase'
    and coalesce(kind in ('income', 'transfer', 'savings', 'debt', 'loan', 'cash'), false)
    and upper(trim(coalesce(p_confidence, ''))) not in ('VERY_HIGH', 'HIGH', 'MEDIUM');

  v_by_code := case
    when v_code in ('atm', 'cash', 'cash advance', 'cashback') then 'cash'
    when v_code in ('bank charge', 'late fee', 'membership fee', 'returned item fee') then 'fee'
    when v_code = 'interest' then 'interest'
    when v_code in ('refund', 'adjustment') and p_direction = 'in' then 'refund'
    when v_code = 'purchase' and (is_conflict or coalesce(kind, 'purchase') = 'purchase') then 'purchase'
    -- Banks send a bill this way too, so a category that names one goes first.
    when v_code = 'transfer' and kind is null then 'transfer'
  end;
  decided_by := case
    when v_by_code is not null then 'transaction_code'
    when kind is not null then 'category'
  end;
  kind := coalesce(v_by_code, kind);
end;
$$;

-- Where a purchase counts that is paid for with borrowed money, so that it does
-- once. Null for an account that is no debt.
--   card      on the account, and paying it back does not. Interest and fees on it
--             count as well;
--   line      the same, for a credit line and purchases paid later. Money can also
--             be paid out of it, and what is paid later is paid back to it;
--   purchase  when it is paid back: the loan bought a home, a car or studies, and
--             no account shows that. Nothing on the account counts;
--   loan      any other loan is like a card. It is a purchase when the bank it is
--             paid from calls that an instalment (own_transfers_v1).
create function public.debt_account_kind_v1(p_account_type text, p_account_subtype text)
returns text
language plpgsql
immutable
set search_path = ''
as $$
declare
  v_subtype text := lower(trim(coalesce(p_account_subtype, '')));
begin
  return case
    when p_account_type = 'credit' then case when v_subtype = 'paypal' then 'line' else 'card' end
    when p_account_type is distinct from 'loan' then null
    -- "home equity" is a credit line, "home equity loan" is not.
    when v_subtype in (
      'line of credit', 'commercial line of credit', 'home equity', 'overdraft', 'buy now pay later'
    ) then 'line'
    when v_subtype in ('mortgage', 'auto', 'student') then 'purchase'
    else 'loan'
  end;
end;
$$;

-- What a payment is, from what its bank says about it and where it happened.
create function public.bank_payment_class_v1(
  p_kind text,
  p_direction text,
  p_account_type text,
  p_debt text,
  p_has_merchant boolean,
  p_has_bank boolean
)
returns text
language plpgsql
immutable
set search_path = ''
as $$
declare
  v_is_out constant boolean := p_direction = 'out';
  -- Money out of a card was spent, out of a credit line it can also be paid out.
  v_is_card constant boolean := coalesce(p_debt = 'card' or (p_debt = 'line' and not v_is_out), false);
begin
  if p_direction = 'none' then return 'unknown'; end if;
  -- Whatever arrives on a loan repays it, also when its bank lists the interest
  -- in the payment as a line of its own.
  if p_debt = 'purchase'
    or (not v_is_out and (p_debt = 'loan' or (p_debt = 'line' and p_kind = 'interest'))) then
    return 'debt_payment';
  end if;

  return case p_kind
    when 'purchase' then case
      -- A bank and no shop: money put aside can look like this.
      when p_has_bank and not p_has_merchant and not v_is_card then 'unknown'
      when v_is_out then 'consumer_spend'
      else 'refund_or_reversal'
    end
    when 'fee' then case when v_is_out then 'bank_fee' else 'refund_or_reversal' end
    when 'interest' then case
      when v_is_out then 'bank_fee'
      when v_is_card then 'refund_or_reversal'
      else 'income'
    end
    when 'income' then case when v_is_out then 'unknown' else 'income' end
    when 'refund' then case when v_is_out then 'unknown' else 'refund_or_reversal' end
    when 'cash' then 'cash_movement'
    when 'debt' then 'debt_payment'
    when 'loan' then case when v_is_out then 'debt_payment' else 'loan_disbursement' end
    when 'savings' then case when v_is_out then 'transfer_out' else 'transfer_in' end
    when 'transfer' then case
      when v_is_out and (v_is_card or p_has_merchant) then 'consumer_spend'
      when v_is_out then 'transfer_out'
      when p_has_merchant then 'refund_or_reversal'
      when v_is_card then 'debt_payment'
      else 'transfer_in'
    end
    else case
      when v_is_out and (v_is_card or p_has_merchant or p_kind in ('instalment', 'pay_later')) then 'consumer_spend'
      when v_is_card and p_has_merchant then 'refund_or_reversal'
      -- An instalment comes back to where it was paid from.
      when p_kind in ('instalment', 'pay_later') and (p_debt = 'card' or p_account_type = 'depository')
        then 'refund_or_reversal'
      -- Money into a card is its payment. Instalments arrive on the account of
      -- their loan every month, so one on an account nobody knows was paid.
      when v_is_card or p_kind in ('instalment', 'pay_later') then 'debt_payment'
      else 'unknown'
    end
  end;
end;
$$;

-- An answer that fits the way the money went: a purchase that comes back is a
-- refund, a transfer goes out or comes in.
create function public.expense_class_for_direction_v1(p_class text, p_direction text)
returns text
language plpgsql
immutable
set search_path = ''
as $$
begin
  return case
    when p_direction = 'in' and p_class in ('consumer_spend', 'bank_fee') then 'refund_or_reversal'
    when p_direction = 'in' and p_class = 'transfer_out' then 'transfer_in'
    when p_direction = 'out' and p_class in ('income', 'refund_or_reversal') then 'consumer_spend'
    when p_direction = 'out' and p_class = 'transfer_in' then 'transfer_out'
    when p_direction = 'out' and p_class = 'loan_disbursement' then 'debt_payment'
    else p_class
  end;
end;
$$;

-- What a category says a payment is, null when it says nothing. These are the
-- keys of the category catalog, the same in every language. A refund stays one
-- in every category (owner decision 2026-12-24). "Debt payments" is also where a
-- home, a car or a purchase paid later is filed, so there it says nothing.
create function public.expense_class_from_category_v1(
  p_category text,
  p_direction text,
  p_kind text,
  p_is_refund boolean
)
returns text
language plpgsql
immutable
set search_path = ''
as $$
declare
  v_category text := lower(trim(coalesce(p_category, '')));
begin
  return case
    when v_category in ('', 'uncategorized') then null
    when v_category = 'transfers' then public.expense_class_for_direction_v1('transfer_out', p_direction)
    when v_category = 'debt payments' then
      case when coalesce(p_kind, '') not in ('instalment', 'pay_later') then 'debt_payment' end
    when v_category in ('fees & charges', 'bank fees') then public.expense_class_for_direction_v1('bank_fee', p_direction)
    when p_direction = 'in' and (v_category = 'refunds' or p_is_refund) then 'refund_or_reversal'
    when p_direction = 'in' then 'income'
    else 'consumer_spend'
  end;
end;
$$;

-- How a payment counts in every total. Nothing else decides this. 'unknown' as
-- the user's own answer means that it is left out.
create function public.expense_counting_v1(
  p_class text,
  p_direction text,
  p_is_answer boolean,
  p_is_final boolean,
  out spending_multiplier smallint,
  out counts_toward_income boolean
)
language plpgsql
immutable
set search_path = ''
as $$
begin
  spending_multiplier := case
    when not p_is_final or (p_class = 'unknown' and p_is_answer) then 0
    when p_class in ('consumer_spend', 'bank_fee') then 1
    when p_class = 'refund_or_reversal' then -1
    when p_class = 'unknown' and p_direction = 'out' then 1
    else 0
  end;
  counts_toward_income := p_is_final
    and (p_class = 'income' or (p_class = 'unknown' and p_direction = 'in' and not p_is_answer));
end;
$$;

-- What the bank says about a stored payment.
create function public.bank_payment_evidence_v1(
  p_row public.expenses,
  out direction text,
  out kind text,
  out decided_by text,
  out is_conflict boolean,
  out account_type text,
  out debt text,
  out has_merchant boolean,
  out bank_class text
)
language plpgsql
stable
set search_path = ''
as $$
declare
  v_details jsonb := public.plaid_classification_details_v1(p_row.raw_provider_payload, p_row.provider_fields);
  v_amount numeric := case when jsonb_typeof(v_details -> 'amount') = 'number' then (v_details ->> 'amount')::numeric end;
  v_account_subtype text;
  v_has_bank boolean;
begin
  -- A bank counts money that leaves the account as positive.
  direction := case
    when v_amount > 0 then 'out'
    when v_amount < 0 then 'in'
    when p_row.amount_cents = 0 then 'none'
    when p_row.type = 'income' then 'in'
    else 'out'
  end;

  select lower(trim(account.type)), account.subtype into account_type, v_account_subtype
  from public.bank_accounts account
  where account.id = coalesce(p_row.bank_account_id, nullif(p_row.provider_fields ->> 'bank_account_id', '')::uuid);
  -- An account that is gone is known by what was stored with the payment. That
  -- is done since 20261229110200. Before, only its wallet remembers it.
  account_type := coalesce(account_type, nullif(p_row.provider_fields ->> 'account_type', ''));
  v_account_subtype := coalesce(v_account_subtype, p_row.provider_fields ->> 'account_subtype');
  if account_type is null then
    select wallet.previous_bank_account ->> 'type', wallet.previous_bank_account ->> 'subtype'
    into account_type, v_account_subtype
    from public.accounts wallet
    where wallet.id = coalesce(nullif(p_row.provider_fields ->> 'account_id', '')::uuid, p_row.account_id);
  end if;
  debt := public.debt_account_kind_v1(account_type, v_account_subtype);

  has_merchant := coalesce(
    v_details @? '$.counterparties[*] ? (@.type == "merchant" || @.type == "marketplace" || @.type == "payment_terminal")'
      or v_details @? '$.counterparty_types[*] ? (@ == "merchant" || @ == "marketplace" || @ == "payment_terminal")',
    false
  );
  v_has_bank := coalesce(
    v_details @? '$.counterparties[*] ? (@.type == "financial_institution")'
      or v_details @? '$.counterparty_types[*] ? (@ == "financial_institution")',
    false
  );

  is_conflict := false;
  if p_row.provider = 'plaid' then
    select said.kind, said.decided_by, said.is_conflict into kind, decided_by, is_conflict
    from public.plaid_payment_kind_v1(
      p_row.provider_pfc_primary, p_row.provider_pfc_detailed, p_row.provider_pfc_confidence,
      p_row.provider_transaction_code, direction
    ) said;
  end if;
  if kind is null and direction = 'in' and coalesce(
    v_details @? '$.counterparties[*] ? (@.type == "income_source")'
      or v_details @? '$.counterparty_types[*] ? (@ == "income_source")',
    false
  ) then
    kind := 'income';
    decided_by := 'category';
  end if;

  bank_class := public.bank_payment_class_v1(
    kind, direction, account_type, debt,
    has_merchant, v_has_bank and decided_by is distinct from 'transaction_code'
  );
end;
$$;

-- A pending payment that the user has confirmed as the payment of a recurring
-- series counts at once.
create function public.bank_payment_counts_while_pending_v1(p_row public.expenses)
returns boolean
language plpgsql
stable
set search_path = ''
as $$
begin
  return p_row.parent_recurring_id is not null and exists (
    select 1
    from public.recurring_occurrences occurrence
    where occurrence.actual_transaction_id = p_row.id
      and occurrence.recurring_id = p_row.parent_recurring_id
      and occurrence.status = 'confirmed'
  );
end;
$$;

-- Decides for every transaction what it is, how it counts and whether the user
-- is asked. classification_version 3 marks a bank payment decided by it.
create or replace function public.set_expense_analytics_classification_v1() returns trigger
    language plpgsql
    set search_path to ''
    as $_$
declare
  v_is_update constant boolean := tg_op = 'UPDATE';
  v_details jsonb;
  v_bank record;
  v_is_gone boolean := false;
  v_is_kept boolean := false;
  v_is_category_edit boolean := false;
  v_by_category text;
  v_source text;
  v_class text;
  v_counts record;
begin
  if new.provider is null then
    -- What people record themselves is spending or income.
    new.provider_pending := false;
    new.analytics_is_final := true;
    new.analytics_direction := case when new.type = 'income' then 'in' else 'out' end;
    if new.classification_source = 'user_override' then
      new.analytics_class := public.expense_class_for_direction_v1(new.analytics_class, new.analytics_direction);
    else
      new.classification_source := 'manual';
      new.analytics_class := case when new.type = 'income' then 'income' else 'consumer_spend' end;
    end if;
    select * into v_counts
    from public.expense_counting_v1(
      new.analytics_class, new.analytics_direction, new.classification_source = 'user_override', true
    );
    new.analytics_spending_multiplier := v_counts.spending_multiplier;
    new.analytics_counts_toward_income := v_counts.counts_toward_income;
    new.classification_review_state := 'not_required';
    new.classification_review_reason := null;
    return new;
  end if;

  v_details := public.plaid_classification_details_v1(new.raw_provider_payload, new.provider_fields);
  if v_details is not null then
    new.provider_pfc_primary := upper(nullif(trim(v_details #>> '{personal_finance_category,primary}'), ''));
    new.provider_pfc_detailed := upper(nullif(trim(v_details #>> '{personal_finance_category,detailed}'), ''));
    new.provider_pfc_confidence := upper(nullif(trim(v_details #>> '{personal_finance_category,confidence_level}'), ''));
    new.provider_pfc_version := lower(coalesce(nullif(trim(v_details #>> '{personal_finance_category,version}'), ''), 'v2'));
    new.provider_transaction_code := lower(nullif(trim(v_details ->> 'transaction_code'), ''));
    new.provider_pending := case
      when jsonb_typeof(v_details -> 'pending') = 'boolean' then (v_details ->> 'pending')::boolean
      else false
    end;
  elsif v_is_update then
    new.provider_pfc_primary := old.provider_pfc_primary;
    new.provider_pfc_detailed := old.provider_pfc_detailed;
    new.provider_pfc_confidence := old.provider_pfc_confidence;
    new.provider_pfc_version := old.provider_pfc_version;
    new.provider_transaction_code := old.provider_transaction_code;
    new.provider_pending := old.provider_pending;
  end if;

  select * into v_bank from public.bank_payment_evidence_v1(new);

  -- A bank that is gone says nothing new: its payments stay what they were.
  -- They also stay booked or pending, because what is kept of its words can be
  -- older, and the balance of their wallet is made of what is booked. Until
  -- 20261226010000 only analytics_is_final told that one was pending.
  v_is_gone := v_is_update
    and old.provider is not null
    and not (
      public.plaid_classification_details_v1(new.raw_provider_payload, null) is not null
      and exists (select 1 from public.bank_accounts account where account.id = new.bank_account_id)
    );
  if v_is_gone then
    new.provider_pending := old.provider_pending or not old.analytics_is_final;
  end if;
  v_is_kept := v_is_gone
    and new.classification_source = old.classification_source
    and old.classification_source not in (
      'user_override', 'user_category', 'payee_answer', 'matched_transfer', 'payee_history', 'ai_category',
      'plaid_possible_transfer'
    );
  if v_is_kept then
    v_bank.bank_class := old.analytics_class;
  end if;

  v_by_category := public.expense_class_from_category_v1(
    new.category, v_bank.direction, v_bank.kind,
    v_bank.bank_class = 'refund_or_reversal' or (v_is_update and old.analytics_class = 'refund_or_reversal')
  );
  -- A new category after an answer decides anew, unless an answer comes with it:
  -- another one, or the same given again (update-expense writes when). A category
  -- that is only renamed changes no overrides.
  v_is_category_edit := v_is_update
    and old.classification_source = 'user_override'
    and new.analytics_class = old.analytics_class
    and new.classification_reviewed_at is not distinct from old.classification_reviewed_at
    and new.category is distinct from old.category
    and new.user_overrides is distinct from old.user_overrides
    and (v_by_category is not null or not new.user_overrides ? 'category');

  if new.classification_source = 'user_override' and not v_is_category_edit then
    v_source := 'user_override';
    v_class := new.analytics_class;
  elsif new.user_overrides ? 'category' and v_by_category is not null then
    v_source := 'user_category';
    v_class := v_by_category;
  elsif new.classification_source = 'payee_answer' then
    v_source := 'payee_answer';
    v_class := new.analytics_class;
  elsif new.provider_fields ->> 'category_source' = 'memory' and v_by_category is not null then
    v_source := 'user_category';
    v_class := v_by_category;
  elsif new.classification_source = 'matched_transfer' then
    v_source := 'matched_transfer';
    v_class := new.analytics_class;
  elsif new.classification_source = 'payee_history' and v_bank.kind is null then
    v_source := 'payee_history';
    v_class := new.analytics_class;
  elsif v_bank.bank_class = 'unknown' and new.provider_fields ->> 'category_source' = 'ai' and v_by_category is not null then
    v_source := 'ai_category';
    v_class := v_by_category;
  else
    v_source := case
      when v_is_kept then old.classification_source
      when v_bank.decided_by = 'transaction_code' then new.provider || '_transaction_code'
      else new.provider || '_pfc_' || coalesce(new.provider_pfc_version, 'v2')
    end;
    v_class := v_bank.bank_class;
  end if;
  v_class := public.expense_class_for_direction_v1(v_class, v_bank.direction);

  new.classification_source := v_source;
  new.analytics_class := v_class;
  new.analytics_direction := v_bank.direction;
  -- Nobody will post what was pending when its bank went away, so the user's
  -- word is enough.
  new.analytics_is_final := not new.provider_pending
    or (v_is_gone and v_source = 'user_override')
    or public.bank_payment_counts_while_pending_v1(new);
  if not v_is_kept then
    new.classification_version := 3;
  end if;

  -- What nobody could explain when its bank went away can be a second copy of a
  -- payment (20261226010100), so it goes on counting as it did.
  if not (v_is_kept and v_class = 'unknown' and new.classification_version < 3) then
    -- A payment the user turned into a series is a plan, not a payment.
    select * into v_counts
    from public.expense_counting_v1(
      v_class, v_bank.direction, v_source in ('user_override', 'payee_answer'),
      new.analytics_is_final and new.is_recurring is not true
    );
    new.analytics_spending_multiplier := v_counts.spending_multiplier;
    new.analytics_counts_toward_income := v_counts.counts_toward_income;
  end if;

  new.classification_review_reason := null;
  if v_source = 'user_override' then
    new.classification_review_state := 'user_override';
  elsif new.classification_review_state = 'provider_restored' and v_class = v_bank.bank_class then
    null;
  elsif v_source in ('user_category', 'payee_answer', 'matched_transfer', 'payee_history', 'ai_category')
    or not new.analytics_is_final
    or new.amount_cents = 0
    or new.is_recurring is true
    or (v_is_kept and new.classification_version < 3) then
    new.classification_review_state := 'not_required';
  elsif v_class = 'unknown' then
    new.classification_review_state := 'needs_review';
    new.classification_review_reason := 'unknown_provider_intent';
  else
    new.classification_review_state := 'not_required';
  end if;

  if v_source = 'user_override' then
    new.user_overrides := coalesce(new.user_overrides, '{}'::jsonb)
      - array['classification_source', 'classification_review_state', 'classification_review_reason']
      || jsonb_build_object('analytics_class', v_class);
    if not v_is_update
      or old.classification_source is distinct from v_source
      or old.analytics_class is distinct from v_class then
      new.classification_reviewed_at := now();
      new.classification_reviewed_by := coalesce(auth.uid(), new.classification_reviewed_by);
    end if;
  else
    new.user_overrides := coalesce(new.user_overrides, '{}'::jsonb)
      - array['analytics_class', 'classification_source', 'classification_review_state', 'classification_review_reason'];
    -- With an answer for the payee: when it was given, if this payment was listed
    -- then, and by whom, if it was given for this one.
    if v_source <> 'payee_answer' then
      new.classification_reviewed_at := null;
      new.classification_reviewed_by := null;
    end if;
  end if;
  return new;
end;
$_$;

-- "update of" follows the columns a statement writes, so it has to name every
-- column the decision reads or fills.
create or replace trigger set_expense_analytics_classification_v1
before insert or update of provider, bank_account_id, raw_provider_payload, provider_fields, amount_cents, type,
  category, user_overrides, is_recurring, parent_recurring_id, provider_pending, provider_pfc_primary,
  provider_pfc_detailed, provider_pfc_confidence, provider_pfc_version, provider_transaction_code, analytics_class,
  analytics_direction, analytics_is_final, analytics_spending_multiplier, analytics_counts_toward_income,
  classification_source, classification_version, classification_review_state, classification_review_reason
on public.expenses for each row execute function public.set_expense_analytics_classification_v1();

drop trigger finalize_posted_user_override_v1 on public.expenses;
drop trigger z_set_expense_classification_review_v1 on public.expenses;
drop trigger zy_apply_correlated_plaid_classification_v1 on public.expenses;
drop trigger zz_persist_expense_classification_override_v1 on public.expenses;
drop function public.finalize_posted_user_override_v1();
drop function public.set_expense_classification_review_v1();
drop function public.apply_correlated_plaid_classification_v1();
drop function public.persist_expense_classification_override_v1();
drop function public.plaid_update_keeps_classification_v1(public.expenses, public.expenses);
drop function public.classify_plaid_transaction_v1(numeric, boolean, text, text, text);

-- Who a bank payment went to or came from, as the bank writes it: the name and
-- the whole text, as the name can be only the app that everybody is paid through.
-- Digits stay: they often are all that tells two people or two policies apart.
create function public.bank_payee_key_v1(p_row public.expenses)
returns text
language plpgsql
immutable
set search_path = ''
as $$
declare
  v_name text := coalesce(nullif(trim(p_row.provider_fields ->> 'merchant'), ''), trim(p_row.merchant), '');
  v_text text := coalesce(nullif(trim(p_row.provider_fields ->> 'raw_text'), ''), trim(p_row.raw_text), '');
begin
  if v_name = '' and v_text = '' then return null; end if;
  return md5(lower(normalize(v_name || E'\n' || v_text, NFKC)));
end;
$$;

-- The day the bank booked a payment, not the day the user changed it to.
create function public.bank_payment_day_v1(p_row public.expenses)
returns date
language plpgsql
stable
set search_path = ''
as $$
begin
  return coalesce(
    nullif(p_row.provider_fields ->> 'posted_date', '')::date,
    nullif(p_row.provider_fields ->> 'date', '')::date,
    p_row.date
  );
end;
$$;

-- What the user said the payments of one payee are. One answer covers those
-- that waited for it and every later one in the same direction and Space. It
-- goes with the payment it was given for, also when the user erases their data
-- or a Space. household_id has no foreign key: that would lock a second busy
-- table here, and an answer for a Space that is gone finds no payment.
create table public.bank_payee_answers (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  household_id uuid,
  direction text not null check (direction in ('in', 'out')),
  payee text not null,
  analytics_class text not null check (analytics_class in (
    'consumer_spend', 'income', 'transfer_in', 'transfer_out', 'debt_payment', 'loan_disbursement',
    'refund_or_reversal', 'bank_fee', 'cash_movement', 'unknown'
  )),
  expense_id uuid not null references public.expenses (id) on delete cascade,
  answered_at timestamptz not null default now()
);
create unique index bank_payee_answers_payee_key
  on public.bank_payee_answers (user_id, direction, payee, coalesce(household_id, '00000000-0000-0000-0000-000000000000'::uuid));
create index bank_payee_answers_expense_idx on public.bank_payee_answers (expense_id);
alter table public.bank_payee_answers enable row level security;
revoke all on table public.bank_payee_answers from public, anon, authenticated;
grant select, insert, update, delete on table public.bank_payee_answers to service_role;

-- The entries of the user that hold a bank payment. 20261229110100 says how they
-- come to it. The table is here because an answer has to know them.
create table public.bank_payment_matches (
  expense_id uuid not null references public.expenses (id) on delete cascade,
  bank_expense_id uuid not null references public.expenses (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  evidence text not null check (evidence in ('payee', 'wallet', 'habit', 'foreign_payee', 'bill', 'user')),
  bank_was_first boolean not null,
  -- The entry before it took the bank's payment in.
  entry jsonb not null,
  matched_at timestamptz not null default now(),
  separated_at timestamptz,
  primary key (expense_id, bank_expense_id)
);
comment on table public.bank_payment_matches is
  'A user''s entry (expense_id) and the bank''s row for the same payment, which is hidden. With separated_at: two payments, unless the user joins them.';
create unique index bank_payment_matches_entry_key
  on public.bank_payment_matches (expense_id) where separated_at is null;
create unique index bank_payment_matches_bank_key
  on public.bank_payment_matches (bank_expense_id) where separated_at is null;
create index bank_payment_matches_bank_idx on public.bank_payment_matches (bank_expense_id);
create index bank_payment_matches_user_idx on public.bank_payment_matches (user_id);
alter table public.bank_payment_matches enable row level security;
revoke all on table public.bank_payment_matches from public, anon, authenticated;
grant select, insert, update, delete on table public.bank_payment_matches to service_role;

-- The user has recorded this bank payment as well: as an entry, or as a bill they
-- have confirmed by hand.
create function public.is_recorded_by_user_v1(p_row public.expenses)
returns boolean
language plpgsql
stable
set search_path = ''
as $$
begin
  return p_row.recurring_confirmation_source is not distinct from 'user' or exists (
    select 1 from public.bank_payment_matches held where held.expense_id = p_row.id and held.separated_at is null
  );
end;
$$;

-- What a stored payment can be in a transfer between the user's own accounts.
-- side: 'named' (the bank or the user calls it money moved), 'answered' (the bank
-- does, but the user has said that this payee's payments count), 'open' (nobody
-- says what it is), 'unsure' (the bank guesses something else), else null. partner
-- is set where the bank says that a debt is paid, and which: a 'loan' (for a home,
-- a car or studies), what a 'lender' has paid for, or any 'debt'.
create function public.bank_transfer_side_v1(
  p_row public.expenses,
  out side text,
  out partner text,
  out direction text,
  out kind text,
  out account_type text,
  out debt text,
  out is_free boolean
)
language plpgsql
stable
set search_path = ''
as $$
declare
  v_bank record;
  v_is_answered boolean;
begin
  select * into v_bank from public.bank_payment_evidence_v1(p_row);
  direction := v_bank.direction;
  kind := v_bank.kind;
  account_type := v_bank.account_type;
  debt := v_bank.debt;
  -- An answer for a payee was not given for the payments that came after it. When
  -- the bank of another account says that it has received one, it was only moved.
  v_is_answered := case p_row.classification_source
    when 'payee_answer' then p_row.classification_reviewed_at is null
      and p_row.analytics_class in ('consumer_spend', 'bank_fee', 'refund_or_reversal', 'income')
    when 'matched_transfer' then exists (
      select 1
      from public.bank_payee_answers answer
      where answer.user_id = p_row.user_id
        and answer.household_id is not distinct from p_row.household_id
        and answer.direction = p_row.analytics_direction
        and answer.payee = public.bank_payee_key_v1(p_row)
        and answer.analytics_class in ('consumer_spend', 'bank_fee', 'refund_or_reversal', 'income')
        and answer.answered_at < coalesce((
          select bank.inserted_at
          from public.bank_payment_matches held
          join public.expenses bank on bank.id = held.bank_expense_id
          where held.expense_id = p_row.id and held.separated_at is null
        ), p_row.inserted_at)
    )
    else false
  end;
  is_free := (p_row.classification_source not in ('user_override', 'user_category', 'payee_answer') or v_is_answered)
    and p_row.classification_review_state <> 'provider_restored';

  -- An answer that leaves a payment out of the totals does not say what it was,
  -- so the bank still does. Without this the other side would become income. And
  -- one that counts an instalment says the same as the bank.
  if not is_free
    and not (p_row.analytics_class = 'unknown' and p_row.classification_source in ('user_override', 'payee_answer'))
    and not (p_row.analytics_class = 'consumer_spend' and coalesce(kind in ('instalment', 'pay_later'), false)) then
    -- Money put aside counts when the user files it under savings, and it still
    -- arrived in the other account. Any other answer says it was no transfer.
    side := case
      when p_row.analytics_class in ('transfer_in', 'transfer_out', 'debt_payment', 'loan_disbursement')
        or (lower(trim(p_row.category)) in ('savings', 'investments')
          and v_bank.bank_class in ('transfer_in', 'transfer_out')) then 'named'
    end;
    return;
  end if;

  side := case
    when account_type = 'loan' and direction = 'in' and v_bank.bank_class = 'debt_payment' then 'named'
    -- Interest and purchases stay on the loan, everything else was paid out.
    when account_type = 'loan' and kind in ('purchase', 'fee', 'interest') then null
    -- What leaves a card was bought with it, so an equal repayment does not undo
    -- it, unless the bank calls it money moved: to another card, or paid out. A
    -- card can pay an instalment too.
    when account_type = 'credit' and direction = 'out' and v_bank.bank_class = 'consumer_spend'
      and coalesce(kind not in ('instalment', 'pay_later') and (kind <> 'transfer' or v_bank.has_merchant), true) then null
    when v_bank.is_conflict then 'open'
    when p_row.classification_source = 'payee_history' then case
      when p_row.analytics_class in ('transfer_in', 'transfer_out', 'debt_payment', 'loan_disbursement', 'cash_movement')
        then 'named'
      else 'unsure'
    end
    when v_bank.decided_by = 'transaction_code' and kind <> 'transfer' then null
    when v_bank.bank_class in ('transfer_in', 'transfer_out', 'debt_payment', 'loan_disbursement', 'cash_movement') then 'named'
    when kind in ('instalment', 'pay_later') then case when direction = 'out' then 'named' end
    -- With a shop, it is one only when the other side says so.
    when kind = 'transfer' then case when v_bank.has_merchant then 'unsure' else 'named' end
    when v_bank.has_merchant then null
    when v_bank.bank_class = 'unknown' or p_row.provider_transaction_code = 'transfer' then 'open'
    when coalesce(p_row.provider_pfc_confidence, '') not in ('HIGH', 'VERY_HIGH')
      -- "Some other income" is what a bank calls money it cannot place.
      or p_row.provider_pfc_detailed in ('INCOME_OTHER', 'INCOME_OTHER_INCOME') then 'unsure'
  end;
  if v_is_answered then
    side := case side when 'named' then 'answered' when 'open' then 'unsure' else side end;
  end if;
  if direction = 'out' then
    partner := case kind when 'instalment' then 'loan' when 'pay_later' then 'lender' when 'debt' then 'debt' end;
  end if;
end;
$$;

-- What a payee's other payments say about those the bank does not explain, or
-- gives no category (step 2 of settle_bank_transactions_v1). Known transfers are
-- among them, because that is what can have made them one.
-- Without nested loops, like the next one: after a first sync nothing tells the
-- planner how many payments there are, and it would compare each with each. So
-- everything is read by user. Both only read, because the setting would hold for
-- triggers as well.
create function public.explained_by_payee_v1(p_user_id uuid, p_expense_ids uuid[])
returns table (expense_id uuid, is_open boolean, has_no_category boolean, category text, analytics_class text)
language plpgsql
stable
set search_path = ''
set enable_nestloop = off
as $$
#variable_conflict use_column
begin
  return query
  with silent as materialized (
    select e.id, e.household_id, e.analytics_direction as direction, e.amount_cents, upper(e.currency) as currency,
      public.bank_payee_key_v1(e) as payee, bank.bank_class,
      -- Its code can say what it is, and still leave the category open.
      bank.kind is null as is_open,
      bank.kind is null and bank.account_type = 'credit' and bank.bank_class = 'debt_payment' as is_card_credit,
      said_so.has_no_category
    from public.expenses e
    cross join lateral public.bank_payment_evidence_v1(e) bank
    cross join lateral (
      select lower(trim(coalesce(e.category, ''))) in ('', 'uncategorized', 'other') as has_no_category
    ) said_so
    where e.user_id = p_user_id
      and e.provider is not null
      and e.bank_account_id is not null
      and e.deleted_at is null
      and e.is_recurring is not true
      and e.analytics_direction <> 'none'
      and coalesce(e.provider_pfc_primary, 'OTHER') = 'OTHER'
      and (p_expense_ids is null or e.id = any(p_expense_ids) or e.classification_review_state = 'needs_review'
        or e.classification_source = 'matched_transfer')
      and e.classification_source not in ('user_override', 'user_category', 'payee_answer', 'ai_category')
      and e.classification_review_state <> 'provider_restored'
      and not e.user_overrides ? 'category'
      and (bank.kind is null or said_so.has_no_category)
  ), keyed as materialized (
    select e as payment, public.bank_payee_key_v1(e) as payee
    from public.expenses e
    where e.user_id = p_user_id
      and e.provider is not null
      and e.deleted_at is null
      and e.is_recurring is not true
      and exists (select 1 from silent)
  ), history as materialized (
    select keyed.payee, (keyed.payment).household_id, (keyed.payment).analytics_direction as direction,
      (keyed.payment).amount_cents, upper((keyed.payment).currency) as currency, (keyed.payment).date,
      bank.account_type = 'credit' as is_on_card,
      -- What AI found and the user has corrected says nothing about the next one.
      coalesce((keyed.payment).provider_pfc_primary, 'OTHER') <> 'OTHER' or (
        coalesce((keyed.payment).provider_fields ->> 'category_source' = 'ai', false)
        and not (keyed.payment).user_overrides ? 'category'
      ) as is_named,
      case
        when (keyed.payment).classification_source = 'ai_category' then (keyed.payment).analytics_class
        else bank.bank_class
      end as analytics_class,
      nullif(nullif(nullif((keyed.payment).provider_fields ->> 'category', ''), 'uncategorized'), 'other') as category
    from keyed
    join (select distinct silent.household_id, silent.payee from silent) asked
      on asked.payee = keyed.payee and asked.household_id is not distinct from (keyed.payment).household_id
    cross join lateral public.bank_payment_evidence_v1(keyed.payment) bank
  ), verdicts as (
    select * from (
      select history.household_id, history.payee, history.direction, history.analytics_class,
        count(*) as said, sum(count(*)) over (partition by history.household_id, history.payee, history.direction) as named,
        (array_agg(history.category order by history.date desc, history.category)
          filter (where history.category is not null))[1] as category
      from history
      where history.is_named and history.analytics_class <> 'unknown'
      group by history.household_id, history.payee, history.direction, history.analytics_class
    ) counted
    where counted.said * 10 >= counted.named * 9
      and (counted.said >= 3 or counted.analytics_class in ('consumer_spend', 'bank_fee', 'income'))
  ), found as (
    select silent.id, silent.is_open, silent.has_no_category, same.category, same.analytics_class
    from silent
    join verdicts same
      on same.payee = silent.payee
      and same.household_id is not distinct from silent.household_id
      and same.direction = silent.direction
    where (silent.is_open and silent.bank_class = 'unknown') or silent.is_card_credit or silent.bank_class = same.analytics_class
    union all
    select silent.id, silent.is_open, silent.has_no_category, shop.category, 'refund_or_reversal'
    from silent
    left join verdicts shop
      on shop.payee = silent.payee
      and shop.household_id is not distinct from silent.household_id
      and shop.direction = 'out'
      and shop.analytics_class = 'consumer_spend'
    where silent.direction = 'in'
      and ((silent.is_open and silent.bank_class = 'unknown') or silent.is_card_credit
        or silent.bank_class = 'refund_or_reversal')
      and not exists (
        select 1 from verdicts same
        where same.payee = silent.payee
          and same.household_id is not distinct from silent.household_id
          and same.direction = 'in'
      )
      and (shop.payee is not null or (silent.is_card_credit and exists (
        -- Bought with a card there, for no less: money back, not a repayment.
        select 1
        from history bought
        where bought.payee = silent.payee
          and bought.household_id is not distinct from silent.household_id
          and bought.is_on_card
          and bought.direction = 'out'
          and bought.currency = silent.currency
          and bought.amount_cents >= silent.amount_cents
      )))
  )
  select found.id, found.is_open, found.has_no_category, found.category, found.analytics_class
  from found;
end;
$$;

-- Money moved between two accounts: the same amount left one and reached
-- the other, and the less the two sides say, the closer they have to be.
-- Every payment has one partner at most: first where both sides are named,
-- then where nobody says what the other one is, then where the bank only
-- guesses. Two payments that nobody explains are one transfer only when no
-- other fits either of them. A payment the user deleted, or whose account they
-- left out, still happened, and so did one at a bank that is gone. What a lender
-- received can take a week to be listed, and be listed in parts.
-- A loan that is paid with instalments, by the word of the bank they come from,
-- charges nothing of its own: it is all in them. So each of its payments counts.
-- p_moved are payments the bank does not explain, but calls money moved whenever
-- else it was this payee. Returns each payment the user has not decided about,
-- with what it is.
create function public.own_transfers_v1(p_user_id uuid, p_expense_ids uuid[], p_moved uuid[])
returns table (expense_id uuid, analytics_class text)
language plpgsql
stable
set search_path = ''
set enable_nestloop = off
as $$
#variable_conflict use_column
declare
  v_pair record;
  v_taken uuid[] := '{}';
  v_instalment_loans text[] := '{}';
begin
  for v_pair in
    with payments as materialized (
      select e.id, e.type, loan.id as loan_id,
        coalesce((e.provider_fields ->> 'amount_cents')::bigint, abs(e.amount_cents)) as cents,
        upper(coalesce(e.provider_fields ->> 'currency', e.currency, '')) as currency,
        p_expense_ids is null
          or e.id = any(p_expense_ids)
          or e.classification_review_state = 'needs_review'
          or e.classification_source in ('matched_transfer', 'plaid_possible_transfer')
          -- What it receives says how the rest of a loan counts.
          or loan.id is not null as is_looked_at
      from public.expenses e
      left join public.bank_accounts loan
        on loan.user_id = p_user_id and loan.id = e.bank_account_id and lower(trim(loan.type)) = 'loan'
      where e.user_id = p_user_id
        and e.provider is not null
        and e.is_recurring is not true
        and e.provider_pending is not true
        and (e.deleted_at is null or e.deleted_reason in ('user_deleted', 'bank_account_inactive'))
        -- A second copy that 20261229110400 has left is no payment.
        and not (e.bank_account_id is null and e.analytics_class = 'unknown' and e.classification_version < 3)
    ), amounts as materialized (
      select array[payments.id] as ids, payments.cents, payments.currency, payments.type = 'income' as is_in,
        payments.is_looked_at
      from payments
      where payments.cents <> 0
      union all
      -- Principal, interest and tax of one payment, or what paid for two purchases
      select array_agg(e.id order by e.id), sum(payments.cents)::bigint, payments.currency, true, true
      from payments
      join public.expenses e on e.user_id = p_user_id and e.id = payments.id
      cross join lateral public.bank_transfer_side_v1(e) part
      where payments.loan_id is not null
        and payments.type = 'income'
        and part.side = 'named'
      group by payments.loan_id, payments.currency, public.bank_payment_day_v1(e)
      having count(*) > 1
    ), sums as (
      select cents, currency
      from amounts
      group by cents, currency
      having bool_or(is_looked_at) and bool_or(is_in) and bool_or(not is_in)
    ), sides as materialized (
      select amounts.ids, amounts.cents, amounts.currency, e.household_id,
        public.bank_payment_day_v1(e) as day,
        coalesce(e.bank_account_id::text, e.provider_fields ->> 'bank_account_id', '') as account,
        -- What a bank that is gone has sent changes only when everything is
        -- decided again.
        e.deleted_at is null and (e.bank_account_id is not null or p_expense_ids is null) as is_live,
        case when evidence.side = 'open' and e.id = any(p_moved) then 'named' else evidence.side end as side,
        evidence.partner, evidence.direction, evidence.account_type, evidence.debt, evidence.is_free
      from sums
      join amounts on amounts.cents = sums.cents and amounts.currency = sums.currency
      join public.expenses e on e.user_id = p_user_id and e.id = amounts.ids[1]
      cross join lateral public.bank_transfer_side_v1(e) evidence
      where evidence.side is not null
    ), pairs as (
      select paid.ids[1] as out_id, received.ids as in_ids,
        paid.partner, paid.debt as out_debt, received.debt as in_debt, received.account as in_account,
        paid.is_live and paid.is_free as out_is_free, received.is_live and received.is_free as in_is_free,
        paid.is_live and received.is_live as are_live,
        paid.household_id is not distinct from received.household_id as is_same_space,
        abs(paid.day - received.day) as days,
        case
          when paid.side in ('named', 'answered') and received.side in ('named', 'answered') then 1
          when 'named' in (paid.side, received.side) and 'open' in (paid.side, received.side) then 2
          when 'named' in (paid.side, received.side) then 3
          when paid.side = 'open' and received.side = 'open' then 4
        end as rank
      from sides paid
      join sides received
        on received.cents = paid.cents
        and received.currency = paid.currency
        and received.account <> paid.account
      where paid.direction = 'out'
        and received.direction = 'in'
        and (paid.is_live or received.is_live)
        and case paid.partner
          when 'loan' then received.account_type = 'loan'
          when 'lender' then received.debt <> 'card'
          when 'debt' then received.debt is not null
          else true
        end
    ), near as (
      select *,
        count(*) over (partition by rank, out_id) as out_choices,
        count(*) over (partition by rank, in_ids) as in_choices,
        bool_or(in_debt = 'loan' and partner in ('loan', 'lender')) over (partition by in_account) as is_in_instalments
      from pairs
      where days <= (case when partner is null then array[5, 3, 1, 1] else array[10, 3, 1, 1] end)[rank]
    )
    select * from near
    where rank < 4 or (out_choices = 1 and in_choices = 1)
    order by rank, cardinality(in_ids), are_live desc, days, is_same_space desc, out_id, in_ids
  loop
    continue when v_pair.out_id = any(v_taken) or v_pair.in_ids && v_taken;
    v_taken := v_taken || v_pair.out_id || v_pair.in_ids;
    if v_pair.is_in_instalments then
      v_instalment_loans := v_instalment_loans || v_pair.in_account;
    end if;
    if v_pair.out_is_free then
      expense_id := v_pair.out_id;
      analytics_class := case
        when v_pair.in_debt is null then 'transfer_out'
        when v_pair.in_debt = 'purchase' or v_pair.is_in_instalments then 'consumer_spend'
        else 'debt_payment'
      end;
      return next;
    end if;
    if v_pair.in_is_free then
      analytics_class := case
        when v_pair.in_debt is not null then 'debt_payment'
        when v_pair.out_debt is not null then 'loan_disbursement'
        else 'transfer_in'
      end;
      foreach expense_id in array v_pair.in_ids loop
        return next;
      end loop;
    end if;
  end loop;

  if v_instalment_loans = '{}' then return; end if;
  return query
  select e.id, 'debt_payment'::text
  from public.expenses e
  where e.user_id = p_user_id
    and coalesce(e.bank_account_id::text, e.provider_fields ->> 'bank_account_id') = any(v_instalment_loans)
    and (e.bank_account_id is not null or p_expense_ids is null)
    and e.analytics_direction = 'out'
    and e.id <> all(v_taken)
    and e.deleted_at is null
    and e.is_recurring is not true
    and e.classification_source not in ('user_override', 'user_category', 'payee_answer')
    and e.classification_review_state <> 'provider_restored';
end;
$$;

-- What the user has said about the payees of these payments. An answer holds for
-- what was listed with it, for what still waits for one, and for every payment
-- that comes after it. What was listed keeps it until the user says something
-- else, whatever the bank changes; the rest has it as long as it has the name.
-- What the bank had named before stays as it is, because the same text can stand
-- for many things ("Online transfer"), and so does a transfer whose other half is
-- known. p_are_news: the bank has just sent these payments, or brought them back,
-- so their names can be new.
create function public.apply_payee_answers_v1(p_user_id uuid, p_expense_ids uuid[], p_are_news boolean default false)
returns void
language plpgsql
set search_path = ''
as $$
begin
  if p_are_news then
    -- A bank can give a payment another name, for one when it posts what was
    -- pending. The next ones will change like it, so the answer that was given for
    -- this payment holds for the new name, too, unless a later one says otherwise
    -- about that name or this payment. An entry that holds the payment can be
    -- something else: that says nothing about the next ones.
    insert into public.bank_payee_answers as answer
      (user_id, household_id, direction, payee, analytics_class, expense_id, answered_at)
    select distinct on (given.household_id, given.direction, named.payee)
      p_user_id, given.household_id, given.direction, named.payee, given.analytics_class, given.expense_id,
      given.answered_at
    from public.bank_payee_answers given
    join public.expenses answered on answered.id = given.expense_id
    left join public.bank_payment_matches held
      on held.bank_expense_id = given.expense_id and held.separated_at is null
    join public.expenses e
      on e.id = coalesce(held.expense_id, given.expense_id) and e.analytics_direction = given.direction
    cross join lateral (select public.bank_payee_key_v1(e) as payee) named
    where given.user_id = p_user_id
      and e.id = any(p_expense_ids)
      and e.provider is not null
      and (e.classification_source <> 'payee_answer' or e.analytics_class = given.analytics_class)
      and (answered.classification_source not in ('user_override', 'user_category')
        or answered.analytics_class = given.analytics_class)
      and named.payee is not null
    order by given.household_id, given.direction, named.payee, given.answered_at desc
    on conflict (user_id, direction, payee, coalesce(household_id, '00000000-0000-0000-0000-000000000000'::uuid))
    do update set analytics_class = excluded.analytics_class, expense_id = excluded.expense_id,
      answered_at = excluded.answered_at
    where answer.answered_at < excluded.answered_at;

    -- A payment that was not listed takes what is said about the name it has now.
    -- Only one that the user has moved to another Space keeps what was said here.
    with named as materialized (
      select e.id, public.bank_payee_key_v1(e) as payee
      from public.expenses e
      where e.user_id = p_user_id and e.id = any(p_expense_ids)
        and e.classification_source = 'payee_answer' and e.classification_reviewed_at is null
    )
    update public.expenses e
    set classification_source = 'bank', updated_at = now()
    from named
    where e.id = named.id
      and e.classification_source = 'payee_answer'
      and e.classification_reviewed_at is null
      and not e.user_overrides ? 'household_id'
      and not exists (
        select 1
        from public.bank_payee_answers answer
        where answer.user_id = p_user_id
          and answer.household_id is not distinct from e.household_id
          and answer.direction = e.analytics_direction
          and answer.analytics_class = e.analytics_class
          and answer.payee = named.payee
      );
  end if;

  if exists (select 1 from public.bank_payee_answers answer where answer.user_id = p_user_id) then
    update public.expenses e
    set analytics_class = answer.analytics_class, classification_source = 'payee_answer', updated_at = now()
    from public.bank_payee_answers answer
    where e.user_id = p_user_id
      and e.id = any(p_expense_ids)
      and e.provider is not null
      -- What is hidden because its account is not shared can come back.
      and (e.deleted_at is null or e.deleted_reason = 'bank_account_inactive')
      and e.is_recurring is not true
      and e.classification_source not in ('user_override', 'payee_answer', 'matched_transfer')
      and e.classification_review_state <> 'provider_restored'
      and not e.user_overrides ? 'category'
      -- A second copy that 20261229110400 has left is no payment.
      and not (e.bank_account_id is null and e.analytics_class = 'unknown' and e.classification_version < 3)
      and answer.user_id = p_user_id
      and answer.household_id is not distinct from e.household_id
      and answer.direction = e.analytics_direction
      and answer.payee = public.bank_payee_key_v1(e)
      -- Leaving a payee out says nothing about what the user has recorded as well,
      -- whichever came first (20261229110100).
      and (answer.analytics_class <> 'unknown' or not public.is_recorded_by_user_v1(e));
  end if;
end;
$$;

-- Settles what the user's payments say about each other: what the bank has said
-- about the same payee, and money moved between two of their accounts, also when
-- these belong to different banks or Spaces. p_expense_ids are the payments to
-- look at, null means all. A row is written only when its decision changes.
-- Payments the user decided about are read but never changed.
create function public.settle_bank_transactions_v1(p_user_id uuid, p_expense_ids uuid[] default null)
returns void
language plpgsql
set search_path = ''
as $$
declare
  v_moved uuid[];
  v_ids uuid[];
  v_classes text[];
begin
  -- The two sides of a transfer can arrive in two syncs at the same time.
  perform pg_advisory_xact_lock(hashtextextended('bank_payments:' || p_user_id::text, 0));

  -- 1. An answer that is there since: another payment has got this name, or this
  -- one was moved to another Space.
  perform public.apply_payee_answers_v1(p_user_id, array(
    select e.id
    from public.expenses e
    where e.user_id = p_user_id and e.provider is not null and e.classification_review_state = 'needs_review'
  ));

  -- 2. Banks name a payee in one payment and say nothing in the next. What they
  -- (or AI) say about it nine times out of ten holds for the silent ones too, and
  -- money back from a shop is a refund. That money only moved has to be said
  -- three times, because such money counts as nothing. This update and the next
  -- two check the row itself again: the user may answer meanwhile.
  with found as materialized (
    select * from public.explained_by_payee_v1(p_user_id, p_expense_ids)
  ), explained as (
    update public.expenses e
    set analytics_class = case when found.is_open then found.analytics_class else e.analytics_class end,
      classification_source = case when found.is_open then 'payee_history' else e.classification_source end,
      category = case when found.has_no_category then coalesce(found.category, e.category) else e.category end,
      provider_fields = case
        when found.has_no_category and found.category is not null
          then e.provider_fields || jsonb_build_object('category', found.category, 'category_source', 'payee')
        else e.provider_fields
      end,
      updated_at = now()
    from found
    where e.id = found.expense_id
      and e.classification_source not in ('user_override', 'user_category', 'payee_answer', 'matched_transfer')
      and not e.user_overrides ? 'category'
      and ((found.is_open and (e.classification_source <> 'payee_history' or e.analytics_class <> found.analytics_class))
        or (found.has_no_category and found.category is not null))
  )
  select coalesce(array_agg(found.expense_id), '{}') into v_moved
  from found
  where found.is_open
    and found.analytics_class in ('transfer_in', 'transfer_out', 'debt_payment', 'loan_disbursement', 'cash_movement');

  -- 3. Money moved between two accounts
  select coalesce(array_agg(side.expense_id), '{}'), coalesce(array_agg(side.analytics_class), '{}')
  into v_ids, v_classes
  from public.own_transfers_v1(p_user_id, p_expense_ids, v_moved) side;

  update public.expenses e
  set analytics_class = matched.analytics_class, classification_source = 'matched_transfer', updated_at = now()
  from unnest(v_ids, v_classes) matched(id, analytics_class)
  where e.id = matched.id
    and e.user_id = p_user_id
    and e.deleted_at is null
    -- In one condition, so that only what changes is checked, not every payment
    and case when e.classification_source <> 'matched_transfer' or e.analytics_class <> matched.analytics_class
      then (public.bank_transfer_side_v1(e)).is_free
    end;

  -- What has lost its partner goes back to the bank's word, or the user's.
  with freed as (
    update public.expenses e
    set classification_source = 'bank', updated_at = now()
    where e.user_id = p_user_id
      and e.provider is not null
      and e.bank_account_id is not null
      and e.deleted_at is null
      and e.classification_source in ('matched_transfer', 'plaid_possible_transfer')
      and e.id <> all(v_ids)
    returning e.id
  )
  select array_agg(freed.id) into v_ids from freed;
  perform public.apply_payee_answers_v1(p_user_id, v_ids);
end;
$$;

-- After the user has changed what payments are, or has taken that back, the other
-- side of a transfer follows at once. While a sync runs, that does it.
create function public.settle_edited_payments_v1(p_expense_ids uuid[])
returns void
language plpgsql
set search_path = ''
as $$
declare
  v_user_id uuid;
begin
  for v_user_id in
    select distinct e.user_id
    from public.expenses e
    where e.id = any(p_expense_ids) and e.provider is not null and e.user_id is not null
  loop
    perform public.apply_payee_answers_v1(v_user_id, p_expense_ids);
    if pg_try_advisory_xact_lock(hashtextextended('bank_payments:' || v_user_id::text, 0)) then
      perform public.settle_bank_transactions_v1(v_user_id, p_expense_ids);
    end if;
  end loop;
end;
$$;

-- The user says what one payment is. 'provider' takes that back.
create or replace function public.set_transaction_analytics_override_v1(p_user_id uuid, p_expense_id uuid, p_analytics_class text) returns jsonb
    language plpgsql security definer
    set search_path to ''
    as $$
declare
  v_class text := lower(trim(coalesce(p_analytics_class, '')));
  v_updated public.expenses%rowtype;
begin
  if auth.uid() is null or auth.uid() <> p_user_id then
    raise exception 'Unauthorized transaction classification override' using errcode = '42501';
  end if;
  if v_class not in (
    'consumer_spend', 'income', 'transfer_in', 'transfer_out', 'debt_payment', 'loan_disbursement',
    'refund_or_reversal', 'bank_fee', 'cash_movement', 'unknown', 'provider'
  ) then
    raise exception 'Invalid transaction analytics class' using errcode = '22023';
  end if;

  -- The trigger fits the answer to the direction and works out how it counts.
  update public.expenses e
  set analytics_class = case when v_class = 'provider' then e.analytics_class else v_class end,
    classification_source = case
      when v_class <> 'provider' then 'user_override'
      when e.provider is null then 'manual'
      else 'bank'
    end,
    classification_review_state = 'not_required',
    -- Also when it is the same as before (release_bank_payment_v1)
    classification_reviewed_at = now(),
    updated_at = now()
  where e.id = p_expense_id
    and e.user_id = p_user_id
    and e.deleted_at is null
    and (e.household_id is null or public.is_member_of_household(e.household_id, p_user_id))
  returning * into v_updated;
  if v_updated.id is null then
    raise exception 'Transaction not found' using errcode = 'P0002';
  end if;

  perform public.settle_edited_payments_v1(array[p_expense_id]);
  select * into v_updated from public.expenses where id = p_expense_id;

  return jsonb_build_object(
    'id', v_updated.id,
    'analytics_class', v_updated.analytics_class,
    'analytics_spending_multiplier', v_updated.analytics_spending_multiplier,
    'analytics_counts_toward_income', v_updated.analytics_counts_toward_income,
    'classification_source', v_updated.classification_source,
    'classification_review_state', v_updated.classification_review_state
  );
end;
$$;

-- The user says what the payments of a payee are: this one, the ones that were
-- listed with it, and every later one. Given again, the answer replaces the one
-- before it. 'provider' takes it back, under every name it has got
-- (apply_payee_answers_v1). 'unknown' leaves them out of the totals, but not what
-- the user has recorded as well (20261229110100): that only goes when it is the
-- one the answer was given for, and then for good.
create or replace function public.set_transaction_analytics_override_group_v1(p_user_id uuid, p_expense_id uuid, p_analytics_class text) returns jsonb
    language plpgsql security definer
    set search_path to ''
    as $$
declare
  v_class text := lower(trim(coalesce(p_analytics_class, '')));
  v_seed public.expenses%rowtype;
  v_payee text;
  v_payees text[];
  v_recorded uuid[] := '{}';
  v_updated_ids uuid[];
begin
  if auth.uid() is null or auth.uid() <> p_user_id then
    raise exception 'Unauthorized grouped transaction classification override'
      using errcode = '42501';
  end if;
  if v_class not in (
    'consumer_spend', 'income', 'transfer_in', 'transfer_out', 'debt_payment', 'loan_disbursement',
    'refund_or_reversal', 'bank_fee', 'cash_movement', 'unknown', 'provider'
  ) then
    raise exception 'Invalid transaction analytics class' using errcode = '22023';
  end if;

  -- A sync that is running can be giving it another name.
  perform pg_advisory_xact_lock(hashtextextended('bank_payments:' || p_user_id::text, 0));
  select * into v_seed
  from public.expenses
  where id = p_expense_id and user_id = p_user_id and provider is not null;
  if v_seed.deleted_reason = 'bank_payment_matched' then
    -- It was still listed when an entry of the user took it in (20261229110100).
    select entry.* into v_seed
    from public.bank_payment_matches held
    join public.expenses entry on entry.id = held.expense_id
    where held.bank_expense_id = p_expense_id and held.separated_at is null;
  end if;
  if v_seed.id is null or v_seed.deleted_at is not null
    or not (v_seed.household_id is null or public.is_member_of_household(v_seed.household_id, p_user_id)) then
    raise exception 'Transaction not found' using errcode = 'P0002';
  end if;

  v_payee := public.bank_payee_key_v1(v_seed);
  if v_payee is null or v_seed.analytics_direction = 'none' then
    if v_class = 'unknown' and v_seed.id <> p_expense_id then
      return jsonb_build_object('updated_count', 0, 'updated_ids', '[]'::jsonb);
    end if;
    perform public.set_transaction_analytics_override_v1(p_user_id, v_seed.id, v_class);
    return jsonb_build_object('updated_count', 1, 'updated_ids', jsonb_build_array(v_seed.id));
  end if;
  -- With the names under which this payment was answered before. What is taken back
  -- can have been said for another one, under the names of that.
  v_payees := array(
    select v_payee
    union
    select named.payee
    from public.bank_payee_answers answer
    left join public.bank_payment_matches held
      on held.bank_expense_id = answer.expense_id and held.separated_at is null
    join public.expenses e on e.id = coalesce(held.expense_id, answer.expense_id)
    join public.bank_payee_answers named
      on named.expense_id = answer.expense_id
      and named.household_id is not distinct from answer.household_id
      and named.direction = answer.direction
    where answer.user_id = p_user_id
      and answer.household_id is not distinct from v_seed.household_id
      and answer.direction = v_seed.analytics_direction
      and (e.id = v_seed.id or (v_class = 'provider' and v_payee in (answer.payee, public.bank_payee_key_v1(e))))
  );
  if v_class <> 'provider' then
    v_class := public.expense_class_for_direction_v1(v_class, v_seed.analytics_direction);
  end if;
  if v_class = 'unknown' then
    v_recorded := array(
      select e.id
      from public.expenses e
      where e.user_id = p_user_id and e.provider is not null and public.is_recorded_by_user_v1(e)
    );
  end if;

  with updated as (
    update public.expenses e
    set analytics_class = case
        when v_class = 'provider' or (e.id = any(v_recorded) and e.id <> p_expense_id) then e.analytics_class
        else v_class
      end,
      classification_source = case
        when v_class = 'provider' or (e.id = any(v_recorded) and e.id <> p_expense_id) then 'bank'
        -- Its category would decide otherwise, and the user has answered for it. And
        -- what they have recorded is left out by an answer of its own alone.
        when e.id = v_seed.id and (e.user_overrides ? 'category' or e.id = any(v_recorded)) then 'user_override'
        else 'payee_answer'
      end,
      classification_review_state = 'not_required',
      -- What is pending or hidden was not listed.
      classification_reviewed_at = case
        when e.id = v_seed.id or (not e.provider_pending and e.deleted_at is null) then now()
        when e.classification_source = 'payee_answer' and e.analytics_class = v_class then e.classification_reviewed_at
      end,
      classification_reviewed_by = case
        when e.id = v_seed.id then p_user_id
        when e.classification_source = 'payee_answer' and e.analytics_class = v_class then e.classification_reviewed_by
      end,
      updated_at = now()
    where e.user_id = p_user_id
      and e.provider is not null
      and (e.deleted_at is null or e.deleted_reason = 'bank_account_inactive'
        -- What an entry holds has an answer of its own, for when they are taken apart.
        or (e.deleted_reason = 'bank_payment_matched' and e.classification_source = 'payee_answer'))
      and e.is_recurring is not true
      and e.household_id is not distinct from v_seed.household_id
      and e.analytics_direction = v_seed.analytics_direction
      and (
        e.id = v_seed.id
        or (e.classification_source = 'payee_answer' and public.bank_payee_key_v1(e) = any(v_payees))
        or (v_class <> 'provider'
          and e.classification_source not in ('user_override', 'user_category', 'payee_answer', 'matched_transfer')
          and (e.classification_review_state = 'needs_review' or e.analytics_class = v_seed.analytics_class)
          -- A second copy that 20261229110400 has left is no payment.
          and not (e.bank_account_id is null and e.analytics_class = 'unknown' and e.classification_version < 3)
          and public.bank_payee_key_v1(e) = v_payee)
      )
      -- What the user has recorded only loses an answer that is replaced.
      and (e.id = p_expense_id or e.id <> all(v_recorded) or e.classification_source = 'payee_answer')
    returning e.id, e.deleted_reason
  )
  select coalesce(array_agg(updated.id), '{}') into v_updated_ids
  from updated
  where updated.deleted_reason is distinct from 'bank_payment_matched';

  if v_class = 'provider' then
    delete from public.bank_payee_answers answer
    where answer.user_id = p_user_id
      and answer.household_id is not distinct from v_seed.household_id
      and answer.direction = v_seed.analytics_direction
      and answer.payee = any(v_payees);
  else
    insert into public.bank_payee_answers as answer
      (user_id, household_id, direction, payee, analytics_class, expense_id)
    select p_user_id, v_seed.household_id, v_seed.analytics_direction, named.payee, v_class, v_seed.id
    from unnest(v_payees) named(payee)
    on conflict (user_id, direction, payee, coalesce(household_id, '00000000-0000-0000-0000-000000000000'::uuid))
    do update set analytics_class = excluded.analytics_class, expense_id = excluded.expense_id, answered_at = now();
  end if;
  perform public.settle_edited_payments_v1(v_updated_ids);

  return jsonb_build_object(
    'updated_count', cardinality(v_updated_ids),
    'updated_ids', to_jsonb(v_updated_ids)
  );
end;
$$;

-- The trigger runs as the writing role, so that needs what it calls. Nothing
-- else is for clients except the answers.
revoke all on function public.plaid_payment_kind_v1(text, text, text, text, text) from public;
revoke all on function public.bank_payment_class_v1(text, text, text, text, boolean, boolean) from public;
revoke all on function public.debt_account_kind_v1(text, text) from public;
revoke all on function public.expense_class_for_direction_v1(text, text) from public;
revoke all on function public.expense_class_from_category_v1(text, text, text, boolean) from public;
revoke all on function public.expense_counting_v1(text, text, boolean, boolean) from public;
revoke all on function public.bank_payment_evidence_v1(public.expenses) from public;
revoke all on function public.bank_payment_counts_while_pending_v1(public.expenses) from public;
grant execute on function public.plaid_payment_kind_v1(text, text, text, text, text) to anon, authenticated, service_role;
grant execute on function public.bank_payment_class_v1(text, text, text, text, boolean, boolean) to anon, authenticated, service_role;
grant execute on function public.debt_account_kind_v1(text, text) to anon, authenticated, service_role;
grant execute on function public.expense_class_for_direction_v1(text, text) to anon, authenticated, service_role;
grant execute on function public.expense_class_from_category_v1(text, text, text, boolean) to anon, authenticated, service_role;
grant execute on function public.expense_counting_v1(text, text, boolean, boolean) to anon, authenticated, service_role;
grant execute on function public.bank_payment_evidence_v1(public.expenses) to anon, authenticated, service_role;
grant execute on function public.bank_payment_counts_while_pending_v1(public.expenses) to anon, authenticated, service_role;

revoke all on function public.bank_payee_key_v1(public.expenses) from public, anon, authenticated;
revoke all on function public.bank_payment_day_v1(public.expenses) from public, anon, authenticated;
revoke all on function public.bank_transfer_side_v1(public.expenses) from public, anon, authenticated;
revoke all on function public.explained_by_payee_v1(uuid, uuid[]) from public, anon, authenticated;
revoke all on function public.own_transfers_v1(uuid, uuid[], uuid[]) from public, anon, authenticated;
revoke all on function public.is_recorded_by_user_v1(public.expenses) from public, anon, authenticated;
revoke all on function public.apply_payee_answers_v1(uuid, uuid[], boolean) from public, anon, authenticated;
revoke all on function public.settle_bank_transactions_v1(uuid, uuid[]) from public, anon, authenticated;
revoke all on function public.settle_edited_payments_v1(uuid[]) from public, anon, authenticated;
grant execute on function public.settle_edited_payments_v1(uuid[]) to service_role;

commit;
