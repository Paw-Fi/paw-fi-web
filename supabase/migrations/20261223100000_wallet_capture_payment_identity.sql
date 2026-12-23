-- One payment must be saved once, however it is reported.
--
-- Two cases were saved twice (owner report, 2026-12-23):
--   1. A payment abroad reported in two currencies: Apple Pay shows the amount
--      at the till (PLN 71.00), the bank shows the amount it charged
--      (EUR 16.09). The claim compared one amount and one currency, and its
--      lock was keyed on the amount, so the two reports never met.
--   2. One app sending two different notices about one payment (a transaction
--      alert and a card or balance notice). A second report through the same
--      app was always a new purchase.
--
-- Owner decisions (2026-12-23):
--   - The transaction carries the amount charged to the account. The amount in
--     the merchant's currency is kept as its original amount. A transaction
--     first saved in the merchant's currency is corrected only when a later
--     report states both amounts; never on an exchange-rate estimate. One that
--     is split between Space members is corrected by the split writer, at the
--     same shares, and never once a share is settled.
--   - Reports through one app are the same payment only when they are
--     different kinds of notice. The same kind repeated is a new purchase.
--   - Reports in two currencies with no shared amount are the same payment
--     when they come through different channels within two minutes and agree
--     within 5% at the stored exchange rate.
--
-- A stated original amount is evidence read from a notice by a model, so it
-- counts only where something agrees with it. Another report showing exactly
-- that amount confirms it. Otherwise it must be within 20% of the charged
-- amount at the stored exchange rate (far beyond any bank's conversion
-- margin): one that is not is most likely another figure in the notice. It is
-- then not stored on the transaction and is not evidence of two payments, but
-- a report showing exactly that amount still confirms it, which keeps
-- payments in countries whose card rate is far from the published one.
--
-- Rollback: drop the trigger, functions, constraints, index and columns added
-- here and re-apply claim_wallet_capture_event_v3 from
-- 20261201130000_wallet_capture_channel_dedup.sql (migrations-archive).

-- 1. What a report says beyond one amount --------------------------------------

alter table public.wallet_capture_events
  add column if not exists original_amount_cents integer,
  add column if not exists original_currency text,
  add column if not exists report_kind text;

alter table public.wallet_capture_events
  drop constraint if exists wallet_capture_events_original_amount_check;
alter table public.wallet_capture_events
  add constraint wallet_capture_events_original_amount_check check (
    (original_amount_cents is null and original_currency is null)
    or (
      original_amount_cents is not null and original_currency is not null
      and original_amount_cents > 0
      and char_length(original_currency) = 3
      and original_currency = upper(original_currency)
      and original_currency <> currency
    )
  );

alter table public.wallet_capture_events
  drop constraint if exists wallet_capture_events_report_kind_check;
alter table public.wallet_capture_events
  add constraint wallet_capture_events_report_kind_check check (
    report_kind is null
    or report_kind in ('payment_confirmation', 'account_movement', 'activity_alert')
  );

-- Reports of one payment no longer share an amount, so candidates are found by
-- actor, Space, direction and time.
create index if not exists idx_wallet_capture_events_payment_window
  on public.wallet_capture_events
    (user_id, scope_key, transaction_type, notification_posted_at)
  where cross_source_match_eligible and status in ('processing', 'saved');

-- 2. The amount in the merchant's currency, on the transaction ------------------

alter table public.expenses
  add column if not exists original_amount_cents bigint,
  add column if not exists original_currency text;

alter table public.expenses
  drop constraint if exists expenses_original_amount_check;
alter table public.expenses
  add constraint expenses_original_amount_check check (
    (original_amount_cents is null and original_currency is null)
    or (
      original_amount_cents is not null and original_currency is not null
      and original_amount_cents > 0
      and char_length(original_currency) = 3
      and original_currency = upper(original_currency)
      and original_currency is distinct from upper(currency)
    )
  );

