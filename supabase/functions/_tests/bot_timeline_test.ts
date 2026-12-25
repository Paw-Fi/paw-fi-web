/// <reference lib="deno.ns" />

// What a person waits for between a message to a bot and its answer. The real
// webhook handlers run on a simulated clock (bot_timeline_harness.ts).

import {
  assert,
  assertEquals,
} from "https://deno.land/std@0.168.0/testing/asserts.ts";

import {
  e2e,
  groundingOf,
  type Json,
  operationsOf,
  SAVE_ARGS,
  SAVED_ID,
  SAVED_ROW,
  type SaveReply,
  type Scenario,
  USER_ID,
} from "./bot_e2e_harness.ts";
import { botTimeline } from "./bot_timeline_harness.ts";

const MERCHANT = "44444444-4444-4444-8444-444444444444";
const HOUSE = "33333333-3333-4333-8333-333333333333";
const WALLET = "22222222-2222-4222-8222-222222222222";
const channels = ["telegram", "whatsapp"] as const;

// The user has told Moneko which shop "Baluard" is.
const SHOP_TABLES: Scenario["tables"] = {
  merchant_user_overrides: [
    {
      merchant_id: MERCHANT,
      action: "map",
      evidence_type: "user_confirmed",
      normalized_pattern: "baluard",
      evidence_context_key: "merchant_text",
    },
  ],
  merchants: [
    {
      id: MERCHANT,
      canonical_name: "Baluard Barceloneta",
      domain: "baluard.example",
    },
  ],
};
const shopKey = (url: URL) =>
  url.pathname.endsWith("/rpc/merchant_resolution_descriptor_key")
    ? Response.json("baluard")
    : undefined;

const scenario = (extra: Partial<Scenario> = {}): Scenario => ({
  model: [{ calls: [{ name: "add_transaction", args: SAVE_ARGS }] }],
  verifier: [{ action: true, record: true }],
  tables: SHOP_TABLES,
  storedTables: ["merchant_user_overrides", "expenses"],
  ...extra,
});

const ONE_SECOND = {
  db: 100,
  http: 100,
  save: 1000,
  model: 1000,
};

/** The identity as the bot adds it to a stored transaction. */
const identityUpdate = (id: string) => ({
  merchant_id: MERCHANT,
  merchant_structured_name: "Baluard Barceloneta",
  where: {
    id,
    user_id: USER_ID,
    merchant: "Baluard",
    "user_overrides->>merchant_auto_resolution_blocked": "true",
  },
});
const identityUpdates = (
  writes: Array<{ row: Json; where: Record<string, string> }>,
) =>
  writes.map(({ row, where }) => ({
    merchant_id: row.merchant_id,
    merchant_structured_name: row.merchant_structured_name,
    where,
  }));

for (const channel of channels) {
  e2e(
    `${channel}: a payment is saved and answered without waiting for its shop, which is added right after`,
    async () => {
      const run = await botTimeline({
        channel,
        scenario: scenario(),
        takes: ONE_SECOND,
        approvesMerchant: () => true,
        intercept: shopKey,
      });
      const [save] = run.outcome.saveCalls;
      assertEquals(save.merchant, "Baluard");
      assertEquals(save.merchantAutoResolutionBlocked, true);
      assertEquals("merchantId" in save, false);
      // The save waits for one model call, the reply for nothing after it.
      assertEquals(run.at("save-expense"), run.at("model chat")! + 1000);
      assertEquals(run.at("reply"), run.at("save-expense done"));
      // The shop costs the model call it always did, and the row gets it.
      assertEquals(run.count("model merchantSource"), 1);
      assert(run.at("model merchantSource")! >= run.at("save-expense done")!);
      assertEquals(identityUpdates(run.outcome.rowWrites), [
        identityUpdate(SAVED_ID),
      ]);
      // The reply and the record of the turn are the usual ones.
      const [reply] =
        channel === "telegram"
          ? run.outcome.telegramMessages
          : run.outcome.whatsappMessages;
      assert(reply.includes("· Baluard ·"), reply);
      const assistant = run.outcome.assistantRows.at(-1);
      assertEquals(operationsOf(assistant), ["add_transaction:succeeded"]);
      assertEquals(groundingOf(assistant).saved_transaction_ids, [SAVED_ID]);
    },
  );

  e2e(
    `${channel}: two database calls in a row before the save, none between the save and the reply`,
    async () => {
      const run = await botTimeline({
        channel,
        scenario: scenario(),
        // A model call long enough that WhatsApp does not answer in its webhook.
        takes: { db: 1000, model: 1500 },
      });
      assertEquals(run.at("model chat"), 2000);
      assertEquals(run.at("save-expense"), 3500);
      assertEquals(run.at("reply"), 3500);
      // The turn is marked done only once its rows and its state are stored.
      assertEquals(run.at("PATCH idempotency_keys"), 5500);
      assertEquals(run.count("POST chat_messages"), 2);
      assertEquals(run.outcome.sessionWrites.length, 1);
    },
  );
}

