import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";

const source = await readFile(
  new URL(
    "../supabase/migrations-archive/20260716143000_harden_settlement_cycles_and_breakdown.sql",
    import.meta.url,
  ),
  "utf8",
);
const ids = Object.fromEntries(
  [
    "actor",
    "source",
    "private",
    "shared",
    "expense",
    "group",
    "wallet",
    "targetWallet",
    "newGroup",
  ].map((key, index) => [
    key,
    `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
  ]),
);

function productionFunction(name) {
  const start = source.indexOf(`create or replace function public.${name}(`);
  const end = source.indexOf("\n$$;", start);
  assert.ok(start >= 0 && end > start, `production function ${name}`);
  return source.slice(start, end + 4);
}

async function fixture(t) {
  const db = new PGlite();
  t.after(() => db.close());
  // Actual writer/wrapper SQL with minimal relational fixtures, not production
  // triggers or a substitute implementation of the move operation.
  await db.exec(`
    create role anon; create role authenticated; create role service_role;
    create schema auth;
    create function auth.jwt() returns jsonb language sql as $$ select '{"role":"service_role"}'::jsonb $$;
    create type split_type as enum ('equal','amount','percentage','shares');
    create table households(id uuid primary key, is_portfolio boolean default false);
    create table household_members(household_id uuid, user_id uuid);
    create function is_member_of_household(h uuid,u uuid) returns boolean language sql as $$
      select exists(select 1 from public.household_members where household_id=h and user_id=u) $$;
    create table user_contacts(id uuid, user_id uuid);
    create table accounts(id uuid primary key, household_id uuid, user_id uuid, currency text, is_archived boolean default false);
    create table expenses(id uuid primary key, user_id uuid, contact_id uuid, household_id uuid,
      split_group_id uuid, account_id uuid, currency text, amount_cents bigint, type text default 'expense',
      deleted_at timestamptz, updated_at timestamptz, merchant text, category text);
    create table expense_split_groups(id uuid primary key, expense_id uuid, household_id uuid,
      payer_user_id uuid, split_type split_type, currency text, total_amount_cents bigint,
      description text, updated_at timestamptz);
    create table expense_split_lines(split_group_id uuid references expense_split_groups on delete cascade,
      user_id uuid, amount_cents bigint, percentage numeric, shares integer, is_settled boolean default false,
      settled_at timestamptz, settled_by_user_id uuid, settlement_note text, updated_at timestamptz,
      unique(split_group_id,user_id));
    create table household_settlement_event_allocations_v2(split_group_id uuid, expense_id uuid);
    create table household_settlement_finalized_split_groups(split_group_id uuid primary key,
      completed_at timestamptz, validation_profile text, legacy_parent_household_mismatch boolean,
      legacy_parent_currency_mismatch boolean, legacy_parent_amount_mismatch boolean, legacy_rounding_delta_cents bigint);
    insert into households values ('${ids.source}',false),('${ids.private}',true),('${ids.shared}',false);
    insert into household_members select id,'${ids.actor}'::uuid from households;
    insert into accounts values ('${ids.wallet}','${ids.source}','${ids.actor}','MYR',false);
    insert into expenses values ('${ids.expense}','${ids.actor}',null,'${ids.source}',
      '${ids.group}','${ids.wallet}','MYR',412159,'expense',null,'2026-10-22T11:32:15Z','Airbnb','travel');
    insert into expense_split_groups(id,expense_id,household_id,payer_user_id,split_type,currency,total_amount_cents)
      values ('${ids.group}','${ids.expense}','${ids.source}','${ids.actor}','equal','MYR',412159);
    insert into expense_split_lines(split_group_id,user_id,amount_cents) values ('${ids.group}','${ids.actor}',412159);
    alter table expenses add column raw_text text, add column date date, add column created_at timestamptz,
      add column receipt_image_url text, add column is_recurring boolean, add column recurrence_rule jsonb,
      add column source text, add column user_overrides jsonb;
  `);
  for (const name of [
    "households_commit_expense_split_write_v3",
    "households_remove_expense_split_v3",
    "households_apply_expense_patch_v3",
    "households_remove_expense_split_with_patch_v3",
  ]) {
    await db.exec(productionFunction(name));
  }
  await db.exec(
    await readFile(
      new URL(
        "../supabase/migrations-archive/20261024120000_fix_split_space_move_wallet_fallback.sql",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  return db;
}

async function parent(db) {
  return (await db.query("select to_jsonb(e) as value from expenses e")).rows[0]
    .value;
}

async function removeSplit(db, target, account = null, expected = null) {
  await db.query(
    "select households_remove_expense_split_with_patch_v3($1,$2,$3,$4,'MYR',412159,$5,$6,$7)",
    [
      ids.actor,
      ids.expense,
      ids.group,
      target,
      account,
      expected ?? (await parent(db)),
      { merchant: "Airbnb", updated_at: "2026-10-24T12:00:00Z" },
    ],
  );
}

for (const target of [null, ids.private]) {
  test(`split expense moves to ${target === null ? "Personal" : "Private Space"} without a destination wallet`, async (t) => {
    const db = await fixture(t);
    await removeSplit(db, target);
    const saved = await parent(db);
    assert.equal(saved.household_id, target);
    assert.equal(saved.account_id, null);
    assert.equal(saved.split_group_id, null);
    assert.equal(saved.amount_cents, 412159);
    assert.equal(saved.currency, "MYR");
    assert.equal(saved.updated_at, "2026-10-24T12:00:00+00:00");
    assert.equal(
      (await db.query("select * from expense_split_groups")).rows.length,
      0,
    );
    assert.equal(
      (await db.query("select * from expense_split_lines")).rows.length,
      0,
    );
  });
}

test("split removal uses an explicitly selected destination wallet", async (t) => {
  const db = await fixture(t);
  await db.query("insert into accounts values ($1,$2,$3,'MYR',false)", [
    ids.targetWallet,
    ids.private,
    ids.actor,
  ]);
  await removeSplit(db, ids.private, ids.targetWallet);
  assert.equal((await parent(db)).account_id, ids.targetWallet);
});

for (const [label, setup, expected] of [
  [
    "settled line",
    "update expense_split_lines set is_settled=true",
    /with_settled_lines/,
  ],
  [
    "settlement allocation",
    `insert into household_settlement_event_allocations_v2 values ('${ids.group}','${ids.expense}')`,
    /with_payments/,
  ],
  [
    "unauthorized destination",
    `delete from household_members where household_id='${ids.private}'`,
    /not member of target/,
  ],
]) {
  test(`move still rejects ${label} atomically`, async (t) => {
    const db = await fixture(t);
    await db.exec(setup);
    const before = await parent(db);
    await assert.rejects(() => removeSplit(db, ids.private), expected);
    assert.deepEqual(await parent(db), before);
    assert.equal(
      (await db.query("select * from expense_split_groups")).rows.length,
      1,
    );
  });
}

test("move rejects a wallet from the source Space", async (t) => {
  const db = await fixture(t);
  const before = await parent(db);
  await assert.rejects(
    () => removeSplit(db, ids.private, ids.wallet),
    /outside household scope/,
  );
  assert.deepEqual(await parent(db), before);
});

async function commitSplit(
  db,
  {
    target = ids.shared,
    currency = "MYR",
    account = null,
    group = ids.newGroup,
  } = {},
) {
  const before = await parent(db);
  return db.query(
    "select households_commit_expense_split_write_v3($1,$2,$3,$4,$1,'equal',$5,412159,null,$6,$7,$8,$9)",
    [
      ids.actor,
      ids.expense,
      group,
      target,
      currency,
      [{ user_id: ids.actor, amount_cents: 412159 }],
      before,
      ids.group,
      account,
    ],
  );
}

test("split expense moves to another Shared Space without reusing the old wallet", async (t) => {
  const db = await fixture(t);
  await commitSplit(db);
  const saved = await parent(db);
  assert.equal(saved.household_id, ids.shared);
  assert.equal(saved.account_id, null);
  assert.equal(saved.split_group_id, ids.newGroup);
});

test("unchanged-scope split edits preserve the existing wallet when no target is supplied", async (t) => {
  const db = await fixture(t);
  await commitSplit(db, { target: ids.source, group: ids.group });
  assert.equal((await parent(db)).account_id, ids.wallet);
});

test("split currency changes do not retain an incompatible old wallet", async (t) => {
  const db = await fixture(t);
  await commitSplit(db, {
    target: ids.source,
    currency: "EUR",
    group: ids.group,
  });
  assert.equal((await parent(db)).account_id, null);
  assert.equal((await parent(db)).currency, "EUR");
});

// 20261222171000: "No wallet" (p_clear_account) in the split writers, and in
// the overrides a batch edit records for a bank row.
const migration = (name) => readFile(new URL(`../supabase/migrations/${name}`, import.meta.url), "utf8");
async function withClearAccount(t) {
  const db = await fixture(t);
  const baseline = await migration("20261205000000_production_schema_baseline.sql");
  const wrapper = baseline.indexOf("CREATE FUNCTION public.households_commit_expense_split_write_with_patch_v3(");
  await db.exec(baseline.slice(wrapper, baseline.indexOf("\n$$;", wrapper) + 4));
  await db.exec(await migration("20261222150000_recurring_template_split_refuses_settled_lines.sql"));
  await db.exec(`alter table expenses add column provider text, add column provider_transaction_id text,
    add column provider_fields jsonb`);
  await db.exec(await migration("20261222171000_split_edits_can_unassign_wallet.sql"));
  return db;
}
const clearedWrite = (db, before, account, clear) => db.query(
  `select households_commit_expense_split_write_with_patch_v3(p_actor_user_id => $1, p_expense_id => $2,
    p_split_group_id => $3, p_household_id => $4, p_payer_user_id => $1, p_split_type => 'equal', p_currency => 'MYR',
    p_total_amount_cents => 500, p_description => null, p_lines => $5, p_expected_parent => $6,
    p_previous_split_group_id => $3, p_target_account_id => $7, p_expense_patch => '{}'
    ${clear ? ", p_clear_account => true" : ""})`,
  [ids.actor, ids.expense, ids.group, ids.source, [{ user_id: ids.actor, amount_cents: 500 }], before, account]);

test("the split writer keeps the wallet for the released call and clears it only when told to", async (t) => {
  const db = await withClearAccount(t);
  await clearedWrite(db, await parent(db), null, false);
  assert.deepEqual([(await parent(db)).account_id, (await parent(db)).amount_cents], [ids.wallet, 500]);
  // Positional callers (the recurring RPCs) resolve too.
  await commitSplit(db, { target: ids.source, group: ids.group });
  assert.equal((await parent(db)).account_id, ids.wallet);
  await assert.rejects(clearedWrite(db, await parent(db), ids.wallet, true), /set and cleared at once/);
  // A wallet archived since does not stop the user from taking it off.
  await db.exec("update accounts set is_archived = true");
  await assert.rejects(clearedWrite(db, await parent(db), null, false), /target account is not available/);
  await clearedWrite(db, await parent(db), null, true);
  assert.deepEqual([(await parent(db)).account_id, (await parent(db)).amount_cents], [null, 500]);
});

test("20261222173000: a split edit keeps the archived wallet its row has and puts no other row into one", async (t) => {
  const db = await withClearAccount(t);
  const sql = await migration("20261222173000_edits_keep_archived_wallet.sql");
  // The split writer only; the recurring function needs tables this fixture lacks.
  await db.exec(`${sql.slice(0, sql.indexOf("\n$_$;") + 5)}\ncommit;`);
  await db.exec("update accounts set is_archived = true");
  await clearedWrite(db, await parent(db), null, false);
  await clearedWrite(db, await parent(db), ids.wallet, false);
  assert.deepEqual([(await parent(db)).account_id, (await parent(db)).amount_cents], [ids.wallet, 500]);
  await clearedWrite(db, await parent(db), null, true);
  await assert.rejects(clearedWrite(db, await parent(db), ids.wallet, false), /target account is not available/);
  assert.equal((await parent(db)).account_id, null);
});

test("20261222175000: linking a wallet takes the account's rows, but none the user moved to another Space", async (t) => {
  const db = await fixture(t);
  await db.exec(`create table bank_accounts(id uuid primary key, currency text);
    alter table accounts add column linked_bank_account_id uuid;
    alter table expenses add column provider text, add column bank_account_id uuid`);
  const sql = await migration("20261222175000_linked_wallet_keeps_moved_bank_rows.sql");
  await db.exec(sql);
  const row = (index) => `00000000-0000-4000-8000-0000000001${String(index).padStart(2, "0")}`;
  const bank = row(99);
  await db.query("insert into bank_accounts values ($1, 'MYR')", [bank]);
  await db.query("delete from expenses");
  const link = async (space) => {
    await db.query("update accounts set linked_bank_account_id = $1, household_id = $2, user_id = $3, currency = 'MYR' where id = $4",
      [bank, space, ids.actor, ids.wallet]);
    await db.query("delete from expenses");
    for (const [index, [household, overrides]] of [
      [null, null], [ids.shared, { household_id: ids.shared }], [null, { household_id: null }], [null, { account_id: null }],
    ].entries()) {
      await db.query(`insert into expenses(id, user_id, household_id, currency, amount_cents, provider, bank_account_id, user_overrides)
        values ($1, $2, $3, 'MYR', 100, 'plaid', $4, $5)`, [row(index), ids.actor, household, bank, overrides]);
    }
    await db.query("select rebind_bank_account_expenses_to_wallet($1, 'plaid', $2, $3, $4)", [ids.actor, bank, ids.wallet, space]);
    return (await db.query("select household_id, account_id from expenses order by id")).rows
      .map(({ household_id: household, account_id: wallet }) => [household, wallet]);
  };
  assert.deepEqual(await link(null), [[null, ids.wallet], [ids.shared, null], [null, ids.wallet], [null, null]]);
  assert.deepEqual(await link(ids.shared), [[ids.shared, ids.wallet], [ids.shared, ids.wallet], [null, null], [null, null]]);
});

test("only the service role may call the replaced writers", async (t) => {
  const db = await withClearAccount(t);
  const { rows } = await db.query(`select p.proname, count(*) over (partition by p.proname)::int as signatures,
      has_function_privilege('service_role', p.oid, 'execute') as service,
      has_function_privilege('anon', p.oid, 'execute') or has_function_privilege('authenticated', p.oid, 'execute') as client
    from pg_proc p where p.proname in ('households_commit_expense_split_write_v3',
      'households_commit_expense_split_write_with_patch_v3', 'households_commit_recurring_template_split_v1')`);
  assert.equal(rows.length, 3);
  for (const row of rows) assert.deepEqual([row.signatures, row.service, row.client], [1, true, false], row.proname);
});

test("a batch edit records \"No wallet\" on a bank row that had a wallet, also when the import knew none", async (t) => {
  const db = await withClearAccount(t);
  const overrides = async (accountId, stored, providerWallet, value) => (await db.query(
    `select bank_row_overrides_after_edit_v1(jsonb_populate_record(null::expenses, $1), $2, array['account_id']) as value`,
    [{ provider: "plaid", provider_transaction_id: "txn", account_id: accountId, user_overrides: stored,
      provider_fields: { account_id: providerWallet } }, { account_id: value }])).rows[0].value;
  for (const providerWallet of [ids.wallet, null]) {
    assert.deepEqual(await overrides(ids.wallet, { category: "food" }, providerWallet, null), { category: "food", account_id: null });
    assert.deepEqual(await overrides(null, { account_id: null }, providerWallet, null), { account_id: null });
  }
  assert.deepEqual(await overrides(null, {}, null, null), {}, "never in a wallet: linking one later still binds the row");
  assert.deepEqual(await overrides(null, { account_id: null }, ids.wallet, ids.wallet), {}, "the bank's wallet again");
});
