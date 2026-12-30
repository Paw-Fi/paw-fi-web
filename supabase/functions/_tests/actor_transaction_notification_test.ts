/// <reference lib="deno.ns" />

import {
  assert,
  assertEquals,
  assertStringIncludes,
} from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  actorNotificationTransactionFromRow,
  notifyActorAfterSave,
  parseActorNotificationRequest,
} from "../shared/actor-notification-request.ts";
import {
  buildIncomeNotificationMessage,
  buildTransactionSummaryMessage,
  claimActorNotificationGroup,
  loadCompletedActorNotificationGroup,
  readMonthIncomeCents,
} from "../shared/actor-transaction-notification.ts";
import { createNotificationCopy } from "../shared/notification-copy.ts";
import notificationMessages from "../shared/notification-translations.json" with {
  type: "json",
};

const ACTOR = "11111111-1111-4111-8111-111111111111";
const MEMBER = "22222222-2222-4222-8222-222222222222";
const HOUSEHOLD = "33333333-3333-4333-8333-333333333333";

type Call = { method: string; args: unknown[] };

// Minimal PostgREST-style builder: every filter is recorded and the awaited
// result is produced by the table handler from the recorded calls.
class FakeQuery {
  readonly calls: Call[] = [];
  constructor(
    readonly table: string,
    private readonly handler: (query: FakeQuery) => {
      data: unknown;
      error: unknown;
    },
  ) {}

  private record(method: string, args: unknown[]) {
    this.calls.push({ method, args });
    return this;
  }
  select(...args: unknown[]) {
    return this.record("select", args);
  }
  eq(...args: unknown[]) {
    return this.record("eq", args);
  }
  or(...args: unknown[]) {
    return this.record("or", args);
  }
  is(...args: unknown[]) {
    return this.record("is", args);
  }
  gte(...args: unknown[]) {
    return this.record("gte", args);
  }
  lt(...args: unknown[]) {
    return this.record("lt", args);
  }
  gt(...args: unknown[]) {
    return this.record("gt", args);
  }
  in(...args: unknown[]) {
    return this.record("in", args);
  }
  order(...args: unknown[]) {
    return this.record("order", args);
  }
  limit(...args: unknown[]) {
    return this.record("limit", args);
  }
  maybeSingle() {
    this.record("maybeSingle", []);
    return Promise.resolve(this.handler(this));
  }
  insert(...args: unknown[]) {
    return this.record("insert", args);
  }
  then<T>(resolve: (value: { data: unknown; error: unknown }) => T) {
    return Promise.resolve(this.handler(this)).then(resolve);
  }
  has(method: string, ...args: unknown[]) {
    return this.calls.some(
      (call) =>
        call.method === method &&
        JSON.stringify(call.args) === JSON.stringify(args),
    );
  }
}

function fakeSupabase(
  handlers: Record<
    string,
    (query: FakeQuery) => { data: unknown; error: unknown }
  >,
) {
  const queries: FakeQuery[] = [];
  return {
    queries,
    client: {
      from(table: string) {
        const handler = handlers[table];
        if (!handler) throw new Error(`Unexpected table ${table}`);
        const query = new FakeQuery(table, handler);
        queries.push(query);
        return query;
      },
    },
  };
}

const untouchedSupabase = {
  from() {
    throw new Error("Notification work must not run");
  },
};

Deno.test(
  "income confirmation shows the amount, Space, category and month income",
  () => {
    const income = {
      name: "Acme",
      amountCents: 250000,
      currency: "USD",
      category: "salary",
      householdId: null as string | null,
      spaceName: null as string | null,
      monthIncomeCents: 410000,
    };
    const copy = createNotificationCopy("en");
    const message = buildIncomeNotificationMessage(copy, income);

    assertEquals(message.title, "Got it: Acme, $2,500");
    assertEquals(
      message.body,
      "Salary · Personal\n$4,100 income so far this month",
    );
    // Without a name the amount says which income it is.
    assertEquals(
      buildIncomeNotificationMessage(copy, {
        ...income,
        name: null,
        householdId: HOUSEHOLD,
        spaceName: "Family",
      }),
      {
        title: "Got it: $2,500",
        body: "Salary · Family\n$4,100 income so far this month",
      },
    );
  },
);

