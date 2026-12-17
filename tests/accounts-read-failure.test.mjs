// A wallet that cannot be read is not a missing wallet (shared/accounts.ts):
// clients undo a queued change on 404 but keep it queued on 500.
import assert from "node:assert/strict";
import test from "node:test";
import { loadModule } from "./verify-harness.mjs";

const accounts = await loadModule("shared/accounts.ts");
const client = (result) => ({
  from: () => ({
    select: () => ({
      eq: () => ({ maybeSingle: async () => result }),
    }),
  }),
});

test("a failed wallet read throws instead of reporting no wallet", async () => {
  await assert.rejects(
    accounts.exports.getAccountOrNull(client({ data: null, error: { code: "57014", message: "timeout" } }), "w1"),
    /Failed to load the wallet/,
  );
});

test("a wallet that does not exist is still null", async () => {
  assert.equal(await accounts.exports.getAccountOrNull(client({ data: null, error: null }), "w1"), null);
  assert.deepEqual(
    await accounts.exports.getAccountOrNull(client({ data: { id: "w1" }, error: null }), "w1"),
    { id: "w1" },
  );
});

const timeout = { code: "57014", message: "timeout" };
const membershipClient = (result) => ({
  from: () => ({
    select: () => ({
      eq: () => ({ eq: () => ({ maybeSingle: async () => result }) }),
    }),
  }),
});

test("a failed membership read throws instead of reading as no access", async () => {
  await assert.rejects(
    accounts.exports.assertScopeAccess(membershipClient({ data: null, error: timeout }), "u1", "h1"),
    /Failed to verify Space membership/,
  );
  assert.equal(await accounts.exports.assertScopeAccess(membershipClient({ data: null, error: null }), "u1", "h1"), false);
  assert.equal(await accounts.exports.assertScopeAccess(membershipClient({ data: { id: "m1" }, error: null }), "u1", "h1"), true);
});

test("a failed wallet scope read throws instead of reading as out of scope", async () => {
  await assert.rejects(
    accounts.exports.assertAccountInScope(client({ data: null, error: timeout }), "w1", { userId: "u1", householdId: null }),
    /Failed to load the wallet/,
  );
  assert.equal(
    await accounts.exports.assertAccountInScope(client({ data: null, error: null }), "w1", { userId: "u1", householdId: null }),
    false,
  );
});

test("a failed default-wallet lookup throws instead of saving unassigned", async () => {
  const rpcClient = (result) => ({ rpc: async () => result });
  await assert.rejects(
    accounts.exports.resolveDefaultAccountId(rpcClient({ data: null, error: timeout }), { userId: "u1", householdId: null }),
    /Failed to resolve the default wallet/,
  );
  assert.equal(
    await accounts.exports.resolveDefaultAccountId(rpcClient({ data: null, error: null }), { userId: "u1", householdId: null }),
    null,
  );
});
