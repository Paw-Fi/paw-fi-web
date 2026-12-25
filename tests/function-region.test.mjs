import assert from "node:assert/strict";
import test from "node:test";

import { createClient } from "@supabase/supabase-js";

import {
  functionRegionFetch,
  resetFunctionRegionForTests,
} from "../src/lib/function-region.ts";

const FUNCTION = "https://x.supabase.co/functions/v1/create-checkout-session";
const NAMED = `${FUNCTION}?forceFunctionRegion=us-east-2`;

test("the website's function calls run where the database is, other requests are not touched", async () => {
  resetFunctionRegionForTests();
  const sent = [];
  const answer = async (address) => {
    sent.push(String(address));
    return Response.json([]);
  };
  const client = createClient("https://x.supabase.co", "key", {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: (input, init) => functionRegionFetch(answer, input, init) },
  });
  await client.functions.invoke("create-checkout-session", { body: {} });
  await client.from("plans").select();
  await functionRegionFetch(answer, FUNCTION, { method: "POST" });
  assert.deepEqual(sent, [
    NAMED,
    "https://x.supabase.co/rest/v1/plans?select=*",
    NAMED,
  ]);
});

test("after a sign that the region is down the next calls name none for ten minutes, and nothing is sent twice", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000_000 });
  const ok = async () => Response.json({});
  const signs = {
    "Supabase answers for the function": async () =>
      new Response("", { status: 503 }),
    "the browser may not read that answer": async () => {
      throw new TypeError("Failed to fetch");
    },
    "no answer for 30 seconds": async () => {
      t.mock.timers.tick(30_000);
      return Response.json({});
    },
  };
  for (const [sign, answer] of Object.entries(signs)) {
    resetFunctionRegionForTests();
    const sent = [];
    const call = (reply) =>
      functionRegionFetch((address) => {
        sent.push(String(address));
        return reply();
      }, FUNCTION).catch(() => {});
    await call(answer);
    assert.deepEqual(sent, [NAMED], sign);
    await call(ok);
    t.mock.timers.tick(9 * 60_000);
    await call(ok);
    t.mock.timers.tick(2 * 60_000);
    await call(ok);
    assert.deepEqual(sent, [NAMED, FUNCTION, FUNCTION, NAMED], sign);
  }
});

test("a refusal of the function keeps the region", async () => {
  resetFunctionRegionForTests();
  const sent = [];
  for (const status of [400, 401, 403, 404, 409, 422, 429, 500, 200])
    await functionRegionFetch(async (address) => {
      sent.push(String(address));
      return new Response("{}", { status });
    }, FUNCTION);
  assert.deepEqual(new Set(sent), new Set([NAMED]));
});
