/// <reference lib="deno.ns" />
// Bank detection saves a payment twice a month as daily x 15, under the key of
// the series it saved before as semi_monthly, and none for a series of the user.
// It knows a payee in any script.
import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import type { SupabaseClient } from "../shared/bank-sync.ts";
import { refreshPlaidRecurringTemplates } from "../shared/plaid-recurring.ts";

const user = "00000000-0000-4000-8000-000000000001";
const bank = "00000000-0000-4000-8000-000000000002";
const day = (offset: number) =>
  new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

type Row = Record<string, unknown>;

/** The expenses table as the sync uses it: ledger, stored series, writes. */
function database(ledger: Row[], stored: Row[], ownPayments: string[] = []) {
  const inserted: Row[] = [];
  const updated: Row[] = [];
  const from = (table: string) => {
    const equals = new Map<string, unknown>();
    let write: { kind: "insert" | "update"; value: Row } | null = null;
    const result = () => {
      if (write) {
        (write.kind === "insert" ? inserted : updated).push(write.value);
        return { data: null, error: null };
      }
      if (table !== "expenses") return { data: [], error: null };
      const key = equals.get("idempotency_key");
      if (key !== undefined)
        return {
          data: stored.filter((row) => row.idempotency_key === key),
          error: null,
        };
      return {
        data: equals.get("is_recurring") === true ? stored : ledger,
        error: null,
      };
    };
    const query: Record<string, unknown> = {
      then: (resolve: (value: unknown) => unknown) =>
        Promise.resolve(result()).then(resolve),
      insert: (value: Row) => ((write = { kind: "insert", value }), query),
      update: (value: Row) => ((write = { kind: "update", value }), query),
      eq: (column: string, value: unknown) => (
        equals.set(column, value),
        query
      ),
    };
    for (const name of [
      ..."select is in like not or neq gte lte gt lt order limit range".split(
        " ",
      ),
    ])
      query[name] ??= () => query;
    return query;
  };
  const client = {
    from,
    rpc: (name: string) =>
      Promise.resolve({
        data: name === "bank_payments_in_own_series_v1" ? ownPayments : 0,
        error: null,
      }),
  } as unknown as SupabaseClient;
  return { client, inserted, updated };
}

const payment = (offset: number, index: number): Row => ({
  bank_account_id: bank,
  provider_transaction_id: `payment-${index}`,
  account_id: null,
  amount_cents: 250000,
  currency: "EUR",
  date: day(offset),
  type: "income",
  category: "salary",
  merchant: "Acme Payroll",
  raw_text: "Acme Payroll",
  analytics_class: "income",
  classification_review_state: "confident",
  user_overrides: {},
  raw_provider_payload: null,
});

// An account type without Plaid streams: only the ledger is read.
const account = {
  id: bank,
  providerAccountId: "provider-account",
  currency: "EUR",
  type: "loan",
};
const refresh = (client: SupabaseClient, type = "other") =>
  refreshPlaidRecurringTemplates({
    supabase: client,
    accessToken: "unused",
    userId: user,
    householdId: null,
    accounts: [{ ...account, type }],
    linkedWalletsByBankAccountId: new Map(),
  });

Deno.test("two payments a month are saved as daily x 15", async () => {
  const ledger = [-47, -31, -16, -1].map(payment);
  const { client, inserted } = database(ledger, []);
  await refresh(client);
  assertEquals(inserted.length, 1);
  const rule = inserted[0].recurrence_rule as Row;
  assertEquals(
    [
      rule.frequency,
      rule.interval,
      rule.anchor_date,
      rule.projection_enabled,
      String(inserted[0].idempotency_key).endsWith(":semi_monthly"),
    ],
    ["daily", 15, day(14), false, true],
  );
});

