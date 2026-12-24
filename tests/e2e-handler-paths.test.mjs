// Handler-level integration: who may teach Moneko, in which space, on which
// paths, and what happens under retries, replays and concurrent edits.
//
// Every request runs through the real handler (update-expense,
// manage-user-categories, save-expense, save-transactions-batch,
// confirm-recurring-occurrence, save-recurring-occurrence-override) against
// the hybrid database of e2e-harness.mjs. The bank sync projection is the
// real shared module (shared/bank-expense-projection.ts) fed the row read back
// from PGlite: the sync function around it needs Plaid and is not driven here.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import {
  ALICE,
  BOB,
  CAROL,
  HOME,
  ON,
  PORTFOLIO,
  choiceRows,
  edit,
  expenseRow,
  insertExpense,
  internalHeaders,
  learningDatabase,
  loadE2EHandler,
  manage,
  manualSave,
  preferenceRows,
  rows,
  runOnPostgres,
  seedPeople,
  session,
  standardScript,
} from "./e2e-harness.mjs";
import { deferred, loadModule, settle } from "./verify-harness.mjs";

const OFF = {};

async function withDatabase(run) {
  const pg = await learningDatabase();
  await seedPeople(pg);
  try {
    await run(pg);
  } finally {
    await pg.close();
  }
}

const summary = (row) => [row.user_id, row.household_id, row.transaction_type, row.category_name, row.source];
const learningTables = async (pg) => ({
  choices: (await choiceRows(pg)).length,
  preferences: (await preferenceRows(pg)).length,
});

// ── 1. Household edit ────────────────────────────────────────────────────────

// Only the expense's creator, the Space owner or a Space admin may change
// another member's shared expense (owner decision 2026-12-15). Bob is a plain
// member of HOME in the seed; tests that need his edit to land promote him.
const makeBobAdmin = (pg) =>
  pg.query("update public.household_members set role = 'admin' where household_id = $1 and user_id = $2", [HOME, BOB]);

async function householdEdits(pg, env) {
  const id = await insertExpense(pg, { household: HOME, merchant: "Pasar Malam", description: "satay" });
  // As a plain member Bob is refused first, and nothing is learned.
  const plainMember = await edit(pg, id, { category: "snacks" }, { token: "bob", env });
  const categoryAfterRefusal = (await expenseRow(pg, id)).category;
  await makeBobAdmin(pg);
  const member = await edit(pg, id, { category: "snacks" }, { token: "bob", env });
  const outsider = await edit(pg, id, { category: "groceries" }, { token: "carol", env });
  return { id, plainMember, categoryAfterRefusal, member, outsider, handlers: [member.f, outsider.f] };
}

test("1. a member's edit of another member's shared expense is the editor's evidence, in that space only", () =>
  withDatabase(async (pg) => {
    const { id, plainMember, categoryAfterRefusal, member, outsider } = await householdEdits(pg, ON);
    // A plain member may not change it: final refusal, row unchanged, no learning.
    assert.equal(plainMember.result.status, 403, JSON.stringify(plainMember.result.body));
    assert.equal(plainMember.result.body.code, "SPACE_ROLE_REQUIRED");
    assert.equal(categoryAfterRefusal, "other");
    assert.deepEqual(plainMember.f.db.learningTrips(), []);
    // A Space admin's edit is recorded as the admin's evidence.
    assert.equal(member.result.status, 200, JSON.stringify(member.result.body));
    assert.equal(member.result.body.shared, true);
    assert.equal((await expenseRow(pg, id)).user_id, ALICE, "the author is unchanged");
    assert.deepEqual((await choiceRows(pg)).map(summary), [[BOB, HOME, "expense", "snacks", "correction"]]);
    assert.equal((await choiceRows(pg))[0].expense_id, id);

    // A non-member is refused, the row keeps the member's category, and
    // nothing is recorded for anyone.
    assert.equal(outsider.result.status, 403);
    assert.equal((await expenseRow(pg, id)).category, "snacks");
    assert.deepEqual(outsider.f.db.learningTrips(), []);
    assert.deepEqual((await choiceRows(pg)).map(summary), [[BOB, HOME, "expense", "snacks", "correction"]]);
  }));

// ── 2. Private space ─────────────────────────────────────────────────────────

test("2. a private space: the owner's edit is recorded there; another user, even a member, is refused", () =>
  withDatabase(async (pg) => {
    // Make the refusal meaningful: Bob is a member of the private space too.
    await pg.query("insert into public.household_members (household_id, user_id) values ($1, $2)", [PORTFOLIO, BOB]);
    const id = await insertExpense(pg, { household: PORTFOLIO, merchant: "Kedai Buku", description: "novel" });
    const owner = await edit(pg, id, { category: "books & study materials" });
    assert.equal(owner.result.status, 200, JSON.stringify(owner.result.body));
    assert.equal(owner.result.body.shared, false);
    assert.deepEqual((await choiceRows(pg)).map(summary), [
      [ALICE, PORTFOLIO, "expense", "books & study materials", "correction"],
    ]);
    for (const token of ["bob", "carol"]) {
      const other = await edit(pg, id, { category: "gifts" }, { token });
      assert.equal(other.result.status, 403, token);
      assert.deepEqual(other.f.db.learningTrips(), [], token);
    }
    assert.equal((await expenseRow(pg, id)).category, "books & study materials");
    assert.equal((await choiceRows(pg)).length, 1);
  }));

