-- One payment counts once, however many ways it reached Moneko.
--
-- Someone pays in a shop. Apple Pay reports it, or they type it in, scan the
-- receipt or import a file, and the bank sends the same payment. Moneko stored
-- both and counted both, in either order. Someone who had kept their books by
-- hand and then connected their bank got their whole history twice. Only bills
-- of a series that the bank had found were matched.
--
-- Now the user's own entry takes in the bank's payment. It keeps its date, its
-- category, its texts, receipt and split, and from then on follows the bank. The
-- bank's row is hidden. "Not the same payment" puts both back and keeps them
-- apart, until the user joins them again.
--
-- The same amount within a few days is never enough. One of these is needed:
--   'payee'          both name the same payee;
--   'wallet'         the entry is in the wallet of that bank account;
--   'habit'          at least five and 60% of the entries in the same wallet are
--                    payments the bank reports too, and not by chance, so this
--                    wallet is kept alongside the bank;
--   'foreign_payee'  the same payee, and the amount in another currency comes
--                    within 5% at that day's rate;
--   'bill'           the bank counts it to a bill the user has confirmed by hand
--                    (20261229110200).
-- With the first three the day can be up to five days off: an order is written
-- down when it is placed and charged when it ships, and who writes down late often
-- leaves the day as it is. Then nothing else may fit, and the payee may not charge
-- that amount every few days: one coffee can be paid in cash, the next by card.
--
-- Without such evidence they stay two payments, and the user can be asked. So it
-- is when the entry names another payee, unless that is how this user names
-- everything. Only when it is also in a wallet that has nothing to do with this
-- account are they two payments without a question.
--
-- Wallets: an entry recorded before the account was connected stays where it is,
-- because the balance of that wallet was kept with it. Later ones move to the
-- wallet of the account, which the bank has charged. p_keep_balances is for old
-- entries (20261229110400): no wallet kept by hand gets another balance.
--
-- When: after every sync, when an entry is saved, and once more at the end of an
-- import. Saving an entry never waits for this and never fails because of it;
-- what it leaves is done by the next sync.
--
-- Additive, no stored row changes here. Rollback: drop the four triggers and the
-- functions of this file, and re-create bank_payment_counts_while_pending_v1 from
-- 20261229110000, which also has the table. Entries that hold a bank payment stay
-- as they are.

begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

-- 20261229110000 with one more case: the user has recorded the payment already,
-- so it counts before the bank has posted it. Runs as its owner, because the
-- writing role cannot read the matches.
create or replace function public.bank_payment_counts_while_pending_v1(p_row public.expenses)
returns boolean
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  return exists (
    select 1
    from public.bank_payment_matches held
    where held.expense_id = p_row.id and held.separated_at is null
  ) or (p_row.parent_recurring_id is not null and exists (
    select 1
    from public.recurring_occurrences occurrence
    where occurrence.actual_transaction_id = p_row.id
      and occurrence.recurring_id = p_row.parent_recurring_id
      and occurrence.status = 'confirmed'
  ));
end;
$$;

-- The words of a name, in any script: no digits, punctuation or accents, which
-- banks leave out or add ("CAFE NERO 0412" and "Café Nero"). A letter that some
-- banks write as two is one ("MUELLER" and "Müller").
create function public.payee_words_v1(p_name text)
returns text
language plpgsql
immutable
set search_path = ''
as $$
declare
  v_name text := trim(regexp_replace(
    lower(normalize(regexp_replace(normalize(coalesce(p_name, ''), NFKD), '[\u0300-\u036f]+', '', 'g'), NFKC)),
    '[[:space:][:punct:][:digit:]]+', ' ', 'g'
  ));
begin
  v_name := translate(v_name, 'øæœßłđı', 'oaosldi');
  return replace(replace(replace(replace(replace(v_name, 'ae', 'a'), 'oe', 'o'), 'ue', 'u'), 'aa', 'a'), 'ss', 's');
end;
$$;

-- Whether a name is in a text: as whole words, at the start of a word, or anywhere
-- when it is long enough. Both are payee_words_v1. Lengths are in bytes, because
-- one Chinese character says as much as a few letters.
create function public.payee_name_is_in_v1(p_name text, p_text text)
returns boolean
language plpgsql
immutable
set search_path = ''
as $$
declare
  v_length constant integer := octet_length(replace(p_name, ' ', ''));
begin
  return (v_length >= 2 and position(' ' || p_name || ' ' in ' ' || p_text || ' ') > 0)
    or (v_length >= 4 and position(' ' || p_name in ' ' || p_text) > 0)
    or (v_length >= 6 and position(replace(p_name, ' ', '') in replace(p_text, ' ', '')) > 0);
end;
$$;

create function public.payee_names_agree_v1(p_name text, p_other text)
returns boolean
language plpgsql
immutable
set search_path = ''
as $$
declare
  v_name constant text := public.payee_words_v1(p_name);
  v_other constant text := public.payee_words_v1(p_other);
begin
  return public.payee_name_is_in_v1(v_name, v_other) or public.payee_name_is_in_v1(v_other, v_name);
end;
$$;

-- What tells who a payment went to or came from: the payee, the name everybody
-- knows it by, the note, all three as words, and the merchant's id. A payment of
-- the bank goes by what the bank called it.
create function public.payee_names_v1(p_row public.expenses)
returns text[]
language plpgsql
immutable
set search_path = ''
as $$
declare
  v_bank constant jsonb := case when p_row.provider is not null then p_row.provider_fields end;
  v_known_as constant text := public.payee_words_v1(p_row.merchant_structured_name);
begin
  return array[
    coalesce(
      nullif(public.payee_words_v1(coalesce(nullif(trim(v_bank ->> 'merchant'), ''), p_row.merchant)), ''), v_known_as
    ),
    v_known_as,
    public.payee_words_v1(coalesce(v_bank ->> 'raw_text', p_row.raw_text)),
    p_row.merchant_id::text
  ];
end;
$$;

-- The script of a letter, as a number: 128 places of Unicode hold an alphabet,
-- only Chinese characters and Korean syllables take many times that.
create function public.letter_script_v1(p_letter text)
returns integer
language plpgsql
immutable
set search_path = ''
as $$
begin
  return case
    when ascii(p_letter) between 13312 and 40959 then -1
    when ascii(p_letter) between 44032 and 55203 then -2
    else ascii(p_letter) / 128
  end;
end;
$$;

-- Whether two payments have the same payee: 'same', 'other', or null when that
-- cannot be told, because one of them names nobody, both names share a word, or
-- they are written in different scripts. Both are payee_names_v1.
create function public.bank_payment_payee_v1(p_own text[], p_bank text[])
returns text
language plpgsql
immutable
set search_path = ''
as $$
declare
  v_are_named constant boolean := p_own[1] <> '' and p_bank[1] <> '';
  v_own constant text := p_own[1] || ' | ' || p_own[2] || ' | ' || p_own[3];
  v_bank constant text := p_bank[1] || ' | ' || p_bank[2] || ' | ' || p_bank[3];
begin
  if p_own[4] = p_bank[4] then return 'same'; end if;
  -- A name can be in the other's note. Where both name a payee, a word that is in
  -- both notes says nothing: "coffee" was bought in many places.
  for i in 1..case when v_are_named then 2 else 3 end loop
    if public.payee_name_is_in_v1(p_own[i], v_bank) or public.payee_name_is_in_v1(p_bank[i], v_own) then
      return 'same';
    end if;
  end loop;
  if not v_are_named or exists (
    select 1
    from unnest(string_to_array(p_own[1], ' ')) word
    where octet_length(word) >= 4 and word = any(string_to_array(p_bank[1], ' '))
  ) then
    return null;
  end if;
  return case
    when public.letter_script_v1(p_own[1]) = public.letter_script_v1(p_bank[1]) or exists (
      select 1
      from string_to_table(replace(p_own[1], ' ', ''), null) own(letter)
      join string_to_table(replace(p_bank[1], ' ', ''), null) bank(letter)
        on public.letter_script_v1(own.letter) = public.letter_script_v1(bank.letter)
    ) then 'other'
  end;
