import { authenticateUser } from "./auth.ts";

export const EMAIL_IMPORT_REVIEW_EXPIRY_HOURS = 72;
/** The most items one review can hold; the submit endpoint refuses larger reviews. */
export const EMAIL_IMPORT_REVIEW_MAX_ITEMS = 100;
/** The destination id a reviewer sends to save into their Personal scope. */
export const EMAIL_IMPORT_PERSONAL_DESTINATION = "personal";
/** The review's actionable state when its Space can no longer be saved to. */
export const EMAIL_IMPORT_CHOOSE_DESTINATION = "choose_destination";
const HELD_FOR_DESTINATION = "heldForDestination";

export interface EmailImportReviewDestination {
  id: string;
  kind: "personal" | "space";
  name: string | null;
}

/**
 * Which review a request may open, as the column and value to look it up by.
 * The link in the email opens it for whoever holds the link. Without one, from
 * a notification or the app, it opens for its signed-in owner only; null is
 * nobody.
 */
export async function emailImportReviewAccess(
  request: Request,
  supabase: any,
  token: string | null | undefined,
): Promise<["token_hash" | "user_id", string] | null> {
  if (token) return ["token_hash", await hashEmailImportReviewToken(token)];
  const { userId } = await authenticateUser(request, supabase);
  return userId ? ["user_id", userId] : null;
}

/**
 * Whether the user can still save into the import's Space. Personal (no
 * Space) is always available; a Space is available only while the user is a
 * member. A failed lookup throws: an unknown answer is never treated as yes
 * or no.
 */
export async function isEmailImportDestinationAvailable(params: {
  supabase: any;
  userId: string;
  householdId: string | null;
}): Promise<boolean> {
  if (!params.householdId) return true;
  const { data, error } = await params.supabase
    .from("household_members")
    .select("id")
    .eq("household_id", params.householdId)
    .eq("user_id", params.userId)
    .maybeSingle();
  if (error) throw error;
  return data != null;
}

/**
 * Whether a Space is a Portfolio Space (its own `households.is_portfolio`):
 * transactions saved there are not split among members. Null when the Space
 * no longer exists. A failed read throws: the flag is never guessed.
 */
export async function loadEmailImportSpaceIsPortfolio(params: {
  supabase: any;
  householdId: string;
}): Promise<boolean | null> {
  const { data, error } = await params.supabase
    .from("households")
    .select("is_portfolio")
    .eq("id", params.householdId)
    .maybeSingle();
  if (error) throw error;
  return data == null ? null : data.is_portfolio === true;
}

/** Personal, then every Space the user currently belongs to. */
export async function listEmailImportDestinations(params: {
  supabase: any;
  userId: string;
}): Promise<EmailImportReviewDestination[]> {
  const { data: memberships, error } = await params.supabase
    .from("household_members")
    .select("household_id")
    .eq("user_id", params.userId);
  if (error) throw error;
  const spaceIds = [
    ...new Set(
      (Array.isArray(memberships) ? memberships : [])
        .map((row: { household_id?: unknown }) => row?.household_id)
        .filter((id: unknown): id is string => typeof id === "string"),
    ),
  ];
  let spaces: Array<{ id?: unknown; name?: unknown }> = [];
  if (spaceIds.length > 0) {
    const { data, error: spacesError } = await params.supabase
      .from("households")
      .select("id, name")
      .in("id", spaceIds);
    if (spacesError) throw spacesError;
    spaces = Array.isArray(data) ? data : [];
  }
  return [
    { id: EMAIL_IMPORT_PERSONAL_DESTINATION, kind: "personal", name: null },
    ...spaces
      .filter(
        (space): space is { id: string; name?: unknown } =>
          typeof space?.id === "string" && spaceIds.includes(space.id),
      )
      .map((space) => ({
        id: space.id,
        kind: "space" as const,
        name: boundedString(space.name, 120),
      }))
      .sort(
        (left, right) =>
          (left.name ?? "").localeCompare(right.name ?? "") ||
          left.id.localeCompare(right.id),
      ),
  ];
}

