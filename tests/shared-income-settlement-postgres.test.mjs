// Shared income creates no debt between members, and what past settlements
// closed of it stays closed. The whole shipped schema runs in-process: history
// is written with the released functions, then the migration is applied to it.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  applyMigration,
  asUser,
  createSpace,
  createUser,
  fullSchema,
  newId,
} from "./full-schema-postgres.mjs";

const MIGRATION = "20261227010000_shared_income_creates_no_debt.sql";
const rows = async (db, sql, params) => (await db.query(sql, params)).rows;

/** A Space of `size` members: { space, members: [owner, ...] }. */
async function home(db, size = 2) {
  const members = [];
  for (let index = 0; index < size; index += 1)
    members.push(await createUser(db));
  const space = await createSpace(db, members[0], members.slice(1));
  return { space, members };
}

/** Writes a split transaction as the apps' saves do. `shares` is [[user, cents]]. */
async function save(
  db,
  { space, members },
  type,
  payer,
  shares,
  { currency = "EUR", expense = newId(), group = newId() } = {},
) {
  const total = shares.reduce((sum, [, cents]) => sum + cents, 0);
  const lines = members.map((user) => ({
    user_id: user,
    amount_cents: shares
      .filter(([owner]) => owner === user)
      .reduce((sum, [, cents]) => sum + cents, 0),
  }));
  const [known] = await rows(
    db,
    "select household_id, currency, amount_cents, split_group_id, account_id from public.expenses where id = $1",
    [expense],
  );
  if (!known) {
    await db.query(
      `insert into public.expenses(id, user_id, household_id, date, amount_cents, currency, category, raw_text, type)
      values ($1, $2, $3, '2026-12-01', $4, $5, $6, 'Entry', $7)`,
      [
        expense,
        payer,
        space,
        total,
        currency,
        type === "income" ? "salary" : "groceries",
        type,
      ],
    );
  }
  await db.query(
    "select public.households_commit_expense_split_write_v3($1, $2, $3, $4, $1, 'amount', $5, $6, 'Entry', $7, $8, $9)",
    [
      payer,
      expense,
      group,
      space,
      currency,
      total,
      JSON.stringify(lines),
      JSON.stringify(
        known ?? {
          household_id: space,
          currency,
          amount_cents: total,
          split_group_id: null,
          account_id: null,
        },
      ),
      known?.split_group_id ?? null,
    ],
  );
  return { expense, group };
}

/** What `user` sees with `other`; the balance, the breakdown and the snapshot must agree. */
async function seen(db, space, user, other, currency = "EUR") {
  const [balance] = await asUser(
    db,
    user,
    "select * from public.households_get_pairwise_settlement_balances_v2($1, $2) where other_user_id = $3",
    [space, currency, other],
  );
  const [{ calculation }] = await asUser(
    db,
    user,
    "select public.households_get_settlement_calculation_v3($1, $2, $3) calculation",
    [space, other, currency],
  );
  const net = Number(balance?.net_cents ?? 0);
  assert.equal(calculation.net_cents, net, "the snapshot has the balance");
  assert.equal(
    calculation.rows.reduce(
      (sum, row) =>
        sum +
        (row.direction === "you_owe" ? 1 : -1) * row.remaining_amount_cents,
      0,
    ),
    net,
    "the breakdown adds up to the balance",
  );
  assert.equal(
    await localNet(db, space, user, other, currency),
    net,
    "the apps compute the same from the split groups",
  );
  return { net, balance, calculation };
}

/** The balance as Mobile works it out from the split groups while a change waits. */
async function localNet(db, space, user, other, currency) {
  const [{ groups }] = await asUser(
    db,
    user,
    "select public.households_get_split_groups_snapshot_v1($1) groups",
    [space],
  );
  const [{ events }] = await asUser(
    db,
    user,
    "select public.households_get_settlement_events_snapshot_v1($1) events",
    [space],
  );
  const between = (creditor, debtor) =>
    creditor === other && debtor === user
      ? 1
      : creditor === user && debtor === other
        ? -1
        : 0;
  let cents = 0;
  assert.equal(
    new Set(groups.splits.map(({ id }) => id)).size,
    groups.split_count,
  );
  for (const group of groups.splits) {
    if (group.is_income || group.expense_deleted || group.currency !== currency)
      continue;
    for (const line of group.expense_split_lines)
      cents += between(group.payer_user_id, line.user_id) * line.amount_cents;
  }
  for (const event of events.events) {
    if (event.currency === currency)
      cents -=
        between(event.payer_user_id, event.participant_user_id) *
        event.amount_cents;
  }
  return cents;
}

/** The balance from both sides: what `user` owes `other` (negative: is owed). */
async function net(db, space, user, other, currency) {
  const mine = await seen(db, space, user, other, currency);
  const theirs = await seen(db, space, other, user, currency);
  assert.equal(mine.net + theirs.net, 0, "both members see mirrored numbers");
  return mine.net;
}

