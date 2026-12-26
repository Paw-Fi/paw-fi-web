import { migrationFixtureURL } from "../supabase/tests/migration-fixture.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { after, before, beforeEach, test } from "node:test";
import { PGlite } from "@electric-sql/pglite";

const user = "11111111-1111-4111-8111-111111111111";
const other = "22222222-2222-4222-8222-222222222222";
const wallet = "33333333-3333-4333-8333-333333333333";
const eurWallet = "44444444-4444-4444-8444-444444444444";
let db;
before(async () => {
  db = new PGlite();
  await db.exec(`
    create role anon; create role authenticated; create role service_role;
    create function uuid_generate_v4() returns uuid language sql as
      'select gen_random_uuid()';
    create table expenses (
      id uuid primary key default gen_random_uuid(), user_id uuid not null,
      household_id uuid, account_id uuid, category text default 'other', type text,
      amount_cents integer default 1299, currency text default 'MYR',
      wallet_capture_idempotency_key text unique, deleted_at timestamptz,
      split_group_id uuid, is_recurring boolean default false,
      parent_recurring_id uuid, updated_at timestamptz default now()
    );
    create table accounts(id uuid primary key, is_system boolean, name text,
      is_archived boolean not null default false);
    create table expense_split_groups (
      id uuid primary key default gen_random_uuid(), household_id uuid,
      expense_id uuid, payer_user_id uuid, split_type text default 'equal',
      currency text, total_amount_cents bigint, description text
    );
    create table expense_split_lines (
      split_group_id uuid, user_id uuid, amount_cents bigint, percentage numeric,
      shares integer, is_settled boolean default false,
      created_at timestamptz default now(), primary key (split_group_id, user_id)
    );
    create table split_payments (split_group_id uuid);
    -- The part of the split writer's contract the capture correction relies
    -- on: it compares the transaction with the caller's snapshot, refuses a
    -- split that has payments, and rewrites the transaction with its shares.
    -- The real function runs in automation-journeys.local.mjs.
    create function households_commit_expense_split_write_v3(
      p_actor_user_id uuid, p_expense_id uuid, p_split_group_id uuid,
      p_household_id uuid, p_payer_user_id uuid, p_split_type text,
      p_currency text, p_total_amount_cents bigint, p_description text,
      p_lines jsonb, p_expected_parent jsonb,
      p_previous_split_group_id uuid default null,
      p_target_account_id uuid default null, p_clear_account boolean default false
    ) returns jsonb language plpgsql set search_path = public as $$
    begin
      if not exists (
        select 1 from expenses e where e.id = p_expense_id and e.deleted_at is null
          and e.amount_cents = (p_expected_parent ->> 'amount_cents')::bigint
          and upper(e.currency) = upper(p_expected_parent ->> 'currency')
          and coalesce(e.household_id::text, '') = coalesce(p_expected_parent ->> 'household_id', '')
          and coalesce(e.split_group_id::text, '') = coalesce(p_expected_parent ->> 'split_group_id', '')
          and coalesce(e.account_id::text, '') = coalesce(p_expected_parent ->> 'account_id', '')
      ) then raise exception 'settlement_split_parent_changed_retry'; end if;
      if exists (select 1 from split_payments where split_group_id = p_split_group_id) then
        raise exception 'settlement_split_group_with_payments_is_immutable';
      end if;
      if (select sum(line.amount_cents) from jsonb_to_recordset(p_lines)
            as line(amount_cents bigint)) is distinct from p_total_amount_cents then
        raise exception 'settlement_data_incomplete_split_group';
      end if;
      if p_split_type = 'percentage' and (
        select bool_or(line.percentage is null)
          or abs(coalesce(sum(line.percentage), 0) - 100) > 0.01
        from jsonb_to_recordset(p_lines) as line(percentage numeric)
      ) then raise exception 'settlement_split_group_invalid_percentages'; end if;
      if p_split_type = 'shares' and not exists (
        select 1 from jsonb_to_recordset(p_lines) as line(shares integer)
        where line.shares > 0
      ) then raise exception 'settlement_split_group_invalid_shares'; end if;
      update expenses set amount_cents = p_total_amount_cents, currency = upper(p_currency),
        account_id = case when p_clear_account then null else p_target_account_id end
      where id = p_expense_id;
      update expense_split_groups set currency = upper(p_currency),
        total_amount_cents = p_total_amount_cents where id = p_split_group_id;
      update expense_split_lines stored set amount_cents = line.amount_cents,
        percentage = case when p_split_type = 'percentage' then line.percentage end,
        shares = case when p_split_type = 'shares' then line.shares end
      from jsonb_to_recordset(p_lines)
        as line(user_id uuid, amount_cents bigint, percentage numeric, shares integer)
      where stored.split_group_id = p_split_group_id and stored.user_id = line.user_id;
      return '{}'::jsonb;
    end $$;
    create table currency_rate_daily (
      base_currency text not null, rate_date date not null, rates jsonb not null,
      primary key (base_currency, rate_date)
    );
  `);
  // The claim converts with the server's own quote function.
  const pockets = await readFile(
    migrationFixtureURL("20261211100000_pockets_v2_foundation.sql"),
    "utf8",
  );
  const quoteStart = pockets.indexOf(
    "create or replace function public.pocket_fx_quote_v1(",
  );
  const quoteEnd = pockets.indexOf("$$;", quoteStart);
  assert.ok(quoteStart >= 0 && quoteEnd > quoteStart);
  await db.exec(pockets.slice(quoteStart, quoteEnd + 3));
  for (const file of [
    "20260530120000_android_wallet_capture_logical_dedup.sql",
    "20260623124717_android_wallet_capture_currency_dedup_v2.sql",
    "20261022090000_wallet_capture_claim_lifecycle.sql",
    "20261022091000_cross_source_wallet_capture_claim.sql",
    "20261201130000_wallet_capture_channel_dedup.sql",
    "20261223100000_wallet_capture_payment_identity.sql",
    "20261226080000_wallet_capture_unavailable_destination.sql",
    "20261229000100_unlabelled_ios_notification_pairing.sql",
  ]) {
    if (file === "20261022090000_wallet_capture_claim_lifecycle.sql") {
      const sourceClasses = await readFile(
        migrationFixtureURL("20260715120000_ai_android_notification_capture.sql"),
        "utf8",
      );
      const sourceClassStart = sourceClasses.indexOf(
        "create or replace function public.android_wallet_capture_source_class(",
      );
      assert.ok(sourceClassStart >= 0);
      // Preserve the current email/SMS/bank/wallet source taxonomy too.
      await db.exec(sourceClasses.slice(sourceClassStart));
      // Apply the production follow-up for this RPC; unrelated wallet snapshot
      // functions in that migration are outside this isolated fixture.
      const followup = await readFile(
        migrationFixtureURL("20260723131000_keep_unassigned_transactions_out_of_wallet_balances.sql"),
        "utf8",
      );
      const start = followup.indexOf(
        "  select pg_get_functiondef(\n    'public.claim_android_wallet_capture_event_v2",
      );
      const end = followup.indexOf("  select pg_get_functiondef(", start + 1);
      assert.ok(start >= 0 && end > start);
      await db.exec(
        `do $$ declare v_definition text; v_updated text; begin ${followup.slice(start, end)} end; $$;`,
      );
    }
    await db.exec(await readFile(migrationFixtureURL(file), "utf8"));
  }
});
after(async () => db?.close());
beforeEach(async () =>
  db.exec(`truncate wallet_capture_events, expenses, currency_rate_daily,
    expense_split_groups, expense_split_lines, split_payments, accounts cascade;
    insert into accounts(id, name) values ('${wallet}', 'Everyday'), ('${eurWallet}', 'Euro')`),
);

async function claim(key, options = {}) {
  const args = [
    options.user ?? user,
    options.scope ?? "personal",
    options.household ?? null,
    false,
    options.wallet === undefined ? wallet : options.wallet,
    options.source ?? "android_notification_listener",
    options.package ?? "bank.example",
    options.label === undefined ? "Bank" : options.label,
    key,
    key,
    options.merchant === undefined ? "佐藤商店" : options.merchant,
    options.type ?? "expense",
    options.amount ?? 1299,
    options.currency ?? "MYR",
    options.date ?? "2026-10-21",
    options.time === undefined ? "2026-10-21T12:00:00Z" : options.time,
  ];
  if (options.v3)
    args.push(null, null, options.ambiguous ?? false, options.eligible ?? true);
  // The Edge Function deployed before the report evidence existed sends none.
  const evidence = options.v3 && !options.withoutReportEvidence;
  if (evidence)
    args.push(
      options.originalAmount ?? null,
      options.originalCurrency ?? null,
      options.kind ?? null,
    );
  const { rows } = await db.query(
    `select ${options.v3 ? "claim_wallet_capture_event_v3" : "claim_android_wallet_capture_event_v2"}(
    $1::uuid,$2::text,$3::uuid,$4::boolean,$5::uuid,$6::text,$7::text,$8::text,
    $9::text,$10::text,$11::text,$12::text,$13::integer,$14::text,$15::date,
    $16::timestamptz${options.v3 ? ",$17::text,$18::text,$19::boolean,$20::boolean" : ""}${
      evidence ? ",$21::integer,$22::text,$23::text" : ""
    }) as result`,
    args,
  );
  return rows[0].result;
}
async function save(key, actor = user, fields = {}) {
  const row = {
    user_id: actor,
    wallet_capture_idempotency_key: key,
    ...fields,
  };
  const columns = Object.keys(row);
  return (
    await db.query(
      `insert into expenses(${columns.join(", ")})
    values (${columns.map((_, i) => `$${i + 1}`).join(", ")}) returning id`,
      Object.values(row),
    )
  ).rows[0].id;
}
async function event(id) {
  return (
    await db.query("select * from wallet_capture_events where id = $1", [id])
  ).rows[0];
}
async function release(id) {
  await db.query(
    "select release_android_wallet_capture_event($1, 'response_failed')",
    [id],
  );
}