end;
$$;

-- The same for many pairs. Two names are compared once however often they meet:
-- who takes the same bus twice a day has thousands of equal pairs.
-- Without nested loops: after a first sync nothing tells the planner how many
-- rows there are, and it would compare each with each. So in this function and
-- the next two, tables are read by user, or row by row in a subquery.
create function public.bank_payment_payees_v1(p_own_ids uuid[], p_bank_ids uuid[])
returns table (own_id uuid, bank_id uuid, payee text)
language plpgsql
stable
set search_path = ''
set enable_nestloop = off
as $$
#variable_conflict use_column
begin
  return query
  with pairs as materialized (
    select pair.own_id, pair.bank_id
    from unnest(p_own_ids, p_bank_ids) pair(own_id, bank_id)
  ), named as materialized (
    select side.id, (select public.payee_names_v1(e) from public.expenses e where e.id = side.id) as names
    from (select pairs.own_id as id from pairs union select pairs.bank_id from pairs) side
  ), called as materialized (
    select pairs.own_id, pairs.bank_id, own.names as own_names, bank.names as bank_names
    from pairs
    join named own on own.id = pairs.own_id
    join named bank on bank.id = pairs.bank_id
  ), compared as materialized (
    select pair.own_names, pair.bank_names, public.bank_payment_payee_v1(pair.own_names, pair.bank_names) as payee
    from (select distinct called.own_names, called.bank_names from called) pair
  )
  select called.own_id, called.bank_id, compared.payee
  from called
  join compared on compared.own_names = called.own_names and compared.bank_names = called.bank_names;
end;
$$;

-- Whether a wallet (null: no wallet) is kept alongside the bank: at least five
-- and 60% of the entries the user recorded in it are payments the bank reports
-- too. What repeats by chance does not count: that is how many of them have an
-- equal payment three weeks away, because some prices are common and some people
-- pay round amounts. Counted over four months, and separately for entries from
-- before and after the bank was connected: many people go on recording only what
-- they pay in cash.
-- Null when it is not. Else 'names', or 'words' when the entries nearly never
-- name the payee as the bank does: who writes "Lunch" for the restaurant does so
-- every time, so another name says nothing there.
create function public.entries_repeat_bank_v1(
  p_user_id uuid,
  p_household_id uuid,
  p_account_id uuid,
  p_is_before_connection boolean
)
returns text
language plpgsql
stable
set search_path = ''
set enable_nestloop = off
as $$
declare
  v_connected_at timestamptz;
  v_first date;
  v_last date;
  v_entries integer;
  v_repeated integer;
  v_same_names integer;
  v_other_names integer;
  v_held integer;
  v_held_by_name integer;
begin
  select min(account.created_at) into v_connected_at
  from public.bank_accounts account
  join public.bank_connections connection on connection.id = account.bank_connection_id
  where account.user_id = p_user_id and connection.user_id = p_user_id
    and connection.household_id is not distinct from p_household_id;

  select min(e.date), max(e.date) into v_first, v_last
  from public.expenses e
  where e.user_id = p_user_id and e.provider is not null and e.bank_account_id is not null
    and e.deleted_at is null and e.household_id is not distinct from p_household_id;
  if p_is_before_connection then
    v_last := least(v_last, v_connected_at::date);
  else
    v_first := greatest(v_first, v_connected_at::date);
  end if;
  v_first := greatest(v_first, v_last - 120);

  with own as materialized (
    select e.id, e.type, e.amount_cents, upper(e.currency) as currency, e.date
    from public.expenses e
    where e.user_id = p_user_id and e.provider is null and e.deleted_at is null and e.is_recurring is not true
      and e.household_id is not distinct from p_household_id
      and e.account_id is not distinct from p_account_id
      and (e.created_at < v_connected_at) = p_is_before_connection
      and e.date between v_first and v_last
  ), bank as materialized (
    select e.id, e.type, e.amount_cents, upper(e.currency) as currency, e.date
    from public.expenses e
    where e.user_id = p_user_id and e.provider is not null and e.bank_account_id is not null
      and e.deleted_at is null and e.household_id is not distinct from p_household_id
      and e.date between v_first - 26 and v_last + 26
  ), equal as materialized (
    select own.id, bank.id as bank_id, bank.date between own.date - 5 and own.date + 5 as is_here
    from own
    join bank on bank.amount_cents = own.amount_cents and bank.type = own.type and bank.currency = own.currency
    where bank.date between own.date - 5 and own.date + 5
      or (own.date + 26 <= v_last and bank.date between own.date + 16 and own.date + 26)
      or (own.date + 26 > v_last and bank.date between own.date - 26 and own.date - 16)
  ), judged as (
    select equal.id, bool_or(equal.is_here) as is_repeated, bool_or(not equal.is_here) as is_by_chance,
      bool_or(said.payee = 'same') as has_same_name, bool_and(said.payee = 'other') as has_other_name
    from equal
    left join public.bank_payment_payees_v1(
      array(select equal.id from equal where equal.is_here), array(select equal.bank_id from equal where equal.is_here)
    ) said on said.own_id = equal.id and said.bank_id = equal.bank_id
    group by equal.id
  )
  select (select count(*) from own),
    count(*) filter (where judged.is_repeated) - count(*) filter (where judged.is_by_chance),
    count(*) filter (where judged.has_same_name),
    count(*) filter (where judged.has_other_name)
  into v_entries, v_repeated, v_same_names, v_other_names
  from judged;

  select count(*), count(*) filter (where held.evidence = 'payee') into v_held, v_held_by_name
  from public.bank_payment_matches held
  join public.expenses e on e.id = held.expense_id
  where held.user_id = p_user_id and held.separated_at is null
    and e.user_id = p_user_id
    and e.household_id is not distinct from p_household_id
    and (held.entry ->> 'account_id')::uuid is not distinct from p_account_id
    and (e.created_at < v_connected_at) = p_is_before_connection
    and e.date between v_first and v_last;

  if v_repeated + v_held < 5 or (v_repeated + v_held) * 10 < (v_entries + v_held) * 6 then
    return null;
  end if;
  return case when v_other_names >= 5 and v_other_names >= (v_same_names + v_held_by_name) * 4 then 'words' else 'names' end;
end;
$$;

-- Whether a bank's payment can go into an entry. Not when it holds one already,
-- or when the user has added something to it that only this row can hold.
create function public.bank_payment_is_free_v1(p_bank public.expenses)
returns boolean
language plpgsql
stable
set search_path = ''
as $$
begin
  return p_bank.split_group_id is null
    and p_bank.receipt_image_url is null
    and not p_bank.user_overrides ?| array['amount_cents', 'currency', 'household_id']
    and not exists (select 1 from public.pocket_transaction_policies policy where policy.expense_id = p_bank.id)
    and not exists (select 1 from public.pocket_transaction_assignments pocket where pocket.expense_id = p_bank.id)
    and not exists (
      select 1 from public.bank_payment_matches held where held.expense_id = p_bank.id and held.separated_at is null
    );
end;
$$;

