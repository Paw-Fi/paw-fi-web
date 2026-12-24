import {
  describesItem,
  type LastListedTransaction,
  resolveLastListedSelection,
  type SessionState,
  readActiveTransactionContext,
  storedRowMatches,
  type TransactionMatch,
} from "./session-state.ts";
import {
  type BotToolError,
  toolErrorOf,
  toolFailure,
  toolRefusal,
} from "./tool-errors.ts";

type SupabaseLike = {
  from: (table: string) => any;
};

type SelectionArgs = {
  selection_index?: unknown;
  match?: unknown;
  // The user means transactions the bot saved for them in this chat.
  from_last_saved?: unknown;
  transaction_id?: unknown;
  expense_id?: unknown;
};

// A saved recurring transaction was selected for an edit or deletion. It is
// changed only through manage_recurring, with this series id.
export interface RecurringSelectionRefusal extends BotToolError {
  recurring_id: string;
}

// The tool result for a selection that did not resolve to a transaction.
export function selectionRefusalResult(
  refusal: BotToolError | RecurringSelectionRefusal,
): Record<string, unknown> {
  return {
    ...toolErrorOf(refusal),
    ...("recurring_id" in refusal ? { recurring_id: refusal.recurring_id } : {}),
  };
}

// A change to a selected transaction that did not succeed names that
// transaction, so a retry of the same change on it can be recognised.
export function withSelectedTransaction(
  result: Record<string, unknown>,
  transactionId: string,
): Record<string, unknown> {
  return result.success === true
    ? result
    : { ...result, transaction_id: transactionId };
}

