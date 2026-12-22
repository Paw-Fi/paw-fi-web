import { supportedCurrencyCode } from "../extracted-currency.ts";
import {
  normalizeAiToolMoneyCents,
  normalizeAiToolTransactionType,
} from "./ai-tool-validation.ts";
import {
  isRecordLookupToolName,
  isWriteMutationToolName,
} from "./mutation-claim-guard.ts";

// Ground truth for one bot turn, built only from tool results. Nothing in here
// is derived from model prose or from the user's wording.

export const BOT_TOOL_KINDS = {
  write: "write",
  lookup: "lookup",
  analysis: "analysis",
  other: "other",
} as const;

export type BotToolKind = typeof BOT_TOOL_KINDS[keyof typeof BOT_TOOL_KINDS];

// Where one requested action stands. Only code sets this, from what the
// backend returned; the model never reports or influences it.
//
// - persisted:    a change was confirmed by the persistence layer.
// - completed:    a read, analysis or draft finished; nothing was changed.
// - failed:       the backend refused or rejected it; nothing was changed.
// - unknown:      it was sent, but whether it was stored could not be
//                 established even after reconciling by its operation key.
// - not_executed: the model asked for it and it never ran.
// - needs_input:  it stopped before acting to ask which record is meant.
export const BOT_ACTION_STATES = {
  persisted: "persisted",
  completed: "completed",
  failed: "failed",
  unknown: "unknown",
  notExecuted: "not_executed",
  needsInput: "needs_input",
} as const;

export type BotActionState =
  typeof BOT_ACTION_STATES[keyof typeof BOT_ACTION_STATES];

export interface BotToolExecution {
  tool: string;
  kind: BotToolKind;
  succeeded: boolean;
  state: BotActionState;
  action?: string;
  evidence: string;
  evidenceTruncated: boolean;
  // The numbered requested changes this call was for (see operation-key.ts),
  // for changes other than transaction saves.
  operations?: string[];
  // The transaction such a change was for, when the call or the backend
  // named it. A failed change is settled only by a confirmed change of the
  // same number and the same transaction.
  target?: string;
  // The transactions a save call asked to store, in request order; null for
  // an unnumbered one. A failed save is settled only when each of them is
  // stored (see sameTransaction).
  saveAttempts?: Array<SaveAttempt | null>;
}

// Values compared to tell a retry of a requested transaction from a
// different transaction given the same number.
export type ComparedSaveField = "type" | "amount" | "currency" | "date";

// What one numbered save attempt asked to store, read from its arguments.
// A value it did not give (currency, date) is null; a value it gave that
// cannot be read is UNREADABLE and never matches a stored one.
export interface SaveAttempt {
  item: number;
  type: string;
  cents: number | string;
  currency: string | null;
  date: string | null;
  // The values its refusal named as the reason, which a corrected retry
  // changes. Every other value must stay the same.
  mayChange: ComparedSaveField[];
}

export interface SavedTransactionFact {
  id: string;
  type: "expense" | "income";
  amount: number | null;
  currency: string | null;
  date: string | null;
  label: string;
  // The stored category key, exactly as persisted.
  category: string;
  recurring: boolean;
}

// A stored change other than a new transaction, described only with values
// the backend returned for it. `tool` selects the symbol it is shown with.
export interface ConfirmedChangeFact {
  tool: string;
  amount: number | null;
  currency: string | null;
  date: string | null;
  label: string;
  category: string;
  // Named parts of the change with their share, such as pockets of a budget.
  parts: string[];
  // A link the change produced for the user, such as an invitation link.
  link: string;
}

