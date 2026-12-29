// What the Recurring page suggests, and above all what it does not. Merchant
// keys are given as the database computes them (every script's letters and
// digits, lower case).
import { assertEquals } from "https://deno.land/std@0.168.0/testing/asserts.ts";
import {
  listRecurringSuggestions,
  planAcceptedSeries,
  type RecurringEvidence,
  type RecurringEvidenceDismissal,
  type RecurringEvidencePayment,
  type RecurringEvidenceSeries,
  type RecurringSuggestion,
} from "../shared/recurring-suggestions.ts";

const TODAY = "2026-12-20";
let nextId = 0;

function payment(
  date: string,
  amount_cents: number,
  merchant: string | null,
  extra: Partial<RecurringEvidencePayment> = {},
): RecurringEvidencePayment {
  const name = merchant ?? extra.description ?? "";
  return {
    id: `p${String(++nextId).padStart(4, "0")}`,
    date,
    amount_cents,
    type: "expense",
    currency: "EUR",
    privacy_scope: "full",
    category: "subscriptions",
    merchant_id: null,
    merchant,
    merchant_key: name.toLowerCase().replace(/[^\p{L}\p{N}]/gu, ""),
    description: null,
    older: false,
    ...extra,
  };
}

/** One payment per date. */
function paid(
  dates: string[],
  amounts: number | number[],
  merchant: string,
  extra: Partial<RecurringEvidencePayment> = {},
): RecurringEvidencePayment[] {
  return dates.map((date, index) =>
    payment(
      date,
      Array.isArray(amounts) ? amounts[index] : amounts,
      merchant,
      extra,
    ),
  );
}

function evidence(
  payments: RecurringEvidencePayment[],
  extra: Partial<RecurringEvidence> = {},
): RecurringEvidence {
  return {
    today: TODAY,
    payments,
    series: [],
    dismissals: [],
    dismissed_payment_ids: [],
    ...extra,
  };
}

function suggest(
  payments: RecurringEvidencePayment[],
  extra: Partial<RecurringEvidence> = {},
): RecurringSuggestion[] {
  return listRecurringSuggestions(evidence(payments, extra));
}

/** Merchant, cadence, number of payments and next date, as a card reads. */
function cards(suggestions: RecurringSuggestion[]): string[] {
  return suggestions.map(
    (item) =>
      `${item.merchant} ${item.amount_varies ? `${item.min_amount_cents}-${item.max_amount_cents}` : item.amount_cents} ` +
      `${item.frequency}/${item.interval} x${item.transaction_ids.length} next ${item.next_date}`,
  );
}

function series(
  extra: Partial<RecurringEvidenceSeries> = {},
): RecurringEvidenceSeries {
  return {
    type: "expense",
    currency: "EUR",
    merchant_id: null,
    merchant_key: "netflix",
    amount_cents: 1599,
    frequency: "monthly",
    interval: 1,
    anchor_date: "2026-10-05",
    end_date: null,
    payments: [],
    ...extra,
  };
}

/** What a series was paid: as the user confirmed it, or as it was recorded. */
function inSeries(
  dates: string[],
  amount_cents: number,
  recorded = false,
): Partial<RecurringEvidenceSeries> {
  return {
    amount_cents,
    anchor_date: dates[0],
    payments: dates.map((date) => ({ date, amount_cents, recorded })),
  };
}

function dismissal(
  extra: Partial<RecurringEvidenceDismissal> = {},
): RecurringEvidenceDismissal {
  return {
    type: "expense",
    currency: "EUR",
    merchant_id: null,
    merchant_key: "netflix",
    amount_cents: 1599,
    amount_varies: false,
    last_date: "2025-10-05",
    ...extra,
  };
}

const AUTUMN_5TH = ["2026-10-05", "2026-11-05", "2026-12-05"];

Deno.test(
  "three equal monthly payments are a suggestion with what a card needs",
  () => {
    const rows = paid(AUTUMN_5TH, 1599, "Netflix");
    assertEquals(suggest(rows), [
      {
        id: rows[0].id,
        transaction_ids: rows.map((row) => row.id),
        type: "expense",
        currency: "EUR",
        merchant: "Netflix",
        merchant_id: null,
        category: "subscriptions",
        amount_cents: 1599,
        amount_varies: false,
        min_amount_cents: 1599,
        max_amount_cents: 1599,
        frequency: "monthly",
        interval: 1,
        next_date: "2027-01-05",
      },
    ]);
  },
);

Deno.test("two payments a month apart are not enough", () => {
  assertEquals(
    suggest(paid(["2026-11-05", "2026-12-05"], 1599, "Netflix")),
    [],
  );
});

Deno.test("every cadence is found from its own number of payments", () => {
  const cases: [string, string[], string][] = [
    [
      "weekly/1",
      ["2026-11-20", "2026-11-27", "2026-12-04", "2026-12-11", "2026-12-18"],
      "2026-12-25",
    ],
    [
      "biweekly/1",
      ["2026-11-06", "2026-11-20", "2026-12-04", "2026-12-18"],
      "2027-01-01",
    ],
    [
      "weekly/4",
      ["2026-09-18", "2026-10-16", "2026-11-13", "2026-12-11"],
      "2027-01-08",
    ],
    ["monthly/1", ["2026-10-12", "2026-11-12", "2026-12-12"], "2027-01-12"],
    ["monthly/2", ["2026-08-12", "2026-10-12", "2026-12-12"], "2027-02-12"],
    ["monthly/3", ["2026-05-12", "2026-08-12", "2026-11-12"], "2027-02-12"],
    ["monthly/6", ["2025-10-12", "2026-04-12", "2026-10-12"], "2027-04-12"],
    ["yearly/1", ["2025-05-12", "2026-05-12"], "2027-05-12"],
  ];
  for (const [cadence, dates, next] of cases) {
    assertEquals(cards(suggest(paid(dates, 4900, "Provider"))), [
      `Provider 4900 ${cadence} x${dates.length} next ${next}`,
    ]);
    assertEquals(
      suggest(paid(dates.slice(1), 4900, "Provider")),
      [],
      `${cadence} with one payment less`,
    );
  }
});

