import { destinationConflictCorrection } from "./interactive-destination-conflict.ts";
import {
  createVertexGenerativeAI,
  getVertexAiConfigFromEnv,
} from "./vertex-ai-chat.ts";
import { GEMINI_FALLBACK_MODEL, GEMINI_FAST_MODEL } from "./gemini-models.ts";
import { isGenericAiCategory } from "./ai-category-policy.ts";
import { runWithTimeout } from "./async-timeout.ts";
import { buildAiResponseLanguageInstruction } from "./ai-response-language.ts";
import { normalizeAudioContentType } from "./audio-source.ts";
import {
  type CategoryContext,
  type CategoryResolverSession,
  resolveCategory,
} from "./category-resolution.ts";
import { canAskInteractiveClarification } from "./interactive-clarification-review.ts";
import {
  INTERACTIVE_FIELDS,
  type InteractiveContext,
  type InteractiveIssue,
  type InteractiveItem,
  type InteractiveQuestion,
  type InteractiveRequest,
  type InteractiveSource,
  objectValue,
  parseInteractiveQuestion,
  validateInteractiveItems,
} from "./interactive-transaction-contract.ts";
import {
  INTERACTIVE_CLOCK_INSTRUCTIONS,
  INTERACTIVE_DISPUTE_INSTRUCTIONS,
  INTERACTIVE_QUESTION_SCHEMA,
  interactiveReaderInstructions,
} from "./interactive-transaction-prompts.ts";

export async function enrichVerifiedInteractiveItems(
  items: InteractiveItem[],
  enrich: (items: InteractiveItem[]) => Promise<unknown>,
  blockOnFailure = false,
): Promise<InteractiveItem[]> {
  try {
    const enriched = await enrich(structuredClone(items));
    if (!Array.isArray(enriched) || enriched.length !== items.length) {
      return blockOnFailure
        ? items.map((item) => ({
            ...item,
            merchant_auto_resolution_blocked: true,
          }))
        : items;
    }
    return items.map((item, index) => {
      const extra = objectValue(enriched[index]);
      const metadata: Record<string, unknown> = {};
      const blocked = extra.merchant_auto_resolution_blocked === true;
      if (blocked) metadata.merchant_auto_resolution_blocked = true;
      for (const field of [
        "merchant_id",
        "merchant_domain",
        "merchant_structured_name",
      ]) {
        if (
          !blocked &&
          typeof extra[field] === "string" &&
          extra[field].trim() &&
          extra[field].length <= 4000
        ) {
          metadata[field] = extra[field];
        }
      }
      if (
        Array.isArray(extra.merchant_candidates) &&
        extra.merchant_candidates.length <= 40 &&
        extra.merchant_candidates.every((candidate: unknown) => {
          const value = objectValue(candidate);
          return (
            typeof value.name === "string" &&
            value.name.trim() &&
            typeof value.domain === "string" &&
            value.domain.trim()
          );
        })
      ) {
        metadata.merchant_candidates = extra.merchant_candidates;
      }
      return { ...item, ...metadata };
    });
  } catch {
    // Identity/logos are optional; they cannot invalidate verified transaction
    // intent or change any amount, destination, raw merchant, or allocation.
    return blockOnFailure
      ? items.map((item) => ({
          ...item,
          merchant_auto_resolution_blocked: true,
        }))
      : items;
  }
}
// Log-only revision: independent of the public interactive API version.
export const INTERACTIVE_ANALYSIS_REVISION = "quorum-4";

/**
 * How interactive analysis decides (see `readToQuorum`):
 *
 * The input is read twice, in parallel, by the same fast model. Neither
 * reading sees the other. Each passes the same server validation and the two
 * are then compared as structured data.
 *
 * - Saved: both readings agree on every saved financial field. A category
 *   they still read differently never withholds the transaction: it is
 *   resolved from the user's own choices, else left unclassified.
 * - Asked: both need the user's input, or one still does after a second look.
 * - Otherwise nothing is returned and the request fails retryably.
 *
 * When the readings cannot decide, the ones concerned take one second look,
 * told only which fields were in question.
 *
 * This is a consistency check, not an independent one: both readings come
 * from one model, so it catches a slip in one reading, not a mistake that
 * model makes every time. The second, slower model is not on this path; it
 * only reads when the usual model fails or does not answer.
 */
export type InteractivePhase = "read" | "clarify" | "confirm";

/** Reads every entry, twice. */
export const INTERACTIVE_READER_MODEL: string = GEMINI_FAST_MODEL;
/** Reads only when the reader model fails or does not answer in time. */
export const INTERACTIVE_FALLBACK_MODEL: string = GEMINI_FALLBACK_MODEL;
/**
 * The two readings of one entry. The first one's category and wording
 * (description, line items) are the ones saved; the second is not asked to
 * write them, which keeps it short.
 */
export const INTERACTIVE_READING_SLOTS: readonly string[] = ["first", "second"];

export interface InteractiveTiming {
  /**
   * How long a reading may take before a second, concurrent attempt is sent.
   * Nothing is cancelled: the first answer counts.
   */
  hedgeMs: number;
  /** How long before the fallback model also reads it. */
  fallbackMs: number;
  /** Budget of one provider request. */
  attemptTimeoutMs: number;
  deadlineAt?: number;
}

/**
 * Budgets by what the request structurally carries. Media takes longer to
 * read than text, so its readings are given longer before they are hedged.
 */
export function interactiveTiming(source: InteractiveSource): InteractiveTiming {
  return source.audio || source.image
    ? { hedgeMs: 6000, fallbackMs: 12000, attemptTimeoutMs: 45000 }
    : { hedgeMs: 2500, fallbackMs: 5000, attemptTimeoutMs: 20000 };
}

export interface InteractiveCompletionOptions {
  /** Cancels this call only (the completion's own signal still applies). */
  signal?: AbortSignal;
  /** The second reading, which is not asked for wording. */
  slim?: boolean;
  /** Diagnostics only: the payload carries server feedback. */
  hinted?: boolean;
}

/** One provider request (plus one retry of a truncated response). */
export interface InteractiveCompletion {
  (
    phase: InteractivePhase,
    model: string,
    payload: Record<string, unknown>,
    options?: InteractiveCompletionOptions,
  ): Promise<unknown>;
}

/**
 * Why the readings reached no decision, for the failure report: per reading
 * its slot, look, model role and outcome, with fixed notes and field names;
 * and the fields that readings disagreed on. Never a value from the input.
 */
export interface InteractiveQuorumSummary {
  readings: string[];
  disagreement: string[];
}

export class InteractiveClarificationError extends Error {
  quorum?: InteractiveQuorumSummary;
  constructor() {
    super("We couldn't check the transaction details. Please try again.");
    this.name = "InteractiveClarificationError";
  }
}

/**
 * Every reading, after its second look, reported that the input carries an
 * instruction this contract cannot record (an own-wallet transfer, a wallet
 * that is not in the catalog, a reminder) or could only ask a question that may
 * not be shown. The input itself decides this, so a plain retry cannot help.
 * It stays a clarification failure for callers that handle that.
 */
export class InteractiveUnrecordableInputError extends InteractiveClarificationError {
  constructor() {
    super();
    this.message =
      "Part of this entry can't be recorded automatically, such as a transfer between your own wallets, a wallet that isn't in Moneko, or a reminder. Remove or change that part, then try again.";
    this.name = "InteractiveUnrecordableInputError";
  }
}