const android = "android_notification_listener";
const ios = "ios_notification_shortcut";
const apple = "ios_wallet_shortcut";
const crossClaim = (key, options = {}) => claim(key, { ...options, v3: true });

for (const firstSource of [android, ios, apple]) {
  for (const secondSource of [android, ios, apple].filter(
    (s) => s !== firstSource,
  )) {
    test(`${firstSource} + ${secondSource}: pending claim retries then returns one expense`, async () => {
      const first = await crossClaim("first", { source: firstSource });
      assert.equal(first.status, "claimed");
      const pending = await crossClaim("second", { source: secondSource });
      assert.equal(pending.status, "processing");
      assert.equal(pending.claimId, first.claimId);
      const id = await save("first");
      const duplicate = await crossClaim("second", { source: secondSource });
      assert.equal(duplicate.status, "duplicate");
      assert.equal(duplicate.expenseId, id);
      assert.equal(duplicate.reason, "cross_source_wallet_capture");
      assert.equal(
        (await event(duplicate.claimId)).capture_source,
        secondSource,
      );
      const retry = await crossClaim("second", {
        source: secondSource,
        time: "2026-10-22T12:00:00Z",
      });
      assert.equal(retry.status, "duplicate");
      assert.equal(retry.expenseId, id);
      assert.equal(
        (await db.query("select count(*)::int n from expenses")).rows[0].n,
        1,
      );
    });
  }
}

test("three sources collapse to one expense; repeated purchases pair one per source", async () => {
  await crossClaim("a1", { source: apple });
  const firstId = await save("a1");
  assert.equal((await crossClaim("i1", { source: ios })).expenseId, firstId);
  assert.equal(
    (await crossClaim("d1", { source: android })).expenseId,
    firstId,
  );
  assert.equal((await crossClaim("a2", { source: apple })).status, "claimed");
  const secondId = await save("a2");
  assert.equal((await crossClaim("i2", { source: ios })).expenseId, secondId);
  assert.equal(
    (await crossClaim("d2", { source: android })).expenseId,
    secondId,
  );
  assert.notEqual(firstId, secondId);
});

test("Apple Pay plus Android bank, Android wallet and iOS notifications retain one expense", async () => {
  await crossClaim("apple", { source: apple });
  const id = await save("apple");
  assert.equal((await crossClaim("bank")).expenseId, id);
  assert.equal(
    (
      await crossClaim("wallet", {
        package: "com.google.android.apps.walletnfcrel",
      })
    ).expenseId,
    id,
  );
  assert.equal((await crossClaim("ios", { source: ios })).expenseId, id);
  assert.equal(
    (await crossClaim("bank-again", { package: " BANK.EXAMPLE " })).status,
    "claimed",
  );
});

for (const [name, different] of Object.entries({
  actor: { user: other },
  scope: { scope: "another-space" },
  wallet: { wallet: other },
  currency: { currency: "USD" },
  direction: { type: "income" },
  amount: { amount: 1300 },
  "missing timestamp": { time: null },
  "recurring template": { eligible: false },
  "outside two minutes": { time: "2026-10-21T12:02:00.001Z" },
})) {
  test(`cross-source matching preserves separate captures with different ${name}`, async () => {
    await crossClaim("first", { source: apple });
    await save("first");
    assert.equal(
      (await crossClaim("second", { source: ios, ...different })).status,
      "claimed",
    );
  });
}

for (const source of [android, ios, apple]) {
  test(`same-source purchases remain separate for ${source}`, async () => {
    await crossClaim("first", { source });
    await save("first");
    assert.equal((await crossClaim("second", { source })).status, "claimed");
  });
}

const iosPackage = "ios.notification.shortcut";
const iosApp = (label, options = {}) => ({
  source: ios,
  package: iosPackage,
  label,
  ...options,
});
const expenseCount = async () =>
  (await db.query("select count(*)::int n from expenses")).rows[0].n;

test("two iOS notification automations reporting one payment save one expense", async () => {
  await crossClaim(
    "wallet-app",
    iosApp("Wallet", {
      merchant: "holland & barrett limited",
      time: "2026-10-21T12:00:00Z",
    }),
  );
  const id = await save("wallet-app");
  const bank = await crossClaim(
    "bank-app",
    iosApp("Bank", {
      merchant: "holland barrett limi",
      time: "2026-10-21T12:00:20Z",
    }),
  );
  assert.equal(bank.status, "duplicate");
  assert.equal(bank.expenseId, id);
  assert.equal(bank.reason, "cross_source_wallet_capture");
  await assert.rejects(save("bank-app"), /claim is no longer active/);
  assert.equal(await expenseCount(), 1);
});

const channelPairs = {
  "Apple Pay then an iOS notification": [{ source: apple }, iosApp("Bank")],
  "two iOS notification apps": [iosApp("Wallet"), iosApp("Bank")],
  "an Android wallet then an Android bank": [
    { package: "com.google.android.apps.walletnfcrel" },
    { package: "bank.example" },
  ],
  "two Android bank apps": [{ package: "bank.one" }, { package: "bank.two" }],
};
for (const [pair, [firstChannel, secondChannel]] of Object.entries(
  channelPairs,
)) {
  for (const [name, firstMerchant, secondMerchant] of [
    [
      "a truncated bank descriptor",
      "holland & barrett limited",
      "holland barrett limi",
    ],
    ["a branch name", "佐藤商店", "佐藤商店 駅前"],
    ["another script", "ร้านกาแฟ", "ran kafae bangkok"],
    ["an omitted payee", "مقهى النخيل", null],
  ]) {
    test(`${pair} save one expense despite ${name}`, async () => {
      await crossClaim("first", { ...firstChannel, merchant: firstMerchant });
      const id = await save("first");
      const second = await crossClaim("second", {
        ...secondChannel,
        merchant: secondMerchant,
      });
      assert.equal(second.status, "duplicate");
      assert.equal(second.expenseId, id);
      assert.equal(await expenseCount(), 1);
    });
  }
}

test("a currency resolved from context matches the same explicit currency without rewriting it", async () => {
  await crossClaim("explicit", { source: apple });
  const id = await save("explicit");
  const inferred = await crossClaim(
    "inferred",
    iosApp("Bank", { ambiguous: true }),
  );
  assert.equal(inferred.expenseId, id);
  assert.equal(
    (
      await crossClaim(
        "other-currency",
        iosApp("Card", { currency: "USD", ambiguous: true }),
      )
    ).status,
    "claimed",
  );
  assert.equal(
    (await db.query("select currency from expenses where id = $1", [id]))
      .rows[0].currency,
    "MYR",
  );
});

test("repeat purchases through one iOS app stay separate and pair with a second app", async () => {
  await crossClaim("wallet-1", iosApp("Wallet"));
  const first = await save("wallet-1");
  assert.equal((await crossClaim("bank-1", iosApp("Bank"))).expenseId, first);
  assert.equal(
    (await crossClaim("wallet-2", iosApp("Wallet"))).status,
    "claimed",
  );
  const second = await save("wallet-2");
  assert.equal((await crossClaim("bank-2", iosApp("Bank"))).expenseId, second);
  assert.equal(
    (await crossClaim("bank-3", iosApp(" Bank "))).status,
    "claimed",
  );
  assert.notEqual(first, second);
});

test("two distinct unlabelled iOS events of the same or unknown kind stay independent", async () => {
  for (const [index, kind] of ["activity_alert", null].entries()) {
    const report = iosApp(null, { merchant: null, kind, amount: 4491 + index, currency: "CNY" });
    const first = await capture("first-" + index, report);
    assert.equal((await crossClaim("first-" + index, report)).expenseId, first);
    const second = await capture("second-" + index, report);
    assert.notEqual(first, second);
  }
  assert.equal(await expenseCount(), 4);
});

const unlabelled = (kind, seconds, fields = {}) => iosApp(null, {
  merchant: null, kind, amount: 4491, currency: "CNY",
  time: new Date(Date.parse("2026-10-21T12:00:00Z") + seconds * 1000).toISOString(),
  ...fields,
});