async function settle(
  db,
  space,
  user,
  other,
  cents,
  { mode = "both", currency = "EUR", token } = {},
) {
  token ??= (await seen(db, space, user, other, currency)).calculation
    .snapshot_token;
  const [{ reply }] = await asUser(
    db,
    user,
    "select public.households_settle_amount_and_notify_v2($1, $2, $3, $4, $5, $6, $7) reply",
    [space, other, mode, cents, currency, token, newId()],
  );
  return reply;
}
const pays = async (...args) =>
  assert.equal((await settle(...args)).status, "applied");
const settledIncome = async (db, space) =>
  Number(
    (
      await rows(
        db,
        "select coalesce(sum(amount_cents), 0) cents from public.household_settlement_settled_income where household_id = $1",
        [space],
      )
    )[0].cents,
  );

test("shared income stops being a debt; what was settled of it stays settled", async (t) => {
  const db = await fullSchema(t, { until: MIGRATION });
  const cases = {
    "income only, unpaid": {
      async history(at, [ana, ben]) {
        await save(db, at, "income", ana, [
          [ana, 150_000],
          [ben, 150_000],
        ]);
      },
      before: 150_000,
      after: 0,
      settled: 0,
    },
    "income partly paid": {
      async history(at, [ana, ben]) {
        await save(db, at, "income", ana, [
          [ana, 150_000],
          [ben, 150_000],
        ]);
        await pays(db, at.space, ben, ana, 50_000);
      },
      before: 100_000,
      after: 0,
      settled: 50_000,
    },
    "income fully paid": {
      async history(at, [ana, ben]) {
        await save(db, at, "income", ana, [
          [ana, 150_000],
          [ben, 150_000],
        ]);
        await pays(db, at.space, ben, ana, 150_000);
      },
      before: 0,
      after: 0,
      settled: 150_000,
    },
    "income netted against an expense, paid in full": {
      async history(at, [ana, ben]) {
        await save(db, at, "income", ana, [
          [ana, 150_000],
          [ben, 150_000],
        ]);
        await save(db, at, "expense", ben, [
          [ana, 20_000],
          [ben, 20_000],
        ]);
        await pays(db, at.space, ben, ana, 130_000);
      },
      before: 0,
      after: 0,
      settled: 150_000,
    },
    "income netted against a larger expense, paid in full by the earner": {
      async history(at, [ana, ben]) {
        await save(db, at, "income", ana, [
          [ana, 10_000],
          [ben, 10_000],
        ]);
        await save(db, at, "expense", ben, [
          [ana, 30_000],
          [ben, 30_000],
        ]);
        await pays(db, at.space, ana, ben, 20_000);
      },
      before: 0,
      after: 0,
      settled: 10_000,
    },
    "income netted against an expense, paid partly: the expense is still owed":
      {
        async history(at, [ana, ben]) {
          await save(db, at, "income", ana, [
            [ana, 150_000],
            [ben, 150_000],
          ]);
          await save(db, at, "expense", ben, [
            [ana, 20_000],
            [ben, 20_000],
          ]);
          await pays(db, at.space, ben, ana, 50_000);
        },
        before: 80_000,
        after: -20_000,
        settled: 50_000,
      },
    "a payment that covered an expense first and the income after it": {
      async history(at, [ana, ben]) {
        await save(db, at, "expense", ana, [
          [ana, 3_000],
          [ben, 3_000],
        ]);
        await save(db, at, "income", ana, [
          [ana, 150_000],
          [ben, 150_000],
        ]);
        await pays(db, at.space, ben, ana, 5_000);
      },
      before: 148_000,
      after: 0,
      settled: 2_000,
    },
    "a settled income and a later unpaid one": {
      async history(at, [ana, ben]) {
        await save(db, at, "income", ana, [
          [ana, 150_000],
          [ben, 150_000],
        ]);
        await pays(db, at.space, ben, ana, 150_000);
        await save(db, at, "income", ana, [
          [ana, 160_000],
          [ben, 160_000],
        ]);
        await save(db, at, "expense", ana, [
          [ana, 1_000],
          [ben, 1_000],
        ]);
      },
      before: 161_000,
      after: 1_000,
      settled: 150_000,
    },
    "an income edited after it was settled by netting": {
      async history(at, [ana, ben]) {
        const income = await save(db, at, "income", ana, [
          [ana, 10_000],
          [ben, 10_000],
        ]);
        await save(db, at, "expense", ben, [
          [ana, 30_000],
          [ben, 30_000],
        ]);
        await pays(db, at.space, ana, ben, 20_000);
        await save(
          db,
          at,
          "income",
          ana,
          [
            [ana, 25_000],
            [ben, 25_000],
          ],
          income,
        );
      },
      before: 15_000,
      after: 0,
      settled: 10_000,
    },
    "both members share an income": {
      async history(at, [ana, ben]) {
        await save(db, at, "income", ana, [
          [ana, 150_000],
          [ben, 150_000],
        ]);
        await save(db, at, "income", ben, [
          [ana, 100_000],
          [ben, 100_000],
        ]);
        await pays(db, at.space, ben, ana, 50_000);
      },
      before: 0,
      after: 0,
      settled: 250_000,
    },
  };
  for (const [name, current] of Object.entries(cases)) {
    current.at = await home(db);
    const [ana, ben] = current.at.members;
    await current.history(current.at, current.at.members);
    assert.equal(
      await net(db, current.at.space, ben, ana),
      current.before,
      `${name}: before`,
    );
  }
  await applyMigration(db, MIGRATION);
  for (const [name, { at, after, settled }] of Object.entries(cases)) {
    const [ana, ben] = at.members;
    assert.equal(await net(db, at.space, ben, ana), after, `${name}: after`);
    assert.equal(
      await settledIncome(db, at.space),
      settled,
      `${name}: settled part`,
    );
    // The rest of the pair's life: a new salary changes nothing, a new expense
    // is owed, and settling it in full brings back neither the old nor the new income.
    await save(db, at, "income", ana, [
      [ana, 90_000],
      [ben, 90_000],
    ]);
    assert.equal(
      await net(db, at.space, ben, ana),
      after,
      `${name}: a new income`,
    );
    await save(db, at, "expense", ana, [
      [ana, 41_000],
      [ben, 41_000],
    ]);
    assert.equal(
      await net(db, at.space, ben, ana),
      after + 41_000,
      `${name}: a new expense`,
    );
    await pays(db, at.space, ben, ana, after + 41_000);
    assert.equal(
      await net(db, at.space, ben, ana),
      0,
      `${name}: settled again`,
    );
    await save(db, at, "expense", ben, [
      [ana, 700],
      [ben, 700],
    ]);
    assert.equal(
      await net(db, at.space, ben, ana),
      -700,
      `${name}: the next expense`,
    );
    assert.equal(
      await settledIncome(db, at.space),
      settled,
      `${name}: the settled part never grows`,
    );
  }
});

