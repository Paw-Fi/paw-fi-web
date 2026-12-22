import { localizeNotificationCategory } from "../notification-localization.ts";
import { botMessage, resolveBotIntlLocale } from "./bot-messages.ts";
import { isWriteMutationToolName } from "./mutation-claim-guard.ts";
import {
  BOT_ACTION_STATES,
  BOT_TOOL_KINDS,
  type BotTurnLedger,
  type ConfirmedChangeFact,
  type SavedTransactionFact,
  summarizeBotTurn,
} from "./turn-ledger.ts";

// Receipt lines are written by code from rows the persistence layer returned.
// They contain only stored values, symbols and locale-formatted numbers and
// dates, so they need no translation and cannot disagree with the database.

export const SAVE_RECEIPT_MARKER = "🧾";
const MAX_RECEIPT_LINES = 10;

function formatMoney(amount: number, currency: string, locale: string): string {
  try {
    return new Intl.NumberFormat(locale, { style: "currency", currency })
      .format(amount);
  } catch {
    return `${amount} ${currency}`;
  }
}

function formatAmount(fact: SavedTransactionFact, locale: string): string {
  const formatted = formatMoney(
    fact.amount as number,
    fact.currency as string,
    locale,
  );
  return fact.type === "income" ? `+${formatted}` : formatted;
}

// A built-in category is shown under its name in the user's language, from
// the same catalog the app's notifications use. A category the user created
// is shown exactly as they stored it.
function categoryLabel(category: string, label: string, language: unknown) {
  if (!category || category.toLowerCase() === label.toLowerCase()) return "";
  return localizeNotificationCategory(category, language) ?? category;
}

function formatDate(date: string, locale: string): string {
  try {
    return new Intl.DateTimeFormat(locale, {
      dateStyle: "medium",
      timeZone: "UTC",
    }).format(new Date(`${date}T00:00:00Z`));
  } catch {
    return date;
  }
}

// The stored transactions a receipt itemizes, in its order: those whose
// amount, currency and date the backend returned. A row the backend reported
// only as already stored (a replayed request) has no values to show and is
// not itemized. Anything numbered by receipt position, such as an undo of
// "the first one", must use this same list.
export function receiptTransactions(
  saved: readonly SavedTransactionFact[],
): SavedTransactionFact[] {
  return saved.filter((fact) =>
    fact.amount !== null && fact.currency !== null && fact.date !== null
  );
}

export function buildSavedTransactionReceipt(
  saved: readonly SavedTransactionFact[],
  language: unknown,
): string {
  const locale = resolveBotIntlLocale(language);
  const complete = receiptTransactions(saved);
  const lines = complete.slice(0, MAX_RECEIPT_LINES).map((fact) =>
    [
      `${SAVE_RECEIPT_MARKER} ${formatAmount(fact, locale)}`,
      fact.label,
      // The stored category, unless it only repeats the label.
      categoryLabel(fact.category, fact.label, language),
      `${formatDate(fact.date as string, locale)}${
        fact.recurring ? " 🔁" : ""
      }`,
    ].filter(Boolean).join(" · ")
  );
  if (complete.length > MAX_RECEIPT_LINES) {
    lines.push(
      `${SAVE_RECEIPT_MARKER} +${complete.length - MAX_RECEIPT_LINES}`,
    );
  }
  return lines.join("\n");
}

// One symbol per kind of change. Symbols need no translation; everything
// after them is a stored value or a locale-formatted number or date.
const CHANGE_SYMBOLS: Record<string, string> = {
  update_transaction: "✏️",
  delete_transaction: "🗑️",
  delete_pocket: "🗑️",
  create_wallet: "👛",
  update_wallet: "👛",
  create_wallet_transfer: "↔️",
  set_budget: "📊",
  confirm_budget: "📊",
  set_pocket: "📊",
  manage_recurring: "🔁",
  create_space: "👥",
  update_space_settings: "👥",
  set_default_space: "👥",
  create_space_invite: "✉️",
  create_custom_category: "🏷️",
  set_currency: "⚙️",
  set_language: "⚙️",
};

