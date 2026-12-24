import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { actor, client, localPsqlArgs, unwrap } from "./actors.mjs";

async function invoke(actorClient, name, body) {
  const result = await actorClient.functions.invoke(name, { body });
  if (result.error) {
    const body = await result.error.context?.json().catch(() => null);
    assert.fail(`${name}: ${result.error.context?.status ?? ""} ${body?.code ?? ""} ${body?.error ?? result.error.message}`);
  }
  assert.equal(result.data?.success, true, `${name} did not confirm success`);
  return result.data;
}

const date = "2026-10-04";
const expenseFields = "id,user_id,type,amount_cents,currency,account_id,category";
const manualEntry = {
  amount: 12.34,
  category: "groceries",
  currency: "EUR",
  date,
  accountId: null,
  categoryAlreadyResolved: true,
};

const feed = async ({ client: signedIn, id }, args = {}) => unwrap(
  await signedIn.rpc("get_user_transactions_page_v6", {
    p_user_id: id,
    p_currencies: ["EUR"],
    p_start_date: date,
    p_end_date: date,
    ...args,
  }),
);
const stored = async (signedIn, id) => unwrap(
  await signedIn.from("expenses").select(expenseFields).eq("id", id),
);
const walletBalance = async (signedIn, id) => {
  const { data } = await invoke(signedIn, "list-wallets", { currency: "EUR" });
  const row = data.find((wallet) => wallet.id === id);
  assert.equal(row?.currency, "EUR");
  return row.current_balance_cents;
};

async function withOpenFixtureTransaction(sql, fixtureId, check) {
  const args = localPsqlArgs();
  const lock = spawn("psql", [...args, "-v", `fixture_id=${fixtureId}`],
    { stdio: ["pipe", "pipe", "inherit"] });
  const closed = once(lock, "close");
  const lines = createInterface({ input: lock.stdout })[Symbol.asyncIterator]();
  try {
    lock.stdin.write(`
      begin;
      set local statement_timeout = '10s';
      set local idle_in_transaction_session_timeout = '30s';
      set local application_name = 'moneko-local-write-lock';
      ${sql}
    `);
    assert.equal((await lines.next()).value, fixtureId);
    return await check(async (action) => {
      assert(action === "commit" || action === "rollback");
      lock.stdin.end(`${action};\n`);
      assert.equal((await closed)[0], 0);
    });
  } finally {
    if (lock.exitCode === null && lock.signalCode === null) lock.kill();
    await closed;
  }
}

async function overlapWrites(lockSql, fixtureId, writeRequests) {
  let pending;
  try {
    return await withOpenFixtureTransaction(lockSql, fixtureId, async (finish) => {
      const args = localPsqlArgs();
      pending = Promise.allSettled(writeRequests.map((request) => request()));
      const sql = `
        with recursive blocked(pid) as (
          select pid from pg_stat_activity where application_name = 'moneko-local-write-lock'
          union
          select a.pid from pg_stat_activity a join blocked b
            on b.pid = any(pg_blocking_pids(a.pid))
        )
        select count(*) - 1 from blocked;
      `;
      let waiting = 0;
      const deadline = Date.now() + 15_000;
      while (waiting < writeRequests.length && Date.now() < deadline) {
        const { stdout } = await promisify(execFile)("psql", [...args, "-c", sql], { timeout: 3000 });
        waiting = Number(stdout.trim());
        if (waiting < writeRequests.length) await delay(50);
      }
      assert.equal(waiting, writeRequests.length, "all requests must queue behind the fixture's lock");
      await finish("commit");
      return (await pending).map((result) => {
        if (result.status === "rejected") throw result.reason;
        return result.value;
      });
    });
  } finally {
    await pending;
  }
}

