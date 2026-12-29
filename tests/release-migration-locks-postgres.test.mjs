// The 6.0.5 migrations run while people use the apps. A live request takes the
// lock of a Space first and writes tables after it, so a migration that locks a
// table and then waits for a Space, or for rows a request holds, deadlocks with
// it. Every transaction of every file is stopped before its commit here, and
// PostgreSQL is asked what it holds.
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { test } from "node:test";
import {
  applyMigration,
  createSpace,
  createUser,
  fullSchema,
  newId,
} from "./full-schema-postgres.mjs";

const migrations = new URL("../supabase/migrations/", import.meta.url);
const FIRST = "20261224100000";
const RECONNECT = "20261224103000_bank_reconnect_keeps_wallet.sql";
const SPLITS = "20261226032000_splits_follow_space_members.sql";
const SPLIT_REPAIR = "20261226032500_fit_existing_splits_to_members.sql";
const EVERY_15_DAYS = "20261226070000_recurring_every_15_days_is_daily.sql";
const SUGGESTIONS = "20261229100000_recurring_suggestions.sql";
// Copies what is settled and switches the balance functions in one step, so no
// settlement may read or write in between. It takes its Space locks first, like
// a live request, and locks one table that nothing it does afterwards waits for.
const COPY = {
  file: "20261227010000_shared_income_creates_no_debt.sql",
  transaction: 4,
  locked: ["expense_split_groups"],
};
// Adds one policy to each of three tables in one transaction. Accepted: it is
// quick, has a time limit, and a failure rolls all three back.
const POLICIES = {
  file: "20261224100000_space_rows_need_membership.sql",
  locked: ["budget_envelopes", "budgets", "expenses"],
};
const rows = async (db, sql, params) => (await db.query(sql, params)).rows;

/** The SQL of each transaction, without its commit. A file without `begin` is one. */
function transactionsOf(sql) {
  const parts = sql.split(/^commit;$/m);
  const rest = parts.pop();
  assert.ok(
    parts.length === 0 || rest.trim() === "",
    "nothing runs after the last commit",
  );
  return parts.length === 0 ? [`begin;\n${rest}`] : parts;
}

/** What the open transaction holds on tables that were there before it. */
async function held(db, existing) {
  const locks = await rows(
    db,
    `select locktype, mode, relation::regclass::text as name
    from pg_locks where granted`,
  ); // The only connection: PGlite has no process IDs.
  const on = (...modes) =>
    [
      ...new Set(
        locks
          .filter(
            ({ locktype, mode, name }) =>
              locktype === "relation" &&
              modes.includes(mode) &&
              existing.has(name),
          )
          .map(({ name }) => name),
      ),
    ].sort();
  return {
    // None of these lets a live request write the table.
    locked: on(
      "ShareLock",
      "ShareRowExclusiveLock",
      "ExclusiveLock",
      "AccessExclusiveLock",
    ),
    written: on("RowExclusiveLock"),
    spaces: locks.filter(({ locktype }) => locktype === "advisory").length,
  };
}

/** A Space whose series still names someone who left, and a series of the removed type. */
async function world(db) {
  const [ana, ben, gone] = [
    await createUser(db),
    await createUser(db),
    await createUser(db),
  ];
  const space = await createSpace(db, ana, [ben]);
  const series = async (frequency, household) => {
    const id = newId();
    await db.query(
      `insert into public.expenses(id, user_id, household_id, date, amount_cents, currency, category, raw_text, is_recurring, recurrence_rule)
      values ($1, $2, $3, '2026-12-01', 900, 'EUR', 'housing', 'Rent', true, $4)`,
      [
        id,
        ana,
        household,
        { frequency, interval: 1, anchor_date: "2026-12-01" },
      ],
    );
    return id;
  };
  const rent = await series("monthly", space);
  const group = newId();
  await db.query(
    `insert into public.expense_split_groups(id, household_id, expense_id, payer_user_id, split_type, currency, total_amount_cents, is_recurring_template)
    values ($1, $2, $3, $4, 'amount', 'EUR', 900, true)`,
    [group, space, rent, gone],
  );
  for (const user of [ana, ben, gone]) {
    await db.query(
      `insert into public.expense_split_lines(split_group_id, user_id, amount_cents, is_settled) values ($1, $2, 300, false)`,
      [group, user],
    );
  }
  return {
    ana,
    ben,
    space,
    rent,
    group,
    gym: await series("semi_monthly", null),
  };
}

const stored = async (db, { rent, group, gym }) => ({
  lines: await rows(
    db,
    "select user_id, amount_cents from public.expense_split_lines where split_group_id = $1 order by user_id",
    [group],
  ),
  payer: (
    await rows(
      db,
      "select payer_user_id from public.expense_split_groups where id = $1",
      [group],
    )
  )[0].payer_user_id,
  linked: (
    await rows(db, "select split_group_id from public.expenses where id = $1", [
      rent,
    ])
  )[0].split_group_id,
  rule: (
    await rows(
      db,
      "select recurrence_rule from public.expenses where id = $1",
      [gym],
    )
  )[0].recurrence_rule,
});