Deno.test(
  "summary lists expenses, income and Space on separate rows in native currencies",
  () => {
    const saved = {
      transactions: [
        { type: "expense" as const, amountCents: 1200, currency: "USD" },
        { type: "income" as const, amountCents: 100000, currency: "USD" },
        { type: "expense" as const, amountCents: 3320, currency: "USD" },
        { type: "expense" as const, amountCents: 1000, currency: "EUR" },
      ],
      names: ["Tesco", "Salary", "Tesco"],
      spaceNames: ["Personal", "Family"],
    };
    const copy = createNotificationCopy("en");
    const message = buildTransactionSummaryMessage(copy, saved);

    assertEquals(message.title, "All saved: Tesco, Salary…");
    assertEquals(
      message.body,
      "Expenses: 3 · $45.20 + €10\nIncome: 1 · $1,000\nPersonal, Family",
    );
    // Names could not be read: the count still says how many there are.
    assertEquals(buildTransactionSummaryMessage(copy, { ...saved, names: [] }), {
      title: "Transactions saved: 4",
      body: message.body,
    });
  },
);

Deno.test(
  "summary omits an empty transaction kind and uses singular and plural rows",
  () => {
    const copy = createNotificationCopy("en");
    const expensesOnly = buildTransactionSummaryMessage(copy, {
      transactions: [
        { type: "expense", amountCents: 500, currency: "EUR" },
        { type: "expense", amountCents: 700, currency: "EUR" },
      ],
      names: [],
      spaceNames: ["Family"],
    });
    assertEquals(expensesOnly.body, "Expenses: 2 · €12\nFamily");

    const incomeOnly = buildTransactionSummaryMessage(copy, {
      transactions: [
        { type: "income", amountCents: 500, currency: "EUR" },
        { type: "income", amountCents: 700, currency: "USD" },
        { type: "expense", amountCents: 100, currency: "EUR" },
      ],
      names: [],
      spaceNames: ["Family"],
    });
    assertEquals(
      incomeOnly.body,
      "Expenses: 1 · €1\nIncome: 2 · €5 + $7\nFamily",
    );
  },
);

Deno.test(
  "actor notification requests are explicit and validate receipt groups",
  () => {
    assertEquals(parseActorNotificationRequest(undefined, "k1"), null);
    assertEquals(parseActorNotificationRequest(true, "k1"), null);
    assertEquals(parseActorNotificationRequest({ version: 2 }, "k1"), null);
    assertEquals(parseActorNotificationRequest({ version: 1 }, "k1"), {
      kind: "single",
    });
    assertEquals(
      parseActorNotificationRequest(
        { version: 1, groupIdempotencyKeys: ["k1", " k2 "] },
        "k1",
      ),
      { kind: "group", idempotencyKeys: ["k1", "k2"] },
    );
    // A malformed group still confirms this saved transaction on its own.
    for (const keys of [
      ["k1"],
      ["k1", "k1"],
      ["k2", "k3"],
      ["k1", ""],
      ["k1", 7],
      "k1,k2",
      Array.from({ length: 501 }, (_, index) =>
        index === 0 ? "k1" : `k${index + 1}`,
      ),
    ]) {
      assertEquals(
        parseActorNotificationRequest(
          { version: 1, groupIdempotencyKeys: keys },
          "k1",
        ),
        { kind: "single" },
      );
    }
    assertEquals(
      parseActorNotificationRequest(
        { version: 1, groupIdempotencyKeys: ["k1", "k2"] },
        null,
      ),
      { kind: "single" },
    );
  },
);

