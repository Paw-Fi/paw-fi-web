// A6: percentages count as 100 % when they are at most 0.01 away, as the
// database compares them. As floats, 33.33 three times was refused. These run
// the real handlers against a scripted database.
import assert from "node:assert/strict";
import { test } from "node:test";
import { loadModule, scriptedSupabase } from "./verify-harness.mjs";

const EXPENSE = "22222222-2222-4222-8222-222222222222";
const HOME = "44444444-4444-4444-8444-444444444444";
const GROUP = "55555555-5555-4555-8555-555555555555";
const WALLET = "66666666-6666-4666-8666-666666666666";
const member = (index) => `${index + 1}1111111-1111-4111-8111-111111111111`;

const CASES = [
  [[33.33, 33.33, 33.33], true],
  [[33.33, 33.33, 33.34], true],
  [[33.34, 33.34, 33.33], true],
  [[33.335, 33.335, 33.335], true],
  [Array(6).fill(16.6667), true],
  [Array(6).fill(16.67), false],
  [Array(7).fill(14.29), false],
  [[33.3, 33.3, 33.3], false],
  [[33.34, 33.34, 33.3], false],
];

function database(count, expense) {
  const members = Array.from({ length: count }, (_, index) => ({
    id: member(index), user_id: member(index), role: index === 0 ? "owner" : "member",
  }));
  return scriptedSupabase((request) => {
    if (request.kind === "auth") return { data: { user: { id: member(0) } }, error: null };
    if (request.name === "expenses") {
      return {
        data: {
          id: EXPENSE, user_id: member(0), household_id: HOME, contact_id: null, split_group_id: GROUP,
          amount_cents: 10000, currency: "EUR", raw_text: "Dinner", merchant: null, merchant_id: null,
          category: "restaurants", date: "2026-12-01", created_at: "2026-12-01T10:00:00.000Z",
          updated_at: "2026-12-01T10:00:00.000Z", deleted_at: null, type: "expense", source: null,
          is_recurring: false, recurrence_rule: null, bank_account_id: null, account_id: WALLET,
          provider: null, provider_transaction_id: null, provider_fields: null, user_overrides: null,
          analytics_class: null, classification_source: null, privacy_scope: "full", ...expense,
        },
        error: null,
      };
    }
    if (request.name === "expense_split_groups") {
      if (expense.split_group_id === null) return { data: null, error: null };
      return {
        data: {
          id: GROUP, expense_id: EXPENSE, household_id: HOME, payer_user_id: member(0), split_type: "equal",
          currency: "EUR", total_amount_cents: 10000, description: "Dinner",
          created_at: "2026-12-01T10:00:00.000Z",
          expense_split_lines: members.map(({ user_id }) => ({
            user_id, amount_cents: 0, percentage: null, shares: null, is_settled: false,
            created_at: "2026-12-01T10:00:00.000Z",
          })),
        },
        error: null,
      };
    }
    if (request.name === "household_members") {
      return { data: request.single ? members[0] : members, error: null };
    }
    if (request.name === "households") {
      return { data: { id: HOME, type: "shared", owner_id: member(0) }, error: null };
    }
    if (request.kind === "rpc" && request.name.startsWith("households_commit_")) {
      return { data: { split_group_id: GROUP }, error: null };
    }
    return { data: request.single ? null : [], error: null };
  });
}

async function run(entry, count, expense, body) {
  const db = database(count, expense);
  const client = { createClient: db.createClient };
  let served;
  const fn = await loadModule(entry, {
    env: {
      SUPABASE_URL: "https://example.invalid", SUPABASE_SERVICE_ROLE_KEY: "test-key",
      SUPABASE_ANON_KEY: "anon-key", INTERNAL_SERVICE_SECRET: "test-internal-key",
    },
    stubs: {
      "https://esm.sh/@supabase/supabase-js@2.39.7": client,
      "https://esm.sh/@supabase/supabase-js@2": client,
      "https://deno.land/std@0.168.0/http/server.ts": { serve: (handler) => { served = handler; } },
      "shared/edge-error-alert.ts": { reportEdgeFunctionError: async () => {} },
    },
  });
  const response = await (served ?? fn.handler)(new Request("https://example.invalid/function", {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "Content-Type": "application/json", Authorization: "Bearer user-token" },
  }));
  const commits = db.requests.filter((request) => request.kind === "rpc"
    && request.name.startsWith("households_commit_"));
  return { status: response.status, text: await response.text(), commits };
}

function check({ status, text, commits }, accepted, label) {
  assert.equal(status, accepted ? 200 : 400, `${label}: ${status} ${text}`);
  assert.equal(commits.length, accepted ? 1 : 0, label);
  if (!accepted) return;
  const total = commits[0].args.p_lines.reduce((sum, line) => sum + line.amount_cents, 0);
  assert.equal(total, 10000, label);
}

test("changing a split accepts and refuses what the database does", async () => {
  for (const [percentages, accepted] of CASES) {
    const result = await run("update-expense/index.ts", percentages.length, {}, {
      expenseId: EXPENSE, userId: member(0), updates: {}, reSplitRequested: true,
      splitUpdate: {
        splitType: "percentage",
        memberSplits: percentages.map((percentage, index) => ({ userId: member(index), percentage })),
      },
    });
    check(result, accepted, percentages.join(" / "));
  }
});

test("a first split accepts and refuses what the database does", async () => {
  for (const [percentages, accepted] of CASES) {
    const result = await run("households-compute-splits/index.ts", percentages.length, { split_group_id: null }, {
      expense_id: EXPENSE, household_id: HOME, payer_user_id: member(0), split_type: "percentage",
      currency: "EUR", total_amount_cents: 10000,
      splits: percentages.map((percentage, index) => ({ user_id: member(index), percentage })),
    });
    check(result, accepted, percentages.join(" / "));
  }
});