test("regression: a foreign expense counts once in the chosen Pocket and can return to automatic tracking", { timeout: 240_000 }, async () => {
  // The provider boundary is one deterministic historical quote in the
  // disposable database. All Pocket and ledger operations use real user tokens.
  await promisify(execFile)("psql", [...localPsqlArgs(), "-c", `
    insert into public.currency_rate_daily (base_currency, rate_date, rates, source)
    values ('USD', '2026-10-04', '{"USD":1,"EUR":0.75}', 'local-qa');
  `], { timeout: 5000 });
  const owner = await actor();
  const signedIn = owner.client;
  assert.equal(unwrap(await signedIn.rpc("register_pocket_client_capability_v1", {
    p_capability: 2, p_platform: "desktop",
  })).capability, 2);

  const automatic = randomUUID();
  const chosen = randomUUID();
  const plan = unwrap(await signedIn.rpc("save_pockets_month_v1", {
    p_user_id: owner.id,
    p_scope: "personal",
    p_household_id: null,
    p_period_month: date,
    p_currency: "EUR",
    p_expected_revision: 0,
    p_mutation_id: randomUUID(),
    p_snapshot: {
      totalBudgetCents: 10000,
      pockets: [
        { name: "Automatic", budgetAmountCents: 5000, rolloverGroupId: automatic,
          categories: ["groceries"], currencyTracking: "all" },
        { name: "Chosen", budgetAmountCents: 5000, rolloverGroupId: chosen,
          categories: ["dining"], currencyTracking: "base" },
      ],
    },
  }));
  assert.equal(plan.success, true);
  const month = async () => unwrap(await signedIn.rpc("get_pockets_month_v3", {
    p_user_id: owner.id, p_scope: "personal", p_budget_month: date,
    p_currency: "EUR", p_include_projected_recurring: false,
  }));
  const assertSpend = async (automaticCents, chosenCents) => {
    const snapshot = await month();
    assert.deepEqual(Object.fromEntries(snapshot.envelopes.map(({ name, spent_cents }) =>
      [name, spent_cents])), { Automatic: automaticCents, Chosen: chosenCents });
    return snapshot;
  };
  await assertSpend(0, 0);

  const wallet = (await invoke(signedIn, "save-wallet", {
    name: "Synthetic USD wallet", currency: "USD", openingBalanceCents: 5000,
  })).data;
  const usdBalance = async () => (await invoke(signedIn, "list-wallets", {
    currency: "USD",
  })).data.find((row) => row.id === wallet.id)?.current_balance_cents;
  await invoke(signedIn, "save-expense", {
    ...manualEntry, amount: 3.21, idempotencyKey: randomUUID(),
  });
  const request = {
    ...manualEntry, currency: "USD", accountId: wallet.id, pocketId: chosen,
    idempotencyKey: randomUUID(),
  };
  const [first, retry] = await Promise.all([
    invoke(signedIn, "save-expense", request),
    invoke(signedIn, "save-expense", request),
  ]);
  const expenseId = first.data.id;
  assert.equal(retry.data.id, expenseId);
  assert.equal([first, retry].filter((result) => result.duplicate === true).length, 1);
  const explicit = await assertSpend(321, 926);
  assert(explicit.pocket_membership_policies.some((policy) =>
    policy.expense_id === expenseId && policy.mode === "explicit"));
  const assignments = async (session) => unwrap(await session.from("pocket_transaction_assignments")
    .select("pocket_id,state").eq("expense_id", expenseId));
  assert.deepEqual(await assignments(signedIn), [{ pocket_id: chosen, state: "include" }]);
  assert.equal(await usdBalance(), 3766);

  const change = (user, changes, mutationId = randomUUID()) =>
    user.client.rpc("set_pocket_transaction_assignments_v1", {
      p_user_id: user.id, p_mutation_id: mutationId, p_changes: changes,
    });
  const other = await actor();
  const removal = { expenseId, pocketId: chosen, state: "automatic" };
  assert.equal(unwrap(await change(other, [removal])).code, "NOT_FOUND");
  assert.deepEqual(await assignments(other.client), []);
  const rejected = unwrap(await change(owner, [
    removal, { ...removal, expenseId: randomUUID() },
  ]));
  assert.equal(rejected.code, "NOT_FOUND");
  assert.deepEqual(await assignments(signedIn), [{ pocket_id: chosen, state: "include" }]);
  await assertSpend(321, 926);

  assert.equal(unwrap(await change(owner, [removal])).success, true);
  await assertSpend(321, 0);
  const restore = [{ expenseId, membershipPolicy: "automatic" }];
  const mutationId = randomUUID();
  const restored = unwrap(await change(owner, restore, mutationId));
  assert.equal(restored.success, true);
  assert.deepEqual(unwrap(await change(owner, restore, mutationId)), restored);
  const tracked = await assertSpend(1247, 0);
  assert(!tracked.pocket_membership_policies.some((policy) => policy.expense_id === expenseId));

  const edited = await invoke(signedIn, "update-expense", {
    expenseId, updates: { amount_cents: 1002 },
    baseline: { amount_cents: 1234, currency: "USD" },
  });
  assert.equal(edited.data.amount_cents, 1002);
  assert.equal(await usdBalance(), 3998);
  await assertSpend(1073, 0);
  const { items } = await feed(owner, { p_currencies: ["EUR", "USD"] });
  assert.deepEqual(items.filter(({ id }) => id === expenseId).map(({ currency, amount_cents }) =>
    [currency, amount_cents]), [["USD", 1002]]);

  assert.equal((await invoke(signedIn, "delete-expense", { expenseId })).deletedCount, 1);
  assert.equal(await usdBalance(), 5000);
  await assertSpend(321, 0);
});

test("regression: wallet edits, archive and restore preserve native balance; confirmed deletion removes the empty wallet", { timeout: 240_000 }, async () => {
  const owner = await actor();
  await invoke(owner.client, "save-wallet", {
    name: "Synthetic primary wallet", currency: "EUR", isDefault: true,
  });
  const wallet = (await invoke(owner.client, "save-wallet", {
    name: "Original synthetic wallet", currency: "EUR", openingBalanceCents: 5050,
  })).data;
  const accountId = wallet.id;
  const fields = "id,name,currency,opening_balance_cents,is_archived";
  const saved = () => owner.client.from("accounts").select(fields).eq("id", accountId);
  await invoke(owner.client, "update-wallet", { accountId, name: "Renamed synthetic wallet" });
  assert.deepEqual(unwrap(await saved().single()), {
    id: accountId, name: "Renamed synthetic wallet", currency: "EUR",
    opening_balance_cents: 5050, is_archived: false,
  });
  await invoke(owner.client, "archive-wallet", { accountId });
  assert.equal(unwrap(await saved().single()).is_archived, true);
  const active = await invoke(owner.client, "list-wallets", { currency: "EUR" });
  assert(!active.data.some(({ id }) => id === accountId));
  const all = await invoke(owner.client, "list-wallets", { currency: "EUR", includeArchived: true });
  assert.equal(all.data.find(({ id }) => id === accountId)?.current_balance_cents, 5050);
  await invoke(owner.client, "restore-wallet", { accountId });
  assert.equal(unwrap(await saved().single()).is_archived, false);
  assert.equal(await walletBalance(owner.client, accountId), 5050);
  const refused = await owner.client.functions.invoke("delete-wallet", { body: { accountId } });
  assert.equal(refused.error?.context?.status, 400);
  assert.equal((await refused.error.context.json()).code, "VALIDATION_ERROR");
  assert.equal(await walletBalance(owner.client, accountId), 5050);
  await invoke(owner.client, "delete-wallet", { accountId, confirmDestructiveDelete: true });
  assert.deepEqual(unwrap(await saved()), []);
});

