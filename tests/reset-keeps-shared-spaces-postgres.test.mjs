// "Reset my data" clears Personal and private Spaces only, and deleting an
// account leaves the Space its Pocket plans and ends every bank connection.
// The whole shipped schema runs in-process.
import assert from "node:assert/strict";
import { test } from "node:test";
import { asUser, createSpace, createUser, fullSchema, grantPlus, newId } from "./full-schema-postgres.mjs";
import { loadModule, SUPABASE_JS } from "./verify-harness.mjs";

const rows = async (db, sql, params) => (await db.query(sql, params)).rows;
const one = async (db, sql, params) => (await rows(db, sql, params))[0];
const count = async (db, table, ids) =>
  Number((await one(db, `select count(*) n from public.${table} where id = any($1)`, [ids])).n);

async function insert(db, table, values) {
  const id = values.id ?? newId();
  const row = { id, ...values };
  const keys = Object.keys(row);
  await db.query(`insert into public.${table}(${keys.join(", ")}) values (${keys.map((_, i) => `$${i + 1}`).join(", ")})`,
    Object.values(row));
  return id;
}

const wallet = (db, user, household, extra = {}) => insert(db, "accounts", {
  user_id: user, household_id: household, name: "Wallet", icon: "wallet", color: "#000", currency: "EUR", ...extra,
});
const expense = (db, user, household, extra = {}) => insert(db, "expenses", {
  user_id: user, household_id: household, date: "2026-12-10", amount_cents: 3000, currency: "EUR", category: "groceries", ...extra,
});
const transfer = (db, user, household, from, to) => insert(db, "account_transfers", {
  created_by_user_id: user, household_id: household, from_account_id: from, to_account_id: to,
  amount_cents: 500, currency: "EUR", date: "2026-12-10",
});

async function plan(db, user, household, month = "2026-12-01", extra = {}) {
  const budget = await insert(db, "budgets", {
    user_id: user, household_id: household, period_month: month, currency: "EUR", total_budget_cents: 20000, ...extra,
  });
  const pocket = await insert(db, "budget_envelopes", {
    budget_id: budget, user_id: user, household_id: household, name: "Groceries", budget_percentage: 100,
    budget_amount_cents: 20000, currency: "EUR",
  });
  await insert(db, "envelope_category_links", { envelope_id: pocket, category: "groceries" });
  return { budget, pocket };
}

async function bank(db, user, household) {
  const connection = newId();
  await db.query(`insert into public.bank_connections(id, user_id, household_id, provider, plaid_item_id, provider_item_id,
      access_token_encrypted, status) values ($1, $2, $3, 'plaid', $4, $4, $5, 'active')`,
  [connection, user, household, `item-${connection}`, `secret-${connection}`]);
  return connection;
}

// U has everything in Personal, a private Space, a Space shared with M, and
// a Space of M that U has left.
async function world(t) {
  const db = await fullSchema(t);
  const [U, M] = [await createUser(db), await createUser(db)];
  for (const user of [U, M]) await grantPlus(db, user);
  const alone = await createSpace(db, U, [], "Mine");
  const shared = await createSpace(db, U, [M], "Ours");
  const left = await createSpace(db, M, [], "Left");
  const scopes = {};
  for (const [name, household] of Object.entries({ personal: null, alone, shared, left })) {
    if (name === "left") await db.query("insert into public.household_members(household_id, user_id, role) values ($1, $2, 'member')", [left, U]);
    const from = await wallet(db, U, household);
    const to = await wallet(db, U, household);
    const paid = await expense(db, U, household, { account_id: from });
    const series = await expense(db, U, household, { is_recurring: true, recurrence_rule: { frequency: "monthly", interval: 1, anchor_date: "2026-12-10" } });
    const capture = await insert(db, "wallet_capture_events", {
      user_id: U, scope_key: name, household_id: household, capture_source: "apple_pay", exact_event_key: name,
      logical_fingerprint: name, transaction_type: "expense", amount_cents: 3000, currency: "EUR",
      transaction_date: "2026-12-10", notification_posted_at: "2026-12-10T10:00:00Z", status: "saved", expense_id: paid,
    });
    const classified = await insert(db, "notification_capture_classifications", {
      user_id: U, event_key: name, source_package: "bank", status: "saved", expense_id: paid,
    });
    scopes[name] = {
      household, wallets: [from, to], entries: [paid, series], transfer: await transfer(db, U, household, from, to),
      plan: await plan(db, U, household), capture, classified,
      scenario: await insert(db, "ai_scenario_history", { user_id: U, household_id: household, question: "?", answer: "!" }),
      job: await insert(db, "file_import_jobs", {
        user_id: U, fingerprint: name, file_name: "a.csv", format: "csv", byte_count: 1, household_id: household,
        is_portfolio: false, currency: "EUR", language: "en", local_date: "2026-12-10", timezone: "UTC",
        offset_minutes: 0, skip_duplicates: true, request_key: name, status: "queued",
      }),
    };
    if (name === "left") await db.query("delete from public.household_members where household_id = $1 and user_id = $2", [left, U]);
  }
  return { db, U, M, alone, shared, left, scopes };
}

