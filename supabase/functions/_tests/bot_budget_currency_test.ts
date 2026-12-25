/// <reference lib="deno.ns" />

// A budget is stored in the currency the user names, as the apps store it.
// Until 6.0.5 the budget tools had no currency, so "set my budget to 500
// euros" was saved in the user's default currency (release audit M-30).

import {
  assert,
  assertEquals,
} from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  e2e,
  type Json,
  loadWebhookHandler,
  type Outcome,
  type Scenario,
  WEBHOOK_SECRET,
  type WebhookHandler,
  withBotBackend,
} from "./bot_e2e_harness.ts";

let telegram: WebhookHandler | null = null;
let nextId = 61000;

async function turn(scenario: Scenario, text: string): Promise<Outcome> {
  return await withBotBackend(
    { storedTables: ["budgets", "budget_envelopes"], ...scenario },
    async () => {
      telegram ??= await loadWebhookHandler("../telegram-ai-bot/index.ts");
      const id = nextId++;
      const response = await telegram(
        new Request("https://bot.test.invalid/telegram-ai-bot", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Telegram-Bot-Api-Secret-Token": WEBHOOK_SECRET,
          },
          body: JSON.stringify({
            update_id: id,
            message: {
              message_id: id,
              text,
              chat: { id: 616161, type: "private" },
              from: { id: 616161, language_code: "ja" },
            },
          }),
        }),
      );
      assertEquals(response.status, 200);
      await response.body?.cancel();
    },
  );
}

/** One call of a budget tool, with the reply that follows it. */
const calling = (
  name: string,
  args: Json,
  preferredCurrency: string | null = "USD",
  more: Partial<Scenario> = {},
): Scenario => ({
  model: [
    { calls: [{ name, args: { request_item: 1, ...args } }] },
    { reply: { kind: "conversation", text: "…" } },
  ],
  verifier: [{}],
  preferredCurrency,
  ...more,
});

const stated = (currency: string, evidence: string): Json => ({
  currency,
  currency_source: "stated",
  currency_evidence: evidence,
});

/** Table, currency and total of every budget and Pocket written. */
const stored = (outcome: Outcome) =>
  outcome.rowWrites.map(({ table, row }) => [
    table,
    row.currency,
    ...(table === "budgets" ? [row.total_budget_cents] : [row.name]),
  ]);

const pendingBudget = (outcome: Outcome): Json | undefined =>
  outcome.sessionWrites
    .map(
      (write) =>
        ((write.system_prompt as Json | null)?.moneko_state as Json | undefined)
          ?.pending_budget as Json | undefined,
    )
    .findLast((draft) => draft !== undefined);

const pending = (currency: string): Partial<Scenario> => ({
  sessionState: {
    moneko_state: {
      pending_budget: {
        amount: 500,
        currency,
        date: "2026-12-20",
        period_month: "2026-12-01",
        household_id: null,
        created_at: new Date().toISOString(),
      },
    },
  },
});

e2e("a budget is stored in the currency the user names", async () => {
  for (
    const [text, currency, evidence] of [
      ["今月の予算を500ユーロに設定して", "EUR", "ユーロ"],
      ["اضبط ميزانيتي على 500 يورو", "EUR", "يورو"],
      ["मेरा बजट 500 यूरो कर दो", "EUR", "यूरो"],
      ["поставь бюджет 500 €", "EUR", "€"],
      ["把这个月的预算设为500加元", "CAD", "加元"],
    ] as const
  ) {
    const outcome = await turn(
      calling("set_budget", {
        amount: 500,
        ...stated(currency, evidence),
        pockets: [{ name: "食費", percentage: 40 }],
      }),
      text,
    );
    assertEquals(
      stored(outcome),
      [
        ["budgets", currency, 50000],
        ["budget_envelopes", currency, "食費"],
      ],
      text,
    );
  }
});

e2e("a budget without a currency is stored in the user's own", async () => {
  for (const args of [{ currency_source: "default" }, {}]) {
    const outcome = await turn(
      calling("set_budget", { amount: 500, ...args }, "MXN"),
      "今月の予算を500に設定して",
    );
    assertEquals(stored(outcome), [["budgets", "MXN", 50000]]);
  }
});

