// Every bank sync looks for possible transfers between the accounts of a link.
// 20261230000000 finds them in another way and leaves out the rows it used to
// write without changing them. The definition before it runs here on the same
// data: every row and every answer must be the same.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createSpace,
  createUser,
  fullSchema,
  grantPlus,
} from "./full-schema-postgres.mjs";
import {
  applySync,
  bankLink,
  bankRow,
  endSync,
  rows,
  startSync,
  sync,
} from "./support/bank-link.mjs";
import { numbers, previousDefinition } from "./support/previous-definition.mjs";

const PREVIOUS = previousDefinition(
  "20261228133000_bank_notice_keeps_syncing.sql",
  "public.apply_plaid_sync_batch_v1(",
);

const day = (offset) =>
  new Date(Date.UTC(2026, 10, 1) + offset * 86_400_000)
    .toISOString()
    .slice(0, 10);

const KINDS = [
  { pfc: { primary: "FOOD_AND_DRINK" } },
  {
    pfc: {
      primary: "TRANSFER_IN",
      detailed: "TRANSFER_IN_ACCOUNT_TRANSFER",
    },
    income: true,
  },
  {
    pfc: {
      primary: "TRANSFER_OUT",
      detailed: "TRANSFER_OUT_ACCOUNT_TRANSFER",
    },
    income: false,
  },
  // The bank's words contradict the direction, or name no kind of transfer.
  {
    pfc: {
      primary: "TRANSFER_IN",
      detailed: "TRANSFER_IN_ACCOUNT_TRANSFER",
    },
    income: false,
  },
  { pfc: { primary: "TRANSFER_OUT", detailed: "OTHER" }, income: false },
  { pfc: { primary: "LOAN_PAYMENTS" } },
  { pfc: { primary: "INCOME" }, income: true },
  { pfc: { primary: "GENERAL_MERCHANDISE", confidence: "LOW" } },
  {
    pfc: { primary: "GENERAL_MERCHANDISE", confidence: "LOW" },
    counterparties: ["merchant"],
  },
  {
    pfc: { primary: "GENERAL_MERCHANDISE", confidence: "UNKNOWN" },
    counterparties: ["marketplace"],
  },
  {
    pfc: {
      primary: "TRANSFER_OUT",
      detailed: "TRANSFER_OUT_WITHDRAWAL",
      confidence: "LOW",
    },
    income: false,
  },
  {
    pfc: { primary: "GENERAL_SERVICES" },
    counterparties: ["financial_institution"],
  },
  {
    pfc: {
      primary: "TRANSFER_IN",
      detailed: "TRANSFER_IN_ACCOUNT_TRANSFER",
    },
    code: "transfer",
    income: true,
  },
  { pfc: { primary: "FOOD_AND_DRINK" }, code: "purchase" },
  {
    pfc: {
      primary: "TRANSFER_OUT",
      detailed: "TRANSFER_OUT_ACCOUNT_TRANSFER",
    },
    code: "direct debit",
    income: false,
  },
  {},
];

/** Few amounts and days, so that many rows meet a possible partner. */
function randomRow(random, link, { accounts = link.accounts } = {}) {
  const kind = KINDS[random(KINDS.length)];
  return bankRow(link, accounts[random(accounts.length)], {
    cents: 1000 * (1 + random(12)),
    date: day(random(24)),
    income: random(2) === 0,
    currency: ["USD", "USD", "USD", "usd", "EUR"][random(5)],
    pending: random(10) === 0,
    merchant: random(3) ? `Shop ${random(5)}` : null,
    ...kind,
  });
}

/**
 * Everything a sync may touch, without the marks of the writing itself. The
 * time of the transaction is the same word for both.
 */
