import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import test from "node:test";
import ts from "typescript";
import { householdSpendingEffectCents } from "../supabase/functions/shared/household-summary-economics.ts";
import { readWalletLedgerPages } from "../supabase/functions/shared/wallet-ledger-pages.ts";

// Pockets V2 in the wallet-capture Pocket insight: legacy Pockets keep the
// category sum; Pockets with decisions or all-currency tracking report the
// authoritative server membership.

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
  "loadPocketV2SpentCents",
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
      if (name === "pocket_scope_has_explicit_policies_v1") {
        return Promise.resolve(
          options.policyError
            ? { data: null, error: new Error("policy check failed") }
            : { data: options.hasExplicitPolicies === true, error: null },
        );
      }
      assert.equal(name, "pocket_envelope_members_v1");
      return Promise.resolve(
        options.membersError
          ? { data: null, error: new Error("members failed") }
          : { data: options.members ?? [], error: null },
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
  calls.filter((call) => call.table === "pocket_envelope_members_v1");

test("a legacy Pocket keeps the category sum and never asks for members", async () => {
  const { calls, insight } = fixture();
  const result = await insight();
  assert.equal(result.scenario, "linked");
  assert.equal(result.pocket.spentCents, 29000);
  assert.equal(result.pocket.remainingCents, 21000);
  assert.equal(membersRpc(calls).length, 0);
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
    p_user_id: "actor",
    p_scope: "household",
    p_household_id: "space",
    p_envelope_ids: ["pocket"],
    p_range_start: "2026-10-01",
    p_range_end: "2026-11-01",
    p_include_projected: false,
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

test("a failed member read falls back to the category sum", async () => {
  const { insight } = fixture({
    pocket: { currency_tracking: "all" },
    membersError: true,
  });
  assert.equal((await insight()).pocket.spentCents, 29000);
});

test("a range with an expense saved with a Pocket computes even a legacy Pocket from its members", async () => {
  const { calls, insight } = fixture({
    hasExplicitPolicies: true,
    members: [{ envelope_id: "pocket", contribution_cents: 4000 }],
  });
  const result = await insight();
  assert.equal(result.pocket.spentCents, 4000);
  assert.deepEqual(
    JSON.parse(JSON.stringify(membersRpc(calls)[0].args.p_envelope_ids)),
    ["pocket"],
  );
  const policyCheck = calls.find(
    (call) => call.table === "pocket_scope_has_explicit_policies_v1",
  );
  assert.deepEqual(JSON.parse(JSON.stringify(policyCheck.args)), {
    p_user_id: "actor",
    p_scope: "household",
    p_household_id: "space",
    p_range_start: "2026-10-01",
    p_range_end: "2026-11-01",
  });
});

test("a failed policy check keeps the previous calculation", async () => {
  const { calls, insight } = fixture({ policyError: true });
  const result = await insight();
  assert.equal(result.pocket.spentCents, 29000);
  assert.equal(membersRpc(calls).length, 0);
});
