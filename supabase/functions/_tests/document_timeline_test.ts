/// <reference lib="deno.ns" />

// What a person waits for between sending a document and its transactions. The
// real analyze-expense handler runs on a simulated clock
// (bot_timeline_harness.ts).

import {
  assert,
  assertEquals,
} from "https://deno.land/std@0.168.0/testing/asserts.ts";

import { runEnrichedTransactionAnalysis } from "../shared/analyzed-merchant-enrichment.ts";
import { type Json, type Scenario, USER_ID } from "./bot_e2e_harness.ts";
import {
  handlerOf,
  modelText,
  timeline,
  type Timeline,
  type TimelineParams,
} from "./bot_timeline_harness.ts";

const MERCHANT = "44444444-4444-4444-8444-444444444444";
const SHOP: Scenario["tables"] = {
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
    { id: MERCHANT, canonical_name: "Baluard", domain: "baluard.example" },
  ],
};
const TAKES = {
  db: 100,
  http: 100,
  analysis: 4000,
  categories: 1500,
  merchantSource: 2500,
};

const ROWS = [1, 2].map((day) => ({
  type: "expense",
  amount: day * 10,
  category: "other",
  currency: "EUR",
  currencySource: "stated",
  currencyEvidence: "EUR",
  date: `2026-11-1${day}`,
  description: `Compra ${day}`,
  merchant: "Baluard",
}));
const PDF = btoa("%PDF-1.4\n%%EOF");
const CSV = btoa(
  "Date;Description;Amount;Currency;Merchant\n" +
    "2026-11-11;Compra 1;-10,00;EUR;Baluard\n" +
    "2026-11-12;Compra 2;-20,00;EUR;Baluard\n",
);

/** A model that reads ROWS from any document and calls all of it groceries. */
const model: TimelineParams["intercept"] = (url, { body }) => {
  if (url.pathname.endsWith("/rpc/merchant_resolution_descriptor_key")) {
    return Response.json("baluard");
  }
  if (url.hostname !== "aiplatform.googleapis.com") return undefined;
  const prompt = JSON.stringify(body);
  if (prompt.includes("universal PDF document analysis engine")) {
    return modelText({
      document_type: "receipt",
      language: "es",
      confidence: 0.95,
      summary: "",
      data: {},
      anomalies: ["a note about the document"],
      items: ROWS,
      metadata: { currencies_detected: ["EUR"] },
    });
  }
  if (prompt.includes("extraction engine for bank statements")) {
    return modelText({ transactions: ROWS });
  }
  if (prompt.includes('"categorize_transactions"')) {
    const contents = body.contents as Array<{ parts: Array<{ text: string }> }>;
    const { transactions } = JSON.parse(contents[0].parts[0].text) as {
      transactions: unknown[];
    };
    const part = {
      functionCall: {
        name: "categorize_transactions",
        args: { categories: transactions.map(() => "groceries") },
      },
    };
    return Response.json({
      candidates: [{ content: { role: "model", parts: [part] } }],
    });
  }
  return undefined;
};

const params = (extra: Partial<TimelineParams> = {}): TimelineParams => ({
  scenario: {
    model: [],
    verifier: [],
    tables: SHOP,
    storedTables: ["merchant_user_overrides"],
  },
  takes: TAKES,
  approvesMerchant: () => true,
  intercept: model,
  ...extra,
});

/** One document sent to analyze-expense: its rows, and when they arrived. */
async function send(
  body: Json,
  extra?: Partial<TimelineParams>,
): Promise<{ run: Timeline; items: Json[] }> {
  const handler = await handlerOf("analyze-expense");
  const token = [{ alg: "none" }, { sub: USER_ID, exp: 4102444800 }, {}]
    .map((part) => btoa(JSON.stringify(part)).replaceAll("=", ""))
    .join(".");
  let items: Json[] = [];
  const run = await timeline(params(extra), async (mark) => {
    const response = await handler(
      new Request("https://app.test.invalid/analyze-expense", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ date: "2026-11-17", currency: "EUR", ...body }),
      }),
    );
    const answer = await response.json();
    assertEquals([response.status, answer.success], [200, true]);
    items = answer.data.items;
    mark("answered");
  });
  return { run, items };
}