Deno.test(
  "a converted series is found again and keeps its schedule",
  async () => {
    const first = database([-47, -31, -16, -1].map(payment), []);
    await refresh(first.client);
    const saved = first.inserted[0];
    // As the migration converts it; the stored start date is an earlier one.
    const rule = {
      ...(saved.recurrence_rule as Row),
      frequency: "daily",
      interval: 15,
      anchor_date: day(-46),
    };
    const fields = saved.provider_fields as Row;
    const stored = {
      ...saved,
      id: "00000000-0000-4000-8000-000000000009",
      date: day(-46),
      user_overrides: {},
      recurrence_rule: rule,
      provider_fields: {
        ...fields,
        template_fields: {
          ...(fields.template_fields as Row),
          date: day(-46),
          recurrence_rule: rule,
        },
      },
    };
    const next = database(
      [-47, -31, -16, -1].map(payment).map((row) => ({
        ...row,
        amount_cents: 260000,
      })),
      [stored],
    );
    await refresh(next.client);
    assertEquals(next.inserted, []);
    assertEquals(next.updated.length, 1);
    assertEquals(next.updated[0].amount_cents, 260000);
    assertEquals(next.updated[0].recurrence_rule, rule);
    assertEquals(next.updated[0].deleted_at, null);
  },
);

Deno.test("a payee is known in any script, and a key saved before stays", async () => {
  const keys = {
    "Acme Payroll": "acme payroll",
    "Café Zoë 4711": "caf zo",
    "東京ガス": "東京ガス",
    "電気": "電気",
    "ООО Ромашка №12": "ооо ромашка",
    "شركة الكهرباء": "شركة الكهرباء",
  };
  const ledger = Object.keys(keys).flatMap((merchant, place) =>
    [-61, -31, -1].map((offset, index) => ({
      ...payment(offset, place * 10 + index),
      merchant,
      raw_text: merchant,
    }))
  );
  const { client, inserted } = database(ledger, []);
  await refresh(client);
  assertEquals(
    inserted
      .map((row) => String(row.idempotency_key).split("|").at(-1))
      .sort(),
    Object.values(keys).map((key) => `${key}:monthly`).sort(),
  );
});

Deno.test("payments of a series the user made get no second one", async () => {
  const ledger = [-47, -31, -16, -1].map(payment);
  const saved = database(ledger, []);
  await refresh(saved.client);

  const own = database(ledger, [], ["payment-2"]);
  await refresh(own.client);
  assertEquals(own.inserted, []);

  // One the sync saved before is left as it is, not retired.
  const both = database(ledger, [saved.inserted[0]], ["payment-2"]);
  await refresh(both.client);
  assertEquals([both.inserted, both.updated], [[], []]);
});

Deno.test("a Plaid stream twice a month is saved as daily x 15", async () => {
  const originalFetch = globalThis.fetch;
  const names = ["PLAID_CLIENT_ID", "PLAID_SECRET", "PLAID_ENV"];
  const originalEnv = names.map((name) => Deno.env.get(name));
  names.forEach((name) =>
    Deno.env.set(name, name === "PLAID_ENV" ? "sandbox" : "test"),
  );
  globalThis.fetch = () =>
    Promise.resolve(
      Response.json({
        inflow_streams: [
          {
            account_id: "provider-account",
            stream_id: "stream-1",
            description: "Acme Payroll",
            merchant_name: "Acme Payroll",
            frequency: "SEMI_MONTHLY",
            status: "MATURE",
            is_active: true,
            first_date: day(-60),
            last_date: day(-1),
            average_amount: { amount: -2500, iso_currency_code: "EUR" },
            last_amount: { amount: -2500, iso_currency_code: "EUR" },
            personal_finance_category: {
              primary: "INCOME",
              detailed: "INCOME_WAGES",
              confidence_level: "HIGH",
            },
            transaction_ids: ["payment-0"],
          },
        ],
        outflow_streams: [],
      }),
    );
  try {
    const { client, inserted } = database([], []);
    await refreshPlaidRecurringTemplates({
      supabase: client,
      accessToken: "access",
      userId: user,
      householdId: null,
      accounts: [{ ...account, type: "depository", subtype: "checking" }],
      linkedWalletsByBankAccountId: new Map(),
    });
    assertEquals(inserted.length, 1);
    const rule = inserted[0].recurrence_rule as Row;
    assertEquals(
      [
        rule.frequency,
        rule.interval,
        rule.anchor_date,
        rule.projection_enabled,
      ],
      ["daily", 15, day(14), false],
    );
  } finally {
    globalThis.fetch = originalFetch;
    names.forEach((name, index) => {
      const value = originalEnv[index];
      if (value === undefined) Deno.env.delete(name);
      else Deno.env.set(name, value);
    });
  }
});
