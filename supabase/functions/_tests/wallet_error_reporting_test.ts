import {
  assert,
  assertEquals,
} from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  type EdgeErrorRecord,
  setEdgeErrorTransportForTests,
} from "../shared/edge-error-alert.ts";

// Wallet, transfer and currency-rate failures reach the error digest once and
// correctly classified; queued client writes keep the right retry semantics.

const USER = "00000000-0000-4000-8000-000000000001";
const SPACE = "00000000-0000-4000-8000-000000000002";
const WALLET = "00000000-0000-4000-8000-000000000003";
const OTHER_WALLET = "00000000-0000-4000-8000-000000000004";
const SECRET = "test-only-internal-secret";

type Handler = (req: Request) => Promise<Response>;
type Route = (request: {
  table: string;
  method: string;
  url: URL;
}) => Response | undefined;

const json = (data: unknown, status = 200, headers: HeadersInit = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });

const records: EdgeErrorRecord[] = [];
let route: Route = () => undefined;

async function loadHandlers(names: string[]) {
  const originalServe = Deno.serve;
  const handlers: Record<string, Handler> = {};
  try {
    for (const name of names) {
      Deno.serve = ((callback: Handler) => {
        handlers[name] = callback;
      }) as unknown as typeof Deno.serve;
      await import(new URL(`../${name}/index.ts`, import.meta.url).href);
    }
  } finally {
    Deno.serve = originalServe;
  }
  return handlers;
}

function post(body: Record<string, unknown>) {
  return new Request("https://test.invalid", {
    method: "POST",
    headers: { "X-Moneko-Internal-Key": SECRET },
    body: JSON.stringify({ userId: USER, ...body }),
  });
}

// Background reports settle after the response.
const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

async function withEnvironment(run: () => Promise<void>) {
  const names = [
    "SUPABASE_URL",
    "SUPABASE_SERVICE_ROLE_KEY",
    "INTERNAL_SERVICE_SECRET",
  ];
  const prior = names.map((name) => Deno.env.get(name));
  const originalFetch = globalThis.fetch;
  Deno.env.set("SUPABASE_URL", "https://test.invalid");
  Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "test-only-service-key");
  Deno.env.set("INTERNAL_SERVICE_SECRET", SECRET);
  setEdgeErrorTransportForTests((record) => {
    records.push(record);
    return Promise.resolve();
  });
  globalThis.fetch = (input, init) => {
    const url = new URL(
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input
          : input.url,
    );
    const method =
      init?.method ?? (input instanceof Request ? input.method : "GET");
    const table = url.pathname.split("/").pop() ?? "";
    const response = route({ table, method, url });
    if (!response) {
      throw new Error(`Unexpected request ${method} ${url.pathname}`);
    }
    return Promise.resolve(response);
  };
  try {
    await run();
  } finally {
    setEdgeErrorTransportForTests(null);
    globalThis.fetch = originalFetch;
    names.forEach((name, i) =>
      prior[i] == null ? Deno.env.delete(name) : Deno.env.set(name, prior[i]!),
    );
  }
}

const handlersPromise = loadHandlers([
  "save-wallet",
  "update-wallet",
  "update-wallet-balance",
  "create-wallet-transfer",
  "currency-rates",
]);

const options = { sanitizeOps: false, sanitizeResources: false };