/**
 * The fields a pending review shows when its Space is no longer available:
 * the action the reviewer must take and the destinations they may choose.
 */
export async function emailImportDestinationAction(params: {
  supabase: any;
  userId: string;
}): Promise<{
  actionRequired: typeof EMAIL_IMPORT_CHOOSE_DESTINATION;
  destinations: EmailImportReviewDestination[];
}> {
  return {
    actionRequired: EMAIL_IMPORT_CHOOSE_DESTINATION,
    destinations: await listEmailImportDestinations(params),
  };
}

/**
 * A transaction the import had already accepted but did not save, because its
 * Space is no longer available or the sender of the email is not confirmed. It
 * waits in the review, unchanged, until the user confirms it. Its wallet,
 * payer and split are dropped: they belong to the Space that is gone, and the
 * save finds the wallet of the destination again.
 */
export function heldEmailImportReviewCandidate(item: Record<string, unknown>): {
  candidate: Record<string, unknown>;
  issues: [];
  evidenceText: string;
} {
  const {
    accountId: _accountId,
    payerUserId: _payerUserId,
    customSplits: _customSplits,
    ...transaction
  } = item;
  return {
    candidate: { ...transaction, [HELD_FOR_DESTINATION]: true },
    issues: [],
    evidenceText: "",
  };
}

/**
 * Whether a review item holds an already accepted transaction (see
 * heldEmailImportReviewCandidate). Its values were checked when the import
 * accepted them and the reviewer cannot change them, so they are not checked
 * again against an email excerpt.
 */
export function isHeldEmailImportReviewItem(item: {
  candidate?: unknown;
  issues?: unknown;
}): boolean {
  return (
    asRecord(item.candidate)?.[HELD_FOR_DESTINATION] === true &&
    Array.isArray(item.issues) &&
    item.issues.length === 0
  );
}

/**
 * The transactions an earlier attempt of this import already saved, by the
 * request key it saved them under. Soft-deleted rows count: the key is still
 * taken, and the user removed that transaction on purpose. A failed lookup
 * throws: an unknown answer is never treated as "not saved".
 */
export async function loadSavedEmailImportRows(params: {
  supabase: any;
  userId: string;
  requestKeys: string[];
}): Promise<Map<string, string>> {
  const saved = new Map<string, string>();
  // Keys travel in the request URL (~140 encoded characters each); one filter
  // with a whole statement's keys exceeds the gateway's URI limit.
  for (
    let start = 0;
    start < params.requestKeys.length;
    start += SAVED_ROW_LOOKUP_BATCH_SIZE
  ) {
    const { data, error } = await params.supabase
      .from("expenses")
      .select("id, import_request_key")
      .eq("user_id", params.userId)
      .in(
        "import_request_key",
        params.requestKeys.slice(start, start + SAVED_ROW_LOOKUP_BATCH_SIZE),
      );
    if (error) {
      // A PostgREST error is a plain object; callers classify Error messages.
      throw new Error(
        `Email import saved-row lookup failed: ${error.message ?? "unknown error"}`,
        { cause: error },
      );
    }
    for (const row of Array.isArray(data) ? data : []) {
      if (
        typeof row?.import_request_key === "string" &&
        typeof row?.id === "string"
      ) {
        saved.set(row.import_request_key, row.id);
      }
    }
  }
  return saved;
}

const SAVED_ROW_LOOKUP_BATCH_SIZE = 40;

/**
 * Gives each held review item the request key the import would have saved it
 * under, so a later save of it can only replay that transaction (the key is
 * unique across all transactions), and records the ones an earlier attempt
 * already saved as saved, with that transaction. Held items are the review's
 * first items, in order. Any failure throws: the caller must not hand out the
 * review.
 */
