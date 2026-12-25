import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import test from "node:test";
import ts from "typescript";
import { householdSpendingEffectCents } from "../supabase/functions/shared/household-summary-economics.ts";
import { readWalletLedgerPages } from "../supabase/functions/shared/wallet-ledger-pages.ts";

// The wallet-capture Pocket insight reports every linked Pocket's spending
// as the app's month read shows it. A failed read leaves the Pocket out of
// the push instead of falling back to a category sum.

function extract(path, names) {
  const source = readFileSync(new URL(path, import.meta.url), "utf8");
  const ast = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  const functions = ast.statements.filter((node) =>
    ts.isFunctionDeclaration(node) && names.includes(node.name?.text)
  );
  assert.equal(functions.length, names.length);
  return ts.transpileModule(
    functions.map((node) => node.getText(ast)).join("\n"),
    {
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.CommonJS,
      },
    },
  ).outputText.replaceAll(
    'Object.defineProperty(exports, "__esModule", { value: true });',
    "",
  );
}

const code = extract("../supabase/functions/shared/wallet-pocket-notification.ts", [
  "requireWalletNotificationCents",
  "normalizePocketCategory",
  "resolveWalletBudgetScope",
  "applyWalletScopeFilter",
  "buildWalletPocketInsight",
]);
const helpers = extract("../supabase/functions/shared/budgets-helpers.ts", [
  "normalizeFinancialMonthStartDay",
  "lastDayOfMonthUtc",
  "cycleStartForYearMonthUtc",
  "financialCycleStartForDateUtc",
  "parseFinancialPeriodRangeUtc",
  "resolveFinancialMonthStartDay",
  "resolveFinancialPeriodRangeForUser",
  "loadPocketSpentCents",
  "ensurePocketMonthsForSpace",
]);

const pocket = {
  id: "pocket",
  user_id: "actor",
  household_id: "space",
  budget_id: "budget",
  currency: "EUR",
  name: "Groceries",
  budget_amount_cents: 50000,
  rollover_group_id: "lineage",
};
function expense(id, amount, category = "groceries") {
  return {
    id,
    user_id: "actor",
    household_id: "space",
    currency: "EUR",
    amount_cents: amount,
    category,
    date: "2026-10-17",
    deleted_at: null,
    is_recurring: false,
    privacy_scope: "full",
    analytics_is_final: true,
    analytics_spending_multiplier: 1,
  };
}

function fixture(options = {}) {
  const calls = [];
  const tables = {
    user_contacts: [{ id: 1, user_id: "actor", financial_month_start_day: 1 }],
    budgets: [{
      id: "budget",
      user_id: "actor",
      household_id: "space",
      currency: "EUR",
      period_month: "2026-10-01",
      total_budget_cents: 100000,
    }],
    budget_envelopes: [{ ...pocket, ...options.pocket }],
    envelope_allocations: [],
    envelope_category_links: [{ envelope_id: "pocket", category: "groceries" }],
    expenses: [expense("0001", 25000), expense("0002", 4000)],
    pocket_transaction_assignments: options.assignments ?? [],
  };
  const client = {
    from(table) {
      const filters = [];
      let selected, size = Infinity;
      const query = {
        select(value) {
          selected = value.split(",").map((x) => x.trim());
          return query;
        },
        eq(key, value) {
          filters.push((row) => row[key] === value);
          return query;
        },
        neq(key, value) {
          filters.push((row) => row[key] !== value);
          return query;
        },
        is(key, value) {
          filters.push((row) => (row[key] ?? null) === value);
          return query;
        },
        gte(key, value) {
          filters.push((row) => row[key] >= value);
          return query;
        },
        lt(key, value) {
          filters.push((row) => row[key] < value);
          return query;
        },
        gt(key, value) {
          filters.push((row) => row[key] > value);
          return query;
        },
        in(key, values) {
          filters.push((row) => values.includes(row[key]));
          return query;
        },
        or() {
          filters.push((row) => row.is_recurring !== true);
          return query;
        },
        order() {
          return query;
        },
        limit(value) {
          size = value;
          return query;
        },
        maybeSingle() {
          return execute(true);
        },
        then(resolve, reject) {
          return execute(false).then(resolve, reject);
        },
      };
      function execute(single) {
        calls.push({ table });
        const rows = tables[table]
          .filter((row) => filters.every((filter) => filter(row)))
          .slice(0, size)
          .map((row) =>
            Object.fromEntries(selected.map((key) => [key, row[key]]))
          );
        return Promise.resolve({
          data: single ? rows[0] ?? null : rows,
          error: null,
        });
      }
      return query;
    },
    rpc(name, args) {
      calls.push({ table: name, args });
      if (name === "ensure_pocket_months_for_space_v1") {
        return Promise.resolve({ data: 0, error: null });
      }
      assert.equal(name, "get_pocket_month_for_actor_v1");
      const spent = (options.members ?? []).reduce(
        (sum, member) => sum + (member.contribution_cents ?? 0),
        0,
      );
      return Promise.resolve(
        options.membersError
          ? { data: null, error: new Error("members failed") }
          : { data: { envelopes: [{ id: "pocket", spent_cents: spent }] }, error: null },
      );
    },
  };
  const scope = { exports: {}, householdSpendingEffectCents, readWalletLedgerPages };
  runInNewContext(helpers + "\n" + code, scope);
  const insight = () =>
    scope.buildWalletPocketInsight({
      supabase: client,
      userId: "actor",
      householdId: "space",
      isPortfolio: false,
      category: "groceries",
      currency: "EUR",
      dateYmd: "2026-10-17",
    });
  return { calls, insight };
}