const left = async (db, { entries, transfer: moved, plan: { budget, pocket }, capture, classified, scenario, job }) => ({
  entries: await count(db, "expenses", entries),
  transfer: await count(db, "account_transfers", [moved]),
  plan: await count(db, "budgets", [budget]) + await count(db, "budget_envelopes", [pocket]),
  capture: await count(db, "wallet_capture_events", [capture]),
  classified: await count(db, "notification_capture_classifications", [classified]),
  scenario: await count(db, "ai_scenario_history", [scenario]),
  job: await count(db, "file_import_jobs", [job]),
});
const nothing = { entries: 0, transfer: 0, plan: 0, capture: 0, classified: 0, scenario: 0, job: 0 };
const everything = { entries: 2, transfer: 1, plan: 2, capture: 1, classified: 1, scenario: 1, job: 1 };

test("a reset clears Personal and private Spaces and leaves shared Spaces untouched", async (t) => {
  const { db, U, alone, shared, scopes } = await world(t);
  const spaceBank = await bank(db, U, shared);
  const ownBank = await bank(db, U, null);
  // Old data: an entry of a shared Space in a Personal wallet.
  await db.exec("alter table public.expenses disable trigger user");
  await db.query("update public.expenses set account_id = $1 where id = $2", [scopes.personal.wallets[0], scopes.shared.entries[1]]);
  await db.exec("alter table public.expenses enable trigger user");

  const request = newId();
  await asUser(db, U, "select public.request_financial_data_reset($1, $2)", [request, U]);
  await db.query("select public.process_financial_data_reset_job()");
  assert.deepEqual(await rows(db, "select status, failure_detail from public.financial_reset_jobs"), [{ status: "completed", failure_detail: null }]);
  const [{ job }] = await asUser(db, U, "select public.get_financial_data_reset($1, $2) job", [request, U]);
  assert.deepEqual(job, { id: request, status: "completed", clearedSpaceIds: [alone] });

  assert.deepEqual(await left(db, scopes.personal), nothing);
  assert.deepEqual(await left(db, scopes.alone), nothing);
  assert.deepEqual(await left(db, scopes.shared), everything);
  assert.deepEqual(await left(db, scopes.left), everything);
  assert.equal(await count(db, "accounts", scopes.personal.wallets), 0);
  assert.equal(await count(db, "accounts", [scopes.alone, scopes.shared, scopes.left].flatMap(({ wallets }) => wallets)), 6);
  assert.equal((await one(db, "select account_id from public.expenses where id = $1", [scopes.shared.entries[1]])).account_id, null);
  assert.deepEqual(await rows(db, "select connection_id from public.plaid_offboarding_jobs"), [{ connection_id: ownBank }]);
  assert.equal((await one(db, "select status from public.bank_connections where id = $1", [spaceBank])).status, "active");

  // The synchronous call does the same.
  await expense(db, U, null);
  const later = await expense(db, U, shared);
  const [{ reset }] = await asUser(db, U, "select public.reset_user_financial_data() reset");
  assert.equal(reset.success, true);
  assert.deepEqual(reset.cleared_space_ids, [alone]);
  assert.equal(await count(db, "expenses", [later, ...scopes.shared.entries]), 3);
  assert.equal(Number((await one(db, "select count(*) n from public.expenses where household_id is null")).n), 0);
});

test("clients cannot ask for the reset that account deletion uses", async (t) => {
  const { db, U } = await world(t);
  for (const call of [
    "public.reset_user_financial_data_for_actor($1, true)",
    "public.perform_user_financial_data_reset_for_actor($1, null)",
    "public.financial_reset_space_ids_v1($1)",
    "public.storage_objects_in_use_v1($1)",
  ]) {
    await assert.rejects(asUser(db, U, `select ${call}`, [U]), { code: "42501" }, call);
  }
});