test("contracts: signed-in expense/income rows, cursor pagination and personal RLS", { timeout: 240_000 }, async () => {
  const owner = await actor();
  const other = await actor();
  const unauthed = client();

  const key = randomUUID();
  const expense = (await invoke(owner.client, "save-expense", {
    ...manualEntry, idempotencyKey: key,
  })).data;
  const income = (await invoke(owner.client, "save-income", {
    ...manualEntry, amount: 20.25, category: "salary", idempotencyKey: randomUUID(),
  })).data;
  assert.notEqual(expense.id, income.id);
  assert.deepEqual(await stored(owner.client, expense.id), [{
    id: expense.id, user_id: owner.id, type: "expense", amount_cents: 1234,
    currency: "EUR", account_id: null, category: "groceries",
  }]);
  const [incomeRow] = await stored(owner.client, income.id);
  assert.equal(incomeRow.type, "income");
  assert.equal(incomeRow.amount_cents, 2025);
  assert.equal(incomeRow.currency, "EUR");
  assert.equal(incomeRow.account_id, null);

  const first = await feed(owner, { p_page_size: 1 });
  assert.equal(first.has_more, true);
  assert.equal(first.items.length, 1);
  assert.equal(first.next_cursor.id, first.items[0].id);
  assert.equal(first.next_cursor.date, date);
  assert(Number.isFinite(Date.parse(first.next_cursor.created_at)));
  const second = await feed(owner, {
    p_page_size: 1,
    p_cursor_id: first.next_cursor.id,
    p_cursor_date: first.next_cursor.date,
    p_cursor_created_at: first.next_cursor.created_at,
  });
  assert.equal(second.items.length, 1);
  assert.equal(second.has_more, false);
  assert.equal(second.next_cursor, null);
  const pageItems = [...first.items, ...second.items];
  assert.deepEqual(new Set(pageItems.map(({ id }) => id)), new Set([expense.id, income.id]));
  for (const row of pageItems) {
    assert.equal(row.currency, "EUR");
    assert.equal(row.account_id, null);
    assert.equal(row.date, date);
  }
  assert.equal(pageItems.find(({ id }) => id === expense.id).idempotency_key, key);
  assert.deepEqual((await feed(owner, { p_currencies: ["USD"] })).items, []);

  assert.deepEqual(await stored(other.client, expense.id), []);
  assert.deepEqual(await stored(unauthed, expense.id), []);
  assert.deepEqual((await feed(other)).items, []);
  const denied = await other.client.rpc("get_user_transactions_page_v6", { p_user_id: owner.id });
  assert.equal(denied.error?.code, "42501");
  const missingAuth = await unauthed.functions.invoke("list-wallets", { body: { currency: "EUR" } });
  assert.equal(missingAuth.error?.context?.status, 401);
  await missingAuth.error.context.text();
});

test("contracts: expense and income read APIs agree with the ledger after deletion", { timeout: 240_000 }, async () => {
  const owner = await actor();
  const other = await actor();
  const { data: expense } = await invoke(owner.client, "save-expense", {
    ...manualEntry, idempotencyKey: randomUUID(),
  });
  const { data: income } = await invoke(owner.client, "save-income", {
    ...manualEntry, amount: 20.25, category: "salary", idempotencyKey: randomUUID(),
  });
  await invoke(owner.client, "save-income", {
    ...manualEntry, amount: 300, currency: "USD", category: "salary",
    idempotencyKey: randomUUID(),
  });
  const query = { userId: owner.id, startDate: date, endDate: date, currency: "EUR", limit: 1 };
  for (const endpoint of ["list-expenses", "list-income", "income-summary"]) {
    const unauthenticated = await client().functions.invoke(endpoint, { body: query });
    assert.equal(unauthenticated.error?.context?.status, 401, endpoint);
    await unauthenticated.error.context.text();
    const impersonation = await other.client.functions.invoke(endpoint, { body: query });
    assert.equal(impersonation.error?.context?.status, 403, endpoint);
    await impersonation.error.context.text();
  }
  const spending = await invoke(owner.client, "list-expenses", query);
  assert.deepEqual(spending.data.map(({ id, type, amount_cents, currency, account_id }) =>
    [id, type, amount_cents, currency, account_id]), [[expense.id, "expense", 1234, "EUR", null]]);
  assert.equal(spending.meta.total, 1);
  assert.equal(spending.meta.hasMore, false);

  const receipts = await invoke(owner.client, "list-income", query);
  assert.deepEqual(receipts.data.map(({ id, type, amountMajor, currency }) =>
    [id, type, amountMajor, currency]), [[income.id, "income", 20.25, "EUR"]]);
  assert.deepEqual(receipts.summary.currencyBreakdown, { EUR: { count: 1, total: 20.25 } });
  assert.equal(receipts.meta.total, 1);
  const { data: summary } = await invoke(owner.client, "income-summary", query);
  assert.equal(summary.totalIncome, 20.25);
  assert.equal(summary.transactionCount, 1);
  assert.equal(summary.currency, "EUR");

  await invoke(owner.client, "delete-expense", { expenseId: income.id });
  assert.deepEqual((await invoke(owner.client, "list-income", query)).data, []);
  const { data: afterDeletion } = await invoke(owner.client, "income-summary", query);
  assert.equal(afterDeletion.totalIncome, 0);
  assert.equal(afterDeletion.transactionCount, 0);
  assert.deepEqual((await feed(owner)).items.map(({ id }) => id), [expense.id]);
});