Deno.test({
  ...options,
  name: "save-wallet: a refused wallet whose default restore fails is a critical partial write",
  fn: () =>
    withEnvironment(async () => {
      const handlers = await handlersPromise;
      records.length = 0;
      let accountPatches = 0;
      route = ({ table, method }) => {
        if (table === "subscriptions") {
          return json({ plan: "lifetime", status: "active" });
        }
        if (table === "accounts" && method === "PATCH") {
          accountPatches++;
          // First the handover demotes the old default; then restoring it fails.
          return accountPatches === 1
            ? json([{ id: OTHER_WALLET }])
            : json({ code: "08006", message: "connection lost" }, 503);
        }
        if (table === "accounts" && method === "POST") {
          return json({ code: "23514", message: "check violation" }, 400);
        }
      };
      const response = await handlers["save-wallet"](
        post({ name: "Travel", currency: "EUR", isDefault: true }),
      );
      assertEquals(response.status, 500);
      const restore = records.find(
        (record) => record.code === "WALLET_DEFAULT_RESTORE_FAILED",
      );
      assertEquals(restore?.severity, "critical");
      assertEquals(restore?.persistence, "partial");
      assertEquals(
        records.filter((record) => record.phase === "handled_server_error")
          .length,
        0,
      );
    }),
});

Deno.test({
  ...options,
  name: "save-wallet: the free wallet limit is a counted expected refusal",
  fn: () =>
    withEnvironment(async () => {
      const handlers = await handlersPromise;
      records.length = 0;
      route = ({ table, method }) => {
        if (table === "subscriptions") return json(null);
        if (table === "accounts" && method === "HEAD") {
          return new Response(null, {
            status: 200,
            headers: { "Content-Range": "*/2" },
          });
        }
      };
      const response = await handlers["save-wallet"](
        post({ name: "Third", currency: "EUR" }),
      );
      await settle();
      assertEquals(response.status, 403);
      assertEquals((await response.json()).code, "WALLET_LIMIT_REACHED");
      assertEquals(
        records.map((record) => [record.severity, record.code]),
        [["expected", "WALLET_LIMIT_REACHED"]],
      );
    }),
});

Deno.test({
  ...options,
  name: "update-wallet: a transient database failure is retryable, a refusal stays final",
  fn: () =>
    withEnvironment(async () => {
      const handlers = await handlersPromise;
      let updateFailure = { code: "57014", message: "statement timeout" };
      route = ({ table, method }) => {
        if (table === "accounts" && method === "GET") {
          return json({
            id: WALLET,
            user_id: USER,
            household_id: null,
            currency: "EUR",
            opening_balance_cents: 0,
            is_default: false,
            is_archived: false,
            linked_bank_account_id: null,
          });
        }
        if (table === "accounts" && method === "PATCH") {
          return json(updateFailure, 500);
        }
      };

      records.length = 0;
      const transient = await handlers["update-wallet"](
        post({ accountId: WALLET, name: "Renamed" }),
      );
      assertEquals(transient.status, 500);
      assertEquals(
        records.map((record) => [record.severity, record.code]),
        [["error", "WALLET_UPDATE_FAILED"]],
      );

      records.length = 0;
      updateFailure = { code: "23514", message: "check violation" };
      const refused = await handlers["update-wallet"](
        post({ accountId: WALLET, name: "Renamed" }),
      );
      await settle();
      assertEquals(refused.status, 400);
      assertEquals(
        records.map((record) => [record.severity, record.code]),
        [["expected", "WALLET_UPDATE_REFUSED"]],
      );
    }),
});

Deno.test({
  ...options,
  name: "update-wallet-balance: a failed membership read answers 500, never a final 403",
  fn: () =>
    withEnvironment(async () => {
      const handlers = await handlersPromise;
      records.length = 0;
      route = ({ table }) => {
        if (table === "accounts") {
          return json({
            id: WALLET,
            user_id: USER,
            household_id: SPACE,
            currency: "EUR",
            opening_balance_cents: 0,
            is_archived: false,
            linked_bank_account_id: null,
          });
        }
        if (table === "household_members") {
          return json({ code: "08006", message: "connection lost" }, 503);
        }
      };
      const response = await handlers["update-wallet-balance"](
        post({ accountId: WALLET, targetBalanceCents: 1000 }),
      );
      assertEquals(response.status, 500);
      assertEquals(
        records.map((record) => record.code),
        ["WALLET_BALANCE_UNHANDLED"],
      );
    }),
});

