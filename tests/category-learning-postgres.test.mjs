import { migrationFixtureURL } from "../supabase/tests/migration-fixture.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { normalizePreferenceMatchKey as key } from "../supabase/functions/shared/category-colors.ts";

const owner = "00000000-0000-0000-0000-0000000000a1";
const member = "00000000-0000-0000-0000-0000000000a2";
const stranger = "00000000-0000-0000-0000-0000000000a3";
const household = "00000000-0000-0000-0000-0000000000b1";
const otherHousehold = "00000000-0000-0000-0000-0000000000b2";
const merchantId = "00000000-0000-0000-0000-0000000000d1";
const otherMerchantId = "00000000-0000-0000-0000-0000000000d2";
const existingRule = "00000000-0000-0000-0000-0000000000e1";

const migration = (name) =>
  readFile(migrationFixtureURL(name), "utf8");
const learningMigration = "20261209130000_category_learning.sql";

/** The rollback statements a migration documents in its header comment. */
function rollbackStatements(sql) {
  const lines = sql.split("\n");
  const header = lines.slice(0, lines.findIndex((line) => !line.startsWith("--")));
  return header
    .filter((line) => line.startsWith("--   "))
    .map((line) => line.slice(5))
    .join("\n");
}

/** A database shaped like production where these functions touch it. */
async function database() {
  const db = new PGlite();
  await db.exec(`
    create role anon; create role authenticated; create role service_role bypassrls;
    create schema auth;
    create table auth.users (id uuid primary key);
    create function auth.uid() returns uuid language sql stable as $$
      select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
    create function auth.role() returns text language sql stable as $$
      select nullif(current_setting('request.jwt.claim.role', true), '') $$;
    create function public.update_updated_at_column() returns trigger language plpgsql as $$
      begin new.updated_at = now(); return new; end $$;
    create type public.transaction_type as enum ('expense', 'income');
    create table public.households (id uuid primary key);
    create table public.household_members (household_id uuid, user_id uuid);
    create table public.expenses (
      id uuid primary key, user_id uuid,
      household_id uuid references public.households(id) on delete set null,
      category text, type public.transaction_type not null default 'expense',
      merchant_id uuid, merchant text, raw_text text,
      amount_cents bigint not null default 0, currency text default 'USD',
      date date not null default current_date, deleted_at timestamptz
    );
    insert into auth.users values ('${owner}'), ('${member}'), ('${stranger}');
    insert into public.households values ('${household}'), ('${otherHousehold}');
    insert into public.household_members values
      ('${household}', '${owner}'), ('${household}', '${member}'), ('${otherHousehold}', '${owner}');
  `);
  await db.exec(await migration("20260302_user_category_remaps.sql"));
  await db.exec(`
    insert into public.user_category_remaps (id, user_id, transaction_type, from_category_name, to_category_name)
    values ('${existingRule}', '${owner}', 'expense', 'shopping', 'groceries');
  `);
  await db.exec(await migration("20261209120000_user_category_choices.sql"));
  await db.exec(await migration(learningMigration));
  // Supabase gives the API roles schema access; table rights come from migrations.
  await db.exec(`
    grant usage on schema public, auth to anon, authenticated, service_role;
    grant select on public.expenses, public.household_members to service_role;
  `);
  return db;
}

async function withDatabase(run) {
  const db = await database();
  try {
    await run(db);
  } finally {
    await db.close();
  }
}

let sequence = 0;
const nextId = (group) =>
  `00000000-0000-0000-${group}-${String(++sequence).padStart(12, "0")}`;

