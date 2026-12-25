/// <reference lib="deno.ns" />

// Production 2026-12-19..20: a user named wallets that exist only in their
// shared Space while the bot saved in the personal account. The lookup said
// only "not found in the selected scope", so the model created a second,
// personal wallet with the same name. A wallet the user has elsewhere is now
// named in the refusal, and the bot never creates a same-named wallet unless
// the user explicitly asks for a separate one. Scope routing is unchanged.

import {
  assert,
  assertEquals,
} from "https://deno.land/std@0.224.0/assert/mod.ts";
import { buildBotSystemInstruction } from "../shared/bot/system-instruction.ts";
import { buildCreateWalletTool } from "../shared/bot/tool-definitions.ts";
import { createBotWalletFromToolCall } from "../shared/bot/wallet-tools.ts";
import { resolveWalletForTransactionToolCall } from "../shared/bot/wallet-scope.ts";

const USER = "00000000-0000-4000-8000-0000000000a1";
const OTHER_USER = "00000000-0000-4000-8000-0000000000b2";
const SPACE = "00000000-0000-4000-8000-0000000000c3";
const FOREIGN_SPACE = "00000000-0000-4000-8000-0000000000d4";

type Row = Record<string, unknown>;

function wallet(
  name: string,
  householdId: string | null,
  extra: Row = {},
): Row {
  return {
    id: crypto.randomUUID(),
    name,
    user_id: householdId ? OTHER_USER : USER,
    household_id: householdId,
    currency: "COP",
    is_default: false,
    is_archived: false,
    ...extra,
  };
}

// An in-memory stand-in for the query builder: filters rows by the
// conditions the code applies, or fails reads of [failing] tables.
function fakeDb(tables: Record<string, Row[]>, failing: string[] = []) {
  const invocations: Array<{ name: string; body: unknown }> = [];
  return {
    invocations,
    from(table: string) {
      const filters: Array<(row: Row) => boolean> = [];
      const query: Record<string, unknown> = {
        select: () => query,
        order: () => query,
        eq: (column: string, value: unknown) => {
          filters.push((row) => row[column] === value);
          return query;
        },
        is: (column: string, value: unknown) => {
          filters.push((row) => (row[column] ?? null) === value);
          return query;
        },
        in: (column: string, values: unknown[]) => {
          filters.push((row) => values.includes(row[column]));
          return query;
        },
        maybeSingle: async () => {
          const { data, error } = await (query as unknown as PromiseLike<{
            data: Row[] | null;
            error: unknown;
          }>);
          return { data: data?.[0] ?? null, error };
        },
        then: (
          resolve: (value: unknown) => unknown,
          reject: (reason: unknown) => unknown,
        ) =>
          Promise.resolve(
            failing.includes(table)
              ? { data: null, error: { message: "unavailable" } }
              : {
                  data: (tables[table] ?? []).filter((row) =>
                    filters.every((filter) => filter(row)),
                  ),
                  error: null,
                },
          ).then(resolve, reject),
      };
      return query;
    },
    functions: {
      invoke: (name: string, options?: { body?: unknown }) => {
        invocations.push({ name, body: options?.body });
        return Promise.resolve({
          data: { success: true, data: { name: "created" } },
          error: null,
        });
      },
    },
  };
}

const MEMBERSHIPS = [
  { user_id: USER, household_id: SPACE, space: { name: "Casa" } },
  {
    user_id: OTHER_USER,
    household_id: FOREIGN_SPACE,
    space: { name: "Someone else's" },
  },
];

Deno.test(
  "a wallet the user has in another Space is named when it is not in the selected scope",
  async () => {
    const db = fakeDb({
      household_members: MEMBERSHIPS,
      accounts: [wallet("Spending", null), wallet("Rappi Debito", SPACE)],
    });
    const result = await resolveWalletForTransactionToolCall(db, USER, null, {
      wallet_name: "rappi debito",
    });
    assertEquals(result.code, "NOT_FOUND");
    assertEquals(result.error_kind, "refusal");
    assert(result.error?.includes("the Space 'Casa'"), result.error);
    assert(
      result.error?.includes("Do not create a wallet with this name"),
      result.error,
    );
    assertEquals(result.accountId, undefined);
  },
);

// The pattern for an id was one group short, so every id was "invalid" and
// only names worked (release audit L-18).
Deno.test("a wallet named by its id is found, in the selected scope only", async () => {
  const mine = wallet("Ahorros", null);
  const shared = wallet("家計", SPACE);
  const foreign = wallet("Копилка", null, { user_id: OTHER_USER });
  const archived = wallet("قديم", null, { is_archived: true });
  const db = fakeDb({ accounts: [mine, shared, foreign, archived] });
  const find = (householdId: string | null, args: Row) =>
    resolveWalletForTransactionToolCall(db, USER, householdId, args, "test");

  for (const key of ["wallet_id", "account_id"]) {
    assertEquals(await find(null, { [key]: mine.id }), {
      accountId: mine.id as string,
      currency: "COP",
    });
  }
  const inSpace = await find(SPACE, { wallet_id: shared.id });
  assertEquals(inSpace.accountId, shared.id);

  for (
    const [householdId, row] of [
      [null, shared],
      [SPACE, mine],
      [null, foreign],
      [null, archived],
    ] as Array<[string | null, Row]>
  ) {
    const refused = await find(householdId, { wallet_id: row.id });
    assertEquals([refused.accountId, refused.code], [undefined, "NOT_FOUND"]);
  }
  for (const id of ["Ahorros", String(mine.id).slice(0, -1), `${mine.id}0`]) {
    const refused = await find(null, { wallet_id: id });
    assertEquals(refused.code, "INVALID_ARGUMENT", id);
  }
});