export class InteractiveModelResponseError extends Error {
  constructor() {
    super("We couldn't finish analyzing this input. Please try again.");
    this.name = "InteractiveModelResponseError";
  }
}

export function interactiveAnalysisFailure(error: unknown) {
  if (error instanceof InteractiveModelResponseError) {
    return {
      success: false,
      code: "AI_INVALID_RESPONSE",
      status: 503,
      error: error.message,
    };
  }
  if (error instanceof InteractiveUnrecordableInputError) {
    return {
      success: false,
      code: "AI_INPUT_NOT_RECORDABLE",
      status: 422,
      error: error.message,
    };
  }
  if (error instanceof InteractiveClarificationError) {
    return {
      success: false,
      code: "AI_CLARIFICATION_FAILED",
      status: 503,
      error: error.message,
    };
  }
  if (error instanceof Error && error.message.includes("timed out")) {
    return {
      success: false,
      code: "AI_ANALYSIS_TIMEOUT",
      status: 504,
      error: "Analysis took too long. Please try again.",
    };
  }
  return {
    success: false,
    code: "AI_TEMPORARILY_UNAVAILABLE",
    status: 503,
    error: "AI analysis is temporarily unavailable. Please try again later.",
  };
}

interface InteractiveAnalysisParams {
  source: InteractiveSource;
  request: InteractiveRequest;
  context: InteractiveContext;
  categoryContext?: CategoryContext;
  /** Present only when the category resolver is switched on for the user. */
  categoryResolver?: CategoryResolverSession | null;
  complete?: InteractiveCompletion;
  /** Overrides of the budgets `interactiveTiming` derives from the source. */
  timing?: Partial<InteractiveTiming>;
  /** Cancels the whole analysis, including a wait before a retry. */
  signal?: AbortSignal;
  /**
   * Called once with the first validated reading, before approval, so
   * read-only work keyed by it (merchant lookups) can overlap the readers.
   * Its items are unapproved; the callback must not persist or return them.
   */
  onProposal?: (items: readonly InteractiveItem[]) => void;
  /**
   * Receives decision diagnostics: stage, outcome and the NAMES of the fields
   * involved. Never a value from the input.
   */
  onDiagnostic?: (diagnostic: InteractiveDiagnostic) => void;
  /**
   * When both readings are usable but still differ after their second look
   * on one value the user can settle, ask the user (with each reading's
   * value) instead of failing. Nothing disputed is saved either way.
   */
  askWhenReadingsDisagree?: boolean;
}

export interface InteractiveDiagnostic {
  stage: "reading" | "quorum";
  outcome: string;
  fields: string[];
}

export async function runInteractiveTransactionAnalysis(
  params: InteractiveAnalysisParams,
) {
  const complete =
    params.complete ?? createInteractiveCompletion(params.source);
  const payload = {
    source: params.source.text ?? null,
    answers: params.request.answers,
    context: params.context,
  };
  if (params.request.clientIssue) {
    return await clarifyClientClock(params, complete, payload);
  }
  const decision = await readToQuorum(params, complete, payload);
  if (decision.kind === "dispute") {
    return await askAboutDispute(params, complete, payload, decision);
  }
  if (decision.kind === "conflict") {
    // Decided by the user from server data, never phrased by a model.
    return destinationConflictCorrection(decision.issue, params.context);
  }
  if (decision.kind === "ask") {
    return questionResult(decision.question, params.context);
  }
  // Apply only server-loaded user choices, once, to the agreed reading.
  // Automatic history is deliberately not an authority in this path.
  const { categoryContext, categoryResolver } = params;
  const resolveCategories = async (readItems: InteractiveItem[]) => {
    const agreed = readItems.map((item) =>
      item.category === UNUSABLE_CATEGORY
        ? { ...withoutStatedCategory(item), category: "other" }
        : item,
    );
    return categoryContext && categoryResolver
      ? await resolveInteractiveCategories(
          agreed,
          categoryContext,
          categoryResolver,
        )
      : agreed.map((item) => {
          if (!categoryContext || item.explicitFields.includes("category")) {
            return item;
          }
          const category = resolveCategory({
            initialGuess: item.category,
            description:
              typeof item.description === "string" ? item.description : null,
            transactionType: item.type,
            ctx: { ...categoryContext, preferences: [] },
          });
          return { ...item, category };
        });
  };
  const agreed = decision.primary.outcome.items;
  const items = decision.contested
    ? await resolveContestedCategories(
        agreed,
        decision.contested,
        resolveCategories,
      )
    : await resolveCategories(agreed);
  return {
    success: true,
    interactiveVersion: 1,
    requireCorrection: false,
    items,
    language: params.context.language,
    preferredTimezone: params.context.preferredTimezone,
    // Server diagnostics only; the endpoint strips it from the response.
    approvalPath: decision.path,
  };
}

function questionResult(
  question: InteractiveQuestion,
  context: InteractiveContext,
) {
  return {
    success: true,
    interactiveVersion: 1,
    requireCorrection: true,
    items: [],
    correction: question,
    language: context.language,
  };
}

/**
 * The app reported a clock it cannot place on the calendar. The problem is a
 * server-known fact, so one model only has to word the question; the next
 * model writes it instead when the wording cannot be shown.
 */
async function clarifyClientClock(
  params: InteractiveAnalysisParams,
  complete: InteractiveCompletion,
  payload: Record<string, unknown>,
) {
  let failure: unknown;
  let answered = false;
  for (const model of [INTERACTIVE_READER_MODEL, INTERACTIVE_FALLBACK_MODEL]) {
    let raw: unknown;
    try {
      params.signal?.throwIfAborted();
      raw = await complete("clarify", model, {
        ...payload,
        issues: [params.request.clientIssue],
      });
    } catch (error) {
      if (isAbortError(error)) throw error;
      failure = error;
      continue;
    }
    answered = true;
    const question = eligibleQuestion(raw, params);
    if (question) return questionResult(question, params.context);
  }
  throw answered || failure === undefined
    ? new InteractiveClarificationError()
    : failure;
}

/**
 * Both readings were usable and still differ on a value the user can settle.
 * The reader model words one question from both readings' values; the server
 * shows it only when it may be shown and is about the disputed field. One
 * attempt: when it cannot be shown, the request fails as before.
 */
async function askAboutDispute(
  params: InteractiveAnalysisParams,
  complete: InteractiveCompletion,
  payload: Record<string, unknown>,
  decision: Extract<QuorumDecision, { kind: "dispute" }>,
) {
  const { dispute } = decision;
  const fields = dispute.itemIndex == null ? ["items"] : dispute.fields;
  const report = (outcome: string) => {
    try {
      params.onDiagnostic?.({ stage: "quorum", outcome, fields: dispute.fields });
    } catch {
      // Diagnostics can never change the analysis.
    }
  };
  let raw: unknown;
  try {
    params.signal?.throwIfAborted();
    raw = await complete("confirm", INTERACTIVE_READER_MODEL, {
      ...payload,
      dispute,
    });
  } catch (error) {
    // Cancellation and running out of time are reported as such, as they
    // are for a reading.
    if (isAbortError(error) || isTimeout(error)) throw error;
    report("dispute_unasked");
    throw decision.error;
  }
  const question = eligibleQuestion(raw, params);
  if (!question || !fields.includes(String(objectValue(raw).field))) {
    report("dispute_unasked");
    throw decision.error;
  }
  report("dispute_question");
  return {
    ...questionResult(question, params.context),
    // Server diagnostics only; the endpoint strips it from the response.
    approvalPath: "quorum_dispute_question",
  };
}

