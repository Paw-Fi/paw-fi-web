export type PlaidAnalyticsClass =
  | "consumer_spend"
  | "income"
  | "transfer_in"
  | "transfer_out"
  | "debt_payment"
  | "loan_disbursement"
  | "refund_or_reversal"
  | "bank_fee"
  | "cash_movement"
  | "unknown";

export interface PlaidTransactionClassificationInput {
  amount: number;
  pending: boolean;
  pfcPrimary?: string | null;
  pfcDetailed?: string | null;
  transactionCode?: string | null;
  accountType?: string | null;
  /** The bank names a shop, marketplace or payment terminal as the other side. */
  hasMerchantCounterparty?: boolean;
  /** The bank names a financial institution as the other side. */
  hasBankCounterparty?: boolean;
}

export interface PlaidClassificationReview {
  state: "not_required" | "needs_review";
  reason: string | null;
}

export interface PlaidTransactionClassification {
  analyticsClass: PlaidAnalyticsClass;
  direction: "in" | "out" | "none";
  isFinal: boolean;
  spendingMultiplier: -1 | 0 | 1;
  countsTowardIncome: boolean;
  classificationSource: "plaid_pfc_v2" | "plaid_transaction_code";
  /** The evidence: the bank's code or category, or only the kind of account. */
  decidedBy: "transaction_code" | "category" | "account";
}

const CASH_TRANSACTION_CODES = new Set([
  "atm",
  "cash",
  "cash advance",
  "cashback",
]);

const BANK_FEE_TRANSACTION_CODES = new Set([
  "bank charge",
  "late fee",
  "membership fee",
  "returned item fee",
]);
const TRUSTED_TRANSACTION_CODES = new Set([
  ...CASH_TRANSACTION_CODES,
  ...BANK_FEE_TRANSACTION_CODES,
  "transfer",
  "refund",
  "adjustment",
  "purchase",
]);

const CONSUMER_SPEND_ACCOUNT_TYPES = new Set(["credit", "depository"]);
const TRANSFER_PFC_PRIMARY = new Set(["TRANSFER_IN", "TRANSFER_OUT"]);
/** Categories that say a payment is no purchase. */
const MONEY_MOVEMENT_PFC_PRIMARY = new Set([
  "INCOME",
  "TRANSFER_IN",
  "TRANSFER_OUT",
  "LOAN_PAYMENTS",
  "LOAN_DISBURSEMENTS",
  "BANK_FEES",
]);

function hasStructuredProviderSignalConflict(input: {
  pfcPrimary?: string | null;
  transactionCode?: string | null;
}): boolean {
  const primary = input.pfcPrimary?.trim().toUpperCase() ?? "";
  const transactionCode = input.transactionCode?.trim().toLowerCase() ?? "";
  if (!primary) return false;
  if (transactionCode === "transfer") {
    return !TRANSFER_PFC_PRIMARY.has(primary);
  }
  return (
    transactionCode === "purchase" && MONEY_MOVEMENT_PFC_PRIMARY.has(primary)
  );
}

/**
 * What the bank says about one payment. The database decides it again with the
 * same rules (classify_plaid_transaction_v2) and has the last word;
 * tests/bank-transactions-sort-themselves-postgres.test.mjs compares both.
 */
