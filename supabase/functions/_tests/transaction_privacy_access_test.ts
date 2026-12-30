import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  isPrivateToAnotherMember,
  isRestrictedTransaction,
} from "../shared/transaction-privacy.ts";

// Another member's private transaction in a Shared Space: update-expense and
// delete-expense answer exactly as for a transaction that does not exist and
// write nothing; members are not notified about a private transaction.

const SPACE = "00000000-0000-4000-8000-000000000100";
const OWNER = "00000000-0000-4000-8000-000000000001";
const MEMBER = "00000000-0000-4000-8000-000000000002";
const PRIVATE_ROW = "00000000-0000-4000-8000-000000000201";
const FULL_ROW = "00000000-0000-4000-8000-000000000202";
const INTERNAL_KEY = "test-only-internal-secret";

Deno.test("a missing or non-full privacy scope is restricted", () => {
  assertEquals(isRestrictedTransaction("full"), false);
  for (const scope of ["private", "balances_only", null, undefined, ""]) {
    assertEquals(isRestrictedTransaction(scope), true, String(scope));
  }
  assertEquals(
    isPrivateToAnotherMember(
      { user_id: OWNER, privacy_scope: "private" },
      OWNER,
    ),
    false,
  );
  assertEquals(
    isPrivateToAnotherMember(
      { user_id: OWNER, privacy_scope: "private" },
      MEMBER,
    ),
    true,
  );
  assertEquals(
    isPrivateToAnotherMember({ user_id: OWNER, privacy_scope: null }, MEMBER),
    true,
  );
  assertEquals(
    isPrivateToAnotherMember({ user_id: OWNER, privacy_scope: "full" }, MEMBER),
    false,
  );
  assertEquals(
    isPrivateToAnotherMember(
      { user_id: null, privacy_scope: "private" },
      MEMBER,
    ),
    true,
  );
});

type Handler = (req: Request) => Response | Promise<Response>;
interface Trip {
  method: string;
  table: string;
  url: URL;
  body: unknown;
}

function expenseRow(id: string, privacyScope: string | null) {
  return {
    id,
    user_id: OWNER,
    contact_id: null,
    household_id: SPACE,
    split_group_id: null,
    amount_cents: 1250,
    currency: "EUR",
    raw_text: "Therapy session",
    category: "health",
    date: "2026-12-02",
    created_at: "2026-12-02T09:15:00+00:00",
    type: "expense",
    source: null,
    is_recurring: false,
    recurrence_rule: null,
    bank_account_id: null,
    account_id: null,
    provider: null,
    provider_transaction_id: null,
    provider_fields: null,
    user_overrides: null,
    analytics_class: null,
    classification_source: null,
    privacy_scope: privacyScope,
    deleted_at: null,
  };
}

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });

/**
 * A PostgREST stand-in that serves the given expense rows. MEMBER holds
 * `memberRole` in the Space: only a Space owner or admin may change or delete
 * another member's expense.
 */
function backend(
  rows: Record<string, ReturnType<typeof expenseRow>>,
  memberRole = "admin",
) {
  const trips: Trip[] = [];
  const fetchStub = async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const url = new URL(
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input
          : input.url,
    );
    const method = (init?.method ?? "GET").toUpperCase();
    const table = url.pathname.split("/").pop() ?? "";
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    trips.push({ method, table, url, body });
    const accept = new Headers(init?.headers).get("Accept") ?? "";
    const single = accept.includes("vnd.pgrst.object");
    if (table === "expenses" && method === "GET") {
      const idFilter = url.searchParams.get("id") ?? "";
      const ids = idFilter.startsWith("eq.")
        ? [idFilter.slice(3)]
        : idFilter.replace(/^in\.\(|\)$/g, "").split(",");
      const found = ids
        .map((id) => rows[id.replaceAll('"', "")])
        .filter(Boolean);
      if (single) {
        return found.length === 1
          ? json(found[0])
          : json({ code: "PGRST116", message: "no rows" }, 406);
      }
      return json(found);
    }
    if (table === "expenses" && method === "PATCH") {
      const id = (url.searchParams.get("id") ?? "").replace(/^eq\./, "");
      const updated = { ...rows[id], ...(body as Record<string, unknown>) };
      return json(single ? updated : [updated]);
    }
    if (table === "households") {
      const row = { id: SPACE, is_portfolio: false };
      return json(single ? row : [row]);
    }
    if (table === "household_members") {
      return json(
        [
          { user_id: OWNER, household_id: SPACE, id: "m1", role: "owner" },
          { user_id: MEMBER, household_id: SPACE, id: "m2", role: memberRole },
        ].filter(
          (member) =>
            !url.searchParams.has("user_id") ||
            url.searchParams.get("user_id") === `eq.${member.user_id}`,
        ),
      );
    }
    if (method === "GET") return json(single ? null : []);
    return json(single ? {} : [], method === "POST" ? 201 : 200);
  };
  return { trips, fetchStub };
}

