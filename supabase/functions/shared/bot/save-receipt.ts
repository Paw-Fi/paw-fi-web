import { botMessage, resolveBotIntlLocale } from "./bot-messages.ts";
import {
  BOT_ACTION_STATES,
  BOT_TOOL_KINDS,
  type BotTurnLedger,
  isTransactionSaveTool,
  type SavedTransactionFact,
  summarizeBotTurn,
} from "./turn-ledger.ts";

// Receipt lines are written by code from rows the persistence layer returned.
// They contain only stored values, symbols and locale-formatted numbers and
// dates, so they need no translation and cannot disagree with the database.

export const SAVE_RECEIPT_MARKER = "🧾";
const MAX_RECEIPT_LINES = 10;

function formatAmount(fact: SavedTransactionFact, locale: string): string {
  const amount = fact.amount as number;
  const currency = fact.currency as string;
  let formatted: string;
  try {
    formatted = new Intl.NumberFormat(locale, { style: "currency", currency })
      .format(amount);
  } catch {
    formatted = `${amount} ${currency}`;
  }
  return fact.type === "income" ? `+${formatted}` : formatted;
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

export function buildSavedTransactionReceipt(
  saved: readonly SavedTransactionFact[],
  language: unknown,
): string {
  const locale = resolveBotIntlLocale(language);
  const complete = saved.filter((fact) =>
    fact.amount !== null && fact.currency !== null && fact.date !== null
  );
  const lines = complete.slice(0, MAX_RECEIPT_LINES).map((fact) =>
    [
      `${SAVE_RECEIPT_MARKER} ${formatAmount(fact, locale)}`,
      fact.label,
      // The stored category, unless it only repeats the label.
      fact.category.toLowerCase() === fact.label.toLowerCase()
        ? ""
        : fact.category,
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

// The whole reply for a turn whose only requested actions were transaction
// saves (optionally after extracting them), when code can state the outcome
// by itself. No model writes or reviews this text:
// - every requested transaction was stored: a localized confirmation, to
//   which appendTurnStatus adds one receipt line per stored row;
// - none was stored and the outcome of the attempt is unknown: the localized
//   notice that it could not be confirmed.
// Anything else (a rejection to explain, a question to ask, other tools in
// the turn, or a request the model flagged as needing a further answer)
// returns null and the model replies, under the reply verifier.
export function buildBackendTurnReply(
  ledger: BotTurnLedger,
  language: unknown,
): { text: string; replacesStatus: boolean } | null {
  const saves = ledger.executions.filter((item) =>
    isTransactionSaveTool(item.tool)
  );
  if (saves.length === 0) return null;
  const onlySavesAndDrafts = ledger.executions.every((item) =>
    isTransactionSaveTool(item.tool) ||
    (item.kind === BOT_TOOL_KINDS.analysis && item.succeeded)
  );
  if (!onlySavesAndDrafts) return null;

  if (
    saves.every((item) => item.state === BOT_ACTION_STATES.persisted) &&
    ledger.batchRowsNotSaved === 0 &&
    ledger.savedTransactions.length > 0 &&
    ledger.savedTransactions.every((fact) =>
      fact.amount !== null && fact.currency !== null && fact.date !== null
    )
  ) {
    return {
      text: botMessage("actionCompleted", language),
      replacesStatus: false,
    };
  }
  if (
    ledger.savedTransactions.length === 0 &&
    saves.every((item) => item.state === BOT_ACTION_STATES.unknown)
  ) {
    return {
      text: botMessage("outcomeUnconfirmed", language),
      replacesStatus: true,
    };
  }
  return null;
}

// The save tools let the model say, as a structured flag, that the user's
// message asks for something beyond the save. Only then does the model write
// the reply; the flag never affects what is reported as saved.
export function wantsModelFollowUp(
  calls:
    | ReadonlyArray<{ args?: Record<string, unknown> | null } | null | undefined>
    | null
    | undefined,
): boolean {
  return (calls ?? []).some((call) => call?.args?.more_to_answer === true);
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
}): string {
  return [
    stripModelAuthoredReceiptLines(params.text),
    buildSavedTransactionReceipt(
      params.ledger.savedTransactions,
      params.language,
    ),
    // A notice that replaced the reply already says what did not happen. The
    // one notice that says something did happen ("done") still needs the
    // line for whatever part of the request was not stored.
    params.replyWasReplaced &&
      !summarizeBotTurn(params.ledger).writeSucceeded
      ? ""
      : buildSaveStatusLine(params.ledger, params.language),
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