e2e(
  "a shop the check does not confirm leaves the saved payment as it is",
  async () => {
    const run = await botTimeline({
      scenario: scenario(),
      takes: ONE_SECOND,
      approvesMerchant: () => false,
      intercept: shopKey,
    });
    assertEquals(run.count("model merchantSource"), 1);
    assertEquals(run.outcome.rowWrites, []);
  },
);

e2e("a refused save asks no model about its shop", async () => {
  const run = await botTimeline({
    scenario: scenario({
      saveExpense: {
        status: 422,
        body: { success: false, code: "VALIDATION_ERROR", error: "Refused" },
      },
    }),
    takes: ONE_SECOND,
    approvesMerchant: () => true,
    intercept: shopKey,
  });
  assertEquals(run.outcome.saveCalls.length, 1);
  assertEquals(run.count("model merchantSource"), 0);
  assertEquals(run.outcome.rowWrites, []);
});

e2e(
  "a save confirmed only by its repeat is sent unchanged and gets its shop once",
  async () => {
    const run = await botTimeline({
      scenario: scenario({
        saveExpense: [
          { status: 500, body: { success: false, error: "unavailable" } },
          {
            status: 200,
            body: { success: true, data: SAVED_ROW, duplicate: true },
          },
        ],
      }),
      takes: ONE_SECOND,
      approvesMerchant: () => true,
      intercept: shopKey,
    });
    const [first, second] = run.outcome.saveCalls;
    assertEquals(run.outcome.saveCalls.length, 2);
    assertEquals(second.idempotencyKey, first.idempotencyKey);
    assertEquals(
      second.merchantAutoResolutionBlocked,
      first.merchantAutoResolutionBlocked,
    );
    assertEquals(run.count("model merchantSource"), 1);
    assertEquals(identityUpdates(run.outcome.rowWrites), [
      identityUpdate(SAVED_ID),
    ]);
  },
);

e2e(
  "a recurring payment still carries its shop, which its later payments take over",
  async () => {
    const run = await botTimeline({
      scenario: scenario({
        model: [
          {
            calls: [
              {
                name: "add_transaction",
                args: {
                  ...SAVE_ARGS,
                  is_recurring: true,
                  frequency: "monthly",
                },
              },
            ],
          },
        ],
      }),
      takes: ONE_SECOND,
      approvesMerchant: () => true,
      intercept: shopKey,
    });
    const [save] = run.outcome.saveCalls;
    assertEquals(save.isRecurring, true);
    assertEquals(save.merchantId, MERCHANT);
    assertEquals("merchantAutoResolutionBlocked" in save, false);
    assertEquals(run.count("model merchantSource"), 1);
    assertEquals(run.outcome.rowWrites, []);
  },
);

e2e(
  "with the category resolver switched on a save still carries its shop",
  async () => {
    Deno.env.set("CATEGORY_RESOLVER_MODE", "on");
    try {
      const run = await botTimeline({
        scenario: scenario(),
        takes: ONE_SECOND,
        approvesMerchant: () => true,
        intercept: shopKey,
      });
      assertEquals(run.outcome.saveCalls[0].merchantId, MERCHANT);
      assertEquals(run.outcome.rowWrites, []);
    } finally {
      Deno.env.delete("CATEGORY_RESOLVER_MODE");
    }
  },
);

