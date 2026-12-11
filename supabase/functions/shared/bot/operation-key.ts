// Stable identity for the changes one chat message asks for.
//
// An operation is identified by the message it came from and by which of
// the requested changes it is (the item number the model gives it), never
// by what it stores. A retry that words the category, merchant, note or
// even the amount differently is therefore still the same operation: the
// persistence layer returns what was stored for it, or refuses a
// conflicting payload, and never creates a second record. Two purchases the
// user asked for separately are two items and are both stored, even when
// they are identical.
//
// Keys are derived, not remembered, so they are the same in every process,
// after every restart, and in whatever order the model issues its calls.

export interface BotSaveIntent {
  // Which of the transactions the user asked for this is (request_item).
  item?: unknown;
  type: "expense" | "income";
  amount: number;
  currency: string;
  date: string;
  householdId?: string | null;
  accountId?: string | null;
  isRecurring?: boolean;
}

export interface BotChangeIdentity {
  /** The stable identity of the requested change. */
  key: string;
  /** What this call would store, to tell a repeat from a conflicting call. */
  fingerprint: string;
}

export interface BotOperationKeys {
  /** Call once for each model response, before running its tool calls. */
  beginModelResponse(): void;
  /** The key for one transaction save requested by the current response. */
  saveKey(intent: BotSaveIntent): Promise<string>;
  /** The identity of any other change, from its tool call. */
  changeIdentity(
    tool: string,
    args: Record<string, unknown> | null | undefined,
  ): Promise<BotChangeIdentity>;
  /** A key derived from this message and the given stable parts. */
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

// Arguments that say how the call relates to the request, not what it stores.
const REQUEST_META_ARGS = new Set(["request_item", "request_coverage"]);

// Key order must not change a fingerprint.
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.keys(value as Record<string, unknown>).sort().map((key) => [
      key,
      canonical((value as Record<string, unknown>)[key]),
    ]);
  }
  return value;
}

function itemNumber(value: unknown): number | null {
  const item = Number(value);
  return Number.isInteger(item) && item > 0 ? item : null;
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
  // Used only for a call that carries no item number: identical calls in
  // one model response are then separate changes, and the same call in a
  // later response of the same turn is the one already made. Identical
  // calls are interchangeable, so their order does not affect the keys.
  let seenInResponse = new Map<string, number>();
  const numberedKey = async (parts: unknown[]) =>
    `bot:${(await sha256Hex(JSON.stringify([turn, ...parts]))).slice(0, 40)}:0`;
  const countedKey = async (parts: unknown[]): Promise<string> => {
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
      const item = itemNumber(intent.item);
      // A numbered transaction is one operation whatever it stores. The
      // persistence function compares the stored values itself and refuses
      // a different transaction under the same key.
      if (item !== null) return numberedKey(["save", item]);
      return countedKey([
        intent.type,
        Math.round(intent.amount * 100),
        intent.currency.trim().toUpperCase(),
        intent.date.trim(),
        (intent.householdId ?? "").trim().toLowerCase(),
        (intent.accountId ?? "").trim().toLowerCase(),
        intent.isRecurring === true,
      ]);
    },
    async changeIdentity(tool, args) {
      const payload = canonical(
        Object.fromEntries(
          Object.entries(args ?? {}).filter(([name]) =>
            !REQUEST_META_ARGS.has(name)
          ),
        ),
      );
      const item = itemNumber(args?.request_item);
      return {
        key: item !== null
          ? await numberedKey(["change", tool, item])
          : await countedKey(["change", tool, payload]),
        fingerprint: (await sha256Hex(JSON.stringify(payload))).slice(0, 40),
      };
    },
    actionKey(tool, payload) {
      return countedKey([tool, payload]);
    },
  };
}