export function classifyPlaidTransaction(
  input: PlaidTransactionClassificationInput,
): PlaidTransactionClassification {
  const primary = input.pfcPrimary?.trim().toUpperCase() ?? "";
  const detailed = input.pfcDetailed?.trim().toUpperCase() ?? "";
  const transactionCode = input.transactionCode?.trim().toLowerCase() ?? "";
  const accountType = input.accountType?.trim().toLowerCase() ?? "";
  const hasMerchant = input.hasMerchantCounterparty === true;
  const isOut = input.amount > 0;
  const isFinal = !input.pending;

  let decidedBy: PlaidTransactionClassification["decidedBy"] = "category";
  if (TRUSTED_TRANSACTION_CODES.has(transactionCode)) {
    decidedBy = "transaction_code";
  } else if (
    !MONEY_MOVEMENT_PFC_PRIMARY.has(primary) &&
    (!primary ||
      primary === "OTHER" ||
      // A purchase from a bank and no shop: money put aside looks like this.
      (input.hasBankCounterparty === true && !hasMerchant))
  ) {
    decidedBy = "account";
  }

  const decide = (): PlaidAnalyticsClass => {
    if (input.amount === 0) return "unknown";

    if (CASH_TRANSACTION_CODES.has(transactionCode)) return "cash_movement";
    if (transactionCode === "transfer") {
      return isOut ? "transfer_out" : "transfer_in";
    }
    if (transactionCode === "refund" || transactionCode === "adjustment") {
      return isOut ? "unknown" : "refund_or_reversal";
    }
    if (BANK_FEE_TRANSACTION_CODES.has(transactionCode)) return "bank_fee";
    if (transactionCode === "purchase") {
      if (MONEY_MOVEMENT_PFC_PRIMARY.has(primary)) return "unknown";
      if (!isOut) return "refund_or_reversal";
      return CONSUMER_SPEND_ACCOUNT_TYPES.has(accountType)
        ? "consumer_spend"
        : "unknown";
    }

    if (primary === "INCOME") return isOut ? "unknown" : "income";
    if (TRANSFER_PFC_PRIMARY.has(primary)) {
      return isOut ? "transfer_out" : "transfer_in";
    }
    if (primary === "LOAN_PAYMENTS" && detailed !== "LOAN_PAYMENTS_BNPL") {
      return "debt_payment";
    }
    if (primary === "LOAN_DISBURSEMENTS") return "loan_disbursement";
    if (primary === "BANK_FEES") return "bank_fee";

    if (accountType === "loan") return "debt_payment";
    if (decidedBy === "account") {
      // Money into a card is its payment, unless it comes from a shop.
      if (accountType === "credit" && !isOut && !hasMerchant) {
        return "debt_payment";
      }
      // In a deposit account only money that went to a shop is clear.
      if (accountType !== "credit" && !(isOut && hasMerchant)) return "unknown";
    }
    if (!isOut) return "refund_or_reversal";
    return CONSUMER_SPEND_ACCOUNT_TYPES.has(accountType)
      ? "consumer_spend"
      : "unknown";
  };

  const analyticsClass = decide();
  return {
    analyticsClass,
    direction: input.amount === 0 ? "none" : isOut ? "out" : "in",
    isFinal,
    spendingMultiplier: !isFinal
      ? 0
      : analyticsClass === "consumer_spend"
      ? 1
      : analyticsClass === "refund_or_reversal"
      ? -1
      : 0,
    countsTowardIncome: isFinal && analyticsClass === "income",
    classificationSource: decidedBy === "transaction_code"
      ? "plaid_transaction_code"
      : "plaid_pfc_v2",
    decidedBy,
  };
}

export function classifyUserCategoryOverride(
  category: string | null | undefined,
  transactionType: string | null | undefined,
  currentClass?: string | null,
): PlaidAnalyticsClass {
  const normalizedCategory = category?.trim().toLowerCase() ?? "";
  const normalizedType = transactionType?.trim().toLowerCase() ?? "expense";

  if (normalizedCategory === "transfers") {
    return normalizedType === "income" ? "transfer_in" : "transfer_out";
  }
  if (normalizedCategory === "debt payments") return "debt_payment";
  // "fees & charges" is the current catalog's successor of "bank fees".
  if (
    normalizedCategory === "bank fees" ||
    normalizedCategory === "fees & charges"
  ) {
    return "bank_fee";
  }
  // A refund keeps being a refund in another category (owner decision
  // 2026-12-24): it lowers spending and is not income.
  if (currentClass === "refund_or_reversal") return "refund_or_reversal";
  return normalizedType === "income" ? "income" : "consumer_spend";
}

/** Asks only about a posted payment the bank says nothing usable about. */
export function derivePlaidClassificationReview(
  input: {
    amount: number;
    pending: boolean;
    pfcPrimary?: string | null;
    transactionCode?: string | null;
  },
  classification: PlaidTransactionClassification,
): PlaidClassificationReview {
  if (input.pending || input.amount === 0) {
    return { state: "not_required", reason: null };
  }
  if (hasStructuredProviderSignalConflict(input)) {
    return {
      state: "needs_review",
      reason: "structured_provider_signal_conflict",
    };
  }
  if (classification.analyticsClass === "unknown") {
    return { state: "needs_review", reason: "unknown_provider_intent" };
  }
  return { state: "not_required", reason: null };
}
