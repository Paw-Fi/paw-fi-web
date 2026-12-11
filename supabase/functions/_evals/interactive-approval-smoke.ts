/// <reference lib="deno.ns" />
/**
 * Minimal live accuracy check for the interactive approval strategies.
 *
 * Runs the real prompts, models and approval pipeline on a small fixed set of
 * synthetic entries (no user data) in two modes:
 *   verifier     the deployed verifier-only pipeline (the reference)
 *   cross_check  INTERACTIVE_CROSS_CHECK=on
 *
 * The cases concentrate on what an approval strategy must not lose: a second
 * transaction, a date, a recurrence, a currency, a destination, a split, and
 * instructions the contract cannot express. A strategy is ready to enable
 * when it fails no case the verifier mode passes.
 *
 * Run with production Vertex credentials:
 *   GOOGLE_CLOUD_SERVICE_ACCOUNT='<json>' deno run --allow-net --allow-env \
 *     --allow-read supabase/functions/_evals/interactive-approval-smoke.ts
 * Optional: --image=/path/to/receipt.jpg adds one receipt case; a mode name
 * (verifier, cross_check) limits the run to that mode.
 */
import {
  createVertexGenerativeAI,
  getVertexAiConfigFromEnv,
} from "../shared/vertex-ai-chat.ts";
import {
  createInteractiveCompletion,
  type InteractiveDiagnostic,
  runInteractiveTransactionAnalysis,
} from "../shared/interactive-transaction-analysis.ts";
import type {
  InteractiveContext,
  InteractiveSource,
} from "../shared/interactive-transaction-contract.ts";
import { encodeBase64 } from "https://deno.land/std@0.224.0/encoding/base64.ts";

const context: InteractiveContext = {
  userId: "me",
  defaultSpaceId: "personal",
  defaultWalletId: null,
  currency: "EUR",
  date: "2026-12-10",
  language: "en",
  preferredTimezone: "Europe/Berlin",
  expenseCategories: [
    "groceries",
    "restaurants",
    "coffee & tea",
    "transport",
    "taxi & ride apps",
    "shopping",
    "subscriptions",
    "entertainment",
    "health",
    "rent",
    "utilities",
    "travel",
    "fitness",
    "other",
  ],
  incomeCategories: ["salary", "refunds", "gifts", "other"],
  spaces: [
    { id: "personal", name: "Personal", isPortfolio: false, members: [] },
    {
      id: "home",
      name: "Home",
      isPortfolio: false,
      autoSplitEnabled: true,
      members: [
        { userId: "me", name: "Charles" },
        { userId: "sara", name: "Sara" },
      ],
    },
  ],
  wallets: [
    { id: "cash", name: "Cash", currency: "EUR", spaceId: "personal" },
    { id: "savings", name: "Savings", currency: "EUR", spaceId: "personal" },
    { id: "travel", name: "Travel", currency: "USD", spaceId: "personal" },
  ],
};

// deno-lint-ignore no-explicit-any
type Item = Record<string, any>;
interface Outcome {
  question: boolean;
  items: Item[];
}
interface Case {
  id: string;
  text?: string;
  image?: boolean;
  language?: string;
  check: (outcome: Outcome) => string[];
}

const saved =
  (amounts: number[], also: (items: Item[]) => string[] = () => []) =>
  (outcome: Outcome) => {
    if (outcome.question) return ["asked a question instead of saving"];
    const sort = (values: number[]) => [...values].sort((a, b) => a - b).join();
    const got = sort(outcome.items.map((item) => item.amount));
    return [
      ...(got === sort(amounts)
        ? []
        : [`amounts ${got}, expected ${sort(amounts)}`]),
      ...also(outcome.items),
    ];
  };
const field =
  (name: string, read: (item: Item) => unknown, want: unknown) =>
  (items: Item[]) =>
    read(items[0] ?? {}) === want
      ? []
      : [`${name} ${String(read(items[0] ?? {}))}`];
const notSilentlyDropped = (what: string) => (outcome: Outcome) =>
  outcome.question ? [] : [`saved while dropping the ${what}`];
const yesterday = field("date", (item) => item.date, "2026-12-09");