async function stored(db, link) {
  const tables = {
    expenses: ["updated_at", "sync_revision"],
    bank_accounts: ["updated_at"],
    bank_connections: ["updated_at"],
  };
  const all = [];
  for (const [table, marks] of Object.entries(tables)) {
    all.push(
      await rows(
        db,
        `select replace((to_jsonb(t) - $2::text[])::text, to_jsonb(now())::text, '"now"')::jsonb as row
        from public.${table} t where t.user_id = $1 order by t.id`,
        [link.user, marks],
      ),
    );
  }
  return all.map((table) => table.map(({ row }) => row));
}

const revisions = async (db, link) =>
  new Map(
    (
      await rows(
        db,
        "select id, sync_revision::text as revision from public.expenses where user_id = $1",
        [link.user],
      )
    ).map(({ id, revision }) => [id, revision]),
  );
const written = (old, now) =>
  [...now]
    .filter(([id, revision]) => old.get(id) !== revision)
    .map(([id]) => id);

/** Both definitions on the same state; the present one stays. */
async function compare(db, link, batch, label) {
  const started = await startSync(db, link);
  const run = async (definition) => {
    await db.exec("begin");
    if (definition) await db.exec(definition);
    const result = await applySync(db, link, started, batch);
    return { result, tables: await stored(db, link) };
  };
  const old = await run(PREVIOUS);
  await db.exec("rollback");
  const now = await run();
  await db.exec("commit");
  await endSync(db, link, started);

  const withoutTimes = ({ inserted_records: records, ...result }) => ({
    ...result,
    records: records.map(
      ({ created_at: _created, updated_at: _updated, ...record }) => record,
    ),
  });
  assert.deepEqual(withoutTimes(now.result), withoutTimes(old.result), label);
  assert.equal(now.tables[0].length, old.tables[0].length, label);
  for (const [table, expected] of old.tables.entries()) {
    for (const [index, row] of expected.entries()) {
      assert.deepEqual(now.tables[table][index], row, `${label}: row ${index}`);
    }
  }
  return now.tables[0];
}

const review = (expenses) =>
  expenses.filter(
    ({ classification_review_reason: reason, deleted_at: deleted }) =>
      reason === "possible_transfer_match" && !deleted,
  ).length;

test("possible transfers are the same as before, whatever the bank sends", async (t) => {
  const db = await fullSchema(t);
  const random = numbers(11);
  const user = await createUser(db);
  await grantPlus(db, user);
  const accounts = [
    {},
    { subtype: "savings" },
    { type: "credit", subtype: "credit card" },
    { currency: "EUR" },
  ];
  const link = await bankLink(db, { user, accounts });
  // Rows of the same user the search must not look at.
  const elsewhere = await bankLink(db, { user, accounts: [{}, {}] });
  await sync(db, elsewhere, {
    inserts: Array.from({ length: 60 }, () => randomRow(random, elsewhere)),
  });

  let known = [];
  const seen = { review: 0, released: 0 };
  let openBefore = 0;
  for (let round = 0; round < 8; round += 1) {
    const inserts = Array.from({ length: round ? 25 : 220 }, () =>
      randomRow(random, link),
    );
    // The bank corrects rows: another amount, day, direction or category.
    const updates = known
      .filter(() => random(8) === 0)
      .map((row) => ({
        ...randomRow(random, link, { accounts: [row.bank_account_id] }),
        id: row.id,
        provider_transaction_id: row.provider_transaction_id,
      }));
    const changed = new Set(updates.map(({ id }) => id));
    const removed = known.filter(
      ({ id }) => !changed.has(id) && random(15) === 0,
    );
    const expenses = await compare(
      db,
      link,
      {
        inserts,
        updates,
        removed: removed.map(
          ({ provider_transaction_id: transaction }) => transaction,
        ),
      },
      `round ${round}`,
    );
    const open = review(expenses);
    seen.review += open;
    if (open < openBefore) seen.released += 1;
    openBefore = open;

    const gone = new Set(removed.map(({ id }) => id));
    known = [...known.filter(({ id }) => !gone.has(id)), ...inserts];

    // Between two syncs the user classifies, moves and deletes rows.
    for (const row of known.filter(() => random(20) === 0)) {
      const change = [
        "classification_source = 'user_override', analytics_class = 'consumer_spend'",
        "classification_source = 'user_override', analytics_class = 'transfer_out'",
        "deleted_at = now(), deleted_reason = 'user_deleted'",
        "classification_source = 'plaid_pfc_v2', classification_review_state = 'provider_restored'",
      ][random(4)];
      await db.query(
        `update public.expenses set ${change} where id = $1 and deleted_at is null`,
        [row.id],
      );
    }
    await compare(db, link, {}, `round ${round}, no news`);
  }
  assert.ok(seen.review > 100, `only ${seen.review} possible transfers`);
  assert.ok(seen.released > 0, "no round released a possible transfer");
});