e2e(
  "a shop lookup that fails never makes another change of the message look unconfirmed",
  async () => {
    const run = await botTimeline({
      scenario: scenario({
        model: [
          {
            calls: [
              { name: "add_transaction", args: SAVE_ARGS },
              {
                name: "create_wallet",
                args: { name: "Viaje", currency: "EUR", request_item: 2 },
              },
            ],
          },
        ],
        functions: {
          "save-wallet": {
            status: 200,
            body: {
              success: true,
              data: { id: WALLET, name: "Viaje", currency: "EUR" },
            },
          },
        },
      }),
      // The lookup would fail while the wallet is being created.
      takes: { ...ONE_SECOND, merchantSource: 100 },
      approvesMerchant: () => true,
      intercept: (url) =>
        url.pathname.endsWith("/rpc/merchant_resolution_descriptor_key")
          ? Response.json({ message: "unavailable" }, { status: 503 })
          : undefined,
    });
    assertEquals(operationsOf(run.outcome.assistantRows.at(-1)), [
      "add_transaction:succeeded",
      "create_wallet:succeeded",
    ]);
    assertEquals(run.outcome.rowWrites, []);
  },
);

const modelCall = (name: string, args: Json) =>
  Response.json({
    candidates: [
      {
        content: { role: "model", parts: [{ functionCall: { name, args } }] },
      },
    ],
  });

for (const channel of channels) {
  e2e(
    `${channel}: a photo's shop is checked while its category is decided, with the same draft`,
    async () => {
      let draft = "";
      const run = await botTimeline({
        channel,
        text: "",
        photo: true,
        scenario: scenario({
          model: [
            {
              calls: [
                {
                  name: "analyze_expense",
                  args: { media: { kind: "image", index: 0 } },
                },
              ],
            },
            { reply: { kind: "clarification", text: "¿Lo guardo?" } },
          ],
          verifier: [{ action: false, record: false }],
        }),
        takes: {
          ...ONE_SECOND,
          analysis: 4000,
          categories: 1500,
          merchantSource: 2000,
        },
        approvesMerchant: () => true,
        intercept: (url, { body }) => {
          if (/^\/file\/bot|\/Media\//.test(url.pathname)) {
            return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), {
              headers: { "Content-Type": "image/jpeg" },
            });
          }
          if (JSON.stringify(body.contents ?? "").includes("functionResponse")) {
            draft = JSON.stringify(body.contents);
          }
          const tools = JSON.stringify(body.tools ?? "");
          if (tools.includes('"categorize_transactions"')) {
            return modelCall("categorize_transactions", {
              categories: ["groceries"],
            });
          }
          if (
            tools.includes('"add_transactions"') &&
            !tools.includes('"add_transactions_batch"')
          ) {
            return modelCall("add_transactions", {
              items: [
                {
                  type: "expense",
                  amount: 12.4,
                  category: "other",
                  currency: "EUR",
                  currencySource: "stated",
                  date: "2026-11-17",
                  description: "Compra",
                  // The chat remembers what it checked, and the tests above
                  // and below are about "Baluard".
                  merchant: "Forn Baluard",
                },
              ],
            });
          }
          return shopKey(url);
        },
      });
      assertEquals(
        ["analysis", "categories", "merchantSource"].map((question) =>
          run.count(`model ${question}`),
        ),
        [1, 1, 1],
      );
      const categoriesAt = run.at("model categories")!;
      assertEquals(run.at("model merchantSource"), categoriesAt);
      // The shop check takes longer; the bot reads the draft right after it.
      const chats = run.events.filter(({ name }) => name === "model chat");
      assertEquals(chats.length, 2);
      assert(chats[1].at < categoriesAt + 2000 + 1500);
      for (const known of ["12.4", "groceries", "Baluard Barceloneta"]) {
        assert(draft.includes(known), `${known} is missing in the draft`);
      }
    },
  );
}

