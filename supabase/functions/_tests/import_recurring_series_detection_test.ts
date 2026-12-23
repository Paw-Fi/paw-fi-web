// Recurring series detection of file imports (owner decisions OD5/OD10/Q6):
// one server implementation for Mobile, Desktop and the import worker. Merchant
// keys are given as the database computes them (normalize_import_dedupe_text
// keeps every script's letters, digits and combining marks).
import { assertEquals } from "https://deno.land/std@0.168.0/testing/asserts.ts";
import {
  amountsClose,
  type DetectionRow,
  type DetectionTemplate,
  detectRecurringSeries,
  merchantKeysAlike,
} from "../save-transactions-batch/recurring-series-detection.ts";
import { parseRecurringSeriesSpecs } from "../save-transactions-batch/recurring-series-import.ts";

let nextIndex = 0;
function row(
  date: string,
  amountCents: number,
  merchantKey: string,
  extra: Partial<DetectionRow> = {},
): DetectionRow {
  return {
    index: nextIndex++,
    date,
    amountCents,
    currency: "EUR",
    type: "expense",
    accountId: null,
    merchantKey,
    ...extra,
  };
}

Deno.test(
  "six monthly payments with slightly different amounts are one monthly series",
  () => {
    nextIndex = 0;
    const rows = [
      row("2026-06-05", 1599, "netflixcom"),
      row("2026-07-05", 1599, "netflixcom"),
      row("2026-08-04", 1605, "netflixcom"),
      row("2026-09-05", 1599, "netflixcom"),
      row("2026-10-06", 1599, "netflixcom"),
      row("2026-11-05", 1610, "netflixcom"),
      row("2026-11-07", 4250, "supermarket"),
    ];
    assertEquals(detectRecurringSeries(rows, []), [
      {
        rowIndexes: [0, 1, 2, 3, 4, 5],
        frequency: "monthly",
        interval: 1,
        firstDate: "2026-06-05",
        lastDate: "2026-11-05",
        existingRecurringId: null,
      },
    ]);
  },
);

Deno.test(
  "merchants in non-Latin scripts form series; different merchants never merge",
  () => {
    nextIndex = 0;
    const rows = [
      row("2026-08-01", 149000, "ネットフリックス", { currency: "JPY" }),
      row("2026-09-01", 149000, "ネットフリックス", { currency: "JPY" }),
      row("2026-10-01", 149000, "ネットフリックス", { currency: "JPY" }),
      // Thai with combining marks: one mark differs in one statement line.
      row("2026-08-10", 12900, "สปอติฟายพรีเมียม", { currency: "THB" }),
      row("2026-09-10", 12900, "สปอติฟายพรีเมียม", { currency: "THB" }),
      row("2026-10-10", 12900, "สปอติฟายพรีเมียน", { currency: "THB" }),
      // Two Cyrillic merchants that share a prefix shorter than six letters.
      row("2026-08-15", 29900, "яндексплюс", { currency: "RUB" }),
      row("2026-09-15", 29900, "яндекседа", { currency: "RUB" }),
      row("2026-10-15", 29900, "яндексмаркет", { currency: "RUB" }),
    ];
    const detected = detectRecurringSeries(rows, []);
    assertEquals(
      detected.map((series) => series.rowIndexes),
      [
        [0, 1, 2],
        [3, 4, 5],
      ],
    );
    assertEquals(
      detected.map((series) => series.frequency),
      ["monthly", "monthly"],
    );
  },
);

Deno.test(
  "merchant keys: alike by prefix or small edit distance, by code point",
  () => {
    assertEquals(merchantKeysAlike("netflixcom", "netflixcom12345"), true);
    assertEquals(
      merchantKeysAlike("ネットフリックス", "ネットフリックス"),
      true,
    );
    assertEquals(merchantKeysAlike("abc", "abd"), false);
    assertEquals(merchantKeysAlike("яндексплюс", "яндекседа"), false);
    assertEquals(amountsClose(10000, 10100), true);
    assertEquals(amountsClose(10000, 10200), false);
  },
);

Deno.test("a cadence must explain at least half of the gaps", () => {
  nextIndex = 0;
  // Monthly, plus one extra payment the next day: still monthly.
  const monthly = [
    row("2026-05-05", 999, "gymmembership"),
    row("2026-06-05", 999, "gymmembership"),
    row("2026-07-05", 999, "gymmembership"),
    row("2026-08-05", 999, "gymmembership"),
    row("2026-08-06", 999, "gymmembership"),
  ];
  assertEquals(detectRecurringSeries(monthly, [])[0].frequency, "monthly");
  nextIndex = 0;
  // Irregular dates are no series.
  const irregular = [
    row("2026-01-03", 500, "cornershop"),
    row("2026-01-20", 500, "cornershop"),
    row("2026-03-11", 500, "cornershop"),
    row("2026-03-12", 500, "cornershop"),
    row("2026-06-30", 500, "cornershop"),
  ];
  assertEquals(detectRecurringSeries(irregular, []), []);
});

