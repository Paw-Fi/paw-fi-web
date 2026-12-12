// An edit sent late must not undo a newer confirmed change: a queued edit
// replayed after a lost reply, or an offline edit that arrives after another
// device or member changed the same transaction.
//
// A client that queues edits sends, as `baseline`, the stored values its
// edit was based on, under the same column names as `updates`. For each group
// of fields the edit touches, the stored value decides:
// - it already equals the requested value: nothing to do (a replay);
// - it still equals the baseline: nobody changed it since, the edit applies;
// - anything else: someone changed it since, the stored value stays.
// Groups the edit does not touch are never written, so nothing else is lost.
// A request without a baseline (web, desktop builds that do not send one,
// assistants) behaves exactly as before.

const ALIASES: Record<string, string> = {
  householdId: "household_id",
  accountId: "account_id",
};

/** Fields that only make sense together are kept or dropped together. */
const GROUPS: readonly (readonly string[])[] = [
  ["amount_cents", "currency"],
  ["date", "created_at"],
  ["merchant", "merchant_id", "merchant_structured_name"],
  ["category", "category_icon_key"],
  ["raw_text"],
  ["account_id"],
  ["household_id"],
  ["receipt_image_url"],
  ["is_recurring", "recurrence_rule"],
  ["source"],
];

/** Fields whose stored value can be compared. */
export const BASELINE_COMPARED_FIELDS: ReadonlySet<string> = new Set([
  "amount_cents",
  "currency",
  "date",
  "created_at",
  "merchant",
  "merchant_id",
  "merchant_structured_name",
  "category",
  "raw_text",
  "account_id",
  "household_id",
  "receipt_image_url",
  "is_recurring",
  "recurrence_rule",
  "source",
]);

/** Compared fields that update-expense does not load with the row. */
export const BASELINE_EXTRA_COLUMNS = [
  "merchant",
  "merchant_id",
  "merchant_structured_name",
  "receipt_image_url",
] as const;

const canonical = (field: string) => ALIASES[field] ?? field;

/** The column a request key writes (`householdId` -> `household_id`). */
export const canonicalEditField = canonical;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  const trimmed = String(value).trim();
  return trimmed === "" ? null : trimmed;
}

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (isRecord(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stable(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

/** Equality as stored: formatting the database does not keep is ignored. */
export function sameStoredValue(
  field: string,
  left: unknown,
  right: unknown,
): boolean {
  switch (canonical(field)) {
    case "amount_cents": {
      if (left == null || right == null) return left == null && right == null;
      const a = Number(left);
      const b = Number(right);
      return Number.isFinite(a) && a === b;
    }
    case "currency":
      return text(left)?.toUpperCase() === text(right)?.toUpperCase();
    case "category":
      return text(left)?.toLowerCase() === text(right)?.toLowerCase();
    case "date":
      return text(left)?.slice(0, 10) === text(right)?.slice(0, 10);
    case "created_at": {
      const a = text(left);
      const b = text(right);
      if (a === null || b === null) return a === b;
      const at = Date.parse(a);
      return Number.isFinite(at) && at === Date.parse(b);
    }
    case "account_id":
    case "household_id":
    case "merchant_id":
      return text(left)?.toLowerCase() === text(right)?.toLowerCase();
    case "is_recurring":
      return (left === true) === (right === true);
    case "recurrence_rule":
      return stable(left ?? null) === stable(right ?? null);
    default:
      return text(left) === text(right);
  }
}

/**
 * The keys of `updates` to leave as stored because someone changed their
 * group after the client's baseline. Empty without a usable baseline.
 */
export function staleEditFields(params: {
  updates: Record<string, unknown>;
  baseline: unknown;
  stored: Record<string, unknown>;
}): string[] {
  if (!isRecord(params.baseline)) return [];
  const baseline: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(params.baseline)) {
    baseline[canonical(key)] = value;
  }
  const requestedKeys = Object.keys(params.updates);
  const stale: string[] = [];
  for (const group of GROUPS) {
    const requested = requestedKeys.filter((key) =>
      group.includes(canonical(key)),
    );
    if (requested.length === 0) continue;
    const checked = group.filter(
      (field) =>
        BASELINE_COMPARED_FIELDS.has(field) && Object.hasOwn(baseline, field),
    );
    if (checked.length === 0) continue;
    const alreadyApplied = requested.every((key) => {
      const field = canonical(key);
      return (
        BASELINE_COMPARED_FIELDS.has(field) &&
        sameStoredValue(field, params.updates[key], params.stored[field])
      );
    });
    if (alreadyApplied) continue;
    const unchangedSinceBaseline = checked.every((field) =>
      sameStoredValue(field, baseline[field], params.stored[field]),
    );
    if (unchangedSinceBaseline) continue;
    stale.push(...requested);
  }
  return stale;
}

/** True when the baseline names a field that is not loaded with the row. */
export function baselineNeedsExtraColumns(baseline: unknown): boolean {
  return (
    isRecord(baseline) &&
    BASELINE_EXTRA_COLUMNS.some((field) => Object.hasOwn(baseline, field))
  );
}