for (const [first, second] of [
  ["activity_alert", "account_movement"],
  ["account_movement", "activity_alert"],
]) {
  for (const gap of [15, 30, 30.001, 31]) {
    test(`unlabelled iOS: ${first} received first, ${gap}s between captures`, async () => {
      // The second report can be the earlier one in the original queue.
      const reverse = first === "account_movement";
      const lead = unlabelled(first, reverse ? gap : 0);
      const follow = unlabelled(second, reverse ? 0 : gap, { label: "  " });
      const id = await capture("lead", lead);
      await db.exec("update wallet_capture_events set created_at = now() - interval '1 day'");
      if (gap <= 30) {
        const pair = await crossClaim("follow", follow);
        assert.equal(pair.status, "duplicate");
        assert.equal(pair.expenseId, id);
        assert.equal((await crossClaim("follow", follow)).expenseId, id);
      } else {
        const next = await capture("follow", follow);
        assert.notEqual(next, id);
        assert.equal((await crossClaim("follow", follow)).expenseId, next);
      }
      assert.equal((await crossClaim("lead", lead)).expenseId, id);
      assert.equal(await expenseCount(), gap <= 30 ? 1 : 2);
    });
  }
}

test("unlabelled iOS pairs two real equal-price purchases one report each, including pending delivery", async () => {
  const first = unlabelled("activity_alert", 0);
  const card = unlabelled("account_movement", 4);
  const pending = await crossClaim("first", first);
  const waiting = await crossClaim("card", card);
  assert.equal(waiting.status, "processing");
  assert.equal(waiting.claimId, pending.claimId);
  const id = await save("first", user, { account_id: wallet, amount_cents: 4491, currency: "CNY" });
  const next = await capture("next", unlabelled("activity_alert", 15));
  assert.notEqual(next, id);
  assert.equal((await crossClaim("card", card)).expenseId, id);
  assert.equal((await crossClaim("another", unlabelled("account_movement", 19))).expenseId, next);
  assert.equal(await expenseCount(), 2);
});

test("unlabelled iOS requires the same financial identity and two known kinds", async () => {
  await capture("first", unlabelled("activity_alert", 0));
  for (const [index, fields] of [
    { user: other }, { scope: "another" }, { household: space },
    { wallet: eurWallet }, { amount: 4492 }, { type: "income" },
    { currency: "USD", originalAmount: 4491, originalCurrency: "CNY" },
    { kind: null }, { kind: "invalid" }, { time: null },
  ].entries()) {
    const result = await crossClaim("different-" + index, unlabelled("account_movement", 10, fields));
    assert.equal(result.status, "claimed", "different field " + index);
    await release(result.claimId);
  }
  assert.equal(await expenseCount(), 1);
});

test("an iOS notification without an app label matches once per complementary kind", async () => {
  await crossClaim("first", iosApp(null, { kind: "activity_alert" }));
  const id = await save("first");
  const second = iosApp("  ", { kind: "account_movement" });
  assert.equal((await crossClaim("second", second)).expenseId, id);
  assert.equal((await crossClaim("third", second)).status, "claimed");
  assert.equal((await crossClaim("labelled", iosApp("Bank"))).expenseId, id);
});

test("a second app on the same source waits for the first app's pending save", async () => {
  const first = await crossClaim("wallet-app", iosApp("Wallet"));
  const pending = await crossClaim("bank-app", iosApp("Bank"));
  assert.equal(pending.status, "processing");
  assert.equal(pending.claimId, first.claimId);
  const id = await save("wallet-app");
  assert.equal((await crossClaim("bank-app", iosApp("Bank"))).expenseId, id);
});

test("a repeat through one Android app is not absorbed by another app's expense", async () => {
  await crossClaim("bank-one", { package: "bank.one" });
  const id = await save("bank-one");
  assert.equal(
    (await crossClaim("bank-two", { package: "bank.two" })).expenseId,
    id,
  );
  assert.equal(
    (await crossClaim("bank-one-again", { package: "bank.one" })).status,
    "claimed",
  );
  const second = await save("bank-one-again");
  assert.equal(
    (await crossClaim("bank-two-again", { package: "bank.two" })).expenseId,
    second,
  );
  assert.equal(
    (await crossClaim("bank-two-third", { package: "bank.two" })).status,
    "claimed",
  );
  assert.notEqual(id, second);
});

test("cross-source two-minute boundary and midnight are inclusive", async () => {
  await crossClaim("first", { source: apple, time: "2026-10-21T23:59:00Z" });
  const id = await save("first");
  const result = await crossClaim("second", {
    source: ios,
    date: "2026-10-22",
    time: "2026-10-22T00:01:00Z",
  });
  assert.equal(result.expenseId, id);
});

test("failed claims can be retried by another source without dropping a purchase", async () => {
  const first = await crossClaim("first", { source: apple });
  await release(first.claimId);
  const second = await crossClaim("second", { source: ios });
  assert.equal(second.status, "claimed");
  const id = await save("second");
  assert.equal((await crossClaim("first", { source: apple })).expenseId, id);
});

test("Android wallet/bank reports match without weakening wallet scoping", async () => {
  await crossClaim("bank");
  const id = await save("bank");
  const match = await crossClaim("google-wallet", {
    package: "com.google.android.apps.walletnfcrel",
  });
  assert.equal(match.status, "duplicate");
  assert.equal(match.expenseId, id);
  assert.equal(match.reason, "cross_source_wallet_capture");
  assert.equal(
    (await crossClaim("ios-other-wallet", { source: ios, wallet: other }))
      .status,
    "claimed",
  );
});

test("legacy attribution is not guessed and cross-source matching does not rewrite currency", async () => {
  await claim("legacy");
  await save("legacy");
  assert.equal(
    (await crossClaim("new-ios", { source: ios })).status,
    "claimed",
  );
  await save("new-ios");
  assert.equal(
    (
      await crossClaim("new-android", {
        currency: "USD",
        ambiguous: true,
        package: "com.google.android.apps.walletnfcrel",
      })
    ).status,
    "claimed",
  );
  const row = (
    await db.query(
      "select currency from expenses where wallet_capture_idempotency_key = 'new-ios'",
    )
  ).rows[0];
  assert.equal(row.currency, "MYR");
});

test("legacy Android ambiguous-currency correction retains its existing behavior", async () => {
  await crossClaim("ambiguous-bank", { ambiguous: true });
  const id = await save("ambiguous-bank");
  const result = await crossClaim("explicit-wallet", {
    currency: "USD",
    package: "com.google.android.apps.walletnfcrel",
  });
  assert.equal(result.status, "duplicate");
  assert.equal(result.expenseId, id);
  assert.equal(result.currency, "USD");
  assert.equal(
    (await db.query("select account_id from expenses where id = $1", [id]))
      .rows[0].account_id,
    wallet,
  );
});

test("unassigned captures match only other unassigned captures", async () => {
  await crossClaim("first", { source: apple, wallet: null });
  const id = await save("first");
  assert.equal(
    (await crossClaim("assigned", { source: ios })).status,
    "claimed",
  );
  assert.equal(
    (await crossClaim("unassigned", { source: ios, wallet: null })).expenseId,
    id,
  );
});

test("cross-source claim is service-only and rejects invalid identities", async () => {
  const signature =
    "claim_wallet_capture_event_v3(uuid,text,uuid,boolean,uuid,text,text,text,text,text,text,text,integer,text,date,timestamptz,text,text,boolean,boolean,integer,text,text)";
  // One definition: a call by argument name must never be ambiguous.
  assert.equal(
    (
      await db.query(
        "select count(*)::int n from pg_proc where proname = 'claim_wallet_capture_event_v3'",
      )
    ).rows[0].n,
    1,
  );
  for (const role of ["anon", "authenticated", "service_role"]) {
    const row = (
      await db.query("select has_function_privilege($1,$2,'EXECUTE') allowed", [
        role,
        signature,
      ])
    ).rows[0];
    assert.equal(row.allowed, role === "service_role");
  }
  await assert.rejects(
    crossClaim("bad", { source: "manual" }),
    /Invalid wallet capture source/,
  );
  await assert.rejects(
    crossClaim("bad", { amount: 0 }),
    /Invalid wallet capture identity/,
  );
});

test("expired worker cannot insert after another source takes over", async () => {
  const expired = await crossClaim("expired", { source: apple });
  await db.query(
    "update wallet_capture_events set created_at = now() - interval '11 minutes' where id = $1",
    [expired.claimId],
  );
  const takeover = await crossClaim("takeover", { source: ios });
  assert.equal(takeover.status, "claimed");
  await assert.rejects(save("expired"), /claim is no longer active/);
  const id = await save("takeover");
  assert.equal((await crossClaim("expired", { source: apple })).expenseId, id);
});

test("released workers cannot insert and duplicate aliases cannot create another expense", async () => {
  const first = await crossClaim("released", { source: apple });
  await release(first.claimId);
  await assert.rejects(save("released"), /claim is no longer active/);
  await crossClaim("owner", { source: ios });
  await save("owner");
  await crossClaim("alias", { source: apple });
  await assert.rejects(save("alias"), /claim is no longer active/);
});

