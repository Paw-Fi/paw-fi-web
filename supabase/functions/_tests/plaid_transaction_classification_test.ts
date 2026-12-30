/// <reference lib="deno.ns" />

import { assertEquals } from "https://deno.land/std@0.168.0/testing/asserts.ts";

import {
  classifyPlaidTransaction,
  classifyUserCategoryOverride,
  derivePlaidClassificationReview,
} from "../shared/plaid-transaction-classification.ts";

Deno.test(
  "Plaid classification counts finalized purchases as consumer spend",
  () => {
    const result = classifyPlaidTransaction({
      amount: 42.5,
      pending: false,
      pfcPrimary: "FOOD_AND_DRINK",
      transactionCode: null,
      accountType: "credit",
    });

    assertEquals(result.analyticsClass, "consumer_spend");
    assertEquals(result.isFinal, true);
    assertEquals(result.spendingMultiplier, 1);
    assertEquals(result.countsTowardIncome, false);
  },
);

Deno.test("unknown Plaid intent requires explicit review", () => {
  const input = {
    amount: 25,
    pending: false,
    pfcPrimary: null,
    transactionCode: null,
    accountType: "depository",
  };
  const classification = classifyPlaidTransaction(input);
  assertEquals(derivePlaidClassificationReview(input, classification), {
    state: "needs_review",
    reason: "unknown_provider_intent",
  });
});

Deno.test("a category Plaid is unsure of is used, not asked about", () => {
  const input = {
    amount: 25,
    pending: false,
    pfcPrimary: "FOOD_AND_DRINK",
    transactionCode: null,
    accountType: "depository",
    pfcConfidence: "LOW",
  };
  const classification = classifyPlaidTransaction(input);
  assertEquals(classification.analyticsClass, "consumer_spend");
  assertEquals(derivePlaidClassificationReview(input, classification), {
    state: "not_required",
    reason: null,
  });
});

Deno.test("authoritative transaction codes do not require PFC review", () => {
  const input = {
    amount: 25,
    pending: false,
    pfcPrimary: "TRANSFER_OUT",
    transactionCode: "transfer",
    accountType: "depository",
    pfcConfidence: "LOW",
  };
  const classification = classifyPlaidTransaction(input);
  assertEquals(classification.analyticsClass, "transfer_out");
  assertEquals(derivePlaidClassificationReview(input, classification), {
    state: "not_required",
    reason: null,
  });
});

Deno.test(
  "conflicting transfer code stays zero-spend and requires review",
  () => {
    const input = {
      amount: 3000,
      pending: false,
      pfcPrimary: "GENERAL_SERVICES",
      transactionCode: "transfer",
      accountType: "depository",
      pfcConfidence: "VERY_HIGH",
    };
    const classification = classifyPlaidTransaction(input);

    assertEquals(classification.analyticsClass, "transfer_out");
    assertEquals(classification.spendingMultiplier, 0);
    assertEquals(derivePlaidClassificationReview(input, classification), {
      state: "needs_review",
      reason: "structured_provider_signal_conflict",
    });
  },
);

for (const pfcPrimary of [
  "INCOME",
  "TRANSFER_IN",
  "TRANSFER_OUT",
  "LOAN_PAYMENTS",
  "LOAN_DISBURSEMENTS",
  "BANK_FEES",
]) {
  Deno.test(
    `purchase code conflicting with ${pfcPrimary} is excluded and reviewed`,
    () => {
      const input = {
        amount: 3000,
        pending: false,
        pfcPrimary,
        transactionCode: "purchase",
        accountType: "depository",
        pfcConfidence: "VERY_HIGH",
      };
      const classification = classifyPlaidTransaction(input);

      assertEquals(classification.analyticsClass, "unknown");
      assertEquals(classification.spendingMultiplier, 0);
      assertEquals(derivePlaidClassificationReview(input, classification), {
        state: "needs_review",
        reason: "structured_provider_signal_conflict",
      });
    },
  );
}

Deno.test(
  "financial counterparty type requires review without text heuristics",
  () => {
    const input = {
      amount: 3000,
      pending: false,
      pfcPrimary: "GENERAL_SERVICES",
      transactionCode: null,
      accountType: "depository",
      pfcConfidence: "VERY_HIGH",
      hasBankCounterparty: true,
    };
    const classification = classifyPlaidTransaction(input);

    assertEquals(classification.analyticsClass, "unknown");
    assertEquals(classification.spendingMultiplier, 0);
    assertEquals(derivePlaidClassificationReview(input, classification), {
      state: "needs_review",
      reason: "unknown_provider_intent",
    });
  },
);