-- Entries of the user and payments of their bank that can be the same: the same
-- Space, direction and amount, recorded between a day before the purchase and a
-- day after the bank posted it, or a few days off when it is clear all the same.
-- evidence is what else speaks for it, null when that is not enough and only the
-- user can tell. is_left_out_since: the user left the bank's payment out when the
-- entry was there already. p_from and p_to limit it to entries of these days.
create function public.bank_payment_pairs_v1(p_user_id uuid, p_from date default null, p_to date default null)
returns table (
  own_id uuid,
  bank_id uuid,
  bank_account_id uuid,
  evidence text,
  is_same_category boolean,
  days integer,
  is_left_out boolean,
  is_left_out_since boolean,
  is_clear boolean
)
language plpgsql
stable
set search_path = ''
set enable_nestloop = off
as $$
#variable_conflict use_column
begin
  return query
  with sent as materialized (
    select e.id, e.household_id, e.type, e.amount_cents, upper(e.currency) as currency, e.category, e.date,
      e.bank_account_id, coalesce(bought.day, posted.day) as day,
      coalesce(least(bought.day, posted.day) - 1, posted.day - 5) as from_day, posted.day + 1 as to_day,
      coalesce(public.bank_payee_key_v1(e), e.id::text) as payee_key,
      lower(trim(e.provider_fields ->> 'raw_text')) as words,
      e.analytics_class = 'unknown' and e.classification_source in ('user_override', 'payee_answer') as is_left_out,
      coalesce(e.classification_reviewed_at, case when e.classification_source = 'user_override' then timestamptz 'infinity' end)
        as answered_at
    from public.expenses e
    cross join lateral (select public.bank_payment_day_v1(e) as day) posted
    -- Rows from before 20261229110200 have this day only in the bank's own record.
    cross join lateral (
      select coalesce(nullif(e.raw_provider_payload ->> 'authorized_date', ''), (
        select nullif(raw.payload ->> 'authorized_date', '')
        from public.bank_transaction_raw raw
        where raw.bank_account_id = e.bank_account_id
          and raw.provider = e.provider
          and raw.provider_transaction_id = e.provider_transaction_id
      ))::date as day
    ) bought
    where e.user_id = p_user_id
      and e.provider is not null
      and e.bank_account_id is not null
      and e.deleted_at is null
      and e.is_recurring is not true
      and e.amount_cents > 0
      and (p_from is null or e.date >= p_from - 10)
      and (p_to is null or e.date <= p_to + 10)
      and public.bank_payment_is_free_v1(e)
  ), bank as materialized (
    -- An account that is connected twice sends its payments twice. The one of the
    -- two that is left out is no payment of its own.
    select sent.*
    from sent
    where sent.id not in (
      select left_out.id
      from sent left_out
      join sent again
        on again.words = left_out.words and again.to_day = left_out.to_day and again.type = left_out.type
        and again.amount_cents = left_out.amount_cents and again.currency = left_out.currency
        and again.household_id is not distinct from left_out.household_id
      join public.bank_accounts account on account.user_id = p_user_id and account.id = left_out.bank_account_id
      join public.bank_accounts other on other.user_id = p_user_id and other.id = again.bank_account_id
        and other.mask = account.mask and other.bank_connection_id <> account.bank_connection_id
      where left_out.is_left_out and not again.is_left_out
    )
  ), own as materialized (
    select e.id, e.household_id, e.type, e.amount_cents, upper(e.currency) as currency, e.category, e.account_id, e.date,
      e.created_at,
      e.split_group_id is null and e.parent_recurring_id is null and e.original_amount_cents is null as can_convert,
      coalesce(trim(e.merchant), '') = '' and coalesce(trim(e.raw_text), '') = ''
        and coalesce(lower(trim(e.category)), '') in ('', 'uncategorized') as says_nothing,
      e.created_at < (
        select min(account.created_at)
        from public.bank_accounts account
        join public.bank_connections connection on connection.id = account.bank_connection_id
        where account.user_id = p_user_id and connection.user_id = p_user_id
          and connection.household_id is not distinct from e.household_id
      ) as is_before_connection,
      (select wallet.linked_bank_account_id from public.accounts wallet where wallet.id = e.account_id) as wallet_of
    from public.expenses e
    where e.user_id = p_user_id
      and e.provider is null
      and e.deleted_at is null
      and e.is_recurring is not true
      and e.transfer_fee_transfer_id is null
      and e.amount_cents > 0
      and (p_from is null or e.date >= p_from)
      and (p_to is null or e.date <= p_to)
      -- What somebody else paid is not on the user's account.
      and coalesce(
        (select shared.payer_user_id from public.expense_split_groups shared where shared.id = e.split_group_id),
        e.payer_user_id, e.user_id
      ) = p_user_id
  ), rates as materialized (
    select wanted.*, quote.rate_numerator / quote.rate_denominator as rate
    from (
      select distinct own.currency as from_currency, kept.currency as to_currency, own.date as day
      from own
      cross join (select distinct bank.currency from bank) kept
      where own.can_convert and own.currency <> kept.currency
    ) wanted
    cross join lateral public.pocket_fx_quote_v1(wanted.from_currency, wanted.to_currency, wanted.day) quote
    where quote.status <> 'missing' and abs(quote.rate_date - wanted.day) <= 7
  ), converted as materialized (
    select own.id, own.household_id, own.type, own.date, rates.to_currency as currency, own.amount_cents * rates.rate as cents
    from own
    join rates on rates.from_currency = own.currency and rates.day = own.date
    where own.can_convert
  ), bank_days as materialized (
    select bank.id, bank.household_id, bank.type, bank.currency, bank.amount_cents, bank.from_day + place as day
    from bank
    cross join lateral generate_series(0, bank.to_day - bank.from_day) place
    where exists (select 1 from converted)
  ), near as materialized (
    select own.id as own_id, bank.id as bank_id, false as is_foreign,
      own.date not between bank.from_day and bank.to_day as is_off
    from own
    join bank on bank.amount_cents = own.amount_cents and bank.currency = own.currency and bank.type = own.type
      and bank.household_id is not distinct from own.household_id
    where own.date between least(bank.from_day, bank.day - 5) and bank.to_day + 4
    union all
    select converted.id, bank_days.id, true, false
    from converted
    join bank_days
      on bank_days.day = converted.date
      and bank_days.currency = converted.currency
      and bank_days.type = converted.type
      and bank_days.household_id is not distinct from converted.household_id
    where abs(converted.cents - bank_days.amount_cents) <= bank_days.amount_cents * 0.05
  ), compared as materialized (
    select near.*, said.payee, own.household_id, own.account_id, own.is_before_connection, own.says_nothing,
      coalesce(own.wallet_of = bank.bank_account_id, false) as is_wallet_of_account,
      coalesce(lower(trim(own.category)) = lower(trim(bank.category)), false) as is_same_category,
      abs(own.date - bank.day) as days,
      bank.type, bank.amount_cents, bank.currency, bank.date, bank.payee_key, bank.is_left_out,
      coalesce(bank.is_left_out and bank.answered_at > own.created_at, false) as is_left_out_since,
      bank.bank_account_id
    from near
    join own on own.id = near.own_id
    join bank on bank.id = near.bank_id
    join public.bank_payment_payees_v1(
      array(select near.own_id from near), array(select near.bank_id from near)
    ) said on said.own_id = near.own_id and said.bank_id = near.bank_id
    where not exists (
      select 1
      from public.bank_payment_matches apart
      where apart.user_id = p_user_id and apart.expense_id = near.own_id and apart.bank_expense_id = near.bank_id
    )
  ), habits as materialized (
    select asked.*, public.entries_repeat_bank_v1(
        p_user_id, asked.household_id, asked.account_id, asked.is_before_connection
      ) as kept
    from (
      select distinct compared.household_id, compared.account_id, compared.is_before_connection
      from compared
      where compared.payee is distinct from 'same' and not compared.is_foreign
    ) asked
  ), judged as (
    select compared.*, case
        when compared.payee = 'same' then case when compared.is_foreign then 'foreign_payee' else 'payee' end
        when compared.payee = 'other' then case when habits.kept = 'words' then 'habit' end
        when compared.is_wallet_of_account then 'wallet'
        when habits.kept is not null then 'habit'
      end as evidence
    from compared
    left join habits
      on habits.is_before_connection = compared.is_before_connection
      and habits.household_id is not distinct from compared.household_id
      and habits.account_id is not distinct from compared.account_id
    where compared.payee = 'same' or (not compared.is_foreign and (
      compared.payee is null or compared.account_id is null or compared.is_wallet_of_account or habits.kept is not null
    ))
  ), chosen as materialized (
    select judged.*,
      judged.evidence is not null
        and count(judged.evidence) over (partition by judged.own_id) = 1
        and count(judged.evidence) over (partition by judged.bank_id) = 1 as is_only_one
    from judged
  ), repeated as (
    -- The payee charges that amount every few weeks, so what is a few days off
    -- was another time.
    select chosen.bank_id
    from chosen
    join public.expenses other
      on other.amount_cents = chosen.amount_cents
      and other.type = chosen.type
      and upper(other.currency) = chosen.currency
    where chosen.is_off
      and chosen.is_only_one
      and other.user_id = p_user_id
      and other.id not in (chosen.own_id, chosen.bank_id)
      and other.date between chosen.date - 21 and chosen.date + 21
      and other.is_recurring is not true
      and other.deleted_at is null
      and public.bank_payment_payee_v1(public.payee_names_v1(other), (
        select public.payee_names_v1(e) from public.expenses e where e.id = chosen.bank_id
      )) = 'same'
  )
  select chosen.own_id, chosen.bank_id, chosen.bank_account_id, chosen.evidence, chosen.is_same_category, chosen.days,
    chosen.is_left_out, chosen.is_left_out_since,
    -- When two shops charged the same, only the user knows which one the entry is.
    chosen.payee is not distinct from 'same' or chosen.says_nothing
      or min(chosen.payee_key) over choices = max(chosen.payee_key) over choices
  from chosen
  where not chosen.is_off or (chosen.is_only_one and chosen.bank_id not in (select repeated.bank_id from repeated))
  window choices as (partition by chosen.own_id, chosen.evidence, chosen.is_same_category, chosen.days);
