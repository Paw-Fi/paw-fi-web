// Stable identity for the financial changes one chat message asks for.
//
// A save is keyed by the message it came from and by what it stores, so the
// same message can never store the same transaction twice: not when a
// webhook is delivered again, not when a model request is retried on another
// model, not when a timed-out save is sent again, and not when the model
// repeats a call it already made. The persistence functions already
// deduplicate on this key and return the row stored under it.

export interface BotSaveIntent {
  type: "expense" | "income";
  amount: number;
  currency: string;
  date: string;
  householdId?: string | null;
  accountId?: string | null;
  isRecurring?: boolean;
}

export interface BotOperationKeys {
  /** Call once for each model response, before running its tool calls. */
  beginModelResponse(): void;
  /** The key for one transaction save requested by the current response. */
  saveKey(intent: BotSaveIntent): Promise<string>;
  /** The key for any other change, identified by what it would store. */
  actionKey(tool: string, payload: unknown): Promise<string>;
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * @param turnId The incoming message's own identity: the provider's message
 * id for a webhook, the client's message id for the in-app chat. A turn
 * without one gets a random id, which still protects everything that
 * happens inside that single request.
 */
export function createBotOperationKeys(
  turnId: string | null | undefined,
): BotOperationKeys {
  const turn = (turnId ?? "").trim() || `once:${crypto.randomUUID()}`;
  // Two identical purchases in one model response are two transactions. The
  // same purchase requested again by a later response of the same turn is
  // the one already stored.
  let seenInResponse = new Map<string, number>();
  const keyOf = async (parts: unknown[]): Promise<string> => {
    const fingerprint = await sha256Hex(JSON.stringify([turn, ...parts]));
    const occurrence = seenInResponse.get(fingerprint) ?? 0;
    seenInResponse.set(fingerprint, occurrence + 1);
    return `bot:${fingerprint.slice(0, 40)}:${occurrence}`;
  };
  return {
    beginModelResponse() {
      seenInResponse = new Map();
    },
    saveKey(intent) {
      return keyOf([
        intent.type,
        Math.round(intent.amount * 100),
        intent.currency.trim().toUpperCase(),
        intent.date.trim(),
        (intent.householdId ?? "").trim().toLowerCase(),
        (intent.accountId ?? "").trim().toLowerCase(),
        intent.isRecurring === true,
      ]);
    },
    actionKey(tool, payload) {
      return keyOf([tool, payload]);
    },
  };
}
