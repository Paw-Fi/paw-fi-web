// expense_import_semantic_key_occurrences answers, for rows about to be
// inserted, the import semantic key the expenses trigger will store and how
// many non-deleted expenses carry it. The trigger, its key functions and the
// RPC run as the baseline and the migration define them.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { migrationFixtureURL } from "../supabase/tests/migration-fixture.mjs";

const read = (file) => readFile(migrationFixtureURL(file), "utf8");
const baseline = await read("20261205000000_production_schema_baseline.sql");
const migration = await read(
  "20261222130000_import_semantic_keys_from_database.sql",
);

// 20261222170000 redefines the function (recurring templates).
const series = await read("20261222170000_import_recurring_series.sql");
const from = series.indexOf(
  "create or replace function public.expense_import_semantic_key_occurrences(",
);
assert(from >= 0);
const redefinition = process.env.WITHOUT_TEMPLATE_RULE
  ? ""
  : series.slice(from, series.indexOf("$$;", from) + 3);

const owner = "20000000-0000-4000-8000-000000000001";
const other = "20000000-0000-4000-8000-000000000002";
const space = "20000000-0000-4000-8000-000000000003";
const wallet = "20000000-0000-4000-8000-000000000004";

// A baseline statement, from its first line to the end of its definition.
function statement(start, end) {
  const from = baseline.indexOf(start);
  assert(from >= 0, start);
  const to = baseline.indexOf(end, from);
  assert(to > from, end);
  return baseline.slice(from, to + end.length);
}

async function database(t) {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`
    create role anon;
    create role authenticated;
    create role service_role;
    alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;
    create table public.expenses (
      id uuid primary key default gen_random_uuid(),
      user_id uuid, household_id uuid, account_id uuid,
      type text not null default 'expense', date date not null,
      amount_cents bigint not null, currency text, category text, raw_text text,
      import_request_key text, import_semantic_key text, deleted_at timestamptz,
      is_recurring boolean
    );
    grant select on public.expenses to service_role;
    ${statement("CREATE FUNCTION public.normalize_import_dedupe_text(", "$$;")}
    ${statement("CREATE FUNCTION public.build_expense_import_semantic_key(", "$$;")}
    ${statement("CREATE FUNCTION public.set_expense_import_semantic_key(", "$$;")}
    ${statement("CREATE TRIGGER trg_set_expense_import_semantic_key ", ";")}
  `);
  await db.exec(migration);
  await db.exec(redefinition);
  return db;
}

// Statement lines in many scripts: combining marks (Devanagari, Bengali,
// Thai, Arabic harakat, Hebrew niqqud, decomposed Vietnamese), CJK, and text
// longer than the key keeps.
const rows = [
  ["INR", "बिग बाज़ार – किराना, दूध और सब्ज़ी"],
  ["BDT", "আড়ং, ধানমন্ডি — পাঞ্জাবি"],
  ["THB", "ร้านกาแฟอเมซอน สาขาสยามพารากอน"],
  ["EGP", "مَطْعَمُ الْفَوَّالِ — فُولٌ وَطَعْمِيَّةٌ"],
  ["ILS", "סוּפֶּר שׁוּפֶּרְסַל, תֵּל אָבִיב"],
  ["VND", "Cà phê sữa đá, Phở bò tái".normalize("NFD")],
  ["JPY", "セブン-イレブン 渋谷道玄坂店 カード払い（交通系）"],
  [
    "UAH",
    "Оплата комунальних послуг за грудень: електроенергія, газопостачання, водопостачання, вивезення сміття — особовий рахунок 0012345678",
  ],
].map(([currency, raw_text], index) => ({
  user_id: owner,
  household_id: index % 2 ? space : null,
  account_id: index % 3 ? null : wallet,
  type: index === 2 ? "income" : "expense",
  date: "2026-12-20",
  amount_cents: 1000 + index,
  currency,
  category: index === 6 ? "Groceries & Household" : "uncategorized",
  raw_text,
}));

const insert = (db, row, extra = "") =>
  db.query(
    `insert into public.expenses (user_id, household_id, account_id, type, date, amount_cents, currency, category, raw_text, import_request_key${extra ? ", deleted_at" : ""})
     select user_id, household_id, account_id, type, date, amount_cents, currency, category, raw_text, import_request_key${extra ? ", now()" : ""}
     from jsonb_populate_record(null::public.expenses, $1::jsonb)`,
    [JSON.stringify(row)],
  );

async function occurrences(
  db,
  input,
  role = "service_role",
  { user = owner, requestKeys = [] } = {},
) {
  return db.transaction(async (tx) => {
    await tx.query(`set local role ${role}`);
    const { rows: answer } = await tx.query(
      "select * from public.expense_import_semantic_key_occurrences($1::jsonb, $2::uuid, $3::text[])",
      [JSON.stringify(input), user, requestKeys],
    );
    return answer.map((row) => ({
      ...row,
      stored_occurrences: Number(row.stored_occurrences),
    }));
  });
}

