import { assertEquals } from "https://deno.land/std@0.168.0/testing/asserts.ts";
import {
  type ImportedHistoryRow,
  matchImportedHistory,
} from "../shared/bank-sync.ts";

const stored = (
  id: string,
  date: string,
  amount: number,
  extra: Partial<ImportedHistoryRow> = {},
  pending = false,
): ImportedHistoryRow => ({
  id,
  provider_transaction_id: `old-${id}`,
  provider_fields: {
    date,
    amount_cents: amount,
    currency: "USD",
    type: "expense",
    raw_provider_payload: { pending },
  },
  ...extra,
});
const incoming = (id: string, date: string, amount: number) => ({
  provider_transaction_id: id,
  posted_date: date,
  amount_cents: amount,
  currency: "USD",
  type: "expense" as const,
});
const pairs = (
  records: ReturnType<typeof incoming>[],
  rows: ImportedHistoryRow[],
) =>
  Object.fromEntries(
    [...matchImportedHistory(records, rows)].map(([id, row]) => [id, row.id]),
  );

Deno.test("a stored row is matched once, by its bank date and amount", () => {
  assertEquals(
    pairs(
      [
        incoming("a", "2026-11-19", 700),
        incoming("b", "2026-11-19", 700),
        incoming("c", "2026-11-19", 700),
        incoming("d", "2026-11-20", 700),
      ],
      [
        // The user changed this one; the bank's own values still match.
        stored("1", "2026-11-19", 700, {
          amount_cents: 650,
          date: "2026-11-02",
        }),
        stored("2", "2026-11-19", 700),
      ],
    ),
    { a: "1", b: "2" },
  );
});

Deno.test(
  "only a charge still pending at the disconnect matches a later day",
  () => {
    const records = [
      incoming("posted", "2026-11-22", 1200),
      incoming("new", "2026-11-23", 700),
      incoming("late", "2026-12-20", 900),
    ];
    assertEquals(
      pairs(records, [
        stored("1", "2026-11-20", 1200, {}, true),
        stored("2", "2026-11-20", 700),
        stored("3", "2026-11-20", 900, {}, true),
      ]),
      { posted: "1" },
    );
  },
);