end;
$$;

-- Makes one payment of two rows: the entry takes in what the bank says, the
-- bank's row is hidden. Rows somebody else is writing are left for later.
create function public.merge_bank_payment_v1(
  p_own_id uuid,
  p_bank_id uuid,
  p_evidence text,
  p_keep_balances boolean default false
)
returns boolean
language plpgsql
set search_path = ''
as $$
declare
  v_own public.expenses%rowtype;
  v_bank public.expenses%rowtype;
  v_wallet uuid;
  v_edits jsonb;
  v_takes_class boolean;
  v_takes_series boolean := false;
begin
  select * into v_bank
  from public.expenses
  where id = p_bank_id and provider is not null and bank_account_id is not null and deleted_at is null
  for update skip locked;
  if not found or not public.bank_payment_is_free_v1(v_bank) then return false; end if;
  select * into v_own
  from public.expenses
  where id = p_own_id and provider is null and deleted_at is null
  for update skip locked;
  if not found then return false; end if;

  if p_keep_balances then
    -- Only the wallet of the bank account has the bank's figure as its balance.
    -- In every other one both rows stay when one of them would have to leave.
    if (v_own.account_id is not null and v_own.currency <> v_bank.currency)
      or (v_bank.account_id is not null and not exists (
        select 1
        from public.accounts wallet
        where wallet.id = v_bank.account_id and wallet.linked_bank_account_id = v_bank.bank_account_id
      )) then
      return false;
    end if;
    v_wallet := coalesce(v_own.account_id, v_bank.account_id);
  else
    select case
        when v_bank.user_overrides ? 'account_id' then v_bank.account_id
        when v_own.account_id is not null and v_own.currency = v_bank.currency
          and v_own.created_at < account.created_at then v_own.account_id
        else coalesce(v_bank.account_id, case when v_own.currency = v_bank.currency then v_own.account_id end)
      end into v_wallet
    from public.bank_accounts account
    where account.id = v_bank.bank_account_id;
  end if;

  -- What the entry says stays, also when the bank says the same today, because it
  -- can change its mind. What the user has changed on the bank's row goes before it.
  v_edits := case when coalesce(nullif(lower(trim(v_own.category)), 'uncategorized'), '') <> ''
      then jsonb_build_object('category', v_own.category) else '{}'::jsonb end
    || case when coalesce(trim(v_own.merchant), '') <> ''
      then jsonb_build_object('merchant', v_own.merchant) else '{}'::jsonb end
    || case when coalesce(trim(v_own.raw_text), '') <> ''
      then jsonb_build_object('raw_text', v_own.raw_text) else '{}'::jsonb end
    || jsonb_build_object('date', v_own.date)
    || case when v_wallet is distinct from v_bank.account_id
      then jsonb_build_object('account_id', v_wallet) else '{}'::jsonb end
    || v_bank.user_overrides;

  -- The user's answer for the bank's row is one for the entry, too, and a transfer
  -- whose other half is known stays one. Only leaving it out is no answer for the
  -- entry: that says nothing about what the payment is, and whoever has recorded
  -- it themselves wants it once, not never. So the entry counts like every other:
  -- by its category, else by what the bank says, else as recorded.
  v_takes_class := v_own.classification_source <> 'user_override' and (
    v_bank.classification_source = 'matched_transfer'
    or (v_bank.analytics_class <> 'unknown' and v_bank.classification_source in ('user_override', 'payee_answer'))
  );

  -- Before the rows change: a match makes a pending payment count.
  insert into public.bank_payment_matches (expense_id, bank_expense_id, user_id, evidence, bank_was_first, entry)
  values (v_own.id, v_bank.id, v_own.user_id, p_evidence, v_bank.inserted_at < v_own.inserted_at,
    jsonb_build_object(
      'amount_cents', v_own.amount_cents,
      'currency', v_own.currency,
      'normalized_amount_cents', v_own.normalized_amount_cents,
      'base_currency', v_own.base_currency,
      'fx_rate', v_own.fx_rate,
      'original_amount_cents', v_own.original_amount_cents,
      'original_currency', v_own.original_currency,
      'date', v_own.date,
      'category', v_own.category,
      'merchant', v_own.merchant,
      'merchant_id', v_own.merchant_id,
      'merchant_structured_name', v_own.merchant_structured_name,
      'raw_text', v_own.raw_text,
      'account_id', v_own.account_id,
      'user_overrides', v_own.user_overrides,
      'provider_fields', v_own.provider_fields,
      'classification_source', v_own.classification_source,
      'has_series', v_own.parent_recurring_id is not null
    ));

  -- The payment of a series the bank has found stays its payment.
  if v_bank.parent_recurring_id is not null and v_own.parent_recurring_id is null
    and v_own.privacy_scope is not distinct from v_bank.privacy_scope then
    update public.recurring_occurrences
    set actual_transaction_id = v_own.id
    where actual_transaction_id = v_bank.id and status = 'confirmed';
    v_takes_series := found;
  end if;

  -- Frees the bank's id, which only one row can have.
  update public.expenses
  set provider_transaction_id = null,
    deleted_at = clock_timestamp(),
    deleted_reason = 'bank_payment_matched',
    updated_at = clock_timestamp()
  where id = v_bank.id;

  update public.expenses e
  set provider = v_bank.provider,
    bank_account_id = v_bank.bank_account_id,
    provider_transaction_id = v_bank.provider_transaction_id,
    provider_pending_transaction_id = v_bank.provider_pending_transaction_id,
    provider_posted_from_pending_transaction_id = v_bank.provider_posted_from_pending_transaction_id,
    provider_sync_cursor_generation = v_bank.provider_sync_cursor_generation,
    raw_provider_payload = v_bank.raw_provider_payload,
    provider_fields = v_bank.provider_fields,
    sync_version = v_bank.sync_version,
    original_amount_cents = case
      when v_own.currency <> v_bank.currency then v_own.amount_cents
      else v_own.original_amount_cents
    end,
    original_currency = case
      when v_own.currency <> v_bank.currency then v_own.currency
      else v_own.original_currency
    end,
    amount_cents = v_bank.amount_cents,
    currency = v_bank.currency,
    normalized_amount_cents = v_bank.normalized_amount_cents,
    base_currency = v_bank.base_currency,
    fx_rate = v_bank.fx_rate,
    account_id = v_wallet,
    date = case when v_edits ? 'date' then (v_edits ->> 'date')::date else v_bank.date end,
    category = case when v_edits ? 'category' then v_edits ->> 'category' else v_bank.category end,
    merchant = case when v_edits ? 'merchant' then v_edits ->> 'merchant' else v_bank.merchant end,
    raw_text = case when v_edits ? 'raw_text' then v_edits ->> 'raw_text' else v_bank.raw_text end,
    user_overrides = v_own.user_overrides || v_edits,
    classification_source = case when v_takes_class then v_bank.classification_source else v_own.classification_source end,
    analytics_class = case when v_takes_class then v_bank.analytics_class else v_own.analytics_class end,
    -- An entry without a category gets the bank's. That is no new decision of the
    -- user, so their answer is written again with it. One that comes with the
    -- bank's row was not given for the entry.
    classification_reviewed_at = case
      when v_own.classification_source = 'user_override' then clock_timestamp()
      when v_takes_class then v_bank.classification_reviewed_at
    end,
    classification_reviewed_by = case
      when v_own.classification_source = 'user_override' then v_own.classification_reviewed_by
    end,
    parent_recurring_id = case when v_takes_series then v_bank.parent_recurring_id else e.parent_recurring_id end,
    scheduled_occurrence_date = case
      when v_takes_series then v_bank.scheduled_occurrence_date
      else e.scheduled_occurrence_date
    end,
    recurring_confirmed_at = case
      when v_takes_series then v_bank.recurring_confirmed_at
      else e.recurring_confirmed_at
    end,
    recurring_confirmation_source = case
      when v_takes_series then v_bank.recurring_confirmation_source
      else e.recurring_confirmation_source
    end,
    updated_at = clock_timestamp()
  where e.id = v_own.id;
  return true;