test("a pair without shared income sees exactly what it saw", async (t) => {
  const db = await fullSchema(t, { until: MIGRATION });
  const at = await home(db, 3);
  const [ana, ben, cem] = at.members;
  await save(db, at, "expense", ana, [
    [ana, 3_000],
    [ben, 3_000],
    [cem, 3_000],
  ]);
  await save(db, at, "expense", ben, [
    [ana, 1_000],
    [ben, 1_000],
    [cem, 1_000],
  ]);
  await pays(db, at.space, ben, ana, 500);
  await pays(db, at.space, cem, ana, 3_000);
  await save(db, at, "expense", ana, [
    [ana, 800],
    [ben, 800],
    [cem, 800],
  ]);
  await save(
    db,
    at,
    "expense",
    ana,
    [
      [ana, 60],
      [ben, 60],
      [cem, 60],
    ],
    { currency: "USD" },
  );
  // Ben and Cem share an income in dollars only: their euros are untouched too.
  await save(
    db,
    at,
    "income",
    ben,
    [
      [ana, 0],
      [ben, 500],
      [cem, 500],
    ],
    { currency: "USD" },
  );
  const views = async () => {
    const all = {};
    for (const user of at.members) {
      for (const other of at.members.filter((member) => member !== user)) {
        for (const currency of ["EUR", "USD"]) {
          if (currency === "USD" && user !== ana && other !== ana) continue;
          all[`${user}:${other}:${currency}`] = await seen(
            db,
            at.space,
            user,
            other,
            currency,
          );
        }
      }
    }
    return all;
  };
  const before = await views();
  assert.notEqual(before[`${ben}:${ana}:EUR`].net, 0);
  await applyMigration(db, MIGRATION);
  assert.deepEqual(await views(), before);
  assert.equal(await net(db, at.space, cem, ben, "USD"), 0);
});

test("members, currencies and a former member are settled apart", async (t) => {
  const db = await fullSchema(t, { until: MIGRATION });
  const at = await home(db, 3);
  const [ana, ben, cem] = at.members;
  await save(db, at, "income", ana, [
    [ana, 100_000],
    [ben, 100_000],
    [cem, 100_000],
  ]);
  await save(
    db,
    at,
    "income",
    ana,
    [
      [ana, 7_000],
      [ben, 7_000],
      [cem, 7_000],
    ],
    { currency: "USD" },
  );
  await save(db, at, "expense", cem, [
    [ana, 2_000],
    [ben, 2_000],
    [cem, 2_000],
  ]);
  await pays(db, at.space, ben, ana, 100_000);
  await pays(db, at.space, cem, ana, 30_000);
  await pays(db, at.space, cem, ana, 1_000, { currency: "USD" });
  await asUser(
    db,
    cem,
    "delete from public.household_members where household_id = $1 and user_id = $2",
    [at.space, cem],
  );
  const former = () =>
    asUser(
      db,
      cem,
      "select other_user_id, currency, net_cents::int from public.households_get_former_space_balances_v1()",
    );
  assert.deepEqual(
    new Set(
      (await former()).map(
        (row) => `${row.other_user_id}:${row.currency}:${row.net_cents}`,
      ),
    ),
    new Set([`${ana}:EUR:68000`, `${ben}:EUR:-2000`, `${ana}:USD:6000`]),
  );
  await applyMigration(db, MIGRATION);
  // Ana still owes Cem her share of the expense; the salary owes nobody anything.
  assert.deepEqual(
    new Set(
      (await former()).map(
        (row) => `${row.other_user_id}:${row.currency}:${row.net_cents}`,
      ),
    ),
    new Set([`${ana}:EUR:-2000`, `${ben}:EUR:-2000`]),
  );
  assert.equal(await net(db, at.space, ben, ana), 0);
  assert.equal(await net(db, at.space, ben, ana, "USD"), 0);
  const [{ calculation }] = await asUser(
    db,
    ana,
    "select public.households_get_settlement_calculation_v3($1, $2, 'EUR') calculation",
    [at.space, cem],
  );
  assert.equal(calculation.net_cents, 2_000);
  const [{ reply }] = await asUser(
    db,
    ana,
    "select public.households_settle_amount_and_notify_v2($1, $2, 'to_member', 2000, 'EUR', $3, $4) reply",
    [at.space, cem, calculation.snapshot_token, newId()],
  );
  assert.deepEqual(
    [reply.status, reply.cleared_pair_balance],
    ["applied", true],
  );
  assert.deepEqual(
    (await former()).map((row) => row.other_user_id),
    [ben],
  );
});

