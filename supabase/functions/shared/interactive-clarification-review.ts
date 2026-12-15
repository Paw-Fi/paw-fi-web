import {
  INTERACTIVE_FIELDS,
  type InteractiveRequest,
  type InteractiveSource,
  objectValue,
} from "./interactive-transaction-contract.ts";

export const INTERACTIVE_CLARIFICATION_FIELDS = [
  ...INTERACTIVE_FIELDS,
  "items",
].filter((field) => field !== "walletId" && field !== "spaceId");

// Destination selection belongs to the caller and deterministic resolver. A
// model quote/reason cannot authorize asking the user to select it again.
// This is an eligibility check on the classification a reader gives its own
// question (field, asksForDestination, reason, evidence), never an approval to
// save. It refuses a question; whether one is needed at all is established by
// independent readings. Context names and previous AI questions are
// deliberately not source evidence.
export function canAskInteractiveClarification(
  review: Record<string, unknown>,
  source: InteractiveSource,
  request: InteractiveRequest,
): boolean {
  const field = String(review.field);
  // The question AND every choice are classified apart from the field label.
  // A missing or uncertain classification never authorizes UI.
  if (review.asksForDestination !== false) return false;
  if (!INTERACTIVE_CLARIFICATION_FIELDS.includes(field)) return false;
  if (request.clientIssue) {
    return field === request.clientIssue.field && review.reason === "client_clock";
  }
  if (review.reason === "missing_required") {
    return ["amount", "type", "items"].includes(field);
  }
  if (
    review.reason !== "ambiguous_explicit" &&
    review.reason !== "unsupported_intent"
  )
    return false;
  const evidence = objectValue(review.evidence);
  const quote = evidence.quote;
  if (typeof quote !== "string" || !quote.trim() || quote.length > 1200) {
    return false;
  }
  switch (evidence.source) {
    case "text":
      return source.text?.includes(quote) === true;
    case "answer":
      return (
        Number.isInteger(evidence.answerIndex) &&
        typeof evidence.answerIndex === "number" &&
        request.answers[evidence.answerIndex]?.answer.includes(quote) === true
      );
    case "audio":
      return source.audio != null;
    case "image":
      return source.image != null;
    default:
      return false;
  }
}
