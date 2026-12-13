// Service-role reads of a Shared Space must follow the expenses row policy:
// another member's transaction is visible only when its privacy_scope is
// 'full'; the caller's own transactions always are
// (20260716230000_plaid_analytics_classification.sql, shared/transaction-privacy.ts).
// list-income let other members' 'balances_only' rows through, siri-assistant
// let 'private' and unset-scope rows through, and list-expenses applied no rule
// at all. These run the real handlers against a scripted database that applies
// the PostgREST filters each handler sends to seeded rows.
import assert from "node:assert/strict";
import { test } from "node:test";
import { loadModule, scriptedSupabase } from "./verify-harness.mjs";

const CALLER = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const SPACE = "55555555-5555-4555-8555-555555555555";
const env = {
  SUPABASE_URL: "https://example.invalid",
  SUPABASE_SERVICE_ROLE_KEY: "test-key",
  SUPABASE_ANON_KEY: "anon-key",
  INTERNAL_SERVICE_SECRET: "test-internal-key",
};
const signedIn = { Authorization: "Bearer user-token" };

// One row per owner and privacy scope, all in the Space.
const owners = [
  { key: "own-private", user_id: CALLER, privacy_scope: "private", amount_cents: 1_000 },
  { key: "other-full", user_id: OTHER, privacy_scope: "full", amount_cents: 2_000 },
  { key: "other-private", user_id: OTHER, privacy_scope: "private", amount_cents: 4_000 },
  { key: "other-balances-only", user_id: OTHER, privacy_scope: "balances_only", amount_cents: 8_000 },
  { key: "other-unset", user_id: OTHER, privacy_scope: null, amount_cents: 16_000 },
];
const VISIBLE = ["other-full", "own-private"];

function seed(type) {
  return owners.map((owner) => ({
    id: owner.key,
    ...owner,
    type,
    household_id: SPACE,
    date: "2026-12-05",
    created_at: "2026-12-05T10:00:00Z",
    currency: "EUR",
    category: "groceries",
    raw_text: `${owner.key} note`,
    deleted_at: null,
    is_recurring: false,
    split_group_id: null,
    analytics_is_final: true,
    analytics_counts_toward_income: type === "income",
    analytics_spending_multiplier: type === "income" ? 0 : 1,
    provider: null,
  }));
}

// ── A PostgREST filter evaluator for the operators these handlers use ──────

function splitTopLevel(text) {
  const parts = [];
  let depth = 0;
  let current = "";
  for (const character of text) {
    if (character === "(") depth++;
    if (character === ")") depth--;
    if (character === "," && depth === 0) {
      parts.push(current);
      current = "";
    } else current += character;
  }
  if (current) parts.push(current);
  return parts;
}

function compare(actual, operator, expected) {
  switch (operator) {
    case "eq":
      return actual != null && String(actual) === String(expected);
    case "is":
      return expected === null || expected === "null"
        ? actual == null
        : actual === (String(expected) === "true");
    case "in":
      return actual != null && expected.map(String).includes(String(actual));
    case "gte":
      return actual != null && String(actual) >= String(expected);
    case "lte":
      return actual != null && String(actual) <= String(expected);
    default:
      throw new Error(`Unsupported operator ${operator}`);
  }
}

function matches(row, condition) {
  if (condition.startsWith("and(")) {
    return splitTopLevel(condition.slice(4, -1)).every((part) => matches(row, part));
  }
  const [column, operator, ...rest] = condition.split(".");
  const value = rest.join(".");
  return compare(row[column], operator, operator === "in" ? value.slice(1, -1).split(",") : value);
}

function query(rows, filters) {
  let result = rows;
  let range = null;
  for (const [method, ...args] of filters) {
    if (method === "or") {
      result = result.filter((row) => splitTopLevel(args[0]).some((part) => matches(row, part)));
    } else if (method === "not") {
      result = result.filter((row) => !compare(row[args[0]], args[1], args[2]));
    } else if (["eq", "is", "in", "gte", "lte"].includes(method)) {
      result = result.filter((row) => compare(row[args[0]], method, args[1]));
    } else if (method === "range") {
      range = args;
    } else if (method !== "order" && method !== "limit") {
      throw new Error(`Unsupported filter ${method}`);
    }
  }
  return {
    data: range ? result.slice(range[0], range[1] + 1) : result,
    count: result.length,
    error: null,
  };
}

const filtered = (request, column) =>
  request.filters.some(([method, name]) => method === "eq" && name === column);

function database(transactions) {
  return scriptedSupabase((request) => {
    if (request.kind === "auth") return { data: { user: { id: CALLER } }, error: null };
    if (request.kind !== "table") throw new Error(`Unexpected ${request.kind} ${request.name}`);
    switch (request.name) {
      case "expenses":
        return query(transactions, request.filters);
      case "household_members":
        // Membership lists, and siri-assistant's membership check.
        return request.single
          ? { data: { id: "membership" }, error: null }
          : { data: [{ household_id: SPACE }], error: null };
      case "households":
        if (filtered(request, "owner_id")) return { data: [], error: null };
        return request.single
          ? { data: { id: SPACE, name: "Home", owner_id: OTHER, is_portfolio: false }, error: null }
          : { data: [{ id: SPACE, is_portfolio: false }], error: null };
      case "user_contacts":
        return { data: { id: "contact", preferred_currency: "EUR" }, error: null };
      default:
        throw new Error(`Unexpected table ${request.name}`);
    }
  });
}

async function call(entry, transactions, body) {
  const db = database(transactions);
  const fn = await loadModule(entry, {
    env,
    stubs: {
      "https://esm.sh/@supabase/supabase-js@2.39.7": { createClient: db.createClient },
      "shared/edge-error-alert.ts": { reportEdgeFunctionError: async () => {} },
    },
  });
  return fn.send(body, signedIn);
}

test("list-expenses: a Space read shows other members' full rows, never their restricted ones", async () => {
  for (const body of [{ userId: CALLER, householdId: SPACE }, { userId: CALLER, householdOnly: true }]) {
    const result = await call("list-expenses/index.ts", seed("expense"), body);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.deepEqual(result.body.data.map((row) => row.id).sort(), VISIBLE, JSON.stringify(body));
    assert.equal(result.body.meta.total, VISIBLE.length);
  }
});

test("list-income: a Space read shows other members' full income, never their restricted income", async () => {
  const result = await call("list-income/index.ts", seed("income"), {
    userId: CALLER,
    householdId: SPACE,
  });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(result.body.data.map((row) => row.id).sort(), VISIBLE);
  // The summary follows the same rule: 10.00 own + 20.00 shared in full.
  assert.equal(result.body.summary.count, VISIBLE.length);
  assert.equal(result.body.summary.totalIncome, 30);
});

test("siri-assistant: Space spending counts other members' full rows, never their restricted ones", async () => {
  const result = await call("siri-assistant/index.ts", seed("expense"), {
    action: "spend.total",
    householdId: SPACE,
    currency: "EUR",
    startDate: "2026-12-01",
    endDate: "2026-12-31",
    periodLabel: "this month",
  });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  // 10.00 own private + 20.00 shared in full.
  assert.equal(result.body.data.totalCents, 3_000);
  assert.equal(result.body.data.transactionCount, VISIBLE.length);
});
