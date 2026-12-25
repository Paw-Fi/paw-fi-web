/// <reference lib="deno.ns" />

// A file import checks the keys of rows stored before: by request key (a
// resend of rows this request already stored) and by semantic key (stored
// duplicates, per occurrence).
//
// The semantic key is the database's: the expenses trigger computes the
// stored key with its own text normalization (which depends on the database
// locale), so the import asks the database for the key of each row and its
// stored count. The double below stands in for that database: its trigger and
// its RPC share one normalization, deliberately unlike any TypeScript copy.
//
// Request keys travel in the read's URL, which the API gateway rejects above
// about 8 KB (HTTP 400 "Bad Request"), and PostgREST answers at most
// `max_rows` rows per read. The double enforces both limits. No network, no
// credentials.

import {
  assert,
  assertEquals,
  assertRejects,
} from "https://deno.land/std@0.168.0/testing/asserts.ts";
import { saveTransactionsBatchInternal } from "../save-transactions-batch/index.ts";
import {
  chunkImportKeysForInFilter,
  IMPORT_KEY_LOOKUP_MAX_URL_CHARS,
  readStoredSemanticKeys,
} from "../save-transactions-batch/import-key-lookup.ts";

const USER = "11111111-1111-4111-8111-111111111111";
const HOST = "fixture.invalid";
const GATEWAY_REQUEST_LINE_LIMIT = 8192;
const TRACE = "import-1766000000000-11111111:0-250";
const SEMANTIC_RPC = "expense_import_semantic_key_occurrences";

type Row = Record<string, unknown>;

interface Fixture {
  /** The database's rows; kept across calls when the same array is passed. */
  store?: Row[];
  /** Copies of these rows stored before, as [row, copies]. */
  storedCopies?: Array<[Row, number]>;
  /** Row indexes of this request stored by an earlier attempt. */
  storedRequestIndexes?: number[];
  maxRows?: number;
  sendsCount?: boolean;
  failRequestKeyReads?: boolean;
  /** Replaces the semantic key RPC's answer, unless it returns nothing. */
  semanticAnswer?: (rows: Row[]) => Response | undefined;
  /**
   * Stores rows right after the semantic key RPC answered and before any
   * request-key read is answered: a concurrent attempt's insert.
   */
  afterSemanticAnswer?: (store: (record: Row) => void) => void;
}

// Descriptions as bank statements write them, per script and currency.
const STATEMENT_LINES: Array<[string, string]> = [
  ["UAH", "Сільпо, супермаркет (Київ) — оплата карткою"],
  ["JPY", "セブン-イレブン 渋谷道玄坂店 カード払い（交通系）"],
  ["THB", "ร้านกาแฟอเมซอน สาขาสยามพารากอน, ชำระด้วยบัตร"],
  ["INR", "बिग बाज़ार (मुंबई) – कार्ड भुगतान, किराना"],
  ["EGP", "كارفور مصر، مدينة نصر (دفع بالبطاقة)"],
  ["KRW", "스타벅스 강남역점 (체크카드), 아메리카노"],
];

// Lines whose combining marks or length a copy of the key computation
// outside the database reads differently.
const MARKED_LINES: Array<[string, string]> = [
  ["INR", "बिग बाज़ार – किराना, दूध और सब्ज़ी"],
  ["BDT", "আড়ং, ধানমন্ডি — পাঞ্জাবি"],
  ["THB", "ร้านกาแฟอเมซอน สาขาสยามพารากอน"],
  ["EGP", "مَطْعَمُ الْفَوَّالِ — فُولٌ وَطَعْمِيَّةٌ"],
  ["ILS", "סוּפֶּר שׁוּפֶּרְסַל, תֵּל אָבִיב"],
  // Vietnamese typed with combining marks (NFD), as some keyboards do.
  ["VND", "Cà phê sữa đá, Phở bò tái".normalize("NFD")],
  [
    "UAH",
    "Оплата комунальних послуг за грудень: електроенергія, газопостачання, водопостачання, вивезення сміття — особовий рахунок 0012345678, період 01.12–31.12",
  ],
];