comment on column public.expenses.original_amount_cents is
  'Amount in the merchant''s currency when the account was charged in another (hundredths). The exchange rate is original_amount_cents / amount_cents.';
comment on column public.expenses.original_currency is
  'Currency of original_amount_cents. Never equal to currency.';

-- The original amount belongs to the charged amount it was reported with. An
-- edit of the charged amount or currency that does not restate it drops it.
-- A recurring template is a schedule, not a payment: its payments are copies
-- of the whole row and must not inherit one payment's original amount.
create or replace function public.clear_expense_original_amount_on_edit()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.is_recurring is true
    or (
      (new.amount_cents, upper(new.currency))
        is distinct from (old.amount_cents, upper(old.currency))
      and (new.original_amount_cents, new.original_currency)
        is not distinct from (old.original_amount_cents, old.original_currency)
    )
  then
    new.original_amount_cents := null;
    new.original_currency := null;
  end if;
  return new;
end;
$$;

revoke all on function public.clear_expense_original_amount_on_edit()
  from public, anon, authenticated;

drop trigger if exists clear_expense_original_amount_on_edit on public.expenses;
create trigger clear_expense_original_amount_on_edit
before update of amount_cents, currency, is_recurring on public.expenses
for each row
when (old.original_amount_cents is not null)
execute function public.clear_expense_original_amount_on_edit();

-- 3. The claim -----------------------------------------------------------------
-- New optional arguments change the signature, so the function is recreated.
-- A caller that omits them (the Edge Function deployed before this migration)
-- gets the same answers as before for reports that share an amount.

drop function if exists public.claim_wallet_capture_event_v3(
  uuid, text, uuid, boolean, uuid, text, text, text, text, text, text, text,
  integer, text, date, timestamptz, text, text, boolean, boolean
);