Deno.test(
  "dates that weekends, holidays and month ends move are one schedule",
  () => {
    // Posted up to three days late.
    assertEquals(
      cards(
        suggest(
          paid(
            [
              "2026-08-03",
              "2026-09-01",
              "2026-10-01",
              "2026-11-04",
              "2026-12-01",
            ],
            98000,
            "Landlord",
            { category: "rent" },
          ),
        ),
      ),
      ["Landlord 98000 monthly/1 x5 next 2027-01-01"],
    );
    // The last day of every month, short ones included.
    const salary = paid(
      ["2026-01-31", "2026-02-28", "2026-03-31", "2026-04-30", "2026-05-31"],
      310000,
      "Employer",
      { type: "income", category: "salary" },
    );
    const [suggestion] = suggest(salary, { today: "2026-06-10" });
    assertEquals(suggestion.next_date, "2026-06-30");
    const plan = planAcceptedSeries(
      evidence(salary, { today: "2026-06-10" }),
      suggestion.transaction_ids,
    );
    assertEquals(plan?.anchor_date, "2026-01-31");
    // One that starts in a short month still knows it is on the 31st.
    const later = planAcceptedSeries(
      evidence(salary.slice(1), { today: "2026-06-10" }),
      suggestion.transaction_ids,
    );
    assertEquals(later?.anchor_date, "2026-01-31");
    assertEquals(later?.payments.length, 4);
  },
);

Deno.test("28-day plans and monthly bills are told apart", () => {
  const everyFourWeeks = [
    "2026-08-29",
    "2026-09-26",
    "2026-10-24",
    "2026-11-21",
    "2026-12-19",
  ];
  assertEquals(cards(suggest(paid(everyFourWeeks, 2990, "Prepaid"))), [
    "Prepaid 2990 weekly/4 x5 next 2027-01-16",
  ]);
  // Three payments fit both: it waits for the fourth instead of guessing.
  assertEquals(suggest(paid(everyFourWeeks.slice(2), 2990, "Prepaid")), []);
});

Deno.test(
  "a bill whose amount varies needs four payments on regular dates",
  () => {
    const dates = [
      "2026-08-14",
      "2026-09-15",
      "2026-10-14",
      "2026-11-14",
      "2026-12-15",
    ];
    const amounts = [4510, 6230, 8815, 7140, 9390];
    const power = { category: "utilities" };
    assertEquals(cards(suggest(paid(dates, amounts, "Stadtwerke", power))), [
      "Stadtwerke 4510-9390 monthly/1 x5 next 2027-01-14",
    ]);
    assertEquals(
      suggest(paid(dates.slice(2), amounts.slice(2), "Stadtwerke", power)),
      [],
    );
    // Around the same time each month is not a due date.
    assertEquals(
      suggest(
        paid(
          [
            "2026-08-10",
            "2026-09-18",
            "2026-10-11",
            "2026-11-18",
            "2026-12-10",
          ],
          amounts,
          "Stadtwerke",
          power,
        ),
      ),
      [],
    );
    // Amounts with nothing in common are no one bill.
    assertEquals(
      suggest(paid(dates, [1200, 6230, 990, 7140, 9390], "Stadtwerke", power)),
      [],
    );
  },
);

Deno.test("wages paid every two weeks may vary, spending may not", () => {
  const paydays = [
    "2026-10-09",
    "2026-10-23",
    "2026-11-06",
    "2026-11-20",
    "2026-12-04",
    "2026-12-18",
  ];
  const amounts = [152000, 148550, 161020, 139900, 158000, 151200];
  assertEquals(
    cards(
      suggest(
        paid(paydays, amounts, "Warehouse Inc", {
          type: "income",
          category: "salary",
        }),
      ),
    ),
    ["Warehouse Inc 139900-161020 biweekly/1 x6 next 2027-01-01"],
  );
  assertEquals(
    suggest(paid(paydays, amounts, "Warehouse Inc", { category: "other" })),
    [],
  );
});

Deno.test("a salary paid twice a month is two monthly incomes", () => {
  const salary = { type: "income" as const, category: "salary" };
  const rows = [
    ...paid(
      ["2026-09-15", "2026-10-15", "2026-11-15", "2026-12-15"],
      150000,
      "Employer",
      salary,
    ),
    ...paid(
      ["2026-08-31", "2026-09-30", "2026-10-31", "2026-11-30"],
      150000,
      "Employer",
      salary,
    ),
  ];
  assertEquals(cards(suggest(rows)).sort(), [
    "Employer 150000 monthly/1 x4 next 2026-12-31",
    "Employer 150000 monthly/1 x4 next 2027-01-15",
  ]);
  // Accepting one leaves the other, at the same price.
  const accepted = series({
    type: "income",
    merchant_key: "employer",
    ...inSeries(
      rows.slice(0, 4).map((row) => row.date),
      150000,
      true,
    ),
  });
  assertEquals(cards(suggest(rows.slice(4), { series: [accepted] })), [
    "Employer 150000 monthly/1 x4 next 2026-12-31",
  ]);
});

Deno.test("habitual shopping is no bill", () => {
  const groceries = { category: "groceries" };
  // Every Saturday, amounts vary.
  assertEquals(
    suggest(
      paid(
        [
          "2026-11-14",
          "2026-11-21",
          "2026-11-28",
          "2026-12-05",
          "2026-12-12",
          "2026-12-19",
        ],
        [5410, 6120, 4890, 7055, 5530, 6010],
        "Supermarket",
        groceries,
      ),
    ),
    [],
  );
  // The same coffee every week.
  assertEquals(
    suggest(
      paid(
        [
          "2026-11-13",
          "2026-11-20",
          "2026-11-27",
          "2026-12-04",
          "2026-12-11",
          "2026-12-18",
        ],
        380,
        "Coffee Corner",
        { category: "coffee & snacks" },
      ),
    ),
    [],
  );
  // About monthly, amounts vary.
  assertEquals(
    suggest(
      paid(
        ["2026-08-05", "2026-09-05", "2026-10-06", "2026-11-05", "2026-12-05"],
        [5410, 6120, 4890, 7055, 5530],
        "Supermarket",
        groceries,
      ),
    ),
    [],
  );
  // The same amount a few days apart from month to month.
  assertEquals(
    suggest(
      paid(
        ["2026-09-03", "2026-10-07", "2026-11-04", "2026-12-08"],
        2500,
        "Barber",
        { category: "personal care" },
      ),
    ),
    [],
  );
  // Three equal months are enough for a bill, not for groceries, however that is written.
  assertEquals(
    suggest(paid(AUTUMN_5TH, 2500, "Supermarket", { category: "Groceries" })),
    [],
  );
  // One price on the same day of four months is a membership, wherever it is.
  assertEquals(
    cards(
      suggest(
        paid(
          ["2026-09-05", "2026-10-05", "2026-11-05", "2026-12-06"],
          899,
          "Marketplace",
          { category: "shopping" },
        ),
      ),
    ),
    ["Marketplace 899 monthly/1 x4 next 2027-01-05"],
  );
});

