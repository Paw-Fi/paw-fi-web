import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { setEdgeErrorTransportForTests } from "../shared/edge-error-alert.ts";

// Owner decisions 2026-12-22: wallets are optional, so a default wallet
// deletes and archives like any other, even the last one of its scope and
// currency; in a Shared Space only the wallet's creator, the Space owner or a
// Space admin may delete or archive it. System wallets and settled-expense
// wallets stay protected.

const USER = "00000000-0000-4000-8000-000000000001";
const OTHER_MEMBER = "00000000-0000-4000-8000-000000000005";
const SPACE = "00000000-0000-4000-8000-000000000002";
const WALLET = "00000000-0000-4000-8000-000000000003";
const SECRET = "test-only-internal-secret";

type Handler = (req: Request) => Promise<Response>;
interface Sent {
  table: string;
  method: string;
  url: URL;
  body: unknown;
}
type Route = (request: Sent) => Response | undefined;

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });

let route: Route = () => undefined;
const sent: Sent[] = [];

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

const post = (body: Record<string, unknown>) =>
  new Request("https://test.invalid", {
    method: "POST",
    headers: { "X-Moneko-Internal-Key": SECRET },
    body: JSON.stringify({ userId: USER, ...body }),
  });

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
  setEdgeErrorTransportForTests(() => Promise.resolve());
  sent.length = 0;
  globalThis.fetch = async (input, init) => {
    const url = new URL(
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input
          : input.url,
    );
    const method =
      init?.method ?? (input instanceof Request ? input.method : "GET");
    const rawBody = typeof init?.body === "string" ? init.body : null;
    const request = {
      table: url.pathname.split("/").pop() ?? "",
      method,
      url,
      body: rawBody ? JSON.parse(rawBody) : null,
    };
    sent.push(request);
    const response = route(request);
    if (!response) {
      throw new Error(`Unexpected request ${method} ${url.pathname}`);
    }
    return await Promise.resolve(response);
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

const handlersPromise = loadHandlers(["delete-wallet", "archive-wallet"]);
const options = { sanitizeOps: false, sanitizeResources: false };

const walletRow = (overrides: Record<string, unknown> = {}) => ({
  id: WALLET,
  user_id: USER,
  household_id: null,
  name: "Main",
  icon: "wallet",
  color: "#000000",
  logo_url: null,
  currency: "COP",
  opening_balance_cents: 0,
  goal_amount_cents: null,
  is_default: true,
  is_system: false,
  is_archived: false,
  linked_bank_account_id: null,
  ...overrides,
});
const spaceWallet = (userId: string) =>
  walletRow({ household_id: SPACE, user_id: userId });

const SPACE_WALLET_DELETE_REFUSAL =
  "Only the person who added this wallet, the Space owner or a Space admin can delete it";

// The delete_wallet_hard answer after this change: no replacement, no default.
const deletedResult = {
  success: true,
  data: {
    id: WALLET,
    deleted: true,
    transactionIds: [],
    transactionCount: 0,
    transferIds: [],
    transferCount: 0,
    replacementDefaultAccountId: null,
    bank: {
      linkedBankAccountId: null,
      bankConnectionId: null,
      provider: null,
      bankAccountStatus: null,
      bankConnectionStatus: null,
    },
  },
};

function deleteRoute(
  account: Record<string, unknown>,
  {
    settled = false,
    role = "member",
    result = deletedResult as Record<string, unknown>,
  } = {},
): Route {
  return ({ table, method }) => {
    if (table === "accounts" && method === "GET") return json(account);
    if (table === "household_members" && method === "GET") {
      return json({ id: "membership", role });
    }
    if (table === "account_has_settled_expenses_v1") return json(settled);
    if (table === "delete_wallet_hard") return json(result);
  };
}

function archiveRoute(
  account: Record<string, unknown>,
  role = "member",
): Route {
  return ({ table, method }) => {
    if (table === "accounts" && method === "GET") return json(account);
    if (table === "household_members" && method === "GET") {
      return json({ id: "membership", role });
    }
    if (table === "accounts" && method === "PATCH") {
      return new Response(null, { status: 204 });
    }
  };
}

const accountReads = () =>
  sent.filter(({ table, method }) => table === "accounts" && method === "GET")
    .length;
const rpcCalls = (name: string) => sent.filter(({ table }) => table === name);
const deleteRequest = () =>
  post({ accountId: WALLET, confirmDestructiveDelete: true });

// Who may delete or archive: anyone on a personal wallet they own; in a
// Space the creator, the owner or an admin.
const permitted = [
  { name: "the only personal default wallet", account: walletRow() },
  {
    name: "a Space default wallet, by its creator",
    account: spaceWallet(USER),
  },
  {
    name: "another member's Space default wallet, by the Space owner",
    account: spaceWallet(OTHER_MEMBER),
    role: "owner",
  },
  {
    name: "another member's Space default wallet, by a Space admin",
    account: spaceWallet(OTHER_MEMBER),
    role: "admin",
  },
];

for (const scenario of permitted) {
  Deno.test({
    ...options,
    name: `delete-wallet: ${scenario.name} deletes without a replacement`,
    fn: () =>
      withEnvironment(async () => {
        const handlers = await handlersPromise;
        route = deleteRoute(scenario.account, { role: scenario.role });
        const response = await handlers["delete-wallet"](deleteRequest());
        const body = await response.json();
        assertEquals(response.status, 200, JSON.stringify(body));
        assertEquals(body.success, true);
        assertEquals(body.data.replacementDefaultAccountId, null);
        // The wallet itself is the only wallet read: no replacement lookup.
        assertEquals(accountReads(), 1);
        assertEquals(rpcCalls("account_has_settled_expenses_v1").length, 1);
        assertEquals(
          rpcCalls("delete_wallet_hard").map(({ body }) => body),
          [{ p_account_id: WALLET, p_user_id: USER }],
        );
      }),
  });

  Deno.test({
    ...options,
    name: `archive-wallet: ${scenario.name} archives and stops being the default`,
    fn: () =>
      withEnvironment(async () => {
        const handlers = await handlersPromise;
        route = archiveRoute(scenario.account, scenario.role);
        const response = await handlers["archive-wallet"](
          post({ accountId: WALLET }),
        );
        const body = await response.json();
        assertEquals(response.status, 200, JSON.stringify(body));
        assertEquals(body.data, { id: WALLET, archived: true });
        const patches = sent.filter(
          ({ table, method }) => table === "accounts" && method === "PATCH",
        );
        assertEquals(patches.length, 1, "no other wallet is promoted");
        const patch = patches[0];
        assertEquals(patch.url.searchParams.get("id"), `eq.${WALLET}`);
        const patched = patch.body as Record<string, unknown>;
        assertEquals([patched.is_archived, patched.is_default], [true, false]);
      }),
  });
}

Deno.test({
  ...options,
  name: "delete-wallet: a member cannot delete another member's Space wallet",
  fn: () =>
    withEnvironment(async () => {
      const handlers = await handlersPromise;
      route = deleteRoute(spaceWallet(OTHER_MEMBER), { role: "member" });
      const response = await handlers["delete-wallet"](deleteRequest());
      const body = await response.json();
      assertEquals(response.status, 403);
      assertEquals(
        [body.code, body.error],
        ["SPACE_ROLE_REQUIRED", SPACE_WALLET_DELETE_REFUSAL],
      );
      assertEquals(rpcCalls("account_has_settled_expenses_v1").length, 0);
      assertEquals(rpcCalls("delete_wallet_hard").length, 0);
    }),
});

Deno.test({
  ...options,
  name: "delete-wallet: a role refusal from delete_wallet_hard stays a 403",
  fn: () =>
    withEnvironment(async () => {
      const handlers = await handlersPromise;
      // Demoted between the precheck and the locked delete.
      route = deleteRoute(spaceWallet(OTHER_MEMBER), {
        role: "admin",
        result: {
          success: false,
          error: SPACE_WALLET_DELETE_REFUSAL,
          code: "SPACE_ROLE_REQUIRED",
        },
      });
      const response = await handlers["delete-wallet"](deleteRequest());
      assertEquals(response.status, 403);
      assertEquals((await response.json()).code, "SPACE_ROLE_REQUIRED");
    }),
});

Deno.test({
  ...options,
  name: "archive-wallet: a member cannot archive another member's Space wallet",
  fn: () =>
    withEnvironment(async () => {
      const handlers = await handlersPromise;
      route = archiveRoute(spaceWallet(OTHER_MEMBER), "member");
      const response = await handlers["archive-wallet"](
        post({ accountId: WALLET }),
      );
      assertEquals(response.status, 403);
      assertEquals((await response.json()).code, "SPACE_ROLE_REQUIRED");
      assertEquals(
        sent.filter(({ method }) => method === "PATCH").length,
        0,
        "nothing is archived",
      );
    }),
});

Deno.test({
  ...options,
  name: "delete-wallet: a default wallet holding a settled expense stays locked",
  fn: () =>
    withEnvironment(async () => {
      const handlers = await handlersPromise;
      route = deleteRoute(walletRow(), { settled: true });
      const response = await handlers["delete-wallet"](deleteRequest());
      assertEquals(response.status, 422);
      assertEquals((await response.json()).code, "SETTLED_EXPENSE_LOCKED");
      assertEquals(rpcCalls("delete_wallet_hard").length, 0);
      // The refusal is reported in the background; let it settle.
      await new Promise((resolve) => setTimeout(resolve, 50));
    }),
});

Deno.test({
  ...options,
  name: "delete-wallet: a system wallet stays protected",
  fn: () =>
    withEnvironment(async () => {
      const handlers = await handlersPromise;
      route = deleteRoute(walletRow({ is_system: true }));
      const response = await handlers["delete-wallet"](deleteRequest());
      assertEquals(response.status, 400);
      assertEquals((await response.json()).code, "SYSTEM_WALLET_PROTECTED");
      assertEquals(rpcCalls("account_has_settled_expenses_v1").length, 0);
      assertEquals(rpcCalls("delete_wallet_hard").length, 0);
    }),
});