// The double's database normalization: lower-cased, whitespace removed,
// every other character kept, at most 80 characters. Only the database
// computes keys this way; the import must take its keys from it.
function databaseText(value: unknown): string {
  return [
    ...String(value ?? "")
      .trim()
      .toLowerCase(),
  ]
    .filter((char) => char.trim() !== "")
    .slice(0, 80)
    .join("");
}

/** As the expenses trigger computes import_semantic_key. */
function databaseKey(row: Row): string {
  return [
    "v1",
    row.user_id ?? "",
    row.household_id ?? "",
    row.account_id ?? "",
    String(row.type ?? "expense").toLowerCase(),
    row.date ?? "",
    String(row.amount_cents ?? 0),
    String(row.currency ?? "").toUpperCase(),
    databaseText(row.category),
    databaseText(row.raw_text),
  ].join("|");
}

// The file states a category. A row without one is also asked under the
// categories 6.0.3 guessed: tests/save-transactions-batch-import-occurrence-
// handler.test.mjs.
const row = (description: string, amount = 90, currency = "UAH"): Row => ({
  type: "expense",
  amount,
  currency,
  date: "2026-12-20",
  category: "shopping",
  description,
});

/** The stored form of an import row, as the handler inserts it. */
const storedForm = (imported: Row): Row => ({
  user_id: USER,
  household_id: null,
  account_id: null,
  type: imported.type,
  date: imported.date,
  amount_cents: Math.round(Number(imported.amount) * 100),
  currency: imported.currency,
  category: imported.category,
  raw_text: imported.description,
});

function inFilterValues(filter: string): string[] {
  const values: string[] = [];
  let current = "";
  let quoted = false;
  for (const char of filter.slice("in.(".length, -1)) {
    if (char === '"') quoted = !quoted;
    else if (char === "," && !quoted) {
      values.push(current);
      current = "";
    } else current += char;
  }
  values.push(current);
  return values;
}

const uuid = (prefix: string, n: number) =>
  `${prefix}-0000-4000-8000-${String(n).padStart(12, "0")}`;