Deno.test(
  "saved rows become notification transactions only when complete",
  () => {
    assertEquals(
      actorNotificationTransactionFromRow(
        {
          id: "e1",
          type: "income",
          amount_cents: 1500,
          currency: "usd",
          category: "salary",
          date: "2026-12-10",
          household_id: HOUSEHOLD,
        },
        true,
      ),
      {
        id: "e1",
        type: "income",
        amountCents: 1500,
        currency: "USD",
        category: "salary",
        dateYmd: "2026-12-10",
        householdId: HOUSEHOLD,
        isPortfolio: true,
      },
    );
    assertEquals(
      actorNotificationTransactionFromRow(
        {
          id: "e2",
          type: "expense",
          amount_cents: 900,
          currency: "EUR",
          category: null,
          date: "2026-12-10T00:00:00Z",
          household_id: null,
        },
        true,
      )?.isPortfolio,
      false,
    );
    for (const row of [
      null,
      {
        id: "",
        type: "expense",
        amount_cents: 1,
        currency: "USD",
        date: "2026-12-10",
      },
      {
        id: "e",
        type: "transfer",
        amount_cents: 1,
        currency: "USD",
        date: "2026-12-10",
      },
      {
        id: "e",
        type: "expense",
        amount_cents: 1.5,
        currency: "USD",
        date: "2026-12-10",
      },
      {
        id: "e",
        type: "expense",
        amount_cents: 1,
        currency: "",
        date: "2026-12-10",
      },
      { id: "e", type: "expense", amount_cents: 1, currency: "USD", date: "" },
    ]) {
      assertEquals(actorNotificationTransactionFromRow(row, false), null);
    }
  },
);

Deno.test(
  "no request and recurring saves never start notification work",
  async () => {
    const transaction = {
      id: "e1",
      type: "expense" as const,
      amountCents: 100,
      currency: "USD",
      category: "food",
      dateYmd: "2026-12-10",
      householdId: null,
      isPortfolio: false,
    };
    await notifyActorAfterSave({
      supabase: untouchedSupabase,
      userId: ACTOR,
      request: null,
      isRecurring: false,
      transaction,
    });
    await notifyActorAfterSave({
      supabase: untouchedSupabase,
      userId: ACTOR,
      request: { kind: "single" },
      isRecurring: true,
      transaction,
    });
    await notifyActorAfterSave({
      supabase: untouchedSupabase,
      userId: ACTOR,
      request: { kind: "single" },
      isRecurring: false,
      transaction: null,
    });
  },
);

Deno.test("a receipt group waits until every item is stored", async () => {
  const { client, queries } = fakeSupabase({
    expenses: () => ({
      data: [
        {
          id: "e1",
          idempotency_key: "k1",
          type: "expense",
          amount_cents: 100,
          currency: "USD",
          category: "food",
          date: "2026-12-10",
          household_id: null,
          is_recurring: false,
          deleted_at: null,
        },
      ],
      error: null,
    }),
  });

  const group = await loadCompletedActorNotificationGroup({
    supabase: client,
    userId: ACTOR,
    idempotencyKeys: ["k1", "k2"],
  });

  assertEquals(group, null);
  assertEquals(queries[0].has("eq", "user_id", ACTOR), true);
  assertEquals(queries[0].has("in", "idempotency_key", ["k1", "k2"]), true);
});