test("expense insert commits capture ownership before application finalization", async () => {
  const first = await claim("first");
  assert.equal(first.status, "claimed");
  const id = await save("first");
  assert.equal((await event(first.claimId)).expense_id, id);
  assert.equal((await event(first.claimId)).status, "saved");
  await release(first.claimId);
  assert.equal((await event(first.claimId)).status, "saved");
  const retry = await claim("first");
  assert.equal(retry.status, "duplicate");
  assert.equal(retry.expenseId, id);
});

test("cross-app retry sees the saved expense even if application finalization never ran", async () => {
  await claim("bank");
  const id = await save("bank");
  const second = await claim("wallet", {
    package: "com.google.android.apps.walletnfcrel",
  });
  assert.equal(second.status, "duplicate");
  assert.equal(second.expenseId, id);
  assert.equal(
    (await db.query("select count(*)::int n from expenses")).rows[0].n,
    1,
  );
});

test("household-style transaction rollback also rolls back claim finalization", async () => {
  const first = await claim("rollback");
  await db.exec("begin");
  await save("rollback");
  assert.equal((await event(first.claimId)).status, "saved");
  await db.exec("rollback");
  assert.equal((await event(first.claimId)).status, "processing");
  await release(first.claimId);
  assert.equal((await event(first.claimId)).status, "failed");
  assert.equal((await claim("rollback")).status, "claimed");
});

test("late finalizer can attach its result but cannot attach another expense", async () => {
  const first = await claim("first");
  const id = await save("first");
  await db.query("select finalize_android_wallet_capture_event($1,$2,$3)", [
    first.claimId,
    id,
    { success: true },
  ]);
  assert.deepEqual((await event(first.claimId)).result, { success: true });
  const unrelated = await save("unrelated");
  await db.query("select finalize_android_wallet_capture_event($1,$2,$3)", [
    first.claimId,
    unrelated,
    { wrong: true },
  ]);
  assert.equal((await event(first.claimId)).expense_id, id);
  assert.deepEqual((await event(first.claimId)).result, { success: true });
});

test("release recovers pre-migration committed rows instead of reopening claims", async () => {
  const first = await claim("legacy");
  await db.exec(
    "alter table expenses disable trigger wallet_capture_saved_on_insert",
  );
  let id;
  try {
    id = await save("legacy");
  } finally {
    await db.exec(
      "alter table expenses enable trigger wallet_capture_saved_on_insert",
    );
  }
  await release(first.claimId);
  assert.equal((await event(first.claimId)).status, "saved");
  assert.equal((await event(first.claimId)).expense_id, id);
});

test("an expense from another actor cannot finalize or recover a claim", async () => {
  const first = await claim("actor-key");
  const id = await save("actor-key", other);
  assert.equal((await event(first.claimId)).status, "processing");
  await db.query("select finalize_android_wallet_capture_event($1,$2)", [
    first.claimId,
    id,
  ]);
  assert.equal((await event(first.claimId)).status, "processing");
  await release(first.claimId);
  assert.equal((await event(first.claimId)).status, "failed");
});

test("ordinary inserts and same-priced purchases retain their existing behavior", async () => {
  await save(null);
  await claim("first");
  await save("first");
  assert.equal((await claim("second")).status, "claimed");
  assert.equal(
    (await claim("another-user", { user: other })).status,
    "claimed",
  );
  assert.equal(
    (await claim("another-space", { scope: "other-space" })).status,
    "claimed",
  );
});

test("near-midnight matches share the same date-independent lock expression in both RPCs", async () => {
  // PGlite has one session: validates SQL and queued claim behavior, not
  // simultaneous PostgreSQL connections or production lock contention.
  const { rows } = await db.query(`select pg_get_functiondef(oid) as definition
    from pg_proc where proname in ('claim_android_wallet_capture_event', 'claim_android_wallet_capture_event_v2')`);
  const locks = rows.map(
    ({ definition }) =>
      definition.match(/v_lock_key := concat_ws\([\s\S]*?\);/i)[0],
  );
  assert.equal(locks.length, 2);
  assert.equal(locks[0], locks[1]);
  assert.equal(locks[0].includes("p_transaction_date"), false);
  await claim("before-midnight", { time: "2026-10-21T23:59:55Z" });
  const second = await claim("after-midnight", {
    date: "2026-10-22",
    time: "2026-10-22T00:00:05Z",
    package: "com.google.android.apps.walletnfcrel",
  });
  assert.equal(second.status, "processing");
});

test("released ineligible v3 claims cannot be used by a delayed worker", async () => {
  const first = await crossClaim("released-unknown", {
    source: ios,
    eligible: false,
  });
  await release(first.claimId);
  await assert.rejects(save("released-unknown"), /claim is no longer active/);
});

test("legacy Android match through v3 cannot reopen an expired worker's insert", async () => {
  const first = await crossClaim("old-bank");
  await db.query(
    "update wallet_capture_events set created_at = now() - interval '11 minutes' where id = $1",
    [first.claimId],
  );
  await crossClaim("new-wallet", {
    package: "com.google.android.apps.walletnfcrel",
  });
  const id = await save("new-wallet");
  const alias = await crossClaim("old-bank");
  assert.equal(alias.expenseId, id);
  await assert.rejects(save("old-bank"), /claim is no longer active/);
});

const channels = [
  { source: apple, package: "apple-wallet" },
  { source: ios, package: "bank.example" },
  { source: android, package: "bank.example" },
  { source: android, package: "com.google.android.apps.walletnfcrel" },
];
function permutations(items) {
  if (!items.length) return [[]];
  return items.flatMap((item, i) =>
    permutations(items.filter((_, j) => i !== j)).map((rest) => [
      item,
      ...rest,
    ]),
  );
}
for (const order of permutations(channels)) {
  test(`two identical purchases keep one expense each in channel order ${order.map((c) => c.source + ":" + c.package).join(" > ")}`, async () => {
    const ids = [];
    for (let purchase = 0; purchase < 2; purchase++) {
      for (const [i, channel] of order.entries()) {
        const key = `purchase-${purchase}-channel-${i}`;
        const result = await crossClaim(key, channel);
        if (i === 0) {
          assert.equal(result.status, "claimed");
          ids.push(await save(key));
        } else {
          assert.equal(result.status, "duplicate");
          assert.equal(result.expenseId, ids[purchase]);
        }
      }
    }
    assert.notEqual(ids[0], ids[1]);
    assert.equal(
      (await db.query("select count(*)::int n from expenses")).rows[0].n,
      2,
    );
  });
}

// ─── One payment, however it is reported (owner decisions, 2026-12-23) ───────

const day = "2026-10-21";
// Units of each currency for one US dollar: PLN 71.00 is EUR 16.09.
const publishedRates = { USD: 1, EUR: 0.92, PLN: 4.06, CNY: 7.1, ARS: 1000 };
const publishRates = (date = day) =>
  db.query(
    "insert into currency_rate_daily(base_currency, rate_date, rates) values ('USD', $1, $2)",
    [date, publishedRates],
  );
// A purchase abroad: Apple Pay shows the amount at the till, the bank's
// notification shows the amount it charged to the account.
const till = (options = {}) => ({
  source: apple,
  amount: 7100,
  currency: "PLN",
  wallet: null,
  ...options,
});
const bank = (options = {}) =>
  iosApp("Revolut", {
    amount: 1609,
    currency: "EUR",
    wallet: eurWallet,
    ...options,
  });
const stating = (originalAmount, originalCurrency) => ({
  originalAmount,
  originalCurrency,
});
const bankStatingTill = (options = {}) =>
  bank({ ...stating(7100, "PLN"), ...options });
const bothOrders = [
  ["the till's report then the bank's", "till", "bank"],
  ["the bank's report then the till's", "bank", "till"],
];
const charged = {
  amount_cents: 1609,
  currency: "EUR",
  account_id: eurWallet,
  original_amount_cents: 7100,
  original_currency: "PLN",
};

// Claims a report and saves it as the handler does: in the reported amount,
// currency and wallet, with an original amount the claim did not question.
async function capture(key, report) {
  const claimed = await crossClaim(key, report);
  assert.equal(claimed.status, "claimed");
  return save(key, user, {
    amount_cents: report.amount ?? 1299,
    currency: report.currency ?? "MYR",
    account_id: report.wallet === undefined ? wallet : report.wallet,
    household_id: report.household ?? null,
    ...(report.originalAmount && !claimed.originalAmountUnconfirmed
      ? {
          original_amount_cents: report.originalAmount,
          original_currency: report.originalCurrency,
        }
      : {}),
  });
}
const stored = async (id) =>
  (
    await db.query(
      `select amount_cents, currency, account_id,
        original_amount_cents::int as original_amount_cents, original_currency
      from expenses where id = $1`,
      [id],
    )
  ).rows[0];
const claimOf = async (key) =>
  (
    await db.query(
      "select * from wallet_capture_events where exact_event_key = $1",
      [key],
    )
  ).rows[0];