async function importChunk(
  rows: Row[],
  fixture: Fixture,
  options: { skipSemanticDuplicates?: boolean; trace?: string } = {},
) {
  const env: Record<string, string> = {
    SUPABASE_URL: `http://${HOST}`,
    SUPABASE_SERVICE_ROLE_KEY: "fixture",
    INTERNAL_SERVICE_SECRET: "test-internal",
  };
  const previous = Object.keys(env).map(
    (key) => [key, Deno.env.get(key)] as const,
  );
  for (const [key, value] of Object.entries(env)) Deno.env.set(key, value);
  const trace = options.trace ?? TRACE;
  const maxRows = fixture.maxRows ?? 1000;
  const stored: Row[] = fixture.store ?? [];
  // The trigger sets the key of every stored row.
  const store = (record: Row) =>
    stored.push({
      ...record,
      import_semantic_key: databaseKey(record),
      deleted_at: null,
    });
  (fixture.storedCopies ?? []).forEach(([copied, copies], position) => {
    for (let n = 0; n < copies; n++) {
      store({
        ...storedForm(copied),
        id: uuid(`${position}`.padStart(8, "0"), n),
        import_request_key: null,
      });
    }
  });
  for (const index of fixture.storedRequestIndexes ?? []) {
    store({
      ...storedForm(rows[index]),
      id: uuid("eeeeeeee", index),
      import_request_key: `${trace}:${index}`,
    });
  }
  let semanticAnswered = () => {};
  const semanticAnswer = new Promise<void>((resolve) => {
    semanticAnswered = resolve;
  });
  const originalFetch = globalThis.fetch;
  const run = {
    urls: [] as string[],
    rejectedReads: 0,
    inserts: [] as Row[],
    semanticCalls: [] as Row[][],
    semanticArgs: [] as Array<Record<string, unknown>>,
    queriedRequestKeys: [] as string[],
  };
  globalThis.fetch = async (input, init) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    if (url.hostname !== HOST) throw new Error("Unexpected external request");
    const json = (value: unknown, status = 200, headers = {}) =>
      new Response(JSON.stringify(value), {
        status,
        headers: { "content-type": "application/json", ...headers },
      });
    if (url.pathname === "/auth/v1/user") return json({ id: USER });
    if (url.pathname.endsWith(`/rpc/${SEMANTIC_RPC}`)) {
      const args = (await req.json()) as {
        p_rows: Row[];
        p_user_id?: string;
        p_request_keys?: string[];
      };
      const { p_rows } = args;
      run.semanticCalls.push(p_rows);
      run.semanticArgs.push(args);
      const replaced = fixture.semanticAnswer?.(p_rows);
      if (replaced) return replaced;
      // Rows this request stored (under its request keys) are not stored
      // duplicates of it.
      const ownRow = (s: Row) =>
        s.user_id === args.p_user_id &&
        (args.p_request_keys ?? []).includes(String(s.import_request_key));
      const answer = p_rows.map((input, position) => {
        const key = databaseKey(input);
        return {
          ordinal: position + 1,
          semantic_key: key,
          stored_occurrences: stored.filter(
            (s) =>
              s.import_semantic_key === key &&
              s.deleted_at === null &&
              !ownRow(s),
          ).length,
        };
      });
      fixture.afterSemanticAnswer?.(store);
      semanticAnswered();
      return json(answer);
    }
    if (url.pathname.includes("/rpc/")) return json(null);
    const table = url.pathname.split("/").pop() ?? "";
    if (table === "expenses" && req.method === "POST") {
      const record = await req.json();
      if (
        record.import_request_key &&
        stored.some((s) => s.import_request_key === record.import_request_key)
      ) {
        return json({ code: "23505", message: "duplicate key value" }, 409);
      }
      run.inserts.push(record);
      store(record);
      return json(stored[stored.length - 1], 201);
    }
    if (req.method !== "GET") return json([]);
    run.urls.push(url.href);
    if (url.pathname.length + url.search.length > GATEWAY_REQUEST_LINE_LIMIT) {
      run.rejectedReads++;
      return new Response("Bad Request", { status: 400 });
    }
    if (table !== "expenses") return json([]);
    const request = url.searchParams.get("import_request_key");
    // With an interleaved write, the request-key read is answered after it.
    if (request?.startsWith("in.") && fixture.afterSemanticAnswer) {
      await semanticAnswer;
    }
    if (request?.startsWith("in.")) {
      if (fixture.failRequestKeyReads) {
        return new Response("Bad Request", { status: 400 });
      }
      run.queriedRequestKeys.push(...inFilterValues(request));
    }
    // PostgREST: filters, then order, then limit capped by max_rows.
    let found = stored.filter((s) =>
      [...url.searchParams].every(([column, filter]) => {
        if (["select", "order", "limit"].includes(column)) return true;
        const value = s[column] ?? null;
        if (filter === "is.null") return value === null;
        if (filter.startsWith("eq.")) return value === filter.slice(3);
        if (filter.startsWith("gt.")) {
          return typeof value === "string" && value > filter.slice(3);
        }
        if (filter.startsWith("in.")) {
          return inFilterValues(filter).includes(String(value));
        }
        throw new Error(`Unexpected filter ${column}=${filter}`);
      }),
    );
    const total = found.length;
    if (url.searchParams.get("order") === "id.asc") {
      found = [...found].sort((a, b) =>
        String(a.id).localeCompare(String(b.id)),
      );
    }
    const limit = Number(url.searchParams.get("limit") ?? Infinity);
    found = found.slice(0, Math.min(limit, maxRows));
    const accept = req.headers.get("accept") ?? "";
    if (accept.includes("vnd.pgrst.object")) {
      return found.length === 1
        ? json(found[0])
        : json({ code: "PGRST116", message: "0 rows" }, 406);
    }
    const counted =
      (req.headers.get("prefer") ?? "").includes("count=exact") &&
      fixture.sendsCount !== false;
    return json(
      found,
      200,
      counted
        ? {
            "content-range": found.length
              ? `0-${found.length - 1}/${total}`
              : `*/${total}`,
          }
        : {},
    );
  };
  try {
    const result = await saveTransactionsBatchInternal(
      new Request(`http://${HOST}/save-transactions-batch`, {
        method: "POST",
        headers: { Authorization: "Bearer user-token" },
      }),
      {
        userId: USER,
        debugTraceId: trace,
        manualImportMode: true,
        skipSemanticDuplicates: options.skipSemanticDuplicates ?? true,
        // deno-lint-ignore no-explicit-any
        transactions: rows as any,
      },
    );
    const verdicts = new Map(
      result.results.map((r) => [
        r.index,
        r.duplicate === true ? r.duplicateKind : r.success,
      ]),
    );
    return { ...run, result, verdicts };
  } finally {
    globalThis.fetch = originalFetch;
    for (const [key, value] of previous) {
      if (value === undefined) Deno.env.delete(key);
      else Deno.env.set(key, value);
    }
  }
}

