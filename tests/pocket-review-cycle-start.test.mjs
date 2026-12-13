// generate-pocket-month-review answered a cycleStart that is not the start of
// one of the user's financial months ("Invalid review cycle anchor", which
// desktop sends for every user whose month starts after day 1) with a generic
// 500, which reads as a server failure and invites a retry. It is a request
// error: 400 with its own code. These run the real handler, with the model
// and the database scripted.
import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod/v3";
import { loadModule, scriptedSupabase } from "./verify-harness.mjs";

const USER = "11111111-1111-4111-8111-111111111111";
const env = {
  SUPABASE_URL: "https://example.invalid",
  SUPABASE_SERVICE_ROLE_KEY: "test-key",
  SUPABASE_ANON_KEY: "anon-key",
};

async function review(cycleStart, financialMonthStartDay) {
  const db = scriptedSupabase((request) => {
    if (request.kind === "auth") return { data: { user: { id: USER } }, error: null };
    if (request.kind === "table" && request.name === "subscriptions") {
      return {
        data: { plan: "plus", status: "active", current_period_end: "2099-01-01T00:00:00Z" },
        error: null,
      };
    }
    if (request.kind === "table" && request.name === "user_contacts") {
      return {
        data: { preferred_language: "en", preferred_timezone: "UTC", financial_month_start_day: financialMonthStartDay },
        error: null,
      };
    }
    // Reads after the cycle check would answer here; none are expected.
    return { data: request.single ? null : [], error: null };
  });
  const fn = await loadModule("generate-pocket-month-review/index.ts", {
    env,
    stubs: {
      "https://esm.sh/@supabase/supabase-js@2.39.7": { createClient: db.createClient },
      "https://deno.land/x/zod@v3.22.4/mod.ts": { z },
    },
  });
  return fn.send({ scope: "personal", currency: "EUR", cycleStart, locale: "en" }, {
    Authorization: "Bearer user-token",
  });
}

test("a cycle start that is not the start of a financial month is a request error", async () => {
  // Financial months start on the 15th; desktop sends the 1st of the month.
  const result = await review("2026-12-01", 15);
  assert.equal(result.status, 400, JSON.stringify(result.body));
  assert.equal(result.body.success, false);
  assert.equal(result.body.code, "POCKET_REVIEW_CYCLE_START_MISMATCH");
});

test("a cycle start on the user's financial month start gets past the check", async () => {
  const result = await review("2026-12-15", 15);
  assert.notEqual(result.body.code, "POCKET_REVIEW_CYCLE_START_MISMATCH", JSON.stringify(result.body));
});