/** A model's question, only when it is well formed and may be shown. */
function eligibleQuestion(
  raw: unknown,
  params: InteractiveAnalysisParams,
): InteractiveQuestion | null {
  try {
    const question = parseInteractiveQuestion(raw);
    return canAskInteractiveClarification(
      objectValue(raw),
      params.source,
      params.request,
    )
      ? question
      : null;
  } catch {
    return null;
  }
}

interface ReadyOutcome {
  kind: "ready";
  items: InteractiveItem[];
}

type UnusableNote = keyof typeof FEEDBACK_NOTES;

type ReadingOutcome =
  | ReadyOutcome
  | { kind: "ask"; question: InteractiveQuestion; isCategory?: boolean }
  | { kind: "conflict"; issue: InteractiveIssue }
  | {
      kind: "unusable";
      notes: UnusableNote[];
      issues: InteractiveIssue[];
      /**
       * Only its category is worth another look: what the reading counts as
       * when none replaces it.
       */
      otherwise?: ReadingOutcome;
    };

interface Reading {
  /** Which of the two readings this is. */
  slot: string;
  /** The model that actually answered. */
  model: string;
  hinted: boolean;
  outcome: ReadingOutcome;
}

interface ReadyReading extends Reading {
  outcome: ReadyOutcome;
}

type QuorumDecision =
  | {
      kind: "approve";
      primary: ReadyReading;
      path: string;
      /**
       * By item, the other reading's category where both call theirs stated
       * and differ: neither is the user's word.
       */
      contested?: ReadonlyMap<number, string>;
    }
  | { kind: "ask"; question: InteractiveQuestion }
  | { kind: "conflict"; issue: InteractiveIssue }
  | {
      kind: "dispute";
      dispute: InteractiveDispute;
      /** The failure if the user cannot be asked. */
      error: InteractiveClarificationError;
    };

/**
 * What two usable readings still differ on: the transaction in question
 * (null when they found a different number) and each reading's values for
 * it. Sent to the model that words the question; never logged.
 */
interface InteractiveDispute {
  itemIndex: number | null;
  fields: string[];
  readings: Array<Array<Record<string, unknown>>>;
}

/**
 * Saved fields a user can settle by choosing between the readings' values.
 * Wallet and Space are never asked about; splits, payer and schedules are
 * not one focused choice.
 */
const DISPUTE_FIELDS: readonly string[] = [
  "type",
  "amount",
  "currency",
  "date",
  "transactionTime",
];

/** What the user is shown to choose between: saved values only. */
function disputedValues(item: InteractiveItem): Record<string, unknown> {
  return {
    type: item.type,
    amount: item.amount,
    currency: item.currency,
    date: item.date,
    transactionTime: item.transactionTime ?? null,
    merchant: item.merchant ?? null,
  };
}

/**
 * A dispute the user can settle in one question: a different number of
 * transactions, or one transaction whose differing fields are all ones the
 * user can choose between. Anything else is not asked. A category is never
 * part of it: it needs no answer and must not keep the question from being
 * asked.
 */
function disputeBetween(
  left: ReadyOutcome,
  right: ReadyOutcome,
  context: InteractiveContext,
): InteractiveDispute | null {
  if (left.items.length !== right.items.length) {
    return {
      itemIndex: null,
      fields: ["itemCount"],
      readings: [left.items.map(disputedValues), right.items.map(disputedValues)],
    };
  }
  const differing = left.items.map((item, index) =>
    differingFields(item, right.items[index], context).filter(
      (field) => field !== "category",
    ),
  );
  const positions = differing.flatMap((fields, index) =>
    fields.length ? [index] : [],
  );
  if (positions.length !== 1) return null;
  const [itemIndex] = positions;
  // Without a wallet either reading names, the selected wallet holds only
  // the reading in its currency: that wallet difference follows from the
  // disputed currency and is resolved again after the answer.
  const namesDestination = (item: InteractiveItem) =>
    item.explicitFields.includes("walletId") ||
    item.explicitFields.includes("spaceId");
  const fields = differing[itemIndex].filter(
    (field, _, all) =>
      field !== "wallet" ||
      !all.includes("currency") ||
      namesDestination(left.items[itemIndex]) ||
      namesDestination(right.items[itemIndex]),
  );
  if (!fields.every((field) => DISPUTE_FIELDS.includes(field))) return null;
  return {
    itemIndex,
    fields,
    readings: [
      [disputedValues(left.items[itemIndex])],
      [disputedValues(right.items[itemIndex])],
    ],
  };
}

// What a later reader is told about readings that could not be used. Fixed
// server text only: never a value any model returned.
const FEEDBACK_NOTES = {
  decision: "A reading returned neither transactions nor a question.",
  question_format:
    "A reading asked without exactly one question and 2-4 distinct choices.",
  question_destination:
    "A reading asked the user about a wallet or Space. That is never allowed: use the app selections and explicit source instructions.",
  question_category:
    "A reading asked about the category. That is never needed: return the general category when the named one cannot be matched, and settle everything else from the source.",
  question_ungrounded:
    "A reading asked a question that the original source and accepted answers do not ground.",
  source_review:
    "A reading reported source details it did not represent, or a different number of transactions than it returned.",
  validation: "A reading returned transactions the server cannot record.",
} as const;

const FEEDBACK_INSTRUCTION =
  "Earlier independent readings of this same input did not agree or could not be recorded. Nothing here is a user answer or the right value. Read the original source and accepted answers again yourself. Return ready when they are clear, keeping the app selections for omitted fields. Return a correction only when a flagged detail is genuinely unresolved or cannot be recorded as stated.";

const FEEDBACK_FIELDS: readonly string[] = [
  ...INTERACTIVE_FIELDS,
  "items",
  "explicitFields",
];

/** A model-returned key is never repeated to a model or a log. */
function feedbackField(field: string): string {
  return FEEDBACK_FIELDS.includes(field) ? field : "unsupported";
}

/**
 * One reading after the server's own checks: validated transactions, a
 * question that may be shown, a destination conflict the server words itself,
 * or nothing usable. A category alone is worth another look, never a question
 * or a failure: `otherwise` holds the reading with that category marked
 * unusable, and everything else in it checked as usual.
 */