Deno.test(
  "quarterly and yearly series need two payments; weekly and monthly need three",
  () => {
    nextIndex = 0;
    assertEquals(
      detectRecurringSeries(
        [
          row("2026-01-15", 4500, "insurancecompany"),
          row("2026-04-15", 4500, "insurancecompany"),
        ],
        [],
      ).map((series) => [series.frequency, series.interval]),
      [["monthly", 3]],
    );
    nextIndex = 0;
    assertEquals(
      detectRecurringSeries(
        [
          row("2026-01-15", 4500, "streamingservice"),
          row("2026-02-15", 4500, "streamingservice"),
        ],
        [],
      ),
      [],
    );
  },
);

Deno.test("rows of different wallets, types or currencies are separate", () => {
  nextIndex = 0;
  const rows = [
    row("2026-08-01", 1000, "rentpayment", { accountId: "a" }),
    row("2026-09-01", 1000, "rentpayment", { accountId: "b" }),
    row("2026-10-01", 1000, "rentpayment", { accountId: "a" }),
    row("2026-11-01", 1000, "rentpayment", { type: "income", accountId: "a" }),
  ];
  assertEquals(detectRecurringSeries(rows, []), []);
});

const template = (
  overrides: Partial<DetectionTemplate> = {},
): DetectionTemplate => ({
  id: "11111111-1111-4111-8111-111111111111",
  type: "expense",
  currency: "EUR",
  accountId: null,
  amountCents: 1599,
  merchantKey: "netflixcom",
  anchorDate: "2026-01-05",
  endDate: null,
  ...overrides,
});

Deno.test(
  "rows of a series the user already has belong to it, even one row",
  () => {
    nextIndex = 0;
    const rows = [row("2026-11-05", 1599, "netflixcom")];
    assertEquals(detectRecurringSeries(rows, [template()]), [
      {
        rowIndexes: [0],
        frequency: null,
        interval: null,
        firstDate: "2026-11-05",
        lastDate: "2026-11-05",
        existingRecurringId: "11111111-1111-4111-8111-111111111111",
      },
    ]);
    // Outside its schedule (before its start or after its end): not its row.
    assertEquals(
      detectRecurringSeries(rows, [template({ endDate: "2026-10-31" })]),
      [],
    );
  },
);

Deno.test("a row alike to two of the user's series belongs to neither", () => {
  nextIndex = 0;
  const rows = [
    row("2026-09-05", 1599, "netflixcom"),
    row("2026-10-05", 1599, "netflixcom"),
    row("2026-11-05", 1599, "netflixcom"),
  ];
  const second = template({ id: "22222222-2222-4222-8222-222222222222" });
  assertEquals(detectRecurringSeries(rows, [template(), second]), []);
});

Deno.test(
  "recurringSeries contract: file imports only, valid frequencies and spans",
  () => {
    const spec = {
      seriesId: "33333333-3333-4333-8333-333333333333",
      frequency: "monthly",
      interval: 1,
      firstDate: "2026-06-05",
      lastDate: "2026-11-05",
    };
    assertEquals(parseRecurringSeriesSpecs([spec], false).ok, false);
    const parsed = parseRecurringSeriesSpecs([spec], true);
    assertEquals(
      parsed.ok && parsed.specs.get(spec.seriesId)?.frequency,
      "monthly",
    );
    const queued = parseRecurringSeriesSpecs(
      [{ ...spec, frequency: "semi_monthly", interval: 1 }],
      true,
    );
    const every15Days = queued.ok ? queued.specs.get(spec.seriesId) : null;
    assertEquals(
      [every15Days?.frequency, every15Days?.interval],
      ["daily", 15],
    );
    assertEquals(parseRecurringSeriesSpecs([spec, spec], true).ok, false);
    assertEquals(
      parseRecurringSeriesSpecs([{ ...spec, frequency: "fortnightly" }], true)
        .ok,
      false,
    );
    assertEquals(
      parseRecurringSeriesSpecs(
        [{ ...spec, frequency: "biweekly", interval: 2 }],
        true,
      ).ok,
      false,
    );
    assertEquals(
      parseRecurringSeriesSpecs([{ ...spec, firstDate: "2026-12-01" }], true)
        .ok,
      false,
    );
    const attach = parseRecurringSeriesSpecs(
      [
        {
          seriesId: spec.seriesId,
          existingRecurringId: "11111111-1111-4111-8111-111111111111",
          firstDate: "2026-11-05",
          lastDate: "2026-11-05",
        },
      ],
      true,
    );
    assertEquals(attach.ok && attach.specs.get(spec.seriesId)?.frequency, null);
    assertEquals(parseRecurringSeriesSpecs(undefined, false).ok, true);
  },
);