function normalizeMatchString(value: unknown): string {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

function normalizeRow(row: any): LastListedTransaction | null {
  const id = typeof row?.id === "string" ? row.id : "";
  if (!id) return null;
  const amountCents = Number(row?.amount_cents) || 0;
  return {
    id,
    amountMajor: amountCents / 100,
    currency: String(row?.currency || "USD").toUpperCase(),
    date: String(row?.date || "").slice(0, 10),
    category: String(row?.category || ""),
    description: String(row?.raw_text || row?.merchant || ""),
    type:
      String(row?.type || "expense").toLowerCase() === "income"
        ? "income"
        : "expense",
    household_id:
      typeof row?.household_id === "string" ? row.household_id : null,
  };
}

export async function validateActiveBotTransactionId(
  supabase: SupabaseLike,
  expenseId: string,
): Promise<{ candidate: LastListedTransaction } | BotToolError> {
  const { data, error } = await supabase
    .from("expenses")
    .select(
      "id, amount_cents, currency, date, category, raw_text, merchant, type, household_id",
    )
    .eq("id", expenseId)
    .is("deleted_at", null)
    .or("is_recurring.eq.false,is_recurring.is.null")
    .maybeSingle();
  if (error) {
    return toolFailure(
      "TRANSACTION_LOOKUP_FAILED",
      "Unable to verify the selected transaction.",
    );
  }
  const candidate = normalizeRow(data);
  if (!candidate) {
    return toolRefusal(
      "NOT_FOUND",
      "That transaction is no longer available. List recent transactions and try again.",
    );
  }
  return { candidate };
}

export async function resolveBotTransactionSelection(params: {
  supabase: SupabaseLike;
  userId: string;
  args: SelectionArgs;
  items: LastListedTransaction[];
  sessionState?: SessionState | null;
  logPrefix?: string;
  spaceNameByHouseholdId?: (
    householdId: string | null | undefined,
  ) => string | null;
  /** The transactions the bot stored in its latest saving turn, in receipt order. */
  lastSaved?: LastListedTransaction[] | null;
}): Promise<
  | { candidate: LastListedTransaction }
  | {
      needs_disambiguation: true;
      choices: Array<{ index: number; summary: string }>;
      // The searched transactions the choices count, when they are not the
      // listed ones.
      found?: LastListedTransaction[];
    }
  | BotToolError
  | RecurringSelectionRefusal
> {
  // Check for direct transaction ID first
  const directId = [params.args.transaction_id, params.args.expense_id]
    .find((value) => typeof value === "string" && value.trim())
    ?.toString()
    .trim();
  
  if (directId) {
    return await validateActiveBotTransactionId(params.supabase, directId);
  }

  // A transaction the bot itself just saved is selected among those saved
  // rows only, by its position in the receipt or by what it stored. It is
  // never redirected to a listed, remembered or searched transaction.
  if (params.args.from_last_saved === true) {
    const saved = params.lastSaved ?? [];
    if (saved.length === 0) {
      return toolRefusal(
        "NOT_FOUND",
        "No transactions saved in this chat recently can be selected. List the user's transactions and select from that list instead.",
      );
    }
    const selection = resolveLastListedSelection(
      saved,
      params.args,
      params.spaceNameByHouseholdId,
    );
    if (!("candidate" in selection)) return selection;
    // Its receipt position stays numbered, so the user is pointed to the
    // tool that changes it instead of a different row being selected.
    if (selection.candidate.recurring === true) {
      return {
        ...toolRefusal(
          "RECURRING_TRANSACTION",
          "That saved transaction is recurring. delete_transaction and update_transaction do not change recurring transactions, so nothing was changed. Use manage_recurring with this recurring_id: stop ends its future occurrences and keeps its history; delete removes the series.",
        ),
        recurring_id: selection.candidate.id,
      };
    }
    return await validateActiveBotTransactionId(
      params.supabase,
      selection.candidate.id,
    );
  }

  const listedSelection = resolveLastListedSelection(
    params.items,
    params.args,
    params.spaceNameByHouseholdId,
  );
  if (!("error" in listedSelection)) {
    if (!("candidate" in listedSelection)) return listedSelection;
    return await validateActiveBotTransactionId(
      params.supabase,
      listedSelection.candidate.id,
    );
  }

  // The remembered transaction ("it", "that one") stands in only when the
  // call does not describe a transaction itself. A call that names one, by
  // position or by description, is never redirected to another remembered
  // transaction: that could change or delete a row the user did not mean.
  const describesTransaction =
    (params.args.selection_index !== undefined &&
      params.args.selection_index !== null &&
      String(params.args.selection_index).trim() !== "") ||
    describesItem(params.args);

  // Fallback 1: Check active transaction context from session state
  if (params.sessionState && !describesTransaction) {
    const activeTransaction = readActiveTransactionContext(params.sessionState);
    if (activeTransaction?.transaction_id) {
      return await validateActiveBotTransactionId(
        params.supabase,
        activeTransaction.transaction_id,
      );
    }

    // Fallback 2: If there's exactly one item in lastListedTransactions, use it
    if (params.items.length === 1) {
      return await validateActiveBotTransactionId(params.supabase, params.items[0].id);
    }
  }

  // Fallback 3: Database search by description_contains. The other details
  // must fit too, except the category, whose name the model may paraphrase.
  const { category: _category, ...match }: TransactionMatch =
    describesItem(params.args) ? (params.args.match as TransactionMatch) : {};
  const needle = normalizeMatchString(match.description_contains);
  if (!needle) return listedSelection;

  let query = params.supabase
    .from("expenses")
    .select(
      "id, amount_cents, currency, date, category, raw_text, merchant, type, household_id",
    )
    .eq("user_id", params.userId)
    .is("deleted_at", null)
    .or("is_recurring.eq.false,is_recurring.is.null")
    .or(`raw_text.ilike.${containsPattern(needle)},merchant.ilike.${
      containsPattern(needle)
    }`)
    .order("date", { ascending: false })
    .order("created_at", { ascending: false })
    .order("id", { ascending: false })
    .limit(10);

  if (match.date) {
    query = query.eq("date", String(match.date).slice(0, 10));
  }
  if (match.amount != null && Number.isFinite(Number(match.amount))) {
    query = query.eq("amount_cents", Math.round(Number(match.amount) * 100));
  }
  if (match.currency) {
    query = query.eq("currency", String(match.currency).trim().toUpperCase());
  }
  if (match.type) {
    query = query.eq(
      "type",
      String(match.type).toLowerCase() === "income" ? "income" : "expense",
    );
  }

  const { data, error } = await query;
  if (error) {
    return toolFailure(
      "TRANSACTION_LOOKUP_FAILED",
      "Unable to search the transactions right now. Nothing was changed.",
    );
  }
  if (!Array.isArray(data)) return listedSelection;

  const found = data
    .filter((row) => storedRowMatches(row, match))
    .map(normalizeRow)
    .filter((row): row is LastListedTransaction => !!row);
  if (found.length === 0) return listedSelection;

  const searched = resolveLastListedSelection(
    found,
    {},
    params.spaceNameByHouseholdId,
  );
  return "choices" in searched ? { ...searched, found } : searched;
}

// "Contains this text" as a quoted PostgREST filter value, with the user's
// own wildcards and quotes taken literally.
function containsPattern(text: string): string {
  const literal = ["\\", "%", "_"].reduce(
    (value, character) => value.replaceAll(character, `\\${character}`),
    text,
  );
  return JSON.stringify(`%${literal}%`);
}