for (const [order, first, second] of bothOrders) {
  test(`a purchase abroad is one transaction in the charged amount: ${order}`, async () => {
    await publishRates();
    const reports = { till: till(), bank: bankStatingTill() };
    const id = await capture(first, reports[first]);
    const duplicate = await crossClaim(second, reports[second]);
    assert.equal(duplicate.status, "duplicate");
    assert.equal(duplicate.expenseId, id);
    assert.equal(duplicate.reason, "cross_source_wallet_capture");
    assert.equal(duplicate.evidence, "stated_original_amount");
    // Only the bank's report can correct a transaction saved at the till.
    assert.equal(duplicate.chargedAmountApplied, second === "bank");
    assert.equal(duplicate.amountCents, 1609);
    assert.equal(duplicate.currency, "EUR");
    assert.deepEqual(await stored(id), charged);
    assert.equal(await expenseCount(), 1);
    await assert.rejects(save(second), /claim is no longer active/);
  });
}

test("a stated amount joins two reports without any published exchange rate", async () => {
  const id = await capture("till", till());
  const duplicate = await crossClaim("bank", bankStatingTill());
  assert.equal(duplicate.expenseId, id);
  assert.equal(duplicate.chargedAmountApplied, true);
  assert.deepEqual(await stored(id), charged);
});

test("a corrected transaction is still found by the till's retry and by other apps", async () => {
  const id = await capture("till", till());
  await crossClaim("bank", bankStatingTill());
  const retry = await crossClaim("till", till());
  assert.equal(retry.reason, "exact_event_key");
  assert.equal(retry.expenseId, id);
  assert.equal(retry.amountCents, 1609);
  assert.equal(retry.currency, "EUR");
  // One more app reports the amount at the till, another the charge.
  const tillAgain = await crossClaim("wallet-app", {
    package: "wallet.example",
    amount: 7100,
    currency: "PLN",
    wallet: null,
  });
  assert.equal(tillAgain.expenseId, id);
  assert.equal(tillAgain.chargedAmountApplied, false);
  const chargeAgain = await crossClaim(
    "card-app",
    iosApp("Card", { amount: 1609, currency: "EUR", wallet: eurWallet }),
  );
  assert.equal(chargeAgain.expenseId, id);
  assert.equal(chargeAgain.evidence, "same_amount");
  assert.deepEqual(await stored(id), charged);
  assert.equal(await expenseCount(), 1);
});

test("a report in the other currency waits for the first report's pending save", async () => {
  const first = await crossClaim("till", till());
  const pending = await crossClaim("bank", bankStatingTill());
  assert.equal(pending.status, "processing");
  assert.equal(pending.claimId, first.claimId);
  const id = await save("till", user, {
    amount_cents: 7100,
    currency: "PLN",
    account_id: null,
  });
  assert.equal((await crossClaim("bank", bankStatingTill())).expenseId, id);
  assert.deepEqual(await stored(id), charged);
});

test("a refund abroad reported in two currencies is one income", async () => {
  const id = await capture("till", till({ type: "income" }));
  const duplicate = await crossClaim(
    "bank",
    bankStatingTill({ type: "income" }),
  );
  assert.equal(duplicate.expenseId, id);
  assert.deepEqual(await stored(id), charged);
});

for (const [name, change] of [
  ["its amount was edited", "amount_cents = 7000"],
  ["it was moved to a wallet", `account_id = '${wallet}'`],
  ["it is split between members", "split_group_id = gen_random_uuid()"],
  ["it was deleted", "deleted_at = now()"],
  ["it became a recurring template", "is_recurring = true"],
  ["it is a recurring payment", "parent_recurring_id = gen_random_uuid()"],
  [
    "it already carries an original amount",
    "original_amount_cents = 500, original_currency = 'USD'",
  ],
]) {
  test(`the bank's report joins a transaction saved at the till without rewriting it when ${name}`, async () => {
    const id = await capture("till", till());
    await db.exec(`update expenses set ${change} where id = '${id}'`);
    const before = await stored(id);
    const duplicate = await crossClaim("bank", bankStatingTill());
    assert.equal(duplicate.status, "duplicate");
    assert.equal(duplicate.expenseId, id);
    assert.equal(duplicate.chargedAmountApplied, false);
    // Only a split transaction is left to the step that rewrites its shares.
    assert.equal(
      duplicate.chargedAmountDeferred,
      name === "it is split between members",
    );
    assert.equal(duplicate.currency, "PLN");
    assert.deepEqual(await stored(id), before);
    // The owning claim still describes the report that was saved.
    assert.equal((await claimOf("till")).currency, "PLN");
    assert.equal(await expenseCount(), 1);
  });
}

test("a guard that refuses the correction leaves the first report's amount and still records the duplicate", async () => {
  const id = await capture("till", till());
  await db.exec(`
    create function refuse_amount_change() returns trigger language plpgsql as
      $$ begin raise exception 'refused by a guard'; end; $$;
    create trigger refuse_amount_change before update of amount_cents on expenses
      for each row execute function refuse_amount_change();
  `);
  try {
    const duplicate = await crossClaim("bank", bankStatingTill());
    assert.equal(duplicate.status, "duplicate");
    assert.equal(duplicate.expenseId, id);
    assert.equal(duplicate.chargedAmountApplied, false);
    assert.equal((await event(duplicate.claimId)).status, "duplicate");
    assert.equal((await stored(id)).currency, "PLN");
    assert.equal((await claimOf("till")).currency, "PLN");
  } finally {
    await db.exec(`
      drop trigger refuse_amount_change on expenses;
      drop function refuse_amount_change();
    `);
  }
});

for (const [name, different] of Object.entries({
  "another person": { user: other },
  "another Space": { scope: "another-space" },
  "the other direction": { type: "income" },
  "a recurring template": { eligible: false },
  "more than two minutes apart": { time: "2026-10-21T12:02:00.001Z" },
})) {
  test(`a stated amount does not join a report from ${name}`, async () => {
    await capture("till", till());
    const second = await crossClaim("bank", bankStatingTill(different));
    assert.equal(second.status, "claimed");
    assert.equal((await claimOf("till")).currency, "PLN");
  });
}

for (const [order, first, second] of bothOrders) {
  test(`a stated amount that is not the other report's amount is another payment: ${order}`, async () => {
    await publishRates();
    // EUR 16.09 is within 5% of PLN 73.00, but the bank says PLN 71.00.
    const reports = { till: till({ amount: 7300 }), bank: bankStatingTill() };
    const ids = {};
    ids[first] = await capture(first, reports[first]);
    ids[second] = await capture(second, reports[second]);
    // The till's report of the PLN 71.00 payment belongs to the bank's.
    const tillOfBank = await crossClaim("till-71", till());
    assert.equal(tillOfBank.status, "duplicate");
    assert.equal(tillOfBank.expenseId, ids.bank);
    assert.equal(await expenseCount(), 2);
  });

  test(`a figure the exchange rate contradicts is not taken as the original amount: ${order}`, async () => {
    await publishRates();
    // The notice also shows a PLN 1,250.00 balance, read as the original.
    const reports = { till: till(), bank: bank(stating(125000, "PLN")) };
    const id = await capture(first, reports[first]);
    const duplicate = await crossClaim(second, reports[second]);
    assert.equal(duplicate.expenseId, id);
    assert.equal(duplicate.evidence, "exchange_rate");
    assert.equal(duplicate.chargedAmountApplied, false);
    assert.equal((await stored(id)).original_amount_cents, null);
    assert.equal(await expenseCount(), 1);
  });

  test(`a card rate far from the published one still joins reports that state the same amount: ${order}`, async () => {
    await publishRates();
    // Published: ARS 20,000.00 is EUR 18.40. The card charged EUR 9.20.
    const reports = {
      till: till({ amount: 2000000, currency: "ARS" }),
      bank: bank({ amount: 920, ...stating(2000000, "ARS") }),
    };
    const id = await capture(first, reports[first]);
    const duplicate = await crossClaim(second, reports[second]);
    assert.equal(duplicate.expenseId, id);
    assert.equal(duplicate.evidence, "stated_original_amount");
    assert.deepEqual(await stored(id), {
      amount_cents: 920,
      currency: "EUR",
      account_id: eurWallet,
      original_amount_cents: 2000000,
      original_currency: "ARS",
    });
    assert.equal(await expenseCount(), 1);
  });

  test(`reports in two currencies that agree at the exchange rate are one transaction, left as first saved: ${order}`, async () => {
    await publishRates();
    const reports = { till: till(), bank: bank() };
    const id = await capture(first, reports[first]);
    const saved = await stored(id);
    const duplicate = await crossClaim(second, reports[second]);
    assert.equal(duplicate.status, "duplicate");
    assert.equal(duplicate.expenseId, id);
    assert.equal(duplicate.reason, "cross_source_wallet_capture");
    assert.equal(duplicate.evidence, "exchange_rate");
    assert.equal(duplicate.chargedAmountApplied, false);
    assert.equal(duplicate.currency, reports[first].currency);
    assert.deepEqual(await stored(id), saved);
    assert.equal(saved.original_amount_cents, null);
    assert.equal(await expenseCount(), 1);
  });
}