// ── 3. Bank-managed edit ─────────────────────────────────────────────────────

const BANK_ROW = {
  merchant: "セブンイレブン",
  description: "セブンイレブン 渋谷店",
  category: "shopping",
  provider: "plaid",
  providerTransactionId: "plaid-txn-1",
  bankAccountId: "ba000000-0000-4000-8000-000000000001",
  providerFields: {
    amount_cents: 1299,
    currency: "MYR",
    date: "2026-10-21",
    type: "expense",
    category: "shopping",
    raw_text: "セブンイレブン 渋谷店",
    merchant: "セブンイレブン",
    source: null,
    is_recurring: false,
    recurrence_rule: null,
    household_id: null,
    account_id: null,
  },
};

test("3. a bank-managed edit records evidence, writes overrides as before, and survives the next sync projection", async () => {
  const stored = {};
  for (const [mode, env] of [["on", ON], ["off", OFF]]) {
    const pg = await learningDatabase();
    await seedPeople(pg);
    try {
      const id = await insertExpense(pg, BANK_ROW);
      const { result } = await edit(pg, id, { category: "groceries" }, { env });
      assert.equal(result.status, 200, JSON.stringify(result.body));
      const row = await expenseRow(pg, id);
      stored[mode] = {
        category: row.category,
        user_overrides: row.user_overrides,
        classification_source: row.classification_source,
        analytics_class: row.analytics_class,
      };
      stored[`${mode}Choices`] = (await choiceRows(pg)).map(summary);
      if (mode !== "on") continue;

      // The next provider sync for the same transaction, which still says
      // "shopping", is planned by the real projection from the stored row.
      const projection = await loadModule("shared/bank-expense-projection.ts");
      const plan = projection.exports.buildBankExpenseMutationPlan({
        records: [
          {
            ...BANK_ROW.providerFields,
            provider_transaction_id: BANK_ROW.providerTransactionId,
            bank_account_id: BANK_ROW.bankAccountId,
            user_id: ALICE,
            contact_id: null,
          },
        ],
        transactions: [],
        existingRows: [row],
        providerPendingTransactionIds: new Map(),
        cursorGeneration: 2,
      });
      assert.equal(plan.inserts.length, 0);
      assert.equal(plan.updates.length, 1);
      assert.equal(plan.updates[0].id, id);
      assert.equal(plan.updates[0].category, "groceries", "the sync keeps the user's category");
      assert.equal(plan.updates[0].user_overrides.classification_source, "user_override");
      // Apply the planned visible category; the evidence still stands and is
      // still offered for this merchant.
      await pg.query("update public.expenses set category = $1 where id = $2", [plan.updates[0].category, id]);
      const matched = await runOnPostgres(pg, {
        kind: "rpc",
        name: "match_user_category_choices",
        args: {
          p_user_id: ALICE,
          p_household_id: null,
          p_transaction_type: "expense",
          p_merchant_id: null,
          p_merchant_key: "セブンイレブン",
          p_description_key: null,
          p_limit: 6,
        },
        filters: [],
        headers: {},
      });
      assert.deepEqual(matched.data.map((entry) => entry.category_name), ["groceries"]);
    } finally {
      await pg.close();
    }
  }
  assert.deepEqual(stored.onChoices, [[ALICE, null, "expense", "groceries", "correction"]]);
  assert.deepEqual(stored.offChoices, []);
  // The existing override behaviour is the same with recording on and off.
  assert.deepEqual(stored.on, stored.off);
  assert.equal(stored.on.category, "groceries");
  assert.equal(stored.on.classification_source, "user_override");
  assert.equal(stored.on.user_overrides.category, "groceries");
});

// ── 4. Recurring ─────────────────────────────────────────────────────────────

test("3b. editing one field of a bank transaction keeps its merchant through the next sync", () =>
  withDatabase(async (pg) => {
    const id = await insertExpense(pg, BANK_ROW);
    // Desktop resends the merchant it shows with every edit; mobile sends only
    // what changed. Neither may change the merchant.
    for (const updates of [{ amount_cents: 1500 }, { amount_cents: 1600, merchant: BANK_ROW.merchant }]) {
      const { result } = await edit(pg, id, updates);
      assert.equal(result.status, 200, JSON.stringify(result.body));
    }
    const row = await expenseRow(pg, id);
    assert.equal(row.amount_cents, 1600);
    assert.equal(row.merchant, BANK_ROW.merchant);
    assert.ok(!("merchant" in (row.user_overrides ?? {})), JSON.stringify(row.user_overrides));
    const projection = await loadModule("shared/bank-expense-projection.ts");
    const plan = projection.exports.buildBankExpenseMutationPlan({
      records: [{
        ...BANK_ROW.providerFields,
        provider_transaction_id: BANK_ROW.providerTransactionId,
        bank_account_id: BANK_ROW.bankAccountId,
        user_id: ALICE,
        contact_id: null,
      }],
      transactions: [],
      existingRows: [row],
      providerPendingTransactionIds: new Map(),
      cursorGeneration: 2,
    });
    for (const update of plan.updates) {
      assert.equal(update.merchant ?? BANK_ROW.merchant, BANK_ROW.merchant, "the sync keeps the merchant");
      assert.equal(update.amount_cents ?? 1600, 1600, "the sync keeps the user's amount");
    }
  }));

