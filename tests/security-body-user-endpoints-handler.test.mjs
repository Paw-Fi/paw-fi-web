// Two endpoints that acted for whichever user the body named, with the
// service role: feature-flags-check evaluated flags (rollout bucket, allow
// and deny lists) for any user id, and update_guest_session moved any guest
// chat session, and its guest courses, into any account without a session at
// all. These run the real handlers against a scripted database.
import assert from "node:assert/strict";
import { test } from "node:test";
import { describeTrip, filterValue, loadModule, scriptedSupabase } from "./verify-harness.mjs";

const USER = "11111111-1111-4111-8111-111111111111";
const VICTIM = "99999999-9999-4999-8999-999999999999";
const SESSION = "55555555-5555-4555-8555-555555555555";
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

// ── update_guest_session ────────────────────────────────────────────────────

const guestSession = () =>
  load("update_guest_session/index.ts", {
    supabase: "https://esm.sh/@supabase/supabase-js@2.7.1",
    server: "https://deno.land/std@0.177.0/http/server.ts",
  });
const writes = (db) =>
  db.requests.filter((request) => request.kind === "table" && request.operation === "update")
    .map((request) => ({ table: request.name, value: plain(request.value),
      session: filterValue(request, "id") ?? filterValue(request, "session_id") }));

test("update_guest_session: a request without a session moves nothing", async () => {
  for (const headers of [{}, { Authorization: "Bearer forged" }]) {
    const f = await guestSession();
    const result = await f.send({ sessionId: SESSION, userId: VICTIM }, headers);
    assert.equal(result.status, 401, JSON.stringify(result.body));
    assert.deepEqual(writes(f.db), []);
  }
});

test("update_guest_session: a signed-in user cannot move a guest session into another account", async () => {
  const f = await guestSession();
  const result = await f.send({ sessionId: SESSION, userId: VICTIM }, signedIn);
  assert.equal(result.status, 403, JSON.stringify(result.body));
  assert.deepEqual(writes(f.db), []);
});

test("update_guest_session: the signed-in user claims a guest session for themselves", async () => {
  for (const body of [{ sessionId: SESSION, userId: USER }, { sessionId: SESSION }]) {
    const f = await guestSession();
    const result = await f.send(body, signedIn);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.deepEqual(writes(f.db), [
      { table: "chat_sessions", value: { user_id: USER }, session: SESSION },
      { table: "user_courses", value: { user_id: USER, session_id: null }, session: SESSION },
    ]);
  }
});