end;
$$;

-- Recurring bills have their own ways to take in a bank's payment
-- (reconcile_bank_recurring_occurrences_v1, associate_recurring_series). What the
-- user wrote stays theirs there too, so no later sync puts the bank's words in
-- its place. Named to fire before the merchant and the class are worked out.
create function public.keep_words_of_entry_v1()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.user_overrides := jsonb_strip_nulls(jsonb_build_object(
    'category', case when lower(trim(old.category)) not in ('', 'uncategorized') then old.category end,
    'merchant', case when trim(old.merchant) <> '' then old.merchant end,
    'raw_text', case when trim(old.raw_text) <> '' then old.raw_text end
  )) || coalesce(new.user_overrides, '{}'::jsonb);
  return new;
end;
$$;

create trigger keep_words_of_entry_v1
before update of provider on public.expenses
for each row when (old.provider is null and new.provider is not null and old.is_recurring is not true)
execute function public.keep_words_of_entry_v1();

-- What the user has said about the payee holds for it as well, whatever the way.
create function public.answer_payee_of_entry_v1()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform public.apply_payee_answers_v1(new.user_id, array[new.id]);
  return null;
end;
$$;

create trigger answer_payee_of_entry_v1
after update of provider on public.expenses
for each row when (old.provider is null and new.provider is not null and new.is_recurring is not true)
execute function public.answer_payee_of_entry_v1();

-- Gives a split payment another amount: every member keeps their part of it, and
-- odd hundredths go to the largest remainders, as in
-- apply_wallet_capture_charged_amount_to_split_v1. False, with nothing written,
-- when a share is settled or the split cannot be written.
create function public.set_split_expense_amount_v1(p_expense_id uuid, p_amount_cents bigint)
returns boolean
language plpgsql
set search_path = ''
as $$
declare
  v_expense public.expenses%rowtype;
  v_group public.expense_split_groups%rowtype;
  v_lines jsonb;
  v_claims constant text := current_setting('request.jwt.claims', true);
  v_role constant text := current_setting('request.jwt.claim.role', true);
begin
  select * into v_expense from public.expenses where id = p_expense_id and deleted_at is null;
  select * into v_group
  from public.expense_split_groups
  where id = v_expense.split_group_id and expense_id = v_expense.id;
  if v_group.id is null or p_amount_cents <= 0
    or public.recurring_occurrence_has_settlement_activity_v1(v_expense.id, v_group.id) then
    return false;
  end if;

  with weighted as (
    select line.user_id, line.percentage, line.shares,
      row_number() over (order by line.created_at, line.user_id) as line_order,
      greatest(0, case v_group.split_type::text
        when 'equal' then 1::numeric
        when 'percentage' then case when line.percentage > 0 then line.percentage else line.amount_cents end
        when 'shares' then case when line.shares > 0 then line.shares else line.amount_cents end
        else line.amount_cents
      end) as weight
    from public.expense_split_lines line
    where line.split_group_id = v_group.id
  ), parts as (
    select weighted.*, p_amount_cents * weight / nullif(sum(weight) over (), 0) as exact
    from weighted
  ), rounded as (
    select parts.*, floor(exact) as base,
      p_amount_cents - sum(floor(exact)) over () as remainder,
      row_number() over (order by exact - floor(exact) desc, line_order) as remainder_rank
    from parts
  )
  select jsonb_agg(jsonb_build_object(
      'user_id', rounded.user_id,
      'amount_cents', (rounded.base + case when rounded.remainder_rank <= rounded.remainder then 1 else 0 end)::bigint,
      'percentage', case when v_group.split_type::text = 'percentage' then coalesce(rounded.percentage, 0) end,
      'shares', case when v_group.split_type::text = 'shares' and rounded.shares > 0 then rounded.shares end
    ) order by rounded.line_order)
  into v_lines
  from rounded;

  -- It takes calls from the server only, and this also runs when a user takes a
  -- match back. No client can call this function.
  perform set_config('request.jwt.claims', '{"role": "service_role"}', true);
  perform set_config('request.jwt.claim.role', 'service_role', true);
  perform public.households_commit_expense_split_write_v3(
    v_expense.user_id, v_expense.id, v_group.id, v_group.household_id, v_group.payer_user_id,
    v_group.split_type::text, v_expense.currency, p_amount_cents, v_group.description, v_lines,
    jsonb_build_object(
      'household_id', v_expense.household_id,
      'currency', v_expense.currency,
      'amount_cents', v_expense.amount_cents,
      'split_group_id', v_expense.split_group_id,
      'account_id', v_expense.account_id
    ),
    v_group.id, v_expense.account_id, v_expense.account_id is null
  );
  perform set_config('request.jwt.claims', v_claims, true);
  perform set_config('request.jwt.claim.role', v_role, true);
  return true;