test("3c. an edit that resends the merchant unchanged keeps its resolved identity", () =>
  withDatabase(async (pg) => {
    const merchantId = "a0000000-0000-4000-8000-0000000000c1";
    await pg.query("insert into public.merchants(id) values ($1)", [merchantId]);
    const id = await insertExpense(pg, { merchant: "Starbucks", description: "latte" });
    await pg.query(
      "update public.expenses set merchant_structured_name = 'Starbucks Coffee', merchant_id = $1 where id = $2",
      [merchantId, id],
    );
    // Desktop resends the merchant it shows with every edit.
    const { result } = await edit(pg, id, { amount_cents: 1500, merchant: "Starbucks" });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    let row = await expenseRow(pg, id);
    assert.equal(row.amount_cents, 1500);
    assert.equal(row.merchant, "Starbucks");
    assert.equal(row.merchant_structured_name, "Starbucks Coffee");
    assert.equal(row.merchant_id, merchantId);
    // A real merchant change still replaces the identity evidence.
    assert.equal((await edit(pg, id, { merchant: "Tesco" })).result.status, 200);
    row = await expenseRow(pg, id);
    assert.equal(row.merchant, "Tesco");
    assert.equal(row.merchant_structured_name, "Tesco");
  }));

test("4. recurring: a series edit is evidence; confirming never re-classifies; an override is sanitised and not learned", () =>
  withDatabase(async (pg) => {
    const series = await insertExpense(pg, {
      merchant: "Spotify",
      description: "family plan",
      isRecurring: true,
      recurrenceRule: { frequency: "monthly", anchor_date: "2026-10-01" },
    });
    const seriesEdit = await edit(pg, series, { category: "music & streaming" });
    assert.equal(seriesEdit.result.status, 200, JSON.stringify(seriesEdit.result.body));
    assert.deepEqual((await choiceRows(pg)).map(summary), [[ALICE, null, "expense", "music & streaming", "correction"]]);

    // The occurrence functions write the row in the database; here they copy
    // what the request says onto a new row, with the series category unless
    // the request names one.
    const occurrence = (request, category) =>
      runOnPostgres(pg, {
        kind: "table",
        name: "expenses",
        operation: "insert",
        value: {
          user_id: request.args.p_actor_user_id,
          date: request.args.p_paid_date,
          amount_cents: request.args.p_amount_cents,
          currency: "MYR",
          category,
          merchant: request.args.p_merchant,
          raw_text: request.args.p_description,
          type: "expense",
        },
        filters: [],
        returning: true,
        single: "single",
        headers: {},
      });
    const calls = [];
    const script = standardScript(pg, async (request) => {
      if (request.kind !== "rpc") return undefined;
      if (request.name === "confirm_recurring_occurrence_v1") {
        calls.push(request);
        const seriesRow = await expenseRow(pg, request.args.p_recurring_id);
        const saved = await occurrence(request, seriesRow.category);
        return { data: { expense: saved.data }, error: null };
      }
      if (request.name === "save_recurring_occurrence_override_v1") {
        calls.push(request);
        const saved = await occurrence(request, request.args.p_category);
        return { data: { expense: saved.data }, error: null };
      }
      return undefined;
    });
    const base = {
      recurringId: series,
      scheduledOccurrenceDate: "2026-11-01",
      paidDate: "2026-11-01",
      amount: 12.99,
      merchant: "Spotify",
      description: "family plan",
    };
    const before = await learningTables(pg);

    const confirm = await loadE2EHandler("confirm-recurring-occurrence/index.ts", pg, { env: ON, script });
    const confirmed = await confirm.send({ ...base, idempotencyKey: "confirm-1" }, session("alice"));
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
    assert.equal("p_category" in calls[0].args, false, "confirming never sends a category");
    assert.equal(confirm.model.calls.length, 0);
    assert.deepEqual(confirm.db.learningTrips(), []);
    assert.equal((await expenseRow(pg, confirmed.body.data.expense.id)).category, "music & streaming");

    const override = await loadE2EHandler("save-recurring-occurrence-override/index.ts", pg, { env: ON, script });
    const overridden = await override.send(
      { ...base, scheduledOccurrenceDate: "2026-12-01", paidDate: "2026-12-02", category: "  Movies & SHOWS  ", idempotencyKey: "override-1" },
      session("alice"),
    );
    assert.equal(overridden.status, 200, JSON.stringify(overridden.body));
    assert.equal(calls[1].args.p_category, "movies & shows");
    assert.equal((await expenseRow(pg, overridden.body.data.expense.id)).category, "movies & shows");
    assert.equal(override.model.calls.length, 0);
    assert.deepEqual(override.db.learningTrips(), []);
    assert.deepEqual(await learningTables(pg), before, "neither occurrence path learns anything");
  }));