export async function recordHeldEmailImportReviewItems(params: {
  supabase: any;
  reviewId: string;
  items: Array<{ requestKey: string; savedTransactionId: string | null }>;
}): Promise<void> {
  for (const [sourceIndex, item] of params.items.entries()) {
    const { data, error } = await params.supabase
      .from("email_import_review_items")
      .update({
        save_idempotency_key: item.requestKey,
        ...(item.savedTransactionId
          ? {
              save_status: "saved",
              save_result: {
                id: item.savedTransactionId,
                duplicate: true,
                duplicateKind: "request",
              },
            }
          : {}),
        updated_at: new Date().toISOString(),
      })
      .eq("review_id", params.reviewId)
      .eq("source_index", sourceIndex)
      .eq("save_status", "pending")
      .select("id");
    if (error) throw error;
    if (!Array.isArray(data) || data.length !== 1) {
      throw new Error("EMAIL_IMPORT_HELD_REVIEW_ITEM_NOT_RECORDED");
    }
  }
}

/** The transaction to save, without the review's internal marker. */
export function withoutHeldMarker(
  transaction: Record<string, unknown>,
): Record<string, unknown> {
  const { [HELD_FOR_DESTINATION]: _held, ...rest } = transaction;
  return rest;
}

export function createEmailImportReviewToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return bytesToBase64Url(bytes);
}

export async function hashEmailImportReviewToken(
  token: string,
): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(token),
  );
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

export function isValidReviewToken(token: unknown): token is string {
  return typeof token === "string" && /^[A-Za-z0-9_-]{43}$/.test(token);
}

export function createReviewOptionId(
  issueIndex: number,
  value: string,
): string {
  return `issue:${issueIndex}:${value}`;
}

interface StoredReviewIssue {
  field: string;
  choices: Array<{ id: string; value: unknown }>;
}

interface StoredReviewItem {
  id: string;
  issues: StoredReviewIssue[];
  save_status?: unknown;
  selected_option_ids?: unknown;
}

interface ReviewDecisionInput {
  itemId?: unknown;
  optionIds?: unknown;
  decline?: unknown;
}

export interface ValidatedReviewDecision {
  itemId: string;
  decline: boolean;
  optionIds: string[];
}

export interface EmailImportReviewSource {
  senderEmail: string | null;
  subjectLine: string | null;
  receivedAt: string | null;
  files: Array<{
    name: string;
    status: "processed" | "failed" | "unknown";
    transactionCount: number;
  }>;
}

export interface EmailImportReviewTransaction {
  type?: "expense" | "income";
  amount?: number;
  currency?: string;
  date?: string;
  merchant?: string;
  description?: string;
  category?: string;
}

export function buildEmailImportReviewSource(
  event: Record<string, unknown> | null | undefined,
): EmailImportReviewSource {
  const result = asRecord(event?.result);
  const emailSummary = asRecord(result?.emailSummary);
  const attachmentResults = Array.isArray(result?.attachmentResults)
    ? result.attachmentResults
    : [];

  return {
    senderEmail: boundedString(event?.sender_email, 320),
    subjectLine: boundedString(emailSummary?.subjectLine, 240),
    receivedAt:
      boundedString(emailSummary?.receivedAt, 64) ??
      boundedString(event?.created_at, 64),
    files: attachmentResults.slice(0, 25).flatMap((value) => {
      const attachment = asRecord(value);
      const name = boundedString(attachment?.filename, 240);
      if (!name) return [];
      return [
        {
          name,
          status:
            attachment?.success === true
              ? ("processed" as const)
              : attachment?.success === false
                ? ("failed" as const)
                : ("unknown" as const),
          transactionCount: nonNegativeInteger(attachment?.itemCount),
        },
      ];
    }),
  };
}

export function buildEmailImportReviewItem(
  item: Record<string, unknown>,
): Record<string, unknown> {
  const candidate = asRecord(item.candidate) ?? {};
  const resolved = asRecord(item.resolved_transaction);
  const transaction = buildEmailImportReviewTransaction(resolved ?? candidate);
  const saveResult = asRecord(item.save_result);
  const selectedOptionIds = Array.isArray(item.selected_option_ids)
    ? item.selected_option_ids
        .filter((value): value is string => typeof value === "string")
        .slice(0, 25)
    : null;

  return {
    id: boundedString(item.id, 64) ?? "",
    summary: reviewTransactionSummary(transaction),
    transaction,
    issues: Array.isArray(item.issues) ? item.issues : [],
    options: Array.isArray(item.options) ? item.options : [],
    selectedOptionIds,
    saveStatus: boundedString(item.save_status, 32) ?? "pending",
    transactionId: boundedString(saveResult?.id, 64),
  };
}

