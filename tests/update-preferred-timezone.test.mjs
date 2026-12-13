// update-preferred-timezone accepted only "UTC+hh:mm" offsets and names with a
// slash, so "UTC", which both apps send for a zero offset (the Settings
// option, the device fallback, desktop's Intl list), was refused with 400.
// These run the real handler against a scripted database.
import assert from "node:assert/strict";
import { test } from "node:test";
import { loadModule, scriptedSupabase } from "./verify-harness.mjs";

const USER = "11111111-1111-4111-8111-111111111111";
const CONTACT = "33333333-3333-4333-8333-333333333333";
const env = {
  SUPABASE_URL: "https://example.invalid",
  SUPABASE_SERVICE_ROLE_KEY: "test-key",
  INTERNAL_SERVICE_SECRET: "test-internal-key",
};

async function save(timezone) {
  const db = scriptedSupabase((request) => {
    if (request.kind === "auth") {
      return { data: { user: { id: USER } }, error: null };
    }
    if (request.kind === "table" && request.name === "user_contacts" && request.operation === "select") {
      return { data: [{ id: CONTACT, user_id: USER, preferred_timezone: null }], error: null };
    }
    if (request.kind === "table" && request.name === "user_contacts" && request.operation === "update") {
      return { data: null, error: null };
    }
    throw new Error(`Unexpected request ${request.kind} ${request.operation} ${request.name}`);
  });
  const fn = await loadModule("update-preferred-timezone/index.ts", {
    env,
    stubs: {
      "https://esm.sh/@supabase/supabase-js@2.39.7": { createClient: db.createClient },
      "shared/edge-error-alert.ts": { reportEdgeFunctionError: async () => {} },
    },
  });
  const result = await fn.send({ userId: USER, timezone }, { Authorization: "Bearer user-token" });
  const stored = db.requests
    .filter((request) => request.kind === "table" && request.operation === "update")
    .map((request) => request.value.preferred_timezone);
  return { ...result, stored };
}

test("UTC, as both apps send it, is saved", async () => {
  const result = await save("UTC");
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(result.stored, ["UTC"]);
});

test("other names of UTC are saved as UTC", async () => {
  for (const name of ["GMT", "Etc/UTC", "utc"]) {
    const result = await save(name);
    assert.equal(result.status, 200, `${name}: ${JSON.stringify(result.body)}`);
    assert.deepEqual(result.stored, ["UTC"], name);
  }
});

test("IANA zone names are saved as sent, with or without a slash", async () => {
  for (const name of ["Asia/Singapore", "America/Argentina/Buenos_Aires", "Japan", "Europe/London"]) {
    const result = await save(name);
    assert.equal(result.status, 200, `${name}: ${JSON.stringify(result.body)}`);
    assert.deepEqual(result.stored, [name]);
  }
});

test("UTC offsets keep their existing normalization", async () => {
  for (const [sent, stored] of [["UTC+08:00", "UTC+08:00"], ["UTC-5", "UTC-05:00"]]) {
    const result = await save(sent);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.deepEqual(result.stored, [stored]);
  }
});

test("anything that is not a time zone is still refused", async () => {
  for (const value of ["Mars/Olympus_Mons", "Not a zone", "+08:00", "-05:00", "Asia/", "<script>"]) {
    const result = await save(value);
    assert.equal(result.status, 400, `${value}: ${JSON.stringify(result.body)}`);
    assert.equal(result.body.error, "Invalid timezone");
    assert.deepEqual(result.stored, []);
  }
});