Deno.test(
  "a completed receipt group lists its live ordinary rows in receipt order",
  async () => {
    const { client } = fakeSupabase({
      expenses: () => ({
        data: [
          {
            id: "e3",
            idempotency_key: "k3",
            type: "income",
            amount_cents: 5000,
            currency: "EUR",
            category: "gift",
            date: "2026-12-10",
            household_id: HOUSEHOLD,
            is_recurring: false,
            deleted_at: null,
          },
          {
            id: "e1",
            idempotency_key: "k1",
            type: "expense",
            amount_cents: 100,
            currency: "USD",
            category: "food",
            date: "2026-12-10",
            household_id: null,
            is_recurring: false,
            deleted_at: null,
          },
          // Removed after saving: it still completes the receipt but is not listed.
          {
            id: "e2",
            idempotency_key: "k2",
            type: "expense",
            amount_cents: 200,
            currency: "USD",
            category: "food",
            date: "2026-12-10",
            household_id: null,
            is_recurring: false,
            deleted_at: "2026-12-10T10:00:00Z",
          },
        ],
        error: null,
      }),
      households: (query) => {
        assertEquals(query.has("in", "id", [HOUSEHOLD]), true);
        return { data: [{ id: HOUSEHOLD, is_portfolio: true }], error: null };
      },
    });

    const group = await loadCompletedActorNotificationGroup({
      supabase: client,
      userId: ACTOR,
      idempotencyKeys: ["k1", "k2", "k3"],
    });

    assertEquals(
      group?.map((item) => item.id),
      ["e1", "e3"],
    );
    assertEquals(group?.[1].isPortfolio, true);
    assertEquals(group?.[0].isPortfolio, false);
  },
);

Deno.test(
  "a group read failure is an error, never a partial summary",
  async () => {
    const { client } = fakeSupabase({
      expenses: () => ({ data: null, error: new Error("read failed") }),
    });
    let failed = false;
    try {
      await loadCompletedActorNotificationGroup({
        supabase: client,
        userId: ACTOR,
        idempotencyKeys: ["k1", "k2"],
      });
    } catch (error) {
      failed = true;
      assertStringIncludes(String(error), "read failed");
    }
    assertEquals(failed, true);
  },
);

Deno.test(
  "month income totals the Space cycle in the saved currency",
  async () => {
    const { client, queries } = fakeSupabase({
      user_contacts: () => ({
        data: { financial_month_start_day: 1 },
        error: null,
      }),
      expenses: (query) => {
        if (query.calls.some((call) => call.method === "gt")) {
          return { data: [], error: null };
        }
        return {
          data: [
            {
              id: "a",
              user_id: ACTOR,
              privacy_scope: "private",
              amount_cents: 100000,
              analytics_is_final: true,
              analytics_counts_toward_income: true,
            },
            {
              id: "b",
              user_id: MEMBER,
              privacy_scope: "full",
              amount_cents: 50000,
              analytics_is_final: true,
              analytics_counts_toward_income: true,
            },
            {
              id: "c",
              user_id: MEMBER,
              privacy_scope: "balances_only",
              amount_cents: 7000,
              analytics_is_final: true,
              analytics_counts_toward_income: true,
            },
            // Another member's private income is never revealed.
            {
              id: "d",
              user_id: MEMBER,
              privacy_scope: "private",
              amount_cents: 20000,
              analytics_is_final: true,
              analytics_counts_toward_income: true,
            },
          ],
          error: null,
        };
      },
    });

    const total = await readMonthIncomeCents({
      supabase: client,
      userId: ACTOR,
      householdId: HOUSEHOLD,
      isPortfolio: false,
      currency: "USD",
      dateYmd: "2026-12-10",
    });

    assertEquals(total, 157000);
    const ledger = queries.find((query) => query.table === "expenses")!;
    assertEquals(ledger.has("eq", "currency", "USD"), true);
    assertEquals(ledger.has("eq", "household_id", HOUSEHOLD), true);
    assertEquals(
      ledger.has("eq", "analytics_counts_toward_income", true),
      true,
    );
    assertEquals(ledger.has("gte", "date", "2026-12-01"), true);
    assertEquals(ledger.has("lt", "date", "2027-01-01"), true);
    assertEquals(ledger.has("is", "deleted_at", null), true);
  },
);