Deno.test("payments before a series' start never make a second series", () => {
  nextIndex = 0;
  const rows = Array.from({ length: 12 }, (_, month) =>
    row(`2026-${String(month + 1).padStart(2, "0")}-05`, 1599, "netflixcom"),
  );
  const started = template({ anchorDate: "2026-12-05" });
  assertEquals(
    detectRecurringSeries(rows, [started]).map((series) => [
      series.existingRecurringId,
      series.rowIndexes.length,
    ]),
    [[started.id, 12]],
  );
  // An older ended series keeps its own payments.
  const ended = template({
    id: "22222222-2222-4222-8222-222222222222",
    endDate: "2026-11-05",
  });
  assertEquals(
    detectRecurringSeries(rows, [started, ended]).map((series) => [
      series.existingRecurringId,
      series.rowIndexes.length,
    ]),
    [
      [ended.id, 11],
      [started.id, 1],
    ],
  );
});

Deno.test(
  "one- and two-character merchant names form series by exact name",
  () => {
    for (const name of ["房租", "월세", "家賃", "税"]) {
      nextIndex = 0;
      const rows = ["2026-08-01", "2026-09-01", "2026-10-01"].map((date) =>
        row(date, 90000, name),
      );
      assertEquals(detectRecurringSeries(rows, []).length, 1, name);
    }
    assertEquals(merchantKeysAlike("房租", "房贷"), false);
  },
);

Deno.test(
  "a statement of 5,000 unique long references is planned quickly and keeps its real series",
  () => {
    nextIndex = 0;
    let seed = 7;
    const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
    const reference = () =>
      Array.from(
        { length: 80 },
        () => "abcdefghijklmnopqrstuvwxyz0123456789"[Math.floor(random() * 36)],
      ).join("");
    const rows = Array.from({ length: 4994 }, (_, index) =>
      row(
        `2026-10-${String((index % 28) + 1).padStart(2, "0")}`,
        1000 + index,
        reference(),
      ),
    );
    for (let month = 5; month <= 10; month += 1)
      rows.push(
        row(`2026-${String(month).padStart(2, "0")}-05`, 1599, "netflixcom"),
      );
    const before = performance.now();
    const detected = detectRecurringSeries(rows, []);
    const elapsed = performance.now() - before;
    assertEquals(
      detected.map((series) => series.rowIndexes.length),
      [6],
    );
    console.log(`planned in ${Math.round(elapsed)} ms`);
    assertEquals(elapsed < 5000, true, `${Math.round(elapsed)} ms`);
  },
);

Deno.test(
  "later rows continue a series an import ended when they keep its schedule",
  () => {
    const ended: DetectionTemplate = {
      id: "ended",
      type: "expense",
      currency: "EUR",
      accountId: null,
      amountCents: 1599,
      merchantKey: "netflixcom",
      anchorDate: "2026-01-05",
      endDate: "2026-03-05",
      frequency: "monthly",
      interval: 1,
      importEnded: true,
      canContinue: true,
    };
    const planned = (months: number[], ...templates: DetectionTemplate[]) => {
      nextIndex = 0;
      const rows = months.map((month) =>
        row(`2026-${String(month).padStart(2, "0")}-05`, 1599, "netflixcom"),
      );
      return detectRecurringSeries(rows, templates).map(
        ({ rowIndexes, existingRecurringId }) => [
          rowIndexes.length,
          existingRecurringId,
        ],
      );
    };
    assertEquals(planned([4], ended), [[1, "ended"]]);
    assertEquals(planned([2, 3, 4, 5], ended), [[4, "ended"]]);
    // A gap between the files counts as a gap inside one file does.
    assertEquals(planned([6, 7], ended), [[2, "ended"]]);
    assertEquals(planned([9], ended), []);
    // The last slot's payment, made late, sent again.
    nextIndex = 0;
    assertEquals(
      detectRecurringSeries([row("2026-03-08", 1599, "netflixcom")], [ended])
        .length,
      1,
    );
    // One purchase between two slots is not the next slot's payment.
    nextIndex = 0;
    assertEquals(
      detectRecurringSeries([row("2026-03-24", 1599, "netflixcom")], [ended]),
      [],
    );
    // The user's own end, or one the user may not edit past.
    assertEquals(planned([4, 5, 6], { ...ended, importEnded: false }), [
      [3, null],
    ]);
    assertEquals(planned([4, 5, 6], { ...ended, canContinue: false }), []);
    // Another schedule.
    assertEquals(
      planned([4, 5, 6], { ...ended, frequency: "weekly", interval: 1 }),
      [[3, null]],
    );
    // An unended series takes its rows first.
    assertEquals(
      planned([4, 5], ended, { ...ended, id: "open", endDate: null }),
      [[2, "open"]],
    );
  },
);