Deno.test(
  "Plaid classification keeps pending purchases out of finalized totals",
  () => {
    const result = classifyPlaidTransaction({
      amount: 42.5,
      pending: true,
      pfcPrimary: "FOOD_AND_DRINK",
      transactionCode: null,
      accountType: "depository",
    });

    assertEquals(result.analyticsClass, "consumer_spend");
    assertEquals(result.isFinal, false);
    assertEquals(result.spendingMultiplier, 0);
  },
);

for (const testCase of [
  { primary: "TRANSFER_IN", amount: -200, expected: "transfer_in" },
  { primary: "TRANSFER_OUT", amount: 200, expected: "transfer_out" },
] as const) {
  Deno.test(
    `Plaid classification maps ${testCase.primary} to money movement`,
    () => {
      const result = classifyPlaidTransaction({
        amount: testCase.amount,
        pending: false,
        pfcPrimary: testCase.primary,
        transactionCode: null,
        accountType: "depository",
      });

      assertEquals(result.analyticsClass, testCase.expected);
      assertEquals(result.spendingMultiplier, 0);
      assertEquals(result.countsTowardIncome, false);
    },
  );
}

Deno.test(
  "Plaid classification excludes checking-side credit card payments",
  () => {
    const result = classifyPlaidTransaction({
      amount: 3844.21,
      pending: false,
      pfcPrimary: "LOAN_PAYMENTS",
      transactionCode: null,
      accountType: "depository",
    });

    assertEquals(result.analyticsClass, "debt_payment");
    assertEquals(result.spendingMultiplier, 0);
    assertEquals(result.countsTowardIncome, false);
  },
);

Deno.test(
  "Plaid classification excludes liability-side debt payments from income",
  () => {
    const result = classifyPlaidTransaction({
      amount: -500,
      pending: false,
      pfcPrimary: "LOAN_PAYMENTS",
      transactionCode: null,
      accountType: "credit",
    });

    assertEquals(result.analyticsClass, "debt_payment");
    assertEquals(result.countsTowardIncome, false);
  },
);

Deno.test(
  "Plaid classification only counts Plaid INCOME inflows as income",
  () => {
    const result = classifyPlaidTransaction({
      amount: -2500,
      pending: false,
      pfcPrimary: "INCOME",
      transactionCode: null,
      accountType: "depository",
    });

    assertEquals(result.analyticsClass, "income");
    assertEquals(result.countsTowardIncome, true);
    assertEquals(result.spendingMultiplier, 0);
  },
);

Deno.test(
  "Plaid classification treats merchant credits as spending refunds",
  () => {
    const result = classifyPlaidTransaction({
      amount: -25,
      pending: false,
      pfcPrimary: "GENERAL_MERCHANDISE",
      transactionCode: "refund",
      accountType: "credit",
    });

    assertEquals(result.analyticsClass, "refund_or_reversal");
    assertEquals(result.spendingMultiplier, -1);
    assertEquals(result.countsTowardIncome, false);
  },
);

Deno.test(
  "Plaid classification separates bank fees from consumer spend",
  () => {
    const result = classifyPlaidTransaction({
      amount: 7,
      pending: false,
      pfcPrimary: "BANK_FEES",
      transactionCode: null,
      accountType: "depository",
    });

    assertEquals(result.analyticsClass, "bank_fee");
    assertEquals(result.spendingMultiplier, 0);
  },
);

Deno.test(
  "Plaid classification does not treat bank fee reversals as spending refunds",
  () => {
    const result = classifyPlaidTransaction({
      amount: -7,
      pending: false,
      pfcPrimary: "BANK_FEES",
      transactionCode: null,
      accountType: "depository",
    });

    assertEquals(result.analyticsClass, "bank_fee");
    assertEquals(result.spendingMultiplier, 0);
    assertEquals(result.countsTowardIncome, false);
  },
);

Deno.test(
  "Plaid classification separates PFCv2 loan disbursements from income",
  () => {
    const result = classifyPlaidTransaction({
      amount: -1000,
      pending: false,
      pfcPrimary: "LOAN_DISBURSEMENTS",
      transactionCode: null,
      accountType: "depository",
    });

    assertEquals(result.analyticsClass, "loan_disbursement");
    assertEquals(result.spendingMultiplier, 0);
    assertEquals(result.countsTowardIncome, false);
  },
);

Deno.test(
  "Plaid classification honors provider transfer transaction codes",
  () => {
    const result = classifyPlaidTransaction({
      amount: 1000,
      pending: false,
      pfcPrimary: "GENERAL_SERVICES",
      transactionCode: "transfer",
      accountType: "depository",
    });

    assertEquals(result.analyticsClass, "transfer_out");
    assertEquals(result.spendingMultiplier, 0);
  },
);

