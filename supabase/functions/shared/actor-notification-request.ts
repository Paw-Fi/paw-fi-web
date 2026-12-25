/**
 * What a save needs to know about the push confirmation to the person who
 * stored a transaction. The messages and the delivery are in
 * actor-transaction-notification.ts, loaded when there is one to send: they
 * would be more than a third of what a save function loads at start.
 */

const MAX_GROUP_IDEMPOTENCY_KEYS = 500;
const MAX_IDEMPOTENCY_KEY_LENGTH = 255;

export type ActorNotificationRequest =
  | { kind: "single" }
  | { kind: "group"; idempotencyKeys: string[] };

export interface ActorNotificationTransaction {
  id: string;
  type: "expense" | "income";
  amountCents: number;
  currency: string;
  category: string;
  dateYmd: string;
  householdId: string | null;
  isPortfolio: boolean;
}

// Callers opt in explicitly. A receipt group lists the save keys of every
// ordinary item it produced; a malformed group cannot be trusted to complete,
// so this transaction is then confirmed on its own.
export function parseActorNotificationRequest(
  value: unknown,
  ownIdempotencyKey: string | null,
): ActorNotificationRequest | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const request = value as Record<string, unknown>;
  if (request.version !== 1) return null;
  if (request.groupIdempotencyKeys === undefined) return { kind: "single" };

  const keys = request.groupIdempotencyKeys;
  const ownKey = ownIdempotencyKey?.trim();
  if (
    !Array.isArray(keys) ||
    !ownKey ||
    keys.length < 2 ||
    keys.length > MAX_GROUP_IDEMPOTENCY_KEYS
  ) {
    return { kind: "single" };
  }
  const normalized: string[] = [];
  for (const key of keys) {
    if (typeof key !== "string") return { kind: "single" };
    const trimmed = key.trim();
    if (!trimmed || trimmed.length > MAX_IDEMPOTENCY_KEY_LENGTH) {
      return { kind: "single" };
    }
    normalized.push(trimmed);
  }
  if (
    new Set(normalized).size !== normalized.length ||
    !normalized.includes(ownKey)
  ) {
    return { kind: "single" };
  }
  return { kind: "group", idempotencyKeys: normalized };
}

export function actorNotificationTransactionFromRow(
  row: unknown,
  isPortfolio: boolean,
): ActorNotificationTransaction | null {
  if (!row || typeof row !== "object") return null;
  const record = row as Record<string, unknown>;
  const id = typeof record.id === "string" ? record.id.trim() : "";
  const type = record.type;
  const amountCents = Number(record.amount_cents);
  const currency =
    typeof record.currency === "string"
      ? record.currency.trim().toUpperCase()
      : "";
  const dateYmd =
    typeof record.date === "string" ? record.date.trim().slice(0, 10) : "";
  if (
    !id ||
    (type !== "expense" && type !== "income") ||
    !Number.isSafeInteger(amountCents) ||
    !currency ||
    dateYmd.length !== 10
  ) {
    return null;
  }
  const householdId =
    typeof record.household_id === "string" && record.household_id.trim()
      ? record.household_id.trim()
      : null;
  return {
    id,
    type,
    amountCents,
    currency,
    category: typeof record.category === "string" ? record.category : "",
    dateYmd,
    householdId,
    isPortfolio: householdId !== null && isPortfolio,
  };
}

export async function notifyActorAfterSave(params: {
  supabase: any;
  userId: string;
  request: ActorNotificationRequest | null;
  isRecurring: boolean;
  transaction: ActorNotificationTransaction | null;
}): Promise<void> {
  const { supabase, userId, request, isRecurring, transaction } = params;
  if (!request || isRecurring || !transaction) return;
  const delivery = await import("./actor-transaction-notification.ts");
  await delivery.sendRequestedActorNotification({
    supabase,
    userId,
    request,
    transaction,
  });
}

export async function sendActorTransactionSummaryBestEffort(params: {
  supabase: any;
  userId: string;
  transactions: ActorNotificationTransaction[];
}): Promise<void> {
  if (params.transactions.length === 0) return;
  const delivery = await import("./actor-transaction-notification.ts");
  await delivery.sendActorTransactionSummaryBestEffort(params);
}

// Delivery continues after the response when the platform keeps the worker
// alive; otherwise the caller waits so the push is not cut off.
export function scheduleActorNotification(
  task: Promise<void>,
): Promise<void> | null {
  const guarded = task.catch((error) => {
    console.error(
      "[actor-transaction-notification] Notification task failed (non-blocking):",
      error,
    );
  });
  const runtime = (
    globalThis as {
      EdgeRuntime?: { waitUntil?: (task: Promise<unknown>) => void };
    }
  ).EdgeRuntime;
  if (typeof runtime?.waitUntil === "function") {
    runtime.waitUntil(guarded);
    return null;
  }
  return guarded;
}
