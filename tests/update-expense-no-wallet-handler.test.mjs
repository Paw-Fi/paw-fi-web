// The wallet of an edited transaction (owner decision OD19): not sent keeps
// it, an explicit null removes it, a wallet sets it. The split writers read a
// null wallet as "keep", so an edit that also changed the split kept the old
// wallet; and the bank sync put its linked wallet back when the choice was not
// recorded. These run the real update-expense handler on a scripted database.
import assert from "node:assert/strict";
import { test } from "node:test";
import { loadModule, scriptedSupabase } from "./verify-harness.mjs";

const USER = "11111111-1111-4111-8111-111111111111";
const OTHER = "33333333-3333-4333-8333-333333333333";
const EXPENSE = "22222222-2222-4222-8222-222222222222";
const SPACE = "44444444-4444-4444-8444-444444444444";
const GROUP = "55555555-5555-4555-8555-555555555555";
const WALLET = "66666666-6666-4666-8666-666666666666";
const NEW_WALLET = "77777777-7777-4777-8777-777777777777";
const DEFAULT = "88888888-8888-4888-8888-888888888888";
const created = "2026-12-01T10:00:00.000Z";

const personal = {
  id: EXPENSE, user_id: USER, household_id: null, contact_id: null, split_group_id: null,
  amount_cents: 4000, currency: "EUR", raw_text: "Insurance", merchant: null, merchant_id: null,
  category: "insurance", date: "2026-12-01", created_at: created, updated_at: created, deleted_at: null,
  type: "expense", source: null, is_recurring: false, recurrence_rule: null, bank_account_id: null,
  account_id: WALLET, provider: null, provider_transaction_id: null, provider_fields: null,
  user_overrides: null, analytics_class: null, classification_source: null, privacy_scope: "full",
};
const shared = { ...personal, household_id: SPACE, split_group_id: GROUP };
const recurring = {
  is_recurring: true, recurrence_rule: { frequency: "monthly", interval: 1, anchor_date: "2026-12-01" },
};
const lines = [USER, OTHER].map((user_id) => ({
  user_id, amount_cents: 2000, percentage: null, shares: null, is_settled: false, created_at: created,
}));

async function edit(stored, updates, body = {}, wallets = [
  { id: NEW_WALLET, user_id: USER, household_id: stored.household_id, currency: "EUR", is_archived: false },
], defaultWallet = DEFAULT, writeError = null) {
  const db = scriptedSupabase((request) => {
    if (request.kind === "auth") return { data: { user: { id: USER } }, error: null };
    if (writeError && (request.name?.startsWith("households_") && request.kind === "rpc" ||
      request.name === "expenses" && request.operation === "update")) return { data: null, error: writeError };
    if (request.name === "expenses") return { data: stored, error: null };
    if (request.name === "expense_split_groups") {
      return { data: { id: GROUP, expense_id: EXPENSE, household_id: SPACE, payer_user_id: USER, split_type: "equal",
        currency: "EUR", total_amount_cents: 4000, description: "Insurance", created_at: created,
        expense_split_lines: lines }, error: null };
    }
    if (request.name === "household_members") {
      const members = [{ id: "m1", user_id: USER, household_id: SPACE, role: "owner" },
        { id: "m2", user_id: OTHER, household_id: SPACE, role: "member" }];
      return { data: request.single ? members[0] : members, error: null };
    }
    if (request.name === "households") return { data: { id: SPACE, is_portfolio: false, owner_id: USER }, error: null };
    if (request.name === "accounts") {
      return { data: wallets.find(({ id }) => JSON.stringify(request).includes(id)) ?? null, error: null };
    }
    if (request.name === "resolve_default_account") return { data: defaultWallet, error: null };
    if (request.name?.startsWith("households_commit_")) return { data: { split_group_id: GROUP }, error: null };
    return { data: request.single ? null : [], error: null };
  });
  const fn = await loadModule("update-expense/index.ts", {
    env: { SUPABASE_URL: "https://example.invalid", SUPABASE_SERVICE_ROLE_KEY: "test-key",
      SUPABASE_ANON_KEY: "anon-key", INTERNAL_SERVICE_SECRET: "test-internal-key" },
    stubs: {
      "https://esm.sh/@supabase/supabase-js@2.39.7": { createClient: db.createClient },
      "shared/edge-error-alert.ts": { reportEdgeFunctionError: async () => {} },
    },
  });
  const reply = await fn.send({ expenseId: EXPENSE, userId: USER, updates, ...body }, { Authorization: "Bearer user-token" });
  const plain = (value) => value && JSON.parse(JSON.stringify(value));
  const rpc = (prefix) => db.requests.filter(({ kind, name }) => kind === "rpc" && name.startsWith(prefix));
  return {
    status: reply.status, body: reply.body,
    commit: rpc("households_commit_")[0], commits: rpc("households_commit_").length,
    write: plain(db.requests.find(({ name, operation }) => name === "expenses" && operation === "update")?.value),
    defaults: rpc("resolve_default_account").length,
  };
}
const argsOf = (request) => request.args ?? request.params ?? request.value;
const walletArgs = ({ commit }) => {
  const args = argsOf(commit);
  return [args.p_target_account_id, args.p_clear_account ?? false];
};