const ids = [1, 2, 3, 4, 5].map(
  (n) => `${n}0000000-0000-4000-8000-000000000000`,
);
const batchReply = (failed: number[] = []): SaveReply => ({
  status: 200,
  body: {
    success: failed.length === 0,
    summary: { total: 5, succeeded: 5 - failed.length, failed: failed.length },
    results: ids.map((id, index) =>
      failed.includes(index)
        ? { id: "", index, type: "expense", success: false, error: "Refused" }
        : {
            id,
            index,
            type: "expense",
            success: true,
            data: { ...SAVED_ROW, id, amount_cents: (index + 1) * 100 },
          },
    ),
  },
});
const batchOf = (rows: Json[]): Partial<Scenario> => ({
  model: [
    {
      calls: [
        {
          name: "add_transactions_batch",
          args: { space_id: HOUSE, transactions: rows },
        },
      ],
    },
    { reply: { kind: "clarification", text: "¿Con qué cartera?" } },
  ],
  spaces: [{ household_id: HOUSE, name: "Casa", is_portfolio: false }],
  tables: {
    ...SHOP_TABLES,
    household_members: [{ id: "m", household_id: HOUSE, user_id: USER_ID }],
    accounts: [
      {
        id: WALLET,
        name: "Principal",
        currency: "EUR",
        household_id: HOUSE,
        user_id: USER_ID,
        is_archived: false,
      },
    ],
  },
});
const batchRow = (index: number, extra: Json = {}): Json => ({
  ...SAVE_ARGS,
  amount: index + 1,
  wallet_name: "Principal",
  ...extra,
});

for (const channel of channels) {
  e2e(
    `${channel}: five payments wait no longer than one, and each gets its shop afterwards`,
    async () => {
      const run = await botTimeline({
        channel,
        scenario: scenario({
          ...batchOf([0, 1, 2, 3, 4].map((index) => batchRow(index))),
          saveBatch: batchReply(),
        }),
        takes: ONE_SECOND,
        approvesMerchant: () => true,
        intercept: shopKey,
      });
      const [batch] = run.outcome.batchCalls;
      const rows = batch.transactions as Json[];
      assertEquals(
        rows.map((row) => row.amount),
        [1, 2, 3, 4, 5],
      );
      assertEquals(new Set(rows.map((row) => row.idempotencyKey)).size, 5);
      assertEquals(
        rows.map((row) => row.accountId),
        ids.map(() => WALLET),
      );
      // The model call, the membership and the wallets, which are read together.
      assertEquals(
        run.at("save-transactions-batch"),
        run.at("model chat")! + 1000 + 200,
      );
      assertEquals(run.at("reply"), run.at("save-transactions-batch done"));
      assertEquals(run.count("model merchantSource"), 5);
      assertEquals(
        identityUpdates(run.outcome.rowWrites).sort((a, b) =>
          a.where.id.localeCompare(b.where.id),
        ),
        ids.map(identityUpdate),
      );
    },
  );
}

e2e(
  "three payments of a shop nobody has looked up before each get it, from one search",
  async () => {
    // The search cache as the database keeps it: one search at a time.
    let searching = false;
    let found: unknown = null;
    let searches = 0;
    Deno.env.set("LOGO_DEV_SECRET_KEY", "test-key");
    try {
      const run = await botTimeline({
        scenario: scenario({
          ...batchOf([0, 1, 2].map((index) => batchRow(index))),
          tables: {
            ...batchOf([]).tables,
            merchant_user_overrides: [],
          },
          saveBatch: batchReply(),
        }),
        // A search that takes longer than anybody waits for somebody else's.
        takes: { ...ONE_SECOND, db: 20, http: 2000 },
        approvesMerchant: () => true,
        intercept: (url, { body }) => {
          if (url.hostname.endsWith("logo.dev")) {
            searches += 1;
            return Response.json([
              { name: "Baluard Barceloneta", domain: "baluard.example" },
            ]);
          }
          const name = url.pathname.split("/").pop();
          if (name === "merchant_search_cache") {
            return Response.json(found ? { candidates: found } : null);
          }
          if (name === "claim_merchant_search_refresh") {
            const claimed = !searching && !found;
            searching ||= claimed;
            return Response.json(claimed);
          }
          if (name === "complete_merchant_search_refresh") {
            found = body.p_candidates;
          }
          if (name?.endsWith("_merchant_search_refresh")) searching = false;
          if (name?.includes("_merchant_search_")) return Response.json(true);
          if (JSON.stringify(body.tools ?? "").includes("choose_merchant")) {
            return modelCall("choose_merchant_candidate", {
              hasConfidentMatch: true,
              selectedDomain: "baluard.example",
            });
          }
          return shopKey(url);
        },
      });
      assertEquals(searches, 1);
      assertEquals(
        identityUpdates(run.outcome.rowWrites),
        ids.slice(0, 3).map(identityUpdate),
      );
    } finally {
      Deno.env.delete("LOGO_DEV_SECRET_KEY");
    }
  },
);