Deno.test("irregular payments of one amount are no series", () => {
  assertEquals(
    suggest(
      paid(
        [
          "2026-03-02",
          "2026-04-19",
          "2026-05-27",
          "2026-08-08",
          "2026-10-30",
          "2026-12-14",
        ],
        2000,
        "Clinic",
        { category: "healthcare" },
      ),
    ),
    [],
  );
});

Deno.test(
  "a subscription next to purchases at the same merchant is found alone",
  () => {
    const membership = paid(
      ["2026-08-05", "2026-09-05", "2026-10-05", "2026-11-05", "2026-12-05"],
      899,
      "Marketplace",
      { category: "shopping" },
    );
    const purchases = paid(
      [
        "2026-07-19",
        "2026-08-06",
        "2026-08-22",
        "2026-09-14",
        "2026-10-07",
        "2026-10-21",
        "2026-11-23",
        "2026-12-02",
        "2026-12-11",
      ],
      [2315, 5400, 1799, 12050, 3399, 740, 4490, 2675, 8900],
      "Marketplace",
      { category: "shopping" },
    );
    const [suggestion, ...others] = suggest([...membership, ...purchases]);
    assertEquals(others, []);
    assertEquals(
      suggestion.transaction_ids,
      membership.map((row) => row.id),
    );
  },
);

Deno.test("among many purchases a price that returns proves little", () => {
  const venue = { category: "entertainment" };
  const purchases = paid(
    [
      "2026-02-14",
      "2026-04-11",
      "2026-05-23",
      "2026-07-19",
      "2026-08-22",
      "2026-09-14",
      "2026-09-26",
      "2026-10-21",
      "2026-11-14",
      "2026-11-23",
      "2026-12-11",
    ],
    [1250, 5400, 1799, 2315, 3399, 740, 4490, 2675, 8900, 6120, 3050],
    "Marketplace",
    venue,
  );
  const withPrice = (...dates: string[]) =>
    cards(suggest([...purchases, ...paid(dates, 899, "Marketplace", venue)]));
  assertEquals(withPrice(...AUTUMN_5TH), []);
  assertEquals(
    withPrice("2026-09-03", "2026-10-08", "2026-11-04", "2026-12-08"),
    [],
  );
  assertEquals(
    withPrice("2026-03-05", "2026-06-05", "2026-09-05", "2026-12-05"),
    [],
  );
  // Four times on the same day does.
  assertEquals(
    withPrice("2026-09-05", "2026-10-05", "2026-11-06", "2026-12-05"),
    ["Marketplace 899 monthly/1 x4 next 2027-01-05"],
  );
});

Deno.test("one insurer's monthly and quarterly bills are both found", () => {
  const car = paid(
    ["2026-08-01", "2026-09-01", "2026-10-01", "2026-11-01", "2026-12-01"],
    4500,
    "Insurer",
    { category: "insurance" },
  );
  const home = paid(
    ["2026-05-15", "2026-08-15", "2026-11-15"],
    12000,
    "Insurer",
    {
      category: "insurance",
    },
  );
  assertEquals(cards(suggest([...car, ...home])), [
    "Insurer 4500 monthly/1 x5 next 2027-01-01",
    "Insurer 12000 monthly/3 x3 next 2027-02-15",
  ]);
});

Deno.test("two subscriptions of one merchant are two suggestions", () => {
  const storage = paid(
    ["2026-09-08", "2026-10-08", "2026-11-08", "2026-12-08"],
    299,
    "Apple",
  );
  const music = paid(
    ["2026-09-09", "2026-10-09", "2026-11-09", "2026-12-09"],
    1099,
    "Apple",
  );
  const rows = [...storage, ...music];
  assertEquals(cards(suggest(rows)), [
    "Apple 1099 monthly/1 x4 next 2027-01-09",
    "Apple 299 monthly/1 x4 next 2027-01-08",
  ]);
  // After one is accepted its payments are linked: the other one stays.
  const accepted = series({
    merchant_key: "apple",
    ...inSeries(
      storage.map((row) => row.date),
      299,
      true,
    ),
  });
  assertEquals(cards(suggest(music, { series: [accepted] })), [
    "Apple 1099 monthly/1 x4 next 2027-01-09",
  ]);
  // Likewise when one was dismissed.
  assertEquals(
    cards(
      suggest(rows, {
        dismissals: [
          dismissal({
            merchant_key: "apple",
            amount_cents: 299,
            last_date: "2026-12-08",
          }),
        ],
        dismissed_payment_ids: storage.map((row) => row.id),
      }),
    ),
    ["Apple 1099 monthly/1 x4 next 2027-01-09"],
  );
});