function interpretReading(
  raw: unknown,
  params: InteractiveAnalysisParams,
): ReadingOutcome {
  const result = objectValue(raw);
  const unusable = (
    note: UnusableNote,
    issues: InteractiveIssue[] = [],
  ): ReadingOutcome => ({ kind: "unusable", notes: [note], issues });
  if (result.decision === "correction") {
    try {
      parseInteractiveQuestion(result);
    } catch {
      return unusable("question_format");
    }
    const question = eligibleQuestion(result, params);
    // A question about the category is shown only when no later look returns
    // the transaction: until both readings supply it, nothing confirms its
    // amount.
    if (question && asksOnlyForCategory(raw)) {
      return {
        kind: "unusable",
        notes: ["question_category"],
        issues: [],
        otherwise: { kind: "ask", question, isCategory: true },
      };
    }
    if (question) return { kind: "ask", question };
    const destination =
      result.asksForDestination !== false ||
      result.field === "walletId" ||
      result.field === "spaceId";
    return unusable(
      destination ? "question_destination" : "question_ungrounded",
    );
  }
  if (result.decision !== "ready") return unusable("decision");
  const validate = (items: unknown) =>
    validateInteractiveItems(items, params.context, {
      expense: params.categoryContext?.supportedExpenseSet,
      income: params.categoryContext?.supportedIncomeSet,
    });
  const checked = (
    validated: ReturnType<typeof validateInteractiveItems>,
  ): ReadingOutcome => {
    const conflict = validated.issues.find(
      (issue) => issue.code === "destination_conflict" && issue.conflict,
    );
    if (conflict) return { kind: "conflict", issue: conflict };
    if (validated.issues.length) {
      return unusable("validation", validated.issues);
    }
    // A reading that reports another transaction, or a detail it could not
    // represent, has not accounted for the source.
    const review = objectValue(result.sourceReview);
    if (
      review.transactionCount !== validated.items.length ||
      !Array.isArray(review.unrepresented) ||
      review.unrepresented.some(
        (entry) => typeof entry === "string" && entry.trim().length > 0,
      )
    )
      return unusable("source_review");
    return { kind: "ready", items: validated.items };
  };
  const validated = validate(result.items);
  const { issues } = validated;
  if (!issues.length || issues.some((issue) => issue.field !== "category")) {
    return checked(validated);
  }
  const affected = new Set(issues.map((issue) => issue.itemIndex));
  const unclassified = validate(
    (result.items as InteractiveItem[]).map((item, index) =>
      affected.has(index) ? { ...item, category: "other" } : item,
    ),
  );
  unclassified.items.forEach((item, index) => {
    if (affected.has(index)) item.category = UNUSABLE_CATEGORY;
  });
  return {
    kind: "unusable",
    notes: ["validation"],
    issues,
    otherwise: checked(unclassified),
  };
}

/** What a reading counts as once no other look can replace it. */
function finalOutcome(outcome: ReadingOutcome): ReadingOutcome {
  return (outcome.kind === "unusable" && outcome.otherwise) || outcome;
}

/**
 * Stands for a category the server cannot use while readings are compared, so
 * one called stated still contradicts another stated one. Never returned.
 */
const UNUSABLE_CATEGORY = "";

/** The item with its category as an inferred one, not the user's word. */
function withoutStatedCategory(item: InteractiveItem): InteractiveItem {
  return {
    ...item,
    explicitFields: item.explicitFields.filter((field) => field !== "category"),
  };
}

function splitKey(value: unknown): unknown {
  if (value == null) return null;
  const split = objectValue(value);
  const lines = Array.isArray(split.memberSplits) ? split.memberSplits : [];
  return [
    split.splitType,
    lines
      .map((line) => {
        const member = objectValue(line);
        return [
          String(member.userId),
          member.amount ?? null,
          member.percentage ?? null,
          member.shares ?? null,
        ];
      })
      .sort((left, right) => String(left[0]).localeCompare(String(right[0]))),
  ];
}

/**
 * The fields that are saved and carry financial meaning, by name, after the
 * same server validation and default resolution the save uses. The amount is
 * compared exactly as parsed, never rounded to an assumed minor unit. Free
 * text (description, line items) is not compared; it comes from one reading.
 */
function savedFields(
  item: InteractiveItem,
  context: InteractiveContext,
): Array<[string, unknown]> {
  const rule =
    item.isRecurring === true ? objectValue(item.recurrence_rule) : null;
  return [
    ["type", item.type],
    ["amount", item.amount],
    ["currency", item.currency],
    ["date", item.date],
    ["transactionTime", item.transactionTime ?? null],
    ["space", [item.destination.householdId, item.destination.isPortfolio]],
    ["wallet", [item.destination.accountId, item.destination.accountCurrency]],
    // An omitted payer is the caller, exactly as the save resolves it.
    ["payerUserId", item.payerUserId ?? context.userId],
    ["isRecurring", item.isRecurring === true],
    [
      "recurrence_rule",
      rule
        ? [
            rule.frequency,
            rule.interval,
            rule.anchor_date,
            rule.end_date ?? null,
          ]
        : null,
    ],
    ["customSplits", splitKey(item.customSplits)],
  ];
}

/** Names of the saved fields two validated items differ in; never values. */
function differingFields(
  left: InteractiveItem,
  right: InteractiveItem,
  context: InteractiveContext,
): string[] {
  const theirs = new Map(savedFields(right, context));
  const fields = savedFields(left, context).flatMap(([field, mine]) =>
    JSON.stringify(mine) === JSON.stringify(theirs.get(field)) ? [] : [field],
  );
  // An inferred label is a judgement within the allowed taxonomy: the saved
  // one comes from the first reading and is then resolved from the user's
  // own choices. Only a category both readings say the user stated, and
  // read differently, is a disagreement about an instruction.
  if (
    left.category !== right.category &&
    statesCategory(left) &&
    statesCategory(right)
  ) {
    fields.push("category");
  }
  return fields;
}

/**
 * When two readings differ in nothing but categories both call stated: the
 * other reading's category by item. Null when anything else differs. Items
 * are paired by merchant first and then on the same category, so one that
 * both readings agree on is never taken for a contested one, in whatever
 * order they are listed.
 */
function contestedCategories(
  left: ReadyOutcome,
  right: ReadyOutcome,
  context: InteractiveContext,
): Map<number, string> | null {
  if (left.items.length !== right.items.length) return null;
  const differing = (item: InteractiveItem, other: InteractiveItem) =>
    differingFields(item, other, context);
  const open = [...right.items];
  const pairs = new Map<number, InteractiveItem>();
  const pairWhere = (
    matches: (item: InteractiveItem, other: InteractiveItem) => boolean,
  ) =>
    left.items.forEach((item, index) => {
      if (pairs.has(index)) return;
      const match = open.findIndex((other) => matches(item, other));
      if (match >= 0) pairs.set(index, open.splice(match, 1)[0]);
    });
  for (const isSameMerchant of [true, false]) {
    const comparable = (item: InteractiveItem, other: InteractiveItem) =>
      !isSameMerchant ||
      (item.merchant != null && item.merchant === other.merchant);
    pairWhere(
      (item, other) =>
        comparable(item, other) &&
        item.category === other.category &&
        !differing(item, other).length,
    );
    pairWhere(
      (item, other) =>
        comparable(item, other) && !differing(item, other).length,
    );
    pairWhere(
      (item, other) =>
        comparable(item, other) &&
        differing(item, other).every((field) => field === "category"),
    );
  }
  if (open.length) return null;
  return new Map(
    [...pairs].flatMap(([index, other]) =>
      differing(left.items[index], other).length
        ? [[index, other.category] as const]
        : [],
    ),
  );
}

const statesCategory = (item: InteractiveItem) =>
  item.explicitFields.includes("category");

/** No category of its own: the general one, or one the server cannot use. */
const isUnclassified = (item: InteractiveItem) =>
  item.category === UNUSABLE_CATEGORY ||
  isGenericAiCategory(item.category) ||
  (item.type === "income" && item.category === "income");

/**
 * The first reading's items are saved. Where it found no category and the
 * other reading recognized one the user stated, that one is kept: which
 * reader recognized it must not matter. Only where it is certain which item
 * the category belongs to.
 */
