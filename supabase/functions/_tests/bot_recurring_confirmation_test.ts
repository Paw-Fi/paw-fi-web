/// <reference lib="deno.ns" />

// A recurring payment confirmed through the bot is stored as the apps store
// it: with the split, the payer and the texts of its series (release audit
// M-32, L-15). The confirmation itself creates only what it is sent.

// deno-lint-ignore-file no-explicit-any

import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { executeManageRecurringTool } from "../shared/bot/recurring-tool.ts";

const ME = "11111111-1111-4111-8111-111111111111";
const BOB = "bbbbbbbb-1111-4111-8111-111111111111";
const SPACE = "44444444-4444-4444-8444-444444444444";
const GROUP = "55555555-5555-4555-8555-555555555555";

const SERIES = {
  id: "22222222-2222-4222-8222-222222222222",
  household_id: SPACE,
  split_group_id: GROUP as string | null,
  account_id: null,
  amount_cents: 90000,
  currency: "EUR",
  raw_text: "家賃",
  merchant: "Hausverwaltung Süd",
  type: "expense",
};

/** Bob pays 900 and owes 600 of it himself. */
const twoToOne = {
  expense_split_groups: [
    { id: GROUP, split_type: "percentage", payer_user_id: BOB },
  ],
  expense_split_lines: [
    { split_group_id: GROUP, user_id: ME, amount_cents: 30000 },
    { split_group_id: GROUP, user_id: BOB, amount_cents: 60000 },
  ],
};

/** Confirms the payment of 1 December; what the confirmation was sent. */
async function confirm(
  args: Record<string, unknown> = {},
  options: {
    series?: Partial<typeof SERIES>;
    tables?: Record<string, any[]>;
    failingTable?: string;
    isPortfolio?: boolean;
  } = {},
) {
  const series = { ...SERIES, ...options.series };
  const tables: Record<string, any[]> = {
    household_members: [ME, BOB].map((user_id) => ({
      user_id,
      household_id: SPACE,
    })),
    users: [
      { id: ME, full_name: "Ana" },
      { id: BOB, full_name: "Bob" },
    ],
    ...twoToOne,
    ...options.tables,
  };
  const from = (table: string) => {
    let rows = tables[table] ?? [];
    const answer = () =>
      table === options.failingTable
        ? { data: null, error: { message: "timeout" } }
        : { data: rows, error: null };
    const query: any = {
      select: () => query,
      order: () => query,
      in: (column: string, values: unknown[]) => {
        rows = rows.filter((row) => values.includes(row[column]));
        return query;
      },
      eq: (column: string, value: unknown) => {
        rows = rows.filter((row) => row[column] === value);
        return query;
      },
      maybeSingle: () => {
        const { data, error } = answer();
        return Promise.resolve({ data: data?.[0] ?? null, error });
      },
      then: (done: any, failed: any) =>
        Promise.resolve(answer()).then(done, failed),
    };
    return query;
  };
  const sent: any[] = [];
  const invoke = (name: string, { body }: any) => {
    const data = name === "recurring-read"
      ? series
      : name === "list-recurring-occurrences"
      ? {
        items: [
          {
            scheduled_occurrence_date: "2026-12-01",
            status: "pending",
            amount_cents: series.amount_cents,
            currency: series.currency,
          },
        ],
      }
      : {};
    if (name === "confirm-recurring-occurrence") sent.push(body);
    return Promise.resolve({ data: { success: true, data }, error: null });
  };
  const result = await executeManageRecurringTool({
    supabase: { from, functions: { invoke } } as any,
    internalFunctionKey: "internal-key",
    userId: ME,
    userCurrency: "EUR",
    userTimezone: "UTC",
    userMessageContent: "家賃を払った",
    args: {
      action: "confirm_occurrence",
      recurring_id: series.id,
      scheduled_occurrence_date: "2026-12-01",
      paid_date: "2026-12-02",
      amount: series.amount_cents / 100,
      ...args,
    },
    spaceMap: new Map([
      [
        SPACE,
        {
          id: SPACE,
          name: "Home",
          isPortfolio: options.isPortfolio === true,
        },
      ],
    ]),
    lastListedTransactions: [],
    logPrefix: "test-bot",
  });
  return { result: result as Record<string, any>, sent };
}