Deno.test(
  "personal month income reads only the actor's personal rows",
  async () => {
    const { client, queries } = fakeSupabase({
      user_contacts: () => ({
        data: { financial_month_start_day: 1 },
        error: null,
      }),
      expenses: (query) => ({
        data: query.calls.some((call) => call.method === "gt")
          ? []
          : [
              {
                id: "a",
                user_id: ACTOR,
                privacy_scope: "private",
                amount_cents: 1234,
                analytics_is_final: true,
                analytics_counts_toward_income: true,
              },
            ],
        error: null,
      }),
    });

    const total = await readMonthIncomeCents({
      supabase: client,
      userId: ACTOR,
      householdId: null,
      isPortfolio: false,
      currency: "EUR",
      dateYmd: "2026-12-10",
    });

    assertEquals(total, 1234);
    const ledger = queries.find((query) => query.table === "expenses")!;
    assertEquals(ledger.has("eq", "user_id", ACTOR), true);
    assertEquals(ledger.has("is", "household_id", null), true);
  },
);

Deno.test("only the first request claims a receipt summary", async () => {
  const claimed = new Set<string>();
  const inserted: Array<Record<string, unknown>> = [];
  const { client } = fakeSupabase({
    idempotency_keys: (query) => {
      const row = query.calls.find((call) => call.method === "insert")!
        .args[0] as Record<string, unknown>;
      inserted.push(row);
      if (claimed.has(String(row.key))) {
        return { data: null, error: { code: "23505", message: "duplicate" } };
      }
      claimed.add(String(row.key));
      return { data: null, error: null };
    },
  });

  assertEquals(
    await claimActorNotificationGroup({
      supabase: client,
      userId: ACTOR,
      idempotencyKeys: ["k1", "k2"],
    }),
    true,
  );
  // The same receipt listed in another order is the same summary.
  assertEquals(
    await claimActorNotificationGroup({
      supabase: client,
      userId: ACTOR,
      idempotencyKeys: ["k2", "k1"],
    }),
    false,
  );
  assertEquals(
    await claimActorNotificationGroup({
      supabase: client,
      userId: MEMBER,
      idempotencyKeys: ["k1", "k2"],
    }),
    true,
  );

  assertEquals(inserted[0].user_id, ACTOR);
  assertEquals(inserted[0].key, inserted[1].key);
  assertEquals(inserted[2].user_id, MEMBER);
  assertStringIncludes(String(inserted[0].key), `actor_notification_group|${ACTOR}|`);
  // The stored claim reveals no save keys.
  assertEquals(String(inserted[0].key).includes("k1"), false);
});

Deno.test("a failed claim write is an error, never a second summary", async () => {
  const { client } = fakeSupabase({
    idempotency_keys: () => ({
      data: null,
      error: { code: "57014", message: "statement timeout" },
    }),
  });
  let failed = false;
  try {
    await claimActorNotificationGroup({
      supabase: client,
      userId: ACTOR,
      idempotencyKeys: ["k1", "k2"],
    });
  } catch {
    failed = true;
  }
  assertEquals(failed, true);
});

function completedReceipt(claimError: unknown) {
  return fakeSupabase({
    expenses: () => ({
      data: ["k1", "k2"].map((key, index) => ({
        id: `e${index}`,
        idempotency_key: key,
        type: "expense",
        amount_cents: 100,
        currency: "USD",
        category: "food",
        date: "2026-12-10",
        household_id: null,
        is_recurring: false,
        deleted_at: null,
      })),
      error: null,
    }),
    idempotency_keys: () => ({ data: null, error: claimError }),
    devices: () => ({ data: [], error: null }),
  });
}

Deno.test("a receipt summary already claimed by another save is not sent again", async () => {
  const { client, queries } = completedReceipt({
    code: "23505",
    message: "duplicate",
  });
  await notifyActorAfterSave({
    supabase: client,
    userId: ACTOR,
    request: { kind: "group", idempotencyKeys: ["k1", "k2"] },
    isRecurring: false,
    transaction: {
      id: "e1",
      type: "expense",
      amountCents: 100,
      currency: "USD",
      category: "food",
      dateYmd: "2026-12-10",
      householdId: null,
      isPortfolio: false,
    },
  });
  assertEquals(queries.some((query) => query.table === "devices"), false);
});

