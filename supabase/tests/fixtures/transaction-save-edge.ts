// Invoked by the native PostgreSQL test. Real Edge handlers and RPCs, local HTTP adapter.
import assert from "node:assert/strict";
const actor = Deno.env.get("FIXTURE_ACTOR")!;
const space = Deno.env.get("FIXTURE_SPACE")!;
const psql = Deno.env.get("FIXTURE_PSQL")!;
const quote = (v: unknown) => "'" + String(v).replaceAll("'", "''") + "'";
async function sql(stmt: string): Promise<string> {
  const child = await new Deno.Command(psql, {
    args: ["-XqAt", "-v", "ON_ERROR_STOP=1", "-c", stmt],
  }).output();
  if (!child.success) throw new Error(new TextDecoder().decode(child.stderr));
  return new TextDecoder().decode(child.stdout).trim();
}

Deno.env.set("SUPABASE_URL", "https://fixture.invalid");
Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "fixture");
let endpoint!: (req: Request) => Promise<Response>;
Object.defineProperty(Deno, "serve", {
  value: (fn: typeof endpoint) => {
    endpoint = fn;
  },
});
await import("../../functions/save-expense/index.ts");
const expense = endpoint;
await import("../../functions/save-income/index.ts");
const income = endpoint;
let rendezvous: (() => Promise<void>) | undefined;
let newCreates = 0;
let learningAttempts = 0;
globalThis.fetch = async (input, init) => {
  const request = new Request(input, init);
  const path = new URL(request.url).pathname;
  if (path === "/auth/v1/user") {
    return Response.json({
      id: actor,
      aud: "authenticated",
      app_metadata: {},
      user_metadata: {},
    });
  }
  if (path.startsWith("/rest/v1/rpc/")) {
    const name = path.split("/").pop();
    if (name === "record_confirmed_merchant_descriptor") {
      learningAttempts++;
      return Response.json({
        code: "P0001",
        message: "simulated unavailable learning",
      }, { status: 400 });
    }
    if (
      name === "lookup_transaction_save_v1" ||
      name === "create_transaction_save_v1"
    ) {
      const args = await request.json();
      const params = [
        quote(args.p_actor),
        quote(args.p_key),
        quote(JSON.stringify(args.p_intent)),
      ];
      if (name === "create_transaction_save_v1") {
        params.push(
          quote(JSON.stringify(args.p_expense)),
          args.p_group ? quote(JSON.stringify(args.p_group)) : "NULL",
          args.p_lines ? quote(JSON.stringify(args.p_lines)) : "NULL",
        );
      }
      // Simulate the same PostgREST session headers the deployed legacy writer sends.
      const headers = JSON.stringify({
        "x-client-info": request.headers.get("x-client-info"),
      });
      const value = JSON.parse(
        await sql(
          "set request.headers=" + quote(headers) + ";select public." + name +
            "(" + params.join(",") + ")",
        ),
      );
      if (value.outcome === "created") newCreates++;
      if (
        name === "lookup_transaction_save_v1" && value.outcome === "missing" &&
        rendezvous
      ) await rendezvous();
      return Response.json(value);
    }
  }
  if (path === "/rest/v1/expenses" && request.method !== "GET") {
    throw new Error("Keyed create bypassed RPC");
  }
  if (path.startsWith("/rest/v1/")) return Response.json([]);
  throw new Error("Unexpected network request");
};
for (
  const [kind, handler] of [["expense", expense], ["income", income]] as const
) {
  const key = "edge-race-" + kind;
  const body = {
    idempotencyKey: key,
    amount: 146,
    category: "shopping",
    currency: "INR",
    date: "2026-11-21",
    clientCreatedAt: "2026-11-24T01:00:00.000Z",
    accountId: null,
    categoryAlreadyResolved: true,
  };
  const post = async (changes: Record<string, unknown> = {}) => {
    const req = new Request("http://localhost/save-" + kind, {
      method: "POST",
      headers: {
        Authorization: "Bearer fixture",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ ...body, ...changes }),
    });
    const res = await handler(req);
    return { status: res.status, body: await res.json() };
  };
  let arrivals = 0;
  const gate = Promise.withResolvers<void>();
  rendezvous = async () => {
    if (++arrivals === 2) gate.resolve();
    await gate.promise;
  };
  const [a, b] = await Promise.all([post(), post()]);
  rendezvous = undefined;
  assert.deepEqual([a.status, b.status], [200, 200]);
  assert.equal(a.body.data.id, b.body.data.id);
  assert.equal(Number(!!a.body.duplicate) + Number(!!b.body.duplicate), 1);
  const legacyClock = { clientCreatedAt: "2026-11-24T01:00:00.000" };
  const withClock = await post(legacyClock);
  const freshClock = await post({
    ...legacyClock,
    idempotencyKey: "invalid-clock-" + kind,
  });
  const merchant = {
    idempotencyKey: "merchant-" + kind,
    merchantId: "20000000-0000-4000-8000-000000000002",
    merchantEvidenceDescriptor: "local fixture",
  };
  const learned = await post(merchant);
  assert.deepEqual([withClock.status, freshClock.status, learned.status], [
    200,
    400,
    200,
  ]);
  assert.equal(withClock.body.data.id, a.body.data.id);
  assert.equal(learned.body.data.merchant_id, merchant.merchantId);
  assert.equal((await post(merchant)).body.data.id, learned.body.data.id);
  const id = quote(a.body.data.id);
  await sql(
    "update expenses set amount_cents=20000,household_id=" + quote(space) +
      " where id=" + id,
  );
  const replay = await post();
  assert.equal(replay.body.data.amount_cents, 20000);
  assert.equal(replay.body.data.household_id, space);
  assert.equal(replay.body.data.id, a.body.data.id);
  await sql(
    "delete from household_members where user_id=" + quote(actor) +
      " and household_id=" + quote(space),
  );
  const denied = await post();
  assert.equal(denied.status, 403);
  assert.equal(denied.body.data, undefined);
  await sql(
    "insert into household_members(user_id,household_id) values (" +
      quote(actor) + "," + quote(space) + ")",
  );
  assert.equal((await post({ amount: 200 })).status, 409);
  await sql("update expenses set deleted_at=now() where id=" + id);
  const deleted = await post();
  assert.equal(deleted.status, 410);
  assert.equal(deleted.body.code, "TRANSACTION_DELETED");
  assert.equal(deleted.body.data, undefined);
  await sql("delete from expenses where id=" + id);
  assert.equal((await post()).status, 410);
}
assert.equal(newCreates, 4);
assert.equal(learningAttempts, 2);