Deno.test("a personal wallet is named when a Space is selected", async () => {
  const db = fakeDb({
    household_members: MEMBERSHIPS,
    accounts: [wallet("Bancolombia", null)],
  });
  const result = await resolveWalletForTransactionToolCall(db, USER, SPACE, {
    wallet_name: "Bancolombia",
  });
  assertEquals(result.code, "NOT_FOUND");
  assert(result.error?.includes("the personal account"), result.error);
});

Deno.test(
  "only the user's own scopes and active wallets are named; a failed lookup keeps the plain refusal",
  async () => {
    const plain = "Wallet 'Nequi' was not found in the selected scope.";
    // In a Space the user does not belong to, archived, or nowhere.
    for (const accounts of [
      [wallet("Nequi", FOREIGN_SPACE)],
      [wallet("Nequi", SPACE, { is_archived: true })],
      [],
    ]) {
      const db = fakeDb({ household_members: MEMBERSHIPS, accounts });
      const result = await resolveWalletForTransactionToolCall(db, USER, null, {
        wallet_name: "Nequi",
      });
      assertEquals(result.code, "NOT_FOUND");
      assertEquals(result.error, plain);
    }
    const unreadable = fakeDb({ accounts: [wallet("Nequi", SPACE)] }, [
      "household_members",
    ]);
    const result = await resolveWalletForTransactionToolCall(
      unreadable,
      USER,
      null,
      { wallet_name: "Nequi" },
    );
    assertEquals(result.code, "NOT_FOUND");
    assertEquals(result.error, plain);
  },
);

Deno.test(
  "create_wallet never creates a second wallet with a name the user uses without an explicit request",
  async () => {
    const accounts = [wallet("Bancolombia", SPACE), wallet("Ahorros", null)];
    const create = (
      args: Record<string, unknown>,
      householdId: string | null,
      failing: string[] = [],
    ) => {
      const db = fakeDb({ household_members: MEMBERSHIPS, accounts }, failing);
      return createBotWalletFromToolCall({
        supabase: db,
        internalFunctionKey: "test-key",
        userId: USER,
        householdId,
        args,
      }).then((outcome) => ({ outcome, invocations: db.invocations }));
    };

    // Exists in another Space: refused, the user is asked first.
    const elsewhere = await create({ name: "bancolombia " }, null);
    assertEquals(elsewhere.outcome.result.code, "WALLET_NAME_EXISTS");
    assertEquals(elsewhere.outcome.result.error_kind, "refusal");
    assert(String(elsewhere.outcome.result.error).includes("the Space 'Casa'"));
    assertEquals(elsewhere.invocations, []);

    // Exists in the selected scope: never created again, even on request.
    for (const [args, householdId] of [
      [{ name: "Bancolombia", same_name_confirmed: true }, SPACE],
      [{ name: "AHORROS", same_name_confirmed: true }, null],
    ] as const) {
      const same = await create(args, householdId);
      assertEquals(same.outcome.result.code, "WALLET_NAME_EXISTS");
      assertEquals(same.invocations, []);
    }

    // The user explicitly asked for a separate wallet with that name.
    const confirmed = await create(
      { name: "Bancolombia", same_name_confirmed: true },
      null,
    );
    assertEquals(confirmed.outcome.result.success, true);
    assertEquals(
      confirmed.invocations.map((call) => call.name),
      ["save-wallet"],
    );

    // A new name is created as before.
    const fresh = await create({ name: "Nequi" }, null);
    assertEquals(fresh.outcome.result.success, true);
    assertEquals(fresh.invocations.length, 1);

    // When existing wallets cannot be read, nothing is created.
    const unreadable = await create({ name: "Nequi" }, null, ["accounts"]);
    assertEquals(unreadable.outcome.result.code, "WALLET_LOOKUP_FAILED");
    assertEquals(unreadable.invocations, []);
  },
);

Deno.test("the model is told not to create a wallet that was not found", () => {
  const tool = buildCreateWalletTool();
  const properties = (
    tool.parameters as {
      properties: Record<string, { type?: string }>;
    }
  ).properties;
  assertEquals(properties.same_name_confirmed?.type, "BOOLEAN");
  for (const channel of ["Telegram", "WhatsApp"]) {
    const instruction = buildBotSystemInstruction(channel);
    assert(
      instruction.includes(
        "never create a wallet because a named wallet was not found",
      ),
    );
  }
});