test("deleting an account still removes the user's entries everywhere, but not the Space's Pocket plans", async (t) => {
  const { db, U, M, shared, scopes } = await world(t);
  // M is the member here: the Space of U passes to them, the left one is theirs.
  const january = await plan(db, U, shared, "2027-01-01", { continued_from_budget_id: scopes.shared.plan.budget });
  const [{ revision }] = await rows(db, `select revision from public.pocket_month_revisions where scope_id = $1 and period_month = '2027-01-01'`, [shared]);
  await db.query("update public.budgets set continued_revision = $1 where id = $2", [revision, january.budget]);
  await db.query("update public.pocket_month_revisions set revision = $1 where scope_id = $2 and period_month = '2027-01-01'", [revision, shared]);
  const revisions = await rows(db, "select scope_id, period_month, revision from public.pocket_month_revisions where scope_id = any($1) order by 1, 2",
    [[shared, scopes.left.household]]);

  const [{ deleted }] = await asUser(db, U, "select public.delete_user_account() deleted");
  assert.equal(deleted.success, true);
  assert.deepEqual(await rows(db, "select id from auth.users"), [{ id: M }]);
  const plansKept = { ...nothing, plan: 2 };
  assert.deepEqual(await left(db, scopes.personal), nothing);
  assert.deepEqual(await left(db, scopes.alone), nothing);
  assert.deepEqual(await left(db, scopes.shared), plansKept);
  assert.deepEqual(await left(db, scopes.left), plansKept, "the plan of a Space the user had left stays");
  assert.equal(await count(db, "budgets", [january.budget]), 1);
  for (const table of ["budgets", "budget_envelopes"]) {
    assert.deepEqual(await rows(db, `select distinct user_id from public.${table}`), [{ user_id: M }]);
  }
  assert.deepEqual(await rows(db, "select scope_id, period_month, revision from public.pocket_month_revisions where scope_id = any($1) order by 1, 2",
    [[shared, scopes.left.household]]), revisions, "queued edits still apply and continued months still follow");
});

test("a member's deletion keeps the plan they saved and the Pocket they added to the owner's (B-12)", async (t) => {
  const db = await fullSchema(t);
  const [ana, ben] = [await createUser(db), await createUser(db)];
  const space = await createSpace(db, ana, [ben]);
  const december = await plan(db, ben, space);
  const january = await plan(db, ana, space, "2027-01-01");
  const added = await insert(db, "budget_envelopes", {
    budget_id: january.budget, user_id: ben, household_id: space, name: "Dining", budget_percentage: 0,
    budget_amount_cents: 0, currency: "EUR",
  });
  const own = await plan(db, ben, null);
  const [{ deleted }] = await asUser(db, ben, "select public.delete_user_account() deleted");
  assert.equal(deleted.success, true);
  assert.equal(await count(db, "budgets", [december.budget, january.budget]), 2);
  assert.equal(await count(db, "budget_envelopes", [december.pocket, january.pocket, added]), 3);
  assert.equal(await count(db, "budgets", [own.budget]), 0);
  assert.deepEqual(await rows(db, "select distinct user_id from public.budget_envelopes"), [{ user_id: ana }]);
  const links = await rows(db, "select envelope_id from public.envelope_category_links");
  assert.deepEqual(links.map((row) => row.envelope_id).sort(), [december.pocket, january.pocket].sort());
});

test("deleting an account queues the removal of every connected bank, also one connected in a Space (B-26)", async (t) => {
  const { db, U, M, alone, shared } = await world(t);
  await db.query("update public.household_members set role = 'admin' where user_id = $1", [M]);
  const kept = await bank(db, M, shared);
  const own = await Promise.all([null, alone, shared].map((household) => bank(db, U, household)));
  for (const connection of [kept, own[2]]) {
    await insert(db, "bank_transaction_raw", { bank_connection_id: connection, provider: "plaid", payload: {} });
  }
  const [{ deleted }] = await asUser(db, U, "select public.delete_user_account() deleted");
  assert.equal(deleted.success, true);
  const jobs = await rows(db, "select connection_id, access_token_encrypted, status, user_id from public.plaid_offboarding_jobs order by connection_id");
  assert.deepEqual(jobs, own.sort().map((id) => ({ connection_id: id, access_token_encrypted: `secret-${id}`, status: "pending", user_id: U })));
  assert.deepEqual(await rows(db, "select id from public.bank_connections"), [{ id: kept }]);
  assert.deepEqual(await rows(db, "select bank_connection_id from public.bank_transaction_raw"), [{ bank_connection_id: kept }]);
  // The worker still gets them now that the account is gone.
  const claimed = await rows(db, "select connection_id from public.claim_pending_plaid_offboarding_jobs(20)");
  assert.equal(claimed.length, 3);
});