test("no migration of this release keeps a table locked while it waits for a Space or for rows", async (t) => {
  const db = await fullSchema(t, { until: FIRST });
  const seeded = await world(db);
  const files = (await readdir(migrations))
    .filter((name) => name.endsWith(".sql") && name >= FIRST)
    .sort();
  const spaceLocks = [];
  for (const file of files) {
    for (const [index, sql] of transactionsOf(
      await readFile(new URL(file, migrations), "utf8"),
    ).entries()) {
      const existing = new Set(
        (
          await rows(
            db,
            `select oid::regclass::text as name from pg_class
        where relkind in ('r', 'p') and relnamespace in ('public'::regnamespace, 'auth'::regnamespace)`,
          )
        ).map(({ name }) => name),
      );
      await db.exec(sql);
      const { locked, written, spaces } = await held(db, existing);
      const where = `${file}, transaction ${index + 1}`;
      if (locked.length > 0) {
        // Waiting for a lock, it makes every later request wait behind it.
        const [{ lock_timeout }] = await rows(db, "show lock_timeout");
        assert.ok(
          ["5s", "10s"].includes(lock_timeout),
          `${where} waits for ${locked} without a limit`,
        );
      }
      if (file === COPY.file && index + 1 === COPY.transaction) {
        assert.deepEqual(locked, COPY.locked, where);
      } else if (locked.length > 0) {
        assert.equal(
          spaces,
          0,
          `${where} locks ${locked} and takes the lock of a Space`,
        );
        assert.deepEqual(
          written,
          [],
          `${where} locks ${locked} and changes stored rows`,
        );
        // A request that wrote the second table may wait for the first. (The
        // foreign keys of a new column or table lock auth.users in the same
        // statement; that is not counted.)
        const tables = locked.filter((name) => !name.startsWith("auth."));
        if (file === POLICIES.file) {
          assert.deepEqual(tables, POLICIES.locked, where);
        } else {
          assert.ok(tables.length <= 1, `${where} locks ${tables} together`);
        }
      }
      if (spaces > 0) spaceLocks.push(file);
      await db.exec("commit;");
    }
  }
  // The seeded rows made both repairs do their work.
  assert.ok(spaceLocks.includes(SPLIT_REPAIR));
  const after = await stored(db, seeded);
  assert.deepEqual(
    after.lines.map(({ amount_cents }) => amount_cents),
    [450, 450],
  );
  assert.deepEqual([after.payer, after.linked], [null, seeded.group]);
  assert.deepEqual(after.rule, {
    frequency: "daily",
    interval: 15,
    anchor_date: "2026-12-01",
  });
});

test("a repair that stopped halfway can run again from the start", async (t) => {
  const db = await fullSchema(t, { until: SPLITS });
  const seeded = await world(db);
  for (const file of [SPLITS, SPLIT_REPAIR, EVERY_15_DAYS]) {
    const sql = await readFile(new URL(file, migrations), "utf8");
    const parts = transactionsOf(sql);
    // Every transaction before the last one was committed, the last one failed.
    for (const part of parts.slice(0, -1)) await db.exec(`${part}\ncommit;`);
    await assert.rejects(
      db.exec(`${parts.at(-1)}\nselect 1 / 0;`),
      /division by zero/,
    );
    await db.exec("rollback;");
    await applyMigration(db, file);
    const once = await stored(db, seeded);
    await applyMigration(db, file);
    assert.deepEqual(
      await stored(db, seeded),
      once,
      `${file} changes nothing the second time`,
    );
  }
  const after = await stored(db, seeded);
  assert.deepEqual(
    after.lines.map(({ amount_cents }) => amount_cents),
    [450, 450],
  );
  assert.deepEqual(after.rule, {
    frequency: "daily",
    interval: 15,
    anchor_date: "2026-12-01",
  });
});

test("the bank reconnect migration that stopped after its first step can run again", async (t) => {
  const db = await fullSchema(t, { until: RECONNECT });
  const parts = transactionsOf(
    await readFile(new URL(RECONNECT, migrations), "utf8"),
  );
  assert.equal(parts.length, 2);
  await db.exec(`${parts[0]}\ncommit;`);
  await assert.rejects(
    db.exec(`${parts[1]}\nselect 1 / 0;`),
    /division by zero/,
  );
  await db.exec("rollback;");
  await applyMigration(db, RECONNECT);
  await applyMigration(db, RECONNECT);
  assert.deepEqual(
    await rows(
      db,
      `select tgname from pg_trigger where tgrelid = 'public.bank_accounts'::regclass
      and tgname like 'bank_account_re%_v1' order by tgname`,
    ),
    [
      { tgname: "bank_account_reconnect_uses_wallet_v1" },
      { tgname: "bank_account_removal_keeps_wallet_v1" },
    ],
  );
});

test("the recurring suggestions migration can run again after any of its steps", async (t) => {
  const db = await fullSchema(t, { until: SUGGESTIONS });
  const parts = transactionsOf(
    await readFile(new URL(SUGGESTIONS, migrations), "utf8"),
  );
  for (let done = 1; done <= parts.length; done += 1) {
    for (const part of parts.slice(0, done)) await db.exec(`${part}\ncommit;`);
  }
  assert.deepEqual(
    await rows(
      db,
      `select conname as name, convalidated as checked from pg_constraint
      where conname like '%confirmation_source_check' order by conname`,
    ),
    [
      { name: "expenses_recurring_confirmation_source_check", checked: true },
      {
        name: "recurring_occurrences_confirmation_source_check",
        checked: true,
      },
    ],
  );
  assert.deepEqual(
    await rows(
      db,
      `select tgname as name from pg_trigger
      where tgname in ('follow_linked_recurring_payment', 'forget_recurring_suggestion_dismissals') order by tgname`,
    ),
    [
      { name: "follow_linked_recurring_payment" },
      { name: "forget_recurring_suggestion_dismissals" },
    ],
  );
});