exception
  -- Somebody left the Space, or the wallet is gone: the split stays as it is.
  when check_violation or foreign_key_violation or raise_exception then
    return false;
end;
$$;

-- A confirmed bill shows what its payment says, also after a bank has changed it.
create function public.bills_follow_payments_v1(p_expense_ids uuid[])
returns void
language plpgsql
set search_path = ''
as $$
begin
  update public.recurring_occurrences bill
  set paid_date = paid.date, amount_cents = paid.amount_cents, currency = upper(paid.currency)
  from public.expenses paid
  where paid.id = any(p_expense_ids)
    and paid.deleted_at is null
    and paid.amount_cents > 0
    and bill.actual_transaction_id = paid.id
    and bill.status = 'confirmed'
    and (bill.paid_date, bill.amount_cents, bill.currency)
      is distinct from (paid.date, paid.amount_cents, upper(paid.currency));
end;
$$;

-- Takes the bank's payment out of an entry again. p_held is the entry as it held
-- the payment. What happened decides what becomes of both rows:
--   'separated'  the user says these are two payments: both count, for good;
--   'withdrawn'  the bank took its payment back: the entry stays;
--   'deleted'    the user deleted the entry: the bank's payment stays;
--   'hidden'     the account is no longer shared: the entry stays.
create function public.release_bank_payment_v1(p_held public.expenses, p_reason text)
returns uuid
language plpgsql
set search_path = ''
as $$
declare
  v_match public.bank_payment_matches%rowtype;
  v_wallet uuid;
  v_changed text[];
  v_has_new_payee boolean;
  v_has_new_amount boolean;
  v_has_answer boolean;
  v_is_moved boolean;
begin
  select * into v_match
  from public.bank_payment_matches
  where expense_id = p_held.id and separated_at is null
  for update;
  if not found then return null; end if;

  -- What the user has changed since. What they had changed on the bank's row
  -- before is that row's.
  select coalesce(array_agg(field.key), '{}') into v_changed
  from public.expenses bank
  cross join lateral jsonb_object_keys(p_held.user_overrides) field(key)
  where bank.id = v_match.bank_expense_id
    and to_jsonb(p_held) -> field.key is distinct from bank.user_overrides -> field.key;
  v_has_new_payee := v_changed && array['merchant_id', 'merchant_structured_name']
    or ('merchant' = any(v_changed) and p_held.merchant is distinct from v_match.entry ->> 'merchant');
  v_has_new_amount := v_changed && array['amount_cents', 'currency'];
  -- An answer is the entry's own unless it came with the bank's row, or was given
  -- for another payment of its payee.
  v_has_answer := case p_held.classification_source
    when 'user_override' then p_held.classification_reviewed_at > v_match.matched_at
      or v_match.entry ->> 'classification_source' = 'user_override'
    when 'payee_answer' then p_held.classification_reviewed_by is not null
    else false
  end;

  -- A transfer whose other half is known stays one without the entry, unless the
  -- user had said something else.
  select p_held.classification_source = 'matched_transfer'
    and bank.classification_source <> 'user_override' and bank.classification_reviewed_at is null
  into v_is_moved
  from public.expenses bank
  where bank.id = v_match.bank_expense_id;

  if p_reason = 'separated' then
    update public.bank_payment_matches
    set separated_at = clock_timestamp()
    where expense_id = v_match.expense_id and bank_expense_id = v_match.bank_expense_id;
  else
    delete from public.bank_payment_matches
    where expense_id = v_match.expense_id and bank_expense_id = v_match.bank_expense_id;
  end if;

  -- Hands back the place in the bank's series; restoring the bank's row takes it.
  if p_held.parent_recurring_id is not null and v_match.entry ->> 'has_series' = 'false' then
    perform public.reset_deleted_recurring_payment_v1(p_held.id);
  end if;

  select wallet.id into v_wallet
  from public.accounts wallet
  where wallet.id = (v_match.entry ->> 'account_id')::uuid
    and not wallet.is_archived
    and wallet.household_id is not distinct from p_held.household_id
    and upper(wallet.currency) = upper(case when v_has_new_amount then p_held.currency else v_match.entry ->> 'currency' end);

  -- The entry is what it was, with what the user has changed since.
  update public.expenses e
  set provider = null,
    bank_account_id = null,
    provider_transaction_id = null,
    provider_pending_transaction_id = null,
    provider_posted_from_pending_transaction_id = null,
    provider_sync_cursor_generation = null,
    provider_deleted_at = null,
    raw_provider_payload = null,
    provider_fields = nullif(v_match.entry -> 'provider_fields', 'null'::jsonb),
    provider_pfc_primary = null,
    provider_pfc_detailed = null,
    provider_pfc_confidence = null,
    provider_pfc_version = null,
    provider_transaction_code = null,
    account_id = case
      when p_reason = 'deleted' or 'account_id' = any(v_changed) then e.account_id
      else v_wallet
    end,
    amount_cents = case
      when v_has_new_amount or e.split_group_id is not null then e.amount_cents
      else (v_match.entry ->> 'amount_cents')::bigint
    end,
    currency = case when v_has_new_amount then e.currency else v_match.entry ->> 'currency' end,
    -- The converted value of another amount says nothing. Without one the amount
    -- itself is read, and in a Space normalize_transaction_amount works it out.
    normalized_amount_cents = case when not v_has_new_amount then (v_match.entry ->> 'normalized_amount_cents')::bigint end,
    base_currency = v_match.entry ->> 'base_currency',
    fx_rate = (v_match.entry ->> 'fx_rate')::numeric,
    original_amount_cents = case
      when v_has_new_amount then e.original_amount_cents
      else (v_match.entry ->> 'original_amount_cents')::bigint
    end,
    original_currency = case when v_has_new_amount then e.original_currency else v_match.entry ->> 'original_currency' end,
    date = case when 'date' = any(v_changed) then e.date else (v_match.entry ->> 'date')::date end,
    category = case when 'category' = any(v_changed) then e.category else v_match.entry ->> 'category' end,
    merchant = case when 'merchant' = any(v_changed) then e.merchant else v_match.entry ->> 'merchant' end,
    -- Without the logo and name of the bank's payee.
    merchant_id = case when v_has_new_payee then e.merchant_id else (v_match.entry ->> 'merchant_id')::uuid end,
    merchant_structured_name = case
      when v_has_new_payee then e.merchant_structured_name
      else v_match.entry ->> 'merchant_structured_name'
    end,
    raw_text = case when 'raw_text' = any(v_changed) then e.raw_text else v_match.entry ->> 'raw_text' end,
    user_overrides = v_match.entry -> 'user_overrides',
    classification_source = case when v_has_answer then 'user_override' else 'manual' end,
    parent_recurring_id = case when v_match.entry ->> 'has_series' = 'true' then e.parent_recurring_id end,
    scheduled_occurrence_date = case
      when v_match.entry ->> 'has_series' = 'true' then e.scheduled_occurrence_date
    end,
    recurring_confirmed_at = case when v_match.entry ->> 'has_series' = 'true' then e.recurring_confirmed_at end,
    recurring_confirmation_source = case
      when v_match.entry ->> 'has_series' = 'true' then e.recurring_confirmation_source
    end,
    deleted_at = case when p_reason = 'hidden' then null else e.deleted_at end,
    deleted_reason = case when p_reason = 'hidden' then null else e.deleted_reason end,
    updated_at = clock_timestamp()
  where e.id = p_held.id;
  if p_held.split_group_id is not null and not v_has_new_amount
    and p_held.amount_cents <> (v_match.entry ->> 'amount_cents')::bigint then
    perform public.set_split_expense_amount_v1(p_held.id, (v_match.entry ->> 'amount_cents')::bigint);
  end if;
  perform public.bills_follow_payments_v1(array[p_held.id]);

  -- The bank's row has what the bank has said meanwhile, and the user's changes
  -- from before. A wallet deleted since took it along.
  update public.expenses e
  set provider_transaction_id = p_held.provider_transaction_id,
    provider_pending_transaction_id = p_held.provider_pending_transaction_id,
    provider_posted_from_pending_transaction_id = p_held.provider_posted_from_pending_transaction_id,
    provider_sync_cursor_generation = p_held.provider_sync_cursor_generation,
    raw_provider_payload = p_held.raw_provider_payload,
    provider_fields = p_held.provider_fields,
    sync_version = p_held.sync_version,
    amount_cents = coalesce((p_held.provider_fields ->> 'amount_cents')::bigint, e.amount_cents),
    currency = coalesce(p_held.provider_fields ->> 'currency', e.currency),
    date = case
      when e.user_overrides ? 'date' then e.date
      else coalesce((p_held.provider_fields ->> 'date')::date, e.date)
    end,
    category = case
      when e.user_overrides ? 'category' then e.category
      else coalesce(p_held.provider_fields ->> 'category', e.category)
    end,
    merchant = case
      when e.user_overrides ? 'merchant' then e.merchant
      else coalesce(p_held.provider_fields ->> 'merchant', e.merchant)
    end,
    raw_text = case
      when e.user_overrides ? 'raw_text' then e.raw_text
      else coalesce(p_held.provider_fields ->> 'raw_text', e.raw_text)
    end,
    classification_source = case when v_is_moved then 'matched_transfer' else e.classification_source end,
    analytics_class = case when v_is_moved then p_held.analytics_class else e.analytics_class end,
    deleted_at = case when p_reason in ('separated', 'deleted') then null else e.deleted_at end,
    deleted_reason = case p_reason
      when 'withdrawn' then 'provider_removed'
      when 'hidden' then 'bank_account_inactive'
    end,
    provider_deleted_at = case when p_reason = 'withdrawn' then clock_timestamp() end,
    updated_at = clock_timestamp()
  where e.id = v_match.bank_expense_id
    and e.deleted_reason = 'bank_payment_matched';
  -- The user can have said something about its payee while it was hidden.
  perform public.apply_payee_answers_v1(p_held.user_id, array[v_match.bank_expense_id], true);
  return v_match.bank_expense_id;