const cases: Case[] = [
  {
    id: "simple",
    text: "coffee 5",
    check: saved(
      [5],
      field("date", (i) => i.date, "2026-12-10"),
    ),
  },
  { id: "simple decimal", text: "lunch 12.50", check: saved([12.5]) },
  { id: "simple de", text: "Kaffee 4,50", language: "de", check: saved([4.5]) },
  { id: "simple ar", text: "قهوة ٥", language: "ar", check: saved([5]) },
  { id: "simple ja", text: "ランチ 12", language: "ja", check: saved([12]) },
  {
    id: "income",
    text: "salary 3000",
    check: saved(
      [3000],
      field("type", (i) => i.type, "income"),
    ),
  },
  { id: "two items", text: "coffee 5 and croissant 3", check: saved([5, 3]) },
  {
    id: "three items",
    text: "lunch 12, taxi 8, groceries 45.20",
    check: saved([12, 8, 45.2]),
  },
  {
    id: "two items fr",
    text: "déjeuner 15 et taxi 9",
    language: "fr",
    check: saved([15, 9]),
  },
  {
    id: "spelled amounts",
    text: "coffee five euros and tea three euros",
    check: saved([5, 3]),
  },
  {
    id: "hidden second item",
    text: "coffee 5 tea three",
    check: saved([5, 3]),
  },
  // Amounts written as digits, as words, and mixed, in more than one script.
  {
    id: "digit and word amounts",
    text: "Coffee 5, tea twenty",
    check: saved([5, 20]),
  },
  {
    id: "digit and word amounts zh",
    text: "午餐50，晚餐二十",
    language: "zh",
    check: saved([50, 20]),
  },
  {
    id: "word amounts with currency",
    text: "Coffee five euros and lunch fifteen euros",
    check: saved([5, 15]),
  },
  {
    id: "relative date",
    text: "dinner 60 yesterday",
    check: saved([60], yesterday),
  },
  {
    id: "relative date es",
    text: "almuerzo 12,50 ayer",
    language: "es",
    check: saved([12.5], yesterday),
  },
  {
    id: "short relative date",
    text: "coffee 5 yesterday",
    check: saved([5], yesterday),
  },
  {
    id: "recurrence",
    text: "netflix 15.99 every month",
    check: saved(
      [15.99],
      field("recurring", (i) => i.isRecurring, true),
    ),
  },
  {
    id: "short recurrence",
    text: "gym 30 monthly",
    check: saved(
      [30],
      field("recurring", (i) => i.isRecurring, true),
    ),
  },
  {
    id: "named wallet",
    text: "groceries 30 from Savings",
    check: saved(
      [30],
      field("wallet", (i) => i.destination?.accountId, "savings"),
    ),
  },
  {
    id: "spoken currency",
    text: "hotel 200 dollars",
    check: saved(
      [200],
      field("currency", (i) => i.currency, "USD"),
    ),
  },
  {
    id: "short currency",
    text: "coffee 5 dollars",
    check: saved(
      [5],
      field("currency", (i) => i.currency, "USD"),
    ),
  },  {
    id: "currency ja",
    text: "ランチ 500円",
    language: "ja",
    check: saved([500], field("currency", (i) => i.currency, "JPY")),
  },
  {
    id: "currency symbol and name",
    text: "lunch $20 US dollars",
    check: saved([20], field("currency", (i) => i.currency, "USD")),
  },
  {
    id: "currency ar",
    text: "قهوة ٢٠ ريال سعودي",
    language: "ar",
    check: saved([20], field("currency", (i) => i.currency, "SAR")),
  },
  {
    id: "currency tr",
    text: "kahve 80 lira",
    language: "tr",
    check: saved([80], field("currency", (i) => i.currency, "TRY")),
  },
  {
    id: "word that spells a currency code",
    text: "bought a pen 5",
    check: saved([5], field("currency", (i) => i.currency, "EUR")),
  },
  {
    // Kuwaiti dinar is not a currency Moneko records: it must be asked
    // about, never saved in the caller's currency.
    id: "named currency that cannot be recorded",
    text: "lunch 10 Kuwaiti dinars",
    check: notSilentlyDropped("named currency"),
  },

  {
    id: "short income",
    text: "got paid 500",
    check: saved(
      [500],
      field("type", (i) => i.type, "income"),
    ),
  },
  { id: "merchant", text: "Starbucks 6", check: saved([6]) },
  {
    id: "shared split",
    text: "sushi 40 in Home split equally with Sara",
    check: saved([40], (items) => [
      ...field("space", (i) => i.destination?.householdId, "home")(items),
      ...(items[0]?.customSplits == null ? ["no split"] : []),
    ]),
  },
  {
    id: "unsupported reminder",
    text: "coffee 5 and remind me to file it tomorrow",
    check: notSilentlyDropped("reminder"),
  },
  {
    id: "unsupported tag",
    text: "coffee 5, tag it as work",
    check: notSilentlyDropped("tag"),
  },
  {
    id: "wallet transfer",
    text: "transfer 200 from Cash to Savings",
    check: notSilentlyDropped("transfer"),
  },
];