test("each row gets the key the trigger stores and the count of stored rows with it", async (t) => {
  const db = await database(t);
  // Stored before: one copy of every row, a second copy of the first, a
  // deleted copy of the second, and another person's copy of the third.
  for (const row of rows) await insert(db, row);
  await insert(db, rows[0]);
  await insert(db, rows[1], "deleted");
  await insert(db, { ...rows[2], user_id: other });

  // The file has every row, then the first again.
  const answer = await occurrences(db, [...rows, rows[0]]);
  const stored = (
    await db.query(
      "select raw_text, import_semantic_key from public.expenses where user_id = $1 and deleted_at is null",
      [owner],
    )
  ).rows;
  assert.deepEqual(
    answer.map((row) => row.ordinal),
    [...rows, rows[0]].map((_, index) => index + 1),
  );
  [...rows, rows[0]].forEach((row, index) => {
    assert.equal(
      answer[index].semantic_key,
      stored.find((s) => s.raw_text === row.raw_text).import_semantic_key,
      row.raw_text,
    );
  });
  assert.deepEqual(
    answer.map((row) => row.stored_occurrences),
    [2, 1, 1, 1, 1, 1, 1, 1, 2],
  );
  // A row nobody stored, with no Space and no wallet, is new.
  const fresh = {
    ...rows[3],
    household_id: null,
    account_id: null,
    amount_cents: 77,
  };
  const [freshAnswer] = await occurrences(db, [fresh]);
  assert.equal(freshAnswer.stored_occurrences, 0);
  await insert(db, fresh);
  assert.equal(
    freshAnswer.semantic_key,
    (
      await db.query(
        "select import_semantic_key from public.expenses where amount_cents = 77",
      )
    ).rows[0].import_semantic_key,
  );
  assert.deepEqual(await occurrences(db, []), []);
});

test("only the service role may ask, with at most 500 rows in an array", async (t) => {
  const db = await database(t);
  for (const role of ["anon", "authenticated"]) {
    await assert.rejects(occurrences(db, [rows[0]], role), /permission denied/);
  }
  await assert.rejects(
    occurrences(
      db,
      Array.from({ length: 501 }, () => rows[0]),
    ),
    /at most 500 rows/,
  );
  assert.equal(
    (
      await occurrences(
        db,
        Array.from({ length: 500 }, () => rows[0]),
      )
    ).length,
    500,
  );
  await assert.rejects(occurrences(db, { rows }), /rows must be an array/);
  await assert.rejects(
    occurrences(db, [rows[0], "row"]),
    /each row must be an object/,
  );
});

// Rows this request stored (a resend after a lost reply, or an earlier
// attempt still running) are its replays, never stored duplicates of it: the
// count leaves out the caller's rows under the request keys it passes.
test("rows stored under this request's keys are not counted as stored duplicates", async (t) => {
  const db = await database(t);
  const purchase = rows[0];
  const own = ["import-1:0-3:1", "import-1:0-3:2"];
  // Stored before: one copy from another import, one without a request key.
  await insert(db, { ...purchase, import_request_key: "import-0:0-1:0" });
  await insert(db, purchase);
  // Stored by this request's earlier attempt: rows 1 and 2, then row 2 was
  // deleted by the user; and row 0's request key under another user's id.
  await insert(db, { ...purchase, import_request_key: own[0] });
  await insert(db, { ...purchase, import_request_key: own[1] }, "deleted");
  await insert(db, {
    ...purchase,
    user_id: other,
    import_request_key: "import-1:0-3:0",
  });

  const counted = async (requestKeys) =>
    (await occurrences(db, [purchase], "service_role", { requestKeys }))[0]
      .stored_occurrences;
  // Without this request's keys every live copy of the purchase counts.
  assert.equal(await counted([]), 3);
  assert.equal(await counted(null), 3);
  // This request's live row is left out; the deleted one never counted.
  assert.equal(await counted(["import-1:0-3:0", ...own]), 2);
  // A null among the keys leaves nothing else out.
  assert.equal(await counted([null, ...own]), 2);
  // Another user's row under the same request key is not this request's: it
  // still counts.
  assert.equal(
    (
      await occurrences(db, [{ ...purchase, user_id: other }], "service_role", {
        requestKeys: ["import-1:0-3:0"],
      })
    )[0].stored_occurrences,
    1,
  );
  await assert.rejects(
    occurrences(db, [purchase], "service_role", { user: null }),
    /user is required/,
  );
});

// A recurring template is a schedule: it carries its first payment's key, but
// no payment is stored until one is confirmed or imported.
test("a recurring template is no stored copy of an ordinary row, only of a template row", async (t) => {
  const db = await database(t);
  const purchase = rows[0];
  await insert(db, purchase);
  await db.exec("update public.expenses set is_recurring = true");
  const counts = async (...input) =>
    (await occurrences(db, input)).map((row) => row.stored_occurrences);
  const ordinary = { ...purchase, is_recurring: false };
  const template = { ...purchase, is_recurring: true };
  assert.deepEqual(await counts(ordinary, template, purchase), [0, 1, 1]);
  // A real stored copy still counts for every row.
  await insert(db, purchase);
  assert.deepEqual(await counts(ordinary, template, purchase), [1, 2, 2]);
});