// ── 5. Batch save ────────────────────────────────────────────────────────────

const batchRow = (category, extra = {}) => ({
  amount: 12.99,
  currency: "MYR",
  date: "2026-10-21",
  category,
  description: "牛乳と卵",
  merchant: "佐藤商店",
  type: "expense",
  ...extra,
});
const BATCHES = {
  "signed-in app review": {
    body: { transactions: [batchRow("groceries", { categorySource: "user" }), batchRow("Coffee & Tea"), batchRow("artisanal widgets")] },
    headers: session("alice"),
    on: ["groceries", "coffee & tea", "other"],
    off: ["groceries", "coffee & tea", "artisanal widgets"],
  },
  "file import with its own non-Latin category names": {
    body: {
      manualImportMode: true,
      transactions: [batchRow("家族の食費"), batchRow("किराने का सामान", { date: "2026-10-22" }), batchRow("مصاريف المنزل", { date: "2026-10-23" })],
    },
    headers: session("alice"),
    on: ["家族の食費", "किराने का सामान", "مصاريف المنزل"],
    off: ["家族の食費", "किराने का सामान", "مصاريف المنزل"],
  },
  "bot batch through the internal key, unlisted model label": {
    body: { userId: ALICE, transactions: [batchRow("artisanal widgets"), batchRow("groceries", { date: "2026-10-22" })] },
    headers: internalHeaders,
    on: ["other", "groceries"],
    off: ["other", "groceries"],
  },
  "email import batch": {
    body: {
      userId: ALICE,
      manualImportMode: true,
      skipSemanticDuplicates: true,
      debugTraceId: "email-review:e2e",
      transactions: [batchRow("artisanal widgets"), batchRow("restaurants", { date: "2026-10-22" })],
    },
    headers: internalHeaders,
    // An invented label is refused; a previous-catalog key is kept as sent.
    on: ["other", "restaurants"],
    off: ["other", "restaurants"],
  },
};

async function runBatch(pg, batch, env) {
  const f = await loadE2EHandler("save-transactions-batch/index.ts", pg, { env, main: true });
  const result = await f.send(structuredClone(batch.body), batch.headers);
  return { f, result };
}

for (const [name, batch] of Object.entries(BATCHES))
  test(`5. batch save, ${name}: rows inserted as the contract says, no model call`, async () => {
    for (const [mode, env] of [["on", ON], ["off", OFF]]) {
      const pg = await learningDatabase();
      await seedPeople(pg);
      try {
        const { f, result } = await runBatch(pg, batch, env);
        assert.equal(result.status, 200, `${mode}: ${JSON.stringify(result.body)}`);
        assert.equal(result.body.success, true, mode);
        const saved = await rows(pg, "select user_id, household_id, category from public.expenses order by date, created_at");
        assert.deepEqual(saved.map((row) => row.category), batch[mode], mode);
        assert.ok(saved.every((row) => row.user_id === ALICE && row.household_id === null), mode);
        assert.equal(f.model.calls.length, 0, `${mode}: a batch never calls the model`);
        assert.deepEqual(await learningTables(pg), { choices: 0, preferences: 0 }, mode);
        assert.deepEqual(f.db.unscripted, [], mode);
      } finally {
        await pg.close();
      }
    }
  });

// ── 6. Retries and replays ───────────────────────────────────────────────────

/** The save-receipt functions of save-expense, kept in memory like the database keeps them. */
function receiptScript(pg) {
  const receipts = new Map();
  const duplicate = async (pending) => ({
    data: { outcome: "duplicate", expense: await expenseRow(pg, await pending) },
    error: null,
  });
  return standardScript(pg, async (request) => {
    if (request.kind !== "rpc") return undefined;
    const key = `${request.args?.p_actor}|${request.args?.p_key}`;
    if (request.name === "lookup_transaction_save_v1")
      return receipts.has(key) ? duplicate(receipts.get(key)) : { data: { outcome: "missing" }, error: null };
    if (request.name === "create_transaction_save_v1") {
      if (receipts.has(key)) return duplicate(receipts.get(key));
      const created = deferred();
      receipts.set(key, created.promise);
      const saved = await runOnPostgres(pg, {
        kind: "table",
        name: "expenses",
        operation: "insert",
        value: request.args.p_expense,
        filters: [],
        returning: true,
        single: "single",
        headers: {},
      });
      created.resolve(saved.data.id);
      return { data: { outcome: "created", expense: saved.data }, error: null };
    }
    return undefined;
  });
}

const PICKED = { category: "Snacks", categorySource: "user", merchant: "Kedai Runcit", description: "keropok" };

async function manualRetries(pg, env) {
  const script = receiptScript(pg);
  const sequential = [];
  for (let attempt = 0; attempt < 2; attempt++)
    sequential.push(await manualSave(pg, { ...PICKED, idempotencyKey: "manual-1" }, { env, script }));
  const concurrent = await Promise.all(
    [0, 1].map(() => manualSave(pg, { ...PICKED, idempotencyKey: "manual-2" }, { env, script })),
  );
  return { sequential, concurrent, handlers: [...sequential, ...concurrent].map((run) => run.f) };
}