const commitName = { ordinary: "households_commit_expense_split_write_with_patch_v3",
  template: "households_commit_recurring_template_split_v1" };
for (const [kind, stored] of [["ordinary", shared], ["template", { ...shared, ...recurring }]]) {
  test(`${kind} split: with a split change in the same edit, no wallet clears, an omitted one is kept, a named one is set`, async () => {
    const resplit = { splitUpdate: { splitType: "amount",
      memberSplits: [{ userId: USER, amount: 10 }, { userId: OTHER, amount: 30 }] }, reSplitRequested: true };
    for (const [change, body] of [[{ amount_cents: 4400 }, {}], [{ payer_user_id: OTHER }, {}], [{}, resplit]]) {
      const what = JSON.stringify([change, body]);
      for (const none of [{ account_id: null }, { accountId: null }, { accountId: "" }]) {
        const cleared = await edit(stored, { ...change, ...none }, body);
        assert.deepEqual([cleared.status, cleared.commit?.name], [200, commitName[kind]], what + JSON.stringify(cleared.body));
        assert.deepEqual(walletArgs(cleared), [null, true], what);
      }
      const named = await edit(stored, { ...change, account_id: NEW_WALLET }, body);
      assert.deepEqual(walletArgs(named), [NEW_WALLET, false], what);
    }
    const kept = await edit(stored, { amount_cents: 4400 });
    assert.deepEqual(walletArgs(kept), [WALLET, false]);
    assert.equal("p_clear_account" in argsOf(kept.commit), false, "the call is the one released before");
  });

  test(`${kind} split: a currency change takes no wallet when told so, else the default of the new currency`, async () => {
    const cleared = await edit(stored, { currency: "USD", account_id: null });
    assert.deepEqual([walletArgs(cleared), cleared.defaults], [[null, true], 0]);
    const moved = await edit(stored, { currency: "USD" });
    assert.deepEqual([walletArgs(moved), moved.defaults], [[DEFAULT, false], 1]);
  });
}

test("a named wallet is still checked for Space, currency and availability before the split is written", async () => {
  const wallet = { id: NEW_WALLET, user_id: USER, household_id: SPACE, currency: "EUR", is_archived: false };
  for (const wrong of [{ household_id: null }, { currency: "USD" }, { is_archived: true }]) {
    const refused = await edit(shared, { amount_cents: 4400, account_id: NEW_WALLET }, {}, [{ ...wallet, ...wrong }]);
    assert.deepEqual([refused.status, refused.body.code, refused.commits], [400, "VALIDATION_ERROR", 0], JSON.stringify(wrong));
  }
});

for (const type of ["expense", "income"]) {
  test(`${type}: resending the unchanged currency or Space without a wallet keeps the wallet`, async () => {
    for (const account_id of [WALLET, null]) {
      for (const updates of [{ currency: "EUR", raw_text: "x" }, { household_id: null, raw_text: "x" }]) {
        const { status, write, defaults } = await edit({ ...personal, type, account_id }, updates);
        assert.deepEqual([status, "account_id" in write, defaults], [200, false, 0], JSON.stringify([account_id, updates]));
      }
    }
    assert.equal((await edit({ ...personal, type }, { account_id: null })).write.account_id, null);
    const changed = await edit({ ...personal, type }, { currency: "USD" });
    assert.deepEqual([changed.write.account_id, changed.defaults], [DEFAULT, 1]);
    for (const move of [{ currency: "USD" }, { household_id: SPACE }]) {
      const none = await edit({ ...personal, type, account_id: null }, move);
      assert.deepEqual([none.status, none.write?.account_id ?? null, none.defaults], [200, null, 0],
        `an unassigned row stays so: ${JSON.stringify(move)}`);
    }
    const both = await edit({ ...personal, type }, { currency: "USD", account_id: null });
    assert.deepEqual([both.write.account_id, both.defaults], [null, 0]);
  });
}

