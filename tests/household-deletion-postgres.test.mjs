import { migrationFixtureURL } from "../supabase/tests/migration-fixture.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";

const migration = (name) =>
  readFile(
    migrationFixtureURL(`${name}.sql`),
    "utf8",
  );
const walletSource = await migration(
  "20260420153000_fix_household_delete_wallet_cleanup",
);
const currencySource = await migration(
  "20260522120000_accounts_currency_required",
);
const optionalWalletSource = await migration(
  "20260723130000_remove_automatic_spending_wallets",
);
const settlementSource = await migration(
  "20260716143000_harden_settlement_cycles_and_breakdown",
);
const ids = Object.fromEntries(
  [
    "owner",
    "formerMember",
    "admin",
    "space",
    "otherSpace",
    "wallet",
    "personalWallet",
  ].map((name, index) => [
    name,
    `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
  ]),
);
const stateTables = [
  "households",
  "household_members",
  "accounts",
  "account_transfers",
  "expenses",
  "expense_split_groups",
  "expense_split_lines",
  "household_settlement_finalized_split_groups",
  "household_settlement_events",
  "household_settlement_event_allocations_v2",
];

function productionFunction(source, name) {
  const start = source.indexOf(`create or replace function public.${name}(`);
  const end = source.indexOf("\n$$;", start);
  assert.ok(start >= 0 && end > start, `production function ${name}`);
  return source.slice(start, end + 4);
}

async function fixture(t, { history = "allocated", applyFix = true } = {}) {
  const db = new PGlite();
  t.after(() => db.close());
  // Run the production deletion/guard functions with the relevant real FK
  // actions. Unrelated merchant, notification and recurring triggers are absent.
  await db.exec(`
    create role anon; create role authenticated; create role service_role;
    create schema auth;
    create function auth.uid() returns uuid language sql stable as $$
      select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid;
    $$;
    create function auth.jwt() returns jsonb language sql stable as $$
      select jsonb_build_object('role', current_setting('request.jwt.claim.role', true));
    $$;
    create table households(id uuid primary key, owner_id uuid, currency text,
      is_portfolio boolean default false);
    create table household_members(household_id uuid references households on delete cascade,
      user_id uuid, role text, primary key(household_id,user_id));
    create function is_member_of_household(h uuid, u uuid) returns boolean language sql as $$
      select exists(select 1 from household_members where household_id=h and user_id=u);
    $$;
    create table user_contacts(id uuid primary key, user_id uuid, preferred_currency text,
      created_at timestamptz default now(), updated_at timestamptz default now());
    create table accounts(id uuid primary key, household_id uuid references households on delete cascade,
      user_id uuid, currency text, is_default boolean default true, is_system boolean default true,
      is_archived boolean default false, linked_bank_account_id uuid);
    create table account_transfers(id uuid primary key, household_id uuid references households on delete cascade,
      from_account_id uuid references accounts, to_account_id uuid references accounts);
    create table expenses(id uuid primary key, user_id uuid, contact_id uuid references user_contacts,
      household_id uuid references households on delete set null,
      account_id uuid references accounts on delete set null, split_group_id uuid,
      amount_cents bigint, currency text, date date, category text, type text default 'expense',
      deleted_at timestamptz, updated_at timestamptz default now());
    create table expense_split_groups(id uuid primary key,
      household_id uuid references households on delete cascade,
      expense_id uuid references expenses on delete cascade, payer_user_id uuid,
      split_type text default 'equal', currency text, total_amount_cents bigint);
    alter table expenses add foreign key(split_group_id) references expense_split_groups on delete set null;
    create table household_settlement_events(id uuid primary key,
      household_id uuid references households on delete cascade,
      cycle_boundary_event_id uuid references household_settlement_events
        on delete no action deferrable initially deferred);
    create table expense_split_lines(id uuid primary key,
      split_group_id uuid references expense_split_groups on delete cascade,
      user_id uuid, amount_cents bigint, percentage numeric, shares integer,
      is_settled boolean default false, settlement_ledger_seq bigint,
      cycle_boundary_event_id uuid references household_settlement_events
        on delete no action deferrable initially deferred);
    create table household_settlement_finalized_split_groups(
      split_group_id uuid primary key references expense_split_groups on delete cascade);
    create table household_settlement_event_allocations_v2(id uuid primary key,
      household_id uuid references households on delete cascade,
      settlement_event_id uuid references household_settlement_events on delete cascade,
      split_group_id uuid references expense_split_groups on delete set null,
      split_line_id uuid references expense_split_lines on delete set null,
      expense_id uuid references expenses on delete set null);
    insert into households values ('${ids.space}','${ids.owner}','EUR',false),
      ('${ids.otherSpace}','${ids.owner}','EUR',false);
    insert into household_members values ('${ids.space}','${ids.owner}','owner'),
      ('${ids.otherSpace}','${ids.owner}','owner');
    insert into user_contacts(id,user_id,preferred_currency)
      values ('${ids.owner}','${ids.owner}','EUR');
    insert into accounts(id,household_id,user_id,currency) values
      ('${ids.wallet}','${ids.space}','${ids.owner}','EUR'),
      ('${ids.personalWallet}',null,'${ids.owner}','EUR');
    insert into expenses(id,user_id,household_id,account_id,amount_cents,currency,date,category)
      select md5('expense-' || n)::uuid, '${ids.owner}', '${ids.space}',
        case when n % 2 = 0 then '${ids.wallet}'::uuid else null end,
        n * 100, 'EUR', date '2025-11-07', 'other' from generate_series(1,55) n;
    insert into expense_split_groups(id,household_id,expense_id,payer_user_id,currency,total_amount_cents)
      select md5('group-' || n)::uuid, '${ids.space}', md5('expense-' || n)::uuid,
        '${ids.owner}', 'EUR', n * 100 from generate_series(1,52) n;
    update expenses e set split_group_id = g.id from expense_split_groups g where g.expense_id=e.id;
    insert into household_settlement_events values
      (md5('boundary')::uuid,'${ids.space}',null),
      (md5('payment')::uuid,'${ids.space}',md5('boundary')::uuid);
    insert into expense_split_lines(id,split_group_id,user_id,amount_cents,cycle_boundary_event_id)
      select md5('line-' || n)::uuid, md5('group-' || n)::uuid, '${ids.formerMember}',
        n * 100, md5('boundary')::uuid from generate_series(1,52) n;
    insert into household_settlement_finalized_split_groups select id from expense_split_groups;
  `);
  if (history === "allocated") {
    await db.exec(`insert into household_settlement_event_allocations_v2
      select md5('allocation-' || n)::uuid, '${ids.space}', md5('payment')::uuid,
        md5('group-' || n)::uuid, md5('line-' || n)::uuid, md5('expense-' || n)::uuid
      from generate_series(1,13) n;`);
  } else if (history === "settled") {
    await db.exec("update expense_split_lines set is_settled=true;");
  }
  // The unbound/other-Space rows must survive deletion without modification.
  await db.exec(`insert into expenses(id,user_id,household_id,amount_cents,currency)
    values (md5('other-expense')::uuid,'${ids.owner}','${ids.otherSpace}',100,'EUR');`);
  for (const [source, names] of [
    [
      currencySource,
      ["resolve_account_currency", "ensure_personal_spending_account"],
    ],
    [
      optionalWalletSource,
      [
        "resolve_default_account",
        "ensure_spending_account_for_currency",
        "ensure_expense_account_id",
        "prevent_system_account_mutation",
      ],
    ],
    [
      walletSource,
      ["prepare_household_delete_wallet_cleanup", "delete_household"],
    ],
    [
      settlementSource,
      [
        "households_guard_split_group_write_v3",
        "households_guard_expense_split_parent_v3",
        "households_cleanup_replaced_split_group_v3",
        "households_prepare_split_line_cycle_v3",
      ],
    ],
  ]) {
    for (const name of names) await db.exec(productionFunction(source, name));
  }
  // Apply the shipped follow-ups to the legacy cleanup/account-validator bodies.
  await db.exec(
    productionFunction(
      walletSource,
      "prepare_household_delete_wallet_cleanup",
    ).replace(
      "account_id = ta.account_id,",
      "account_id = case when e.account_id is null then null else ta.account_id end,",
    ),
  );
  await db.exec(
    await migration("20261002104000_preserve_archived_expense_wallet_bindings"),
  );
  if (applyFix) {
    await db.exec(
      await migration("20261203150000_fix_household_delete_settlement_cleanup"),
    );
  }
  await db.exec(`
    create trigger households_prepare_wallet_cleanup_before_delete before delete on households
      for each row execute function prepare_household_delete_wallet_cleanup();
    create trigger accounts_prevent_system_mutation before delete or update on accounts
      for each row execute function prevent_system_account_mutation();
    create trigger expenses_account_id_defaults before insert or update of user_id,household_id,account_id,currency
      on expenses for each row execute function ensure_expense_account_id();
    create trigger trg_guard_expense_split_parent_v3 before update of household_id,amount_cents,currency,split_group_id,account_id
      on expenses for each row execute function households_guard_expense_split_parent_v3();
    create trigger trg_cleanup_replaced_split_group_v3 after update of split_group_id on expenses
      for each row execute function households_cleanup_replaced_split_group_v3();
    create trigger trg_guard_split_group_write_v3 before insert or update or delete on expense_split_groups
      for each row execute function households_guard_split_group_write_v3();
    create trigger trg_prepare_split_line_cycle_v3 before insert or delete or update of
      split_group_id,user_id,amount_cents,percentage,shares,is_settled on expense_split_lines
      for each row execute function households_prepare_split_line_cycle_v3();
    revoke all on function delete_household(uuid) from public, anon;
    grant execute on function delete_household(uuid) to authenticated;
    grant usage on schema auth to authenticated;
  `);
  return db;
}

async function deleteAs(db, userId, householdId = ids.space) {
  await db.query("select set_config('request.jwt.claim.sub',$1,false)", [
    userId ?? "",
  ]);
  await db.exec("set role authenticated;");
  try {
    await db.query("select public.delete_household($1)", [householdId]);
  } finally {
    await db.exec("reset role;");
  }
}

async function snapshot(db) {
  const state = {};
  for (const table of stateTables) {
    state[table] = (
      await db.query(`select to_jsonb(row) as value from ${table} row
      order by to_jsonb(row)::text`)
    ).rows;
  }
  return state;
}

for (const history of ["allocated", "settled", "none"]) {
  test(`owner deletes a populated Space with ${history} split history`, async (t) => {
    const db = await fixture(t, { history });
    const originalTransactions = (
      await db.query(
        `select id,user_id,amount_cents,currency,date,category,type
      from expenses where household_id=$1 order by id`,
        [ids.space],
      )
    ).rows;
    const otherSpaceBefore = (
      await db.query(
        "select to_jsonb(e) as value from expenses e where household_id=$1",
        [ids.otherSpace],
      )
    ).rows;
    await deleteAs(db, ids.owner);
    assert.deepEqual(
      (
        await db.query(`select id,user_id,amount_cents,currency,date,category,type
      from expenses where household_id is null order by id`)
      ).rows,
      originalTransactions,
    );
    assert.equal(
      (await db.query("select * from households where id=$1", [ids.space])).rows
        .length,
      0,
    );
    for (const table of [
      "household_members",
      "accounts",
      "account_transfers",
      "expense_split_groups",
      "household_settlement_events",
      "household_settlement_event_allocations_v2",
    ]) {
      assert.equal(
        (
          await db.query(`select * from ${table} where household_id=$1`, [
            ids.space,
          ])
        ).rows.length,
        0,
        table,
      );
    }
    for (const table of [
      "expense_split_lines",
      "household_settlement_finalized_split_groups",
    ]) {
      assert.equal(
        (await db.query(`select * from ${table}`)).rows.length,
        0,
        table,
      );
    }
    assert.equal(
      (
        await db.query(
          "select * from expenses where split_group_id is not null",
        )
      ).rows.length,
      0,
    );
    const wallets = (
      await db.query(
        "select account_id,count(*)::int as count from expenses where household_id is null group by account_id order by account_id",
      )
    ).rows;
    assert.deepEqual(wallets, [
      { account_id: ids.personalWallet, count: 27 },
      { account_id: null, count: 28 },
    ]);
    assert.deepEqual(
      (
        await db.query(
          "select to_jsonb(e) as value from expenses e where household_id=$1",
          [ids.otherSpace],
        )
      ).rows,
      otherSpaceBefore,
    );
    assert.equal(
      (await db.query("select * from households where id=$1", [ids.otherSpace]))
        .rows.length,
      1,
    );
  });
}

test("the shipped deletion path reproduces the paid-split failure without partial writes", async (t) => {
  const db = await fixture(t, { applyFix: false });
  const before = await snapshot(db);
  await assert.rejects(() => deleteAs(db, ids.owner), {
    message: "settlement_replaced_split_group_cleanup_failed",
  });
  assert.deepEqual(await snapshot(db), before);
});

test("reapplying the follow-up preserves its definition, permissions and all data", async (t) => {
  const db = await fixture(t);
  const definition = () =>
    db.query(`select pg_get_functiondef(p.oid) as definition,
    p.prosecdef, p.proconfig, p.proacl from pg_proc p
    where p.oid='public.prepare_household_delete_wallet_cleanup()'::regprocedure`);
  const beforeDefinition = (await definition()).rows;
  const before = await snapshot(db);
  await db.exec(
    await migration("20261203150000_fix_household_delete_settlement_cleanup"),
  );
  assert.deepEqual((await definition()).rows, beforeDefinition);
  assert.deepEqual(await snapshot(db), before);
});

test("admin membership and unauthenticated callers cannot delete a Space", async (t) => {
  const db = await fixture(t);
  await db.query("insert into household_members values ($1,$2,'admin')", [
    ids.space,
    ids.admin,
  ]);
  const before = await snapshot(db);
  for (const user of [ids.admin, ids.formerMember, null]) {
    await assert.rejects(() => deleteAs(db, user), {
      message: user
        ? "Only the space owner can delete this space"
        : "Not authenticated",
      code: user ? "42501" : "28000",
    });
    assert.deepEqual(await snapshot(db), before);
  }
});

test("ordinary split edits and direct system-wallet deletion remain protected", async (t) => {
  const db = await fixture(t);
  await db.exec(
    "select set_config('request.jwt.claim.role','service_role',false);",
  );
  const before = await snapshot(db);
  await assert.rejects(
    () =>
      db.exec(`update expenses set split_group_id=null
    where id=md5('expense-1')::uuid;`),
    { message: "settlement_split_group_with_payments_is_immutable" },
  );
  await assert.rejects(() => db.exec("delete from expense_split_groups;"), {
    message: "settlement_split_group_requires_atomic_write",
  });
  await assert.rejects(
    () => db.query("delete from accounts where id=$1", [ids.wallet]),
    {
      message: "System account cannot be deleted",
    },
  );
  assert.deepEqual(await snapshot(db), before);
});

test("a later cleanup failure rolls back the Space, splits, payments and transactions", async (t) => {
  const db = await fixture(t);
  await db.exec(`create function fail_personal_move() returns trigger language plpgsql as $$
    begin if old.household_id is not null and new.household_id is null then
      raise exception 'injected_cleanup_failure'; end if; return new; end; $$;
    create trigger fail_personal_move before update on expenses
      for each row execute function fail_personal_move();`);
  const before = await snapshot(db);
  await assert.rejects(() => deleteAs(db, ids.owner), {
    message: "injected_cleanup_failure",
  });
  assert.deepEqual(await snapshot(db), before);
  assert.equal(
    (
      await db.query(
        "select nullif(current_setting('moneko.deleting_household_ids',true),'') as value",
      )
    ).rows[0].value,
    null,
  );
});