test("nobody can settle a shared income, and a settlement leaves it free to change", async (t) => {
  const db = await fullSchema(t);
  const at = await home(db);
  const [ana, ben] = at.members;
  const { space } = at;
  const income = await save(db, at, "income", ana, [
    [ana, 150_000],
    [ben, 150_000],
  ]);
  for (const [user, other] of [
    [ben, ana],
    [ana, ben],
  ]) {
    for (const mode of ["to_member", "from_member", "both"]) {
      assert.equal(
        (await settle(db, space, user, other, 100, { mode })).status,
        "nothing_to_settle",
      );
    }
    const [{ settled }] = await asUser(
      db,
      user,
      "select public.households_settle_all_debts_and_notify($1, $2, 'both') settled",
      [space, other],
    );
    assert.equal(settled, 0);
  }
  await save(db, at, "expense", ana, [
    [ana, 6_000],
    [ben, 6_000],
  ]);
  // Only the expense can be paid: not a cent more, and only in its direction.
  assert.equal(
    (await settle(db, space, ben, ana, 6_001)).status,
    "snapshot_conflict",
  );
  assert.equal(
    (await settle(db, space, ana, ben, 6_000, { mode: "to_member" })).status,
    "nothing_to_settle",
  );
  const [{ settled }] = await asUser(
    db,
    ana,
    "select public.households_settle_all_debts_and_notify($1, $2, 'from_member') settled",
    [space, ben],
  );
  assert.equal(settled, 1);
  assert.equal(await net(db, space, ben, ana), 0);
  assert.deepEqual(
    await rows(
      db,
      "select sum(amount_cents)::int cents, bool_and(cleared_pair_balance) cleared from public.household_settlement_events where household_id = $1",
      [space],
    ),
    [{ cents: 6_000, cleared: true }],
  );
  for (const table of [
    "household_settlement_event_allocations_v2",
    "household_settlement_cycle_baseline_lines",
  ]) {
    assert.deepEqual(
      await rows(db, `select 1 from public.${table} where expense_id = $1`, [
        income.expense,
      ]),
      [],
      table,
    );
  }

  await save(
    db,
    at,
    "income",
    ana,
    [
      [ana, 90_000],
      [ben, 110_000],
    ],
    income,
  );
  assert.equal(await net(db, space, ben, ana), 0);
  await db.query(
    "update public.expenses set deleted_at = now(), deleted_reason = 'user_deleted' where id = $1",
    [income.expense],
  );
  assert.equal(await net(db, space, ben, ana), 0);
});

/** Ana's income and Ben's larger expense, closed by one payment. */
async function netted(db, at) {
  const [ana, ben] = at.members;
  const income = await save(db, at, "income", ana, [
    [ana, 10_000],
    [ben, 10_000],
  ]);
  await save(db, at, "expense", ben, [
    [ana, 30_000],
    [ben, 30_000],
  ]);
  await pays(db, at.space, ana, ben, 20_000);
  return income;
}
async function paid(db, at) {
  const [ana, ben] = at.members;
  const income = await save(db, at, "income", ana, [
    [ana, 10_000],
    [ben, 10_000],
  ]);
  await pays(db, at.space, ben, ana, 10_000);
  return income;
}
const setType = (db, { expense }, type) =>
  db.query("update public.expenses set type = $2 where id = $1", [
    expense,
    type,
  ]);
const remove = (db, { expense }, reason) =>
  db.query(
    "update public.expenses set deleted_at = now(), deleted_reason = $2 where id = $1",
    [expense, reason],
  );

