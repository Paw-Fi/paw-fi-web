import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizeWalletTransferTime } from "../shared/wallet-transfer-time.ts";
import { createScriptedClient, loadHandler, sessionHeaders } from "../../../tests/security-harness.mjs";

test("transfer time preserves unknown, midnight and entered wall time", () => {
  for (const value of [null, "00:00:00", "09:30:00", "23:59:59"]) {
    assert.equal(normalizeWalletTransferTime(value), value);
  }
  assert.equal(normalizeWalletTransferTime(undefined), null);
});

test("transfer time rejects invalid or non-canonical API values", () => {
  for (const value of ["24:00:00", "09:60:00", "09:30:60", "9:30", "09:30:00Z", "", 930]) {
    assert.equal(normalizeWalletTransferTime(value), undefined);
  }
});

// The handlers below run for real (handler, shared/wallet-transfer-mutation.ts,
// auth, currency and date modules) with a scripted service client, via
// tests/security-harness.mjs. Storing and preserving the clock happens inside
// mutate_wallet_transfer_v2; these tests check what reaches it and what never
// does. No Deno process, production database or network request is used.
const FROM = "c0000000-0000-4000-8000-000000000001";
const TO = "c0000000-0000-4000-8000-000000000002";
const TRANSFER = "b0000000-0000-4000-8000-000000000001";
const USER = "a0000000-0000-4000-8000-000000000001";
const TOKEN = "session-token";

async function loadEndpoint(endpoint, outcome = (args) => ({
  data: { applied: true, data: { id: TRANSFER, date: args.p_payload.date, time: args.p_payload.time ?? null } },
  error: null,
})) {
  const client = createScriptedClient({ sessions: { [TOKEN]: USER }, rpc: (_name, args) => outcome(args) });
  const { send } = await loadHandler(`${endpoint}/index.ts`, { client });
  return {
    invoke: (body) => send(body, sessionHeaders(TOKEN)),
    // The handler runs in its own realm; compare plain JSON values.
    payloads: () => client.rpcCalls.map(({ args }) => JSON.parse(JSON.stringify(args.p_payload))),
  };
}

const transferBody = {
  fromAccountId: FROM, toAccountId: TO, amountCents: 1000,
  currency: "USD", date: "2026-10-01",
};

test("create handler persists optional time without altering financial date", async () => {
  for (const time of [undefined, null, "00:00:00", "23:45:00"]) {
    const endpoint = await loadEndpoint("create-wallet-transfer");
    const response = await endpoint.invoke({ ...transferBody, time });
    assert.equal(response.status, 200);
    const [payload] = endpoint.payloads();
    // A create always names its clock: omitted means unknown (null).
    assert.equal(Object.hasOwn(payload, "time"), true);
    assert.equal(payload.time, time ?? null);
    assert.equal(payload.date, "2026-10-01");
    assert.equal(response.body.data.date, "2026-10-01");
  }
});

test("update handler preserves old-client time and accepts explicit change or null", async () => {
  // An omitted time is left out of the request, so the database function
  // keeps the stored clock (`if not p_payload ? 'time'`). Live:
  // transactions.local.mjs "same-currency transfer preserves both ledger legs
  // and does not count as spending" (an edit without time keeps "09:15:00").
  const endpoint = await loadEndpoint("update-wallet-transfer");
  const request = { ...transferBody, transferId: TRANSFER };
  for (const body of [request, { ...request, time: "14:45:00" }, { ...request, time: null }]) {
    assert.equal((await endpoint.invoke(body)).status, 200);
  }
  const [omitted, changed, cleared] = endpoint.payloads();
  assert.equal(Object.hasOwn(omitted, "time"), false);
  assert.equal(changed.time, "14:45:00");
  assert.equal(Object.hasOwn(cleared, "time"), true);
  assert.equal(cleared.time, null);
});

test("both handlers reject invalid time before persistence", async () => {
  for (const endpoint of ["create-wallet-transfer", "update-wallet-transfer"]) {
    const loaded = await loadEndpoint(endpoint);
    const response = await loaded.invoke({ ...transferBody, transferId: TRANSFER, time: "24:00:00" });
    assert.equal(response.status, 400);
    assert.equal(response.body.code, "VALIDATION_ERROR");
    assert.deepEqual(loaded.payloads(), [], `${endpoint}: nothing reaches the database`);
  }
});

test("idempotent create compares recorded time as well as date", async () => {
  // The retry key and the clock both reach the database function, which
  // compares the stored transfer, time included
  // (wallet_transfer_baseline_values_v2), and raises IDEMPOTENCY_CONFLICT.
  // Live coverage of the comparison: wallets-journeys.local.mjs "duplicate
  // transfer submissions apply once ..." (a reused key with another amount).
  const stored = { id: TRANSFER, date: "2026-10-01", time: "09:30:00" };
  const endpoint = await loadEndpoint("create-wallet-transfer", (args) =>
    args.p_payload.time === stored.time
      ? { data: { applied: true, data: stored }, error: null }
      : { data: null, error: { message: "IDEMPOTENCY_CONFLICT", code: "23505" } });
  const request = { ...transferBody, clientRecordId: "retry", time: "09:30:00" };
  assert.equal((await endpoint.invoke(request)).status, 200);
  const conflict = await endpoint.invoke({ ...request, time: "14:45:00" });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.code, "IDEMPOTENCY_CONFLICT");
  assert.deepEqual(endpoint.payloads().map(({ clientRecordId, time }) => [clientRecordId, time]),
    [["retry", "09:30:00"], ["retry", "14:45:00"]]);
});
