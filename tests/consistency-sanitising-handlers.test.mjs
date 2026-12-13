import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createScriptedClient,
  loadHandler,
  sessionHeaders,
} from "./security-harness.mjs";

// Two endpoints forwarded a category to SQL without the sanitising every
// other path applies. They run here as real handlers; only the database is
// scripted. Neither has a model call, and neither reads the resolver switch.

const USER = "11111111-1111-4111-8111-111111111111";
const TOKEN = "user-token";
const RECURRING = "22222222-2222-4222-8222-222222222222";
const TRANSACTION = "33333333-3333-4333-8333-333333333333";

// What sanitising stores for each input: lower-cased, trimmed, inner
// whitespace collapsed, every script kept as written.
const STORED = [
  ["Groceries", "groceries"],
  ["  Dining   Out \n", "dining out"],
  ["外食", "外食"],
  ["  مطاعم  ", "مطاعم"],
  ["किराना", "किराना"],
  ["อาหาร", "อาหาร"],
  ["Продукты", "продукты"],
];
// Values built inside the handler's realm compare by structure only.
const plain = (value) => JSON.parse(JSON.stringify(value));
const REJECTED = [
  ["a backtick", "food`drink"],
  ["a control character", "food\u0000drink"],
  ["more than 96 characters", "x".repeat(97)],
];

async function override() {
  const client = createScriptedClient({
    sessions: { [TOKEN]: USER },
    rpc: () => ({ data: { id: "occurrence" }, error: null }),
  });
  const { send } = await loadHandler(
    "save-recurring-occurrence-override/index.ts",
    { client },
  );
  return {
    client,
    send: (fields) =>
      send(
        {
          recurringId: RECURRING,
          scheduledOccurrenceDate: "2026-12-01",
          paidDate: "2026-12-02",
          amount: 12.5,
          idempotencyKey: "key-1",
          ...fields,
        },
        sessionHeaders(TOKEN),
      ),
  };
}

for (const [input, stored] of STORED) {
  test(`occurrence override stores the sanitised category for ${JSON.stringify(input)}`, async () => {
    const { client, send } = await override();
    const response = await send({ category: input });
    assert.equal(response.status, 200);
    assert.equal(client.rpcCalls.length, 1);
    assert.equal(
      client.rpcCalls[0].name,
      "save_recurring_occurrence_override_v1",
    );
    assert.equal(client.rpcCalls[0].args.p_category, stored);
  });
}

for (const [label, input] of REJECTED) {
  test(`occurrence override rejects a category with ${label}`, async () => {
    const { client, send } = await override();
    const response = await send({ category: input });
    assert.equal(response.status, 400);
    assert.deepEqual(response.body, {
      success: false,
      code: "VALIDATION_ERROR",
      error: "Invalid occurrence override request",
    });
    assert.equal(client.rpcCalls.length, 0);
  });
}

test("occurrence override without a category still inherits the series category", async () => {
  for (const fields of [{}, { category: "" }, { category: "   " }]) {
    const { client, send } = await override();
    const response = await send(fields);
    assert.equal(response.status, 200);
    assert.equal(client.rpcCalls[0].args.p_category, null);
  }
});

test("occurrence override never classifies: one database call and nothing else", async () => {
  const { client, send } = await override();
  await send({ category: "groceries", merchant: "Any", description: "Any" });
  assert.deepEqual(
    client.rpcCalls.map((call) => call.name),
    ["save_recurring_occurrence_override_v1"],
  );
  // No category, preference, rule or evidence table is read.
  assert.deepEqual(client.queries, []);
  assert.deepEqual(client.invokes, []);
});

async function bulkUpdate() {
  const client = createScriptedClient({
    sessions: { [TOKEN]: USER },
    rpc: () => ({ data: [], error: null }),
  });
  const { send } = await loadHandler("update-transactions-batch/index.ts", {
    client,
  });
  return {
    client,
    send: (updates) =>
      send({ transactionIds: [TRANSACTION], updates }, sessionHeaders(TOKEN)),
  };
}

