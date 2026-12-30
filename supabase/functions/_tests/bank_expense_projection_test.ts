/// <reference lib="deno.ns" />

import { assertEquals } from "https://deno.land/std@0.168.0/testing/asserts.ts";

import { mapPlaidTransactionToExpense } from "../shared/plaid-client.ts";
import type { PlaidTransaction } from "../shared/plaid-client.ts";

function makePlaidTransaction(
  overrides: Partial<PlaidTransaction> = {},
): PlaidTransaction {
  return {
    transaction_id: "txn-1",
    account_id: "acct-1",
    name: "Coffee",
    merchant_name: "Coffee Shop",
    amount: 12.5,
    iso_currency_code: "USD",
    date: "2026-04-10",
    pending: false,
    pending_transaction_id: null,
    ...overrides,
  };
}

Deno.test(
  "mapPlaidTransactionToExpense uses Plaid merchant_name for merchant field",
  () => {
    const expense = mapPlaidTransactionToExpense({
      userId: "user-1",
      bankAccountId: "bank-account-1",
      defaultCurrency: "USD",
      transaction: makePlaidTransaction({
        name: "SQ *COFFEE SHOP 1234",
        merchant_name: "Coffee Shop",
      }),
    });

    assertEquals(expense.raw_text, "SQ *COFFEE SHOP 1234");
    assertEquals(expense.merchant, "Coffee Shop");
    assertEquals(expense.source, "Coffee Shop");
  },
);

Deno.test(
  "mapPlaidTransactionToExpense preserves Plaid merchant enrichment",
  () => {
    const expense = mapPlaidTransactionToExpense({
      userId: "user-1",
      bankAccountId: "bank-account-1",
      defaultCurrency: "USD",
      transaction: makePlaidTransaction({
        merchant_name: "Burger King",
        merchant_entity_id: "merchant-entity-1",
        logo_url: "https://plaid-merchant-logos.plaid.com/burger_king_155.png",
        website: "https://www.burgerking.com/menu",
        counterparties: [{
          name: "DoorDash",
          type: "marketplace",
          entity_id: "marketplace-entity-1",
        }],
      }),
    });

    const payload = expense.raw_provider_payload as Record<string, unknown>;
    assertEquals(payload.merchant_entity_id, "merchant-entity-1");
    assertEquals(
      payload.logo_url,
      "https://plaid-merchant-logos.plaid.com/burger_king_155.png",
    );
    assertEquals(payload.website, "https://www.burgerking.com/menu");
    assertEquals(payload.merchant_enrichment, {
      name: "Burger King",
      domain: "burgerking.com",
      website: "https://www.burgerking.com/menu",
      logo_url: "https://plaid-merchant-logos.plaid.com/burger_king_155.png",
      external_entity_id: "merchant-entity-1",
      confidence_level: "VERY_HIGH",
      source: "transaction",
    });
  },
);