create or replace function public.claim_wallet_capture_event_v3(
  p_user_id uuid, p_scope_key text, p_household_id uuid, p_is_portfolio boolean,
  p_account_id uuid, p_capture_source text, p_source_package text,
  p_source_app_label text, p_exact_event_key text, p_logical_fingerprint text,
  p_merchant_key text, p_transaction_type text, p_amount_cents integer,
  p_currency text, p_transaction_date date, p_notification_posted_at timestamptz,
  p_currency_evidence_raw text default null,
  p_currency_evidence_type text default null,
  p_currency_is_ambiguous boolean default false,
  p_cross_source_match_eligible boolean default true,
  p_original_amount_cents integer default null,
  p_original_currency text default null,
  p_report_kind text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_now timestamptz := now();
  v_existing public.wallet_capture_events%rowtype;
  v_match record;
  v_expense record;
  v_claim_id uuid;
  v_merchant text := nullif(btrim(p_merchant_key), '');
  v_package text := nullif(lower(btrim(p_source_package)), '');
  v_label text := nullif(btrim(p_source_app_label), '');
  v_currency text := upper(btrim(p_currency));
  v_original_amount integer := p_original_amount_cents;
  v_original_currency text := nullif(upper(btrim(p_original_currency)), '');
  v_kind text := nullif(btrim(p_report_kind), '');
  v_original_unconfirmed boolean := false;
  v_promoted boolean := false;
  v_deferred boolean := false;
  v_split boolean;
  v_eligible boolean;
  v_result jsonb;
begin
  if p_capture_source is null or p_capture_source not in (
    'ios_wallet_shortcut', 'ios_notification_shortcut', 'android_notification_listener'
  ) then raise exception 'Invalid wallet capture source'; end if;
  if p_user_id is null or nullif(btrim(p_scope_key), '') is null
    or nullif(btrim(p_exact_event_key), '') is null
    or nullif(btrim(p_logical_fingerprint), '') is null
    or p_transaction_type is null or p_transaction_type not in ('expense', 'income')
    or p_amount_cents is null or p_amount_cents <= 0
    or v_currency is null or v_currency !~ '^[A-Z]{3}$'
    or p_transaction_date is null then
    raise exception 'Invalid wallet capture identity';
  end if;
  -- Optional evidence that is incomplete or unusable is no evidence; it never
  -- refuses the capture.
  if v_original_amount is null or v_original_amount <= 0
    or v_original_currency is null or char_length(v_original_currency) <> 3
    or v_original_currency = v_currency then
    v_original_amount := null;
    v_original_currency := null;
  end if;
  if v_kind is not null and v_kind not in (
    'payment_confirmation', 'account_movement', 'activity_alert'
  ) then v_kind := null; end if;
  -- A balance or a limit read as the original amount would both be stored on
  -- the transaction and stand in the way of the reports it should match.
  -- Without a rate within a week of the payment it is taken as stated.
  v_original_unconfirmed := v_original_amount is not null and exists (
    select 1
    from public.pocket_fx_quote_v1(v_original_currency, v_currency, p_transaction_date) fx
    where fx.status <> 'missing'
      and abs(fx.rate_date - p_transaction_date) <= 7
      and abs(v_original_amount * fx.rate_numerator / fx.rate_denominator - p_amount_cents)
        > greatest(0.2 * greatest(
            v_original_amount * fx.rate_numerator / fx.rate_denominator,
            p_amount_cents), 1)
  );
  v_eligible := coalesce(p_cross_source_match_eligible, false)
    and p_notification_posted_at is not null;

  -- Reports of one payment in two currencies do not share an amount: every
  -- claim of this actor, Space and direction is decided one at a time. Taken
  -- before the per-amount lock everywhere, so the two cannot deadlock.
  perform pg_advisory_xact_lock(hashtextextended(concat_ws('|',
    'wallet_capture_claim', p_user_id::text, p_scope_key, p_transaction_type), 0));
  -- Must match both legacy RPC lock keys; no day bucket at midnight.
  perform pg_advisory_xact_lock(hashtext(concat_ws('|', p_user_id::text,
    p_scope_key, p_transaction_type, p_amount_cents::text))::bigint);

  select * into v_existing from public.wallet_capture_events
  where user_id = p_user_id and exact_event_key = p_exact_event_key
    and status in ('processing', 'saved', 'duplicate')
  limit 1 for update;
  if found then
    select e.id, e.category, e.amount_cents, e.currency into v_expense
    from public.expenses e
    where e.user_id = p_user_id and (
      e.id = coalesce(v_existing.expense_id, v_existing.duplicate_of_expense_id)
      or e.wallet_capture_idempotency_key = v_existing.exact_event_key
    ) limit 1;
    if found then
      if v_existing.status = 'processing' then
        update public.wallet_capture_events set status = 'saved',
          expense_id = v_expense.id, updated_at = v_now where id = v_existing.id;
      end if;
      return jsonb_build_object('status', 'duplicate', 'reason', 'exact_event_key',
        'expenseId', v_expense.id, 'category', v_expense.category,
        'amountCents', v_expense.amount_cents, 'currency', v_expense.currency)
        -- A split correction that was asked for and not yet made (section 4)
        -- is offered again, so an interrupted request finishes on its retry.
        || case when v_existing.status = 'duplicate'
            and v_existing.result ->> 'chargedAmountDeferred' = 'true'
          then jsonb_build_object('claimId', v_existing.id, 'chargedAmountDeferred', true)
          else '{}'::jsonb end;
    end if;
    if v_existing.status = 'processing' and v_existing.created_at >= v_now - interval '10 minutes' then
      return jsonb_build_object('status', 'processing', 'claimId', v_existing.id);
    end if;
    update public.wallet_capture_events set status = 'failed',
      error_text = 'stale_or_missing_expense', updated_at = v_now
    where id = v_existing.id;
  end if;

  if v_eligible then
    select w.id, w.status, w.amount_cents as event_amount_cents,
      w.currency as event_currency, w.account_id as event_account_id,
      e.id as expense_id, e.category, e.amount_cents, e.currency, evidence.kind as evidence
    into v_match
    from public.wallet_capture_events w
    left join public.expenses e on e.user_id = w.user_id
      and (e.id = w.expense_id or e.wallet_capture_idempotency_key = w.exact_event_key)
    -- The other report's amount in this report's currency, at the rate the
    -- server uses for every aggregate. No rate within a week of the payment:
    -- reports in two currencies match only on a stated amount.
    left join lateral (
      select w.amount_cents * fx.rate_numerator / fx.rate_denominator as amount_cents
      from public.pocket_fx_quote_v1(w.currency, v_currency, p_transaction_date) fx
      where fx.status <> 'missing'
        and abs(fx.rate_date - p_transaction_date) <= 7
    ) converted on w.currency <> v_currency
    cross join lateral (
      select case
        -- The same amount in the same currency and wallet.
        when w.currency = v_currency and w.amount_cents = p_amount_cents
          and w.account_id is not distinct from p_account_id then 'same_amount'
        when w.currency = v_currency then null
        -- One report states the other's amount as its original amount. The two
        -- currencies belong to two wallets, so wallets are not compared.
        when (w.original_currency = v_currency and w.original_amount_cents = p_amount_cents)
          or (v_original_currency = w.currency and v_original_amount = w.amount_cents)
          then 'stated_original_amount'
        -- A stated amount in the other report's currency that differs from it
        -- is evidence of two payments, unless the rate contradicts it.
        when (v_original_currency = w.currency and not v_original_unconfirmed)
          or (w.original_currency = v_currency
            and abs(w.original_amount_cents - converted.amount_cents)
              <= greatest(0.2 * greatest(w.original_amount_cents, converted.amount_cents), 1))
          then null
        -- Within 5%, which covers a bank's conversion margin; one hundredth
        -- for amounts too small for a percentage.
        when abs(converted.amount_cents - p_amount_cents)
            <= greatest(0.05 * greatest(converted.amount_cents, p_amount_cents), 1)
          then 'exchange_rate'
      end as kind
    ) evidence
    where w.cross_source_match_eligible
      and w.status in ('processing', 'saved')
      and (e.id is not null or (w.status = 'processing' and w.created_at >= v_now - interval '10 minutes'))
      and w.user_id = p_user_id and w.scope_key = p_scope_key
      and w.transaction_type = p_transaction_type
      and evidence.kind is not null
      -- A repeat through one identified channel is a new purchase, unless the
      -- two reports are different kinds of notice about a payment whose amount
      -- they share or state; an exchange-rate estimate joins two channels only.
      -- Every iOS notification shares one package, so its app label identifies
      -- the channel; an unidentified app may still match once per expense.
      and (
        not (
          w.capture_source = p_capture_source
          and w.source_package is not distinct from v_package
          and (p_capture_source <> 'ios_notification_shortcut'
            or coalesce(nullif(btrim(w.source_app_label), '') = v_label, false))
        )
        or (evidence.kind <> 'exchange_rate' and coalesce(w.report_kind <> v_kind, false))
      )
      and w.notification_posted_at between p_notification_posted_at - interval '2 minutes'
                                       and p_notification_posted_at + interval '2 minutes'
      and abs(w.transaction_date - p_transaction_date) <= 1
      -- One observation per channel and kind of notice for each expense.
      -- Several apps may each report it, but repeated purchases through the
      -- same channel must not be absorbed by an already matched purchase.
      and not exists (
        select 1 from public.wallet_capture_events alias
        where alias.duplicate_of_expense_id = e.id and alias.status = 'duplicate'
          and alias.capture_source = p_capture_source
          and alias.source_package is not distinct from v_package
          and (p_capture_source <> 'ios_notification_shortcut'
            or nullif(btrim(alias.source_app_label), '') is not distinct from v_label)
          and not coalesce(alias.report_kind <> v_kind, false)
      )
    order by
      case evidence.kind when 'same_amount' then 0 when 'stated_original_amount' then 1 else 2 end,
      abs(extract(epoch from (w.notification_posted_at - p_notification_posted_at))), w.created_at, w.id
    limit 1;
    if found then
      if v_match.expense_id is null then
        return jsonb_build_object('status', 'processing', 'claimId', v_match.id);
      end if;

      -- What this report adds to the saved payment. Only an untouched, one-off
      -- capture is changed, once; a refusal by a guard on expenses leaves it
      -- as the first report saved it.
      begin
        if v_match.evidence = 'same_amount' and v_original_amount is not null then
          -- Another report of the charged amount, which also states the
          -- merchant's: reports in that currency find the payment by it. An
          -- amount the transaction does not carry was never confirmed (the
          -- exchange rate contradicted it) and gives way to one the rate
          -- does not contradict.
          update public.wallet_capture_events w
          set original_amount_cents = v_original_amount,
              original_currency = v_original_currency, updated_at = v_now
          where w.id = v_match.id
            and (w.original_amount_cents is null or (
              not v_original_unconfirmed
              and not exists (
                select 1 from public.expenses e
                where e.id = v_match.expense_id
                  and e.original_amount_cents is not null)));
          if found and not v_original_unconfirmed then
            update public.expenses e
            set original_amount_cents = v_original_amount,
                original_currency = v_original_currency, updated_at = v_now
            where e.id = v_match.expense_id
              and e.deleted_at is null
              and e.original_amount_cents is null
              and e.amount_cents = v_match.event_amount_cents
              and upper(e.currency) = v_match.event_currency
              and coalesce(e.is_recurring, false) is false
              and e.parent_recurring_id is null;
          end if;
        elsif v_match.evidence = 'stated_original_amount'
          and v_original_currency = v_match.event_currency
          and v_original_amount = v_match.event_amount_cents
        then
          -- This report states that the saved amount is the merchant's and
          -- what the account was charged: the transaction takes the charged
          -- amount.
          select e.split_group_id is not null into v_split
          from public.expenses e
          where e.id = v_match.expense_id
            and e.deleted_at is null
            and e.original_amount_cents is null
            and e.amount_cents = v_match.event_amount_cents
            and upper(e.currency) = v_match.event_currency
            and e.account_id is not distinct from v_match.event_account_id
            and coalesce(e.is_recurring, false) is false
            and e.parent_recurring_id is null
          for update;
          if not found then
            null;
          elsif v_split then
            -- Members' shares follow the amount: the transaction and its
            -- shares are rewritten together, under the Space lock, by
            -- apply_wallet_capture_charged_amount_to_split_v1 (section 4).
            v_deferred := true;
          else
            update public.expenses e
            set amount_cents = p_amount_cents, currency = v_currency,
                account_id = p_account_id,
                original_amount_cents = v_original_amount,
                original_currency = v_original_currency, updated_at = v_now
            where e.id = v_match.expense_id
            returning e.category, e.amount_cents, e.currency into v_expense;
            -- The owning claim now describes the payment as it is stored, so
            -- later reports in either currency still find it.
            update public.wallet_capture_events
            set amount_cents = p_amount_cents, currency = v_currency,
                account_id = p_account_id,
                original_amount_cents = v_original_amount,
                original_currency = v_original_currency, updated_at = v_now
            where id = v_match.id;
            v_promoted := true;
          end if;
        elsif v_match.evidence = 'stated_original_amount' then
          -- The saved report stated this report's amount as its original
          -- amount, and this report confirms it.
          update public.expenses e
          set original_amount_cents = p_amount_cents,
              original_currency = v_currency, updated_at = v_now
          where e.id = v_match.expense_id
            and e.deleted_at is null
            and e.original_amount_cents is null
            and e.amount_cents = v_match.event_amount_cents
            and upper(e.currency) = v_match.event_currency
            and coalesce(e.is_recurring, false) is false
            and e.parent_recurring_id is null;
        end if;
      exception when check_violation or foreign_key_violation or raise_exception then
        v_promoted := false;
        v_deferred := false;
      end;
      if v_promoted then
        v_match.category := v_expense.category;
        v_match.amount_cents := v_expense.amount_cents;
        v_match.currency := v_expense.currency;
      end if;

      v_result := jsonb_build_object('status', 'duplicate',
        'reason', 'cross_source_wallet_capture', 'expenseId', v_match.expense_id,
        'category', v_match.category, 'amountCents', v_match.amount_cents,
        'currency', v_match.currency, 'evidence', v_match.evidence,
        'chargedAmountApplied', v_promoted,
        'chargedAmountDeferred', v_deferred);
      insert into public.wallet_capture_events (
        user_id, scope_key, household_id, is_portfolio, account_id, capture_source,
        source_package, source_app_label, exact_event_key, logical_fingerprint,
        merchant_key, transaction_type, amount_cents, currency, transaction_date,
        notification_posted_at, status, duplicate_of_expense_id, result,
        cross_source_match_eligible, requires_active_claim,
        original_amount_cents, original_currency, report_kind
      ) values (
        p_user_id, p_scope_key, p_household_id, p_is_portfolio, p_account_id, p_capture_source,
        v_package, p_source_app_label, p_exact_event_key, p_logical_fingerprint,
        v_merchant, p_transaction_type, p_amount_cents, v_currency, p_transaction_date,
        p_notification_posted_at, 'duplicate', v_match.expense_id, v_result, true, true,
        v_original_amount, v_original_currency, v_kind
      ) returning id into v_claim_id;
      return v_result || jsonb_build_object('claimId', v_claim_id);
    end if;
  end if;

  if p_capture_source = 'android_notification_listener' then
    v_result := public.claim_android_wallet_capture_event_v2(
      p_user_id, p_scope_key, p_household_id, p_is_portfolio, p_account_id,
      p_capture_source, v_package, p_source_app_label, p_exact_event_key,
      p_logical_fingerprint, v_merchant, p_transaction_type, p_amount_cents,
      v_currency, p_transaction_date, coalesce(p_notification_posted_at, v_now),
      p_currency_evidence_raw, p_currency_evidence_type, p_currency_is_ambiguous
    );
    if v_result ->> 'status' in ('claimed', 'duplicate') then
      update public.wallet_capture_events
      set requires_active_claim = true,
          cross_source_match_eligible = case when v_result ->> 'status' = 'claimed'
            then v_eligible else cross_source_match_eligible end,
          original_amount_cents = v_original_amount,
          original_currency = v_original_currency,
          report_kind = v_kind
      where id = (v_result ->> 'claimId')::uuid;
    end if;
    return v_result || jsonb_build_object('originalAmountUnconfirmed', v_original_unconfirmed);
  end if;

  insert into public.wallet_capture_events (
    user_id, scope_key, household_id, is_portfolio, account_id, capture_source,
    source_package, source_app_label, exact_event_key, logical_fingerprint,
    merchant_key, transaction_type, amount_cents, currency, transaction_date,
    notification_posted_at, currency_evidence_raw, currency_evidence_type,
    currency_is_ambiguous, cross_source_match_eligible, requires_active_claim, status,
    original_amount_cents, original_currency, report_kind
  ) values (
    p_user_id, p_scope_key, p_household_id, p_is_portfolio, p_account_id, p_capture_source,
    v_package, p_source_app_label, p_exact_event_key, p_logical_fingerprint,
    v_merchant, p_transaction_type, p_amount_cents, v_currency, p_transaction_date,
    coalesce(p_notification_posted_at, v_now), p_currency_evidence_raw, p_currency_evidence_type,
    coalesce(p_currency_is_ambiguous, false), v_eligible, true, 'processing',
    v_original_amount, v_original_currency, v_kind
  ) returning id into v_claim_id;
  return jsonb_build_object('status', 'claimed', 'claimId', v_claim_id,
    'originalAmountUnconfirmed', v_original_unconfirmed);
end;
$$;

revoke all on function public.claim_wallet_capture_event_v3(
  uuid, text, uuid, boolean, uuid, text, text, text, text, text, text, text,
  integer, text, date, timestamptz, text, text, boolean, boolean, integer, text, text
) from public, anon, authenticated;
grant execute on function public.claim_wallet_capture_event_v3(
  uuid, text, uuid, boolean, uuid, text, text, text, text, text, text, text,
  integer, text, date, timestamptz, text, text, boolean, boolean, integer, text, text
) to service_role;

-- 4. A split capture takes the charged amount ----------------------------------
-- The claim does not rewrite a transaction that is split between Space
-- members (chargedAmountDeferred): each member's share follows the amount. The
-- handler calls this once after such a claim, and a replay of the same report
-- offers it again. In one transaction it recomputes the shares at the charged
-- amount in the members' existing proportions (the allocation of
-- recurring_template_split_future_amount_v1), rewrites the transaction and its
-- shares through households_commit_expense_split_write_v3, records the
-- merchant's amount and makes the owning claim describe the payment as stored.
-- Every value comes from the report's own claim and the stored split; the
-- caller names the claim only. It returns false, with nothing written, when
-- the transaction is no longer as the capture saved it or the split writer
-- refuses (a settled share, a member who left, a wallet that is gone).
--
-- Locks: the claim lock, then the Space lock every split writer takes first.
-- Nothing takes those two in the other order. The per-amount claim lock, which
-- a capture's insert takes inside the Space lock, is not taken here.