test("6a. the same manual save sent twice, and twice at once, stores one transaction and one evidence row", () =>
  withDatabase(async (pg) => {
    const { sequential, concurrent } = await manualRetries(pg, ON);
    for (const run of [...sequential, ...concurrent]) assert.equal(run.result.status, 200, JSON.stringify(run.result.body));
    assert.deepEqual(sequential.map((run) => run.result.body.duplicate === true), [false, true]);
    assert.deepEqual(concurrent.map((run) => run.result.body.duplicate === true).sort(), [false, true]);
    const saved = await rows(pg, "select id, idempotency_key, category from public.expenses order by idempotency_key");
    assert.deepEqual(saved.map((row) => [row.idempotency_key, row.category]), [
      ["manual-1", "snacks"],
      ["manual-2", "snacks"],
    ]);
    assert.deepEqual(
      (await choiceRows(pg)).map((row) => [row.expense_id, row.category_name, row.source]).sort(),
      saved.map((row) => [row.id, "snacks", "manual_entry"]).sort(),
    );
  }));

test("6b. an edit's recording that lands after a newer edit never records the stale category", () =>
  withDatabase(async (pg) => {
    const id = await insertExpense(pg, { merchant: "Kedai Runcit", description: "keropok" });
    // The first edit's update lands; its recording is held until a newer edit
    // of the same row has fully completed.
    const held = deferred();
    const first = await loadE2EHandler("update-expense/index.ts", pg, {
      env: ON,
      script: standardScript(pg, async (request) => {
        if (request.kind === "rpc" && request.name === "record_user_category_choice") await held.promise;
        return undefined;
      }),
    });
    const stale = first.send({ expenseId: id, updates: { category: "groceries" }, clientMutationId: "m1" }, session("alice"));
    for (let i = 0; i < 50 && !first.db.requests.some((request) => request.name === "record_user_category_choice"); i++)
      await settle(2);
    assert.ok(first.db.requests.some((request) => request.name === "record_user_category_choice"));
    const newer = await edit(pg, id, { category: "snacks" }, { extra: { clientMutationId: "m2" } });
    assert.equal(newer.result.status, 200);
    held.resolve();
    assert.equal((await stale).status, 200);
    assert.equal((await expenseRow(pg, id)).category, "snacks");
    assert.deepEqual((await choiceRows(pg)).map((row) => row.category_name), ["snacks"]);
  }));

test("6c. an outbox replay of an older edit, after a newer edit, never records the stale category", () =>
  withDatabase(async (pg) => {
    const id = await insertExpense(pg, { merchant: "Kedai Runcit", description: "keropok" });
    // A queued edit carries the values it was made from (its baseline).
    const older = { category: "groceries" };
    const olderRequest = { extra: { clientMutationId: "m1", baseline: { category: "other" } } };
    assert.equal((await edit(pg, id, older, olderRequest)).result.status, 200);
    assert.equal((await edit(pg, id, { category: "snacks" }, { extra: { clientMutationId: "m2" } })).result.status, 200);
    // The outbox sends m1 again (for example after a lost acknowledgement).
    await edit(pg, id, older, olderRequest);
    assert.deepEqual((await choiceRows(pg)).map((row) => row.category_name), ["snacks"]);
    assert.equal((await expenseRow(pg, id)).category, "snacks");
  }));

test("6e. a late edit that cannot apply answers with the row as stored and changes nothing", () =>
  withDatabase(async (pg) => {
    const id = await insertExpense(pg, { merchant: "Kedai Runcit", description: "keropok" });
    assert.equal((await edit(pg, id, { category: "snacks" })).result.status, 200);
    const before = await expenseRow(pg, id);
    const choicesBefore = await choiceRows(pg);
    const late = await edit(pg, id, { category: "groceries" }, {
      extra: { clientMutationId: "offline-1", baseline: { category: "other" } },
    });
    assert.equal(late.result.status, 200, JSON.stringify(late.result.body));
    assert.equal(late.result.body.applied, false);
    assert.deepEqual(late.result.body.conflicts, ["category"]);
    assert.equal(late.result.body.data.id, id);
    assert.equal(late.result.body.data.category, "snacks");
    assert.deepEqual(await expenseRow(pg, id), before, "not even updated_at moves");
    assert.deepEqual(await choiceRows(pg), choicesBefore);
  }));

// The icon column and trigger of 20261201120000_transaction_category_icon.sql
// (its projection helper needs merchant columns this database leaves out).
async function applyCategoryIcon(pg) {
  const sql = await readFile(
    new URL("../supabase/migrations-archive/20261201120000_transaction_category_icon.sql", import.meta.url),
    "utf8",
  );
  const end = sql.indexOf("create or replace function public.enrich_merchant_identity_items");
  assert.ok(end > 0);
  await pg.exec(
    sql
      .slice(0, end)
      .replace(/^begin;/m, "")
      // The database already has the column, which update-expense reads.
      .replace("add column category_icon_key", "add column if not exists category_icon_key"),
  );
}