for (const [input, stored] of STORED) {
  test(`bulk update stores the sanitised category for ${JSON.stringify(input)}`, async () => {
    const { client, send } = await bulkUpdate();
    const response = await send({ category: input, merchant: "Kept As Sent" });
    assert.equal(response.status, 200);
    assert.equal(client.rpcCalls[0].name, "bulk_update_transactions");
    assert.deepEqual(plain(client.rpcCalls[0].args.p_updates), {
      category: stored,
      merchant: "Kept As Sent",
    });
  });
}

for (const [label, input] of [
  ...REJECTED,
  ["no text", "   "],
  ["a non-string value", 42],
  ["a null value", null],
]) {
  test(`bulk update rejects a category with ${label}`, async () => {
    const { client, send } = await bulkUpdate();
    const response = await send({ category: input });
    assert.equal(response.status, 400);
    assert.deepEqual(response.body, { error: "Invalid category" });
    assert.equal(client.rpcCalls.length, 0);
  });
}

test("bulk update without a category forwards the updates unchanged", async () => {
  const { client, send } = await bulkUpdate();
  const updates = {
    merchant: "Blue Bottle",
    merchant_id: "44444444-4444-4444-8444-444444444444",
    merchant_structured_name: "Blue Bottle Coffee",
  };
  const response = await send(updates);
  assert.equal(response.status, 200);
  assert.deepEqual(plain(client.rpcCalls[0].args.p_updates), updates);
});

// Late batch edits: per-row baselines reach the database, and rows that kept
// newer values are named in the reply.
async function bulkUpdateReturning(rows) {
  const client = createScriptedClient({
    sessions: { [TOKEN]: USER },
    rpc: () => ({ data: rows, error: null }),
  });
  const { send } = await loadHandler("update-transactions-batch/index.ts", { client });
  return { client, send: (body) => send({ transactionIds: [TRANSACTION], ...body }, sessionHeaders(TOKEN)) };
}

test("bulk update failures say whether a retry can succeed, without database detail", async () => {
  const cases = [
    [{ code: "P0001", message: "updates contains an unsupported field" }, 400, "updates contains an unsupported field"],
    [{ code: "22P02", message: "invalid input syntax for type uuid: \"x\"" }, 400, null],
    [{ code: "23505", message: "duplicate key value violates unique constraint \"idx\"" }, 409, null],
    [{ code: "42501", message: "permission denied for function bulk_update_transactions" }, 403, null],
    [{ code: "40P01", message: "deadlock detected" }, 503, null],
    [{ code: "57014", message: "canceling statement due to statement timeout" }, 503, null],
    [{ code: "PGRST202", message: "Could not find the function" }, 503, null],
    [{ code: "XX000", message: "internal error at relation \"expenses\"" }, 500, null],
  ];
  for (const [error, status, message] of cases) {
    const client = createScriptedClient({
      sessions: { [TOKEN]: USER },
      rpc: () => ({ data: null, error }),
    });
    const { send } = await loadHandler("update-transactions-batch/index.ts", { client });
    const response = await send({ transactionIds: [TRANSACTION], updates: { category: "groceries" } }, sessionHeaders(TOKEN));
    assert.equal(response.status, status, error.code);
    if (message) assert.equal(response.body.error, message);
    else assert.ok(!JSON.stringify(response.body).includes(error.message), error.code);
  }
});

test("bulk update forwards per-row baselines and names the rows that kept newer values", async () => {
  const { client, send } = await bulkUpdateReturning([
    { id: TRANSACTION, category: "drinks", merchant: "Blue Bottle" },
  ]);
  const baselinesById = { [TRANSACTION]: { category: "snacks", merchant: "Old Name" } };
  const response = await send({ updates: { category: "groceries", merchant: "Blue Bottle" }, baselinesById });
  assert.equal(response.status, 200);
  assert.deepEqual(plain(client.rpcCalls[0].args.p_baselines_by_id), baselinesById);
  assert.deepEqual(response.body.conflictsById, { [TRANSACTION]: ["category"] });
});

test("bulk update without baselines keeps the old call and reply", async () => {
  const { client, send } = await bulkUpdateReturning([{ id: TRANSACTION, category: "drinks" }]);
  const response = await send({ updates: { category: "groceries" } });
  assert.equal(response.status, 200);
  assert.equal(Object.hasOwn(client.rpcCalls[0].args, "p_baselines_by_id"), false);
  assert.equal(response.body.conflictsById, undefined);
});