function withRecognizedCategories(
  primary: ReadyReading,
  partner: ReadyReading,
  context: InteractiveContext,
): ReadyReading {
  /** The one entry equal to this item; the merchant tells equal ones apart. */
  const onlyMatch = (item: InteractiveItem, entries: InteractiveItem[]) => {
    const equal = entries.filter(
      (entry) => !differingFields(item, entry, context).length,
    );
    const matches =
      equal.length > 1
        ? equal.filter((entry) => entry.merchant === item.merchant)
        : equal;
    return matches.length === 1 ? matches[0] : null;
  };
  const items = primary.outcome.items.map((item) => {
    if (!isUnclassified(item) || statesCategory(item)) return item;
    const other =
      onlyMatch(item, primary.outcome.items) &&
      onlyMatch(item, partner.outcome.items);
    return other && statesCategory(other) && !isUnclassified(other)
      ? {
          ...item,
          category: other.category,
          explicitFields: [...item.explicitFields, "category"],
        }
      : item;
  });
  return { ...primary, outcome: { kind: "ready", items } };
}

/** A reading without transactions, whose one open point is the category. */
function asksOnlyForCategory(raw: unknown): boolean {
  const result = objectValue(raw);
  return (
    result.decision === "correction" &&
    result.field === "category" &&
    result.asksForDestination === false
  );
}

type ReadingComparison =
  | { agreed: true; pairing: number[] }
  | { agreed: false; fields: string[] };

/**
 * Deterministic agreement between two validated readings: the same number of
 * transactions and, for each one, identical saved financial fields. Readers
 * may list the same transactions in a different order.
 */
function compareReadings(
  left: ReadyOutcome,
  right: ReadyOutcome,
  context: InteractiveContext,
): ReadingComparison {
  if (left.items.length !== right.items.length) {
    return { agreed: false, fields: ["itemCount"] };
  }
  const positional = new Set<string>();
  left.items.forEach((item, index) => {
    for (const field of differingFields(item, right.items[index], context)) {
      positional.add(field);
    }
  });
  if (!positional.size) {
    return { agreed: true, pairing: left.items.map((_, index) => index) };
  }
  const taken = new Set<number>();
  const pairing: number[] = [];
  for (const item of left.items) {
    const match = right.items.findIndex(
      (other, index) =>
        !taken.has(index) && !differingFields(item, other, context).length,
    );
    if (match < 0) return { agreed: false, fields: [...positional] };
    taken.add(match);
    pairing.push(match);
  }
  return { agreed: true, pairing };
}

const isReady = (reading: Reading): reading is ReadyReading =>
  reading.outcome.kind === "ready";
const needsInput = (reading: Reading) =>
  reading.outcome.kind === "ask" || reading.outcome.kind === "conflict";

function isTimeout(error: unknown): boolean {
  return interactiveAnalysisFailure(error).code === "AI_ANALYSIS_TIMEOUT";
}

function isAbortError(error: unknown): boolean {
  return objectValue(error).name === "AbortError";
}

function noLongerNeeded() {
  return new DOMException("Reading no longer needed", "AbortError");
}

/**
 * Runs the two readings until a decision is supported, as an event loop over
 * three kinds of event: a reading arrives, an attempt fails, or a timer
 * fires. Nothing is decided from one reading.
 */