/** Everything that can happen to a settled income: [settled by, change]. */
const changes = {
  "its amount changes": [
    netted,
    (db, at, income, [ana, ben]) =>
      save(
        db,
        at,
        "income",
        ana,
        [
          [ana, 1_000],
          [ben, 40_000],
        ],
        income,
      ),
  ],
  "Ben's share becomes zero": [
    netted,
    (db, at, income, [ana]) =>
      save(db, at, "income", ana, [[ana, 20_000]], income),
  ],
  "its currency changes": [
    netted,
    (db, at, income, [ana, ben]) =>
      save(
        db,
        at,
        "income",
        ana,
        [
          [ana, 10_000],
          [ben, 10_000],
        ],
        { ...income, currency: "USD" },
      ),
  ],
  "Ben becomes its receiver": [
    netted,
    (db, at, income, [ana, ben]) =>
      save(
        db,
        at,
        "income",
        ben,
        [
          [ana, 10_000],
          [ben, 10_000],
        ],
        income,
      ),
  ],
  "it moves to Personal": [
    netted,
    async (db, at, income, [ana]) => {
      const [known] = await rows(
        db,
        "select household_id, currency, amount_cents, split_group_id, account_id from public.expenses where id = $1",
        [income.expense],
      );
      await db.query(
        "select public.households_remove_expense_split_v3($1, $2, $3, null, 'EUR', $4, null, $5)",
        [
          ana,
          income.expense,
          known.split_group_id,
          known.amount_cents,
          JSON.stringify(known),
        ],
      );
    },
  ],
  "the bank removes it": [
    paid,
    (db, at, income) => remove(db, income, "provider_removed"),
  ],
  "the bank removes it after it was netted": [
    netted,
    (db, at, income) => remove(db, income, "provider_removed"),
  ],
  "the bank calls it an expense and an income again": [
    netted,
    async (db, at, income) => {
      await setType(db, income, "expense");
      await setType(db, income, "income");
    },
  ],
};

test("whatever happens to a settled income, before the change or after it, it stays settled", async (t) => {
  const db = await fullSchema(t, { until: MIGRATION });
  const cases = [];
  for (const [name, [settledBy, change]] of Object.entries(changes)) {
    for (const when of ["before", "after"]) {
      const at = await home(db);
      const income = await settledBy(db, at);
      if (when === "before") await change(db, at, income, at.members);
      cases.push({ name: `${name}, ${when}`, when, at, income, change });
    }
  }
  // Until December 2026 a user could delete a settled income as well.
  const at = await home(db);
  const deleted = await paid(db, at);
  await db.exec(
    "alter table public.expenses disable trigger refuse_settled_expense_deletion",
  );
  await remove(db, deleted, "user_deleted");
  await db.exec(
    "alter table public.expenses enable trigger refuse_settled_expense_deletion",
  );
  cases.push({ name: "deleted by the user", at });
  assert.equal(
    await net(db, at.space, at.members[1], at.members[0]),
    -10_000,
    "the false debt it left",
  );

  await applyMigration(db, MIGRATION);
  for (const { name, when, at, income, change } of cases) {
    const [ana, ben] = at.members;
    if (when === "after") await change(db, at, income, at.members);
    for (const currency of ["EUR", "USD"])
      assert.equal(
        await net(db, at.space, ben, ana, currency),
        0,
        `${name}: ${currency}`,
      );
    await save(db, at, "expense", ana, [
      [ana, 700],
      [ben, 700],
    ]);
    await pays(db, at.space, ben, ana, 700);
    assert.equal(await net(db, at.space, ben, ana), 0, `${name}: later`);
  }
  const { income } = cases.find(
    ({ name }) => name === "the bank removes it after it was netted, before",
  );
  await db.query(
    "update public.expenses set deleted_at = null, deleted_reason = null where id = $1",
    [income.expense],
  );
  await assert.rejects(
    remove(db, income, "user_deleted"),
    /SETTLED_EXPENSE_LOCKED/,
  );
});

test("what was already paid back of a removed income is not settled any more", async (t) => {
  const db = await fullSchema(t, { until: MIGRATION });
  const cases = [];
  const add = async (name, before, after, history) => {
    const at = await home(db);
    await history(at, ...at.members);
    assert.equal(
      await net(db, at.space, at.members[1], at.members[0]),
      before,
      name,
    );
    cases.push({ name, at, after });
  };
  await add(
    "a paid income the bank removed",
    -8_000,
    0,
    async (at, ana, ben) => {
      await remove(db, await paid(db, at), "provider_removed");
      await pays(db, at.space, ana, ben, 2_000);
    },
  );
  await add(
    "a netted income moved to Personal",
    -6_000,
    0,
    async (at, ana, ben) => {
      const income = await netted(db, at);
      await changes["it moves to Personal"][1](db, at, income, at.members);
      await pays(db, at.space, ana, ben, 4_000);
    },
  );
  // An expense paid back: the rest of it is still owed, the income is not.
  await add(
    "a paid expense the bank removed",
    -2_500,
    -2_500,
    async (at, ana, ben) => {
      await paid(db, at);
      const expense = await save(db, at, "expense", ana, [
        [ana, 5_000],
        [ben, 5_000],
      ]);
      await save(db, at, "expense", ana, [
        [ana, 1_000],
        [ben, 1_000],
      ]);
      await pays(db, at.space, ben, ana, 5_500);
      await remove(db, expense, "provider_removed");
      await pays(db, at.space, ana, ben, 2_000);
    },
  );
  await applyMigration(db, MIGRATION);
  for (const { name, at, after } of cases)
    assert.equal(
      await net(db, at.space, at.members[1], at.members[0]),
      after,
      name,
    );
});