test("contracts: accepted and removed Space members see only shared transactions and permitted receipt listings", { timeout: 240_000 }, async () => {
  const owner = await actor();
  const member = await actor();
  const household = unwrap(await owner.client.from("households").insert({
    name: "Synthetic Shared Space", owner_id: owner.id, currency: "EUR",
  }).select("id").single());
  const secondSpace = await owner.client.from("households").insert({
    name: "Synthetic second Shared Space", owner_id: owner.id, currency: "EUR",
  });
  assert.equal(secondSpace.error?.code, "P0001");
  assert.match(secondSpace.error?.message ?? "", /Moneko Plus/);
  const membership = await member.client.rpc("get_user_transactions_page_v6", {
    p_user_id: member.id, p_household_id: household.id,
  });
  assert.equal(membership.error?.code, "42501");

  const invite = unwrap(await owner.client.functions.invoke("households-create-invite", {
    body: { household_id: household.id, invited_role: "member" },
  }));
  assert.equal(typeof invite.token, "string");
  assert(invite.token.length > 0);
  const accepted = await invoke(member.client, "households-accept-invite", { token: invite.token });
  assert.equal(accepted.household_id, household.id);
  const memberRow = unwrap(await member.client.from("household_members").select("role")
    .eq("household_id", household.id).eq("user_id", member.id).single());
  assert.equal(memberRow.role, "member");
  const shared = unwrap(await owner.client.from("expenses").insert([
    { user_id: owner.id, household_id: household.id, date, amount_cents: 500, currency: "EUR", privacy_scope: "full" },
    { user_id: owner.id, household_id: household.id, date, amount_cents: 234, currency: "EUR", privacy_scope: "private" },
  ]).select("id,privacy_scope"));
  const fullId = shared.find((row) => row.privacy_scope === "full").id;
  const privateId = shared.find((row) => row.privacy_scope === "private").id;
  assert.equal((await stored(owner.client, privateId)).length, 1);
  assert.deepEqual((await feed(member, { p_household_id: household.id })).items.map((row) => row.id), [fullId]);
  assert.equal((await stored(member.client, fullId)).length, 1);
  assert.deepEqual(await stored(member.client, privateId), []);

  const memberRemoved = unwrap(await owner.client.from("household_members").delete()
    .eq("household_id", household.id).eq("user_id", member.id).select("user_id"));
  assert.deepEqual(memberRemoved, [{ user_id: member.id }]);
  const after = await member.client.rpc("get_user_transactions_page_v6", {
    p_user_id: member.id, p_household_id: household.id,
  });
  assert.equal(after.error?.code, "42501");
  assert.deepEqual(await stored(member.client, fullId), []);
  assert.equal((await stored(owner.client, fullId)).length, 1);

  const folder = `receipts/${owner.id}`;
  const name = "synthetic-receipt.png";
  const ownerBucket = owner.client.storage.from("expense-receipts");
  const memberBucket = member.client.storage.from("expense-receipts");
  const image = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR+4AAAAASUVORK5CYII=",
    "base64",
  );
  unwrap(await ownerBucket.upload(`${folder}/${name}`, image, { contentType: "image/png" }));
  assert.deepEqual(unwrap(await ownerBucket.list(folder)).map((file) => file.name), [name]);
  assert.deepEqual(unwrap(await memberBucket.list(folder)), []);

  // Pictures: one's own is replaced as the apps do it (upsert) and listed. Nobody else lists it, signed in
  // or not, and its public link still opens (`20261228060100`).
  const picture = `${owner.id}/avatar.png`;
  const ownerPictures = owner.client.storage.from("avatars");
  for (let upload = 0; upload < 2; upload += 1) {
    unwrap(await ownerPictures.upload(picture, image, { contentType: "image/png", upsert: true }));
  }
  assert.deepEqual(unwrap(await ownerPictures.list(owner.id)).map((file) => file.name), ["avatar.png"]);
  assert.deepEqual(unwrap(await member.client.storage.from("avatars").list(owner.id)), []);
  assert.deepEqual(unwrap(await client().storage.from("avatars").list(owner.id)), []);
  assert.equal((await fetch(ownerPictures.getPublicUrl(picture).data.publicUrl)).status, 200);
});

test("regression: concurrent save, batch and single edits, and deletion reconcile with wallet ledger and sync", { timeout: 300_000 }, async () => {
  const owner = await actor();
  const opening = 10_000;
  const wallet = (await invoke(owner.client, "save-wallet", {
    name: "Synthetic EUR wallet", currency: "EUR", openingBalanceCents: opening,
  })).data;
  const balance = () => walletBalance(owner.client, wallet.id);
  const pull = async (cursor = 0) => unwrap(await owner.client.rpc("mobile_sync_pull_v1", {
    p_user_id: owner.id, p_cursor: cursor, p_verify: true,
  }));
  const before = await pull();
  assert.deepEqual(before.transactions, []);
  assert.equal(await balance(), opening);

  const request = { ...manualEntry, idempotencyKey: randomUUID(), accountId: wallet.id };
  for (const [changes, status, code] of [
    [{ amount: 0 }, 400, "VALIDATION_ERROR"],
    [{ amount: "12.34" }, 400, "VALIDATION_ERROR"],
    [{ pocketId: randomUUID() }, 409, "POCKET_NOT_FOUND"],
  ]) {
    const rejected = await owner.client.functions.invoke("save-expense", {
      body: { ...request, ...changes },
    });
    assert.equal(rejected.error?.context?.status, status);
    assert.equal((await rejected.error.context.json()).code, code);
    assert.deepEqual((await feed(owner)).items, []);
    assert.equal(await balance(), opening);
  }

  const [first, retry] = await Promise.all([
    invoke(owner.client, "save-expense", request),
    invoke(owner.client, "save-expense", request),
  ]);
  const { id } = first.data;
  assert.equal(retry.data.id, id);
  assert.equal([first, retry].filter(({ duplicate }) => duplicate === true).length, 1);
  assert.equal((await stored(owner.client, id))[0].account_id, wallet.id);
  assert.deepEqual((await feed(owner)).items.map((row) => row.id), [id]);
  assert.equal(await balance(), opening - 1234);
  const created = await pull(before.horizon);
  assert.deepEqual(created.transactions.map(({ id, amount_cents }) => [id, amount_cents]), [[id, 1234]]);

  const batch = {
    transactionIds: [id],
    currencies: ["EUR"],
    baselinesById: { [id]: { amount_cents: 1234, currency: "EUR" } },
  };
  const confirmed = await invoke(owner.client, "update-transactions-batch", {
    ...batch, updates: { amount_cents: 2000 },
  });
  assert.equal(confirmed.data[0].id, id);
  assert.equal(confirmed.data[0].amount_cents, 2000);
  const stale = await invoke(owner.client, "update-transactions-batch", {
    ...batch, updates: { amount_cents: 1500 },
  });
  assert.deepEqual(stale.conflictsById, { [id]: ["amount_cents"] });
  assert.equal((await stored(owner.client, id))[0].amount_cents, 2000);
  assert.equal((await feed(owner)).items[0].amount_cents, 2000);
  assert.equal(await balance(), opening - 2000);
  const edited = await pull(created.horizon);
  assert.deepEqual(edited.transactions.map(({ id, amount_cents }) => [id, amount_cents]), [[id, 2000]]);
  assert(edited.transactions[0].sync_revision > created.transactions[0].sync_revision);

  const singleEdit = {
    expenseId: id,
    baseline: { amount_cents: 2000, currency: "EUR" },
    updates: { amount_cents: 2456 },
  };
  const single = await invoke(owner.client, "update-expense", singleEdit);
  assert.equal(single.data.id, id);
  assert.equal(single.data.amount_cents, 2456);
  const late = await invoke(owner.client, "update-expense", {
    ...singleEdit,
    updates: { amount_cents: 2300 },
  });
  assert.equal(late.applied, false);
  assert.deepEqual(late.conflicts, ["amount_cents"]);
  assert.equal(late.data.amount_cents, 2456);
  assert.equal((await stored(owner.client, id))[0].amount_cents, 2456);
  assert.equal((await feed(owner)).items[0].amount_cents, 2456);
  assert.equal(await balance(), opening - 2456);
  const singleDelta = await pull(edited.horizon);
  assert.deepEqual(singleDelta.transactions.map(({ id, amount_cents }) => [id, amount_cents]), [[id, 2456]]);
  assert(singleDelta.transactions[0].sync_revision > edited.transactions[0].sync_revision);

  const deleted = await invoke(owner.client, "delete-expense", { expenseId: id });
  assert.equal(deleted.deletedCount, 1);
  assert.deepEqual(await stored(owner.client, id), []);
  assert.deepEqual((await feed(owner)).items, []);
  assert.equal(await balance(), opening);
  const removed = await pull(singleDelta.horizon);
  assert.deepEqual(removed.transactions, []);
  assert.deepEqual(removed.removedTransactionIds, [id]);
  assert.deepEqual(removed.manifest.transactions, []);
});