function readToQuorum(
  params: InteractiveAnalysisParams,
  complete: InteractiveCompletion,
  payload: Record<string, unknown>,
): Promise<QuorumDecision> {
  const slots = [...INTERACTIVE_READING_SLOTS];
  const timing = { ...interactiveTiming(params.source), ...params.timing };
  const { context } = params;
  // One reading per slot: a later answer for the same slot replaces it.
  const readings = new Map<string, Reading>();
  // Running attempts per slot; a hedged slot has more than one.
  const pending = new Map<string, Set<AbortController>>();
  // Slots that were given a duplicate attempt, and ones the fallback read.
  const hedged = new Set<string>();
  const fallback = new Set<string>();
  // Last failure of a slot that has no reading.
  const failures = new Map<string, unknown>();
  let hintedRead = false;
  let proposalShared = false;
  let settled = false;
  const timers: Array<ReturnType<typeof setTimeout>> = [];

  const diagnose = (diagnostic: InteractiveDiagnostic) => {
    try {
      params.onDiagnostic?.(diagnostic);
    } catch {
      // Diagnostics can never change the analysis.
    }
  };
  const ordered = () =>
    slots.flatMap((slot) => {
      const reading = readings.get(slot);
      return reading ? [reading] : [];
    });
  const sameConclusion = (left: Reading, right: Reading) =>
    isReady(left) && isReady(right)
      ? compareReadings(left.outcome, right.outcome, context).agreed
      : needsInput(left) && needsInput(right);
  /** Server-established evidence that the readings so far cannot decide. */
  const nonAgreement = () => {
    const all = ordered();
    return all.some(
      (reading, index) =>
        reading.outcome.kind === "unusable" ||
        all.slice(index + 1).some((other) => !sameConclusion(reading, other)),
    );
  };
  const withinDeadline = () =>
    timing.deadlineAt == null || timing.deadlineAt - Date.now() > 1000;

  /** Field names and fixed server text only; never a value from a reading. */
  const feedback = () => {
    const all = ordered();
    const disagreement = new Set<string>();
    const notes = new Set<string>();
    const issues = new Map<string, Record<string, unknown>>();
    all.forEach((reading, index) => {
      if (reading.outcome.kind === "unusable") {
        for (const note of reading.outcome.notes) {
          notes.add(FEEDBACK_NOTES[note]);
        }
        for (const issue of reading.outcome.issues) {
          const entry = {
            itemIndex: issue.itemIndex,
            field: feedbackField(issue.field),
            reason: issue.reason,
          };
          issues.set(JSON.stringify(entry), entry);
        }
        return;
      }
      for (const other of all.slice(index + 1)) {
        if (other.outcome.kind === "unusable") continue;
        if (!isReady(reading) || !isReady(other)) {
          if (!sameConclusion(reading, other)) disagreement.add("decision");
          continue;
        }
        const comparison = compareReadings(
          reading.outcome,
          other.outcome,
          context,
        );
        if (!comparison.agreed) {
          for (const field of comparison.fields) disagreement.add(field);
        }
      }
    });
    return {
      instruction: FEEDBACK_INSTRUCTION,
      ...(disagreement.size ? { disagreement: [...disagreement] } : {}),
      ...(notes.size ? { notes: [...notes] } : {}),
      ...(issues.size ? { issues: [...issues.values()].slice(0, 20) } : {}),
    };
  };

  return new Promise<QuorumDecision>((resolve, reject) => {
    const onAbort = () => finish(() => reject(params.signal?.reason));
    const finish = (settle: () => void) => {
      if (settled) return;
      settled = true;
      for (const timer of timers) clearTimeout(timer);
      params.signal?.removeEventListener("abort", onAbort);
      // Attempts that can no longer change the outcome stop immediately.
      for (const controllers of pending.values()) {
        for (const controller of controllers)
          controller.abort(noLongerNeeded());
      }
      pending.clear();
      settle();
    };
    const isPending = (slot: string) => (pending.get(slot)?.size ?? 0) > 0;
    const awaitsReading = (slot: string) =>
      isPending(slot) && !readings.has(slot);

    const start = (
      slot: string,
      options: { model: string; hinted?: boolean; secondLook?: boolean },
    ) => {
      const hinted = options.hinted === true;
      if (hinted) hintedRead = true;
      const controller = new AbortController();
      const controllers = pending.get(slot) ?? new Set<AbortController>();
      pending.set(slot, controllers.add(controller));
      complete(
        "read",
        options.model,
        hinted ? { ...payload, serverFeedback: feedback() } : payload,
        {
          signal: controller.signal,
          // The first reading's category and wording are the ones saved, so
          // the second is not asked to write them.
          slim: slot !== slots[0],
          hinted,
        },
      ).then(
        (raw) =>
          advance(() => {
            // Whichever attempt answers first is the slot's reading.
            for (const other of controllers) {
              if (other !== controller) other.abort(noLongerNeeded());
            }
            pending.delete(slot);
            failures.delete(slot);
            const previous = readings.get(slot);
            // The category is settled without the user, so a second look
            // that only asks about it leaves the slot's first transactions.
            if (
              options.secondLook &&
              previous &&
              finalOutcome(previous.outcome).kind === "ready" &&
              asksOnlyForCategory(raw)
            ) {
              diagnose({
                stage: "reading",
                outcome: "category_open",
                fields: ["category"],
              });
              return;
            }
            record({
              slot,
              model: options.model,
              hinted,
              outcome: interpretReading(raw, params),
            });
          }),
        (error: unknown) =>
          advance(() => {
            controllers.delete(controller);
            // A failed second look leaves the slot's first reading in place,
            // and a failed attempt does not end a running duplicate.
            if (options.secondLook || controllers.size || readings.has(slot)) {
              return;
            }
            // The usual model is not working for this reading: the fallback
            // model reads it instead, once.
            if (
              !fallback.has(slot) &&
              !isAbortError(error) &&
              withinDeadline()
            ) {
              useFallback(slot);
              return;
            }
            failures.set(slot, error);
          }),
      );
    };

    const useFallback = (slot: string) => {
      fallback.add(slot);
      diagnose({ stage: "quorum", outcome: "fallback", fields: [] });
      start(slot, { model: INTERACTIVE_FALLBACK_MODEL });
    };

    const record = (reading: Reading) => {
      const { outcome } = reading;
      if (outcome.kind === "unusable") {
        diagnose({
          stage: "reading",
          outcome: "unusable",
          fields: [
            ...outcome.notes,
            ...new Set(
              outcome.issues.map((issue) => feedbackField(issue.field)),
            ),
          ],
        });
      } else if (isReady(reading)) {
        for (const other of ordered()) {
          if (other.slot === reading.slot || !isReady(other)) continue;
          const comparison = compareReadings(
            reading.outcome,
            other.outcome,
            context,
          );
          diagnose({
            stage: "quorum",
            outcome: comparison.agreed ? "agreed" : "disagreed",
            fields: comparison.agreed ? [] : comparison.fields,
          });
        }
        if (!proposalShared) {
          proposalShared = true;
          try {
            params.onProposal?.(reading.outcome.items);
          } catch {
            // Optional overlap only; it can never change the analysis.
          }
        }
      } else {
        diagnose({
          stage: "reading",
          outcome: outcome.kind === "ask" ? "question" : "destination_conflict",
          fields: [],
        });
      }
      readings.set(reading.slot, reading);
    };

    const approval = (): QuorumDecision | null => {
      const [primary, partner] = slots.map((slot) => readings.get(slot));
      if (!primary || !partner || !isReady(primary) || !isReady(partner)) {
        return null;
      }
      if (!compareReadings(primary.outcome, partner.outcome, context).agreed) {
        return null;
      }
      return {
        kind: "approve",
        primary: withRecognizedCategories(primary, partner, context),
        path: hintedRead
          ? "quorum_second_look"
          : [primary, partner].some(
                (reading) => reading.model === INTERACTIVE_FALLBACK_MODEL,
              )
            ? "quorum_fallback"
            : hedged.size
              ? "quorum_hedged"
              : "quorum",
      };
    };

    const question = (askers: Reading[]): QuorumDecision => {
      const conflicts = askers.flatMap((reading) =>
        reading.outcome.kind === "conflict" ? [reading.outcome.issue] : [],
      );
      // The same deterministic conflict from both readings is the server's
      // own question; otherwise a reading's own wording is used.
      if (
        conflicts.length >= 2 &&
        JSON.stringify(conflicts[0].conflict) ===
          JSON.stringify(conflicts[1].conflict)
      )
        return { kind: "conflict", issue: conflicts[0] };
      // One about the category never takes the place of any other.
      const asked = askers.flatMap(({ outcome }) =>
        outcome.kind === "ask" ? [outcome] : [],
      );
      const shown =
        asked.find((outcome) => !outcome.isCategory) ??
        (conflicts.length ? null : asked[0]);
      return shown
        ? { kind: "ask", question: shown.question }
        : { kind: "conflict", issue: conflicts[0] };
    };

    /**
     * After the second look, every reading still says the source holds
     * something this contract cannot record or ask about. One reading that
     * accounts for the source, or a disagreement, stays retryable.
     */
    const unrecordable = (responded: Reading[]) =>
      hintedRead &&
      responded.length === slots.length &&
      responded.every(
        (reading) =>
          reading.outcome.kind === "unusable" &&
          reading.outcome.notes.every(
            (note) =>
              note === "source_review" || note === "question_destination",
          ),
      );

    /** Every attempt has settled without a supported decision. */
    const conclude = () => {
      let responded = ordered();
      let askers = responded.filter(needsInput);
      const everyoneAnswered = responded.length === slots.length;
      if (
        !hintedRead &&
        everyoneAnswered &&
        nonAgreement() &&
        withinDeadline()
      ) {
        // One second look, told only which fields were in question: by the
        // readings that cannot be used, else by a lone asker, else by both.
        const unusable = responded.filter(
          (reading) => reading.outcome.kind === "unusable",
        );
        const again = unusable.length
          ? unusable
          : askers.length === 1
            ? askers
            : responded;
        diagnose({ stage: "quorum", outcome: "second_look", fields: [] });
        for (const reading of again) {
          start(reading.slot, {
            model: reading.model,
            hinted: true,
            secondLook: true,
          });
        }
        return;
      }
      // No other look follows: a reading held back only for its category now
      // counts as what it otherwise is, and is compared like any other.
      for (const reading of responded) {
        const outcome = finalOutcome(reading.outcome);
        readings.set(reading.slot, { ...reading, outcome });
      }
      const approved = approval();
      if (approved) return finish(() => resolve(approved));
      responded = ordered();
      askers = responded.filter(needsInput);
      if (askers.length && everyoneAnswered) {
        return finish(() => resolve(question(askers)));
      }
      const [left, right] = responded;
      // Every financial field is agreed and only a category is not: that
      // never withholds the transaction or asks the user.
      if (everyoneAnswered && isReady(left) && isReady(right)) {
        const contested = contestedCategories(
          left.outcome,
          right.outcome,
          context,
        );
        if (contested) {
          return finish(() =>
            resolve({
              kind: "approve",
              primary: withRecognizedCategories(left, right, context),
              path: "quorum_category_contested",
              contested,
            }),
          );
        }
      }
      // Two usable readings that still differ after their second look on a
      // value the user can settle: the user is asked, nothing is saved.
      // The app echoes only question and answer text, so a dispute question
      // cannot be recognised in answers: none is asked once answers exist,
      // which also means the same dispute is never asked twice.
      const dispute =
        params.askWhenReadingsDisagree === true &&
        params.request.answers.length === 0 &&
        hintedRead &&
        everyoneAnswered &&
        withinDeadline() &&
        isReady(left) &&
        isReady(right)
          ? disputeBetween(left.outcome, right.outcome, context)
          : null;
      if (dispute) {
        const error = undecided(responded);
        return finish(() => resolve({ kind: "dispute", dispute, error }));
      }
      // A reading that never arrived is a provider failure.
      const failure = [...failures.values()].pop();
      finish(() =>
        reject(
          withinDeadline()
            ? (failure ?? undecided(responded))
            : new Error("Analysis timed out: request deadline exceeded"),
        ),
      );
    };

    /** The readings settled without a decision; the error says why. */
    const undecided = (responded: Reading[]) => {
      const error = unrecordable(responded)
        ? new InteractiveUnrecordableInputError()
        : new InteractiveClarificationError();
      error.quorum = {
        readings: responded.map((reading) => {
          const { outcome } = reading;
          return [
            reading.slot,
            reading.hinted ? "second_look" : "first_look",
            reading.model === INTERACTIVE_FALLBACK_MODEL
              ? "fallback"
              : "reader",
            outcome.kind,
            ...(outcome.kind === "unusable"
              ? [
                  outcome.notes.join("+"),
                  [
                    ...new Set(
                      outcome.issues.map((issue) => feedbackField(issue.field)),
                    ),
                  ].join("+"),
                ]
              : []),
          ]
            .filter(Boolean)
            .join(":");
        }),
        disagreement: feedback().disagreement ?? [],
      };
      return error;
    };

    const advance = (apply: () => void) => {
      if (settled) return;
      try {
        apply();
        const approved = approval();
        if (approved) return finish(() => resolve(approved));
        const askers = ordered().filter(needsInput);
        if (askers.length >= 2) return finish(() => resolve(question(askers)));
        if (!slots.some(isPending)) conclude();
      } catch (error) {
        finish(() => reject(error));
      }
    };

    if (params.signal?.aborted) return onAbort();
    params.signal?.addEventListener("abort", onAbort, { once: true });
    // A reading that has not arrived in time gets a second, concurrent
    // attempt; one that still has not arrived is also read by the fallback
    // model. Nothing is cancelled: the first answer is the slot's reading.
    timers.push(
      setTimeout(() => {
        if (settled) return;
        for (const slot of slots) {
          if (!awaitsReading(slot) || hedged.has(slot) || fallback.has(slot)) {
            continue;
          }
          hedged.add(slot);
          diagnose({ stage: "quorum", outcome: "hedge", fields: [] });
          start(slot, { model: INTERACTIVE_READER_MODEL });
        }
      }, timing.hedgeMs),
    );
    timers.push(
      setTimeout(() => {
        if (settled || !withinDeadline()) return;
        for (const slot of slots) {
          if (awaitsReading(slot) && !fallback.has(slot)) useFallback(slot);
        }
      }, timing.fallbackMs),
    );
    for (const slot of slots) start(slot, { model: INTERACTIVE_READER_MODEL });
  });
}