test("the bank corrects a shared transaction to an income or an expense", async (t) => {
  const db = await fullSchema(t);
  // What was paid of an expense stays settled; the rest is no longer owed.
  for (const [cents, other] of [
    [4_000, 0],
    [10_000, 0],
    [7_000, 3_000],
  ]) {
    const at = await home(db);
    const [ana, ben] = at.members;
    const entry = await save(db, at, "expense", ana, [
      [ana, 10_000],
      [ben, 10_000],
    ]);
    if (other)
      await save(db, at, "expense", ben, [
        [ana, other],
        [ben, other],
      ]);
    await pays(db, at.space, ben, ana, cents);
    await setType(db, entry, "income");
    assert.equal(await net(db, at.space, ben, ana), 0, `paid ${cents}`);
  }
  // Also when it was netted and has left the Space since.
  const left = await home(db);
  const moved = await save(
    db,
    left,
    "expense",
    left.members[0],
    left.members.map((user) => [user, 10_000]),
  );
  await save(
    db,
    left,
    "expense",
    left.members[1],
    left.members.map((user) => [user, 30_000]),
  );
  await pays(db, left.space, ...left.members, 20_000);
  await changes["it moves to Personal"][1](db, left, moved, left.members);
  assert.equal(
    await net(db, left.space, left.members[1], left.members[0]),
    -10_000,
  );
  await setType(db, moved, "income");
  assert.equal(await net(db, left.space, left.members[1], left.members[0]), 0);

  // An unpaid income that is an expense after all is owed from then on, and
  // locked once it has been paid.
  const at = await home(db);
  const [ana, ben] = at.members;
  const entry = await save(db, at, "income", ana, [
    [ana, 5_000],
    [ben, 5_000],
  ]);
  await save(db, at, "expense", ana, [
    [ana, 1_000],
    [ben, 1_000],
  ]);
  await pays(db, at.space, ben, ana, 1_000);
  await setType(db, entry, "expense");
  assert.equal(await net(db, at.space, ben, ana), 5_000);
  await pays(db, at.space, ben, ana, 2_000);
  assert.equal(await net(db, at.space, ben, ana), 3_000);
  await assert.rejects(
    remove(db, entry, "user_deleted"),
    /SETTLED_EXPENSE_LOCKED/,
  );
  await setType(db, entry, "income");
  assert.equal(await net(db, at.space, ben, ana), 0);
});

test("a corrected entry costs only the work of its own Spaces", async (t) => {
  const db = await fullSchema(t, { until: MIGRATION });
  // Three Spaces with an open, a partly paid and a fully paid income, and one
  // income that has left its Space since.
  const incomes = [];
  for (const paid of [0, 4_000, 14_000]) {
    const at = await home(db);
    const [ana, ben] = at.members;
    const shares = at.members.map((user) => [user, 10_000]);
    const income = await save(db, at, "income", ana, shares);
    await save(db, at, "expense", ana, [[ben, 4_000]]);
    if (paid) await pays(db, at.space, ben, ana, paid);
    incomes.push({ at, income });
  }
  const left = await home(db);
  const moved = await netted(db, left);
  await changes["it moves to Personal"][1](db, left, moved, left.members);
  incomes.push({ at: left, income: moved });
  await applyMigration(db, MIGRATION);

  const recorded = (where = "true", params = []) =>
    rows(
      db,
      `select household_id, expense_id, payer_user_id, participant_user_id, currency, amount_cents
      from public.household_settlement_settled_income where ${where} order by household_id, expense_id`,
      params,
    );
  const all = await recorded();
  assert.deepEqual(
    all.map((row) => Number(row.amount_cents)).sort((a, b) => a - b),
    [4_000, 10_000, 10_000],
  );

  // One entry at a time in its own Space records the same amounts.
  await db.exec("truncate public.household_settlement_settled_income");
  for (const { at, income } of incomes) {
    await db.query(
      "select public.households_record_settled_income_v1($1, $2)",
      [[at.space], income.expense],
    );
  }
  assert.deepEqual(await recorded(), all);
  // Another Space is not looked at, whatever the entry.
  await db.exec("truncate public.household_settlement_settled_income");
  await db.query("select public.households_record_settled_income_v1($1)", [
    [incomes[1].at.space],
  ]);
  assert.deepEqual(
    await recorded(),
    all.filter((row) => row.household_id === incomes[1].at.space),
  );

  // The bank corrects an entry that was never shared: nothing is worked out.
  await db.exec(
    "alter function public.households_record_settled_income_v1 rename to not_for_entries_without_a_split",
  );
  const [ana] = incomes[0].at.members;
  const personal = newId();
  await db.query(
    `insert into public.expenses(id, user_id, date, amount_cents, currency, category, raw_text, type)
    values ($1, $2, '2026-12-01', 5000, 'EUR', 'groceries', 'Entry', 'expense')`,
    [personal, ana],
  );
  await setType(db, { expense: personal }, "income");
  await setType(db, { expense: personal }, "expense");
  const shared = await save(db, incomes[0].at, "expense", ana, [[ana, 100]]);
  await assert.rejects(
    setType(db, shared, "income"),
    /households_record_settled_income_v1.* does not exist/,
  );
});