const test = (name: string, fn: () => Promise<void> | void) =>
  Deno.test({ name, fn, sanitizeOps: false, sanitizeResources: false });

const KEY_COLUMNS = [
  "user_id",
  "household_id",
  "account_id",
  "type",
  "date",
  "amount_cents",
  "currency",
  "category",
  "raw_text",
];
const keyColumns = (record: Row) =>
  Object.fromEntries([
    ...KEY_COLUMNS.map((column) => [column, record[column]]),
    // Asked with the key: a stored recurring template is no stored copy.
    ["is_recurring", record.is_recurring === true],
  ]);

test("a full multilingual import chunk checks stored duplicates within the gateway's URL limit", async () => {
  const repeated = row(STATEMENT_LINES[0][1]);
  const rows = [
    ...Array.from({ length: 247 }, (_, index) => {
      const [currency, line] = STATEMENT_LINES[index % STATEMENT_LINES.length];
      return row(`${line} №${index}`, 10 + index, currency);
    }),
    // The same purchase three times; one of them is stored already.
    ...Array.from({ length: 3 }, () => repeated),
  ];
  const run = await importChunk(rows, {
    storedCopies: [[repeated, 1]],
    storedRequestIndexes: [100],
  });

  assertEquals(run.rejectedReads, 0);
  // The request-key budget is measured on the whole URL postgrest-js sends,
  // select, filters and paging included, and the reads are filled up to it.
  const lookups = run.urls.filter((url) => url.includes("=in."));
  const longest = Math.max(...lookups.map((url) => url.length));
  assert(longest <= IMPORT_KEY_LOOKUP_MAX_URL_CHARS, `${longest}`);
  // Every request key was checked, each once.
  assertEquals(run.queriedRequestKeys.length, 250);
  assertEquals(new Set(run.queriedRequestKeys).size, 250);
  // Semantic keys are asked of the database once, in the request body.
  assertEquals(run.semanticCalls.length, 1);
  assertEquals(run.semanticCalls[0].length, 250);
  assert(
    run.urls.every(
      (url) => !new URL(url).searchParams.has("import_semantic_key"),
    ),
  );

  // The stored row of the earlier attempt is its replay.
  assertEquals(run.verdicts.get(100), "request");
  // One identical row per stored occurrence is skipped; the others import.
  assertEquals(
    [247, 248, 249].map((index) => run.verdicts.get(index)),
    ["semantic", true, true],
  );
  assertEquals(run.result.summary.total, 250);
  assertEquals(run.inserts.length, 248);
});