Deno.test({
  ...options,
  name: "create-wallet-transfer: TRANSFER_DELETED is a counted final refusal, an unknown failure is reported once",
  fn: () =>
    withEnvironment(async () => {
      const handlers = await handlersPromise;
      let rpcFailure = { code: "P0002", message: "TRANSFER_DELETED" };
      route = ({ table }) => {
        if (table === "mutate_wallet_transfer_v2") return json(rpcFailure, 400);
      };
      const transfer = () =>
        handlers["create-wallet-transfer"](
          post({
            fromAccountId: WALLET,
            toAccountId: OTHER_WALLET,
            amountCents: 1000,
            currency: "EUR",
            date: "2026-12-01",
            clientRecordId: "transfer-1",
          }),
        );

      records.length = 0;
      const deleted = await transfer();
      await settle();
      assertEquals(deleted.status, 410);
      assertEquals(
        records.map((record) => [record.severity, record.code]),
        [["expected", "TRANSFER_DELETED"]],
      );

      records.length = 0;
      rpcFailure = { code: "22023", message: "TRANSFER_DATE_IN_FUTURE" };
      const future = await transfer();
      await settle();
      assertEquals(future.status, 422);
      assertEquals(await future.json(), {
        success: false,
        error:
          "A transfer can't be dated in the future. Choose today or an earlier date.",
        code: "TRANSFER_DATE_IN_FUTURE",
      });
      assertEquals(
        records.map((record) => [record.severity, record.code]),
        [["expected", "TRANSFER_DATE_IN_FUTURE"]],
      );

      records.length = 0;
      rpcFailure = { code: "XX000", message: "internal error" };
      const failed = await transfer();
      assertEquals(failed.status, 500);
      assertEquals(records.length, 1);
      assertEquals(records[0].code, "WALLET_TRANSFER_RPC_FAILED");
      assertEquals(records[0].severity, "error");
      assertEquals(records[0].persistence, "rolled_back");
      assertEquals(records[0].functionName, "create-wallet-transfer");
    }),
});

Deno.test({
  ...options,
  name: "currency-rates: a provider outage with stored rates is degraded; a failed save still returns the fresh rates",
  fn: () =>
    withEnvironment(async () => {
      const handlers = await handlersPromise;
      let providerUp = false;
      route = ({ table, method, url }) => {
        if (url.hostname === "open.er-api.com") {
          return providerUp
            ? json({
                result: "success",
                base_code: "USD",
                rates: { USD: 1, EUR: 0.9 },
              })
            : json({ result: "error" }, 503);
        }
        if (table === "currency_rate_snapshots" && method === "GET") {
          return json({
            base_currency: "USD",
            rates: { USD: 1, EUR: 0.8 },
            fetched_at: "2020-01-01T00:00:00.000Z",
          });
        }
        if (table === "currency_rate_snapshots" && method === "POST") {
          return json({ code: "08006", message: "connection lost" }, 503);
        }
      };
      const request = () =>
        new Request("https://test.invalid", { method: "GET" });

      records.length = 0;
      const stale = await handlers["currency-rates"](request());
      const stalePayload = await stale.json();
      assertEquals(stale.status, 200);
      assertEquals(stalePayload.isStale, true);
      assertEquals(stalePayload.rates.EUR, 0.8);
      assertEquals(
        records.map((record) => [
          record.severity,
          record.code,
          record.recovery,
        ]),
        [["warning", "CURRENCY_RATES_PROVIDER_FAILED", "degraded"]],
      );

      records.length = 0;
      providerUp = true;
      const fresh = await handlers["currency-rates"](request());
      const freshPayload = await fresh.json();
      assertEquals(fresh.status, 200);
      assertEquals(freshPayload.isStale, false);
      assertEquals(freshPayload.rates.EUR, 0.9);
      assertEquals(
        records.map((record) => [record.severity, record.code]),
        [["error", "CURRENCY_RATES_PERSIST_FAILED"]],
      );
      assert(
        records.every((record) => record.phase !== "handled_server_error"),
      );
    }),
});