e2e("rows of a list that were not stored are not looked up", async () => {
  const run = await botTimeline({
    scenario: scenario({
      ...batchOf([0, 1, 2, 3, 4].map((index) => batchRow(index))),
      saveBatch: batchReply([1, 3]),
    }),
    takes: ONE_SECOND,
    approvesMerchant: () => true,
    intercept: shopKey,
  });
  assertEquals(run.count("model merchantSource"), 3);
  assertEquals(run.outcome.rowWrites.map(({ where }) => where.id).sort(), [
    ids[0],
    ids[2],
    ids[4],
  ]);
});

e2e(
  "the first row that cannot be saved as asked decides, and nothing is saved",
  async () => {
    const told: string[] = [];
    const run = await botTimeline({
      scenario: scenario({
        ...batchOf([
          batchRow(0),
          batchRow(1, { wallet_name: "Ninguna" }),
          // Refused without a read, so long before the second row.
          { ...SAVE_ARGS, amount: 0 },
        ]),
        saveBatch: batchReply(),
      }),
      takes: ONE_SECOND,
      approvesMerchant: () => true,
      intercept: (url, { body }) => {
        const contents = (body.contents ?? []) as Array<{
          parts?: Array<{
            functionResponse?: { response?: { error?: string } };
          }>;
        }>;
        const error = contents.at(-1)?.parts?.[0]?.functionResponse?.response
          ?.error;
        if (error) told.push(error);
        return shopKey(url);
      },
    });
    assertEquals(run.outcome.batchCalls, []);
    assertEquals(run.count("model merchantSource"), 0);
    const [operation] = groundingOf(run.outcome.assistantRows.at(-1))
      .operations as Json[];
    assertEquals(operation.tool, "add_transactions_batch");
    assertEquals(operation.outcome, "failed");
    assertEquals(told.length, 1);
    assert(told[0].includes("'Ninguna' was not found"), told[0]);
  },
);

for (const channel of channels) {
  const photo = scenario({
    model: [
      {
        calls: [
          {
            name: "analyze_expense",
            args: { media: { kind: "image", index: 0 } },
          },
        ],
      },
      { reply: { kind: "clarification", text: "¿La envías otra vez?" } },
    ],
  });
  const isFile = (url: URL) =>
    url.pathname.startsWith("/file/bot") || url.pathname.includes("/Media/");

  e2e(
    `${channel}: a photo is downloaded once, while the model reads the message`,
    async () => {
      let downloads = 0;
      const run = await botTimeline({
        channel,
        text: "",
        photo: true,
        scenario: photo,
        takes: ONE_SECOND,
        intercept: (url) => {
          if (!isFile(url)) return undefined;
          downloads += 1;
          return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), {
            headers: { "Content-Type": "image/jpeg" },
          });
        },
      });
      assertEquals(downloads, 1);
      assertEquals(run.outcome.analysisRequests[0].inlineMimeTypes, [
        "image/jpeg",
      ]);
      // The analysis starts with the model's answer, not after a download.
      assertEquals(run.at("model analysis"), run.at("model chat")! + 1000);
    },
  );

  e2e(
    `${channel}: a photo that could not be fetched ahead is fetched when it is needed`,
    async () => {
      let downloads = 0;
      const run = await botTimeline({
        channel,
        text: "",
        photo: true,
        scenario: photo,
        takes: ONE_SECOND,
        intercept: (url) => {
          if (!isFile(url)) return undefined;
          downloads += 1;
          return downloads === 1
            ? new Response("busy", { status: 503 })
            : new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), {
                headers: { "Content-Type": "image/jpeg" },
              });
        },
      });
      assertEquals(downloads, 2);
      assertEquals(run.outcome.analysisRequests[0].inlineMimeTypes, [
        "image/jpeg",
      ]);
    },
  );
}