Deno.test("a new price continues the same series", () => {
  const before = ["2026-06-05", "2026-07-05", "2026-08-05", "2026-09-05"];
  const after = ["2026-10-05", "2026-11-05", "2026-12-05"];
  // The only thing this merchant bills.
  assertEquals(
    cards(
      suggest([
        ...paid(before, 1299, "Netflix"),
        ...paid(after, 1599, "Netflix"),
      ]),
    ),
    ["Netflix 1599 monthly/1 x7 next 2027-01-05"],
  );
  // Next to another subscription of the same merchant.
  const music = paid(
    ["2026-08-20", "2026-09-20", "2026-10-20", "2026-11-20", "2026-12-20"],
    999,
    "Netflix",
  );
  assertEquals(
    cards(
      suggest([
        ...paid(before, 1299, "Netflix"),
        ...paid(after, 1599, "Netflix"),
        ...music,
      ]),
    ),
    [
      "Netflix 1599 monthly/1 x7 next 2027-01-05",
      "Netflix 999 monthly/1 x5 next 2027-01-20",
    ],
  );
});

Deno.test(
  "another amount on the next date is waited for, not booked as unpaid",
  () => {
    const rows = [
      ...paid(
        ["2026-08-10", "2026-09-10", "2026-10-10", "2026-11-10"],
        999,
        "Apple",
      ),
      ...paid(["2026-12-10"], 1199, "Apple"),
      ...paid(
        ["2026-08-22", "2026-09-22", "2026-10-22", "2026-11-22"],
        299,
        "Apple",
      ),
      ...paid(
        ["2026-08-17", "2026-09-30", "2026-10-28"],
        [499, 1999, 5999],
        "Apple",
      ),
    ];
    assertEquals(cards(suggest(rows, { today: "2026-12-14" })), [
      "Apple 299 monthly/1 x4 next 2026-12-22",
    ]);
  },
);

Deno.test("a cancelled subscription is not suggested", () => {
  const dates = ["2026-06-05", "2026-07-05", "2026-08-05", "2026-09-05"];
  assertEquals(suggest(paid(dates, 1599, "Netflix")), []);
  // Overdue by a few days it may still come, without a date that has passed.
  assertEquals(
    cards(suggest(paid(dates, 1599, "Netflix"), { today: "2026-10-09" })),
    ["Netflix 1599 monthly/1 x4 next null"],
  );
  assertEquals(
    suggest(paid(dates, 1599, "Netflix"), { today: "2026-10-16" }),
    [],
  );
});

Deno.test("one missed month is an exception, two are a new start", () => {
  const dates = [
    "2026-05-05",
    "2026-06-05",
    "2026-07-05",
    "2026-09-05",
    "2026-10-05",
    "2026-11-05",
    "2026-12-05",
  ];
  assertEquals(cards(suggest(paid(dates, 1599, "Netflix"))), [
    "Netflix 1599 monthly/1 x7 next 2027-01-05",
  ]);
  const restarted = [
    "2026-03-05",
    "2026-04-05",
    "2026-05-05",
    "2026-10-05",
    "2026-11-05",
    "2026-12-05",
  ];
  assertEquals(cards(suggest(paid(restarted, 1599, "Netflix"))), [
    "Netflix 1599 monthly/1 x3 next 2027-01-05",
  ]);
});

Deno.test("a payment recorded twice links neither copy", () => {
  const dates = [
    "2026-08-05",
    "2026-09-05",
    "2026-10-05",
    "2026-11-05",
    "2026-12-05",
  ];
  const rows = [
    ...paid(dates, 1599, "Netflix"),
    payment("2026-10-06", 1599, "Netflix"),
  ];
  const [suggestion] = suggest(rows);
  assertEquals(
    suggestion.transaction_ids,
    rows.filter((row) => !row.date.startsWith("2026-10")).map((row) => row.id),
  );
  // Recorded twice every month (by hand and by the bank) is no suggestion.
  assertEquals(
    suggest([...paid(dates, 1599, "Netflix"), ...paid(dates, 1599, "Netflix")]),
    [],
  );
});

Deno.test("direction, currency and privacy keep payments apart", () => {
  const [first, second, third] = AUTUMN_5TH;
  for (const other of [
    { type: "income" as const },
    { currency: "USD" },
    { privacy_scope: "private" },
  ]) {
    assertEquals(
      suggest([
        payment(first, 1599, "Netflix"),
        payment(second, 1599, "Netflix", other),
        payment(third, 1599, "Netflix"),
      ]),
      [],
    );
  }
});

Deno.test("a unit that is no supported currency is never suggested", () => {
  for (const currency of ["USDT", "", "€"]) {
    assertEquals(suggest(paid(AUTUMN_5TH, 1599, "Netflix", { currency })), []);
  }
});

Deno.test("the payee is the resolved merchant, or an alike name", () => {
  const [first, second, third] = AUTUMN_5TH;
  const netflix = "11111111-1111-4111-8111-111111111111";
  const other = "22222222-2222-4222-8222-222222222222";
  // One merchant under three names.
  assertEquals(
    cards(
      suggest([
        payment(first, 1599, "NETFLIX.COM", { merchant_id: netflix }),
        payment(second, 1599, "PAYPAL *STREAM", { merchant_id: netflix }),
        payment(third, 1599, "Netflix"),
      ]),
    ),
    ["Netflix 1599 monthly/1 x3 next 2027-01-05"],
  );
  // Two merchants with one name.
  assertEquals(
    suggest([
      payment(first, 1599, "Netflix", { merchant_id: netflix }),
      payment(second, 1599, "Netflix", { merchant_id: other }),
      payment(third, 1599, "Netflix", { merchant_id: netflix }),
    ]),
    [],
  );
  // One name with changing additions, in whatever order.
  const written = ["Netflix Premium", "Netflix Abo", "Netflix"];
  for (const names of [written, written.toReversed()]) {
    assertEquals(
      suggest(names.map((name, i) => payment(AUTUMN_5TH[i], 1599, name)))
        .length,
      1,
      names.join(),
    );
  }
  // Names in any script, and payments that only have a description.
  assertEquals(cards(suggest(paid(AUTUMN_5TH, 990, "ネットフリックス"))), [
    "ネットフリックス 990 monthly/1 x3 next 2027-01-05",
  ]);
  assertEquals(
    cards(
      suggest(
        AUTUMN_5TH.map((date) =>
          payment(date, 65000, null, {
            description: "Квартира",
            category: "rent",
          }),
        ),
      ),
    ),
    ["Квартира 65000 monthly/1 x3 next 2027-01-05"],
  );
  assertEquals(
    cards(
      suggest([
        payment(first, 142000, "การไฟฟ้านครหลวง", { currency: "THB" }),
        payment(second, 142000, "การไฟฟ้านครหลวง สาขาบางนา", {
          currency: "THB",
        }),
        payment(third, 142000, "การไฟฟ้านครหลวง", { currency: "THB" }),
      ]),
    ),
    ["การไฟฟ้านครหลวง 142000 monthly/1 x3 next 2027-01-05"],
  );
  // Short names that differ by a word are two payees.
  assertEquals(
    suggest([
      payment(first, 5900, "中国移动", { currency: "CNY" }),
      payment(second, 5900, "中国联通", { currency: "CNY" }),
      payment(third, 5900, "中国移动", { currency: "CNY" }),
    ]),
    [],
  );
});