Deno.test("the save that claims a completed receipt sends its summary", async () => {
  const { client, queries } = completedReceipt(null);
  await notifyActorAfterSave({
    supabase: client,
    userId: ACTOR,
    request: { kind: "group", idempotencyKeys: ["k1", "k2"] },
    isRecurring: false,
    transaction: {
      id: "e1",
      type: "expense",
      amountCents: 100,
      currency: "USD",
      category: "food",
      dateYmd: "2026-12-10",
      householdId: null,
      isPortfolio: false,
    },
  });
  // Delivery starts with the actor's devices; none are registered here.
  assertEquals(queries.some((query) => query.table === "devices"), true);
});

Deno.test("an incomplete receipt never claims its summary", async () => {
  const { client, queries } = fakeSupabase({
    expenses: () => ({ data: [], error: null }),
  });
  await notifyActorAfterSave({
    supabase: client,
    userId: ACTOR,
    request: { kind: "group", idempotencyKeys: ["k1", "k2"] },
    isRecurring: false,
    transaction: {
      id: "e1",
      type: "expense",
      amountCents: 100,
      currency: "USD",
      category: "food",
      dateYmd: "2026-12-10",
      householdId: null,
      isPortfolio: false,
    },
  });
  assertEquals(queries.map((query) => query.table), ["expenses"]);
});

const NOTIFICATION_LANGUAGES = [
  "de",
  "es",
  "fr",
  "it",
  "ja",
  "ko",
  "nl",
  "ur",
  "ru",
  "th",
  "uk",
  "zh",
  "zh_TW",
  "vi",
];

// Every catalog entry these confirmations render, including the reused wallet
// capture copy.
const CONFIRMATION_MESSAGE_KEYS = [
  "savedGotIt",
  "savedTitle",
  "savedAllTitle",
  "savedCountTitle",
  "savedExpenses",
  "savedIncome",
  "personalSpace",
  "monthIncome",
  "monthSpent",
  "monthLeftInBudget",
  "monthOverBudget",
  "pocketLeft",
  "budgetOver",
];

Deno.test("every confirmation message is translated for every app language", () => {
  const catalog = notificationMessages as Record<string, Record<string, string>>;
  const placeholders = (value: string) =>
    [...value.matchAll(/\{\d+\}/g)].map((match) => match[0]).sort();
  for (const key of CONFIRMATION_MESSAGE_KEYS) {
    const message = catalog[key];
    assert(message, `${key} is in the catalog`);
    for (const language of NOTIFICATION_LANGUAGES) {
      const translated = message[language] ?? "";
      assert(translated.trim().length > 0, `${key} has ${language} copy`);
      assertEquals(
        placeholders(translated),
        placeholders(message.en),
        `${key} ${language} keeps every value`,
      );
    }
  }
});

Deno.test("income confirmation is rendered in the recipient's language", () => {
  const message = buildIncomeNotificationMessage(createNotificationCopy("de"), {
    name: "Acme",
    amountCents: 250000,
    currency: "USD",
    category: "salary",
    householdId: null,
    spaceName: null,
    monthIncomeCents: 410000,
  });
  assertEquals(message.title, "Notiert: Acme, 2.500\u00a0$");
  assertEquals(
    message.body,
    "Gehalt · Persönlich\n4.100\u00a0$ Einnahmen bisher diesen Monat",
  );
});

Deno.test("summary is rendered in the recipient's language without plural guesses", () => {
  const message = buildTransactionSummaryMessage(createNotificationCopy("ru"), {
    transactions: [
      { type: "expense", amountCents: 1200, currency: "USD" },
      { type: "income", amountCents: 100000, currency: "USD" },
      { type: "expense", amountCents: 3320, currency: "USD" },
      { type: "expense", amountCents: 1000, currency: "EUR" },
    ],
    names: [],
    spaceNames: ["Личное"],
  });
  assertEquals(message.title, "Сохранено операций: 4");
  assertEquals(
    message.body,
    "Расходы: 3 · 45,20\u00a0$ + 10\u00a0€\nДоходы: 1 · 1\u00a0000\u00a0$\nЛичное",
  );
});
