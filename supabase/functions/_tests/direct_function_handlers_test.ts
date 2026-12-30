/// <reference lib="deno.ns" />

import {
  assert,
  assertEquals,
} from "https://deno.land/std@0.224.0/assert/mod.ts";

import { setEdgeErrorTransportForTests } from "../shared/edge-error-alert.ts";
import {
  currentEdgeErrorScope,
  runInEdgeErrorScope,
} from "../shared/edge-error-request-scope.ts";

// Functions that other functions call directly (`import { handler }`) instead
// of over the network. A direct call must answer exactly like the deployed
// entry point, must not start a server, and must not touch the request scope
// of the function that calls it.

const IN_THEIR_OWN_FILE = [
  "confirm-recurring-occurrence",
  "create-wallet-transfer",
  "delete-expense",
  "delete-recurring-template",
  "list-recurring-occurrences",
  "list-wallets",
  "recurring-lifecycle",
  "recurring-read",
  "save-expense",
  "save-income",
  "save-wallet",
  "save-wallet-transaction",
  "skip-recurring-occurrence",
  "unconfirm-recurring-occurrence",
  "update-expense",
  "update-preferred-language",
  "update-recurring-occurrence",
  "update-wallet",
  "wallets-overview",
];

type Handler = (request: Request) => Promise<Response>;

const loaded = new Map<string, { direct: Handler; served: Handler | null }>();

/** The exported handler, and what the entry point registers. */
async function load(name: string) {
  const known = loaded.get(name);
  if (known) return known;
  const originalServe = Deno.serve;
  let served: Handler | null = null;
  let servers = 0;
  Deno.serve = ((...args: unknown[]) => {
    servers++;
    served = args.find((arg) => typeof arg === "function") as Handler;
  }) as typeof Deno.serve;
  try {
    const own = name !== "save-transactions-batch";
    const { handler } = await import(
      new URL(`../${name}/${own ? "handler" : "index"}.ts`, import.meta.url)
        .href
    );
    assertEquals(servers, 0, `${name}: importing the handler starts no server`);
    if (own) {
      await import(new URL(`../${name}/index.ts`, import.meta.url).href);
      assertEquals(servers, 1, `${name}: the entry point serves once`);
    }
    const functions = { direct: handler as Handler, served };
    loaded.set(name, functions);
    return functions;
  } finally {
    Deno.serve = originalServe;
  }
}

async function withEnv(
  env: Record<string, string | null>,
  run: () => Promise<void>,
) {
  const prior = Object.keys(env).map(
    (name) => [name, Deno.env.get(name)] as const,
  );
  const set = (name: string, value: string | null | undefined) =>
    value == null ? Deno.env.delete(name) : Deno.env.set(name, value);
  for (const [name, value] of Object.entries(env)) set(name, value);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (() =>
    Promise.reject(new Error("Unexpected network request"))) as typeof fetch;
  setEdgeErrorTransportForTests(async () => {});
  try {
    await run();
  } finally {
    globalThis.fetch = originalFetch;
    setEdgeErrorTransportForTests(null);
    for (const [name, value] of prior) set(name, value);
  }
}

const NOT_CONFIGURED = {
  SUPABASE_URL: null,
  SUPABASE_SECRET_KEYS: null,
  SUPABASE_SERVICE_ROLE_KEY: null,
  INTERNAL_SERVICE_SECRET: null,
  SECRET_SUPABASE_SERVICE_ROLE_API_KEY: null,
};
const CONFIGURED = {
  ...NOT_CONFIGURED,
  SUPABASE_URL: "https://test.invalid",
  SUPABASE_SERVICE_ROLE_KEY: "test-only-service-key",
  INTERNAL_SERVICE_SECRET: "test-only-internal-secret",
};

const requests: Record<string, () => Request> = {
  "a preflight": () =>
    new Request("https://test.invalid/function", {
      method: "OPTIONS",
      headers: { origin: "https://moneko.io" },
    }),
  "a wrong method": () => new Request("https://test.invalid/function"),
  "an empty body without credentials": () =>
    new Request("https://test.invalid/function", {
      method: "POST",
      body: "{}",
      headers: { "Content-Type": "application/json" },
    }),
};

async function read(response: Response) {
  return {
    status: response.status,
    body: await response.text(),
    headers: [...response.headers].sort(),
  };
}

for (const name of [...IN_THEIR_OWN_FILE, "save-transactions-batch"]) {
  Deno.test({
    name: `${name}: a direct call answers like the entry point`,
    sanitizeOps: false,
    sanitizeResources: false,
    fn: async () => {
      const { direct, served } = await load(name);
      assertEquals(typeof direct, "function");
      if (!served) return;
      await withEnv(CONFIGURED, async () => {
        for (const [what, request] of Object.entries(requests)) {
          assertEquals(
            await read(await direct(request())),
            await read(await served(request())),
            `${name}: ${what}`,
          );
        }
      });
    },
  });

  Deno.test({
    name: `${name}: its error reports stay out of the calling function's scope`,
    sanitizeOps: false,
    sanitizeResources: false,
    fn: async () => {
      const { direct } = await load(name);
      await withEnv(NOT_CONFIGURED, async () => {
        await runInEdgeErrorScope(
          new Request("https://test.invalid/caller"),
          "caller",
          async () => {
            await (
              await direct(requests["an empty body without credentials"]())
            ).body?.cancel();
            const scope = currentEdgeErrorScope();
            assert(scope, "the caller has a scope");
            assertEquals(scope.functionName, "caller");
            assertEquals(scope.reportedFailure, false);
            assertEquals(scope.reportedWarning, false);
            assertEquals(scope.affectedUserId, null);
          },
        );
      });
    },
  });
}
