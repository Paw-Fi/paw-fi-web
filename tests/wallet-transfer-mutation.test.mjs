// create-, update- and delete-wallet-transfer: what the Edge layer sends to
// mutate_wallet_transfer_v2 and how it answers. The database function owns
// authorization, wallet checks, the edit baseline and the atomic write; those
// run against real PostgreSQL in supabase/tests/local/transfers-journeys,
// wallets-journeys and transactions. Here the real handlers run with a
// scripted service client, so every refusal below provably never reaches the
// database.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createScriptedClient, loadHandler, sessionHeaders } from "./security-harness.mjs";

const TOKEN = "session-token";
const USER = "00000000-0000-4000-8000-000000000001";
const TRANSFER = "11111111-1111-4111-8111-111111111111";
const FROM = "22222222-2222-4222-8222-222222222222";
const TO = "33333333-3333-4333-8333-333333333333";
const stored = { id: TRANSFER, amount_cents: 1000 };

async function endpoint(operation, rpc = () => ({ data: { applied: true, data: stored }, error: null })) {
  const client = createScriptedClient({ sessions: { [TOKEN]: USER }, rpc: (_name, args) => rpc(args) });
  const { send } = await loadHandler(`${operation}-wallet-transfer/index.ts`, { client });
  return {
    client,
    send: (body, headers = sessionHeaders(TOKEN)) => send(body, headers),
    payload: () => {
      assert.equal(client.rpcCalls.length, 1);
      assert.equal(client.rpcCalls[0].name, "mutate_wallet_transfer_v2");
      assert.equal(client.rpcCalls[0].args.p_actor_user_id, USER);
      assert.equal(client.rpcCalls[0].args.p_operation, operation);
      // The handler runs in its own realm; compare plain JSON values.
      return JSON.parse(JSON.stringify(client.rpcCalls[0].args.p_payload));
    },
  };
}

const legacy = {
  fromAccountId: FROM, toAccountId: TO, amountCents: 1234.4, currency: "eur", date: "2026-12-15",
};
const crossCurrency = {
  ...legacy, amountCents: 10_000, currency: "EUR", toAmountCents: 10_825, toCurrency: "usd",
  exchangeRate: "1.08250", feeAmountCents: 250, transferContractVersion: 2,
};

test("a version 1 create sends one amount and currency for both wallets", async () => {
  const create = await endpoint("create");
  const reply = await create.send({ ...legacy, note: "  Rent  ", clientRecordId: " key-1 " });
  assert.deepEqual([reply.status, reply.body], [200, { success: true, data: stored }]);
  assert.deepEqual(create.payload(), {
    fromAccountId: FROM, toAccountId: TO, amountCents: "1234", currency: "EUR",
    toAmountCents: "1234", toCurrency: "EUR", exchangeRate: "1", feeAmountCents: "0",
    transferContractVersion: 1, date: "2026-12-15", note: "Rent", time: null, clientRecordId: "key-1",
  });
});

test("a version 2 create sends both principals, the canonical rate and the fee", async () => {
  for (const [rate, canonical] of [["1.08250", "1.0825"], [1.0825, "1.0825"], ["10825e-4", "1.0825"], ["+0.0825E1", "0.825"]]) {
    const create = await endpoint("create");
    const reply = await create.send({ ...crossCurrency, exchangeRate: rate, time: "08:30:00" });
    assert.equal(reply.status, 200, JSON.stringify(reply.body));
    const payload = create.payload();
    assert.deepEqual(
      [payload.amountCents, payload.toAmountCents, payload.toCurrency, payload.exchangeRate, payload.feeAmountCents,
        payload.transferContractVersion, payload.time],
      ["10000", "10825", "USD", canonical, "250", 2, "08:30:00"],
    );
  }
  const noFee = await endpoint("create");
  await noFee.send({ ...crossCurrency, feeAmountCents: undefined });
  assert.equal(noFee.payload().feeAmountCents, "0");
});

test("malformed transfers are refused before the database", async () => {
  for (const [body, error] of [
    [{ ...legacy, toAmountCents: 1234 }, "Send transferContractVersion 2 with received amounts"],
    [{ ...legacy, feeAmountCents: 10 }, "Send transferContractVersion 2 with received amounts"],
    [{ ...crossCurrency, transferContractVersion: 3 }, "Unsupported transferContractVersion"],
    [{ ...crossCurrency, amountCents: 10_000.5 }, "amountCents must be > 0"],
    [{ ...crossCurrency, toAmountCents: 0 }, "toAmountCents must be > 0"],
    [{ ...crossCurrency, toCurrency: "XXX" }, "Invalid toCurrency"],
    [{ ...crossCurrency, exchangeRate: "0" }, "exchangeRate must be > 0"],
    [{ ...crossCurrency, exchangeRate: "1,0825" }, "exchangeRate must be > 0"],
    [{ ...crossCurrency, exchangeRate: "-1.08" }, "exchangeRate must be > 0"],
    [{ ...crossCurrency, exchangeRate: "Infinity" }, "exchangeRate must be > 0"],
    [{ ...crossCurrency, feeAmountCents: -1 }, "feeAmountCents must be >= 0"],
    [{ ...crossCurrency, feeAmountCents: Number.MAX_SAFE_INTEGER }, "amountCents plus feeAmountCents is too large"],
    [{ ...crossCurrency, toCurrency: "EUR", toAmountCents: 10_001, exchangeRate: "1" },
      "A same-currency transfer receives its amount at rate 1"],
    [{ ...crossCurrency, toCurrency: "EUR", toAmountCents: 10_000, exchangeRate: "1.01" },
      "A same-currency transfer receives its amount at rate 1"],
    [{ ...legacy, toAccountId: FROM }, "Invalid account ids"],
    [{ ...legacy, currency: "Euro" }, "Invalid currency"],
    [{ ...legacy, time: "8:30" }, "Invalid time"],
    [{ ...legacy, date: "not a date" }, "Invalid date"],
    [{ ...legacy, clientRecordId: "" }, "clientRecordId must be a non-empty string"],
  ]) {
    const create = await endpoint("create");
    const reply = await create.send(body);
    assert.equal(reply.status, 400, JSON.stringify(body));
    assert.equal(reply.body.error, error, JSON.stringify(body));
    assert.equal(create.client.rpcCalls.length, 0, error);
  }
  const anonymous = await endpoint("create");
  assert.equal((await anonymous.send(legacy, {})).status, 401);
  assert.equal(anonymous.client.rpcCalls.length, 0);
});