test("payments from before July 2026 count as full when they left the pair at zero", async (t) => {
  const db = await fullSchema(t, { until: MIGRATION });
  const spaces = [];
  for (const { cents, edited, later, after } of [
    { cents: 130_000, after: 0 },
    // A part payment since then: for the new entry, not for the old income.
    { cents: 130_000, later: "expense", after: 30_000 },
    { cents: 130_000, later: "income", after: 0 },
    { cents: 130_000, edited: true, after: 0 },
    { cents: 50_000, after: -20_000 },
  ]) {
    const at = await home(db);
    const [ana, ben] = at.members;
    const income = await save(db, at, "income", ana, [
      [ana, 150_000],
      [ben, 150_000],
    ]);
    await save(db, at, "expense", ben, [
      [ana, 20_000],
      [ben, 20_000],
    ]);
    // As recorded then: no balance, no allocation, and no cycle.
    await db.exec(
      "alter table public.household_settlement_events disable trigger trg_allocate_settlement_event_v2",
    );
    const [event] = await rows(
      db,
      `insert into public.household_settlement_events(household_id, actor_user_id, payer_user_id, participant_user_id, currency, amount_cents, mode)
      values ($1, $2, $3, $2, 'EUR', $4, 'both') returning id, settlement_ledger_seq`,
      [at.space, ben, ana, cents],
    );
    await db.exec(
      "alter table public.household_settlement_events enable trigger trg_allocate_settlement_event_v2",
    );
    // What the July migration (20260716143000) recorded of the pair.
    const [first, second] = [ana, ben].sort();
    const [cutover] = await rows(
      db,
      `insert into public.household_settlement_legacy_cutovers_v3(household_id, user_a_id, user_b_id, currency,
        cutover_ledger_seq, carryover_net_user_a_cents, latest_ambiguous_event_id, latest_ambiguous_event_ledger_seq)
      values ($1, $2, $3, 'EUR', nextval('public.household_settlement_ledger_seq'), $4, $5, $6) returning id`,
      [
        at.space,
        first,
        second,
        (first === ben ? 1 : -1) * (130_000 - cents),
        event.id,
        event.settlement_ledger_seq,
      ],
    );
    await db.query(
      `insert into public.household_settlement_legacy_cutover_lines_v3(cutover_id, household_id, split_line_id, split_group_id, expense_id,
        payer_user_id, participant_user_id, currency, amount_cents, signed_for_user_a_cents, settlement_ledger_seq, expense_date, expense_type)
      select $1, g.household_id, l.id, g.id, g.expense_id, g.payer_user_id, l.user_id, g.currency, l.amount_cents,
        case when l.user_id = $2 then l.amount_cents else -l.amount_cents end, l.settlement_ledger_seq, now(), e.type::text
      from public.expense_split_lines l join public.expense_split_groups g on g.id = l.split_group_id
      join public.expenses e on e.id = g.expense_id where g.household_id = $3 and l.user_id <> g.payer_user_id`,
      [cutover.id, first, at.space],
    );
    if (edited)
      await save(
        db,
        at,
        "income",
        ana,
        [
          [ana, 170_000],
          [ben, 170_000],
        ],
        income,
      );
    if (later) {
      await save(db, at, later, ana, [
        [ana, 50_000],
        [ben, 50_000],
      ]);
      await pays(db, at.space, ben, ana, 20_000);
    }
    assert.equal(
      await net(db, at.space, ben, ana),
      130_000 - cents + (edited ? 20_000 : 0) + (later ? 30_000 : 0),
    );
    spaces.push({ at, after });
  }
  await applyMigration(db, MIGRATION);
  for (const { at, after } of spaces)
    assert.equal(await net(db, at.space, at.members[1], at.members[0]), after);
});

test("a confirmed shared recurring income creates no debt", async (t) => {
  const db = await fullSchema(t);
  const at = await home(db);
  const [ana, ben] = at.members;
  const due = new Date(Date.now() - 3 * 86_400_000).toISOString().slice(0, 10);
  const series = newId();
  await db.query(
    `insert into public.expenses(id, user_id, household_id, date, amount_cents, currency, category, raw_text, type, is_recurring, recurrence_rule)
    values ($1, $2, $3, $4, 300000, 'EUR', 'salary', 'Salary', 'income', true, $5)`,
    [
      series,
      ana,
      at.space,
      due,
      { frequency: "monthly", interval: 1, anchor_date: due },
    ],
  );
  const [{ reply }] = await rows(
    db,
    "select public.confirm_recurring_occurrence_v1($1, $2, $3, $3, 300000, null, null, null, $4, null, false) reply",
    [
      ana,
      series,
      due,
      JSON.stringify({
        splitType: "equal",
        memberSplits: [{ userId: ana }, { userId: ben }],
      }),
    ],
  );
  assert.deepEqual(
    [reply.transaction.type, reply.transaction.amount_cents],
    ["income", 300_000],
  );
  assert.equal(await net(db, at.space, ben, ana), 0);
});

