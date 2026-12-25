// A shared expense that included a deleted account can be edited again
// (release audit M-14). Deleting an account removes that person's split lines,
// so the lines no longer add up to the expense; update-expense then refused
// every change of amount, currency or payer with a server error. The edit now
// divides the amount among those who are left, as when a member leaves.
// Someone who only left the Space keeps their part (20261228160000).
// The whole shipped schema runs in-process, with the real split helper.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import ts from "typescript";
import { asUser, createSpace, createUser, fullSchema, newId } from "./full-schema-postgres.mjs";
import { loadModule, scriptedSupabase } from "./verify-harness.mjs";

const source = await readFile(new URL("../supabase/functions/shared/household-auto-split.ts", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText;
const { buildPreservedHistoricalSplitRecords } = await import(`data:text/javascript;base64,${Buffer.from(compiled).toString("base64")}`);
const rows = async (db, sql, params) => (await db.query(sql, params)).rows;

const commit = (db, actor, expense, group, space, payer, type, total, lines, parent, previous) => db.query(
  "select public.households_commit_expense_split_write_v3($1, $2, $3, $4, $5, $6, 'EUR', $7, 'Dinner', $8, $9, $10)",
  [actor, expense, group, space, payer, type, total, JSON.stringify(lines), JSON.stringify(parent), previous]);

/** A shared expense as the apps' saves write it; `lines` is [[user, cents, percentage | shares]]. */
async function save(db, space, payer, type, lines) {
  const [expense, group] = [newId(), newId()];
  const total = lines.reduce((sum, [, cents]) => sum + cents, 0);
  await db.query(`insert into public.expenses(id, user_id, household_id, date, amount_cents, currency, category, raw_text, type)
    values ($1, $2, $3, '2026-12-01', $4, 'EUR', 'groceries', 'Dinner', 'expense')`, [expense, payer, space, total]);
  await commit(db, payer, expense, group, space, payer, type, total,
    lines.map(([user_id, amount_cents, value]) => ({ user_id, amount_cents,
      percentage: type === "percentage" ? value : null, shares: type === "shares" ? value : null })),
    { household_id: space, currency: "EUR", amount_cents: total, split_group_id: null, account_id: null }, null);
  return { expense, group, total };
}

/** The stored split as update-expense reads it. */
async function stored(db, { group }) {
  const [split] = await rows(db, `select id, expense_id, household_id, payer_user_id, split_type::text, currency, total_amount_cents, description, created_at
    from public.expense_split_groups where id = $1`, [group]);
  const lines = await rows(db, `select user_id, amount_cents, percentage, shares, is_settled, created_at
    from public.expense_split_lines where split_group_id = $1`, [group]);
  return { split: { ...split, total_amount_cents: Number(split.total_amount_cents), created_at: split.created_at.toISOString() },
    lines: lines.map((line) => ({ ...line, amount_cents: Number(line.amount_cents),
      percentage: line.percentage == null ? null : Number(line.percentage), created_at: line.created_at.toISOString() })) };
}

/** An amount edit as update-expense makes it: the helper builds the lines, the split function writes them. */
async function editAmount(db, actor, saved, cents) {
  const { split, lines } = await stored(db, saved);
  const built = buildPreservedHistoricalSplitRecords({ group: split, lines, targetAmountCents: cents,
    targetCurrency: split.currency, targetDescription: split.description });
  if (!built.ok) return built;
  await commit(db, actor, saved.expense, saved.group, split.household_id, built.group.payer_user_id, built.group.split_type,
    cents, built.lines, { household_id: split.household_id, currency: "EUR", amount_cents: split.total_amount_cents,
      split_group_id: saved.group, account_id: null }, saved.group);
  return built;
}

const linesOf = async (db, saved) => Object.fromEntries((await stored(db, saved)).lines.map((line) =>
  [line.user_id, line.percentage ?? line.shares ?? null].concat(line.amount_cents)).map(([user, value, cents]) => [user, value == null ? cents : [cents, value]]));

/** What `user` owes `other` (negative: is owed). */
const owes = async (db, space, user, other) => Number((await asUser(db, user,
  "select net_cents from public.households_get_pairwise_settlement_balances_v2($1, 'EUR') where other_user_id = $2", [space, other]))[0]?.net_cents ?? 0);

async function world(t) {
  const db = await fullSchema(t);
  const [ana, ben, cat] = [await createUser(db), await createUser(db), await createUser(db)];
  const space = await createSpace(db, ana, [ben, cat]);
  const deleteAccount = async (user) => {
    const [{ reply }] = await asUser(db, user, "select public.delete_user_account() reply");
    assert.equal(reply.success, true, reply.message);
  };
  return { db, ana, ben, cat, space, deleteAccount };
}

test("an expense that included a deleted account: an amount edit divides it among those who are left", async (t) => {
  const { db, ana, ben, cat, space, deleteAccount } = await world(t);
  const equal = await save(db, space, ana, "equal", [[ana, 2000], [ben, 2000], [cat, 2000]]);
  const uneven = await save(db, space, ana, "amount", [[ana, 400], [ben, 200], [cat, 200]]);
  const percent = await save(db, space, ana, "percentage", [[ana, 3000, 50], [ben, 1500, 25], [cat, 1500, 25]]);
  const shares = await save(db, space, ana, "shares", [[ana, 400, 2], [ben, 200, 1], [cat, 200, 1]]);
  const onlyCat = await save(db, space, ana, "amount", [[ana, 0], [ben, 0], [cat, 1001]]);
  const untouched = await save(db, space, ben, "equal", [[ana, 300], [ben, 300], [cat, 300]]);
  assert.equal(await owes(db, space, ben, ana), 2000 + 200 + 1500 + 200 - 300);

  await deleteAccount(cat);
  // The cause: the deleted account's lines are gone, the totals are not.
  assert.deepEqual(await linesOf(db, equal), { [ana]: 2000, [ben]: 2000 });
  assert.equal((await stored(db, equal)).split.total_amount_cents, 6000);
  assert.equal(await owes(db, space, ben, ana), 3600, "nothing changes until someone edits");

  for (const [saved, cents, expected] of [
    [equal, 9000, { [ana]: 4500, [ben]: 4500 }],
    [uneven, 800, { [ana]: 533, [ben]: 267 }],
    [percent, 9000, { [ana]: [6000, 66.67], [ben]: [3000, 33.33] }],
    [shares, 1200, { [ana]: [800, 2], [ben]: [400, 1] }],
  ]) {
    const edited = await editAmount(db, ana, saved, cents);
    assert.equal(edited.ok, true, `${edited.code}: ${edited.error}`);
    assert.deepEqual(await linesOf(db, saved), expected);
    const [{ amount_cents: amount }] = await rows(db, "select amount_cents from public.expenses where id = $1", [saved.expense]);
    assert.equal(Number(amount), cents, "the lines add up to the expense");
  }
  // Nobody who is left had a share: equal parts (the odd cent goes to the earlier line).
  assert.equal((await editAmount(db, ana, onlyCat, 1001)).ok, true);
  const parts = await linesOf(db, onlyCat);
  assert.deepEqual(Object.values(parts).sort(), [500, 501]);
  assert.deepEqual(await linesOf(db, untouched), { [ana]: 300, [ben]: 300 }, "an expense nobody edits keeps its lines");
  assert.equal(await owes(db, space, ben, ana), 4500 + 267 + 3000 + 400 + parts[ben] - 300);
  assert.equal(await owes(db, space, ana, ben), -(4500 + 267 + 3000 + 400 + parts[ben] - 300), "both see the same");
});

test("an expense that included someone who left the Space: an amount edit keeps their part and who paid", async (t) => {
  const { db, ana, ben, cat, space } = await world(t);
  const equal = await save(db, space, ana, "equal", [[ana, 3000], [ben, 3000], [cat, 3000]]);
  const percent = await save(db, space, ana, "percentage", [[ana, 3000, 50], [ben, 1500, 25], [cat, 1500, 25]]);
  const shares = await save(db, space, ana, "shares", [[ana, 400, 2], [ben, 200, 1], [cat, 200, 1]]);
  const paidByCat = await save(db, space, cat, "amount", [[ana, 1000], [ben, 2000], [cat, 3000]]);
  await db.query("delete from public.household_members where household_id = $1 and user_id = $2", [space, cat]);

  for (const [saved, cents, payer, expected] of [
    [equal, 12000, ana, { [ana]: 4000, [ben]: 4000, [cat]: 4000 }],
    [percent, 9000, ana, { [ana]: [4500, 50], [ben]: [2250, 25], [cat]: [2250, 25] }],
    [shares, 1200, ana, { [ana]: [600, 2], [ben]: [300, 1], [cat]: [300, 1] }],
    [paidByCat, 12000, cat, { [ana]: 2000, [ben]: 4000, [cat]: 6000 }],
  ]) {
    assert.equal((await editAmount(db, ana, saved, cents)).ok, true);
    assert.deepEqual(await linesOf(db, saved), expected);
    assert.equal((await stored(db, saved)).split.payer_user_id, payer);
  }
});

test("a settled expense that included a deleted account stays locked, and what was paid stays paid", async (t) => {
  const { db, ana, ben, cat, space, deleteAccount } = await world(t);
  const settled = await save(db, space, ana, "equal", [[ana, 2000], [ben, 2000], [cat, 2000]]);
  const [{ calculation }] = await asUser(db, ben, "select public.households_get_settlement_calculation_v3($1, $2, 'EUR') calculation", [space, ana]);
  const [{ reply }] = await asUser(db, ben, "select public.households_settle_amount_and_notify_v2($1, $2, 'both', 2000, 'EUR', $3, $4) reply",
    [space, ana, calculation.snapshot_token, newId()]);
  assert.equal(reply.status, "applied");
  const later = await save(db, space, ana, "equal", [[ana, 100], [ben, 100], [cat, 100]]);
  await deleteAccount(cat);
  assert.equal(await owes(db, space, ben, ana), 100);

  await assert.rejects(editAmount(db, ana, settled, 9000), /settlement_split_group_with_payments_is_immutable/);
  assert.deepEqual(await linesOf(db, settled), { [ana]: 2000, [ben]: 2000 });
  assert.equal((await editAmount(db, ana, later, 400)).ok, true);
  assert.deepEqual(await linesOf(db, later), { [ana]: 200, [ben]: 200 });
  assert.equal(await owes(db, space, ben, ana), 200, "the payment still counts; only the edited expense changed");
});

test("update-expense writes the edit instead of answering with a server error", async () => {
  const [USER, OTHER, EXPENSE, SPACE, GROUP] = ["11111111-1111-4111-8111-111111111111", "33333333-3333-4333-8333-333333333333",
    "22222222-2222-4222-8222-222222222222", "44444444-4444-4444-8444-444444444444", "55555555-5555-4555-8555-555555555555"];
  const created = "2026-12-01T10:00:00.000Z";
  const db = scriptedSupabase((request) => {
    if (request.kind === "auth") return { data: { user: { id: USER } }, error: null };
    if (request.kind === "table" && request.name === "expenses") {
      return { data: { id: EXPENSE, user_id: USER, household_id: SPACE, contact_id: null, split_group_id: GROUP,
        amount_cents: 6000, currency: "EUR", raw_text: "Dinner", merchant: null, merchant_id: null, category: "groceries",
        date: "2026-12-01", created_at: created, updated_at: created, deleted_at: null, type: "expense", source: null,
        is_recurring: false, recurrence_rule: null, bank_account_id: null, account_id: null, provider: null,
        provider_transaction_id: null, provider_fields: null, user_overrides: null, analytics_class: null,
        classification_source: null, privacy_scope: "full" }, error: null };
    }
    if (request.kind === "table" && request.name === "expense_split_groups") {
      // 6000 in three; the third member deleted their account.
      return { data: { id: GROUP, expense_id: EXPENSE, household_id: SPACE, payer_user_id: USER, split_type: "equal",
        currency: "EUR", total_amount_cents: 6000, description: "Dinner", created_at: created,
        expense_split_lines: [USER, OTHER].map((user_id) => ({ user_id, amount_cents: 2000, percentage: null, shares: null,
          is_settled: false, created_at: created })) }, error: null };
    }
    if (request.kind === "table" && request.name === "household_members") {
      const members = [{ user_id: USER, household_id: SPACE, role: "owner" }, { user_id: OTHER, household_id: SPACE, role: "member" }];
      return { data: request.single ? members[0] : members, error: null };
    }
    if (request.kind === "table" && request.name === "households") return { data: { id: SPACE, type: "shared", owner_id: USER }, error: null };
    if (request.kind === "rpc" && request.name.startsWith("households_commit_")) return { data: { split_group_id: GROUP }, error: null };
    return { data: request.single ? null : [], error: null };
  });
  const fn = await loadModule("update-expense/index.ts", {
    env: { SUPABASE_URL: "https://example.invalid", SUPABASE_SERVICE_ROLE_KEY: "test-key", SUPABASE_ANON_KEY: "anon-key",
      INTERNAL_SERVICE_SECRET: "test-internal-key" },
    stubs: { "https://esm.sh/@supabase/supabase-js@2.39.7": { createClient: db.createClient },
      "shared/edge-error-alert.ts": { reportEdgeFunctionError: async () => {} } },
  });
  const reply = await fn.send({ expenseId: EXPENSE, userId: USER, updates: { amount_cents: 9000 } }, { Authorization: "Bearer user-token" });
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  const [commit] = db.requests.filter(({ kind, name }) => kind === "rpc" && name.startsWith("households_commit_"));
  const sent = commit.args ?? commit.params ?? commit.value;
  assert.equal(sent.p_total_amount_cents, 9000);
  // The handler runs in its own module context: compare plain values.
  assert.deepEqual(JSON.parse(JSON.stringify(sent.p_lines)).map((line) => [line.user_id, line.amount_cents]), [[USER, 4500], [OTHER, 4500]]);
});
