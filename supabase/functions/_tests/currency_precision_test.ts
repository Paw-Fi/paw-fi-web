import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  amountPrecisionIssue,
  currencyMinorUnits,
} from "../shared/currency-precision.ts";
import {
  type InteractiveContext,
  validateInteractiveItems,
} from "../shared/interactive-transaction-contract.ts";

// Deterministic validation of a structured amount the model returned: it is
// checked in its own currency's precision and never silently rounded.

const context: InteractiveContext = {
  userId: "me",
  defaultSpaceId: "personal",
  defaultWalletId: null,
  currency: "EUR",
  date: "2026-12-10",
  language: "en",
  expenseCategories: ["groceries", "other"],
  incomeCategories: ["salary", "other"],
  spaces: [{ id: "personal", name: "Personal", isPortfolio: false, members: [] }],
  wallets: [],
};

Deno.test("precision: minor units come from the runtime's currency data", () => {
  assertEquals(currencyMinorUnits("JPY"), 0);
  assertEquals(currencyMinorUnits("KRW"), 0);
  assertEquals(currencyMinorUnits("OMR"), 3);
  assertEquals(currencyMinorUnits("EUR"), 2);
  assertEquals(currencyMinorUnits(" usd "), 2);
  assertEquals(currencyMinorUnits("not a currency"), 2);
});

Deno.test("precision: an amount is validated in its own currency", () => {
  for (
    const [amount, currency, issue] of [
      [1200, "JPY", null],
      [12.5, "JPY", "not_in_currency"],
      [3500, "KRW", null],
      [0.5, "VND", "not_in_currency"],
      [1.23, "OMR", null],
      [1.234, "OMR", "not_recordable"],
      [1.2345, "JOD", "not_in_currency"],
      [4.5, "EUR", null],
      [0.1 + 0.2, "EUR", null],
      [4.505, "USD", "not_in_currency"],
    ] as const
  ) {
    assertEquals(
      amountPrecisionIssue(amount, currency),
      issue,
      `${currency} ${amount}`,
    );
  }
});

Deno.test("precision: an unrecordable amount is raised as an issue, never rounded", () => {
  const validate = (amount: number, currency: string) =>
    validateInteractiveItems([{
      type: "expense",
      amount,
      currency,
      category: "other",
      explicitFields: ["amount", "currency"],
    }], context);
  for (const [amount, currency] of [[1200, "JPY"], [1.23, "OMR"], [19.99, "EUR"]] as const) {
    const result = validate(amount, currency);
    assertEquals(result.issues, []);
    assertEquals(result.items[0].amount, amount);
  }
  for (const [amount, currency] of [[12.5, "JPY"], [1.234, "OMR"], [4.505, "EUR"]] as const) {
    const result = validate(amount, currency);
    assertEquals(result.issues.map((issue) => issue.field), ["amount"]);
    // The whole proposal is withheld; no rounded amount is produced.
    assertEquals(result.items, []);
  }
});

// The interactive contract carries currency provenance in explicitFields. A
// currency the source named is never replaced by the default, and a default
// is never presented as if the source had named it.
Deno.test("interactive currency: stated, default and unresolved stay distinct", () => {
  const validate = (item: Record<string, unknown>) =>
    validateInteractiveItems(
      [{ type: "expense", amount: 500, category: "other", ...item }],
      context,
    );
  const outcome = (item: Record<string, unknown>) => {
    const result = validate(item);
    return result.issues.length > 0
      ? `issue:${result.issues.map((issue) => issue.field).join(",")}`
      : result.items[0].currency;
  };

  // Not specified: the caller's currency.
  assertEquals(outcome({ explicitFields: ["amount"] }), "EUR");
  // Stated in the source, in any language: kept.
  assertEquals(outcome({ currency: "JPY", explicitFields: ["amount", "currency"] }), "JPY");
  assertEquals(outcome({ currency: "USD", explicitFields: ["amount", "currency"] }), "USD");
  // A different currency without provenance is not accepted.
  assertEquals(outcome({ currency: "JPY", explicitFields: ["amount"] }), "issue:currency");
  // Stated but not resolvable: withheld, never the default.
  assertEquals(outcome({ explicitFields: ["amount", "currency"] }), "issue:currency");
  assertEquals(
    outcome({ currency: "XXQ", explicitFields: ["amount", "currency"] }),
    "issue:currency",
  );
});
