-- A capture whose destination is gone is still the same payment.
--
-- A capture is now saved without a wallet when the chosen one was archived or
-- deleted, and to Personal without a wallet when the user left the chosen
-- Space (owner decisions, 2026-12-23). Until then such captures were refused,
-- so two reports of one payment always had the same destination. Now the first
-- report can be saved in the wallet or the Space, and the second one, waiting
-- on the device, arrive after it is gone. The claim compared the wallets and
-- would have saved the payment twice.
--
-- The caller passes the requested destination as p_scope_key and the one the
-- capture is saved to as p_household_id and p_account_id. Two changes:
--   1. Reports of the same amount also match when the first one's wallet has
--      been archived or deleted since, or when only one of the two was saved
--      in the requested Space.
--   2. A saved transaction is not changed by a report that would be saved
--      somewhere else: the user may no longer be in its Space.
--
-- Definition: 20261223100000_wallet_capture_payment_identity.sql plus these
-- changes. CREATE OR REPLACE keeps owner, grants, security and search_path.
-- No data is changed. Rollback: re-run the function from that migration.

begin;

set local lock_timeout = '10s';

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
      e.id as expense_id, e.household_id as expense_household_id,
      e.category, e.amount_cents, e.currency, evidence.kind as evidence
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
        -- The same amount in the same currency and wallet. A wallet archived
        -- or deleted since the first report counts as no wallet, which is what
        -- a report arriving now is saved with. The Space is the one both
        -- reports asked for; when only one of them was saved there, the other
        -- one's wallet says nothing.
        when w.currency = v_currency and w.amount_cents = p_amount_cents
          and (w.household_id is distinct from p_household_id
            or w.account_id is not distinct from p_account_id
            or (p_account_id is null and not exists (
              select 1 from public.accounts a
              where a.id = w.account_id and a.is_archived is not true)))
          then 'same_amount'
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
      -- as the first report saved it. One that is kept somewhere else than
      -- this report would be saved (its Space was left in between) is not this
      -- report's to change.
      begin
        if v_match.expense_household_id is distinct from p_household_id then
          null;
        elsif v_match.evidence = 'same_amount' and v_original_amount is not null then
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

commit;