test("6k. a category change sent with its icon, as mobile sends it, applies and stores the icon", () =>
  withDatabase(async (pg) => {
    await applyCategoryIcon(pg);
    const created = await manage(pg, { action: "upsert", name: "Fuel for car", transactionType: "expense" });
    assert.equal(created.result.status, 200, JSON.stringify(created.result.body));
    const styled = await manage(pg, {
      action: "style", name: "fuel for car", transactionType: "expense", iconKey: "gas", colorArgb: 4283215696,
    });
    assert.equal(styled.result.status, 200, JSON.stringify(styled.result.body));
    const id = await insertExpense(pg, { merchant: "Shell", description: "petrol" });

    // Mobile's edit sheet: the category, its icon and another field together.
    const custom = await edit(pg, id, { category: "fuel for car", category_icon_key: "gas", amount_cents: 4200 });
    assert.equal(custom.result.status, 200, JSON.stringify(custom.result.body));
    let row = await expenseRow(pg, id);
    assert.equal(row.category, "fuel for car");
    assert.equal(row.category_icon_key, "gas");
    assert.equal(row.amount_cents, 4200);
    assert.equal(row.user_overrides?.transaction_category_icon_key, undefined, "the icon is not left in overrides");

    // A built-in category has no icon of its own: mobile sends null.
    const builtIn = await edit(pg, id, { category: "groceries", category_icon_key: null });
    assert.equal(builtIn.result.status, 200, JSON.stringify(builtIn.result.body));
    row = await expenseRow(pg, id);
    assert.equal(row.category, "groceries");
    assert.equal(row.category_icon_key, null);
    assert.equal(row.amount_cents, 4200, "an edit leaves the fields it does not send");

    // Desktop sends no icon: the server takes the category's own.
    assert.equal((await edit(pg, id, { category: "fuel for car" })).result.status, 200);
    assert.equal((await expenseRow(pg, id)).category_icon_key, "gas");

    // Still refused: an icon without its category, and a malformed key.
    for (const updates of [{ category_icon_key: "gas" }, { category: "groceries", category_icon_key: "Gas!" }]) {
      const refused = await edit(pg, id, updates);
      assert.equal(refused.result.status, 400, JSON.stringify(updates));
      assert.equal(refused.result.body.code ?? refused.result.body.error_code ?? "VALIDATION_ERROR", "VALIDATION_ERROR");
    }
    assert.equal((await expenseRow(pg, id)).category, "fuel for car");
  }));

test("6l. mobile's category change, resent after a lost reply, is already applied (B-22)", () =>
  withDatabase(async (pg) => {
    await applyCategoryIcon(pg);
    const id = await insertExpense(pg, { merchant: "Shell", description: "petrol" });
    const updates = { category: "fuel for car", category_icon_key: "gas" };
    const request = {
      extra: { clientMutationId: "m1", baseline: { category: "other", category_icon_key: null } },
    };
    for (const attempt of ["first", "resent"]) {
      const reply = (await edit(pg, id, { ...updates }, request)).result;
      assert.equal(reply.status, 200, JSON.stringify(reply.body));
      assert.notEqual(reply.body.applied, false, attempt);
      assert.equal(reply.body.conflicts, undefined, attempt);
      const row = await expenseRow(pg, id);
      assert.deepEqual([row.category, row.category_icon_key], ["fuel for car", "gas"], attempt);
    }

    // Another device changed the category since: still a conflict.
    assert.equal((await edit(pg, id, { category: "snacks", category_icon_key: "food" })).result.status, 200);
    const late = (await edit(pg, id, { ...updates }, request)).result;
    assert.equal(late.body.applied, false);
    assert.deepEqual(late.body.conflicts, ["category", "category_icon_key"]);
    const row = await expenseRow(pg, id);
    assert.deepEqual([row.category, row.category_icon_key], ["snacks", "food"]);
  }));

test("6f. a late edit still applies what nobody else changed", () =>
  withDatabase(async (pg) => {
    const id = await insertExpense(pg, { merchant: "Kedai Runcit", description: "keropok" });
    // Another device recategorizes; this device's queued edit only renamed
    // the note.
    assert.equal((await edit(pg, id, { category: "snacks" })).result.status, 200);
    const late = await edit(pg, id, { raw_text: "keropok lekor" }, {
      extra: { clientMutationId: "offline-2", baseline: { raw_text: "keropok" } },
    });
    assert.equal(late.result.status, 200, JSON.stringify(late.result.body));
    assert.equal(late.result.body.conflicts, undefined);
    const row = await expenseRow(pg, id);
    assert.equal(row.raw_text, "keropok lekor");
    assert.equal(row.category, "snacks");
  }));

test("6g. a late whole-row edit leaves only the groups another device changed", () =>
  withDatabase(async (pg) => {
    const id = await insertExpense(pg, { merchant: "Kedai Runcit", description: "keropok", amountCents: 1299 });
    assert.equal((await edit(pg, id, { amount_cents: 1500 })).result.status, 200);
    // A client that sends every field (as the desktop does) meant to change
    // only the category.
    const late = await edit(
      pg,
      id,
      { amount_cents: 1299, currency: "MYR", category: "groceries", raw_text: "keropok" },
      {
        extra: {
          clientMutationId: "offline-3",
          baseline: { amount_cents: 1299, currency: "MYR", category: "other", raw_text: "keropok" },
        },
      },
    );
    assert.equal(late.result.status, 200, JSON.stringify(late.result.body));
    assert.deepEqual(late.result.body.conflicts, ["amount_cents", "currency"]);
    const row = await expenseRow(pg, id);
    assert.equal(Number(row.amount_cents), 1500);
    assert.equal(row.category, "groceries");
  }));