test("the claim tells the handler when the exchange rate contradicts a stated amount", async () => {
  const balance = { amount: 2500, ...stating(125000, "PLN") };
  assert.equal(
    (await crossClaim("no-rate", bank(balance))).originalAmountUnconfirmed,
    false,
  );
  await db.exec("truncate wallet_capture_events cascade");
  await publishRates();
  assert.equal(
    (await crossClaim("agrees", bankStatingTill())).originalAmountUnconfirmed,
    false,
  );
  assert.equal(
    (await crossClaim("ios", { ...bank(balance), label: "Card" }))
      .originalAmountUnconfirmed,
    true,
  );
  const androidClaim = await crossClaim("android", {
    currency: "EUR",
    wallet: eurWallet,
    time: "2026-10-21T13:00:00Z",
    ...balance,
  });
  assert.equal(androidClaim.status, "claimed");
  assert.equal(androidClaim.originalAmountUnconfirmed, true);
  // Still recorded on the claim: a report showing exactly it would confirm it.
  assert.equal((await event(androidClaim.claimId)).original_amount_cents, 125000);
});

test("a rate from a week before the payment still joins reports in two currencies", async () => {
  await publishRates("2026-10-14");
  const id = await capture("till", till());
  assert.equal((await crossClaim("bank", bank())).expenseId, id);
});

for (const [name, prepare, first, second] of [
  ["they are more than 5% apart", publishRates, till(), bank({ amount: 1700 })],
  ["no exchange rate is published", async () => {}, till(), bank()],
  [
    "the nearest earlier rate is more than a week old",
    () => publishRates("2026-10-13"),
    till(),
    bank(),
  ],
  [
    "the nearest later rate is more than a week away",
    () => publishRates("2026-10-29"),
    till(),
    bank(),
  ],
  [
    "they come through one app, even as two kinds of notice",
    publishRates,
    iosApp("Revolut", {
      amount: 7100,
      currency: "PLN",
      wallet: null,
      kind: "payment_confirmation",
    }),
    bank({ kind: "account_movement" }),
  ],
  [
    "they are more than two minutes apart",
    publishRates,
    till(),
    bank({ time: "2026-10-21T12:02:00.001Z" }),
  ],
  ["they are in different Spaces", publishRates, till(), bank({ scope: "another-space" })],
  ["one is an expense and one an income", publishRates, till(), bank({ type: "income" })],
]) {
  test(`reports in two currencies stay two transactions when ${name}`, async () => {
    await prepare();
    await capture("till", first);
    assert.equal((await crossClaim("bank", second)).status, "claimed");
  });
}

for (const [name, bankReport] of [
  ["an exchange-rate match", bank],
  ["a stated amount", bankStatingTill],
]) {
  test(`two purchases abroad of one amount keep one transaction each with ${name}`, async () => {
    await publishRates();
    const ids = [];
    for (const purchase of [0, 1]) {
      const time = `2026-10-21T12:00:${purchase ? "40" : "00"}Z`;
      ids.push(await capture(`till-${purchase}`, till({ time })));
      const duplicate = await crossClaim(
        `bank-${purchase}`,
        bankReport({ time }),
      );
      assert.equal(duplicate.status, "duplicate");
      assert.equal(duplicate.expenseId, ids[purchase]);
    }
    assert.notEqual(ids[0], ids[1]);
    assert.equal(await expenseCount(), 2);
  });
}

// One app, two notices about one payment: a transaction alert and a card or
// balance notice. Only what each notice is about tells them from a repeat.
const noticesOn = {
  "an iPhone": (kind, options = {}) =>
    iosApp("支付宝", { amount: 3500, currency: "CNY", kind, ...options }),
  "an Android phone": (kind, options = {}) => ({
    package: "pay.example",
    label: "支付宝",
    amount: 3500,
    currency: "CNY",
    kind,
    ...options,
  }),
};
const at = (seconds) => ({ time: `2026-10-21T12:00:${seconds}Z` });
for (const [device, notice] of Object.entries(noticesOn)) {
  for (const [first, second] of [
    ["activity_alert", "account_movement"],
    ["account_movement", "activity_alert"],
  ]) {
    test(`one debit, two credits on ${device} with ${first} first, overlap and lost response`, async () => {
      const payment = (kind, fields) => notice(kind, {
        amount: 4491, household: space, scope: "space", ambiguous: true, ...fields,
      });
      const lead = payment(first);
      const follow = payment(second);
      const owner = await crossClaim("lead", lead);
      assert.equal(owner.status, "claimed");
      assert.equal((await crossClaim("follow", follow)).status, "processing");
      const debit = await save("lead", user, {
        amount_cents: 4491, currency: "CNY", account_id: wallet, household_id: space, type: "expense",
      });
      // Lose the HTTP response after the insert, before application finalization.
      for (const [key, report] of [["lead", lead], ["follow", follow], ["follow", follow]]) {
        const replay = await crossClaim(key, report);
        assert.equal(replay.status, "duplicate");
        assert.equal(replay.expenseId, debit);
        assert.equal((await claimOf(key)).report_kind, report.kind);
      }
      for (const amount of [41, 4491]) {
        const key = "refund-" + amount;
        const credit = payment(first, { type: "income", amount });
        assert.equal((await crossClaim(key, credit)).status, "claimed");
        const id = await save(key, user, {
          amount_cents: amount, currency: "CNY", account_id: wallet, household_id: space, type: "income",
        });
        assert.notEqual(id, debit);
        assert.equal((await crossClaim(key, credit)).expenseId, id);
      }
      const { rows } = await db.query(
        "select type, amount_cents, currency, account_id, user_id, household_id from expenses order by type, amount_cents",
      );
      assert.deepEqual(rows, [["expense", 4491], ["income", 41], ["income", 4491]].map(
        ([type, amount_cents]) => ({ type, amount_cents, currency: "CNY",
          account_id: wallet, user_id: user, household_id: space }),
      ));
    });
  }

  test(`two kinds of notice from one app on ${device} about one payment save one transaction`, async () => {
    const id = await capture("payment", notice("payment_confirmation"));
    for (const [key, kind] of [
      ["card", "account_movement"],
      ["alert", "activity_alert"],
    ]) {
      const duplicate = await crossClaim(key, notice(kind));
      assert.equal(duplicate.status, "duplicate");
      assert.equal(duplicate.expenseId, id);
      assert.equal(duplicate.reason, "cross_source_wallet_capture");
      assert.equal(duplicate.evidence, "same_amount");
      assert.equal((await event(duplicate.claimId)).report_kind, kind);
      await assert.rejects(save(key), /claim is no longer active/);
    }
    assert.equal(await expenseCount(), 1);
  });

  test(`a second kind of notice from one app on ${device} waits for the first notice's pending save`, async () => {
    const first = await crossClaim("payment", notice("payment_confirmation"));
    const pending = await crossClaim("card", notice("account_movement"));
    assert.equal(pending.status, "processing");
    assert.equal(pending.claimId, first.claimId);
  });

  for (const [name, first, second] of [
    ["the same kind of notice", "payment_confirmation", "payment_confirmation"],
    ["a first notice whose kind was not read", null, "account_movement"],
    ["a second notice whose kind was not read", "payment_confirmation", null],
    ["a kind the claim does not know", "payment_confirmation", "balance_notice"],
  ]) {
    test(`one app on ${device} reporting twice with ${name} is two purchases`, async () => {
      await capture("first", notice(first));
      assert.equal(
        (await crossClaim("second", notice(second))).status,
        "claimed",
      );
    });
  }

  for (const [name, order] of [
    ["one after the other", ["payment-1", "card-1", "payment-2", "card-2"]],
    ["both paid before either card notice", ["payment-1", "payment-2", "card-1", "card-2"]],
  ]) {
    test(`two same-priced purchases through one app on ${device}, each reported twice, keep one transaction each: ${name}`, async () => {
      const reports = {
        "payment-1": notice("payment_confirmation", at("00")),
        "card-1": notice("account_movement", at("01")),
        "payment-2": notice("payment_confirmation", at("40")),
        "card-2": notice("account_movement", at("41")),
      };
      const ids = {};
      for (const key of order) {
        const purchase = key.slice(-1);
        if (key.startsWith("payment")) {
          ids[purchase] = await capture(key, reports[key]);
        } else {
          const duplicate = await crossClaim(key, reports[key]);
          assert.equal(duplicate.status, "duplicate");
          assert.equal(duplicate.expenseId, ids[purchase]);
        }
      }
      assert.notEqual(ids[1], ids[2]);
      assert.equal(await expenseCount(), 2);
    });
  }
}

test("a caller that sends no report evidence gets the earlier answers", async () => {
  // Between this migration and the Edge Function deploy that follows it.
  const earlier = { withoutReportEvidence: true };
  await crossClaim("first", { source: apple, ...earlier });
  const id = await save("first");
  const second = await crossClaim("second", { source: ios, ...earlier });
  assert.equal(second.status, "duplicate");
  assert.equal(second.expenseId, id);
  assert.equal(second.reason, "cross_source_wallet_capture");
  assert.equal(
    (await crossClaim("third", { source: apple, ...earlier })).status,
    "claimed",
  );
  assert.equal(
    (await crossClaim("fourth", { source: ios, currency: "USD", ...earlier }))
      .status,
    "claimed",
  );
});

