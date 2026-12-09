/// <reference lib="deno.ns" />

import {
  classifyTransactionCategories,
  type CategoryEvidence,
  type CategoryAttempt,
} from "../shared/ai-category-classifier.ts";
import {
  createVertexGenerativeAI,
  getVertexAiConfigFromEnv,
} from "../shared/vertex-ai-chat.ts";
import {
  getExpenseCategories,
  getIncomeCategories,
  sanitizeCategoryName,
} from "../shared/category-colors.ts";

const CASE_GROUPS = ["core", "shape", "context", "injection"] as const;
type CaseGroup = (typeof CASE_GROUPS)[number];

/** One of the user's own earlier category choices, offered as context. */
interface QualityHistoryEntry {
  description?: string;
  merchant?: string;
  category: string;
  daysAgo?: number;
}

interface QualityCase {
  id: string;
  language: string;
  group?: CaseGroup;
  type?: "expense" | "income";
  description: string;
  sourceText?: string;
  merchant?: string;
  customCategories?: string[];
  /** Correct label when the classifier sees the transaction alone. */
  expected: string;
  /** Other labels that are also correct for a genuinely ambiguous input. */
  acceptable?: string[];
  history?: QualityHistoryEntry[];
  /** Correct label once the user's history is taken into account. */
  expectedWithHistory?: string;
  acceptableWithHistory?: string[];
}

interface QualityResult {
  id: string;
  language: string;
  script: string;
  group: CaseGroup;
  shape: string;
  expected: string;
  actual: string | null;
  matched: boolean;
  /** Present only for cases with history. */
  matchedWithHistory?: boolean;
  elapsedMs: number;
  calls: number;
  totalTokens: number | null;
  attempts: CategoryAttempt[];
}

// Language codes are machine identifiers, so the writing system is a lookup.
const SCRIPT_BY_LANGUAGE: Record<string, string> = {
  en: "latin",
  es: "latin",
  fr: "latin",
  de: "latin",
  it: "latin",
  pt: "latin",
  nl: "latin",
  pl: "latin",
  tr: "latin",
  vi: "latin",
  id: "latin",
  sw: "latin",
  ru: "cyrillic",
  uk: "cyrillic",
  el: "greek",
  ar: "arabic",
  fa: "arabic",
  ur: "arabic",
  he: "hebrew",
  hi: "devanagari",
  bn: "bengali",
  ta: "tamil",
  th: "thai",
  zh: "han",
  ja: "japanese",
  ko: "hangul",
};

function inputShape(row: QualityCase): string {
  const hasMerchant = Boolean(row.merchant?.trim());
  const hasDescription = Boolean(
    row.description.trim() || row.sourceText?.trim(),
  );
  if (hasMerchant && hasDescription) return "merchant_and_description";
  if (hasMerchant) return "merchant_only";
  if (hasDescription) return "description_only";
  return "neither";
}