test("regression: same-currency transfer preserves both ledger legs and does not count as spending", { timeout: 240_000 }, async () => {
  const owner = await actor();
  const from = (await invoke(owner.client, "save-wallet", {
    name: "Synthetic source", currency: "EUR", openingBalanceCents: 5000,
  })).data;
  const to = (await invoke(owner.client, "save-wallet", {
    name: "Synthetic destination", currency: "EUR", openingBalanceCents: 200,
  })).data;
  const request = {
    fromAccountId: from.id, toAccountId: to.id, amountCents: 1234,
    currency: "EUR", date, time: "09:15:00", clientRecordId: randomUUID(),
  };
  const saved = (await invoke(owner.client, "create-wallet-transfer", request)).data;
  const replay = (await invoke(owner.client, "create-wallet-transfer", request)).data;
  assert.equal(replay.id, saved.id);
  const transfers = async () => unwrap(await owner.client.from("account_transfers")
    .select("id,amount_cents,currency,from_account_id,to_account_id,time")
    .eq("client_record_id", request.clientRecordId));
  assert.deepEqual(await transfers(), [{
    id: saved.id, amount_cents: 1234, currency: "EUR",
    from_account_id: from.id, to_account_id: to.id, time: "09:15:00",
  }]);
  const balances = () => Promise.all([
    walletBalance(owner.client, from.id), walletBalance(owner.client, to.id),
  ]);
  assert.deepEqual(await balances(), [3766, 1434]);
  const withTransfers = await feed(owner, { p_include_transfers: true });
  assert.equal(withTransfers.items.length, 2);
  assert.deepEqual(new Set(withTransfers.items.map(({ account_id }) => account_id)), new Set([from.id, to.id]));
  assert(withTransfers.items.every((row) =>
    row.analytics_spending_multiplier === 0 && row.analytics_counts_toward_income === false));
  assert.deepEqual((await feed(owner, { p_include_transfers: true, p_type: "expense" })).items, []);

  const update = {
    transferId: saved.id,
    fromAccountId: from.id,
    toAccountId: to.id,
    amountCents: 2500,
    currency: "EUR",
    date,
    baseline: { amount_cents: 1234 },
  };
  const updated = await invoke(owner.client, "update-wallet-transfer", update);
  assert.equal(updated.data.id, saved.id);
  assert.equal(updated.data.amount_cents, 2500);
  const late = await invoke(owner.client, "update-wallet-transfer", { ...update, amountCents: 2000 });
  assert.equal(late.applied, false);
  assert.deepEqual(late.conflicts, ["amount_cents"]);
  assert.equal(late.data.amount_cents, 2500);
  const { client: other } = await actor();
  const denied = await other.functions.invoke("update-wallet-transfer", { body: update });
  assert.equal(denied.error?.context?.status, 403);
  assert.equal((await denied.error.context.json()).code, "UNAUTHORIZED");
  assert.deepEqual(await transfers(), [{
    id: saved.id, amount_cents: 2500, currency: "EUR",
    from_account_id: from.id, to_account_id: to.id, time: "09:15:00",
  }]);
  assert.deepEqual(await balances(), [2500, 2700]);
  const editedFeed = await feed(owner, { p_include_transfers: true });
  assert.equal(editedFeed.items.length, 2);
  assert(editedFeed.items.every((row) =>
    Math.abs(row.amount_cents) === 2500 && row.analytics_spending_multiplier === 0 &&
    row.analytics_counts_toward_income === false));

  for (let attempt = 0; attempt < 2; attempt++) {
    const deleted = await invoke(owner.client, "delete-wallet-transfer", { transferId: saved.id });
    assert.equal(deleted.data.id, saved.id);
  }
  assert.deepEqual(await transfers(), []);
  assert.deepEqual((await feed(owner, { p_include_transfers: true })).items, []);
  assert.deepEqual(await balances(), [5000, 200]);
});