Deno.test("captures that only say they were captured share no payee", () => {
  assertEquals(
    suggest(
      AUTUMN_5TH.map((date) =>
        payment(date, 1599, null, { description: "Wallet auto capture" }),
      ),
    ),
    [],
  );
});

Deno.test(
  "a yearly bill is suggested only when it is all the payee charges",
  () => {
    const yearly = paid(["2025-05-12", "2026-05-12"], 12000, "Insurer", {
      category: "insurance",
    });
    const card = ["Insurer 12000 yearly/1 x2 next 2027-05-12"];
    assertEquals(cards(suggest(yearly)), card);
    // Also next to a monthly one the user already has as a series.
    const monthly = series({
      merchant_key: "insurer",
      ...inSeries(AUTUMN_5TH, 3900, true),
    });
    assertEquals(cards(suggest(yearly, { series: [monthly] })), card);
    assertEquals(
      suggest([...yearly, payment("2026-08-01", 3500, "Insurer")]),
      [],
    );
    assertEquals(
      suggest(
        paid(["2025-05-12", "2026-05-12"], 12000, "Airline", {
          category: "flights",
        }),
      ),
      [],
    );
  },
);

Deno.test(
  "a bill the user already has as recurring is not suggested again",
  () => {
    const rows = paid(AUTUMN_5TH, 1599, "Netflix");
    const hidden: Partial<RecurringEvidenceSeries>[] = [
      {},
      // Any date, as the user may have picked the day roughly.
      { anchor_date: "2026-10-20" },
      // The old price, on its dates.
      { amount_cents: 1299 },
      // The name the user gave it.
      { merchant_key: "familytv" },
      // Confirmed by hand while the bank also records it.
      inSeries(["2026-10-05", "2026-11-05", "2026-12-04"], 1599),
      // At about its price, at the price before, or on a day picked roughly.
      inSeries(AUTUMN_5TH, 1500),
      inSeries(AUTUMN_5TH, 1299),
      inSeries(["2026-10-18", "2026-11-18"], 1599),
      { merchant_key: "familytv", ...inSeries(AUTUMN_5TH, 1599) },
      // Once, on an unusual day.
      inSeries(["2026-11-18"], 1599, true),
    ];
    for (const known of hidden) {
      assertEquals(
        suggest(rows, { series: [series(known)] }),
        [],
        JSON.stringify(known),
      );
    }
    const shown: Partial<RecurringEvidenceSeries>[] = [
      { currency: "USD" },
      { type: "income" },
      // It ended before these payments began.
      { end_date: "2026-09-30" },
      // Another plan with payments of its own.
      inSeries(["2026-12-05"], 499),
      // Really paid on another day, at almost the same price, or to another.
      inSeries(["2026-10-18", "2026-11-18"], 1599, true),
      inSeries(AUTUMN_5TH, 1500, true),
      { merchant_key: "spotify", ...inSeries(["2026-12-05"], 1599, true) },
      { merchant_key: "gym", amount_cents: 3900 },
      { merchant_key: "gym", anchor_date: "2026-10-20" },
      // Neither its price nor its day.
      { amount_cents: 1299, anchor_date: "2026-10-20" },
    ];
    for (const known of shown) {
      assertEquals(
        suggest(rows, { series: [series(known)] }).length,
        1,
        JSON.stringify(known),
      );
    }
  },
);

Deno.test("confirming a payment in a series does not suggest its bill", () => {
  const months = (...list: number[]) =>
    list.map((month) => `2026-${String(month).padStart(2, "0")}-05`);
  const cardsNextTo = (
    rows: RecurringEvidencePayment[],
    known: Partial<RecurringEvidenceSeries>,
  ) => suggest(rows, { today: "2026-12-06", series: [series(known)] }).length;
  // Paid five times before the user made the series, then confirmed in it.
  const before = paid(months(7, 8, 9, 10, 11), 1599, "Netflix");
  assertEquals(cardsNextTo(before, inSeries(months(12), 1599)), 0);
  assertEquals(cardsNextTo(before, inSeries(months(12), 1799)), 0);
  assertEquals(
    cardsNextTo(before, {
      merchant_key: "familytv",
      ...inSeries(months(12), 1599),
    }),
    0,
  );
  // One date confirmed, the others recorded by the bank.
  const others = paid(months(7, 8, 10, 11, 12), 1599, "Netflix");
  assertEquals(cardsNextTo(others, inSeries(months(9), 1599)), 0);
  // Two dates the bank confirmed in the series, the others recorded outside.
  const most = paid(months(1, 2, 3, 5, 7, 8, 9, 10, 11, 12), 1599, "Netflix");
  assertEquals(cardsNextTo(most, inSeries(months(4, 6), 1599, true)), 0);
  // Every other date.
  const even = paid(months(2, 4, 6, 8, 10, 12), 1599, "Netflix");
  assertEquals(cardsNextTo(even, inSeries(months(7, 9, 11), 1599)), 0);
  // Confirmed with the amount the user expects of a bill that varies, also on
  // another day. If that is what was paid, it is another bill.
  const power = paid(
    months(7, 8, 9, 10, 11),
    [6412, 7198, 5984, 8020, 6655],
    "Netflix",
  );
  assertEquals(cardsNextTo(power, inSeries(months(9, 10, 11), 7000)), 0);
  assertEquals(cardsNextTo(power, inSeries(months(9, 10, 11), 7000, true)), 1);
  const later = ["2026-09-18", "2026-10-18"];
  assertEquals(cardsNextTo(power, inSeries(later, 7000)), 0);
  assertEquals(cardsNextTo(power, inSeries(later, 7000, true)), 1);
  const heating = paid(
    months(7, 8, 9, 10, 11),
    [4100, 6900, 9800, 12100, 5200],
    "Netflix",
  );
  assertEquals(cardsNextTo(heating, inSeries(months(9, 10, 11), 9000)), 0);
  // At a price between the old and the new one.
  const dearer = paid(
    months(5, 6, 7, 8, 9, 10, 11),
    [1199, 1199, 1199, 1599, 1599, 1599, 1599],
    "Netflix",
  );
  assertEquals(cardsNextTo(dearer, inSeries(months(9, 10, 11), 1399)), 0);
  assertEquals(cardsNextTo(dearer, inSeries(months(9, 10, 11), 1399, true)), 1);
  // At the old price, still, long after a large rise.
  const risen = paid(
    months(3, 4, 5, 6, 7, 8, 9, 10, 11, 12),
    [999, 999, 999, 999, 999, 999, 1399, 1399, 1399, 1399],
    "Netflix",
  );
  for (const confirmed of [months(12), months(11, 12), months(9, 10, 11, 12)]) {
    assertEquals(cardsNextTo(risen, inSeries(confirmed, 999)), 0);
    assertEquals(cardsNextTo(risen, inSeries(confirmed, 999, true)), 1);
  }
  // Wages due on Fridays that the bank books on Mondays.
  const wages = paid(
    ["2026-10-12", "2026-10-26", "2026-11-09", "2026-11-23"],
    90000,
    "Netflix",
    { type: "income", category: "salary" },
  );
  assertEquals(
    cardsNextTo(wages, {
      type: "income",
      frequency: "biweekly",
      ...inSeries(["2026-10-23", "2026-11-06", "2026-11-20"], 90000),
    }),
    0,
  );
});