test("a bank row records \"No wallet\" as the user's choice, also when the import knew no wallet, and later edits keep it", async () => {
  const bank = (providerWallet, overrides = {}) => ({
    ...personal, provider: "plaid", provider_transaction_id: "txn", bank_account_id: "bank",
    provider_fields: { amount_cents: 4000, account_id: providerWallet }, ...overrides,
  });
  const override = async (stored, updates) => {
    const { user_overrides: written } = (await edit(stored, updates)).write;
    return "account_id" in written ? written.account_id : "none";
  };
  for (const providerWallet of [WALLET, null]) {
    assert.equal(await override(bank(providerWallet), { account_id: null }), null);
    const unassigned = bank(providerWallet, { account_id: null, user_overrides: { account_id: null } });
    assert.equal(await override(unassigned, { raw_text: "Later edit" }), null);
    assert.equal(await override(unassigned, { account_id: NEW_WALLET }), NEW_WALLET);
  }
  // A currency change the linked wallet cannot follow, with no default there.
  for (const providerWallet of [WALLET, null]) {
    const { write } = await edit(bank(providerWallet), { currency: "USD" }, {}, [], null);
    assert.deepEqual([write.account_id, write.user_overrides], [null, { currency: "USD", account_id: null }]);
  }
  // "No wallet", then a currency correction: still no wallet.
  assert.equal(await override(bank(WALLET, { account_id: null, user_overrides: { account_id: null } }), { currency: "USD" }), null);
  // A Space's bank row moved to Personal: null is the choice, not a missing one.
  const spaceRow = bank(WALLET, { household_id: SPACE });
  spaceRow.provider_fields = { ...spaceRow.provider_fields, household_id: SPACE };
  assert.equal((await edit(spaceRow, { household_id: null, account_id: null })).write.user_overrides.household_id, null);
  assert.equal("household_id" in (await edit(spaceRow, { raw_text: "x" })).write.user_overrides, false);
  // Never in a wallet (none linked yet): resending null is not a choice, so
  // linking a wallet later still binds the row.
  assert.equal(await override(bank(null, { account_id: null }), { account_id: null, raw_text: "x" }), "none");
});

test("a series the bank sync generated records the chosen wallet, also next to a category icon", async () => {
  const series = { ...personal, ...recurring, user_overrides: { merchant: "Kept" },
    provider_fields: { source: "plaid_recurring_template", bank_account_id: "bank" } };
  assert.deepEqual((await edit(series, { account_id: null })).write.user_overrides, { merchant: "Kept", account_id: null });
  assert.deepEqual((await edit(series, { account_id: null, category: "utilities", category_icon_key: "home" })).write.user_overrides,
    { merchant: "Kept", account_id: null, transaction_category_icon_key: "home" });
  assert.equal("user_overrides" in (await edit(series, { raw_text: "x" })).write, false);
  assert.equal("user_overrides" in (await edit({ ...personal, ...recurring }, { account_id: null })).write, false,
    "an ordinary series has no sync to keep it from");
});

test("an archived wallet keeps the rows it has, also when the edit names it, and takes no others", async () => {
  const archived = (household_id, id = WALLET) => [{ id, user_id: USER, household_id, currency: "EUR", is_archived: true }];
  for (const [stored, change] of [
    [personal, { raw_text: "x" }], [{ ...personal, type: "income" }, { amount_cents: 4400 }],
    [shared, { amount_cents: 4400 }], [{ ...shared, ...recurring }, { amount_cents: 4400 }],
  ]) {
    const kept = await edit(stored, { ...change, account_id: WALLET }, {}, archived(stored.household_id));
    assert.equal(kept.status, 200, JSON.stringify(kept.body));
    if (stored.split_group_id) assert.deepEqual(walletArgs(kept), [WALLET, false]);
    const added = await edit(stored, { ...change, account_id: NEW_WALLET }, {}, archived(stored.household_id, NEW_WALLET));
    assert.deepEqual([added.status, added.body.code, added.body.reason, added.commits, added.write],
      [400, "VALIDATION_ERROR", "WALLET_UNAVAILABLE", 0, undefined]);
  }
  // Naming it does not carry it to another Space or currency.
  const moved = await edit(personal, { currency: "USD", account_id: WALLET }, {}, archived(null));
  assert.deepEqual([moved.status, moved.body.reason], [400, undefined]);
  // Nor does a wallet the row should not have pass because it is named.
  const wrong = await edit(personal, { account_id: WALLET }, {}, [{ ...archived(null)[0], currency: "USD" }]);
  assert.deepEqual([wrong.status, wrong.body.reason, wrong.write], [400, undefined, undefined]);
  // A stranger's archived wallet is not told apart from any other.
  const foreign = await edit(personal, { account_id: NEW_WALLET }, {}, [{ ...archived(null, NEW_WALLET)[0], user_id: OTHER }]);
  assert.deepEqual([foreign.status, foreign.body.reason], [400, undefined]);
});

test("a wallet archived between the check and the write is a final 400, never a 500 the apps retry", async () => {
  for (const [stored, change, message] of [
    [personal, { account_id: NEW_WALLET }, "Expense account is not available"],
    [shared, { amount_cents: 4400, account_id: NEW_WALLET }, "households_commit_expense_split_write_v3: target account is not available"],
    [{ ...shared, ...recurring }, { amount_cents: 4400, account_id: NEW_WALLET }, "Expense account is not available"],
    [shared, { household_id: null, account_id: NEW_WALLET }, "households_remove_expense_split_v3: target account is not available"],
  ]) {
    const wallets = [{ id: NEW_WALLET, user_id: USER, household_id: "household_id" in change ? null : stored.household_id, currency: "EUR", is_archived: false }];
    const refused = await edit(stored, change, {}, wallets, DEFAULT, { code: "P0001", message });
    assert.deepEqual([refused.status, refused.body.code, refused.body.reason], [400, "VALIDATION_ERROR", "WALLET_UNAVAILABLE"], message);
  }
});