test("a re-import of rows with combining marks or long text skips each stored row once", async () => {
  const rows = MARKED_LINES.map(([currency, line], index) =>
    row(line, 20 + index, currency),
  );
  const store: Row[] = [];
  const first = await importChunk(rows, { store }, { trace: "import-1:0-7" });
  assertEquals(
    rows.map((_, index) => first.verdicts.get(index)),
    rows.map(() => true),
  );

  // The same file again: every row is a stored duplicate.
  const again = await importChunk(rows, { store }, { trace: "import-2:0-7" });
  assertEquals(
    rows.map((_, index) => again.verdicts.get(index)),
    rows.map(() => "semantic" as const),
  );
  assertEquals(again.inserts.length, 0);

  // A file with one more copy of each: only the extra copies are new.
  const doubled = await importChunk(
    [...rows, ...rows],
    { store },
    {
      trace: "import-3:0-14",
    },
  );
  assertEquals(
    [...rows, ...rows].map((_, index) => doubled.verdicts.get(index)),
    [...rows.map(() => "semantic" as const), ...rows.map(() => true)],
  );
  assertEquals(store.length, rows.length * 2);
});

test("the semantic key is asked for the values each row is stored with", async () => {
  const rows = MARKED_LINES.map(([currency, line], index) =>
    row(line, 20 + index, currency),
  );
  const run = await importChunk(rows, {});
  assertEquals(run.semanticCalls.length, 1);
  // Rows are inserted concurrently; the asked rows keep the request order.
  const byText = (a: Row, b: Row) =>
    String(a.raw_text).localeCompare(String(b.raw_text));
  assertEquals(
    run.semanticCalls[0].map((asked) => asked.raw_text),
    rows.map((imported) => imported.description),
  );
  assertEquals(
    [...run.semanticCalls[0]].sort(byText),
    run.inserts.map(keyColumns).sort(byText),
  );
});

// A resend while the first attempt still runs: the first attempt stores row 1
// after the stored-duplicate count was read and before the request-key read.
// Row 1 is answered as its replay; it never counted as a stored duplicate, so
// nothing may be taken off the count of the purchase stored before.
test("a row the first attempt stores between the duplicate count and the replay read is not imported twice", async () => {
  const purchase = row("Сільпо");
  const rows = [purchase, purchase];
  const store: Row[] = [];
  const run = await importChunk(rows, {
    store,
    storedCopies: [[purchase, 1]],
    afterSemanticAnswer: (save) =>
      save({
        ...storedForm(rows[1]),
        id: uuid("eeeeeeee", 1),
        import_request_key: `${TRACE}:1`,
      }),
  });
  assertEquals(
    [0, 1].map((index) => run.verdicts.get(index)),
    ["semantic", "request"],
  );
  assertEquals(run.inserts.length, 0);
  // The purchase stored before, and the file's second copy.
  assertEquals(store.length, 2);
  assertEquals(run.semanticArgs[0].p_user_id, USER);
  assertEquals(run.semanticArgs[0].p_request_keys, [
    `${TRACE}:0`,
    `${TRACE}:1`,
  ]);
});

test("a row stored by an earlier attempt and then deleted by the user is not imported again", async () => {
  const purchase = row("Сільпо");
  const rows = [purchase, purchase];
  const deleted = {
    ...storedForm(rows[1]),
    id: uuid("eeeeeeee", 1),
    import_request_key: `${TRACE}:1`,
    import_semantic_key: databaseKey(storedForm(rows[1])),
    deleted_at: "2026-12-21T10:00:00.000Z",
  };
  const run = await importChunk(rows, {
    store: [deleted],
    storedCopies: [[purchase, 1]],
  });
  // Row 0 is the copy stored before; row 1 keeps its request key: it is
  // answered as already saved, never stored again.
  assertEquals(run.verdicts.get(0), "semantic");
  assertEquals(run.verdicts.get(1), "request");
  assertEquals(run.inserts.length, 0);
});

test("a row stored by an earlier attempt and then given another category is its replay and leaves the count alone", async () => {
  const purchase = row("Сільпо");
  const rows = [purchase, purchase];
  const run = await importChunk(rows, {
    storedCopies: [[purchase, 1]],
    afterSemanticAnswer: (save) =>
      save({
        ...storedForm(rows[1]),
        category: "groceries",
        id: uuid("eeeeeeee", 1),
        import_request_key: `${TRACE}:1`,
      }),
  });
  assertEquals(
    [0, 1].map((index) => run.verdicts.get(index)),
    ["semantic", "request"],
  );
  assertEquals(run.inserts.length, 0);
});