Deno.test(
  "a series at another price is the payee's other bill if that is charged too",
  () => {
    const on5th = (months: string[], amount: number) =>
      paid(
        months.map((month) => `2026-${month}-05`),
        amount,
        "Apple",
      );
    const isSuggested = (
      others: RecurringEvidencePayment[],
      known: Partial<RecurringEvidenceSeries> = {},
    ) =>
      cards(
        suggest([...others, ...on5th(["09", "10", "11", "12"], 1599)], {
          series: [
            series({ merchant_key: "apple", amount_cents: 1299, ...known }),
          ],
        }),
      ).includes("Apple 1599 monthly/1 x4 next 2027-01-05");
    const other = on5th(["09", "10", "11", "12"], 1299);
    assertEquals(isSuggested(other), true);
    assertEquals(
      isSuggested(other, inSeries(["2026-11-05", "2026-12-05"], 1299)),
      true,
    );
    // It was charged only before: that is the old price of this one.
    assertEquals(isSuggested(on5th(["03", "04", "05", "06"], 1299)), false);
    // So it is next to a purchase at that price, also recorded twice.
    const film = paid(["2026-11-21", "2026-11-22"], 1299, "Apple");
    assertEquals(isSuggested([film[0]]), false);
    assertEquals(isSuggested(film), false);
  },
);

Deno.test("a dismissed series never returns", () => {
  const rows = paid(
    ["2026-08-05", "2026-09-05", ...AUTUMN_5TH],
    1599,
    "Netflix",
  );
  const later = {
    dismissed_payment_ids: rows.slice(0, 3).map((row) => row.id),
  };
  // Another matching payment.
  assertEquals(suggest(rows, { ...later }), []);
  // At a new price.
  assertEquals(
    suggest(
      [
        ...rows.slice(0, 3),
        ...paid(["2026-11-05", "2026-12-05"], 1799, "Netflix"),
      ],
      later,
    ),
    [],
  );
  const gone: Partial<RecurringEvidenceDismissal>[] = [
    // Its payments have left the time detection reads.
    {},
    { last_date: "2025-10-19" },
    { amount_cents: 1299 },
    // The same payments, imported again.
    { last_date: "2026-10-05" },
  ];
  for (const known of gone) {
    assertEquals(
      suggest(rows, { dismissals: [dismissal(known)] }),
      [],
      JSON.stringify(known),
    );
  }
  // A varying bill at any amount.
  assertEquals(
    suggest(
      paid(
        ["2026-09-11", "2026-10-11", "2026-11-11", "2026-12-11"],
        [4510, 6230, 8815, 7140],
        "Netflix",
      ),
      { dismissals: [dismissal({ amount_varies: true, amount_cents: 1200 })] },
    ),
    [],
  );
});

Deno.test("dismissing one series leaves the payee's other series alone", () => {
  const rows = paid(
    ["2026-08-05", "2026-09-05", ...AUTUMN_5TH],
    1599,
    "Netflix",
  );
  const others: Partial<RecurringEvidenceDismissal>[] = [
    // It ran next to the dismissed one.
    { amount_cents: 499, last_date: "2026-10-20" },
    // It began later, on another day, at another price.
    { amount_cents: 499, last_date: "2025-10-20" },
    { currency: "USD" },
    { type: "income" },
    { merchant_key: "spotify" },
  ];
  for (const known of others) {
    assertEquals(
      suggest(rows, { dismissals: [dismissal(known)] }).length,
      1,
      JSON.stringify(known),
    );
  }
  // On the same day, while the dismissed one is still charged.
  assertEquals(
    cards(
      suggest(
        [
          ...rows,
          ...paid(["2026-10-06", "2026-11-06", "2026-12-06"], 499, "Netflix"),
        ],
        { dismissals: [dismissal({ amount_cents: 499 })] },
      ),
    ),
    ["Netflix 1599 monthly/1 x5 next 2027-01-05"],
  );
});