const inAmounts = (me: number, bob: number) => ({
  splitType: "amount",
  memberSplits: [
    { userId: ME, amount: me },
    { userId: BOB, amount: bob },
  ],
});

Deno.test("a payment of a split series is split as the series is", async () => {
  const { sent, result } = await confirm();
  assertEquals(sent.length, 1, JSON.stringify(result));
  assertEquals(sent[0].customSplits, inAmounts(300, 600));
  assertEquals(sent[0].payerUserId, BOB);

  // Another amount is shared in the series' proportions, to the cent.
  const dearer = await confirm({ amount: 1000 });
  assertEquals(dearer.sent[0].customSplits, inAmounts(333.33, 666.67));

  // The confirmation divides an equal split itself.
  const equal = await confirm(
    {},
    {
      tables: {
        ...twoToOne,
        expense_split_groups: [
          { id: GROUP, split_type: "equal", payer_user_id: BOB },
        ],
      },
    },
  );
  assertEquals(equal.sent[0].customSplits, {
    splitType: "equal",
    memberSplits: [{ userId: ME }, { userId: BOB }],
  });

  // The user can name who paid this one.
  const paidByMe = await confirm({ payer_name: "me" });
  assertEquals(paidByMe.sent[0].customSplits, inAmounts(300, 600));
  assertEquals(paidByMe.sent[0].payerUserId, ME);
});

Deno.test("a series without a split of an expense sends none", async () => {
  for (
    const options of [
      { series: { split_group_id: null } },
      { series: { type: "income" } },
      { isPortfolio: true },
    ]
  ) {
    const { sent } = await confirm({}, options);
    assertEquals(
      [sent[0].customSplits, sent[0].payerUserId],
      [undefined, undefined],
      JSON.stringify(options),
    );
  }
});

Deno.test(
  "a payment whose split cannot be read is not confirmed without it",
  async () => {
    for (const failingTable of Object.keys(twoToOne)) {
      const { sent, result } = await confirm({}, { failingTable });
      assertEquals(sent, []);
      assertEquals(
        [result.code, result.error_kind],
        ["SPLIT_LOOKUP_FAILED", "failure"],
        failingTable,
      );
    }
    const { sent } = await confirm({}, { tables: { expense_split_lines: [] } });
    assertEquals(sent, []);
  },
);

Deno.test("a split the user states is sent in amounts of the payment", async () => {
  const split = (me: Record<string, number>, bob: Record<string, number>) => ({
    member_splits: [
      { member_name: "me", ...me },
      { member_name: "Bob", ...bob },
    ],
  });
  for (
    const [args, expected] of [
      [split({ percentage: 70 }, { percentage: 30 }), inAmounts(630, 270)],
      [split({ shares: 1 }, { shares: 2 }), inAmounts(300, 600)],
      [split({ shares: 1 }, { shares: 0 }), inAmounts(900, 0)],
      [split({ amount: 850 }, { amount: 50 }), inAmounts(850, 50)],
      // A cent short: the confirmation takes the exact total only.
      [
        { amount: 100, ...split({ amount: 33.33 }, { amount: 66.66 }) },
        inAmounts(33.33, 66.67),
      ],
    ] as Array<[Record<string, unknown>, unknown]>
  ) {
    for (const split_group_id of [GROUP, null]) {
      const { sent, result } = await confirm(args, {
        series: { split_group_id },
      });
      assertEquals(sent.length, 1, JSON.stringify(result));
      assertEquals(sent[0].customSplits, expected, JSON.stringify(args));
    }
  }
});

Deno.test("a payment keeps the texts of its series unless the user gives others", async () => {
  const texts = async (...args: Parameters<typeof confirm>) => {
    const { sent } = await confirm(...args);
    return [sent[0].description, sent[0].merchant];
  };
  assertEquals(await texts(), ["家賃", "Hausverwaltung Süd"]);
  // An argument the model leaves empty names nothing.
  assertEquals(
    await texts({ description: "", merchant: "" }),
    ["家賃", "Hausverwaltung Süd"],
  );
  assertEquals(
    await texts({ description: "إيجار ديسمبر", merchant: "Иванов" }),
    ["إيجار ديسمبر", "Иванов"],
  );
  assertEquals(
    await texts({}, { series: { raw_text: undefined, merchant: undefined } }),
    [undefined, undefined],
  );
});