// Internal callers (email import) are not held to the HTTP endpoint's 500
// rows; the database answers at most 500 rows per call.
test("more rows than one semantic key call takes are asked in parts, with every request key", async () => {
  const purchase = row("Сільпо");
  const rows = [
    purchase,
    ...Array.from({ length: 618 }, (_, index) =>
      row(`Нова Пошта №${index}`, 10 + index),
    ),
    purchase,
  ];
  const run = await importChunk(
    rows,
    {
      storedCopies: [[purchase, 1]],
      semanticAnswer: (asked) =>
        asked.length > 500
          ? Response.json(
              { code: "22023", message: "at most 500 rows" },
              { status: 400 },
            )
          : undefined,
    },
    { trace: "import-1:0-620" },
  );
  assertEquals(
    run.semanticCalls.map((asked) => asked.length),
    [500, 120],
  );
  for (const args of run.semanticArgs) {
    assertEquals((args.p_request_keys as string[]).length, 620);
  }
  // One copy matches the stored purchase; the other is new.
  assertEquals(run.verdicts.get(0), "semantic");
  assertEquals(run.verdicts.get(619), true);
  assertEquals(run.inserts.length, 619);
});

test("without the duplicate skip, no semantic key is read", async () => {
  const rows = MARKED_LINES.map(([currency, line], index) =>
    row(line, 20 + index, currency),
  );
  const run = await importChunk(
    rows,
    {
      storedCopies: rows.map((copied) => [copied, 1] as [Row, number]),
    },
    { skipSemanticDuplicates: false },
  );
  assertEquals(run.semanticCalls.length, 0);
  assertEquals(run.inserts.length, rows.length);
});

for (const [label, answer] of [
  [
    "an error",
    () =>
      new Response(JSON.stringify({ code: "PGRST202", message: "missing" }), {
        status: 404,
        headers: { "content-type": "application/json" },
      }),
  ],
  [
    "an incomplete answer",
    (rows: Row[]) =>
      Response.json(
        rows.slice(1).map((input, position) => ({
          ordinal: position + 2,
          semantic_key: databaseKey(input),
          stored_occurrences: 0,
        })),
      ),
  ],
] as Array<[string, (rows: Row[]) => Response]>) {
  test(`a semantic key check answered with ${label} fails the request before any row is saved`, async () => {
    const error = await assertRejects(() =>
      importChunk([row("Сільпо"), row("आड़ंग")], { semanticAnswer: answer }),
    );
    assertEquals((error as { status?: number }).status, 503);
    assertEquals((error as Error).message, "Could not check import duplicates");
  });
}

test("a semantic key answer is accepted only when it has one valid entry per row", async () => {
  const rows = [storedForm(row("a")), storedForm(row("b"))];
  const scope = { userId: USER, requestKeys: [`${TRACE}:0`] };
  const client = (data: unknown) => ({
    rpc: () => Promise.resolve({ data, error: null }),
  });
  const entry = (ordinal: number, stored: unknown = 0, key: unknown = "k") => ({
    ordinal,
    semantic_key: key,
    stored_occurrences: stored,
  });
  // deno-lint-ignore no-explicit-any
  const read = (data: unknown) =>
    readStoredSemanticKeys(client(data), rows as any, scope);

  assertEquals(await read([entry(2, 3, "b"), entry(1, "1", "a")]), {
    data: [
      { key: "a", stored: 1 },
      { key: "b", stored: 3 },
    ],
    error: null,
  });
  for (const malformed of [
    null,
    [entry(1)],
    [entry(1), entry(1)],
    [entry(1), entry(3)],
    [entry(1), entry(2, -1)],
    [entry(1), entry(2, 1.5)],
    [entry(1), entry(2, 0, "")],
    [entry(1), entry(2), entry(2)],
  ]) {
    const answer = await read(malformed);
    assert(answer.error, JSON.stringify(malformed));
    assertEquals(answer.data, []);
  }
  const thrown = await readStoredSemanticKeys(
    { rpc: () => Promise.reject(new Error("network")) },
    // deno-lint-ignore no-explicit-any
    rows as any,
    scope,
  );
  assert(thrown.error);
});