/**
 * The categories when both readings call one stated and name different ones.
 * Each of the two labels is resolved like any inferred one. When the user's
 * preferences and rules lead both to the same category, that is the answer;
 * otherwise neither label is reliable and the item stays unclassified.
 */
async function resolveContestedCategories(
  items: InteractiveItem[],
  contested: ReadonlyMap<number, string>,
  resolve: (items: InteractiveItem[]) => Promise<InteractiveItem[]>,
): Promise<InteractiveItem[]> {
  const inferred = items.map((item, index) =>
    contested.has(index) ? withoutStatedCategory(item) : item,
  );
  const [resolved, alternatives] = await Promise.all([
    resolve(inferred),
    resolve(
      inferred.map((item, index) => ({
        ...item,
        category: contested.get(index) ?? item.category,
      })),
    ),
  ]);
  return resolved.map((item, index) =>
    contested.has(index) && item.category !== alternatives[index].category
      ? { ...item, category: "other" }
      : item,
  );
}

/**
 * Resolver-on precedence for extracted items. A category the user stated is
 * left alone, as before. Otherwise a learned preference in the item's own
 * server-resolved Space, then a remembered description, decides; failing
 * those, one rule applies to the label extraction produced, as before. This
 * step makes no model call, so no past choices are read for it.
 */
async function resolveInteractiveCategories(
  items: InteractiveItem[],
  ctx: CategoryContext,
  session: CategoryResolverSession,
): Promise<InteractiveItem[]> {
  const text = (value: unknown) => (typeof value === "string" ? value : null);
  const origins: Record<string, number> = {};
  const resolved = await Promise.all(
    items.map(async (item) => {
      if (item.explicitFields.includes("category")) return item;
      const { category, origin } = await session.resolve({
        ctx,
        // Validation resolved this against the caller's authorized Spaces.
        householdId: item.destination.householdId,
        transactionType: item.type,
        transaction: {
          merchant: text(item.merchant),
          description: text(item.description),
          amount: item.amount,
          currency: item.currency,
          date: item.date,
        },
        hint: { category: item.category, verified: true },
      });
      origins[origin] = (origins[origin] ?? 0) + 1;
      return { ...item, category };
    }),
  );
  // Counts and codes only; never transaction content.
  console.log("[analyze-expense][interactive] category resolver", {
    itemCount: items.length,
    origins,
    lookups: session.lookups,
  });
  return resolved;
}
/**
 * One provider request per call. Which model reads next, and whether a
 * reading is tried again, is decided by the caller, so every answer is
 * logged and counted under the model that actually gave it.
 */