test("the offboarding worker ends the connection at Plaid when the account no longer exists", async () => {
  const removed = [];
  const updates = [];
  const table = (name) => {
    const query = {
      update: (values) => (updates.push([name, values]), query), delete: () => query, select: () => query,
      eq: () => query, in: () => query,
      then: (resolve) => resolve({ data: [], error: null }),
    };
    return query;
  };
  const { handler } = await loadModule("plaid-user-offboarding-cleanup/index.ts", {
    env: { SUPABASE_URL: "http://local", SUPABASE_SERVICE_ROLE_KEY: "key" },
    stubs: {
      [SUPABASE_JS]: { createClient: () => ({
        from: table,
        rpc: async () => ({ data: [{ id: "job", user_id: "gone", connection_id: "gone", access_token_encrypted: "secret", attempt_count: 1 }], error: null }),
      }) },
      "shared/auth.ts": { authenticateInternalSecret: async () => ({ success: true }) },
      "shared/token-encryption.ts": { decryptSecret: async (value) => `plain-${value}` },
      "shared/plaid-client.ts": { PlaidError: class extends Error {}, removePlaidItem: async (token) => (removed.push(token), {}) },
    },
  });
  const response = await handler(new Request("http://local", { method: "POST", body: JSON.stringify({ userId: "gone" }) }));
  assert.deepEqual(await response.json(), { success: true, removed: 1, failed: 0 });
  assert.deepEqual(removed, ["plain-secret"]);
  const [, job] = updates.find(([name]) => name === "plaid_offboarding_jobs");
  assert.equal(job.status, "completed");
  assert.equal(job.access_token_encrypted, null);
});

test("receipts and logos still shown in a Space are found, and the storage cleanup keeps them", async (t) => {
  const { db, U, M, shared, scopes } = await world(t);
  const url = (path) => `https://example.test/storage/v1/object/public/${path}`;
  const receipt = `expense-receipts/receipts/${U}/kept 1.jpg`;
  const pocketLogo = `public/${U}/pocket-logos/kept.png`;
  const walletLogo = `public/${U}/wallet-logos/kept.png`;
  await db.query("update public.expenses set receipt_image_url = $1 where id = $2", [url(receipt), scopes.shared.entries[0]]);
  await db.query("update public.budget_envelopes set logo_url = $1 where id = $2", [url(`${pocketLogo}?v=2`), scopes.shared.plan.pocket]);
  await db.query("update public.accounts set logo_url = $1 where id = $2", [url(walletLogo), scopes.shared.wallets[0]]);
  await db.query("update public.expenses set receipt_image_url = $1 where id = $2", [url(`expense-receipts/receipts/${M}/other.jpg`), scopes.shared.entries[1]]);
  const { inUse } = await one(db, `select public.storage_objects_in_use_v1($1) as "inUse"`, [U]);
  assert.deepEqual(inUse.sort(), [receipt, pocketLogo, walletLogo].sort());

  const objects = {
    [`expense-receipts/receipts/${U}`]: ["kept 1.jpg", "gone.jpg", "new.jpg", ...Array.from({ length: 1001 }, (_, i) => `old-${i}.jpg`)],
    [`public/${U}/wallet-logos`]: ["kept.png", "gone.png"],
    [`public/${U}/pocket-logos`]: ["kept.png"],
  };
  const removed = [];
  const { handler } = await loadModule("reset-financial-storage-cleanup/index.ts", {
    env: { SUPABASE_URL: "http://local", SUPABASE_SERVICE_ROLE_KEY: "key" },
    stubs: {
      [SUPABASE_JS]: { createClient: () => ({
        from: () => {
          const query = { select: () => query, update: () => query, eq: () => query,
            maybeSingle: async () => ({ data: { updated_at: "2026-12-23T10:00:00Z", financial_data_reset_at: "2026-12-23T10:00:01Z" }, error: null }),
            then: (resolve) => resolve({ error: null }) };
          return query;
        },
        rpc: async (name) => ({ data: name === "claim_financial_storage_cleanup_job" ? true : inUse, error: null }),
        storage: { from: (bucket) => ({
          list: async (prefix, { limit, offset }) => ({ error: null, data: (objects[`${bucket}/${prefix}`] ?? [])
            .filter((name) => !removed.includes(`${bucket}/${prefix}/${name}`)).sort().slice(offset, offset + limit)
            .map((name) => ({ name, metadata: {}, created_at: name === "new.jpg" ? "2026-12-23T10:00:05Z" : "2026-12-01T00:00:00Z" })) }),
          remove: async (paths) => (removed.push(...paths.map((path) => `${bucket}/${path}`)), { error: null }),
        }) },
      }) },
      "shared/auth.ts": { authenticateInternalSecret: async () => ({ success: true }) },
    },
  });
  const response = await handler(new Request("http://local", { method: "POST", body: JSON.stringify({ userId: U }) }));
  assert.deepEqual(await response.json(), { success: true, removed: 1003 });
  assert.equal(removed.some((path) => path.includes("kept") || path.includes("new.jpg")), false);
});