// Synthetic, human-labelled evaluation data. --check-fixtures validates the
// corpus only; it never reports semantic accuracy or calls a model.
export function validateQualityCases(value: unknown): QualityCase[] {
  if (!Array.isArray(value) || value.length === 0)
    throw new Error("Empty quality corpus");
  const ids = new Set<string>();
  const optionalText = (text: unknown) =>
    text == null || typeof text === "string";
  for (const row of value) {
    if (
      !row ||
      typeof row !== "object" ||
      typeof row.id !== "string" ||
      !row.id ||
      ids.has(row.id) ||
      typeof row.language !== "string" ||
      !SCRIPT_BY_LANGUAGE[row.language] ||
      typeof row.description !== "string" ||
      !optionalText(row.sourceText) ||
      !optionalText(row.merchant) ||
      typeof row.expected !== "string" ||
      (row.group != null && !CASE_GROUPS.includes(row.group)) ||
      (row.type != null && row.type !== "expense" && row.type !== "income")
    )
      throw new Error(`Invalid quality case: ${row?.id ?? "unknown"}`);
    ids.add(row.id);
    const custom = row.customCategories ?? [];
    if (
      !Array.isArray(custom) ||
      !custom.every(
        (category) =>
          typeof category === "string" &&
          sanitizeCategoryName(category) === category,
      )
    )
      throw new Error(`Invalid custom labels: ${row.id}`);
    const allowed = new Set([
      ...(row.type === "income"
        ? getIncomeCategories()
        : getExpenseCategories()),
      ...custom,
    ]);
    const history = row.history ?? [];
    if (
      !Array.isArray(history) ||
      !history.every(
        (entry) =>
          entry &&
          typeof entry === "object" &&
          optionalText(entry.description) &&
          optionalText(entry.merchant) &&
          Boolean(entry.description?.trim() || entry.merchant?.trim()) &&
          allowed.has(entry.category) &&
          (entry.daysAgo == null ||
            (Number.isInteger(entry.daysAgo) && entry.daysAgo >= 0)),
      )
    )
      throw new Error(`Invalid history: ${row.id}`);
    const labels = [
      row.expected,
      ...(row.acceptable ?? []),
      ...(row.expectedWithHistory == null ? [] : [row.expectedWithHistory]),
      ...(row.acceptableWithHistory ?? []),
    ];
    if (
      !labels.every((label) => typeof label === "string" && allowed.has(label))
    )
      throw new Error(`Unsupported expected label: ${row.id}`);
    if (
      (row.expectedWithHistory != null || row.acceptableWithHistory != null) &&
      history.length === 0
    )
      throw new Error(`History expectation without history: ${row.id}`);
  }
  return value as QualityCase[];
}

interface SliceScore {
  evaluated: number;
  matched: number;
  accuracy: number;
}

function scoreBy(
  results: QualityResult[],
  key: (row: QualityResult) => string,
): Record<string, SliceScore> {
  const slices: Record<string, SliceScore> = {};
  for (const row of results) {
    const slice = (slices[key(row)] ??= {
      evaluated: 0,
      matched: 0,
      accuracy: 0,
    });
    slice.evaluated++;
    if (row.matched) slice.matched++;
  }
  for (const slice of Object.values(slices))
    slice.accuracy = slice.matched / slice.evaluated;
  return slices;
}

function percentile(sorted: number[], fraction: number): number | null {
  if (sorted.length === 0) return null;
  return sorted[
    Math.min(sorted.length - 1, Math.ceil(fraction * sorted.length) - 1)
  ];
}