function buildEmailImportReviewTransaction(
  value: Record<string, unknown>,
): EmailImportReviewTransaction {
  const type =
    value.type === "expense" || value.type === "income" ? value.type : null;
  const amount =
    typeof value.amount === "number" && Number.isFinite(value.amount)
      ? value.amount
      : null;
  const currency = boundedString(value.currency, 8)?.toUpperCase();
  const date = boundedString(value.date, 32);
  const merchant = boundedString(value.merchant, 160);
  const description = boundedString(value.description, 240);
  const category = boundedString(value.category, 80);

  return {
    ...ifDefined("type", type),
    ...ifDefined("amount", amount),
    ...ifDefined("currency", currency),
    ...ifDefined("date", date),
    ...ifDefined("merchant", merchant),
    ...ifDefined("description", description),
    ...ifDefined("category", category),
  } as EmailImportReviewTransaction;
}

function reviewTransactionSummary(
  transaction: EmailImportReviewTransaction,
): string {
  return (
    transaction.description ??
    transaction.merchant ??
    (transaction.amount != null
      ? `${transaction.currency ?? ""} ${transaction.amount}`.trim()
      : "Transaction awaiting review")
  );
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function boundedString(value: unknown, maxLength: number): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim();
  return normalized ? normalized.slice(0, maxLength) : null;
}

function nonNegativeInteger(value: unknown): number {
  return Number.isInteger(value) && Number(value) >= 0 ? Number(value) : 0;
}

function ifDefined(key: string, value: unknown): Record<string, unknown> {
  return value == null ? {} : { [key]: value };
}

export function validateStoredReviewDecisions(
  items: StoredReviewItem[],
  decisions: ReviewDecisionInput[],
): ValidatedReviewDecision[] | null {
  const itemById = new Map(items.map((item) => [item.id, item]));
  if (itemById.size !== items.length) return null;
  const decisionsByItem = new Map<string, ReviewDecisionInput>();
  for (const decision of decisions) {
    if (
      typeof decision.itemId !== "string" ||
      !itemById.has(decision.itemId) ||
      decisionsByItem.has(decision.itemId)
    ) {
      return null;
    }
    decisionsByItem.set(decision.itemId, decision);
  }

  const terminalStatuses = new Set([
    "saved",
    "duplicate",
    "declined",
    "failed",
  ]);
  const resolvedProcessing = new Map<string, string[]>();
  for (const item of items) {
    if (item.save_status !== "processing") continue;
    if (!Array.isArray(item.selected_option_ids)) continue;
    const selectedOptionIds = item.selected_option_ids;
    if (selectedOptionIds.length === 0 && item.issues.length > 0) continue;
    if (
      selectedOptionIds.some((value) => typeof value !== "string") ||
      !normalizeStoredOptionIds(item, selectedOptionIds as string[])
    ) {
      return null;
    }
    resolvedProcessing.set(
      item.id,
      normalizeStoredOptionIds(item, selectedOptionIds as string[])!,
    );
  }

  // Every open item needs a decision. Clients may also send decisions for items
  // that are settled by now; those are ignored.
  const validated: ValidatedReviewDecision[] = [];
  for (const item of items) {
    if (terminalStatuses.has(String(item.save_status ?? "pending"))) continue;
    const storedOptionIds = resolvedProcessing.get(item.id);
    if (storedOptionIds) {
      validated.push({
        itemId: item.id,
        decline: false,
        optionIds: storedOptionIds,
      });
      continue;
    }
    const decision = decisionsByItem.get(item.id);
    if (!decision) return null;
    if (decision.decline === true) {
      if (
        decision.optionIds !== undefined &&
        (!Array.isArray(decision.optionIds) || decision.optionIds.length > 0)
      ) {
        return null;
      }
      validated.push({ itemId: item.id, decline: true, optionIds: [] });
      continue;
    }
    if (
      !Array.isArray(decision.optionIds) ||
      decision.optionIds.some((value) => typeof value !== "string")
    ) {
      return null;
    }
    const selectedIds = new Set(decision.optionIds as string[]);
    if (selectedIds.size !== item.issues.length) return null;
    const normalizedIds: string[] = [];
    for (const issue of item.issues) {
      const selected = issue.choices.filter((choice) =>
        selectedIds.has(choice.id),
      );
      if (selected.length !== 1) return null;
      normalizedIds.push(selected[0].id);
    }
    validated.push({
      itemId: item.id,
      decline: false,
      optionIds: normalizedIds,
    });
  }
  return validated;
}