for (const [label, fixture] of [
  ["max_rows 1000", { maxRows: 1000 }],
  ["max_rows below the page size", { maxRows: 100 }],
  ["no count in the reply", { maxRows: 100, sendsCount: false }],
] as Array<[string, Fixture]>) {
  test(`stored request rows beyond one page are all replays (${label})`, async () => {
    // An earlier attempt stored 240 of 250 rows: more than one capped read.
    const rows = Array.from({ length: 250 }, (_, index) =>
      row(`Сільпо №${index}`, 10 + index),
    );
    const run = await importChunk(rows, {
      ...fixture,
      storedRequestIndexes: Array.from({ length: 240 }, (_, index) => index),
    });
    assertEquals(
      rows.map((_, index) => run.verdicts.get(index)),
      rows.map((_, index) => (index < 240 ? "request" : true)),
    );
    assertEquals(run.inserts.length, 10);
  });
}

test("a failed replay read with duplicates skipped fails the request before any row is saved", async () => {
  // An earlier attempt stored row 1 of two identical rows. Without the
  // replay, row 1 would count as a stored duplicate of row 0 and row 0
  // would be skipped unsaved.
  const rows = [row("Сільпо"), row("Сільпо")];
  const error = await assertRejects(() =>
    importChunk(rows, {
      storedRequestIndexes: [1],
      failRequestKeyReads: true,
    }),
  );
  assertEquals((error as { status?: number }).status, 503);
  assertEquals((error as Error).message, "Could not check import duplicates");

  // Read normally, the resend saves row 0 and answers row 1 as its replay.
  const resent = await importChunk(rows, { storedRequestIndexes: [1] });
  assertEquals(
    [0, 1].map((index) => resent.verdicts.get(index)),
    [true, "request"],
  );
  assertEquals(resent.inserts.length, 1);
});

test("a failed replay read with duplicates kept relies on the unique request key", async () => {
  const run = await importChunk(
    [row("Сільпо"), row("Сільпо")],
    { storedRequestIndexes: [1], failRequestKeyReads: true },
    { skipSemanticDuplicates: false },
  );
  // The second insert meets the unique (user_id, import_request_key) index
  // and answers as the replay: nothing is stored twice.
  assertEquals(
    [0, 1].map((index) => run.verdicts.get(index)),
    [true, "request"],
  );
  assertEquals(run.inserts.length, 1);
});

test("import keys are split by encoded size, keep order, and drop repeats", () => {
  const cjk = "漢".repeat(80);
  const keys = [
    `${TRACE}:0`,
    `desktop:${cjk}`,
    `${TRACE}:0`,
    ...STATEMENT_LINES.map(([, line], index) => `mobile:${line}:${index}`),
    // A request key as clients send it, and a value postgrest-js quotes.
    `${TRACE}:7`,
    "desktop:a,b(c)",
  ];
  for (const maxChars of [5000, 2000, 1]) {
    const chunks = chunkImportKeysForInFilter(keys, maxChars);
    assertEquals(chunks.flat(), [...new Set(keys)]);
    for (const chunk of chunks) {
      // The values exactly as postgrest-js writes them into the URL.
      const values = chunk
        .map((key) =>
          key.includes(",") || key.includes("(") || key.includes(")")
            ? `"${key}"`
            : key,
        )
        .join(",");
      const encoded =
        new URLSearchParams([["v", values]]).toString().length - 2;
      assert(chunk.length === 1 || encoded <= maxChars);
    }
  }
  assertEquals(chunkImportKeysForInFilter([], 5000), []);
});