export async function evaluateQualityCases(
  cases: QualityCase[],
  genAI: ReturnType<typeof createVertexGenerativeAI>,
) {
  const results: QualityResult[] = [];
  for (const row of cases) {
    const item: CategoryEvidence = {
      type: row.type ?? "expense",
      description: row.description,
      merchant: row.merchant,
      sourceText: row.sourceText,
      amount: 123.45,
      currency: "EUR",
      date: "2026-10-13",
    };
    const startedAt = Date.now();
    const result = await classifyTransactionCategories({
      genAI,
      items: [item],
      budgetMs: 30000,
      expenseCategories: [
        ...getExpenseCategories(),
        ...(item.type === "expense" ? (row.customCategories ?? []) : []),
      ],
      incomeCategories: [
        ...getIncomeCategories(),
        ...(item.type === "income" ? (row.customCategories ?? []) : []),
      ],
    });
    const actual = result.categories[0];
    const tokens = result.attempts.map((attempt) => attempt.totalTokens);
    results.push({
      id: row.id,
      language: row.language,
      script: SCRIPT_BY_LANGUAGE[row.language],
      group: row.group ?? "core",
      shape: inputShape(row),
      expected: row.expected,
      actual,
      matched:
        actual !== null &&
        [row.expected, ...(row.acceptable ?? [])].includes(actual),
      ...(row.history?.length
        ? {
            matchedWithHistory:
              actual !== null &&
              [
                row.expectedWithHistory ?? row.expected,
                ...(row.acceptableWithHistory ?? []),
              ].includes(actual),
          }
        : {}),
      elapsedMs: Date.now() - startedAt,
      calls: result.attempts.length,
      totalTokens: tokens.some((count) => count === undefined)
        ? null
        : tokens.reduce<number>((sum, count) => sum + (count ?? 0), 0),
      attempts: result.attempts,
    });
  }
  const matched = results.filter((row) => row.matched).length;
  const withHistory = results.filter(
    (row) => row.matchedWithHistory !== undefined,
  );
  const latency = results.map((row) => row.elapsedMs).sort((a, b) => a - b);
  const metered = results.filter((row) => row.totalTokens !== null);
  const totalTokens = metered.reduce((sum, row) => sum + row.totalTokens!, 0);
  return {
    evaluated: results.length,
    matched,
    unresolved: results.filter((row) => row.actual === null).length,
    accuracy: matched / results.length,
    byGroup: scoreBy(results, (row) => row.group),
    byScript: scoreBy(results, (row) => row.script),
    byLanguage: scoreBy(results, (row) => row.language),
    byShape: scoreBy(results, (row) => row.shape),
    // How often the answer is what the user's own history calls for.
    historyCases: {
      evaluated: withHistory.length,
      matched: withHistory.filter((row) => row.matchedWithHistory).length,
    },
    latencyMs: {
      p50: percentile(latency, 0.5),
      p95: percentile(latency, 0.95),
      max: latency.at(-1) ?? null,
    },
    calls: {
      total: results.reduce((sum, row) => sum + row.calls, 0),
      perCase:
        results.reduce((sum, row) => sum + row.calls, 0) / results.length,
    },
    tokens: {
      meteredCases: metered.length,
      total: totalTokens,
      perCase: metered.length ? totalTokens / metered.length : null,
    },
    results,
  };
}

const FIXTURE_FILES = [
  "../../../tests/fixtures/ai-category-quality.json",
  "../../../tests/fixtures/ai-category-quality-extended.json",
];

export async function loadQualityCases(): Promise<QualityCase[]> {
  const rows: unknown[] = [];
  for (const file of FIXTURE_FILES) {
    const parsed = JSON.parse(
      await Deno.readTextFile(new URL(file, import.meta.url)),
    );
    if (!Array.isArray(parsed)) throw new Error("Invalid quality corpus file");
    rows.push(...parsed);
  }
  return validateQualityCases(rows);
}

if (Deno.mainModule === import.meta.url) {
  try {
    const outArg = Deno.args.find((arg) => arg.startsWith("--out="));
    if (Deno.args.some((arg) => arg !== "--check-fixtures" && arg !== outArg))
      throw new Error("Supported options: --check-fixtures, --out=<file>");
    const cases = await loadQualityCases();
    if (Deno.args.includes("--check-fixtures")) {
      const count = (key: (row: QualityCase) => string) => {
        const totals: Record<string, number> = {};
        for (const row of cases) totals[key(row)] = (totals[key(row)] ?? 0) + 1;
        return totals;
      };
      console.log(
        JSON.stringify({
          fixtureCount: cases.length,
          languages: Object.keys(count((row) => row.language)).length,
          byGroup: count((row) => row.group ?? "core"),
          byScript: count((row) => SCRIPT_BY_LANGUAGE[row.language]),
          byShape: count(inputShape),
          withHistory: cases.filter((row) => row.history?.length).length,
          mode: "fixture_validation_only",
        }),
      );
    } else {
      const config = getVertexAiConfigFromEnv();
      const result = await evaluateQualityCases(
        cases,
        createVertexGenerativeAI(config),
      );
      const report = JSON.stringify(result, null, 2);
      if (outArg)
        await Deno.writeTextFile(outArg.slice("--out=".length), report);
      // The run is a measurement: compare reports instead of failing on a miss.
      const { results: _results, ...summary } = result;
      console.log(JSON.stringify(summary, null, 2));
    }
  } catch (error) {
    // Do not print provider bodies or credentials.
    console.error(
      error instanceof Error ? error.message : "Category evaluation failed",
    );
    Deno.exitCode = 1;
  }
}