export interface BotTurnLedger {
  executions: BotToolExecution[];
  savedTransactions: SavedTransactionFact[];
  // Confirmed changes that are not new transactions: edits, deletions,
  // wallets, transfers, budgets, pockets, recurring items, spaces, settings.
  changes: ConfirmedChangeFact[];
  batchRowsNotSaved: number;
  // Numbered transactions (request_item) asked for and not stored so far,
  // and the rows stored for numbered transactions. A stored row settles a
  // failed attempt only when it has the attempt's number and is the same
  // transaction; repeated failures of one transaction count once.
  unsavedAttempts?: SaveAttempt[];
  storedItems?: Array<{ item: number; fact: SavedTransactionFact }>;
  // Set when the user changed their language in this turn: the reply that
  // confirms it is already written in the new language.
  replyLanguage?: string;
  // A change succeeded in a way the user has to be told about in words,
  // such as an invitation whose email could not be sent.
  needsExplanation?: boolean;
}

export interface BotTurnFacts {
  writeSucceeded: boolean;
  // A requested change that is not confirmed: rejected, of unknown outcome,
  // or never run.
  writeFailed: boolean;
  lookupSucceeded: boolean;
  hasUnsavedDraft: boolean;
  toolFailed: boolean;
  // A transaction save was requested on this turn, whatever became of it.
  saveAttempted: boolean;
  // A change was sent and its outcome could not be established.
  writeOutcomeUnknown: boolean;
  // A change other than a transaction save was requested and is not
  // confirmed.
  otherChangeNotConfirmed: boolean;
}

const EVIDENCE_CHARS_PER_TOOL = 6000;
const EVIDENCE_CHARS_TOTAL = 20000;
const CALENDAR_DATE = /^\d{4}-\d{2}-\d{2}$/;
const TRANSACTION_SAVE_TOOLS = new Set([
  "add_transaction",
  "add_transactions_batch",
]);
// Tools that only produce a draft for the user to confirm. A successful
// draft is never a stored change.
const DRAFT_TOOLS = new Set(["analyze_expense", "draft_budget"]);

export function isTransactionSaveTool(tool: string): boolean {
  return TRANSACTION_SAVE_TOOLS.has(tool);
}
// Keys that carry no user-visible fact: internal identifiers, links and
// transport flags. Dropping them keeps evidence small and free of raw IDs.
const NON_EVIDENCE_KEY =
  /(?:^|_)(?:id|ids|url|key|token)$|^_|^has_selection_memory$/i;