Deno.test("accepting plans exactly the payments that were shown", () => {
  const rows = paid(["2026-09-05", ...AUTUMN_5TH], 1599, "Netflix");
  const [suggestion] = suggest(rows);
  assertEquals(planAcceptedSeries(evidence(rows), suggestion.transaction_ids), {
    type: "expense",
    currency: "EUR",
    privacy_scope: "full",
    category: "subscriptions",
    frequency: "monthly",
    interval: 1,
    anchor_date: "2026-09-05",
    through_date: "2026-12-05",
    payments: rows.map(({ id, date, amount_cents }) => ({
      id,
      date,
      amount_cents,
    })),
  });
  // Another payment since then belongs to it too.
  const more = [...rows, payment("2027-01-05", 1599, "Netflix")];
  assertEquals(
    planAcceptedSeries(
      evidence(more, { today: "2027-01-06" }),
      suggestion.transaction_ids,
    )?.payments.length,
    5,
  );
  // Nothing of it is left.
  assertEquals(
    planAcceptedSeries(evidence([]), suggestion.transaction_ids),
    null,
  );
  assertEquals(
    planAcceptedSeries(evidence(rows), ["p-unknown", "p-other"]),
    null,
  );
  assertEquals(planAcceptedSeries(evidence(rows), [rows[0].id]), null);
});

Deno.test(
  "accepting also links the payments from before the suggestion",
  () => {
    const recent = paid(AUTUMN_5TH, 1599, "Netflix");
    const older = [
      // Another time: two months nobody paid.
      ...paid(["2024-11-05", "2024-12-05"], 1299, "Netflix", { older: true }),
      ...paid(
        [
          "2025-03-05",
          "2025-04-05",
          "2025-05-06",
          "2025-07-05",
          "2025-08-05",
          "2025-09-05",
        ],
        1299,
        "Netflix",
        { older: true },
      ),
      ...paid(
        [
          "2025-10-05",
          "2025-11-05",
          "2025-12-05",
          "2026-01-05",
          "2026-02-05",
          "2026-03-05",
          "2026-04-05",
          "2026-05-05",
          "2026-06-05",
          "2026-07-05",
          "2026-08-05",
          "2026-09-05",
        ],
        1599,
        "Netflix",
        { older: true },
      ),
      // Two on one date.
      payment("2025-11-06", 1599, "Netflix", { older: true }),
      // Something else.
      payment("2026-06-06", 9900, "Netflix", { older: true }),
    ];
    const plan = planAcceptedSeries(
      evidence([...older, ...recent]),
      recent.map((row) => row.id),
    );
    assertEquals(plan?.anchor_date, "2025-03-05");
    assertEquals(
      plan?.payments.map((row) => row.date.slice(0, 7)),
      [
        "2025-03",
        "2025-04",
        "2025-05",
        "2025-07",
        "2025-08",
        "2025-09",
        "2025-10",
        "2025-12",
        "2026-01",
        "2026-02",
        "2026-03",
        "2026-04",
        "2026-05",
        "2026-06",
        "2026-07",
        "2026-08",
        "2026-09",
        "2026-10",
        "2026-11",
        "2026-12",
      ],
    );
    // They never decide what is suggested.
    assertEquals(suggest([...older, ...recent.slice(1)]).length, 0);
    // Resolved to a merchant or not, but never another merchant's.
    const [a, b] = ["aaaaaaaa", "bbbbbbbb"].map(
      (part) => `${part}-1111-4111-8111-111111111111`,
    );
    const linked = (now: string | null, before: string | null) => {
      const latest = paid(AUTUMN_5TH, 1599, "Netflix", { merchant_id: now });
      const earlier = paid(["2026-08-05", "2026-09-05"], 1599, "Netflix", {
        merchant_id: before,
        older: true,
      });
      return planAcceptedSeries(
        evidence([...earlier, ...latest]),
        latest.map((row) => row.id),
      )?.payments.length;
    };
    assertEquals(
      [linked(a, a), linked(a, null), linked(null, b), linked(a, b)],
      [5, 5, 5, 3],
    );
    // Nor whose payments the others are: this name is alike to both payees.
    const phone = paid(AUTUMN_5TH, 1999, "Vodafone Mobile");
    const shop = [12, 47, 80, 133, 150, 171, 208, 266].map((ago, index) =>
      payment(
        new Date(Date.UTC(2026, 11, 20 - ago)).toISOString().slice(0, 10),
        700 + index * 911,
        "Vodafone Shop",
        { category: "shopping" },
      ),
    );
    const accepted = planAcceptedSeries(
      evidence([
        payment("2025-05-19", 5900, "Vodafone", { older: true }),
        ...phone,
        ...shop,
      ]),
      suggest([...phone, ...shop])[0].transaction_ids,
    );
    assertEquals(accepted?.payments.length, 3);
  },
);

