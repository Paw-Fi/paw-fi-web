/// <reference lib="deno.ns" />

// What a sync sends for bank rows the user moved, and for rows and detected
// series of a linked wallet that was archived. apply_plaid_sync_batch_v1
// checks the sent wallet and Space against the bank account's own, although it
// keeps the stored ones wherever `user_overrides` names them.

import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { preparePlaidTransactionMutations } from "../shared/bank-sync.ts";
import type { PlaidTransaction } from "../shared/plaid-client.ts";

const LINKED = "linked-wallet";
type Row = Record<string, unknown>;

/** The two reads of the preparation, with their equality filters applied. */
function database(tables: Record<string, Row[]>) {
  const reads: string[] = [];
  return {
    reads,
    from(table: string) {
      reads.push(table);
      let rows = tables[table] ?? [];
      const query = {
        select: () => query,
        eq: (column: string, value: unknown) => {
          rows = rows.filter((row) => !(column in row) || row[column] === value);
          return query;
        },
        in: (column: string, values: unknown[]) => {
          rows = rows.filter((row) => values.includes(row[column]));
          return query;
        },
        then: (resolve: (value: unknown) => unknown) =>
          Promise.resolve({ data: rows, error: null }).then(resolve),
      };
      return query;
    },
  };
}

async function sync(
  rows: Row[],
  options: { accountId?: string | null; accounts?: Row[]; currency?: string } = {},
) {
  const supabase = database({
    expenses: rows.map((row) => ({
      bank_account_id: "bank",
      amount_cents: 2000,
      currency: "USD",
      household_id: null,
      user_overrides: {},
      ...row,
    })),
    accounts: options.accounts ?? [],
  });
  const { updates } = await preparePlaidTransactionMutations({
    supabase: supabase as never,
    userId: "user",
    bankAccountId: "bank",
    accountId: options.accountId === undefined ? LINKED : options.accountId,
    householdId: null,
    accountCurrency: "USD",
    accountType: "depository",
    transactions: rows.map((row) => ({
      transaction_id: row.provider_transaction_id,
      account_id: "plaid-account",
      amount: 30,
      iso_currency_code: options.currency ?? "USD",
      date: "2026-12-03",
      name: "パン屋",
      pending: false,
    })) as unknown as PlaidTransaction[],
  } as never);
  return {
    reads: supabase.reads,
    sent: updates.map((update) => [
      update.account_id ?? null,
      update.household_id ?? null,
      update.currency,
    ]),
    updates,
  };
}

Deno.test("a row the user moved is sent with the bank's own wallet, Space and currency", async () => {
  const moves: Row[] = [
    { account_id: "cash", user_overrides: { account_id: "cash" } },
    { account_id: null, user_overrides: { account_id: null } },
    {
      account_id: null,
      household_id: "space",
      user_overrides: { account_id: null, household_id: "space" },
    },
    {
      account_id: "euros",
      currency: "EUR",
      user_overrides: { account_id: "euros", currency: "EUR" },
    },
  ];
  const { sent, updates } = await sync(
    moves.map((row, index) => ({
      id: `row-${index}`,
      provider_transaction_id: `t${index}`,
      ...row,
    })),
  );
  assertEquals(sent, moves.map(() => [LINKED, null, "USD"]));
  // The record of the user's choice itself is untouched.
  assertEquals(
    updates.map((update) => update.user_overrides),
    moves.map((row) => row.user_overrides as Row),
  );
});

Deno.test("a row in another Space or currency never gets a wallet linked since", async () => {
  const { sent } = await sync([
    {
      id: "a",
      provider_transaction_id: "t1",
      account_id: null,
      household_id: "space",
      user_overrides: { household_id: "space" },
    },
    {
      id: "b",
      provider_transaction_id: "t2",
      account_id: null,
      currency: "EUR",
      user_overrides: { currency: "EUR" },
    },
  ]);
  assertEquals(sent, [[null, null, "USD"], [null, null, "USD"]]);
});

Deno.test("a row keeps the linked wallet that was archived, and only that one", async () => {
  const rows = ["archived", "unlinked", "foreign", null].map((account_id) => ({
    id: `in-${account_id}`,
    provider_transaction_id: `t-${account_id}`,
    account_id,
  }));
  const wallet = {
    is_archived: true,
    linked_bank_account_id: "bank",
    household_id: null,
    currency: "usd",
  };
  const accounts = [
    { ...wallet, id: "archived" },
    { ...wallet, id: "unlinked", linked_bank_account_id: null },
    { ...wallet, id: "foreign", household_id: "space" },
  ];
  const euros = await sync(rows, { accountId: null, accounts, currency: "EUR" });
  assertEquals(euros.sent[0], [null, null, "EUR"]);
  const { sent, updates } = await sync(rows, { accountId: null, accounts });
  assertEquals(sent.map(([wallet]) => wallet), ["archived", null, null, null]);
  // Known to the bank import too, so a later edit does not see a user's move.
  assertEquals(
    updates.map((update) => update.provider_fields?.account_id),
    ["archived", null, null, null],
  );
});

Deno.test("a row in its linked wallet is synced as before, without another read", async () => {
  const { sent, reads } = await sync([
    { id: "a", provider_transaction_id: "t1", account_id: LINKED },
    { id: "b", provider_transaction_id: "t2", account_id: null },
  ]);
  assertEquals(sent, [[LINKED, null, "USD"], [LINKED, null, "USD"]]);
  assertEquals(reads, ["expenses"]);
});