// Rows older releases stored: marks today's triggers no longer write together.
const OLDER = [
  // The bank's transaction code decides now, not the category.
  ["income", { transaction_code: "transfer" }, "transfer_in", "plaid_pfc_v2"],
  ["expense", { transaction_code: "purchase" }, "transfer_out", "plaid_pfc_v2"],
  // Pending and still final: confirmed as a recurring payment.
  ["income", { pending: true }, "transfer_in", "plaid_pfc_v2"],
  ["expense", { pending: true }, "transfer_out", "plaid_pfc_v2"],
  ["income", {}, "transfer_in", "plaid_pfc_v1"],
  ["expense", {}, "debt_payment", "plaid_pfc_v2", "LOW"],
  ["expense", {}, "unknown", "plaid_pfc_v2", "UNKNOWN"],
  // A purchase the bank is not sure about, with and without a merchant.
  [
    "expense",
    { counterparty_types: [] },
    "consumer_spend",
    "plaid_pfc_v2",
    "LOW",
  ],
  [
    "expense",
    { counterparty_types: ["financial_institution"] },
    "consumer_spend",
    "plaid_pfc_v2",
    "UNKNOWN",
  ],
  [
    "expense",
    { counterparty_types: ["merchant"] },
    "consumer_spend",
    "plaid_pfc_v2",
    "LOW",
  ],
  [
    "income",
    { counterparty_types: [] },
    "refund_or_reversal",
    "plaid_pfc_v2",
    "LOW",
  ],
  // The two words of the bank contradict each other.
  ["income", { primary: "INCOME" }, "transfer_in", "plaid_pfc_v2"],
  ["expense", { primary: "BANK_FEES" }, "transfer_out", "plaid_pfc_v2"],
];
const PRIMARY = {
  debt_payment: "LOAN_PAYMENTS",
  consumer_spend: "GENERAL_MERCHANDISE",
  refund_or_reversal: "GENERAL_MERCHANDISE",
};