function normalizeStoredOptionIds(
  item: StoredReviewItem,
  optionIds: string[],
): string[] | null {
  if (new Set(optionIds).size !== item.issues.length) return null;
  const normalizedIds: string[] = [];
  for (const issue of item.issues) {
    const selected = issue.choices.filter((choice) =>
      optionIds.includes(choice.id),
    );
    if (selected.length !== 1) return null;
    normalizedIds.push(selected[0].id);
  }
  return normalizedIds;
}

export function reviewDecisionOptionIds(params: {
  item: StoredReviewItem;
  decision: ValidatedReviewDecision;
}): string[] {
  if (
    params.item.save_status === "processing" &&
    Array.isArray(params.item.selected_option_ids) &&
    params.item.selected_option_ids.length === params.item.issues.length
  ) {
    return (
      normalizeStoredOptionIds(
        params.item,
        params.item.selected_option_ids as string[],
      ) ?? params.decision.optionIds
    );
  }
  return params.decision.optionIds;
}

/**
 * The stored source excerpt a review item's amount was read from: the chosen
 * option's when the amount was one of the questions, otherwise the one kept
 * with the candidate. Items stored before excerpts were kept return undefined.
 */
export function reviewAmountEvidence(
  item: { candidate?: unknown; issues?: unknown },
  optionIds: string[],
): string | undefined {
  const issues = Array.isArray(item.issues) ? item.issues : [];
  const amountIssue = issues.find(
    (issue) => (issue as { field?: unknown })?.field === "amount",
  ) as { choices?: Array<{ id?: unknown; evidence?: unknown }> } | undefined;
  const evidence = amountIssue
    ? (amountIssue.choices ?? []).find(
        (choice) =>
          typeof choice.id === "string" && optionIds.includes(choice.id),
      )?.evidence
    : (item.candidate as { amountEvidence?: unknown } | null | undefined)
        ?.amountEvidence;
  return typeof evidence === "string" && evidence.trim() ? evidence : undefined;
}

export function resolveStoredReviewDecision(params: {
  candidate: Record<string, unknown>;
  issues: Array<{
    field: string;
    choices: Array<{ id: string; value: unknown }>;
  }>;
  optionIds: string[];
}): Record<string, unknown> | null {
  if (new Set(params.optionIds).size !== params.issues.length) return null;
  const transaction = { ...params.candidate };
  for (const issue of params.issues) {
    const choices = issue.choices.filter((item) =>
      params.optionIds.includes(item.id),
    );
    if (choices.length !== 1) return null;
    transaction[issue.field] = choices[0].value;
  }
  return transaction;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

/**
 * The review item status for one save-transactions-batch result. A replay of
 * the item's own save key (duplicateKind "request", for example a retried
 * submission after a save whose status was never recorded) found the
 * transaction an earlier attempt saved: the item is saved, not a duplicate of
 * another transaction ("semantic").
 */
export function reviewItemSaveStatus(result: {
  success?: boolean;
  duplicate?: boolean;
  duplicateKind?: string;
}): "saved" | "duplicate" | "failed" {
  if (result.duplicate) {
    return result.duplicateKind === "request" ? "saved" : "duplicate";
  }
  return result.success ? "saved" : "failed";
}