test("regression: two overlapping transfer edits cannot both replace the same baseline", { timeout: 120_000 }, async () => {
  const owner = await actor();
  const from = (await invoke(owner.client, "save-wallet", {
    name: "Concurrent source", currency: "EUR", openingBalanceCents: 5000,
  })).data;
  const to = (await invoke(owner.client, "save-wallet", {
    name: "Concurrent destination", currency: "EUR", openingBalanceCents: 200,
  })).data;
  const original = {
    fromAccountId: from.id, toAccountId: to.id, amountCents: 1000,
    currency: "EUR", date, time: "09:15:00", clientRecordId: randomUUID(),
  };
  const { data: saved } = await invoke(owner.client, "create-wallet-transfer", original);
  const secondDevice = client();
  unwrap(await secondDevice.auth.signInWithPassword({
    email: owner.email, password: owner.password,
  }));

  const edit = { ...original, transferId: saved.id, baseline: { amount_cents: 1000 } };
  const replies = await overlapWrites(
    "select id from public.account_transfers where id = :'fixture_id' for update;",
    saved.id,
    [
      () => invoke(owner.client, "update-wallet-transfer", { ...edit, amountCents: 2100 }),
      () => invoke(secondDevice, "update-wallet-transfer", { ...edit, amountCents: 3200 }),
    ],
  );
  const applied = replies.filter((reply) => reply.applied !== false);
  assert.equal(applied.length, 1, "only one incompatible write may apply");
  const [winner] = applied;
  const rejected = replies.find((reply) => reply.applied === false);
  assert.deepEqual(rejected.conflicts, ["amount_cents"]);
  assert.equal(rejected.data.amount_cents, winner.data.amount_cents);

  const row = unwrap(await owner.client.from("account_transfers")
    .select("id,amount_cents,created_by_user_id,currency").eq("id", saved.id).single());
  const amount = winner.data.amount_cents;
  assert.deepEqual(row, {
    id: saved.id, amount_cents: amount, created_by_user_id: owner.id, currency: "EUR",
  });
  assert.deepEqual(await Promise.all([
    walletBalance(owner.client, from.id), walletBalance(owner.client, to.id),
  ]), [5000 - amount, 200 + amount]);
  const { items } = await feed(owner, { p_include_transfers: true });
  assert.deepEqual(items.map((item) => Math.abs(item.amount_cents)), [amount, amount]);
  assert(items.every((item) =>
    item.analytics_spending_multiplier === 0 && item.analytics_counts_toward_income === false));
});

test("regression: overlapping single-expense edits preserve the first committed amount", { timeout: 120_000 }, async () => {
  const owner = await actor();
  const secondDevice = client();
  unwrap(await secondDevice.auth.signInWithPassword({
    email: owner.email, password: owner.password,
  }));
  const wallet = (await invoke(owner.client, "save-wallet", {
    name: "Single expense contention wallet", currency: "EUR", openingBalanceCents: 6000,
  })).data;
  const { data: expense } = await invoke(owner.client, "save-expense", {
    ...manualEntry, idempotencyKey: randomUUID(), accountId: wallet.id,
  });
  const edit = {
    expenseId: expense.id, baseline: { amount_cents: 1234, currency: "EUR" },
  };
  const replies = await overlapWrites(
    "select id from public.expenses where id = :'fixture_id' for update;",
    expense.id,
    [
      () => invoke(owner.client, "update-expense", { ...edit, updates: { amount_cents: 1700 } }),
      () => invoke(secondDevice, "update-expense", { ...edit, updates: { amount_cents: 2800 } }),
    ],
  );
  const applied = replies.filter(({ applied }) => applied !== false);
  assert.equal(applied.length, 1, "only one incompatible expense edit may apply");
  const amount = applied[0].data.amount_cents;
  const rejected = replies.find(({ applied }) => applied === false);
  assert.deepEqual(rejected.conflicts, ["amount_cents"]);
  assert.equal(rejected.data.amount_cents, amount);
  assert.equal((await stored(owner.client, expense.id))[0].amount_cents, amount);
  assert.equal((await feed(owner)).items[0].amount_cents, amount);
  assert.equal(await walletBalance(owner.client, wallet.id), 6000 - amount);

  const { raw_text: originalNote } = unwrap(await owner.client.from("expenses")
    .select("raw_text").eq("id", expense.id).single());
  const nextAmount = amount + 300;
  const note = "Edited while another device adjusts the amount";
  const disjoint = await overlapWrites(
    "select id from public.expenses where id = :'fixture_id' for update;",
    expense.id,
    [
      () => invoke(owner.client, "update-expense", {
        expenseId: expense.id, baseline: { amount_cents: amount, currency: "EUR" },
        updates: { amount_cents: nextAmount },
      }),
      () => invoke(secondDevice, "update-expense", {
        expenseId: expense.id, baseline: { raw_text: originalNote },
        updates: { raw_text: note },
      }),
    ],
  );
  assert(disjoint.every(({ applied, conflicts }) => applied !== false && !conflicts));
  assert.deepEqual(unwrap(await owner.client.from("expenses")
    .select("amount_cents,raw_text").eq("id", expense.id).single()), {
    amount_cents: nextAmount, raw_text: note,
  });
  assert.equal(await walletBalance(owner.client, wallet.id), 6000 - nextAmount);
});

test("regression: overlapping batch edits compare the baseline after locking the expense", { timeout: 120_000 }, async () => {
  const owner = await actor();
  const wallet = (await invoke(owner.client, "save-wallet", {
    name: "Batch contention wallet", currency: "EUR", openingBalanceCents: 6000,
  })).data;
  const { data: expense } = await invoke(owner.client, "save-expense", {
    ...manualEntry, idempotencyKey: randomUUID(), accountId: wallet.id,
  });
  const request = {
    transactionIds: [expense.id], currencies: ["EUR"],
    baselinesById: { [expense.id]: { amount_cents: 1234, currency: "EUR" } },
  };
  const [first, second] = await overlapWrites(
    "select id from public.expenses where id = :'fixture_id' for update;",
    expense.id,
    [1700, 2800].map((amount) => () => invoke(owner.client, "update-transactions-batch", {
      ...request, updates: { amount_cents: amount },
    })),
  );
  const choices = [[first, 1700], [second, 2800]];
  const [winner] = choices.filter(([reply]) => !reply.conflictsById?.[expense.id]);
  const conflicts = choices.filter(([reply]) => reply.conflictsById?.[expense.id]);
  assert.equal(conflicts.length, 1);
  assert(winner);
  const amount = winner[1];
  assert.deepEqual(conflicts[0][0].conflictsById[expense.id], ["amount_cents"]);
  assert.equal(winner[0].data[0].amount_cents, amount);
  assert.equal((await stored(owner.client, expense.id))[0].amount_cents, amount);
  assert.equal((await feed(owner)).items[0].amount_cents, amount);
  assert.equal(await walletBalance(owner.client, wallet.id), 6000 - amount);
});

