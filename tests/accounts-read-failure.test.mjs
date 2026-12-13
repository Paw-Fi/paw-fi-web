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