test("an edit keeps an omitted time, passes an explicit clear and sends its baseline in stored form", async () => {
  const omitted = await endpoint("update");
  await omitted.send({ ...crossCurrency, transferId: TRANSFER });
  assert.equal(Object.hasOwn(omitted.payload(), "time"), false, "older apps omit time; the stored clock stays");
  const cleared = await endpoint("update");
  await cleared.send({ ...crossCurrency, transferId: TRANSFER, time: null });
  assert.equal(cleared.payload().time, null);

  const withBaseline = await endpoint("update");
  await withBaseline.send({
    ...crossCurrency, transferId: TRANSFER,
    baseline: {
      from_account_id: FROM.toUpperCase(), to_account_id: ` ${TO} `, amount_cents: "10000.0", currency: "eur",
      to_amount_cents: 10_825, to_currency: "usd", exchange_rate: 1.0825, fee_amount_cents: null,
      date: "2026-12-15T00:00:00Z", time: "8:30", note: "  ", unrelated: "ignored",
    },
  });
  assert.deepEqual(withBaseline.payload().baseline, {
    from_account_id: FROM, to_account_id: TO, amount_cents: "10000", currency: "EUR",
    to_amount_cents: "10825", to_currency: "USD", exchange_rate: "1.0825", fee_amount_cents: null,
    date: "2026-12-15", time: "\u0000unreadable", note: null,
  });
});

test("database outcomes map to the replies apps already handle", async () => {
  const conflict = await endpoint("update", () => ({
    data: { applied: false, conflicts: ["to_amount_cents"], data: stored }, error: null,
  }));
  assert.deepEqual((await conflict.send({ ...crossCurrency, transferId: TRANSFER })).body,
    { success: true, applied: false, data: stored, conflicts: ["to_amount_cents"] });

  for (const [error, status, code, message] of [
    [{ message: "CURRENCY_MISMATCH", code: "22023" }, 400, "VALIDATION_ERROR", "Transfer currency must match both wallet currencies"],
    [{ message: "AMOUNT_MISMATCH", code: "22023" }, 400, "VALIDATION_ERROR", "The received amount must equal the amount times the exchange rate"],
    [{ message: "CROSS_SCOPE", code: "22023" }, 400, "VALIDATION_ERROR", "Cross-scope transfers are not allowed"],
    [{ message: "TRANSFER_NOT_FOUND", code: "P0002" }, 404, "NOT_FOUND", "Transfer not found"],
    [{ message: "ACCOUNT_NOT_FOUND", code: "P0002" }, 404, "NOT_FOUND", "Account not found"],
    [{ message: "UNAUTHORIZED", code: "42501" }, 403, "UNAUTHORIZED", "Forbidden"],
    [{ message: "IDEMPOTENCY_CONFLICT", code: "23505" }, 409, "IDEMPOTENCY_CONFLICT", "clientRecordId was already used for a different transfer"],
    [{ message: "TRANSFER_CLIENT_UPDATE_REQUIRED", code: "22023" }, 409, "TRANSFER_CLIENT_UPDATE_REQUIRED", "This transfer has a received amount or fee this app cannot edit"],
    [{ message: "Transfer wallet is not available", code: "23503" }, 404, "NOT_FOUND", "Account not found"],
    [{ message: "connection reset", code: "08006" }, 500, "SERVER_ERROR", "Failed to update transfer"],
  ]) {
    const update = await endpoint("update", () => ({ data: null, error }));
    const reply = await update.send({ ...crossCurrency, transferId: TRANSFER });
    assert.deepEqual([reply.status, reply.body.code, reply.body.error], [status, code, message], error.message);
  }
  const empty = await endpoint("create", () => ({ data: null, error: null }));
  assert.equal((await empty.send(legacy)).status, 500);
});

test("a delete sends only the transfer id", async () => {
  const remove = await endpoint("delete", () => ({ data: { applied: true, data: { id: TRANSFER } }, error: null }));
  const reply = await remove.send({ transferId: TRANSFER, amountCents: 5 });
  assert.deepEqual([reply.status, reply.body], [200, { success: true, data: { id: TRANSFER } }]);
  assert.deepEqual(remove.payload(), { transferId: TRANSFER });
  const invalid = await endpoint("delete");
  assert.equal((await invalid.send({ transferId: "not-a-uuid" })).body.error, "transferId is required");
  assert.equal(invalid.client.rpcCalls.length, 0);
});