test("report evidence is recorded on the claim", async () => {
  const claimed = await crossClaim(
    "bank",
    bankStatingTill({ kind: "payment_confirmation" }),
  );
  const row = await event(claimed.claimId);
  assert.equal(row.original_amount_cents, 7100);
  assert.equal(row.original_currency, "PLN");
  assert.equal(row.report_kind, "payment_confirmation");
});

for (const [name, evidence] of Object.entries({
  "a zero original amount": stating(0, "PLN"),
  "an original amount without a currency": { originalAmount: 7100 },
  "an original currency without an amount": { originalCurrency: "PLN" },
  "the charged currency as the original": stating(7100, "EUR"),
  "an original currency that is not a code": stating(7100, "zł"),
  "a kind the claim does not know": { kind: "balance_notice" },
})) {
  for (const [device, source] of [
    ["an iPhone", ios],
    ["an Android phone", android],
  ]) {
    test(`${name} from ${device} is no evidence and never refuses the capture`, async () => {
      const claimed = await crossClaim("bank", {
        ...bank(evidence),
        source,
      });
      assert.equal(claimed.status, "claimed");
      const row = await event(claimed.claimId);
      assert.equal(row.original_amount_cents, null);
      assert.equal(row.original_currency, null);
      assert.equal(row.report_kind, null);
    });
  }
}

test("an edit of the charged amount drops an original amount it does not restate", async () => {
  const id = await save("abroad", user, charged);
  const edit = async (change) => {
    await db.exec(`update expenses set ${change} where id = '${id}'`);
    return stored(id);
  };
  // Another field, or the same amount written again, changes nothing.
  assert.deepEqual(await edit("category = 'dining out'"), charged);
  assert.deepEqual(await edit("amount_cents = 1609, currency = 'EUR'"), charged);
  // Restated together with the new charged amount, it is kept.
  assert.equal(
    (await edit("amount_cents = 1700, original_amount_cents = 7500"))
      .original_amount_cents,
    7500,
  );
  const amountEdited = await edit("amount_cents = 1800");
  assert.equal(amountEdited.original_amount_cents, null);
  assert.equal(amountEdited.original_currency, null);
  await edit("original_amount_cents = 7500, original_currency = 'PLN'");
  assert.equal((await edit("currency = 'USD'")).original_amount_cents, null);
  // A recurring template is a schedule: its payments must not inherit it.
  await edit("original_amount_cents = 7500, original_currency = 'PLN'");
  assert.equal((await edit("is_recurring = true")).original_amount_cents, null);
});

// ─── A report that repeats the charged amount and also states the merchant's ──

for (const [name, fuller] of Object.entries({
  "another app": iosApp("Card", {
    amount: 1609,
    currency: "EUR",
    wallet: eurWallet,
    ...stating(7100, "PLN"),
  }),
  "the same app, as another kind of notice": bankStatingTill({
    kind: "payment_confirmation",
  }),
})) {
  test(`a later report of the charged amount from ${name} adds the original amount it states`, async () => {
    const id = await capture("alert", bank({ kind: "activity_alert" }));
    assert.equal((await stored(id)).original_amount_cents, null);
    const duplicate = await crossClaim("notice", fuller);
    assert.equal(duplicate.status, "duplicate");
    assert.equal(duplicate.expenseId, id);
    assert.equal(duplicate.evidence, "same_amount");
    assert.equal(duplicate.chargedAmountApplied, false);
    assert.deepEqual(await stored(id), charged);
    // No rate is published: the till's report finds the payment by the
    // amount that notice stated.
    const atTill = await crossClaim("till", till());
    assert.equal(atTill.status, "duplicate");
    assert.equal(atTill.expenseId, id);
    assert.equal(atTill.evidence, "stated_original_amount");
    assert.deepEqual(await stored(id), charged);
    assert.equal(await expenseCount(), 1);
  });
}

test("an original amount stated by a later report of the charged amount does not replace one already recorded", async () => {
  const id = await capture("bank", bankStatingTill());
  const other = iosApp("Card", {
    amount: 1609,
    currency: "EUR",
    wallet: eurWallet,
    ...stating(7500, "PLN"),
  });
  assert.equal((await crossClaim("card", other)).expenseId, id);
  assert.deepEqual(await stored(id), charged);
  assert.equal((await claimOf("bank")).original_amount_cents, 7100);
});

test("a later report's original amount that the exchange rate contradicts waits for a report that shows it", async () => {
  await publishRates();
  // Published: ARS 20,000.00 is EUR 18.40. The card charged EUR 9.20.
  const id = await capture("alert", bank({ amount: 920 }));
  const fuller = iosApp("Card", {
    amount: 920,
    currency: "EUR",
    wallet: eurWallet,
    ...stating(2000000, "ARS"),
  });
  assert.equal((await crossClaim("card", fuller)).evidence, "same_amount");
  assert.equal((await stored(id)).original_amount_cents, null);
  const atTill = await crossClaim(
    "till",
    till({ amount: 2000000, currency: "ARS" }),
  );
  assert.equal(atTill.expenseId, id);
  assert.equal(atTill.evidence, "stated_original_amount");
  assert.deepEqual(await stored(id), {
    amount_cents: 920,
    currency: "EUR",
    account_id: eurWallet,
    original_amount_cents: 2000000,
    original_currency: "ARS",
  });
});

test("an original amount the exchange rate contradicts gives way to a later one it supports", async () => {
  await publishRates();
  const id = await capture("alert", bank());
  const card = (label, original) =>
    iosApp(label, {
      amount: 1609,
      currency: "EUR",
      wallet: eurWallet,
      ...stating(original, "PLN"),
    });
  // A PLN 1,250.00 balance read as the original amount, then the real one.
  await crossClaim("balance", card("Card", 125000));
  assert.equal((await claimOf("alert")).original_amount_cents, 125000);
  assert.equal((await stored(id)).original_amount_cents, null);
  await crossClaim("fuller", card("Wallet", 7100));
  assert.equal((await claimOf("alert")).original_amount_cents, 7100);
  assert.deepEqual(await stored(id), charged);
  // Another contradicted figure does not displace it.
  await crossClaim("again", card("Pay", 125000));
  assert.equal((await claimOf("alert")).original_amount_cents, 7100);
  assert.deepEqual(await stored(id), charged);
});

test("an original amount is an amount and a currency together", async () => {
  const id = await capture("bank", bank());
  for (const half of [
    "original_amount_cents = 7100",
    "original_currency = 'PLN'",
  ]) {
    await assert.rejects(
      db.exec(`update expenses set ${half} where id = '${id}'`),
      /expenses_original_amount_check/,
    );
    await assert.rejects(
      db.exec(`update wallet_capture_events set ${half}`),
      /wallet_capture_events_original_amount_check/,
    );
  }
});

// ─── A transaction split between Space members ────────────────────────────────

const space = "55555555-5555-4555-8555-555555555555";
const inSpace = (report) => ({ ...report, household: space, scope: "space" });
// Splits a saved transaction between Space members, as the handler's
// auto-split does when it saves a capture in a shared Space.
async function splitBetween(id, lines, type = "equal") {
  const group = (
    await db.query(
      `insert into expense_split_groups(household_id, expense_id, payer_user_id,
        split_type, currency, total_amount_cents)
      select household_id, id, user_id, $2, currency, amount_cents
      from expenses where id = $1 returning id`,
      [id, type],
    )
  ).rows[0].id;
  for (const [member, amount, part = {}] of lines) {
    await db.query(
      `insert into expense_split_lines(split_group_id, user_id, amount_cents,
        percentage, shares, is_settled, created_at)
      values ($1, $2, $3, $4, $5, $6, '2026-10-21T12:00:00Z')`,
      [group, member, amount, part.percentage ?? null, part.shares ?? null, part.settled ?? false],
    );
  }
  await db.query("update expenses set split_group_id = $2 where id = $1", [id, group]);
  return group;
}
const sharesOf = async (id) =>
  (
    await db.query(
      `select line.user_id, line.amount_cents::int as amount_cents
      from expense_split_lines line
      join expenses e on e.split_group_id = line.split_group_id
      where e.id = $1 order by line.user_id`,
      [id],
    )
  ).rows.map((line) => [line.user_id, line.amount_cents]);
const applyToSplit = async (claimId) =>
  (
    await db.query(
      "select apply_wallet_capture_charged_amount_to_split_v1($1::uuid) as applied",
      [claimId],
    )
  ).rows[0].applied;
const tillInSpace = { amount_cents: 7100, currency: "PLN", account_id: null,
  original_amount_cents: null, original_currency: null };