for (const transactionCode of ["atm", "cash", "cash advance", "cashback"]) {
  Deno.test(
    `Plaid classification separates ${transactionCode} cash movement`,
    () => {
      const result = classifyPlaidTransaction({
        amount: 100,
        pending: false,
        pfcPrimary: "TRANSFER_OUT",
        transactionCode,
        accountType: "depository",
      });

      assertEquals(result.analyticsClass, "cash_movement");
      assertEquals(result.spendingMultiplier, 0);
    },
  );
}

Deno.test("Plaid classification rejects contradictory income sign", () => {
  const result = classifyPlaidTransaction({
    amount: 500,
    pending: false,
    pfcPrimary: "INCOME",
    transactionCode: null,
    accountType: "depository",
  });

  assertEquals(result.analyticsClass, "unknown");
  assertEquals(result.spendingMultiplier, 0);
  assertEquals(result.countsTowardIncome, false);
});

Deno.test(
  "Plaid classification leaves missing PFC transactions unknown",
  () => {
    const result = classifyPlaidTransaction({
      amount: 20,
      pending: false,
      pfcPrimary: null,
      transactionCode: null,
      accountType: "depository",
    });

    assertEquals(result.analyticsClass, "unknown");
    assertEquals(result.spendingMultiplier, 0);
  },
);

Deno.test(
  "explicit user categories override incorrect provider meaning",
  () => {
    assertEquals(
      classifyUserCategoryOverride("transfers", "expense"),
      "transfer_out",
    );
    assertEquals(
      classifyUserCategoryOverride("debt payments", "expense"),
      "debt_payment",
    );
    assertEquals(
      classifyUserCategoryOverride("groceries", "expense"),
      "consumer_spend",
    );
  },
);

Deno.test(
  "a refund keeps being a refund in another category, unless the category says what it is",
  () => {
    for (const category of ["clothing", "shopping", "salary", ""]) {
      assertEquals(
        classifyUserCategoryOverride(category, "income", "refund_or_reversal"),
        "refund_or_reversal",
        category,
      );
    }
    assertEquals(
      classifyUserCategoryOverride("transfers", "income", "refund_or_reversal"),
      "transfer_in",
    );
    assertEquals(
      classifyUserCategoryOverride(
        "fees & charges",
        "income",
        "refund_or_reversal",
      ),
      "bank_fee",
    );
    // Every other class follows the row's type, as before.
    for (const current of [
      "income",
      "unknown",
      "consumer_spend",
      null,
      undefined,
    ]) {
      assertEquals(
        classifyUserCategoryOverride("clothing", "income", current),
        "income",
      );
      assertEquals(
        classifyUserCategoryOverride("clothing", "expense", current),
        "consumer_spend",
      );
    }
  },
);

Deno.test(
  "REGULAR SAVINGS text cannot turn ambiguous movement into spending",
  () => {
    const input = {
      amount: 3000,
      pending: false,
      pfcPrimary: null,
      transactionCode: null,
      accountType: "depository",
    };
    const result = classifyPlaidTransaction(input);

    assertEquals(result.analyticsClass, "unknown");
    assertEquals(result.spendingMultiplier, 0);
    assertEquals(derivePlaidClassificationReview(input, result), {
      state: "needs_review",
      reason: "unknown_provider_intent",
    });
  },
);

for (const transactionCode of [
  "bill payment",
  "cheque",
  "direct debit",
  "interest",
  "payment",
  "standing order",
]) {
  Deno.test(
    `Plaid ${transactionCode} without economic intent remains excluded`,
    () => {
      const result = classifyPlaidTransaction({
        amount: 3000,
        pending: false,
        pfcPrimary: null,
        transactionCode,
        accountType: "depository",
      });

      assertEquals(result.analyticsClass, "unknown");
      assertEquals(result.spendingMultiplier, 0);
      assertEquals(result.countsTowardIncome, false);
    },
  );
}

Deno.test("all non-consumer classes remain outside spending", () => {
  for (const testCase of [
    { pfcPrimary: "TRANSFER_IN", amount: -100 },
    { pfcPrimary: "TRANSFER_OUT", amount: 100 },
    { pfcPrimary: "LOAN_PAYMENTS", amount: 100 },
    { pfcPrimary: "LOAN_DISBURSEMENTS", amount: -100 },
    { pfcPrimary: "BANK_FEES", amount: 100 },
    { pfcPrimary: "OTHER", amount: 100 },
  ]) {
    const result = classifyPlaidTransaction({
      ...testCase,
      pending: false,
      transactionCode: null,
      accountType: "depository",
    });
    assertEquals(result.spendingMultiplier, 0);
  }
});