const membersRpc = (calls) =>
  calls.filter((call) => call.table === "get_pocket_month_for_actor_v1");

test("a Pocket without decisions reports its authoritative members", async () => {
  const { calls, insight } = fixture({
    members: [
      { envelope_id: "pocket", contribution_cents: 25000 },
      { envelope_id: "pocket", contribution_cents: 4000 },
    ],
  });
  const result = await insight();
  assert.equal(result.scenario, "linked");
  assert.equal(result.pocket.spentCents, 29000);
  assert.equal(result.pocket.remainingCents, 21000);
  assert.equal(membersRpc(calls).length, 1);
});

test("an all-currency Pocket reports its authoritative members", async () => {
  const { calls, insight } = fixture({
    pocket: { currency_tracking: "all" },
    members: [
      { envelope_id: "pocket", contribution_cents: 25000 },
      { envelope_id: "pocket", contribution_cents: 8537 },
    ],
  });
  const result = await insight();
  assert.equal(result.pocket.spentCents, 33537);
  assert.equal(result.pocket.remainingCents, 16463);
  // Arguments are built inside the VM realm; compare their plain shape.
  assert.deepEqual(JSON.parse(JSON.stringify(membersRpc(calls)[0].args)), {
    p_actor: "actor",
    p_scope: "household",
    p_budget_month: "2026-10-01",
    p_household_id: "space",
    p_currency: "EUR",
  });
  assert.equal(result.monthTotalSpentCents, 29000, "Space total is unchanged");
});

test("a Pocket with an exclusion no longer counts the removed transaction", async () => {
  const { insight } = fixture({
    assignments: [{ expense_id: "0002", pocket_id: "lineage", state: "exclude" }],
    members: [{ envelope_id: "pocket", contribution_cents: 25000 }],
  });
  assert.equal((await insight()).pocket.spentCents, 25000);
});

// A carry-over the user sets replaces the calculated one and the opening, as
// in the month the apps show.
test("a carry-over the user set is part of what remains", async () => {
  const remaining = async (pocket) => {
    const { insight } = fixture({
      pocket: { opening_rollover_cents: 1000, ...pocket },
      members: [{ envelope_id: "pocket", contribution_cents: 29000 }],
    });
    return (await insight()).pocket.remainingCents;
  };
  const carried = (cents) =>
    remaining({ rollover_enabled: true, carry_override_cents: cents });
  assert.equal(await carried(7000), 28000);
  assert.equal(await carried(-5000), 16000);
  assert.equal(await carried(0), 21000);
  // Without rollover there is no carry-over to set.
  assert.equal(
    await remaining({ rollover_enabled: false, carry_override_cents: 7000 }),
    21000,
  );
});

test("a failed month read leaves the Pocket out instead of guessing", async () => {
  const { insight } = fixture({ membersError: true });
  const result = await insight();
  assert.equal(result.scenario, "category_unlinked");
  assert.equal(result.pocket, undefined);
  assert.equal(result.monthTotalSpentCents, 29000, "the month is still reported");
});

test("the Space's plan is continued before its budget is read", async () => {
  const { calls, insight } = fixture({
    members: [{ envelope_id: "pocket", contribution_cents: 29000 }],
  });
  await insight();
  const names = calls.map((call) => call.table);
  const continued = names.indexOf("ensure_pocket_months_for_space_v1");
  assert.ok(continued >= 0 && continued < names.indexOf("budgets"));
  assert.deepEqual(
    JSON.parse(JSON.stringify(calls[continued].args)),
    { p_user_id: "actor", p_space_id: "space" },
  );
});