test("regression: Mobile delta recovery keeps an earlier write committed after a later edit", { timeout: 120_000 }, async () => {
  const owner = await actor();
  const [early, late] = await Promise.all([10, 20].map(async (amount) =>
    (await invoke(owner.client, "save-expense", {
      ...manualEntry, amount, idempotencyKey: randomUUID(),
    })).data));
  const pull = async (device, cursor = 0) => unwrap(await device.rpc("mobile_sync_pull_v1", {
    p_user_id: owner.id, p_cursor: cursor, p_verify: true,
  }));
  const signInDevice = async () => {
    const device = client();
    unwrap(await device.auth.signInWithPassword({ email: owner.email, password: owner.password }));
    return device;
  };
  const device = await signInDevice();
  const initial = await pull(device);
  const held = new Map(initial.transactions.map(({ id, amount_cents }) => [id, amount_cents]));
  assert.equal(held.get(early.id), 1000);
  assert.equal(held.get(late.id), 2000);
  const apply = ({ transactions }) => {
    for (const { id, amount_cents } of transactions) held.set(id, amount_cents);
  };

  const savedCursor = await withOpenFixtureTransaction(
    "update public.expenses set amount_cents = 1101 where id = :'fixture_id' returning id;",
    early.id,
    async (finish) => {
      const edited = await invoke(owner.client, "update-expense", {
        expenseId: late.id, updates: { amount_cents: 2202 },
        baseline: { amount_cents: 2000, currency: "EUR" },
      });
      assert.equal(edited.data.amount_cents, 2202);
      const interim = await pull(device, initial.horizon);
      apply(interim);
      assert.equal(held.get(early.id), 1000);
      assert.equal(held.get(late.id), 2202);
      await finish("commit");
      return interim.horizon;
    },
  );

  const restarted = await signInDevice();
  const recovered = await pull(restarted, savedCursor);
  assert(recovered.transactions.some(({ id, amount_cents }) =>
    id === early.id && amount_cents === 1101));
  apply(recovered);
  await withOpenFixtureTransaction(
    "update public.expenses set amount_cents = 9999 where id = :'fixture_id' returning id;",
    early.id,
    async (finish) => {
      const interim = await pull(restarted, recovered.horizon);
      assert(!interim.transactions.some(({ amount_cents }) => amount_cents === 9999));
      await finish("rollback");
      apply(await pull(restarted, interim.horizon));
    },
  );
  assert.deepEqual(held, new Map([[early.id, 1101], [late.id, 2202]]));
  assert.deepEqual(held, new Map((await feed(owner)).items
    .map(({ id, amount_cents }) => [id, amount_cents])));
});

test("regression: competing Shared Space settlements cannot pay the same split twice", { timeout: 120_000 }, async () => {
  const owner = await actor();
  const member = await actor();
  const settlementDate = new Date().toISOString().slice(0, 10);
  const household = unwrap(await owner.client.from("households").insert({
    name: "Synthetic settlement Space", owner_id: owner.id, currency: "EUR",
  }).select("id").single());
  const invite = unwrap(await owner.client.functions.invoke("households-create-invite", {
    body: { household_id: household.id, invited_role: "member" },
  }));
  await invoke(member.client, "households-accept-invite", { token: invite.token });
  const { data: expense } = await invoke(owner.client, "save-expense", {
    ...manualEntry, date: settlementDate, householdId: household.id, idempotencyKey: randomUUID(),
    customSplits: {
      splitType: "amount",
      memberSplits: [{ userId: owner.id, amount: 8 }, { userId: member.id, amount: 4.34 }],
    },
  });
  const scope = {
    p_household_id: household.id, p_member_user_id: owner.id, p_currency: "EUR",
  };
  const readBalance = async () => unwrap(await member.client.rpc("households_get_settlement_calculation_v3", scope));
  const before = await readBalance();
  assert.equal(before.net_cents, 434);
  const [linkedExpense] = before.rows;
  assert.equal(linkedExpense.expense_id, expense.id);
  assert.equal(linkedExpense.total_amount_cents, 1234);
  assert.equal(linkedExpense.remaining_amount_cents, 434);
  assert.equal(linkedExpense.expense_type, "expense");
  assert.equal((await stored(member.client, linkedExpense.expense_id))[0].user_id, owner.id);

  const requests = [randomUUID(), randomUUID()].map((mutationId) => ({
    ...scope, p_mode: "to_member", p_amount_cents: 434,
    p_expected_snapshot_token: before.snapshot_token, p_client_mutation_id: mutationId,
  }));
  const settle = async (request) => unwrap(await member.client.rpc("households_settle_amount_and_notify_v2", request));
  const replies = await overlapWrites(
    "select :'fixture_id' from pg_advisory_xact_lock(hashtextextended('household:' || :'fixture_id', 0));",
    household.id,
    requests.map((request) => () => settle(request)),
  );
  assert.deepEqual(replies.map(({ status }) => status).sort(), ["applied", "snapshot_conflict"]);
  const winnerIndex = replies.findIndex(({ status }) => status === "applied");
  const winner = replies[winnerIndex];
  assert.equal(winner.applied_amount_cents, 434);
  assert.equal(replies[1 - winnerIndex].applied_amount_cents, 0);
  assert.deepEqual(await settle(requests[winnerIndex]), { ...winner, replayed: true });

  assert.equal((await readBalance()).net_cents, 0);
  assert.deepEqual(unwrap(await member.client.from("household_settlement_events")
    .select("id,amount_cents,currency,payer_user_id,participant_user_id").eq("household_id", household.id)), [{
    id: winner.settlement_event_id, amount_cents: 434, currency: "EUR",
    // The ledger uses the split's payer and participant, not the bank
    // payment direction: the participant repays the original expense payer.
    payer_user_id: owner.id, participant_user_id: member.id,
  }]);
  const allocations = (viewer) => viewer.from("household_settlement_event_allocations_v2")
    .select("expense_id,split_line_id,allocated_amount_cents,currency")
    .eq("settlement_event_id", winner.settlement_event_id);
  const expectedAllocation = [{
    expense_id: expense.id, split_line_id: linkedExpense.split_line_id,
    allocated_amount_cents: 434, currency: "EUR",
  }];
  assert.deepEqual(unwrap(await allocations(member.client)), expectedAllocation);
  assert.deepEqual(unwrap(await allocations(owner.client)), expectedAllocation);
  assert.deepEqual((await feed(owner, {
    p_household_id: household.id, p_start_date: settlementDate, p_end_date: settlementDate,
  })).items
    .map(({ id, amount_cents }) => [id, amount_cents]), [[expense.id, 1234]]);
  const outsider = await actor();
  const refused = await outsider.client.rpc("households_settle_amount_and_notify_v2", requests[winnerIndex]);
  assert.equal(refused.error?.message, "households_settle_amount_and_notify: actor not member of household");
  assert.deepEqual(unwrap(await outsider.client.from("household_settlement_events")
    .select("id").eq("household_id", household.id)), []);
  assert.deepEqual(unwrap(await allocations(outsider.client)), []);
  assert.deepEqual(await stored(outsider.client, expense.id), []);
});