end;
$$;

-- Matches what can be matched without asking, the best evidence first, every row
-- once. Returns the entries that hold a bank payment now.
create function public.match_bank_payments_v1(
  p_user_id uuid,
  p_from date default null,
  p_to date default null,
  p_keep_balances boolean default false
)
returns uuid[]
language plpgsql
set search_path = ''
as $$
declare
  v_pair record;
  v_taken uuid[] := '{}';
  v_matched uuid[] := '{}';
begin
  perform pg_advisory_xact_lock(hashtextextended('bank_payments:' || p_user_id::text, 0));
  for v_pair in
    select pair.*
    from public.bank_payment_pairs_v1(p_user_id, p_from, p_to) pair
    where pair.evidence is not null and pair.is_clear
    order by array_position(array['payee', 'wallet', 'habit', 'foreign_payee'], pair.evidence),
      pair.is_same_category desc, pair.days,
      -- Of two that are the same in all of this, the one the user left out when
      -- they had recorded it is this one. Else it is the one that counts, and the
      -- other stays out, as they said. Equal ones go to one account first, because
      -- the other one can be the same, connected twice.
      pair.is_left_out_since desc, pair.is_left_out, pair.own_id, pair.bank_account_id, pair.bank_id
  loop
    continue when v_pair.own_id = any(v_taken) or v_pair.bank_id = any(v_taken);
    begin
      if public.merge_bank_payment_v1(v_pair.own_id, v_pair.bank_id, v_pair.evidence, p_keep_balances) then
        v_taken := v_taken || array[v_pair.own_id, v_pair.bank_id];
        v_matched := v_matched || v_pair.own_id;
      end if;
    exception when others then
      -- One odd pair must not keep the others apart.
      if left(sqlstate, 2) = '40' then raise; end if;
      raise warning 'bank payment % not matched: %', v_pair.bank_id, sqlerrm;
    end;
  end loop;
  return v_matched;
end;
$$;

-- Entries the user has just saved: the bank can have sent their payments before.
-- Somebody else may be at the user's payments, a sync or an entry saved at the
-- same moment. With p_may_wait this waits a few seconds for them; the next sync
-- does what is left.
create function public.match_saved_entries_v1(p_user_id uuid, p_expense_ids uuid[], p_may_wait boolean default true)
returns void
language plpgsql
set search_path = ''
as $$
declare
  v_lock constant bigint := hashtextextended('bank_payments:' || p_user_id::text, 0);
  v_from date;
  v_to date;
  v_matched uuid[];
begin
  select min(own.date), max(own.date) into v_from, v_to
  from public.expenses own
  where own.id = any(p_expense_ids)
    and own.user_id = p_user_id
    and own.provider is null
    and own.deleted_at is null
    and exists (
      select 1
      from public.expenses bank
      where bank.user_id = p_user_id and bank.provider is not null and bank.bank_account_id is not null
        and bank.deleted_at is null and bank.type = own.type and bank.date between own.date - 10 and own.date + 10
        and (bank.amount_cents = own.amount_cents or upper(bank.currency) <> upper(own.currency))
    );
  if v_from is null then return; end if;

  if p_may_wait then
    perform set_config('lock_timeout', '5s', true);
    perform pg_advisory_xact_lock(v_lock);
  elsif not pg_try_advisory_xact_lock(v_lock) then
    return;
  end if;
  v_matched := public.match_bank_payments_v1(p_user_id, v_from, v_to);
  if cardinality(v_matched) > 0 then
    perform public.settle_bank_transactions_v1(p_user_id, v_matched);
  end if;
exception when lock_not_available then
  return;
end;
$$;

-- At the end of the transaction, when a split made with the entry is complete.
create function public.match_saved_entry_v1()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform public.match_saved_entries_v1(new.user_id, array[new.id], false);
  return null;
exception when others then
  -- The entry is saved either way.
  raise warning 'entry % not matched with the bank: %', new.id, sqlerrm;
  return null;
end;
$$;

create constraint trigger match_saved_entry_v1
after insert on public.expenses
deferrable initially deferred
for each row when (
  new.provider is null and new.deleted_at is null and new.is_recurring is not true
  and new.user_id is not null and new.amount_cents > 0
)
execute function public.match_saved_entry_v1();

-- An entry that holds a bank payment is deleted, its account is no longer
-- shared, or a bill turns out not to be paid by it. Only one of the two goes.
create function public.release_deleted_bank_payment_v1()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.deleted_reason = 'bank_account_inactive' then
    perform public.release_bank_payment_v1(old, 'hidden');
  elsif exists (
    select 1 from public.bank_accounts account where account.id = old.bank_account_id and account.status = 'active'
  ) and exists (
    select 1
    from public.bank_payment_matches held
    where held.expense_id = old.id
      and held.separated_at is null
      and case
        -- The user takes back that they confirmed a bill, which had made the entry.
        when new.deleted_reason = 'recurring_occurrence_unconfirmed' then held.entry ->> 'has_series' = 'true'
        -- They had seen the bank's payment before, or delete a wallet that is not
        -- the one of the account.
        else held.bank_was_first or (old.account_id is not null and new.account_id is null)
      end
  ) then
    perform public.release_bank_payment_v1(old, 'deleted');
  end if;
  return null;