test("random histories: the balance is expenses minus payments plus what was settled of income", async (t) => {
  const db = await fullSchema(t, { until: MIGRATION });
  let seed = 20261227;
  const random = (limit) => {
    seed = (seed * 48_271) % 2_147_483_647;
    return seed % limit;
  };
  // The rule written a second time: per pair, what `debtor` owes `creditor`.
  const pairs = new Map();
  const pair = (space, currency, a, b) => {
    const key = [space, currency, ...[a, b].sort()].join(":");
    if (!pairs.has(key))
      pairs.set(key, {
        space,
        currency,
        members: [a, b].sort(),
        lines: [],
        paid: [],
        closedIncome: 0,
      });
    return pairs.get(key);
  };
  let incomeCounts = true;
  const signed = (state, creditor, cents) =>
    state.members[0] === creditor ? -cents : cents;
  const owed = (state) =>
    state.lines
      .filter(
        (line) => line.type === "expense" || (incomeCounts && !line.closed),
      )
      .reduce(
        (sum, line) => sum + signed(state, line.creditor, line.cents),
        0,
      ) +
    state.closedIncome -
    state.paid.reduce(
      (sum, payment) => sum + signed(state, payment.creditor, payment.cents),
      0,
    );
  const spaces = [await home(db, 2), await home(db, 3), await home(db, 3)];
  const step = async () => {
    const at = spaces[random(spaces.length)];
    const currency = random(4) ? "EUR" : "USD";
    const creditor = at.members[random(at.members.length)];
    if (random(5) < 3) {
      const type = random(2) ? "income" : "expense";
      const shares = at.members.map((user) => [
        user,
        random(6) ? 100 * (1 + random(90)) : 0,
      ]);
      if (shares.every(([, cents]) => cents === 0)) return;
      await save(db, at, type, creditor, shares, { currency });
      for (const [user, cents] of shares) {
        if (user !== creditor && cents)
          pair(at.space, currency, creditor, user).lines.push({
            type,
            creditor,
            cents,
            left: cents,
          });
      }
      return;
    }
    const other = at.members.filter((user) => user !== creditor)[
      random(at.members.length - 1)
    ];
    const state = pair(at.space, currency, creditor, other);
    const balance = owed(state);
    if (!balance) return;
    const full = random(2) === 0;
    let cents = full
      ? Math.abs(balance)
      : Math.max(1, Math.floor(Math.abs(balance) / 3));
    await pays(db, at.space, creditor, other, cents, { currency });
    const receiver = balance > 0 ? state.members[1] : state.members[0];
    state.paid.push({ creditor: receiver, cents });
    const open = state.lines.filter(
      (line) => !line.closed && (incomeCounts || line.type === "expense"),
    );
    for (const line of open.filter(
      (candidate) => candidate.creditor === receiver,
    )) {
      const part = Math.min(cents, line.left);
      line.left -= part;
      cents -= part;
    }
    if (Math.abs(balance) === state.paid.at(-1).cents)
      for (const line of open) line.left = 0;
  };
  const check = async (when) => {
    for (const state of pairs.values()) {
      assert.equal(
        await net(
          db,
          state.space,
          state.members[0],
          state.members[1],
          state.currency,
        ),
        owed(state),
        when,
      );
    }
  };
  for (let index = 0; index < 90; index += 1) await step();
  await check("before");
  await applyMigration(db, MIGRATION);
  incomeCounts = false;
  for (const state of pairs.values()) {
    for (const line of state.lines.filter(
      (candidate) => candidate.type === "income",
    )) {
      state.closedIncome += signed(
        state,
        line.creditor,
        line.cents - line.left,
      );
      line.closed = true;
    }
  }
  await check("after");
  for (let index = 0; index < 60; index += 1) await step();
  await check("later");
});

test("the settled part is private and goes with the Space", async (t) => {
  const db = await fullSchema(t, { until: MIGRATION });
  const at = await home(db);
  const [ana, ben] = at.members;
  await save(db, at, "income", ana, [
    [ana, 100],
    [ben, 100],
  ]);
  await pays(db, at.space, ben, ana, 100);
  await applyMigration(db, MIGRATION);
  assert.equal(await settledIncome(db, at.space), 100);
  await assert.rejects(
    asUser(db, ana, "select 1 from public.household_settlement_settled_income"),
    /permission denied/,
  );
  await db.query("delete from auth.users where id = $1", [ben]);
  assert.equal(await settledIncome(db, at.space), 0);
});
