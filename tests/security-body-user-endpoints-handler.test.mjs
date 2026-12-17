// An endpoint that acted for whichever user the body named, with the
// service role: feature-flags-check evaluated flags (rollout bucket, allow
// and deny lists) for any user id. These run the real handler against a
// scripted database.
import assert from "node:assert/strict";
import { test } from "node:test";
import { describeTrip, loadModule, scriptedSupabase } from "./verify-harness.mjs";

const USER = "11111111-1111-4111-8111-111111111111";
const VICTIM = "99999999-9999-4999-8999-999999999999";
const env = {
  SUPABASE_URL: "https://example.invalid",
  SUPABASE_SERVICE_ROLE_KEY: "test-key",
  SUPABASE_ANON_KEY: "anon-key",
  INTERNAL_SERVICE_SECRET: "test-internal-key",
};
const plain = (value) => JSON.parse(JSON.stringify(value));

function database() {
  return scriptedSupabase((request) => {
    if (request.kind === "auth")
      return request.token === "user-token"
        ? { data: { user: { id: USER } }, error: null }
        : { data: { user: null }, error: { message: "invalid token" } };
    if (request.kind === "rpc") return { data: true, error: null };
    if (request.name === "feature_flags") return { data: { metadata: null }, error: null };
    return { data: request.single ? null : [], error: null };
  });
}

async function load(entry, specifiers) {
  const db = database();
  let handler = null;
  const stubs = { [specifiers.supabase]: { createClient: db.createClient } };
  stubs[specifiers.server] = { serve: (callback) => { handler = callback; } };
  stubs["shared/edge-error-alert.ts"] = {};
  await loadModule(entry, { stubs, env });
  const send = async (body, headers = {}) => {
    const response = await handler(new Request(`https://example.invalid/${entry}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    }));
    return { status: response.status, body: await response.json() };
  };
  return { send, db };
}

const signedIn = { Authorization: "Bearer user-token" };

// ── feature-flags-check ─────────────────────────────────────────────────────

const featureFlags = () =>
  load("feature-flags-check/index.ts", {
    supabase: "https://esm.sh/@supabase/supabase-js@2",
    server: "https://deno.land/std@0.168.0/http/server.ts",
  });
const flagChecks = (db) =>
  db.requests.filter((request) => describeTrip(request) === "rpc is_feature_enabled")
    .map((request) => plain(request.args));

test("feature-flags-check: a signed-in user cannot read another user's flags", async () => {
  const f = await featureFlags();
  const result = await f.send({ feature_key: "households.enabled", user_id: VICTIM }, signedIn);
  assert.equal(result.status, 403, JSON.stringify(result.body));
  assert.deepEqual(flagChecks(f.db), []);
});

test("feature-flags-check: the signed-in user's flag is evaluated for them", async () => {
  for (const body of [{ feature_key: "households.enabled" },
    { feature_key: "households.enabled", user_id: USER }]) {
    const f = await featureFlags();
    const result = await f.send(body, signedIn);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(result.body.enabled, true);
    assert.deepEqual(flagChecks(f.db), [
      { feature_key: "households.enabled", user_id: USER, check_environment: "production" },
    ]);
  }
});

test("feature-flags-check: no session is still refused", async () => {
  for (const headers of [{}, { Authorization: "Bearer forged" }]) {
    const f = await featureFlags();
    const result = await f.send({ feature_key: "households.enabled", user_id: VICTIM }, headers);
    assert.equal(result.status, 401, JSON.stringify(result.body));
    assert.deepEqual(flagChecks(f.db), []);
  }
});