test("6h. a baseline changes nothing about who may edit", () =>
  withDatabase(async (pg) => {
    const shared = await insertExpense(pg, { household: HOME, merchant: "Pasar Malam", description: "satay" });
    const baseline = { extra: { baseline: { category: "other" } } };
    const outsider = await edit(pg, shared, { category: "groceries" }, { token: "carol", ...baseline });
    assert.equal(outsider.result.status, 403);
    assert.equal(outsider.result.body.data, undefined);

    const own = await insertExpense(pg, { household: HOME, merchant: "Pasar Malam", description: "private" });
    await pg.query("update public.expenses set privacy_scope = 'private' where id = $1", [own]);
    const member = await edit(pg, own, { category: "groceries" }, { token: "bob", ...baseline });
    assert.equal(member.result.status, 404);
    assert.equal(member.result.body.data, undefined);
    assert.equal((await expenseRow(pg, own)).category, "other");
  }));

test("6i. a request without a baseline behaves as before: the last write wins", () =>
  withDatabase(async (pg) => {
    const id = await insertExpense(pg, { merchant: "Kedai Runcit", description: "keropok" });
    assert.equal((await edit(pg, id, { category: "snacks" })).result.status, 200);
    const legacy = await edit(pg, id, { category: "groceries" }, { extra: { clientMutationId: "web-1" } });
    assert.equal(legacy.result.status, 200);
    assert.equal(legacy.result.body.conflicts, undefined);
    assert.equal((await expenseRow(pg, id)).category, "groceries");
  }));

test("6j. a merchant kept as stored teaches no merchant mapping; an applied one does", () =>
  withDatabase(async (pg) => {
    const [kept, chosen] = ["d0000000-0000-4000-8000-000000000001", "d0000000-0000-4000-8000-000000000002"];
    await pg.query("insert into public.merchants (id) values ($1), ($2)", [kept, chosen]);
    const learningEdit = async (id) => {
      const f = await loadE2EHandler("update-expense/index.ts", pg, {
        env: ON,
        script: standardScript(pg, async (request) =>
          request.kind === "rpc" && request.name === "record_confirmed_merchant_descriptor"
            ? { data: null, error: null }
            : undefined),
      });
      const result = await f.send(
        {
          expenseId: id,
          updates: { merchant: "Kedai Runcit Baru", merchant_id: chosen, raw_text: "keropok lekor" },
          baseline: { merchant: "Kedai Runcit", merchant_id: null, raw_text: "keropok" },
          merchantEvidenceDescriptor: "KEDAI RUNCIT 01",
          clientMutationId: `learn-${id}`,
        },
        session("alice"),
      );
      const learned = f.db.requests.filter((request) => request.name === "record_confirmed_merchant_descriptor");
      return { result, learned };
    };

    // Another device named the merchant first: the edit keeps it, still
    // applies the note, and learns nothing.
    const changed = await insertExpense(pg, { merchant: "Kedai Runcit", description: "keropok" });
    await pg.query("update public.expenses set merchant = 'Pasar Malam', merchant_id = $2 where id = $1", [changed, kept]);
    const late = await learningEdit(changed);
    assert.equal(late.result.status, 200, JSON.stringify(late.result.body));
    assert.deepEqual([...late.result.body.conflicts].sort(), ["merchant", "merchant_id", "merchant_structured_name"]);
    const row = await expenseRow(pg, changed);
    assert.equal(row.merchant_id, kept);
    assert.equal(row.raw_text, "keropok lekor");
    assert.equal(late.learned.length, 0);

    // Nobody changed it: the merchant applies and is learned, as before.
    const untouched = await insertExpense(pg, { merchant: "Kedai Runcit", description: "keropok" });
    const applied = await learningEdit(untouched);
    assert.equal(applied.result.status, 200, JSON.stringify(applied.result.body));
    assert.equal(applied.result.body.conflicts, undefined);
    assert.equal((await expenseRow(pg, untouched)).merchant_id, chosen);
    assert.equal(applied.learned.length, 1);
  }));

test("6d. set_preference replayed twice, and twice at once, leaves one preference", () =>
  withDatabase(async (pg) => {
    const id = await insertExpense(pg, { merchant: "Kedai Runcit", description: "keropok" });
    assert.equal((await edit(pg, id, { category: "snacks" })).result.status, 200);
    const body = { action: "set_preference", expenseId: id, category: "snacks" };
    const replies = [await manage(pg, body), await manage(pg, body), ...(await Promise.all([manage(pg, body), manage(pg, body)]))];
    for (const reply of replies) assert.equal(reply.result.status, 200, JSON.stringify(reply.result.body));
    assert.equal(new Set(replies.map((reply) => reply.result.body.preference.id)).size, 1);
    assert.deepEqual(await preferenceRows(pg), [
      {
        user_id: ALICE,
        household_id: null,
        transaction_type: "expense",
        anchor_kind: "merchant",
        anchor_key: "kedai runcit",
        label: "Kedai Runcit",
        category_name: "snacks",
      },
    ]);
  }));