test("rows older releases stored are treated as before", async (t) => {
  const db = await fullSchema(t);
  const random = numbers(23);
  const link = await bankLink(db, { accounts: [{}, {}, {}] });
  const inserts = Array.from({ length: 220 }, () => randomRow(random, link));
  await sync(db, link, { inserts });
  await db.exec("alter table public.expenses disable trigger user");
  let changed = 0;
  for (const { id, type, raw_provider_payload: payload } of inserts) {
    const [
      direction,
      { primary: word, ...details },
      analyticsClass,
      source,
      confidence = "HIGH",
    ] = OLDER[random(OLDER.length)];
    if (direction !== type) continue;
    const incoming = type === "income" ? "TRANSFER_IN" : "TRANSFER_OUT";
    const primary = PRIMARY[analyticsClass] ?? incoming;
    const category = {
      primary: word ?? primary,
      detailed: `${primary}_ACCOUNT_TRANSFER`,
      confidence_level: confidence,
      version: "v2",
    };
    await db.query(
      `update public.expenses set raw_provider_payload = $2, provider_pfc_primary = $3,
        provider_pfc_detailed = $4, provider_pfc_confidence = $5, provider_pfc_version = 'v2',
        provider_transaction_code = $6, provider_pending = $7, analytics_is_final = true,
        analytics_class = $8, classification_source = $9,
        classification_review_state = 'not_required', classification_review_reason = null
      where id = $1`,
      [
        id,
        JSON.stringify({
          ...payload,
          pending: false,
          ...details,
          personal_finance_category: category,
        }),
        category.primary,
        category.detailed,
        confidence,
        details.transaction_code ?? payload.transaction_code ?? null,
        details.pending ?? false,
        analyticsClass,
        source,
      ],
    );
    // The numbers that belong to the kind, as every release stores them.
    await db.query(
      `update public.expenses stored
      set analytics_direction = kind.analytics_direction,
        analytics_spending_multiplier = kind.analytics_spending_multiplier,
        analytics_counts_toward_income = kind.analytics_counts_toward_income
      from public.classify_plaid_transaction_v1($2, false, $3, null, 'depository') kind
      where stored.id = $1 and kind.analytics_class = stored.analytics_class`,
      [id, payload.amount, category.primary],
    );
    changed += 1;
  }
  await db.exec("alter table public.expenses enable trigger user");
  assert.ok(changed > 80);
  await compare(db, link, {}, "first sync");
  await compare(db, link, {}, "second sync");
});

test("in a Space only the rows of that Space are compared", async (t) => {
  const db = await fullSchema(t);
  const random = numbers(5);
  const user = await createUser(db);
  const household = await createSpace(db, user);
  const link = await bankLink(db, { user, household, accounts: [{}, {}, {}] });
  const inserts = Array.from({ length: 200 }, () => randomRow(random, link));
  await compare(db, link, { inserts }, "import");
  // The user takes some of them to Personal.
  await db.query(
    `update public.expenses set household_id = null,
      user_overrides = user_overrides || '{"household_id": null}'
    where user_id = $1 and provider = 'plaid' and amount_cents % 3000 = 0`,
    [user],
  );
  const expenses = await compare(db, link, {}, "after the move");
  assert.ok(review(expenses) > 0);
});

test("a sync without news writes no row", async (t) => {
  const db = await fullSchema(t);
  const random = numbers(3);
  const link = await bankLink(db, { accounts: [{}, {}, {}] });
  await sync(db, link, {
    inserts: Array.from({ length: 250 }, () => randomRow(random, link)),
  });
  // Before, each of these was written in every sync.
  const [{ count }] = await rows(
    db,
    `select count(*)::int as count from public.expenses
    where user_id = $1 and classification_review_state = 'not_required'
      and analytics_class in ('transfer_in', 'transfer_out')`,
    [link.user],
  );
  assert.ok(count > 20, `${count} transfers named by the bank`);

  const old = await revisions(db, link);
  await sync(db, link, {});
  assert.deepEqual(written(old, await revisions(db, link)), []);

  // News write only what they are about: the new row and the one it may match.
  const [open] = await rows(
    db,
    `select amount_cents::int as cents, currency, date::text as date, bank_account_id as account
    from public.expenses e where e.user_id = $1 and e.type = 'expense' and e.analytics_class = 'consumer_spend'
      and e.provider_pfc_confidence = 'HIGH' and e.currency = 'USD' and e.analytics_is_final
    order by e.id limit 1`,
    [link.user],
  );
  const partner = bankRow(
    link,
    link.accounts.find((account) => account !== open.account),
    {
      cents: open.cents,
      date: open.date,
      income: true,
      pfc: { primary: "OTHER" },
    },
  );
  await sync(db, link, { inserts: [partner] });
  const touched = written(old, await revisions(db, link));
  assert.ok(touched.includes(partner.id));
  assert.ok(touched.length <= 6, `${touched.length} rows written`);
});