test("regression: recurring confirm, undo and skip keep projections and wallet effects consistent", { timeout: 240_000 }, async () => {
  const owner = await actor();
  const wallet = (await invoke(owner.client, "save-wallet", {
    name: "Synthetic recurring wallet", currency: "EUR", openingBalanceCents: 5000,
  })).data;
  const template = (await invoke(owner.client, "save-expense", {
    ...manualEntry,
    idempotencyKey: randomUUID(),
    accountId: wallet.id,
    isRecurring: true,
    recurrence_rule: { frequency: "monthly", interval: 1, anchor_date: date },
  })).data;
  assert.equal(template.is_recurring, true);
  assert.equal(await walletBalance(owner.client, wallet.id), 5000);
  const rowsArgs = {
    p_user_id: owner.id, p_scope: "personal", p_household_id: null,
    p_range_start: date, p_range_end: "2026-10-05",
    p_currencies: ["EUR"], p_include_projected: true,
  };
  const pocketRows = async () => unwrap(await owner.client.rpc("pocket_period_rows_v1", rowsArgs));
  const initial = await pocketRows();
  assert.deepEqual(initial.map(({ recurring_id, is_projected, amount_cents }) =>
    [recurring_id, is_projected, amount_cents]), [[template.id, true, 1234]]);
  assert.equal(typeof initial[0].privacy_scope, "string");
  const request = {
    recurringId: template.id, scheduledOccurrenceDate: date, paidDate: date,
    amount: 12.34, accountId: wallet.id, clientRecordId: randomUUID(), idempotencyKey: randomUUID(),
  };
  const confirmations = await Promise.all([
    invoke(owner.client, "confirm-recurring-occurrence", request),
    invoke(owner.client, "confirm-recurring-occurrence", request),
  ]);
  const transactionIds = confirmations.map(({ data }) => data.transaction.id);
  assert.deepEqual(transactionIds, [request.clientRecordId, request.clientRecordId]);
  assert.equal(confirmations.filter(({ data }) => data.duplicate === true).length, 1);
  const occurrences = unwrap(await owner.client.from("recurring_occurrences")
    .select("status,actual_transaction_id,amount_cents,currency")
    .eq("recurring_id", template.id).eq("scheduled_occurrence_date", date));
  assert.deepEqual(occurrences, [{
    status: "confirmed", actual_transaction_id: request.clientRecordId,
    amount_cents: 1234, currency: "EUR",
  }]);
  const actuals = unwrap(await owner.client.from("expenses").select(expenseFields)
    .eq("parent_recurring_id", template.id));
  assert.equal(actuals.length, 1);
  assert.equal(actuals[0].id, request.clientRecordId);
  assert.equal(actuals[0].account_id, wallet.id);
  assert.deepEqual((await feed(owner)).items.map(({ id }) => id), [request.clientRecordId]);
  assert.equal(await walletBalance(owner.client, wallet.id), 3766);

  const occurrence = { recurringId: template.id, scheduledOccurrenceDate: date };
  const other = await actor();
  const denied = await other.client.functions.invoke("unconfirm-recurring-occurrence", { body: occurrence });
  assert.equal(denied.error?.context?.status, 403);
  assert.equal((await denied.error.context.json()).code, "OCCURRENCE_UNAUTHORIZED");
  assert.equal((await other.client.rpc("pocket_period_rows_v1", rowsArgs)).error?.code, "42501");
  const blockedSkip = await owner.client.functions.invoke("skip-recurring-occurrence", { body: occurrence });
  assert.equal(blockedSkip.error?.context?.status, 400);
  assert.equal((await blockedSkip.error.context.json()).code, "OCCURRENCE_CONFLICT");
  assert.equal(await walletBalance(owner.client, wallet.id), 3766);

  const undone = await invoke(owner.client, "unconfirm-recurring-occurrence", occurrence);
  assert.equal(undone.data.occurrence.status, "pending");
  assert.equal(undone.data.occurrence.actual_transaction_id, null);
  assert.equal(undone.data.restored_projection, true);
  assert.deepEqual((await feed(owner)).items, []);
  assert.equal(await walletBalance(owner.client, wallet.id), 5000);
  assert.deepEqual((await pocketRows()).map(({ row_id }) => row_id), [initial[0].row_id]);

  const skips = await Promise.all([
    invoke(owner.client, "skip-recurring-occurrence", occurrence),
    invoke(owner.client, "skip-recurring-occurrence", occurrence),
  ]);
  assert(skips.every(({ data }) => data.skipped === true));
  assert.deepEqual(unwrap(await owner.client.from("recurring_occurrences")
    .select("status,actual_transaction_id").eq("recurring_id", template.id)
    .eq("scheduled_occurrence_date", date)), [{ status: "skipped", actual_transaction_id: null }]);
  assert.deepEqual(await pocketRows(), []);
  assert.equal(await walletBalance(owner.client, wallet.id), 5000);
});