export function createInteractiveCompletion(
  source: InteractiveSource,
  client = createVertexGenerativeAI({ ...getVertexAiConfigFromEnv() }),
  options: {
    signal?: AbortSignal;
    deadlineAt?: number;
    /** Budget of one provider request; by default from the source. */
    attemptTimeoutMs?: number;
    onAttempt?: (diagnostic: Record<string, string | number>) => void;
  } = {},
): InteractiveCompletion {
  const attemptTimeoutMs =
    options.attemptTimeoutMs ?? interactiveTiming(source).attemptTimeoutMs;
  return async (phase, model, payload, completionOptions = {}) => {
    const languageInstruction = buildAiResponseLanguageInstruction(
      String(objectValue(payload.context).language ?? "en"),
    );
    const signal = completionOptions.signal
      ? options.signal
        ? AbortSignal.any([options.signal, completionOptions.signal])
        : completionOptions.signal
      : options.signal;
    const reads = phase === "read";
    // The language is the only part that varies between requests of one
    // shape, so it comes last and the stable rules form a shared prefix.
    const systemInstruction = `${
      reads
        ? interactiveReaderInstructions({
            hasImage: source.image != null,
            slim: completionOptions.slim === true,
          })
        : phase === "confirm"
          ? INTERACTIVE_DISPUTE_INSTRUCTIONS
          : INTERACTIVE_CLOCK_INSTRUCTIONS
    }\n${languageInstruction}`;
    const generationRequest = {
      contents: [
        {
          role: "user",
          parts: [
            { text: JSON.stringify(payload) },
            ...(source.audio
              ? [
                  {
                    inlineData: {
                      mimeType: normalizeAudioContentType(
                        source.audio.data,
                        source.audio.contentType,
                      ),
                      data: source.audio.data,
                    },
                  },
                ]
              : []),
            ...(source.image
              ? [
                  {
                    inlineData: {
                      mimeType: source.image.contentType,
                      data: source.image.data,
                    },
                  },
                ]
              : []),
          ],
        },
      ],
      generationConfig: {
        // Not every model honours a custom temperature, so nothing here
        // relies on a model repeating itself.
        temperature: 0,
        responseMimeType: "application/json",
        ...(reads ? {} : { responseSchema: INTERACTIVE_QUESTION_SCHEMA }),
      },
    };
    let maxOutputTokens = reads ? 12000 : 4096;
    // A MAX_TOKENS response is incomplete even when its JSON parses. It is
    // the one failure repeated here: only more room on the same model helps.
    for (let attempt = 1; attempt <= 2; attempt++) {
      signal?.throwIfAborted();
      if (options.deadlineAt != null && Date.now() >= options.deadlineAt) {
        throw new Error("Analysis timed out: request deadline exceeded");
      }
      const startedAt = Date.now();
      const diagnostic = {
        phase,
        model,
        attempt,
        ...(reads
          ? { reading: completionOptions.slim ? "second" : "first" }
          : {}),
        ...(completionOptions.hinted ? { hinted: 1 } : {}),
        // Size of the rules sent with this call (characters, not content).
        systemChars: systemInstruction.length,
      };
      let response;
      try {
        response = await runWithTimeout({
          timeoutMs: attemptTimeoutMs,
          timeoutMessage:
            "Analysis timed out: model attempt exceeded its budget",
          signal,
          operation: (attemptSignal) =>
            client
              .getGenerativeModel({ model, systemInstruction })
              .generateContent(
                {
                  ...generationRequest,
                  generationConfig: {
                    ...generationRequest.generationConfig,
                    maxOutputTokens,
                  },
                },
                { signal: attemptSignal },
              ),
        });
      } catch (error) {
        emitAttempt(options, {
          ...diagnostic,
          elapsedMs: Date.now() - startedAt,
          // A call this request cancelled itself (a reading that is no longer
          // needed) is not a provider failure.
          outcome: signal?.aborted ? "cancelled" : "provider_error",
          maxOutputTokens,
          ...modelDiagnostics(error),
        });
        signal?.throwIfAborted();
        if (isTruncated(error) && attempt === 1) {
          maxOutputTokens *= 2;
          continue;
        }
        throw error;
      }
      const text = response.response.text();
      try {
        const parsed = JSON.parse(text);
        emitAttempt(options, {
          ...diagnostic,
          elapsedMs: Date.now() - startedAt,
          outcome: "success",
          maxOutputTokens,
          ...(reads ? { readingDecision: readingDecision(parsed) } : {}),
          ...modelDiagnostics(response.response.raw),
        });
        return parsed;
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        emitAttempt(options, {
          ...diagnostic,
          elapsedMs: Date.now() - startedAt,
          outcome: "invalid_json",
          maxOutputTokens,
          ...modelDiagnostics(response.response.raw),
          ...responseTextDiagnostics(text, error),
        });
        throw new InteractiveModelResponseError();
      }
    }
    throw new InteractiveModelResponseError();
  };
}

function isTruncated(error: unknown): boolean {
  return error instanceof Error && error.message === "MODEL_OUTPUT_TRUNCATED";
}

/** A fixed enum only: model output is never copied into a log. */
function readingDecision(value: unknown): string {
  const decision = objectValue(value).decision;
  return decision === "ready" || decision === "correction"
    ? decision
    : "invalid";
}


function emitAttempt(
  options: {
    onAttempt?: (diagnostic: Record<string, string | number>) => void;
  },
  diagnostic: Record<string, string | number>,
) {
  // Diagnostics contain only machine metadata, never audio, text or model output.
  try {
    options.onAttempt?.(diagnostic);
  } catch {
    /* Logging cannot fail analysis. */
  }
}

const CANDIDATE_FINISH_REASONS = [
  "FINISH_REASON_UNSPECIFIED",
  "STOP",
  "MAX_TOKENS",
  "SAFETY",
  "RECITATION",
  "LANGUAGE",
  "OTHER",
  "BLOCKLIST",
  "PROHIBITED_CONTENT",
  "SPII",
  "MALFORMED_FUNCTION_CALL",
  "IMAGE_SAFETY",
  "UNEXPECTED_TOOL_CALL",
];
const TRAFFIC_TYPES = [
  "TRAFFIC_TYPE_UNSPECIFIED",
  "ON_DEMAND",
  "ON_DEMAND_PRIORITY",
  "ON_DEMAND_FLEX",
  "PROVISIONED_THROUGHPUT",
];
const PROMPT_BLOCK_REASONS = [
  "BLOCKED_REASON_UNSPECIFIED",
  "SAFETY",
  "OTHER",
  "BLOCKLIST",
  "PROHIBITED_CONTENT",
  "IMAGE_SAFETY",
];

// Distinguishes malformed JSON from missing visible text, provider blocking and
// truncation using lengths, counts and fixed enums only; never the text itself.
function responseTextDiagnostics(
  text: string,
  error: SyntaxError,
): Record<string, string | number> {
  const shape = !text
    ? "empty"
    : text.startsWith("```")
    ? "fenced"
    : text.startsWith("{")
    ? text.endsWith("}") ? "object" : "object_unterminated"
    : text.startsWith("[")
    ? text.endsWith("]") ? "array" : "array_unterminated"
    : "other";
  // V8 parse messages can quote response text; only a position and a fixed
  // error kind are extracted from them.
  const message = error.message;
  const position = /\bposition (\d+)/.exec(message)?.[1];
  const kind = /Unexpected end of JSON|Unterminated/i.test(message)
    ? "unexpected_end"
    : /after JSON/i.test(message)
    ? "trailing_content"
    : /Unexpected|Expected|Bad/i.test(message)
    ? "unexpected_token"
    : "other";
  return {
    responseTextLength: text.length,
    responseTextShape: shape,
    jsonErrorKind: kind,
    ...(position ? { jsonErrorPosition: Number(position) } : {}),
  };
}

function modelDiagnostics(value: unknown): Record<string, string | number> {
  const data = objectValue(value);
  const usage = objectValue(data.usageMetadata);
  const result: Record<string, string | number> = {};
  const candidates = Array.isArray(data.candidates) ? data.candidates : null;
  if (candidates) {
    result.candidateCount = candidates.length;
    const first = objectValue(candidates[0]);
    if (typeof first.finishReason === "string") {
      result.finishReason = CANDIDATE_FINISH_REASONS.includes(first.finishReason)
        ? first.finishReason
        : "unknown";
    }
    const parts = objectValue(first.content).parts;
    if (Array.isArray(parts)) {
      result.partCount = parts.length;
      result.thoughtPartCount = parts.filter(
        (part: unknown) => objectValue(part).thought === true,
      ).length;
    }
  }
  const blockReason = objectValue(data.promptFeedback).blockReason;
  if (typeof blockReason === "string") {
    result.promptBlockReason = PROMPT_BLOCK_REASONS.includes(blockReason)
      ? blockReason
      : "unknown";
  }
  for (const key of [
    "promptTokenCount",
    "candidatesTokenCount",
    "thoughtsTokenCount",
    "cachedContentTokenCount",
  ]) {
    const count = usage[key];
    if (typeof count === "number" && Number.isSafeInteger(count) && count >= 0)
      result[key] = count;
  }
  // Which capacity served the call; a fixed provider enum, never content.
  if (typeof usage.trafficType === "string") {
    result.trafficType = TRAFFIC_TYPES.includes(usage.trafficType)
      ? usage.trafficType
      : "unknown";
  }
  const status = data.status ?? data.statusCode;
  if (typeof status === "number" && Number.isInteger(status))
    result.status = status;
  if (value instanceof Error && value.message === "MODEL_OUTPUT_TRUNCATED")
    result.finishReason = "MAX_TOKENS";
  if (
    value instanceof Error &&
    (value.name === "TimeoutError" || value.message.includes("timed out"))
  )
    result.errorType = "timeout";
  return result;
}