test("a transaction split between Space members takes the charged amount together with its shares", async () => {
  const id = await capture("till", inSpace(till()));
  await splitBetween(id, [[user, 3550], [other, 3550]]);
  const duplicate = await crossClaim("bank", inSpace(bankStatingTill()));
  assert.equal(duplicate.status, "duplicate");
  assert.equal(duplicate.expenseId, id);
  assert.equal(duplicate.evidence, "stated_original_amount");
  // The claim leaves the transaction and its shares as they are.
  assert.equal(duplicate.chargedAmountApplied, false);
  assert.equal(duplicate.chargedAmountDeferred, true);
  assert.deepEqual(await stored(id), tillInSpace);
  assert.deepEqual(await sharesOf(id), [[user, 3550], [other, 3550]]);
  // A retry of the same report before the correction is offered it again.
  const retry = await crossClaim("bank", inSpace(bankStatingTill()));
  assert.equal(retry.reason, "exact_event_key");
  assert.equal(retry.chargedAmountDeferred, true);
  assert.equal(retry.claimId, duplicate.claimId);

  assert.equal(await applyToSplit(duplicate.claimId), true);
  assert.deepEqual(await stored(id), charged);
  // EUR 16.09 between two: the odd hundredth goes to the earlier line.
  assert.deepEqual(await sharesOf(id), [[user, 805], [other, 804]]);
  const owner = await claimOf("till");
  assert.deepEqual(
    [owner.amount_cents, owner.currency, owner.account_id, owner.original_amount_cents, owner.original_currency],
    [1609, "EUR", eurWallet, 7100, "PLN"],
  );

  // It is made once; a later retry is an ordinary replay.
  assert.equal(await applyToSplit(duplicate.claimId), false);
  const replay = await crossClaim("bank", inSpace(bankStatingTill()));
  assert.equal(replay.chargedAmountDeferred, undefined);
  assert.deepEqual([replay.amountCents, replay.currency], [1609, "EUR"]);
  // Reports in either currency still find the one transaction.
  const tillAgain = await crossClaim("wallet-app", inSpace({
    package: "wallet.example", amount: 7100, currency: "PLN", wallet: null,
  }));
  assert.equal(tillAgain.expenseId, id);
  const chargeAgain = await crossClaim("card-app", inSpace(
    iosApp("Card", { amount: 1609, currency: "EUR", wallet: eurWallet }),
  ));
  assert.equal(chargeAgain.expenseId, id);
  assert.deepEqual(await stored(id), charged);
  assert.deepEqual(await sharesOf(id), [[user, 805], [other, 804]]);
  assert.equal(await expenseCount(), 1);
});

for (const [type, lines, expected] of [
  // 70% and 30% of EUR 16.09 are 1126.3 and 482.7.
  ["percentage", [[user, 4970, { percentage: 70 }], [other, 2130, { percentage: 30 }]], [1126, 483]],
  ["shares", [[user, 4734, { shares: 2 }], [other, 2366, { shares: 1 }]], [1073, 536]],
  ["amount", [[user, 6100], [other, 1000]], [1382, 227]],
]) {
  test(`members keep their part of a ${type} split at the charged amount`, async () => {
    const id = await capture("till", inSpace(till()));
    await splitBetween(id, lines, type);
    const duplicate = await crossClaim("bank", inSpace(bankStatingTill()));
    assert.equal(await applyToSplit(duplicate.claimId), true);
    assert.deepEqual(await stored(id), charged);
    assert.deepEqual(await sharesOf(id), [[user, expected[0]], [other, expected[1]]]);
    // The percentages or shares the members agreed are the same as before.
    const parts = (
      await db.query(
        `select line.percentage::float as percentage, line.shares
        from expense_split_lines line join expenses e on e.split_group_id = line.split_group_id
        where e.id = $1 order by line.user_id`,
        [id],
      )
    ).rows;
    assert.deepEqual(
      parts,
      lines.map(([, , part = {}]) => ({
        percentage: part.percentage ?? null,
        shares: part.shares ?? null,
      })),
    );
  });
}

for (const [name, change] of Object.entries({
  "a payment was recorded against the split": (id, group) =>
    `insert into split_payments values ('${group}')`,
  "a share is settled": (id, group) =>
    `update expense_split_lines set is_settled = true where split_group_id = '${group}' and user_id = '${other}'`,
  "its amount was edited since": (id) =>
    `update expenses set amount_cents = 7000 where id = '${id}'`,
  "it was moved to a wallet since": (id) =>
    `update expenses set account_id = '${wallet}' where id = '${id}'`,
  "it was deleted since": (id) =>
    `update expenses set deleted_at = now() where id = '${id}'`,
  "it was moved out of the Space since": (id) =>
    `update expenses set household_id = gen_random_uuid() where id = '${id}'`,
  "its shares no longer add up": (id, group) =>
    `update expense_split_lines set amount_cents = 1 where split_group_id = '${group}' and user_id = '${other}'`,
})) {
  test(`a split transaction is left as the first report saved it when ${name}`, async () => {
    const id = await capture("till", inSpace(till()));
    const group = await splitBetween(id, [[user, 3550], [other, 3550]]);
    const duplicate = await crossClaim("bank", inSpace(bankStatingTill()));
    assert.equal(duplicate.chargedAmountDeferred, true);
    await db.exec(change(id, group));
    const before = [await stored(id), await sharesOf(id), await claimOf("till")];
    assert.equal(await applyToSplit(duplicate.claimId), false);
    assert.deepEqual(
      [await stored(id), await sharesOf(id), await claimOf("till")],
      before,
    );
  });
}

test("only the report that asked for it can correct a split transaction", async () => {
  const id = await capture("till", inSpace(till()));
  await splitBetween(id, [[user, 3550], [other, 3550]]);
  const sameAmount = await crossClaim("wallet-app", inSpace({
    package: "wallet.example", amount: 7100, currency: "PLN", wallet: null,
  }));
  assert.equal(sameAmount.chargedAmountDeferred, false);
  for (const claimId of [
    sameAmount.claimId,
    (await claimOf("till")).id,
    "66666666-6666-4666-8666-666666666666",
  ]) {
    assert.equal(await applyToSplit(claimId), false);
  }
  assert.deepEqual(await stored(id), tillInSpace);
  for (const role of ["anon", "authenticated", "service_role"]) {
    const row = (
      await db.query("select has_function_privilege($1,$2,'EXECUTE') allowed", [
        role,
        "apply_wallet_capture_charged_amount_to_split_v1(uuid)",
      ])
    ).rows[0];
    assert.equal(row.allowed, role === "service_role");
  }
});

// ─── A destination that is gone when the second report arrives ───────────────
// The handler saves such a report with no wallet, or in Personal when its
// Space was left, and names the destination the device asked for in the scope
// key (owner decisions, 2026-12-23).

const gone = {
  archived: () => db.query("update accounts set is_archived = true where id = $1", [wallet]),
  deleted: () => db.query("delete from accounts where id = $1", [wallet]),
};
for (const [how, removeWallet] of Object.entries(gone)) {
  test(`a payment saved in a wallet that is ${how} before its second report arrives stays one transaction`, async () => {
    const id = await capture("till", { source: apple });
    await removeWallet();
    const second = await crossClaim("bank", { source: ios, wallet: null });
    assert.equal(second.status, "duplicate");
    assert.equal(second.expenseId, id);
    assert.equal((await stored(id)).account_id, wallet);
    // Two reports of the next payment, both sent after the wallet is gone.
    const later = { wallet: null, time: "2026-10-21T15:00:00Z" };
    const next = await capture("till-2", { source: apple, ...later });
    assert.equal((await crossClaim("bank-2", { source: ios, ...later })).expenseId, next);
  });
}

test("a report without a wallet does not join a payment in a wallet that is still in use", async () => {
  await capture("till", { source: apple });
  assert.equal((await crossClaim("bank", { source: ios, wallet: null })).status, "claimed");
});

test("the charged amount still corrects a payment saved without its archived wallet", async () => {
  await publishRates();
  await db.query("update accounts set is_archived = true where id = $1", [eurWallet]);
  const id = await capture("till", till());
  const second = await crossClaim("bank", bankStatingTill({ wallet: null }));
  assert.deepEqual([second.expenseId, second.chargedAmountApplied], [id, true]);
  assert.deepEqual(await stored(id), { ...charged, account_id: null });
});

const spaceWallet = "66666666-6666-4666-8666-666666666666";
test("a payment saved in a Space the user leaves before its second report arrives stays one transaction, unchanged", async () => {
  await db.query("insert into accounts(id, name) values ($1, 'Family')", [spaceWallet]);
  await publishRates();
  const scope = `${space}:household`;
  const id = await capture("first", {
    source: apple, scope, household: space, wallet: spaceWallet,
  });
  const second = await crossClaim("second", {
    source: ios, scope, wallet: null, ...stating(3000, "PLN"),
  });
  assert.equal(second.status, "duplicate");
  assert.equal(second.expenseId, id);
  assert.equal((await stored(id)).original_amount_cents, null, "a former member's report changes nothing in the Space");

  const abroad = { time: "2026-10-21T15:00:00Z", scope };
  const tillId = await capture("till", till({ household: space, ...abroad }));
  const charge = await crossClaim("bank", bankStatingTill({ wallet: null, ...abroad }));
  assert.equal(charge.expenseId, tillId);
  assert.deepEqual([charge.chargedAmountApplied, charge.chargedAmountDeferred], [false, false]);
  assert.deepEqual(await stored(tillId), tillInSpace);
});