export function createBotTurnLedger(): BotTurnLedger {
  return {
    executions: [],
    savedTransactions: [],
    changes: [],
    batchRowsNotSaved: 0,
    unsavedAttempts: [],
    storedItems: [],
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function hasToolError(result: Record<string, unknown> | null): boolean {
  const error = result?.error;
  return typeof error === "string" ? error.trim().length > 0 : !!error;
}

function compactEvidence(
  value: unknown,
  maxChars: number,
): { text: string; truncated: boolean } {
  let text: string;
  try {
    text = JSON.stringify(
      value,
      (key, item) => (key && NON_EVIDENCE_KEY.test(key) ? undefined : item),
    ) ?? "null";
  } catch {
    text = "null";
  }
  return text.length > maxChars
    ? { text: text.slice(0, maxChars), truncated: true }
    : { text, truncated: false };
}

function toSavedTransactionFact(
  row: unknown,
  typeHint: unknown,
): SavedTransactionFact | null {
  const record = asRecord(row);
  const id = typeof record?.id === "string" ? record.id.trim() : "";
  if (!record || !id) return null;
  const cents = record.amount_cents;
  const major = record.amount;
  const amount = typeof cents === "number" && Number.isFinite(cents)
    ? cents / 100
    : typeof major === "number" && Number.isFinite(major)
    ? major
    : null;
  const currency = typeof record.currency === "string" && record.currency.trim()
    ? record.currency.trim().toUpperCase()
    : null;
  const dateText = typeof record.date === "string"
    ? record.date.slice(0, 10)
    : "";
  const label = [
    record.merchant,
    record.raw_text,
    record.description,
    record.source,
  ]
    .find((item): item is string => typeof item === "string" && !!item.trim());
  return {
    id,
    type: String(record.type ?? typeHint ?? "").toLowerCase() === "income"
      ? "income"
      : "expense",
    amount: amount === null ? null : Math.abs(amount),
    currency,
    date: CALENDAR_DATE.test(dateText) ? dateText : null,
    label: (label ?? "").trim().slice(0, 80),
    category: typeof record.category === "string"
      ? record.category.trim().slice(0, 60)
      : "",
    recurring: record.is_recurring === true,
  };
}

// Accepts either the stored row or the persistence function's response
// envelope ({ success, data: row }); a rejected envelope is never a saved row.
function unwrapSavedRow(data: unknown): Record<string, unknown> | null {
  const outer = asRecord(data);
  if (!outer || typeof outer.id === "string") return outer;
  return outer.success === false ? null : asRecord(outer.data);
}

const text = (value: unknown, max = 80): string =>
  typeof value === "string" ? value.trim().slice(0, max) : "";

// Reads what a confirmed change stored from the tool result that reported
// it. Every value comes from the backend's own response (the stored row, the
// resolved record, the saved budget); nothing is taken from the model's
// arguments or prose. A result that carries no describable row still yields
// a fact, so the change is confirmed even when it cannot be itemized.
function toConfirmedChangeFact(
  tool: string,
  result: Record<string, unknown>,
): ConfirmedChangeFact {
  const row = asRecord(result.updated) ?? asRecord(result.deleted) ??
    asRecord(result.transfer) ?? asRecord(result.budget) ??
    asRecord(result.pocket) ?? asRecord(result.space) ??
    asRecord(result.data) ?? result;
  const cents = [row.amount_cents, row.total_budget_cents].find((value) =>
    typeof value === "number" && Number.isFinite(value)
  ) as number | undefined;
  const major = [row.amountMajor, row.amount].find((value) =>
    typeof value === "number" && Number.isFinite(value)
  ) as number | undefined;
  const amount = cents !== undefined
    ? cents / 100
    : major !== undefined
    ? major
    : null;
  const currency = text(row.currency ?? result.currency, 3).toUpperCase();
  const dateText = text(row.date, 10);
  const route = text(row.from_name) && text(row.to_name)
    ? `${text(row.from_name)} → ${text(row.to_name)}`
    : "";
  const invited = text(result.invited_email, 120);
  const label = route || invited ||
    [
      row.merchant,
      row.raw_text,
      row.description,
      row.name,
    ].map((value) => text(value)).find(Boolean) || "";
  const shares = Array.isArray(result.pockets)
    ? result.pockets
    : Array.isArray(result.updated_pockets)
    ? result.updated_pockets
    : [];
  return {
    tool,
    amount: amount === null ? null : Math.abs(amount),
    currency: currency.length === 3 ? currency : null,
    date: CALENDAR_DATE.test(dateText) ? dateText : null,
    label,
    category: text(row.category, 60),
    link: text(result.invite_url, 500),
    parts: [
      // An invitation names the person first, then the Space.
      ...(invited && text(row.name) ? [text(row.name)] : []),
      ...shares.slice(0, 12).flatMap((share) => {
      const item = asRecord(share);
      const name = text(item?.name, 40);
      const percentage = item?.percentage ?? item?.budget_percentage;
      if (!name) return [];
        return typeof percentage === "number" && Number.isFinite(percentage)
          ? [`${name} ${Number(percentage.toFixed(2))}%`]
          : [name];
      }),
    ],
  };
}

function toolKind(
  tool: string,
  toolResult: unknown,
  stoppedBeforeActing: boolean,
): BotToolKind {
  return DRAFT_TOOLS.has(tool)
    ? BOT_TOOL_KINDS.analysis
    : stoppedBeforeActing
    ? BOT_TOOL_KINDS.other
    : isWriteMutationToolName(tool, toolResult)
    ? BOT_TOOL_KINDS.write
    : isRecordLookupToolName(tool, toolResult)
    ? BOT_TOOL_KINDS.lookup
    : BOT_TOOL_KINDS.other;
}

// A stored row is listed once, however many times a retried or repeated
// call returned it.
function rememberSaved(ledger: BotTurnLedger, fact: SavedTransactionFact) {
  if (!ledger.savedTransactions.some((saved) => saved.id === fact.id)) {
    ledger.savedTransactions.push(fact);
  }
}

// The number the model gave a requested change (request_item), read as
// operation-key.ts reads it. Null when the change is not numbered.
function requestItem(value: unknown): number | null {
  const item = Number(value);
  return Number.isInteger(item) && item > 0 ? item : null;
}

// The request item of each transaction a save call asked for, in order. A
// number repeated within one call cannot identify both rows, so a repeat
// counts as unnumbered.
function requestedSaveItems(
  tool: string,
  args: Record<string, unknown> | null | undefined,
): Array<number | null> {
  if (tool !== "add_transactions_batch") {
    return [requestItem(args?.request_item)];
  }
  const rows = Array.isArray(args?.transactions) ? args.transactions : [];
  if (rows.length === 0) return [null];
  const seen = new Set<number>();
  return rows.map((row) => {
    const item = requestItem(asRecord(row)?.request_item);
    if (item === null || seen.has(item)) return null;
    seen.add(item);
    return item;
  });
}

const UNREADABLE = "?";

// The values a refusal names as the reason a save was refused. Any other
// refusal, or a call that never ran, leaves every value to stay the same.
const REFUSAL_CHANGES: Readonly<Record<string, readonly ComparedSaveField[]>> =
  {
    CURRENCY_UNSUPPORTED: ["currency"],
    CURRENCY_UNRESOLVED: ["currency"],
    CURRENCY_CONTESTED: ["currency"],
    CURRENCY_MISMATCH: ["currency"],
    WALLET_CURRENCY_UNKNOWN: ["currency"],
  };

function refusalChanges(result: unknown): ComparedSaveField[] {
  const code = asRecord(result)?.code;
  return typeof code === "string" && Object.hasOwn(REFUSAL_CHANGES, code)
    ? [...REFUSAL_CHANGES[code]]
    : [];
}

// Reads a save attempt from the arguments the model gave for one
// transaction, as the save tool reads them.
function saveAttempt(
  item: number | null,
  args: Record<string, unknown> | null | undefined,
  mayChange: ComparedSaveField[],
): SaveAttempt | null {
  if (item === null) return null;
  const amount = normalizeAiToolMoneyCents(args?.amount, "amount", {
    required: true,
    allowNegative: true,
  });
  const cents = amount.ok && typeof amount.cents === "number"
    ? amount.cents
    : null;
  const type = normalizeAiToolTransactionType(args?.type);
  const currency = text(args?.currency, 12);
  const date = text(args?.date, 40);
  return {
    item,
    // A negative amount is saved as an expense whatever its type says.
    type: cents !== null && cents < 0
      ? "expense"
      : type.ok
      ? type.type
      : UNREADABLE,
    cents: cents === null ? UNREADABLE : Math.abs(cents),
    currency: currency ? supportedCurrencyCode(currency) ?? UNREADABLE : null,
    date: date
      ? CALENDAR_DATE.test(date.slice(0, 10)) ? date.slice(0, 10) : UNREADABLE
      : null,
    mayChange,
  };
}

// The attempt for each transaction a save call asked for, in request order.
function saveAttempts(
  tool: string,
  args: Record<string, unknown> | null | undefined,
  mayChangeAt: (position: number) => ComparedSaveField[],
): Array<SaveAttempt | null> {
  const rows = tool === "add_transactions_batch" &&
      Array.isArray(args?.transactions)
    ? args.transactions
    : [args];
  return requestedSaveItems(tool, args).map((item, position) =>
    saveAttempt(item, asRecord(rows[position]), mayChangeAt(position))
  );
}

function storedValues(fact: SavedTransactionFact) {
  return {
    type: fact.type,
    cents: fact.amount === null ? null : Math.round(fact.amount * 100),
    currency: fact.currency,
    date: fact.date,
  };
}

// Whether a stored row, or another failed attempt, is the transaction an
// attempt asked for: the same type, amount, currency and date, except the
// values in mayChange. A currency or date the attempt did not give is not
// compared. When this cannot be established the answer is no: a failure
// stays reported rather than a different transaction hiding it.
function sameTransaction(
  attempt: SaveAttempt,
  other: {
    type: string | null;
    cents: number | string | null;
    currency: string | null;
    date: string | null;
  },
  mayChange: readonly ComparedSaveField[],
): boolean {
  const differs = (field: ComparedSaveField, mine: unknown, theirs: unknown) =>
    !mayChange.includes(field) && mine !== theirs;
  return !differs("type", attempt.type, other.type) &&
    !differs("amount", attempt.cents, other.cents) &&
    (attempt.currency === null ||
      !differs("currency", attempt.currency, other.currency)) &&
    (attempt.date === null || !differs("date", attempt.date, other.date));
}

function isStored(ledger: BotTurnLedger, attempt: SaveAttempt): boolean {
  return (ledger.storedItems ?? []).some((stored) =>
    stored.item === attempt.item &&
    sameTransaction(attempt, storedValues(stored.fact), attempt.mayChange)
  );
}

// Counts a requested transaction that was not stored. A numbered one is
// not counted when a row of the turn stored it, or when it repeats a failed
// attempt already counted.
function noteSaveFailed(ledger: BotTurnLedger, attempt: SaveAttempt | null) {
  if (attempt === null) {
    ledger.batchRowsNotSaved += 1;
    return;
  }
  const unsaved = ledger.unsavedAttempts ??= [];
  if (
    isStored(ledger, attempt) ||
    unsaved.some((open) =>
      open.item === attempt.item &&
      sameTransaction(attempt, open, [...attempt.mayChange, ...open.mayChange])
    )
  ) {
    return;
  }
  unsaved.push(attempt);
  ledger.batchRowsNotSaved += 1;
}

// A stored row settles the failed attempts of its number that asked for it.
function noteSaveStored(
  ledger: BotTurnLedger,
  item: number | null,
  fact: SavedTransactionFact,
) {
  if (item === null) return;
  (ledger.storedItems ??= []).push({ item, fact });
  const values = storedValues(fact);
  const open = ledger.unsavedAttempts ?? [];
  const remaining = open.filter((attempt) =>
    attempt.item !== item ||
    !sameTransaction(attempt, values, attempt.mayChange)
  );
  ledger.batchRowsNotSaved -= open.length - remaining.length;
  ledger.unsavedAttempts = remaining;
}

// The identities of the numbered changes a write call other than a save was
// for, as its operation keys identify them.
function writeOperations(
  tool: string,
  args: Record<string, unknown> | null | undefined,
): string[] {
  const item = requestItem(args?.request_item);
  return item === null ? [] : [`change:${tool}:${item}`];
}

// The transaction an edit or deletion was for, when known: the row the
// backend returned for it, the transaction a failed call had selected, or
// the id the call named. A call whose selection found no transaction names
// none.
function changeTarget(
  tool: string,
  args: Record<string, unknown> | null | undefined,
  result: Record<string, unknown> | null,
): string | undefined {
  if (tool !== "update_transaction" && tool !== "delete_transaction") {
    return undefined;
  }
  const row = asRecord(result?.updated) ?? asRecord(result?.deleted);
  return [
    row?.id,
    result?.transaction_id,
    args?.transaction_id,
    args?.expense_id,
  ]
    .map((value) => text(value, 80))
    .find(Boolean);
}

// What a write call was for, recorded on its execution.
function writeIdentity(
  tool: string,
  args: Record<string, unknown> | null | undefined,
  result: Record<string, unknown> | null,
  mayChangeAt: (position: number) => ComparedSaveField[],
): Pick<BotToolExecution, "operations" | "target" | "saveAttempts"> {
  if (TRANSACTION_SAVE_TOOLS.has(tool)) {
    return { saveAttempts: saveAttempts(tool, args, mayChangeAt) };
  }
  const target = changeTarget(tool, args, result);
  return {
    operations: writeOperations(tool, args),
    ...(target ? { target } : {}),
  };
}

// A write that failed or never ran, when what it asked for was done by
// another call of the same turn: every transaction it asked to store is
// stored, or the same numbered change to the same transaction is confirmed.
// It no longer stands for an unconfirmed change. An outcome that is unknown
// is never settled here, nor is a change whose transaction is not known.
function isSettledFailure(
  ledger: BotTurnLedger,
  item: BotToolExecution,
): boolean {
  if (
    item.kind !== BOT_TOOL_KINDS.write ||
    item.succeeded ||
    (item.state !== BOT_ACTION_STATES.failed &&
      item.state !== BOT_ACTION_STATES.notExecuted)
  ) {
    return false;
  }
  if (TRANSACTION_SAVE_TOOLS.has(item.tool)) {
    const attempts = item.saveAttempts ?? [];
    return attempts.length > 0 &&
      attempts.every((attempt) =>
        attempt !== null && isStored(ledger, attempt)
      );
  }
  const operations = item.operations ?? [];
  if (!item.target || operations.length === 0) return false;
  return ledger.executions.some((other) =>
    other.kind === BOT_TOOL_KINDS.write &&
    other.state === BOT_ACTION_STATES.persisted &&
    other.target === item.target &&
    operations.every((operation) => other.operations?.includes(operation))
  );
}

// Returns whether the tool call is confirmed to have done what it is for.
// A save counts only when the persistence layer returned the stored row.
export function recordBotToolExecution(
  ledger: BotTurnLedger,
  toolName: string | null | undefined,
  toolResult: unknown,
  args?: Record<string, unknown> | null,
): boolean {
  const tool = typeof toolName === "string" ? toolName : "";
  const result = asRecord(toolResult);
  // A tool that stopped to ask which record is meant, or to refresh its
  // context, changed nothing and attempted nothing.
  const stoppedBeforeActing = result?.needs_disambiguation === true ||
    result?.status === "context_refresh_required";
  const kind = toolKind(tool, toolResult, stoppedBeforeActing);

  let succeeded: boolean;
  // For a save: the refusal reason of each requested row that failed alone.
  const rowChanges = new Map<number, ComparedSaveField[]>();
  if (tool === "add_transaction") {
    const fact = result?.success === true
      ? toSavedTransactionFact(unwrapSavedRow(result.data), args?.type)
      : null;
    const item = requestedSaveItems(tool, args)[0];
    if (fact) {
      rememberSaved(ledger, fact);
      noteSaveStored(ledger, item, fact);
    } else {
      noteSaveFailed(ledger, saveAttempt(item, args, refusalChanges(result)));
    }
    succeeded = fact !== null;
  } else if (tool === "add_transactions_batch") {
    const rows = Array.isArray(result?.results) ? result.results : [];
    const items = requestedSaveItems(tool, args);
    const requested = Array.isArray(args?.transactions)
      ? args.transactions
      : [];
    let saved = 0;
    for (const [position, row] of rows.entries()) {
      const entry = asRecord(row);
      // A result row names the request row it answers by its index.
      const index = Number(entry?.index);
      const at = Number.isInteger(index) && index >= 0 ? index : position;
      const item = items[at] ?? null;
      // A row replayed under its own operation key is already stored: the
      // persistence function returns the id of the existing transaction.
      const alreadyStored = entry?.duplicate === true &&
        entry.duplicateKind === "request";
      const fact = entry?.success === true || alreadyStored
        ? toSavedTransactionFact(
          { ...asRecord(entry.data), id: entry.id },
          entry.type,
        )
        : null;
      if (fact) {
        rememberSaved(ledger, fact);
        noteSaveStored(ledger, item, fact);
        saved += 1;
      } else {
        rowChanges.set(at, refusalChanges(entry));
        noteSaveFailed(
          ledger,
          saveAttempt(item, asRecord(requested[at]), refusalChanges(entry)),
        );
      }
    }
    // A batch refused as a whole reports no rows; none of them were saved.
    if (rows.length === 0) {
      for (
        const attempt of saveAttempts(tool, args, () => refusalChanges(result))
      ) {
        noteSaveFailed(ledger, attempt);
      }
    }
    succeeded = saved > 0;
  } else if (
    kind === BOT_TOOL_KINDS.write || kind === BOT_TOOL_KINDS.analysis
  ) {
    succeeded = result?.success === true && !hasToolError(result);
    // Parts of a change the tool itself reports as not stored.
    if (Array.isArray(result?.not_saved)) {
      ledger.batchRowsNotSaved += result.not_saved.length;
    }
    if (succeeded && result && kind === BOT_TOOL_KINDS.write) {
      ledger.changes.push(toConfirmedChangeFact(tool, result));
      if (tool === "set_language" && text(result.language, 12)) {
        ledger.replyLanguage = text(result.language, 12);
      }
      if (tool === "create_space_invite" && result.email_sent !== true) {
        ledger.needsExplanation = true;
      }
    }
  } else {
    succeeded = result !== null && result.success !== false &&
      !hasToolError(result) && !stoppedBeforeActing;
  }

  const state: BotActionState = stoppedBeforeActing
    ? BOT_ACTION_STATES.needsInput
    : kind === BOT_TOOL_KINDS.write
    ? succeeded
      ? BOT_ACTION_STATES.persisted
      : result?.outcome_unknown === true
      ? BOT_ACTION_STATES.unknown
      : BOT_ACTION_STATES.failed
    : succeeded
    ? BOT_ACTION_STATES.completed
    : BOT_ACTION_STATES.failed;

  const evidence = compactEvidence(toolResult, EVIDENCE_CHARS_PER_TOOL);
  ledger.executions.push({
    tool,
    kind,
    succeeded,
    state,
    ...(typeof result?.action === "string" ? { action: result.action } : {}),
    evidence: evidence.text,
    evidenceTruncated: evidence.truncated,
    ...(kind === BOT_TOOL_KINDS.write
      ? writeIdentity(
        tool,
        args,
        result,
        (position) => rowChanges.get(position) ?? refusalChanges(result),
      )
      : {}),
  });
  return succeeded;
}

// Tool calls the model asked for that were never run, for example because
// the turn reached its tool limit. They are recorded so that a requested
// change that did not happen is never silently absent from the turn.
export function recordUnexecutedToolCalls(
  ledger: BotTurnLedger,
  calls:
    | ReadonlyArray<{ name?: unknown; args?: unknown } | null | undefined>
    | null
    | undefined,
): void {
  for (const call of calls ?? []) {
    const tool = typeof call?.name === "string" ? call.name : "";
    if (!tool) continue;
    const args = asRecord(call?.args);
    if (TRANSACTION_SAVE_TOOLS.has(tool)) {
      for (const attempt of saveAttempts(tool, args, () => [])) {
        noteSaveFailed(ledger, attempt);
      }
    }
    const kind = toolKind(tool, null, false);
    ledger.executions.push({
      tool,
      kind,
      succeeded: false,
      state: BOT_ACTION_STATES.notExecuted,
      evidence: JSON.stringify({ status: BOT_ACTION_STATES.notExecuted }),
      evidenceTruncated: false,
      ...(kind === BOT_TOOL_KINDS.write
        ? writeIdentity(tool, args, null, () => [])
        : {}),
    });
  }
}

export function summarizeBotTurn(ledger: BotTurnLedger): BotTurnFacts {
  // A failed attempt at a change that a later call of the turn stored, such
  // as a refused save the model corrected, is not an unconfirmed change.
  const open = ledger.executions.filter((item) =>
    !isSettledFailure(ledger, item)
  );
  const of = (kind: BotToolKind, succeeded: boolean) =>
    open.some((item) => item.kind === kind && item.succeeded === succeeded);
  const writeSucceeded = of(BOT_TOOL_KINDS.write, true);
  return {
    writeSucceeded,
    writeFailed: of(BOT_TOOL_KINDS.write, false),
    lookupSucceeded: of(BOT_TOOL_KINDS.lookup, true),
    hasUnsavedDraft: of(BOT_TOOL_KINDS.analysis, true) && !writeSucceeded,
    toolFailed: open.some((item) => !item.succeeded),
    saveAttempted: ledger.executions.some((item) =>
      TRANSACTION_SAVE_TOOLS.has(item.tool)
    ),
    writeOutcomeUnknown: ledger.executions.some((item) =>
      item.state === BOT_ACTION_STATES.unknown
    ),
    otherChangeNotConfirmed: open.some((item) =>
      item.kind === BOT_TOOL_KINDS.write && !item.succeeded &&
      !TRANSACTION_SAVE_TOOLS.has(item.tool)
    ),
  };
}

// Compact, size-capped record handed to the reply verifier and to corrective
// prompts. Later tools are dropped first if the total budget is exceeded.
export function buildTurnEvidence(ledger: BotTurnLedger): string {
  const facts = summarizeBotTurn(ledger);
  let remaining = EVIDENCE_CHARS_TOTAL;
  const operations = ledger.executions.map((item) => {
    const result = item.evidence.slice(0, Math.max(0, remaining));
    remaining -= result.length;
    return {
      tool: item.tool,
      kind: item.kind,
      outcome: item.succeeded ? "succeeded" : "failed",
      state: item.state,
      ...(item.action ? { action: item.action } : {}),
      result,
      result_truncated: item.evidenceTruncated ||
        result.length < item.evidence.length,
    };
  });
  return JSON.stringify({
    any_write_succeeded: facts.writeSucceeded,
    any_record_lookup_succeeded: facts.lookupSucceeded,
    extracted_draft_not_saved: facts.hasUnsavedDraft,
    saved_transaction_count: ledger.savedTransactions.length,
    batch_rows_not_saved: ledger.batchRowsNotSaved,
    operations,
  });
}

export interface BotTurnAudit {
  operations: Array<{
    tool: string;
    kind: BotToolKind;
    outcome: "succeeded" | "failed";
    state: BotActionState;
    action?: string;
  }>;
  saved_transaction_ids: string[];
  batch_rows_not_saved: number;
}

// Bounded, text-free record for logs and chat_messages.metadata.
export function buildTurnAudit(ledger: BotTurnLedger): BotTurnAudit {
  return {
    operations: ledger.executions.map((item) => ({
      tool: item.tool,
      kind: item.kind,
      outcome: item.succeeded ? "succeeded" as const : "failed" as const,
      state: item.state,
      ...(item.action ? { action: item.action } : {}),
    })),
    saved_transaction_ids: ledger.savedTransactions.map((item) => item.id)
      .slice(0, 50),
    batch_rows_not_saved: ledger.batchRowsNotSaved,
  };
}

// The server-controlled result of one turn, for clients that render or act
// on it. It is computed from tool outcomes only.
export interface BotTurnResult {
  status:
    | "no_change"
    | "persisted"
    | "partially_persisted"
    | "failed"
    | "unknown"
    | "pending_confirmation";
  saved_transactions: SavedTransactionFact[];
  confirmed_changes: ConfirmedChangeFact[];
  not_saved_count: number;
  operations: BotTurnAudit["operations"];
}

export function buildTurnResult(ledger: BotTurnLedger): BotTurnResult {
  const facts = summarizeBotTurn(ledger);
  const status: BotTurnResult["status"] = facts.writeOutcomeUnknown
    ? "unknown"
    : facts.writeSucceeded
    ? facts.writeFailed || ledger.batchRowsNotSaved > 0
      ? "partially_persisted"
      : "persisted"
    : facts.writeFailed
    ? "failed"
    : facts.hasUnsavedDraft
    ? "pending_confirmation"
    : "no_change";
  return {
    status,
    saved_transactions: ledger.savedTransactions.slice(0, 50),
    confirmed_changes: ledger.changes.slice(0, 50),
    not_saved_count: ledger.batchRowsNotSaved,
    operations: buildTurnAudit(ledger).operations,
  };
}