// A database function is called with POST, also one that only reads.
const READING_FUNCTIONS = ["expenses_with_settlement_activity_v1"];
const writes = (trips: Trip[]) =>
  trips.filter(
    (trip) =>
      trip.method !== "GET" &&
      trip.method !== "HEAD" &&
      !READING_FUNCTIONS.includes(trip.table),
  );

// Each module registers its handler with Deno.serve once, when first imported.
let loaded: Promise<{ update: Handler; remove: Handler }> | null = null;
function loadHandlers() {
  loaded ??= (async () => {
    const originalServe = Deno.serve;
    const captured: Handler[] = [];
    Deno.serve = ((...args: unknown[]) => {
      captured.push(args.find((arg) => typeof arg === "function") as Handler);
    }) as typeof Deno.serve;
    try {
      await import(new URL("../update-expense/index.ts", import.meta.url).href);
      await import(new URL("../delete-expense/index.ts", import.meta.url).href);
    } finally {
      Deno.serve = originalServe;
    }
    return { update: captured[0], remove: captured[1] };
  })();
  return loaded;
}

async function withFunctions(
  run: (handlers: { update: Handler; remove: Handler }) => Promise<void>,
) {
  const env = [
    "SUPABASE_URL",
    "SUPABASE_SERVICE_ROLE_KEY",
    "INTERNAL_SERVICE_SECRET",
  ];
  const prior = env.map((name) => Deno.env.get(name));
  Deno.env.set("SUPABASE_URL", "https://test.invalid");
  Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "test-only-service-key");
  Deno.env.set("INTERNAL_SERVICE_SECRET", INTERNAL_KEY);
  try {
    await run(await loadHandlers());
  } finally {
    env.forEach((name, i) =>
      prior[i] == null ? Deno.env.delete(name) : Deno.env.set(name, prior[i]!),
    );
  }
}

async function call(
  handler: Handler,
  fetchStub: typeof fetch,
  body: Record<string, unknown>,
) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = fetchStub;
  try {
    const response = await handler(
      new Request("https://test.invalid/function", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Moneko-Internal-Key": INTERNAL_KEY,
        },
        body: JSON.stringify(body),
      }),
    );
    return { status: response.status, body: await response.json() };
  } finally {
    globalThis.fetch = originalFetch;
  }
}

Deno.test(
  "update-expense and delete-expense hide another member's private transaction",
  async () => {
    await withFunctions(async ({ update, remove }) => {
      for (const scope of ["private", "balances_only", null]) {
        const db = backend({ [PRIVATE_ROW]: expenseRow(PRIVATE_ROW, scope) });
        const edit = await call(update, db.fetchStub as typeof fetch, {
          userId: MEMBER,
          expenseId: PRIVATE_ROW,
          updates: { raw_text: "Renamed by another member" },
        });
        assertEquals(edit.status, 404, String(scope));
        assertEquals(edit.body, {
          success: false,
          error: "Expense not found",
          code: "NOT_FOUND",
        });
        assertEquals(writes(db.trips), [], "an edit refused writes nothing");

        const removal = await call(remove, db.fetchStub as typeof fetch, {
          userId: MEMBER,
          expenseId: PRIVATE_ROW,
        });
        assertEquals(removal.status, 404, String(scope));
        assertEquals(removal.body, {
          success: false,
          error: "Expense not found",
          code: "NOT_FOUND",
        });
        assertEquals(writes(db.trips), [], "a delete refused writes nothing");
      }

      // A batch deletes the member's visible row only, and reports the private
      // one exactly like an id that does not exist.
      const db = backend({
        [PRIVATE_ROW]: expenseRow(PRIVATE_ROW, "private"),
        [FULL_ROW]: expenseRow(FULL_ROW, "full"),
      });
      const batch = await call(remove, db.fetchStub as typeof fetch, {
        userId: MEMBER,
        expenseIds: `${PRIVATE_ROW},${FULL_ROW}`,
      });
      assertEquals(batch.status, 200);
      assertEquals(batch.body.deletedCount, 1);
      assertEquals(batch.body.failedIds, [
        { id: PRIVATE_ROW, reason: "not_found" },
      ]);
      const softDeletes = writes(db.trips).filter(
        (trip) => trip.table === "soft_delete_expenses_v1",
      );
      assertEquals(softDeletes.length, 1);
      assertEquals(softDeletes[0].body, { p_expense_ids: [FULL_ROW] });
    });
  },
);

