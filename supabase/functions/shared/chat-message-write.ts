import { normalizeIsoTimestampWithZone } from "./transaction-request-validation.ts";

interface ChatMessageWrite {
  content: string;
  role: "user" | "assistant";
  timestamp: string;
}

export function normalizeChatMessageWrite(
  value: unknown,
  defaultTimestamp: string,
): ChatMessageWrite | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const { content, role, timestamp } = value as Record<string, unknown>;
  if (
    typeof content !== "string" ||
    (role !== "user" && role !== "assistant")
  ) {
    return null;
  }

  if (timestamp === undefined) {
    return { content, role, timestamp: defaultTimestamp };
  }
  if (typeof timestamp === "number" && Number.isSafeInteger(timestamp)) {
    const date = new Date(timestamp);
    if (date.getUTCFullYear() >= 1 && date.getUTCFullYear() <= 9999) {
      return { content, role, timestamp: date.toISOString() };
    }
    return null;
  }
  if (typeof timestamp !== "string") return null;

  const iso = normalizeIsoTimestampWithZone(timestamp);
  if (!iso || iso.length !== 24 || iso.startsWith("0000")) return null;

  // Date can silently roll February 30 (or April 31) into the next month.
  const calendarDate = timestamp.trim().slice(0, 10);
  const midnight = new Date(`${calendarDate}T00:00:00Z`);
  if (
    Number.isNaN(midnight.getTime()) ||
    calendarDate.startsWith("0000") ||
    midnight.toISOString().slice(0, 10) !== calendarDate
  ) {
    return null;
  }

  return { content, role, timestamp: iso };
}