Deno.test("what came before a card never decides about its accept", () => {
  /** On the 5th of `count` months, the latest one `last`. */
  const months = (count: number, last = "2026-12") =>
    Array.from({ length: count }, (_, index) => {
      const at = new Date(`${last}-05T00:00:00Z`);
      at.setUTCMonth(at.getUTCMonth() - (count - 1 - index));
      return at.toISOString().slice(0, 10);
    });
  /** Marked as the database does for a payee paid often: before 400 days ago. */
  const bill = (dates: string[], amount: number, merchant = "Netflix") =>
    dates.map((date) =>
      payment(date, amount, merchant, { older: date < "2025-11-15" }),
    );
  /** What the card at this price shows, and what accepting it links. */
  const accepted = (
    rows: RecurringEvidencePayment[],
    amount: number,
    extra: Partial<RecurringEvidence> = {},
  ) => {
    const card = suggest(
      rows.filter((row) => !row.older),
      extra,
    ).find((item) => item.amount_cents === amount);
    const plan = planAcceptedSeries(
      evidence(rows, extra),
      card?.transaction_ids ?? [],
    );
    const linked = plan?.payments.map((row) => row.id) ?? [];
    assertEquals(
      card?.transaction_ids.filter((id) => !linked.includes(id)),
      [],
    );
    return `${card?.transaction_ids.length} shown, ${linked.length} linked since ${plan?.payments[0].date}`;
  };

  // The user stopped a series of it once, and it was still paid.
  assertEquals(
    accepted(bill(months(36), 1599), 1599, {
      series: [series({ end_date: "2025-03-05" })],
    }),
    "13 shown, 21 linked since 2025-04-05",
  );
  // Dismissed at its old price, which another subscription has today.
  const old = bill(months(20, "2025-10"), 1299);
  const now = bill(months(14), 1599);
  const other = bill(months(4), 1299);
  assertEquals(
    accepted([...old, ...now, ...other], 1599, {
      dismissals: [dismissal({ amount_cents: 1299, last_date: "2025-10-05" })],
      dismissed_payment_ids: old.map((row) => row.id),
    }),
    "13 shown, 14 linked since 2025-11-05",
  );
  // The same with no such subscription. The last payment dismissed was so late
  // that it says nothing about this schedule.
  const late = [
    ...old.slice(0, -1),
    payment("2025-10-11", 1299, "Netflix", { older: true }),
  ];
  assertEquals(
    accepted([...late, ...now], 1599, {
      dismissals: [dismissal({ amount_cents: 1299, last_date: "2025-10-11" })],
      dismissed_payment_ids: late.map((row) => row.id),
    }),
    "13 shown, 14 linked since 2025-11-05",
  );
  // Another subscription, paid on the same day for longer.
  assertEquals(
    accepted([...bill(months(36), 1599), ...bill(months(15), 999)], 999),
    "13 shown, 15 linked since 2025-10-05",
  );
  // The same next to a bill that varies.
  const used = [
    2150, 2480, 1990, 2310, 2740, 1870, 2205, 2590, 2035, 2660, 1925, 2390,
    2275, 2520, 2110,
  ];
  const power = months(15).flatMap((date, index) => bill([date], used[index]));
  assertEquals(
    accepted([...bill(months(36), 1599), ...power], used[14]),
    "13 shown, 15 linked since 2025-10-05",
  );
  // One more payment at the old price is another subscription's.
  assertEquals(
    accepted(
      [...bill(months(24, "2026-01"), 1299), ...bill(months(13), 1599)],
      1599,
    ),
    "13 shown, 13 linked since 2025-12-05",
  );
  // But not one of another day, or one recorded twice before the price changed.
  assertEquals(
    accepted(
      [
        ...bill([...months(20, "2025-10"), "2025-10-06", "2026-03-20"], 1299),
        ...now,
      ],
      1599,
    ),
    "13 shown, 33 linked since 2024-03-05",
  );
  // Of a varying bill a payment recorded twice says nothing about the others at
  // that amount, though each of these comes back after 15 months.
  const heating = months(36).flatMap((date, index) =>
    bill([date], used[index % 15]),
  );
  assertEquals(
    accepted([...heating, ...bill(["2026-07-06"], used[0])], used[5]),
    "12 shown, 35 linked since 2024-01-05",
  );
  // Nor do its own payments, two in a row at each amount.
  const pairs = months(36).flatMap((date, index) =>
    bill([date], used[Math.floor(index / 2) % 5]),
  );
  assertEquals(
    accepted(pairs, used[2]),
    "13 shown, 36 linked since 2024-01-05",
  );
  // Another bill it was paid with twice, cancelled long before the card.
  assertEquals(
    accepted([...bill(months(24, "2025-11"), 1599), ...power], used[14]),
    "13 shown, 13 linked since 2025-12-05",
  );
  // Another subscription goes on in a series the user already has.
  const family = bill(months(24, "2025-12"), 1299);
  const single = bill(months(12), 1599);
  const goesOn = inSeries(months(11), 1299, true);
  assertEquals(
    accepted([...family, ...single], 1599, { series: [series(goesOn)] }),
    "12 shown, 12 linked since 2026-01-05",
  );
  for (const unrelated of [{ merchant_key: "spotify" }, { currency: "USD" }]) {
    assertEquals(
      accepted([...family, ...single], 1599, {
        series: [series({ ...goesOn, ...unrelated })],
      }),
      "13 shown, 36 linked since 2024-01-05",
    );
  }
  // A price that was lower once more is its own.
  assertEquals(
    accepted(
      [
        ...bill(months(6, "2025-05"), 999),
        ...bill(months(6, "2025-11"), 1299),
        ...bill(months(13), 999),
      ],
      999,
    ),
    "13 shown, 25 linked since 2024-12-05",
  );
  // Shown under a rare name that is not old, next to one that is.
  assertEquals(
    accepted(
      [
        ...bill(months(36, "2025-10"), 1599),
        payment("2025-11-03", 1599, "Netflix", { older: true }),
        payment("2025-11-05", 1599, "Netflix.com"),
        ...bill(months(13), 1599),
      ],
      1599,
    ),
    "14 shown, 50 linked since 2022-11-05",
  );
});

Deno.test("a large history is answered at once", () => {
  const purchases = (name: (index: number) => string) =>
    Array.from({ length: 5000 }, (_, index) =>
      payment(
        new Date(Date.UTC(2026, 11, 20) - ((index * 7919) % 400) * 86_400_000)
          .toISOString()
          .slice(0, 10),
        100 + ((index * 104_729) % 9000),
        name(index),
        { category: "shopping" },
      ),
    );
  const names: Record<string, (index: number) => string> = {
    "few payees": (index) => `Merchant ${index % 150}`,
    "every payment another payee": (index) =>
      `${((index * 7919) % 5003).toString(36)} street ${index}`,
    "every payment another payee, named alike": (index) =>
      `Card payment ${"at ".repeat(index % 9)}${((index * 7919) % 5003).toString(36)}`,
  };
  const bill = ["Netflix Premium", "Netflix", "Netflix"];
  for (const [history, name] of Object.entries(names)) {
    const rows = [
      ...purchases(name),
      ...bill.map((written, i) => payment(AUTUMN_5TH[i], 1599, written)),
    ];
    const started = performance.now();
    const suggestions = suggest(rows);
    const took = performance.now() - started;
    assertEquals(
      cards(suggestions),
      ["Netflix 1599 monthly/1 x3 next 2027-01-05"],
      history,
    );
    assertEquals(took < 1000, true, `${history} took ${Math.round(took)} ms`);
  }
});