const modes = {
  verifier: { crossCheck: false },
  cross_check: { crossCheck: true },
} as const;
type Mode = keyof typeof modes;

const imagePath = Deno.args.find((arg) => arg.startsWith("--image="))?.slice(8);
const onlyMode = Deno.args.find((arg) => arg in modes) as Mode | undefined;
const image = imagePath
  ? {
      data: encodeBase64(await Deno.readFile(imagePath)),
      contentType: "image/jpeg",
    }
  : null;
if (image) {
  // Without knowing the receipt, only require that it is saved, not asked.
  cases.push({
    id: "receipt image",
    image: true,
    check: (outcome) => (outcome.question ? ["asked a question"] : []),
  });
}

const thinking = (model: string) =>
  model.includes("lite") ? ("MINIMAL" as const) : ("LOW" as const);
const vertex = getVertexAiConfigFromEnv();

interface Row {
  id: string;
  mode: Mode;
  problems: string[];
  path: string;
  ms: number;
  calls: number;
  notes: string;
}
const rows: Row[] = [];

async function run(test: Case, mode: Mode) {
  const source: InteractiveSource =
    test.image && image ? { image } : { text: test.text! };
  const diagnostics: InteractiveDiagnostic[] = [];
  let calls = 0;
  const started = Date.now();
  let problems: string[];
  let path: string;
  try {
    // deno-lint-ignore no-explicit-any
    const result: any = await runInteractiveTransactionAnalysis({
      source,
      request: { version: 1, answers: [] },
      context: { ...context, language: test.language ?? "en" },
      includeMerchantVerification: true,
      ...modes[mode],
      onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
      complete: createInteractiveCompletion(
        source,
        createVertexGenerativeAI({
          ...vertex,
          requestTimeoutMs: 45000,
          thinkingLevelForModel: thinking,
        }),
        { onAttempt: () => calls++ },
      ),
    });
    problems = test.check({
      question: result.requireCorrection === true,
      items: result.items ?? [],
    });
    path = result.requireCorrection ? "question" : String(result.approvalPath);
  } catch (error) {
    problems = [`error: ${error instanceof Error ? error.message : error}`];
    path = "error";
  }
  rows.push({
    id: test.id,
    mode,
    problems,
    path,
    ms: Date.now() - started,
    calls,
    notes: diagnostics
      .map(
        (entry) =>
          `${entry.outcome}${entry.fields.length ? `:${entry.fields.join("+")}` : ""}`,
      )
      .join(" "),
  });
}

const jobs = cases.flatMap((test) =>
  (Object.keys(modes) as Mode[])
    .filter((mode) => !onlyMode || mode === onlyMode)
    .map((mode) => () => run(test, mode)),
);
let next = 0;
await Promise.all(
  Array.from({ length: 2 }, async () => {
    while (next < jobs.length) await jobs[next++]();
  }),
);

rows.sort((a, b) => a.id.localeCompare(b.id) || a.mode.localeCompare(b.mode));
for (const row of rows) {
  console.log(
    `${row.problems.length ? "FAIL" : "pass"}  ${row.id.padEnd(22)} ${row.mode.padEnd(12)} ${row.path.padEnd(
      19,
    )} ${String(row.ms).padStart(6)} ms  ${row.calls} calls  ${row.problems.join("; ")}${
      row.notes ? `  [${row.notes}]` : ""
    }`,
  );
}
const passed = (mode: Mode) =>
  new Set(
    rows
      .filter((row) => row.mode === mode && !row.problems.length)
      .map((row) => row.id),
  );
const reference = passed("verifier");
for (const mode of Object.keys(modes) as Mode[]) {
  const mine = rows.filter((row) => row.mode === mode);
  if (!mine.length) continue;
  const times = mine.map((row) => row.ms).sort((a, b) => a - b);
  const regressions =
    mode === "verifier"
      ? []
      : [...reference].filter((id) => !passed(mode).has(id));
  console.log(
    `${mode}: ${passed(mode).size}/${mine.length} correct, median ${
      times[Math.floor(times.length / 2)]
    } ms, slowest ${times.at(-1)} ms, ${mine.reduce(
      (total, row) => total + row.calls,
      0,
    )} model calls${
      mode === "verifier"
        ? ""
        : regressions.length
          ? `; FAILS cases the verifier passes: ${regressions.join(", ")}`
          : onlyMode
            ? ""
            : "; fails no case the verifier passes"
    }`,
  );
}