async function expense(db, fields = {}) {
  const id = fields.id ?? nextId("00c0");
  await db.query(
    `insert into public.expenses
       (id, user_id, household_id, category, type, merchant_id, merchant, raw_text,
        amount_cents, currency, date, deleted_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
    [
      id,
      fields.user ?? owner,
      fields.household ?? null,
      "category" in fields ? fields.category : "groceries",
      fields.type ?? "expense",
      fields.merchantId ?? null,
      fields.merchant ?? null,
      fields.description ?? null,
      fields.amount ?? 1200,
      fields.currency ?? "JPY",
      fields.date ?? "2026-11-01",
      fields.deleted ? "2026-11-02T00:00:00Z" : null,
    ],
  );
  return id;
}

/** Calls the function the way the edge function does: keys come from the row. */
async function setPreference(db, user, expenseId, category, keys = {}) {
  const row = (
    await db.query("select merchant, raw_text from public.expenses where id = $1", [expenseId])
  ).rows[0];
  const { rows } = await db.query(
    "select * from public.set_user_classification_preference($1, $2, $3, $4, $5)",
    [
      user,
      expenseId,
      category,
      "merchantKey" in keys ? keys.merchantKey : key(row?.merchant),
      "descriptionKey" in keys ? keys.descriptionKey : key(row?.raw_text),
    ],
  );
  return rows[0]?.id ? rows[0] : null;
}

const preferences = async (db) =>
  (
    await db.query(
      "select * from public.user_classification_preferences order by created_at, id",
    )
  ).rows;

/** A recorded choice together with the transaction it was made on. */
async function choice(db, fields = {}) {
  const user = fields.user ?? owner;
  const expenseId = await expense(db, { ...fields, user: fields.expenseUser ?? user });
  await db.query(
    `insert into public.user_category_choices
       (user_id, expense_id, household_id, transaction_type, category_name, merchant_id,
        merchant_key, description_key, source, chosen_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, 'correction', $9)`,
    [
      user,
      expenseId,
      fields.household ?? null,
      fields.type ?? "expense",
      "category" in fields ? fields.category : "groceries",
      fields.merchantId ?? null,
      key(fields.merchant),
      key(fields.description),
      fields.chosenAt ?? "2026-11-01T00:00:00Z",
    ],
  );
  return expenseId;
}

async function match(db, query = {}) {
  const { rows } = await db.query(
    `select category_name, signal, merchant, raw_text, amount_cents::text as amount_cents,
       currency, date::text as date, chosen_at
     from public.match_user_category_choices($1, $2, $3, $4, $5, $6, $7)`,
    [
      "user" in query ? query.user : owner,
      query.household ?? null,
      query.type ?? "expense",
      query.merchantId ?? null,
      key(query.merchant),
      key(query.description),
      "limit" in query ? query.limit : 6,
    ],
  );
  return rows;
}
const matched = async (db, query) =>
  (await match(db, query)).map((row) => `${row.signal}:${row.category_name}`);

async function asClient(db, role, userId, run) {
  await db.exec(`set role ${role}`);
  await db.query("select set_config('request.jwt.claim.sub', $1, false)", [userId ?? ""]);
  try {
    return await run();
  } finally {
    await db.exec("reset role");
    await db.query("select set_config('request.jwt.claim.sub', '', false)");
  }
}

test("a preference is anchored on the merchant and scoped from the transaction row", () =>
  withDatabase(async (db) => {
    const id = await expense(db, {
      merchant: "  佐藤商店　本店 ",
      description: "牛乳と卵",
      merchantId,
    });
    const saved = await setPreference(db, owner, id, " Groceries ");
    assert.equal(saved.user_id, owner);
    assert.equal(saved.household_id, null);
    assert.equal(saved.transaction_type, "expense");
    assert.equal(saved.anchor_kind, "merchant");
    assert.equal(saved.anchor_key, "佐藤商店 本店");
    assert.equal(saved.merchant_id, merchantId);
    assert.equal(saved.label, "佐藤商店　本店");
    assert.equal(saved.category_name, "groceries");
    assert.deepEqual(await preferences(db), [saved]);

    // A household member's preference on another member's income is theirs,
    // in that household, with the type read from the row.
    const shared = await expense(db, {
      household,
      type: "income",
      category: "salary",
      merchant: "Acme GmbH",
    });
    const theirs = await setPreference(db, member, shared, "salary");
    assert.deepEqual(
      [theirs.user_id, theirs.household_id, theirs.transaction_type, theirs.anchor_key],
      [member, household, "income", "acme gmbh"],
    );
  }));

test("without usable merchant text the description is the anchor", () =>
  withDatabase(async (db) => {
    const cases = [
      // [merchant, description, expected anchor kind, expected key, expected label]
      [null, "Juweria Ayesha – UPI Ref 484837320590", "description", "juweria ayesha upi ref 484837320590", "Juweria Ayesha – UPI Ref 484837320590"],
      ["   ", "مشتريات كارفور", "description", "مشتريات كارفور", "مشتريات كارفور"],
      // A merchant that normalises to nothing cannot be an anchor.
      ["***", "दूध और ब्रेड", "description", key("दूध और ब्रेड"), "दूध और ब्रेड"],
    ];
    for (const [merchant, description, kind, anchorKey, label] of cases) {
      const id = await expense(db, { merchant, description });
      const saved = await setPreference(db, owner, id, "groceries");
      assert.deepEqual(
        [saved.anchor_kind, saved.anchor_key, saved.label, saved.merchant_id],
        [kind, anchorKey, label, null],
        description,
      );
    }

    // A long description is shown shortened; the key keeps its own bound.
    const long = await expense(db, { description: "字".repeat(300) });
    const saved = await setPreference(db, owner, long, "groceries");
    assert.equal(saved.label, "字".repeat(96));
    assert.equal(saved.anchor_key, "字".repeat(80));
  }));

test("nothing to anchor on means no preference", () =>
  withDatabase(async (db) => {
    const empty = await expense(db, { merchant: null, description: " " });
    assert.equal(await setPreference(db, owner, empty, "groceries"), null);
    const symbols = await expense(db, { merchant: "!!!", description: "???" });
    assert.equal(await setPreference(db, owner, symbols, "groceries"), null);
    // Keys without the text they were derived from are not an anchor either.
    assert.equal(
      await setPreference(db, owner, empty, "groceries", {
        merchantKey: "injected",
        descriptionKey: "injected",
      }),
      null,
    );
    assert.deepEqual(await preferences(db), []);
  }));

test("setting the same anchor again replaces its category, also under concurrency", () =>
  withDatabase(async (db) => {
    for (const space of [null, household]) {
      const first = await expense(db, { household: space, merchant: "Blue Bottle", merchantId });
      const second = await expense(db, {
        household: space,
        merchant: "BLUE  bottle!",
        category: "coffee",
        merchantId: otherMerchantId,
      });
      const created = await setPreference(db, owner, first, "groceries");
      const results = await Promise.all([
        setPreference(db, owner, second, "coffee"),
        setPreference(db, owner, second, "coffee"),
        setPreference(db, owner, second, "coffee"),
      ]);
      const stored = (await preferences(db)).filter(
        (row) => row.household_id === space,
      );
      assert.equal(stored.length, 1);
      assert.equal(stored[0].id, created.id);
      assert.equal(stored[0].category_name, "coffee");
      assert.equal(stored[0].label, "BLUE  bottle!");
      assert.equal(stored[0].merchant_id, otherMerchantId);
      assert.ok(stored[0].updated_at >= created.updated_at);
      assert.deepEqual(results.map((row) => row.id), [created.id, created.id, created.id]);
    }
    assert.equal((await preferences(db)).length, 2);
  }));

test("no preference for an unauthorised actor, a deleted or missing transaction", () =>
  withDatabase(async (db) => {
    const personal = await expense(db, { merchant: "Blue Bottle" });
    const shared = await expense(db, { household, merchant: "Blue Bottle" });
    const deleted = await expense(db, { merchant: "Blue Bottle", deleted: true });
    assert.equal(await setPreference(db, stranger, personal, "groceries"), null);
    assert.equal(await setPreference(db, stranger, shared, "groceries"), null);
    assert.equal(await setPreference(db, member, personal, "groceries"), null);
    assert.equal(await setPreference(db, owner, deleted, "groceries"), null);
    assert.equal(await setPreference(db, null, personal, "groceries"), null);
    assert.equal(
      await setPreference(db, owner, "00000000-0000-0000-0000-0000000000ff", "groceries", {
        merchantKey: "blue bottle",
        descriptionKey: null,
      }),
      null,
    );
    assert.deepEqual(await preferences(db), []);
  }));

test("a category the transaction no longer holds is not remembered", () =>
  withDatabase(async (db) => {
    const id = await expense(db, { household, merchant: "Blue Bottle", category: "coffee" });
    // The owner asked to remember "groceries", but the member's edit landed last.
    assert.equal(await setPreference(db, owner, id, "groceries"), null);
    const uncategorised = await expense(db, { merchant: "Blue Bottle", category: null });
    assert.equal(await setPreference(db, owner, uncategorised, "groceries"), null);
    assert.deepEqual(await preferences(db), []);
    assert.equal((await setPreference(db, member, id, "Coffee")).category_name, "coffee");
  }));

test("preferences never cross spaces, users or transaction types", () =>
  withDatabase(async (db) => {
    const fields = { merchant: "Blue Bottle" };
    const personal = await expense(db, fields);
    const shared = await expense(db, { ...fields, household, category: "coffee" });
    const other = await expense(db, { ...fields, household: otherHousehold, category: "dining" });
    const income = await expense(db, { ...fields, type: "income", category: "refunds" });
    await setPreference(db, owner, personal, "groceries");
    await setPreference(db, owner, shared, "coffee");
    await setPreference(db, owner, other, "dining");
    await setPreference(db, owner, income, "refunds");
    await setPreference(db, member, shared, "coffee");

    // Rows written in one statement share created_at, so their order falls
    // back to random ids; compare the set of preferences, not their order.
    const snapshot = async () =>
      (await preferences(db)).map((row) =>
        [row.user_id, row.household_id, row.transaction_type, row.category_name].join("|"),
      ).sort();
    assert.deepEqual(await snapshot(), [...[
      `${owner}||expense|groceries`,
      `${owner}|${household}|expense|coffee`,
      `${owner}|${otherHousehold}|expense|dining`,
      `${owner}||income|refunds`,
      `${member}|${household}|expense|coffee`,
    ]].sort());

    // Replacing the anchor in one space, as one user, changes that row only.
    await db.query("update public.expenses set category = 'snacks' where id = $1", [shared]);
    await setPreference(db, member, shared, "snacks");
    assert.deepEqual(await snapshot(), [...[
      `${owner}||expense|groceries`,
      `${owner}|${household}|expense|coffee`,
      `${owner}|${otherHousehold}|expense|dining`,
      `${owner}||income|refunds`,
      `${member}|${household}|expense|snacks`,
    ]].sort());

    // The unique keys themselves reject a duplicate, including in the
    // personal space where the space is null.
    for (const space of [null, household])
      await assert.rejects(
        db.query(
          `insert into public.user_classification_preferences
             (user_id, household_id, transaction_type, anchor_kind, anchor_key, label, category_name)
           values ($1, $2, 'expense', 'merchant', 'blue bottle', 'Blue Bottle', 'rent')`,
          [owner, space],
        ),
        /duplicate key/,
      );
  }));

test("preferences follow the lifecycle of their space and account", () =>
  withDatabase(async (db) => {
    const personal = await expense(db, { merchant: "Blue Bottle" });
    const shared = await expense(db, { household, merchant: "Blue Bottle" });
    await setPreference(db, owner, personal, "groceries");
    await setPreference(db, owner, shared, "groceries");
    await setPreference(db, member, shared, "groceries");
    // Deleting the transaction keeps what the user asked to remember.
    await db.query("delete from public.expenses where id = $1", [personal]);
    assert.equal((await preferences(db)).length, 3);
    await db.query("delete from auth.users where id = $1", [member]);
    assert.deepEqual((await preferences(db)).map((row) => row.user_id), [owner, owner]);
    await db.query("delete from public.households where id = $1", [household]);
    assert.deepEqual((await preferences(db)).map((row) => row.household_id), [null]);
  }));

test("each relevance signal matches, strongest signal first", () =>
  withDatabase(async (db) => {
    const on = (day) => ({ chosenAt: `2026-11-0${day}T00:00:00Z` });
    await choice(db, { category: "by-id", merchantId, merchant: "Renamed Store", ...on(1) });
    await choice(db, { category: "by-merchant", merchant: "Blue Bottle", ...on(2) });
    await choice(db, { category: "by-description", description: "Blue Bottle", ...on(3) });
    await choice(db, { category: "merchant-inside-description", merchant: "Morning Coffee", ...on(4) });
    await choice(db, { category: "description-holds-merchant", description: "coffee at Blue Bottle today", ...on(5) });
    await choice(db, { category: "unrelated", merchant: "Hardware Store", description: "nails", ...on(6) });

    assert.deepEqual(
      await matched(db, { merchantId, merchant: "Blue Bottle", description: "Blue Bottle" }),
      ["1:by-id", "2:by-merchant", "3:by-description", "4:description-holds-merchant"],
    );
    assert.deepEqual(await matched(db, { merchantId }), ["1:by-id"]);
    // A merchant key equal to a whole description key is contained in it too.
    assert.deepEqual(await matched(db, { merchant: "blue-bottle" }), [
      "2:by-merchant",
      "4:description-holds-merchant",
      "4:by-description",
    ]);
    assert.deepEqual(await matched(db, { description: "My MORNING coffee, again" }), [
      "4:merchant-inside-description",
    ]);
    // The strongest signal a choice has is the one reported, once.
    await choice(db, { category: "all", merchantId, merchant: "Blue Bottle", description: "Blue Bottle" });
    assert.deepEqual(
      (await matched(db, { merchantId, merchant: "Blue Bottle", description: "Blue Bottle" }))
        .filter((entry) => entry.endsWith(":all")),
      ["1:all"],
    );
  }));

test("containment matches whole word sequences only", () =>
  withDatabase(async (db) => {
    await choice(db, { category: "star", merchant: "Star" });
    await choice(db, { category: "sequence", merchant: "Blue Bottle" });
    assert.deepEqual(await matched(db, { description: "Starbucks coffee" }), []);
    assert.deepEqual(await matched(db, { description: "five star hotel" }), ["4:star"]);
    assert.deepEqual(await matched(db, { description: "bottle blue" }), []);
    assert.deepEqual(await matched(db, { description: "blue glass bottle" }), []);
    assert.deepEqual(await matched(db, { description: "the blue bottle" }), ["4:sequence"]);
    // Keys are compared as plain text: pattern characters in a key, should
    // one ever reach the function, match nothing but themselves.
    const raw = async (merchantKey, descriptionKey) =>
      (
        await db.query(
          "select category_name from public.match_user_category_choices($1, null, 'expense', null, $2, $3, 6)",
          [owner, merchantKey, descriptionKey],
        )
      ).rows.map((row) => row.category_name);
    for (const pattern of ["%", "_", "s__r", "st%", ".*", "(star|blue bottle)", "five % hotel"]) {
      assert.deepEqual(await raw(pattern, null), [], pattern);
      assert.deepEqual(await raw(null, pattern), [], pattern);
    }
    assert.deepEqual(await raw(" star ", null), ["star"]);
  }));

test("ties are ordered by recency and the result is limited to six by default", () =>
  withDatabase(async (db) => {
    for (let day = 1; day <= 8; day++)
      await choice(db, {
        category: `day-${day}`,
        merchant: "Blue Bottle",
        chosenAt: `2026-11-0${day}T00:00:00Z`,
      });
    await choice(db, { category: "old-but-stronger", merchantId, chosenAt: "2025-01-01T00:00:00Z" });
    const query = { merchantId, merchant: "Blue Bottle" };
    const strongestFirst = [
      "1:old-but-stronger", "2:day-8", "2:day-7", "2:day-6", "2:day-5", "2:day-4",
    ];
    assert.deepEqual(await matched(db, { ...query, limit: 6 }), strongestFirst);
    assert.deepEqual(await matched(db, query), strongestFirst);
    // A wider read continues the same order; it never reorders the first six.
    assert.deepEqual(await matched(db, { ...query, limit: 50 }), [
      ...strongestFirst, "2:day-3", "2:day-2", "2:day-1",
    ]);
    assert.deepEqual(await matched(db, { ...query, limit: 2 }), ["1:old-but-stronger", "2:day-8"]);
    assert.equal((await matched(db, { ...query, limit: null })).length, 6);
    assert.deepEqual(await matched(db, { ...query, limit: 0 }), []);
    assert.deepEqual(await matched(db, { ...query, limit: -3 }), []);
  }));

test("a caller may read up to 24 matches, never more, to filter before sending six", () =>
  withDatabase(async (db) => {
    for (let index = 0; index < 30; index++)
      await choice(db, {
        category: `choice-${String(index).padStart(2, "0")}`,
        merchant: "Blue Bottle",
        chosenAt: new Date(Date.UTC(2026, 9, 1 + index)).toISOString(),
      });
    const query = { merchant: "Blue Bottle" };
    const newestFirst = Array.from(
      { length: 30 },
      (_, index) => `2:choice-${String(29 - index).padStart(2, "0")}`,
    );
    assert.deepEqual(await matched(db, { ...query, limit: 24 }), newestFirst.slice(0, 24));
    assert.deepEqual(await matched(db, { ...query, limit: 25 }), newestFirst.slice(0, 24));
    assert.deepEqual(await matched(db, { ...query, limit: 1000 }), newestFirst.slice(0, 24));
    assert.deepEqual(await matched(db, { ...query, limit: 7 }), newestFirst.slice(0, 7));
    assert.deepEqual(await matched(db, { ...query, limit: null }), newestFirst.slice(0, 6));
  }));

test("a match carries the transaction's own text, amount, currency and date", () =>
  withDatabase(async (db) => {
    await choice(db, {
      category: "groceries",
      merchant: "佐藤商店",
      description: "牛乳と卵",
      amount: 98000000000,
      currency: "JPY",
      date: "2026-10-31",
      chosenAt: "2026-11-01T09:30:00Z",
    });
    const [row] = await match(db, { merchant: "佐藤商店" });
    assert.deepEqual(Object.keys(row), [
      "category_name", "signal", "merchant", "raw_text", "amount_cents", "currency", "date", "chosen_at",
    ]);
    assert.deepEqual(
      { ...row, chosen_at: row.chosen_at.toISOString() },
      {
        category_name: "groceries",
        signal: 2,
        merchant: "佐藤商店",
        raw_text: "牛乳と卵",
        amount_cents: "98000000000",
        currency: "JPY",
        date: "2026-10-31",
        chosen_at: "2026-11-01T09:30:00.000Z",
      },
    );
  }));

test("evidence of a deleted or moved transaction is never returned", () =>
  withDatabase(async (db) => {
    await choice(db, { category: "deleted", merchant: "Blue Bottle", deleted: true });
    const moved = await choice(db, { category: "moved", merchant: "Blue Bottle", household });
    const kept = await choice(db, { category: "kept", merchant: "Blue Bottle", household });
    // The transaction left the household after the choice was recorded.
    await db.query("update public.expenses set household_id = null where id = $1", [moved]);
    assert.deepEqual(await matched(db, { merchant: "Blue Bottle" }), []);
    assert.deepEqual(await matched(db, { merchant: "Blue Bottle", household }), ["2:kept"]);
    await db.query("update public.expenses set deleted_at = now() where id = $1", [kept]);
    assert.deepEqual(await matched(db, { merchant: "Blue Bottle", household }), []);
  }));

test("evidence never crosses users, spaces or transaction types", () =>
  withDatabase(async (db) => {
    const fields = { merchantId, merchant: "Blue Bottle", description: "Blue Bottle" };
    await choice(db, { ...fields, category: "owner-personal" });
    await choice(db, { ...fields, category: "owner-household", household });
    await choice(db, { ...fields, category: "owner-other-household", household: otherHousehold });
    await choice(db, { ...fields, category: "owner-income", type: "income" });
    await choice(db, { ...fields, category: "member-household", household, user: member, expenseUser: owner });
    await choice(db, { ...fields, category: "member-personal", user: member });

    assert.deepEqual(await matched(db, fields), ["1:owner-personal"]);
    assert.deepEqual(await matched(db, { ...fields, household }), ["1:owner-household"]);
    assert.deepEqual(await matched(db, { ...fields, household: otherHousehold }), [
      "1:owner-other-household",
    ]);
    assert.deepEqual(await matched(db, { ...fields, type: "income" }), ["1:owner-income"]);
    assert.deepEqual(await matched(db, { ...fields, user: member, household }), [
      "1:member-household",
    ]);
    assert.deepEqual(await matched(db, { ...fields, user: member }), ["1:member-personal"]);
    assert.deepEqual(await matched(db, { ...fields, user: stranger }), []);
    assert.deepEqual(await matched(db, { ...fields, user: stranger, household }), []);
    assert.deepEqual(await matched(db, { ...fields, user: null }), []);
    assert.deepEqual(await matched(db, { ...fields, type: "transfer" }), []);
  }));

test("no signal means no evidence at all", () =>
  withDatabase(async (db) => {
    await choice(db, { category: "recent", merchant: "Hardware Store", description: "nails", merchantId: otherMerchantId });
    await choice(db, { category: "keyless" });
    assert.deepEqual(await matched(db, { merchantId, merchant: "Blue Bottle", description: "latte" }), []);
    // A transaction with nothing to match on gets nothing, not recent history.
    assert.deepEqual(await matched(db, {}), []);
    assert.deepEqual(await matched(db, { merchant: "!!!", description: "   " }), []);
  }));

test("matching is mechanical across scripts", () =>
  withDatabase(async (db) => {
    const cases = [
      // [label, evidence merchant, evidence description, new merchant, new description, signal]
      ["cjk merchant", "佐藤商店　本店", null, "佐藤商店 本店", null, 2],
      ["cjk containment", "スターバックス", null, null, "スターバックス 渋谷店", 4],
      ["arabic merchant", "كارفور", null, "كارفور", null, 2],
      ["arabic containment", "نون", null, null, "طلب من نون اليوم", 4],
      ["devanagari description", null, "दूध और ब्रेड", null, "दूध और ब्रेड", 3],
      ["devanagari containment", null, "बिग बाज़ार से किराना", "बिग बाज़ार", null, 4],
      ["full width digits", "ＡＢＣ１２３", null, "abc123", null, 2],
    ];
    for (const [label, merchant, description] of cases)
      await choice(db, { category: label, merchant, description });
    for (const [label, , , merchant, description, signal] of cases)
      assert.deepEqual(await matched(db, { merchant, description }), [`${signal}:${label}`], label);
    // A CJK merchant written without a word break is a different word.
    assert.deepEqual(await matched(db, { description: "スターバックスで朝食" }), []);
  }));

test("renaming a category renames what was learned for it, for that user and type only", () =>
  withDatabase(async (db) => {
    const seed = async (user, space, type, category) => {
      const id = await choice(db, { user, household: space, type, category, merchant: "Blue Bottle" });
      await setPreference(db, user, id, category);
    };
    await seed(owner, null, "expense", "coffee");
    await seed(owner, household, "expense", "coffee");
    await seed(owner, null, "income", "coffee");
    await seed(owner, otherHousehold, "expense", "dining");
    await seed(member, household, "expense", "coffee");

    await db.query("select public.rename_user_category_learning($1, 'expense', ' Coffee ', ' Cafés ')", [owner]);
    const state = async (table) =>
      (
        await db.query(
          `select user_id, household_id, transaction_type, category_name from public.${table}
           order by user_id, transaction_type, household_id nulls first`,
        )
      ).rows.map((row) => Object.values(row).join("|"));
    const expected = [
      `${owner}||expense|cafés`,
      `${owner}|${household}|expense|cafés`,
      `${owner}|${otherHousehold}|expense|dining`,
      `${owner}||income|coffee`,
      `${member}|${household}|expense|coffee`,
    ];
    assert.deepEqual(await state("user_category_choices"), expected);
    assert.deepEqual(await state("user_classification_preferences"), expected);

    // Renaming to the same name changes nothing; an unusable name is an error
    // the caller can see, and changes nothing either.
    await db.query("select public.rename_user_category_learning($1, 'expense', 'cafés', 'CAFÉS')", [owner]);
    for (const args of [[owner, "cafés", ""], [owner, "cafés", null], [owner, null, "x"], [null, "cafés", "x"], [owner, "cafés", "x".repeat(97)]])
      await assert.rejects(
        db.query("select public.rename_user_category_learning($1, 'expense', $2, $3)", args),
        /Invalid category rename/,
      );
    assert.deepEqual(await state("user_category_choices"), expected);
    assert.deepEqual(await state("user_classification_preferences"), expected);
  }));

test("deleting a category removes what was learned for it and repoints nothing", () =>
  withDatabase(async (db) => {
    const seed = async (user, space, type, category) => {
      const id = await choice(db, { user, household: space, type, category, merchant: "Blue Bottle" });
      await setPreference(db, user, id, category);
    };
    await seed(owner, null, "expense", "coffee");
    await seed(owner, household, "expense", "coffee");
    await seed(owner, null, "income", "coffee");
    await seed(owner, otherHousehold, "expense", "dining");
    await seed(member, household, "expense", "coffee");

    await db.query("select public.delete_user_category_learning($1, 'expense', ' COFFEE ')", [owner]);
    const expected = [
      `${owner}|${otherHousehold}|expense|dining`,
      `${owner}||income|coffee`,
      `${member}|${household}|expense|coffee`,
    ];
    for (const table of ["user_category_choices", "user_classification_preferences"])
      assert.deepEqual(
        (
          await db.query(
            `select user_id, household_id, transaction_type, category_name from public.${table}
             order by user_id, transaction_type, household_id nulls first`,
          )
        ).rows.map((row) => Object.values(row).join("|")),
        expected,
        table,
      );
    await assert.rejects(
      db.query("select public.delete_user_category_learning($1, 'expense', null)", [owner]),
      /Invalid category delete/,
    );
    await assert.rejects(
      db.query("select public.delete_user_category_learning(null, 'expense', 'coffee')"),
      /Invalid category delete/,
    );
  }));

test("clients can only read their own preferences; everything else is server-only", () =>
  withDatabase(async (db) => {
    const personal = await expense(db, { merchant: "Blue Bottle" });
    const shared = await expense(db, { household, merchant: "Blue Bottle" });
    await choice(db, { merchant: "Blue Bottle" });
    const mine = await setPreference(db, owner, personal, "groceries");
    await setPreference(db, owner, shared, "groceries");
    await setPreference(db, member, shared, "groceries");

    const calls = [
      ["select public.set_user_classification_preference($1, $2, 'groceries', 'blue bottle', null)", [owner, personal]],
      ["select * from public.match_user_category_choices($1, null, 'expense', null, 'blue bottle', null, 6)", [owner]],
      ["select public.rename_user_category_learning($1, 'expense', 'groceries', 'food')", [owner]],
      ["select public.delete_user_category_learning($1, 'expense', 'groceries')", [owner]],
    ];
    const read = "select user_id from public.user_classification_preferences order by household_id nulls first";

    await asClient(db, "anon", null, async () => {
      await assert.rejects(db.query(read), /permission denied/);
      for (const [sql, args] of calls) await assert.rejects(db.query(sql, args), /permission denied/);
    });
    for (const [user, visible] of [[owner, [owner, owner]], [member, [member]], [stranger, []], [null, []]])
      await asClient(db, "authenticated", user, async () => {
        assert.deepEqual((await db.query(read)).rows.map((row) => row.user_id), visible);
        for (const [sql, args] of calls) await assert.rejects(db.query(sql, args), /permission denied/);
        for (const write of [
          `insert into public.user_classification_preferences
             (user_id, transaction_type, anchor_kind, anchor_key, label, category_name)
           values ('${user ?? owner}', 'expense', 'merchant', 'x', 'x', 'rent')`,
          `update public.user_classification_preferences set category_name = 'rent'`,
          `delete from public.user_classification_preferences`,
          `select * from public.user_category_choices`,
        ])
          await assert.rejects(db.query(write), /permission denied/);
      });

    await asClient(db, "service_role", null, async () => {
      for (const [sql, args] of calls) await db.query(sql, args);
    });
    // The server role did run them: the owner's category was renamed, so the
    // delete that followed found nothing left under the old name. (Rows saved
    // in the same moment come back in the order of their random ids, so the
    // three rows are compared without their order.)
    const unordered = (rows) => rows.map((row) => JSON.stringify(row)).sort();
    assert.deepEqual(
      unordered((await preferences(db)).map((row) => [row.id === mine.id, row.user_id, row.category_name])),
      unordered([[true, owner, "food"], [false, owner, "food"], [false, member, "groceries"]]),
    );
  }));

test("the lookups are index-backed", () =>
  withDatabase(async (db) => {
    // Enough rows, in both spaces and of both types, for the planner to choose.
    await db.exec(`
      insert into auth.users
        select ('00000000-0000-0000-00aa-' || lpad(n::text, 12, '0'))::uuid from generate_series(1, 30) n;
      insert into public.expenses (id, user_id, category)
        select ('00000000-0000-0000-00ee-' || lpad(n::text, 12, '0'))::uuid, '${owner}', 'x'
        from generate_series(1, 40) n;
      insert into public.user_category_choices
        (user_id, expense_id, household_id, transaction_type, category_name, source)
        select u.id, e.id, case when e.n % 2 = 0 then '${household}'::uuid end,
          case when e.n % 4 < 2 then 'expense' else 'income' end, 'x', 'correction'
        from auth.users u
        cross join (select id, row_number() over (order by id) n from public.expenses) e;
      analyze public.user_category_choices;
      set enable_seqscan = off;
    `);
    const plan = async (sql) =>
      (await db.query(`explain ${sql}`)).rows.map((row) => row["QUERY PLAN"]).join("\n");
    const choices = "select 1 from public.user_category_choices c";
    assert.match(
      await plan(`${choices} where c.user_id = '${owner}' and c.household_id = '${household}' and c.transaction_type = 'expense'`),
      /user_category_choices_match_idx/,
    );
    assert.match(
      await plan(`${choices} where c.user_id = '${owner}' and c.household_id is null and c.transaction_type = 'expense'`),
      /user_category_choices_match_idx/,
    );
    // The space predicate exactly as the match function writes it.
    assert.match(
      await plan(`${choices} where c.user_id = '${owner}' and (c.household_id = '${household}' or (c.household_id is null and '${household}'::uuid is null)) and c.transaction_type = 'expense'`),
      /user_category_choices_match_idx/,
    );
    const anchor = "transaction_type = 'expense' and anchor_kind = 'merchant' and anchor_key = 'blue bottle'";
    const preference = `select 1 from public.user_classification_preferences where user_id = '${owner}' and ${anchor}`;
    assert.match(await plan(`${preference} and household_id is null`), /user_classification_preferences_personal_key/);
    assert.match(await plan(`${preference} and household_id = '${household}'`), /user_classification_preferences_space_key/);
    assert.match(
      await plan(`delete from public.user_classification_preferences where household_id = '${household}'`),
      /user_classification_preferences_(household_idx|space_key)/,
    );
  }));

test("existing rules stay active, and the documented rollback removes everything", () =>
  withDatabase(async (db) => {
    const rules = async () =>
      (await db.query("select id, to_category_name, held from public.user_category_remaps")).rows;
    assert.deepEqual(await rules(), [{ id: existingRule, to_category_name: "groceries", held: false }]);
    await db.query(
      `insert into public.user_category_remaps (user_id, transaction_type, from_category_name, to_category_name)
       values ($1, 'income', 'gift', 'bonus')`,
      [owner],
    );
    assert.deepEqual((await rules()).map((row) => row.held), [false, false]);

    const sql = await migration(learningMigration);
    const rollback = rollbackStatements(sql);
    assert.equal(rollback.split("\n").length, 7);
    await db.exec(rollback);
    const remaining = await db.query(`
      select 1 from pg_proc where proname in (
        'set_user_classification_preference', 'match_user_category_choices',
        'rename_user_category_learning', 'delete_user_category_learning')
      union all select 1 from pg_class where relname in (
        'user_classification_preferences', 'user_category_choices_match_idx')
      union all select 1 from information_schema.columns
        where table_name = 'user_category_remaps' and column_name = 'held'`);
    assert.equal(remaining.rows.length, 0);
    // The rules and the recorded choices themselves are untouched.
    assert.equal((await db.query("select 1 from public.user_category_remaps")).rows.length, 2);
    await db.query("select 1 from public.user_category_choices");
    // Rolling back twice is harmless, and the migration applies again cleanly.
    await db.exec(rollback);
    await db.exec(sql);
    assert.deepEqual((await rules()).map((row) => row.held), [false, false]);
  }));