e2e(
  "a sign several currencies share is read like a transaction's",
  async () => {
    const dollars = { amount: 500, ...stated("USD", "$500") };
    // The user's own currency is written with it.
    assertEquals(
      stored(await turn(calling("set_budget", dollars, "CAD"), "予算 $500")),
      [["budgets", "CAD", 50000]],
    );
    // It is not: the bot asks and stores nothing.
    const asked = await turn(
      calling("set_budget", dollars, "EUR"),
      "予算 $500",
    );
    assertEquals(stored(asked), []);
    assert(asked.modelPrompts.length === 2, "the model was told and could ask");
  },
);

e2e(
  "a currency that cannot be told is asked about, never replaced",
  async () => {
    for (const tool of ["draft_budget", "set_budget", "confirm_budget"]) {
      const outcome = await turn(
        calling(tool, {
          amount: 500,
          currency_source: "unresolved",
          currency_evidence: "クローネ",
        }),
        "予算を500クローネにして",
      );
      assertEquals(
        [stored(outcome), pendingBudget(outcome)],
        [[], undefined],
        tool,
      );
    }
  },
);

e2e(
  "a draft keeps the currency it was made in until the user names another",
  async () => {
    const drafted = await turn(
      calling("draft_budget", { amount: 500, ...stated("EUR", "ユーロ") }),
      "予算を500ユーロで考えて",
    );
    assertEquals(stored(drafted), []);
    assertEquals(pendingBudget(drafted)?.currency, "EUR");

    for (const tool of ["confirm_budget", "set_budget"]) {
      const confirm = (args: Json, text: string) =>
        turn(
          calling(
            tool,
            { ...(tool === "set_budget" ? { amount: 500 } : {}), ...args },
            "USD",
            pending("EUR"),
          ),
          text,
        );
      // The second one fills in the user's default, which nobody asked for.
      for (const currency of [{}, { currency: "USD" }]) {
        assertEquals(
          stored(
            await confirm({ ...currency, currency_source: "default" }, "はい"),
          ),
          [["budgets", "EUR", 50000]],
          tool,
        );
      }
      assertEquals(
        stored(await confirm(stated("GBP", "ポンド"), "はい、でもポンドで")),
        [["budgets", "GBP", 50000]],
        tool,
      );
    }
  },
);

// "1 %" became the whole budget: 1 and less was taken for a fraction (L-17).
e2e("a Pocket's share is stored in the percent the user gave", async () => {
  const outcome = await turn(
    calling(
      "set_budget",
      {
        amount: 500,
        currency_source: "default",
        pockets: [
          { name: "寄付", percentage: 1 },
          { name: "手数料", percentage: 0.5 },
          { name: "食費", percentage: 40 },
        ],
      },
      "USD",
      { storedTables: ["budgets", "budget_envelopes", "envelope_allocations"] },
    ),
    "今月の予算は500。寄付1%、手数料0.5%、食費40%",
  );
  const written = (table: string, column: string) =>
    outcome.rowWrites
      .filter((write) => write.table === table)
      .map(({ row }) => row[column]);
  assertEquals(
    written("budget_envelopes", "budget_percentage"),
    [1, 0.5, 40],
  );
  assertEquals(
    written("envelope_allocations", "amount_cents"),
    [500, 250, 20000],
  );
});

// Two budgets of one month, one per currency, each with its own Pocket.
const twoBudgets: Partial<Scenario> = {
  tables: {
    budgets: ["USD", "EUR"].map((currency) => ({
      id: `budget-${currency}`,
      currency,
      total_budget_cents: 100000,
    })),
    budget_envelopes: ["USD", "EUR"].map((currency) => ({
      id: `food-${currency}`,
      budget_id: `budget-${currency}`,
      name: "食費",
      currency,
      budget_percentage: 0,
      budget_amount_cents: 40000,
    })),
  },
};

e2e(
  "a Pocket is deleted from the budget of the currency the user names",
  async () => {
    for (
      const [args, id] of [
        [{}, "food-USD"],
        [{ currency: "EUR" }, "food-EUR"],
        [{ currency: "€" }, "food-EUR"],
        [{ currency: "$" }, "food-USD"],
      ] as const
    ) {
      const outcome = await turn(
        calling("delete_pocket", { name: "食費", ...args }, "USD", twoBudgets),
        "食費を消して",
      );
      assertEquals(
        outcome.rowWrites.map(({ method, where }) => [method, where.id]),
        [["DELETE", id]],
        JSON.stringify(args),
      );
    }
    const asked = await turn(
      calling(
        "delete_pocket",
        { name: "食費", currency: "kr" },
        "USD",
        twoBudgets,
      ),
      "クローネの食費を消して",
    );
    assertEquals(asked.rowWrites, []);
  },
);