const pdf = {
  attachments: [
    { filename: "receipt.pdf", contentType: "application/pdf", data: PDF },
  ],
};
const csv = {
  captureDefaults: { currency: "EUR" },
  attachments: [{ filename: "rows.csv", contentType: "text/csv", data: CSV }],
};

/** What the rows say about their category and shop. */
const decided = (items: Json[]) =>
  items.map((item) => [
    item.amount,
    item.category,
    item.merchant,
    item.merchant_id ?? null,
    item.merchant_structured_name ?? null,
    item.merchant_auto_resolution_blocked ?? null,
  ]);

const e2e = (name: string, fn: () => Promise<void>) =>
  Deno.test({ name, sanitizeOps: false, sanitizeResources: false, fn });

for (const [name, body] of [
  ["PDF", pdf],
  ["CSV", csv],
] as const) {
  e2e(
    `${name}: the shops are checked while the categories are decided, with the same rows`,
    async () => {
      const { run, items } = await send(body);
      assertEquals(decided(items), [
        [10, "groceries", "Baluard", MERCHANT, "Baluard", null],
        [20, "groceries", "Baluard", MERCHANT, "Baluard", null],
      ]);
      assertEquals(
        ["analysis", "categories", "merchantSource"].map((question) =>
          run.count(`model ${question}`),
        ),
        [1, 1, 1],
      );
      assertEquals(run.at("model merchantSource"), run.at("model categories"));
    },
  );

  e2e(
    `${name}: a shop the check does not confirm is left out, the category stays`,
    async () => {
      const { items } = await send(body, { approvesMerchant: () => false });
      assertEquals(decided(items), [
        [10, "groceries", "Baluard", null, null, true],
        [20, "groceries", "Baluard", null, null, true],
      ]);
    },
  );
}

e2e(
  "PDF: nobody waits for the cache and the log, and one token serves every reader",
  async () => {
    const { run } = await send(pdf);
    const read = run.at("model categories");
    assertEquals(run.at("POST pdf_analysis_cache"), read);
    assertEquals(run.at("POST pdf_analysis_logs"), read);
    // The analysis itself and the note about the document.
    assertEquals(run.count("POST pdf_analysis_logs"), 2);
    assert(run.count("oauth2.googleapis.com token") <= 1);
    assertEquals(
      run.count("us-documentai.googleapis.com 26186df0eef1dad9:process"),
      1,
    );
  },
);

e2e("PDF: a cache and a log that fail change nothing", async () => {
  const { items } = await send(pdf, {
    intercept: (url, init) =>
      url.pathname.includes("/pdf_analysis_")
        ? new Response("broken", { status: 500 })
        : model(url, init),
  });
  assertEquals(
    decided(items).map((row) => row[3]),
    [MERCHANT, MERCHANT],
  );
});

e2e(
  "the app wakes the function without a sign-in, and it asks nobody",
  async () => {
    const handler = await handlerOf("analyze-expense");
    const run = await timeline(params(), async () => {
      const response = await handler(
        new Request("https://app.test.invalid/analyze-expense", {
          method: "OPTIONS",
        }),
      );
      assertEquals([response.status, await response.text()], [200, "ok"]);
    });
    assertEquals(run.events, []);
  },
);

e2e(
  "a shop decision counts only for the transactions it was made for",
  async () => {
    const asked: string[] = [];
    let result: Json = {};
    const run = await timeline(
      params({
        approvesMerchant: (merchant) => {
          asked.push(merchant);
          return merchant === "Baluard";
        },
      }),
      async () => {
        result = (await runEnrichedTransactionAnalysis({
          body: {
            userId: USER_ID,
            date: "2026-11-17",
            currency: "EUR",
            ...csv,
          } as Parameters<typeof runEnrichedTransactionAnalysis>[0]["body"],
          apiKey: "unused",
          merchantContext: {
            supabase: {} as never,
            userId: USER_ID,
            logoDevSecretKey: "",
          },
          transformItems: (items) =>
            items.map((item, index) =>
              index === 0 ? { ...item, merchant: "Another shop" } : item,
            ),
        })) as Json;
      },
    );
    assertEquals(run.count("model merchantSource"), 2);
    assertEquals(asked, ["Baluard", "Baluard", "Another shop", "Baluard"]);
    const items = result.items as Json[];
    assertEquals(items[0].merchant, "Another shop");
    assertEquals(items[0].merchant_auto_resolution_blocked, true);
  },
);