// One line per confirmed change that is not a new transaction, written from
// what the backend returned for it. A change with nothing to itemize gets no
// line: the confirmation above it already says it was done.
export function buildConfirmedChangeReceipt(
  changes: readonly ConfirmedChangeFact[],
  language: unknown,
): string {
  const locale = resolveBotIntlLocale(language);
  const lines = changes.flatMap((fact) => {
    const details = [
      fact.amount !== null && fact.currency !== null
        ? formatMoney(fact.amount, fact.currency, locale)
        : "",
      fact.label,
      categoryLabel(fact.category, fact.label, language),
      ...fact.parts,
      // A currency with no amount is itself what changed or was created.
      fact.amount === null && fact.currency ? fact.currency : "",
      fact.date ? formatDate(fact.date, locale) : "",
      fact.link,
    ].filter(Boolean);
    return details.length === 0 ? [] : [
      `${SAVE_RECEIPT_MARKER} ${CHANGE_SYMBOLS[fact.tool] ?? "✅"} ${
        details.join(" · ")
      }`,
    ];
  });
  return lines.slice(0, MAX_RECEIPT_LINES).join("\n");
}

// The marker is reserved for the backend. Any line the model starts with it is
// dropped, so a reply can never carry a receipt that code did not write.
export function stripModelAuthoredReceiptLines(text: string): string {
  return String(text || "")
    .split("\n")
    .filter((line) => !line.trimStart().startsWith(SAVE_RECEIPT_MARKER))
    .join("\n")
    .trim();
}

// Code-authored lines that state where the turn's requested changes stand
// whenever any of them is not confirmed. They are derived from tool outcomes
// only, so they are true even if the reply above them is not:
// - a change whose outcome could not be established is reported as such;
// - transactions that were requested and not stored are counted;
// - any other requested change that is not confirmed is reported;
// - a draft that was produced and not stored is reported as not saved yet.
export function buildSaveStatusLine(
  ledger: BotTurnLedger,
  language: unknown,
): string {
  const facts = summarizeBotTurn(ledger);
  const savedCount = ledger.savedTransactions.length;
  const lines: string[] = [];
  if (facts.writeOutcomeUnknown) {
    lines.push(botMessage("outcomeUnconfirmed", language));
  } else if (savedCount === 0 && facts.saveAttempted) {
    lines.push(botMessage("saveNotConfirmed", language));
  } else if (ledger.batchRowsNotSaved > 0) {
    // Some of what was asked for is stored and some is not: transactions of
    // a larger request, or parts of a change such as individual pockets.
    lines.push(botMessage("someNotSaved", language, ledger.batchRowsNotSaved));
  } else if (facts.hasUnsavedDraft) {
    lines.push(botMessage("notSavedYet", language));
  }
  if (facts.otherChangeNotConfirmed && !facts.writeOutcomeUnknown) {
    lines.push(botMessage("changeNotConfirmed", language));
  }
  return lines.join("\n");
}

// The whole reply for a turn whose only requested actions were changes to
// the user's data (optionally after extracting or drafting them), when code
// can state the outcome by itself. No model writes or reviews this text:
// - every requested change is confirmed by the backend: a localized
//   confirmation, to which appendTurnStatus adds one line per stored
//   transaction and per other confirmed change;
// - nothing was stored and the outcome of every attempt is unknown: the
//   localized notice that it could not be confirmed.
// Anything else (a rejection to explain, a question to ask, a lookup in the
// turn, a part that was not stored) returns null and the model replies,
// under the reply verifier.
export function buildBackendTurnReply(
  ledger: BotTurnLedger,
  language: unknown,
): { text: string; replacesStatus: boolean } | null {
  const writes = ledger.executions.filter((item) =>
    item.kind === BOT_TOOL_KINDS.write
  );
  if (writes.length === 0) return null;
  // A change that succeeded in a way the user must be told about in words
  // (an invitation whose email could not be sent) is left to the model.
  if (ledger.needsExplanation) return null;
  // A language change takes effect in the reply that confirms it.
  language = ledger.replyLanguage ?? language;
  const onlyChangesAndDrafts = ledger.executions.every((item) =>
    item.kind === BOT_TOOL_KINDS.write ||
    (item.kind === BOT_TOOL_KINDS.analysis && item.succeeded)
  );
  if (!onlyChangesAndDrafts) return null;

  if (
    writes.every((item) => item.state === BOT_ACTION_STATES.persisted) &&
    ledger.batchRowsNotSaved === 0 &&
    receiptTransactions(ledger.savedTransactions).length ===
      ledger.savedTransactions.length
  ) {
    return {
      text: botMessage("actionCompleted", language),
      replacesStatus: false,
    };
  }
  if (
    ledger.savedTransactions.length === 0 &&
    ledger.changes.length === 0 &&
    writes.every((item) => item.state === BOT_ACTION_STATES.unknown)
  ) {
    return {
      text: botMessage("outcomeUnconfirmed", language),
      replacesStatus: true,
    };
  }
  return null;
}