Deno.test(
  "the owner keeps editing and deleting a private transaction, without member notifications",
  async () => {
    await withFunctions(async ({ update, remove }) => {
      const db = backend({ [PRIVATE_ROW]: expenseRow(PRIVATE_ROW, "private") });
      const edit = await call(update, db.fetchStub as typeof fetch, {
        userId: OWNER,
        expenseId: PRIVATE_ROW,
        updates: { raw_text: "Therapy (renamed)" },
      });
      assertEquals(edit.status, 200, JSON.stringify(edit.body));
      assertEquals(edit.body.data.raw_text, "Therapy (renamed)");
      const removal = await call(remove, db.fetchStub as typeof fetch, {
        userId: OWNER,
        expenseId: PRIVATE_ROW,
      });
      assertEquals(removal.status, 200, JSON.stringify(removal.body));
      assertEquals(removal.body.deletedCount, 1);
      assertEquals(
        writes(db.trips).filter((trip) => trip.table === "notification_events"),
        [],
      );

      // A Space admin's edit and delete of another member's 'full'
      // transaction are unchanged, and the other members are told about them.
      const shared = backend({ [FULL_ROW]: expenseRow(FULL_ROW, "full") });
      const memberEdit = await call(update, shared.fetchStub as typeof fetch, {
        userId: MEMBER,
        expenseId: FULL_ROW,
        updates: { raw_text: "Groceries" },
      });
      assertEquals(memberEdit.status, 200, JSON.stringify(memberEdit.body));
      const memberDelete = await call(
        remove,
        shared.fetchStub as typeof fetch,
        {
          userId: MEMBER,
          expenseId: FULL_ROW,
        },
      );
      assertEquals(memberDelete.status, 200, JSON.stringify(memberDelete.body));
      const notified = writes(shared.trips).filter(
        (trip) => trip.table === "notification_events",
      );
      assertEquals(notified.length, 2);
      for (const trip of notified) {
        assertEquals(
          (trip.body as Array<{ user_id: string }>).map((row) => row.user_id),
          [OWNER],
        );
      }
    });
  },
);

Deno.test(
  "an ordinary member cannot edit or delete another member's 'full' transaction, alone or in a batch",
  async () => {
    await withFunctions(async ({ update, remove }) => {
      const db = backend(
        {
          [PRIVATE_ROW]: expenseRow(PRIVATE_ROW, "private"),
          [FULL_ROW]: expenseRow(FULL_ROW, "full"),
        },
        "member",
      );
      const edit = await call(update, db.fetchStub as typeof fetch, {
        userId: MEMBER,
        expenseId: FULL_ROW,
        updates: { raw_text: "Renamed by another member" },
      });
      assertEquals(edit.status, 403);
      assertEquals(edit.body.code, "SPACE_ROLE_REQUIRED");
      const removal = await call(remove, db.fetchStub as typeof fetch, {
        userId: MEMBER,
        expenseId: FULL_ROW,
      });
      assertEquals(removal.status, 403);
      assertEquals(removal.body.code, "SPACE_ROLE_REQUIRED");
      // The whole request is refused; the private row is still reported only
      // as not found.
      const batch = await call(remove, db.fetchStub as typeof fetch, {
        userId: MEMBER,
        expenseIds: `${PRIVATE_ROW},${FULL_ROW}`,
      });
      assertEquals(batch.status, 403);
      assertEquals(batch.body.refusedExpenseIds, [FULL_ROW]);
      assertEquals(batch.body.failedIds, [
        { id: PRIVATE_ROW, reason: "not_found" },
        { id: FULL_ROW, reason: "space_role" },
      ]);
      assertEquals(writes(db.trips), [], "a refused request writes nothing");
    });
  },
);