create or replace function public.apply_wallet_capture_charged_amount_to_split_v1(
  p_claim_id uuid
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_now timestamptz := now();
  v_report public.wallet_capture_events%rowtype;
  v_owner public.wallet_capture_events%rowtype;
  v_expense public.expenses%rowtype;
  v_group public.expense_split_groups%rowtype;
  v_lines jsonb;
begin
  select * into v_report from public.wallet_capture_events where id = p_claim_id;
  if not found or v_report.household_id is null then return false; end if;

  perform pg_advisory_xact_lock(hashtextextended(concat_ws('|',
    'wallet_capture_claim', v_report.user_id::text, v_report.scope_key,
    v_report.transaction_type), 0));
  perform pg_advisory_xact_lock(
    hashtextextended('household:' || v_report.household_id::text, 0));

  -- Under the locks: the report still asks for the correction,
  select * into v_report from public.wallet_capture_events
  where id = p_claim_id and status = 'duplicate'
    and duplicate_of_expense_id is not null
    and original_amount_cents is not null
    and result ->> 'chargedAmountDeferred' = 'true';
  if not found then return false; end if;

  -- the transaction is still what the first report saved,
  select e.* into v_expense from public.expenses e
  where e.id = v_report.duplicate_of_expense_id
    and e.user_id = v_report.user_id
    and e.household_id = v_report.household_id
    and e.deleted_at is null
    and e.split_group_id is not null
    and e.original_amount_cents is null
    and e.amount_cents = v_report.original_amount_cents
    and upper(e.currency) = v_report.original_currency
    and coalesce(e.is_recurring, false) is false
    and e.parent_recurring_id is null;
  if not found then return false; end if;

  -- in the wallet its own claim recorded,
  select o.* into v_owner from public.wallet_capture_events o
  where o.user_id = v_report.user_id
    and o.scope_key = v_report.scope_key
    and o.status in ('processing', 'saved')
    and o.amount_cents = v_report.original_amount_cents
    and o.currency = v_report.original_currency
    and o.account_id is not distinct from v_expense.account_id
    and (o.expense_id = v_expense.id
      or o.exact_event_key = v_expense.wallet_capture_idempotency_key)
  order by o.created_at, o.id
  limit 1;
  if not found then return false; end if;

  -- and its split is whole, with no settled share.
  select g.* into v_group from public.expense_split_groups g
  where g.id = v_expense.split_group_id
    and g.expense_id = v_expense.id
    and g.household_id = v_expense.household_id;
  if not found
    or not exists (
      select 1 from public.expense_split_lines line
      where line.split_group_id = v_group.id)
    or exists (
      select 1 from public.expense_split_lines line
      where line.split_group_id = v_group.id
        and (line.is_settled is true or line.amount_cents is null or line.amount_cents < 0))
    or (
      select sum(line.amount_cents) from public.expense_split_lines line
      where line.split_group_id = v_group.id
    ) is distinct from v_group.total_amount_cents
  then
    return false;
  end if;

  -- Each member keeps their part of the total; odd hundredths go to the
  -- largest remainders, then to the earlier lines.
  with weighted as (
    select line.user_id, line.percentage, line.shares,
      row_number() over (order by line.created_at, line.user_id) as line_order,
      greatest(0, case v_group.split_type::text
        when 'equal' then 1::numeric
        when 'percentage' then case when coalesce(line.percentage, 0) > 0 then line.percentage else line.amount_cents end
        when 'shares' then case when coalesce(line.shares, 0) > 0 then line.shares else line.amount_cents end
        else line.amount_cents end) as weight
    from public.expense_split_lines line where line.split_group_id = v_group.id
  ), shares_of_total as (
    select weighted.*,
      v_report.amount_cents * weight / nullif(sum(weight) over (), 0) as exact
    from weighted
  ), floored as (
    select shares_of_total.*, floor(exact) as base,
      v_report.amount_cents - sum(floor(exact)) over () as remainder,
      row_number() over (order by exact - floor(exact) desc, line_order) as remainder_rank
    from shares_of_total
  )
  select jsonb_agg(jsonb_build_object(
      'user_id', floored.user_id,
      'amount_cents', (floored.base
        + case when floored.remainder_rank <= floored.remainder then 1 else 0 end)::bigint,
      'percentage', case when v_group.split_type::text = 'percentage' then coalesce(floored.percentage, 0) end,
      'shares', case when v_group.split_type::text = 'shares' and coalesce(floored.shares, 0) > 0
        then trunc(floored.shares)::integer end)
    order by floored.line_order)
  into v_lines
  from floored;

  begin
    -- The split writer compares the transaction with what was read above and
    -- refuses one that changed, or whose split has settlement activity.
    perform public.households_commit_expense_split_write_v3(
      v_report.user_id, v_expense.id, v_group.id, v_group.household_id,
      v_group.payer_user_id, v_group.split_type::text, v_report.currency,
      v_report.amount_cents::bigint, v_group.description, v_lines,
      jsonb_build_object(
        'household_id', v_expense.household_id,
        'currency', v_expense.currency,
        'amount_cents', v_expense.amount_cents,
        'split_group_id', v_expense.split_group_id,
        'account_id', v_expense.account_id),
      v_group.id, v_report.account_id, v_report.account_id is null);

    update public.expenses e
    set original_amount_cents = v_report.original_amount_cents,
        original_currency = v_report.original_currency, updated_at = v_now
    where e.id = v_expense.id;
  exception when check_violation or foreign_key_violation or raise_exception then
    return false;
  end;

  -- The owning claim now describes the payment as it is stored, so later
  -- reports in either currency still find it.
  update public.wallet_capture_events o
  set amount_cents = v_report.amount_cents, currency = v_report.currency,
      account_id = v_report.account_id,
      original_amount_cents = v_report.original_amount_cents,
      original_currency = v_report.original_currency, updated_at = v_now
  where o.id = v_owner.id;
  update public.wallet_capture_events
  set result = result || jsonb_build_object(
        'chargedAmountApplied', true, 'chargedAmountDeferred', false,
        'amountCents', v_report.amount_cents, 'currency', v_report.currency),
      updated_at = v_now
  where id = v_report.id;
  return true;
end;
$$;

revoke all on function public.apply_wallet_capture_charged_amount_to_split_v1(uuid)
  from public, anon, authenticated;
grant execute on function public.apply_wallet_capture_charged_amount_to_split_v1(uuid)
  to service_role;