// Every tool that changes data requires the model to state, as a structured
// value, whether its calls in this response cover everything the user's
// message asked for. The backend writes the reply only when every such call
// says "complete". A missing or different value means the model still has
// something to answer, so it is asked to: a request is never dropped because
// a flag was left out.
export const REQUEST_COVERAGE = {
  complete: "complete",
  moreRequested: "more_requested",
} as const;

export function coversWholeRequest(
  calls:
    | ReadonlyArray<
      { name?: unknown; args?: Record<string, unknown> | null } | null | undefined
    >
    | null
    | undefined,
): boolean {
  const writes = (calls ?? []).filter((call) =>
    typeof call?.name === "string" && isWriteMutationToolName(call.name)
  );
  return writes.length > 0 &&
    writes.every((call) =>
      call?.args?.request_coverage === REQUEST_COVERAGE.complete
    );
}

// Closes every reply with the facts code can vouch for: a receipt per stored
// transaction, and a status line when something was extracted or attempted
// but not stored. A reply that was already replaced by a backend notice says
// this itself, so it gets receipts only.
export function appendTurnStatus(params: {
  text: string;
  ledger: BotTurnLedger;
  language: unknown;
  replyWasReplaced: boolean;
  // The model said the message asked for more than the confirmed changes,
  // and no model reply to that remainder was delivered.
  remainderUnanswered?: boolean;
}): string {
  const language = params.ledger.replyLanguage ?? params.language;
  return [
    stripModelAuthoredReceiptLines(params.text),
    buildSavedTransactionReceipt(
      params.ledger.savedTransactions,
      language,
    ),
    buildConfirmedChangeReceipt(params.ledger.changes, language),
    // A notice that replaced the reply already says what did not happen. The
    // one notice that says something did happen ("done") still needs the
    // line for whatever part of the request was not stored.
    params.replyWasReplaced &&
      !summarizeBotTurn(params.ledger).writeSucceeded
      ? ""
      : buildSaveStatusLine(params.ledger, language),
    params.remainderUnanswered
      ? botMessage("partNotAnswered", language)
      : "",
  ].filter(Boolean).join("\n\n");
}

// What to tell the user when the turn was interrupted after its tools ran:
// an exception, or a reply that could not be delivered. A generic "something
// went wrong, try again" would be false if a change was already stored, and
// would invite the user to store it a second time. So the text is built from
// the ledger: stored transactions are confirmed with their receipts, an
// attempt of unknown outcome is reported as unconfirmed, and only a turn
// that changed nothing gets the plain failure notice.
export function buildInterruptedTurnText(
  ledger: BotTurnLedger | null | undefined,
  language: unknown,
  failureText: string,
): string {
  if (!ledger) return failureText;
  const facts = summarizeBotTurn(ledger);
  if (!facts.writeSucceeded && !facts.writeFailed) return failureText;
  return appendTurnStatus({
    text: facts.writeSucceeded
      ? botMessage("actionCompleted", language)
      : facts.writeOutcomeUnknown
      ? ""
      : failureText,
    ledger,
    language,
    replyWasReplaced: false,
  });
}