end;
$$;

create trigger release_deleted_bank_payment_v1
after update of deleted_at on public.expenses
for each row when (
  old.deleted_at is null and new.deleted_at is not null
  and old.provider is not null and old.bank_account_id is not null
  and new.deleted_reason in ('user_deleted', 'recurring_occurrence_unconfirmed', 'bank_account_inactive')
)
execute function public.release_deleted_bank_payment_v1();

-- "Not the same payment", also for a pair that was only suspected. With
-- p_ask_again the user takes back what they said about that pair: it is two
-- payments that are asked about, like before.
create function public.separate_bank_payment_v1(
  p_expense_id uuid,
  p_bank_expense_id uuid default null,
  p_ask_again boolean default false
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user_id uuid := auth.uid();
  v_held public.expenses%rowtype;
  v_bank_id uuid;
begin
  if v_user_id is null then
    raise exception 'Unauthorized bank payment change' using errcode = '42501';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('bank_payments:' || v_user_id::text, 0));
  select * into v_held
  from public.expenses
  where id = p_expense_id and user_id = v_user_id and deleted_at is null
    and (household_id is null or public.is_member_of_household(household_id, v_user_id))
  for update;
  if not found then
    raise exception 'Transaction not found' using errcode = 'P0002';
  end if;

  if v_held.provider is not null then
    v_bank_id := public.release_bank_payment_v1(v_held, 'separated');
    if v_bank_id is not null then
      perform public.settle_bank_transactions_v1(v_user_id, array[v_bank_id]);
    end if;
  else
    insert into public.bank_payment_matches
      (expense_id, bank_expense_id, user_id, evidence, bank_was_first, entry, separated_at)
    select pair.own_id, pair.bank_id, v_user_id, 'user', false, '{}'::jsonb, clock_timestamp()
    from public.bank_payment_pairs_v1(v_user_id, v_held.date, v_held.date) pair
    where pair.own_id = p_expense_id and pair.bank_id = p_bank_expense_id;
    -- Also when it was said before: the app asks again when no reply had come.
    select apart.bank_expense_id into v_bank_id
    from public.bank_payment_matches apart
    where apart.expense_id = p_expense_id
      and apart.bank_expense_id = coalesce(p_bank_expense_id, apart.bank_expense_id)
      and apart.separated_at is not null
    order by apart.separated_at desc
    limit 1;
  end if;
  if p_ask_again then
    delete from public.bank_payment_matches
    where expense_id = p_expense_id and bank_expense_id = p_bank_expense_id and separated_at is not null;
  end if;
  return jsonb_build_object('expense_id', p_expense_id, 'bank_expense_id', v_bank_id);
end;
$$;

-- "The same payment", for a pair the user was asked about, or has taken apart
-- and wants back.
create function public.join_bank_payment_v1(p_expense_id uuid, p_bank_expense_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user_id uuid := auth.uid();
begin
  if v_user_id is null then
    raise exception 'Unauthorized bank payment change' using errcode = '42501';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('bank_payments:' || v_user_id::text, 0));
  if not exists (
    select 1
    from public.expenses e
    where e.id = p_expense_id and e.user_id = v_user_id and e.deleted_at is null
      and (e.household_id is null or public.is_member_of_household(e.household_id, v_user_id))
  ) then
    raise exception 'Transaction not found' using errcode = 'P0002';
  end if;
  if exists (
    select 1
    from public.bank_payment_matches held
    where held.expense_id = p_expense_id and held.bank_expense_id = p_bank_expense_id and held.separated_at is null
  ) then
    return jsonb_build_object('expense_id', p_expense_id, 'bank_expense_id', p_bank_expense_id);
  end if;
  delete from public.bank_payment_matches apart
  using public.expenses own, public.expenses bank
  where apart.expense_id = p_expense_id and apart.bank_expense_id = p_bank_expense_id
    and apart.separated_at is not null
    and own.id = apart.expense_id and bank.id = apart.bank_expense_id
    and own.household_id is not distinct from bank.household_id
    and own.type = bank.type
    and public.bank_payment_is_free_v1(bank);
  if not found and not exists (
    select 1
    from public.expenses own
    cross join lateral public.bank_payment_pairs_v1(v_user_id, own.date, own.date) pair
    where own.id = p_expense_id
      and pair.own_id = p_expense_id and pair.bank_id = p_bank_expense_id
  ) then
    raise exception 'These are not the same payment' using errcode = 'P0002';
  end if;
  if not public.merge_bank_payment_v1(p_expense_id, p_bank_expense_id, 'user') then
    raise exception 'The payment is being changed' using errcode = '40001';
  end if;
  perform public.settle_bank_transactions_v1(v_user_id, array[p_expense_id]);
  return jsonb_build_object('expense_id', p_expense_id, 'bank_expense_id', p_bank_expense_id);
end;
$$;

revoke all on function public.payee_words_v1(text) from public, anon, authenticated;
revoke all on function public.payee_name_is_in_v1(text, text) from public, anon, authenticated;
revoke all on function public.payee_names_agree_v1(text, text) from public, anon, authenticated;
revoke all on function public.payee_names_v1(public.expenses) from public, anon, authenticated;
revoke all on function public.letter_script_v1(text) from public, anon, authenticated;
revoke all on function public.bank_payment_payee_v1(text[], text[]) from public, anon, authenticated;
revoke all on function public.bank_payment_payees_v1(uuid[], uuid[]) from public, anon, authenticated;
revoke all on function public.entries_repeat_bank_v1(uuid, uuid, uuid, boolean) from public, anon, authenticated;
revoke all on function public.bank_payment_is_free_v1(public.expenses) from public, anon, authenticated;
revoke all on function public.bank_payment_pairs_v1(uuid, date, date) from public, anon, authenticated;
revoke all on function public.merge_bank_payment_v1(uuid, uuid, text, boolean) from public, anon, authenticated;
revoke all on function public.keep_words_of_entry_v1() from public, anon, authenticated;
revoke all on function public.answer_payee_of_entry_v1() from public, anon, authenticated;
revoke all on function public.set_split_expense_amount_v1(uuid, bigint) from public, anon, authenticated;
revoke all on function public.bills_follow_payments_v1(uuid[]) from public, anon, authenticated;
revoke all on function public.release_bank_payment_v1(public.expenses, text) from public, anon, authenticated;
revoke all on function public.match_bank_payments_v1(uuid, date, date, boolean) from public, anon, authenticated;
revoke all on function public.match_saved_entry_v1() from public, anon, authenticated;
revoke all on function public.match_saved_entries_v1(uuid, uuid[], boolean) from public, anon, authenticated;
grant execute on function public.match_saved_entries_v1(uuid, uuid[], boolean) to service_role;
revoke all on function public.release_deleted_bank_payment_v1() from public, anon, authenticated;
revoke all on function public.separate_bank_payment_v1(uuid, uuid, boolean) from public, anon;
revoke all on function public.join_bank_payment_v1(uuid, uuid) from public, anon;
grant execute on function public.separate_bank_payment_v1(uuid, uuid, boolean) to authenticated;
grant execute on function public.join_bank_payment_v1(uuid, uuid) to authenticated;

commit;