// ── 7. Concurrent edits by two members ───────────────────────────────────────

for (const [firstUpdate, secondUpdate] of [
  ["alice", "bob"],
  ["bob", "alice"],
])
  test(`7. concurrent member edits, ${firstUpdate}'s update lands first: evidence only for the final category's editor`, () =>
    withDatabase(async (pg) => {
      // Bob edits Alice's expense, which only a Space admin (or owner) may.
      await makeBobAdmin(pg);
      const id = await insertExpense(pg, { household: HOME, merchant: "Pasar Malam", description: "satay" });
      const picks = { alice: "snacks", bob: "restaurants" };
      const users = { alice: ALICE, bob: BOB };
      const landed = { alice: deferred(), bob: deferred() };
      const recordingsMayRun = deferred();
      const order = { [firstUpdate]: Promise.resolve(), [secondUpdate]: landed[firstUpdate].promise };
      const load = (token) =>
        loadE2EHandler("update-expense/index.ts", pg, {
          env: ON,
          script: standardScript(pg, async (request) => {
            if (request.kind === "table" && request.name === "expenses" && request.operation === "update") {
              await order[token];
              const result = await runOnPostgres(pg, request);
              landed[token].resolve();
              return result;
            }
            if (request.kind === "rpc" && request.name === "record_user_category_choice") await recordingsMayRun.promise;
            return undefined;
          }),
        });
      const handlers = { alice: await load("alice"), bob: await load("bob") };
      const sent = ["alice", "bob"].map((token) =>
        handlers[token].send({ expenseId: id, updates: { category: picks[token] } }, session(token)),
      );
      await Promise.all([landed.alice.promise, landed.bob.promise]);
      recordingsMayRun.resolve();
      for (const result of await Promise.all(sent)) assert.equal(result.status, 200, JSON.stringify(result.body));

      const finalCategory = (await expenseRow(pg, id)).category;
      assert.equal(finalCategory, picks[secondUpdate]);
      assert.deepEqual((await choiceRows(pg)).map(summary), [
        [users[secondUpdate], HOME, "expense", picks[secondUpdate], "correction"],
      ]);
      // Both recordings were attempted; the database kept only the one the row holds.
      for (const token of ["alice", "bob"])
        assert.equal(
          handlers[token].db.requests.filter((request) => request.name === "record_user_category_choice").length,
          1,
          token,
        );
    }));

// ── 8. Both switches unset ───────────────────────────────────────────────────

test("8. with both switches unset, items 1, 5 and 6 write no learning row and touch no new table or function", () =>
  withDatabase(async (pg) => {
    const handlers = [];
    const household = await householdEdits(pg, OFF);
    assert.equal(household.plainMember.result.status, 403);
    assert.equal(household.member.result.status, 200);
    assert.equal(household.outsider.result.status, 403);
    handlers.push(...household.handlers);

    for (const batch of Object.values(BATCHES)) {
      const { f, result } = await runBatch(pg, batch, OFF);
      assert.equal(result.status, 200, JSON.stringify(result.body));
      handlers.push(f);
    }

    const manual = await manualRetries(pg, OFF);
    for (const run of [...manual.sequential, ...manual.concurrent]) assert.equal(run.result.status, 200);
    handlers.push(...manual.handlers);
    // The manual save stores the user's pick as today, with no override read.
    assert.deepEqual(
      (await rows(pg, "select category from public.expenses where idempotency_key is not null")).map((row) => row.category),
      ["snacks", "snacks"],
    );
    const replayed = await loadE2EHandler("update-expense/index.ts", pg, { env: OFF });
    const target = household.id;
    for (const category of ["groceries", "snacks", "groceries"]) {
      const result = await replayed.send({ expenseId: target, updates: { category }, clientMutationId: "m" }, session("alice"));
      assert.equal(result.status, 200);
    }
    handlers.push(replayed, household.plainMember.f);

    assert.deepEqual(await learningTables(pg), { choices: 0, preferences: 0 });
    assert.deepEqual(handlers.flatMap((f) => f.db.learningTrips()), []);
    // The handlers did reach the database (the comparison is not vacuous).
    // A manual save with an idempotency key writes through the save-receipt
    // function, which is scripted, so only the edit and batch handlers are
    // required to have reached a routed table.
    assert.ok(handlers.every((f) => f.db.requests.length > 0));
    for (const f of [...household.handlers.slice(0, 1), replayed, ...handlers.slice(2, 2 + Object.keys(BATCHES).length)])
      assert.ok(f.db.routed.length > 0);
    assert.ok(handlers.flatMap((f) => f.db.routed).some((request) => request.name === "expenses" && request.operation === "update"));
    assert.ok(handlers.flatMap((f) => f.db.routed).some((request) => request.name === "user_category_remaps"));
  }));
