// Renaming a category renames it everywhere or nowhere (release audit L-8).
// The real function runs against the whole shipped schema in-process.
import assert from "node:assert/strict";
import { test } from "node:test";
import { loadE2EHandler, runOnPostgres, session } from "./e2e-harness.mjs";
import { asUser, createSpace, createUser, fullSchema } from "./full-schema-postgres.mjs";

const MONTH = "2026-11-01";
const rows = async (db, sql, params = []) => (await db.query(sql, params)).rows;
const texts = async (db, sql, params) => (await rows(db, sql, params)).map((row) => Object.values(row).join(" "));

const category = (db, user, name, type = "expense") =>
  db.query(`insert into public.user_transaction_categories(user_id, name, transaction_type, color_argb, icon_key)
    values ($1, $2, $3, 5, 'cup')`, [user, name, type]);
const entry = async (db, user, name, type = "expense") =>
  (await rows(db, `insert into public.expenses(user_id, date, amount_cents, currency, category, type)
    values ($1, $2, 500, 'EUR', $3, $4) returning id`, [user, MONTH, name, type]))[0].id;
/** A monthly series whose July slot is due and keeps terms of its own. */
const series = async (db, user, name) => {
  const [{ id }] = await rows(db, `insert into public.expenses(user_id, date, amount_cents, currency, category, type, is_recurring, recurrence_rule)
    values ($1, '2026-07-01', 900, 'EUR', $2, 'expense', true, '{"frequency":"monthly","interval":1,"anchor_date":"2026-07-01"}') returning id`, [user, name]);
  await db.query("update public.expenses set amount_cents = 1000 where id = $1", [id]);
  return id;
};
/** What the user taught: a remembered description, a preference and a recorded choice. */
const teach = async (db, user, name, expense, type = "expense") => {
  await db.query(`insert into public.user_category_preferences(user_id, transaction_type, match_key, category_name, is_user_confirmed)
    values ($1, $2, 'espresso', $3, true)`, [user, type, name]);
  await db.query(`insert into public.user_classification_preferences(user_id, transaction_type, anchor_kind, anchor_key, label, category_name)
    values ($1, $2, 'merchant', 'blue bottle', 'Blue Bottle', $3)`, [user, type, name]);
  await db.query(`insert into public.user_category_choices(user_id, expense_id, transaction_type, category_name, source)
    values ($1, $2, $3, $4, 'correction')`, [user, expense, type, name]);
};
/** A rule as the server stores it: active, not held for review. */
const rule = async (db, user, from, to) => {
  await db.query(`select set_config('request.headers', '{"x-client-info":"moneko-manage-user-categories"}', false)`);
  await db.query(`insert into public.user_category_remaps(user_id, transaction_type, from_category_name, to_category_name)
    values ($1, 'expense', $2, $3)`, [user, from, to]);
};
const hide = (db, user, name) =>
  db.query(`insert into public.user_hidden_transaction_categories(user_id, category_name, transaction_type)
    values ($1, $2, 'expense')`, [user, name]);

async function pocket(db, user, name) {
  const [budget] = await rows(db, `insert into public.budgets(user_id, period_month, currency, total_budget_cents)
    values ($1, $2, 'EUR', 10000) returning id`, [user, MONTH]);
  const [envelope] = await rows(db, `insert into public.budget_envelopes(budget_id, user_id, name, currency, budget_amount_cents)
    values ($1, $2, 'Treats', 'EUR', 5000) returning id`, [budget.id, user]);
  await db.query("insert into public.envelope_category_links(envelope_id, category) values ($1, $2)", [envelope.id, name]);
}

/** Ana renames; Ben, a stranger to her, uses the same names. */
async function world(t) {
  const db = await fullSchema(t);
  const [ana, ben] = [await createUser(db), await createUser(db)];
  for (const user of [ana, ben]) {
    await category(db, user, "coffee");
    await teach(db, user, "coffee", await entry(db, user, "coffee"));
    await series(db, user, "coffee");
    await pocket(db, user, "coffee");
    await rule(db, user, "snacks", "coffee");
  }
  await teach(db, ana, "coffee", await entry(db, ana, "coffee", "income"), "income");
  const reports = [];
  const { send } = await loadE2EHandler("manage-user-categories/index.ts", db, {
    sessions: { ana },
    stubs: { "shared/edge-error-alert.ts": { reportEdgeFunctionError: async (input) => reports.push(input) > 0 } },
    script: (request) => (request.kind === "auth" ? undefined : runOnPostgres(db, request)),
  });
  const rename = async (newName = "Cafés", newTransactionType = "expense") => {
    const { status, body } = await send({
      action: "rename",
      oldName: "coffee",
      oldTransactionType: "expense",
      newName,
      newTransactionType,
    }, session("ana"));
    return { status, body: JSON.parse(JSON.stringify(body)) };
  };
  const state = async (user) => ({
    entries: await texts(db, "select type::text, category from public.expenses where user_id = $1 and not coalesce(is_recurring, false) order by 1, 2", [user]),
    series: await texts(db, `select series.category, terms.terms ->> 'category' from public.expenses series
      left join public.recurring_series_terms terms on terms.series_id = series.id
      where series.user_id = $1 and series.is_recurring`, [user]),
    taught: await texts(db, `select transaction_type, category_name from public.user_category_preferences where user_id = $1
      union all select transaction_type, category_name from public.user_classification_preferences where user_id = $1
      union all select transaction_type, category_name from public.user_category_choices where user_id = $1 order by 1, 2`, [user]),
    pockets: await texts(db, `select link.category from public.envelope_category_links link
      join public.budget_envelopes envelope on envelope.id = link.envelope_id where envelope.user_id = $1`, [user]),
    rules: await texts(db, `select from_category_name, to_category_name, held
      from public.user_category_remaps where user_id = $1 order by 1`, [user]),
    hidden: await texts(db, "select category_name from public.user_hidden_transaction_categories where user_id = $1 order by 1", [user]),
    categories: await texts(db, `select name, transaction_type, color_argb, icon_key
      from public.user_transaction_categories where user_id = $1 order by 1`, [user]),
  });
  return { db, ana, ben, rename, state, reports };
}

const thrice = (text) => [text, text, text];
const BEFORE = {
  entries: ["expense coffee"],
  series: ["coffee coffee"],
  taught: thrice("expense coffee"),
  pockets: ["coffee"],
  rules: ["snacks coffee false"],
  hidden: [],
  categories: ["coffee expense 5 cup"],
};
const ANA_BEFORE = {
  ...BEFORE,
  entries: ["expense coffee", "income coffee"],
  taught: [...thrice("expense coffee"), ...thrice("income coffee")],
};

test("a rename completes when the new name already has a rule and is already hidden", async (t) => {
  const { db, ana, ben, rename, state } = await world(t);
  await rule(db, ana, "coffee", "dining out");
  await rule(db, ana, "cafés", "groceries");
  for (const name of ["coffee", "cafés"]) await hide(db, ana, name);

  assert.deepEqual(await rename(), { status: 200, body: { success: true } });
  assert.deepEqual(await state(ana), {
    entries: ["expense cafés", "income coffee"],
    series: ["cafés cafés"],
    taught: [...thrice("expense cafés"), ...thrice("income coffee")],
    pockets: ["cafés"],
    // The rule the new name already had stays; the old name's own rule goes.
    rules: ["cafés groceries false", "snacks cafés false"],
    hidden: ["cafés"],
    categories: ["cafés expense 5 cup"],
  });
  assert.deepEqual(await state(ben), BEFORE, "another user's category of that name is untouched");
});

test("a rule between the two names does not end up pointing at itself", async (t) => {
  const { db, ana, rename, state } = await world(t);
  await rule(db, ana, "coffee", "dining out");
  await rule(db, ana, "cafés", "coffee");
  assert.equal((await rename()).status, 200);
  assert.deepEqual((await state(ana)).rules, ["cafés dining out false", "snacks cafés false"]);
});

test("a rename that fails in its last step changed nothing, and the next try completes it", async (t) => {
  const { db, ana, rename, state, reports } = await world(t);
  await db.exec(`create function public.test_refuse() returns trigger language plpgsql as
      $$ begin raise exception 'canceling statement due to statement timeout' using errcode = '57014'; end $$;
    create trigger test_refuse before delete on public.user_transaction_categories
      for each row execute function public.test_refuse()`);
  const failed = await rename();
  assert.equal(failed.status, 500);
  assert.match(failed.body.error, /\(57014\)$/, "the reply names the step and the code only");
  assert.deepEqual(await state(ana), ANA_BEFORE);
  assert.deepEqual(reports.map((report) => report.code), ["CATEGORY_ACTION_FAILED"]);

  await db.exec("drop trigger test_refuse on public.user_transaction_categories");
  assert.equal((await rename()).status, 200);
  assert.deepEqual((await state(ana)).pockets, ["cafés"]);
});

test("changing only the type moves the category and its hidden mark, nothing else", async (t) => {
  const { db, ana, rename, state } = await world(t);
  await hide(db, ana, "coffee");
  assert.equal((await rename("coffee", "income")).status, 200);
  assert.deepEqual(await state(ana), { ...ANA_BEFORE, hidden: ["coffee"], categories: ["coffee income 5 cup"] });
  // Saving the same name and type again is not a change, and keeps the mark.
  await category(db, ana, "coffee");
  await hide(db, ana, "coffee");
  assert.equal((await rename("coffee", "expense")).status, 200);
  assert.deepEqual((await state(ana)).hidden, ["coffee", "coffee"]);
});

test("only the server may rename for a user", async (t) => {
  const { db } = await world(t);
  assert.deepEqual(await rows(db, `select role, has_function_privilege(role,
      'public.rename_user_category_v1(uuid, text, text, text, text)', 'execute') as may
    from unnest(array['anon', 'authenticated', 'service_role']) role`), [
    { role: "anon", may: false },
    { role: "authenticated", may: false },
    { role: "service_role", may: true },
  ]);
});

/**
 * Ana and Ben share a Space. Pockets are [name, maker, currency, tracked name],
 * entries [who, cents, category]; `month` is what Ben's app shows per Pocket.
 */
async function shared(t, pockets, spent) {
  const db = await fullSchema(t);
  const people = { ana: await createUser(db), ben: await createUser(db) };
  const space = await createSpace(db, people.ben, [people.ana]);
  await category(db, people.ana, "kids");
  const budgets = {};
  for (const [name, maker, currency, tracked] of pockets) {
    budgets[currency] ??= (await rows(db, `insert into public.budgets(user_id, household_id, period_month, currency, total_budget_cents)
      values ($1, $2, $3, $4, 100000) returning id`, [people.ben, space, MONTH, currency]))[0].id;
    const [{ id }] = await rows(db, `insert into public.budget_envelopes(budget_id, user_id, household_id, name, currency, budget_amount_cents)
      values ($1, $2, $3, $4, $5, 20000) returning id`, [budgets[currency], people[maker], space, name, currency]);
    await db.query("insert into public.envelope_category_links(envelope_id, category) values ($1, $2)", [id, tracked]);
  }
  for (const [who, cents, name] of spent)
    await db.query(`insert into public.expenses(user_id, household_id, date, amount_cents, currency, category, type, privacy_scope)
      values ($1, $2, $3, $4, 'EUR', $5, 'expense', 'full')`, [people[who], space, MONTH, cents, name]);
  const { send } = await loadE2EHandler("manage-user-categories/index.ts", db, {
    sessions: { ana: people.ana },
    script: (request) => (request.kind === "auth" ? undefined : runOnPostgres(db, request)),
  });
  const manage = async (body) => assert.equal((await send(body, session("ana"))).status, 200);
  return {
    db,
    people,
    rename: () => manage({ action: "rename", oldName: "kids", oldTransactionType: "expense", newName: "Children", newTransactionType: "expense" }),
    remove: () => manage({ action: "delete", name: "kids", transactionType: "expense", fallbackCategory: "other" }),
    month: async () => {
      const [{ reply }] = await asUser(db, people.ben,
        "select public.get_pockets_month_v4($1, 'household', $2, $3, 'EUR', false, false) reply", [people.ben, MONTH, space]);
      return {
        revision: reply.server_revision,
        pockets: Object.fromEntries(reply.envelopes.map((pocket) => [pocket.name, [pocket.spent_cents,
          ...reply.category_links.filter((link) => link.envelope_id === pocket.id).map((link) => link.category).sort()]])),
      };
    },
  };
}

// Second review of 6.0.5, point 8: a rename in a shared Space changed what its
// Pockets count.
test("a Pocket another member made still counts the entries of whoever renamed the category", async (t) => {
  // The link was written by an old app: Pockets ignore case and spaces around it.
  const { month, rename } = await shared(t, [["Kinder", "ben", "EUR", " Kids"]], [["ana", 4000, "kids"]]);
  const before = await month();
  assert.deepEqual(before.pockets, { Kinder: [4000, "kids"] });
  await rename();
  const after = await month();
  assert.deepEqual(after.pockets, { Kinder: [4000, "children"] });
  assert.ok(after.revision > before.revision, "Ben's devices see that the month changed");
});

test("a Pocket still counts what other members have under the old name", async (t) => {
  const { month, rename } = await shared(t, [["Kinder", "ana", "EUR", "kids"]], [["ana", 4000, "kids"], ["ben", 1000, "kids"]]);
  await rename();
  assert.deepEqual((await month()).pockets, { Kinder: [5000, "children", "kids"] });
});

test("no second Pocket of the month starts to track the new name; another currency has its own Pockets", async (t) => {
  const spent = [["ana", 4000, "kids"], ["ben", 1000, "kids"]];
  const taken = await shared(t, [["Kinder", "ana", "EUR", "kids"], ["Rest", "ben", "EUR", "children"]], spent);
  await taken.rename();
  assert.deepEqual((await taken.month()).pockets, { Kinder: [1000, "kids"], Rest: [4000, "children"] });

  const free = await shared(t, [["Kinder", "ana", "EUR", "kids"], ["Dollars", "ben", "USD", "children"]], spent);
  await free.rename();
  assert.deepEqual((await free.month()).pockets, { Kinder: [5000, "children", "kids"] });
});

test("in a Space the user has left, their entries keep counting under the new name", async (t) => {
  const { db, people, month, rename } = await shared(t, [["Kinder", "ben", "EUR", "kids"]], [["ana", 4000, "kids"], ["ben", 1000, "kids"]]);
  await db.query("delete from public.household_members where user_id = $1", [people.ana]);
  await rename();
  assert.deepEqual((await month()).pockets, { Kinder: [5000, "children", "kids"] });
});

test("deleting a category takes nobody else's entries out of a Pocket and leaves other members' Pockets alone", async (t) => {
  const spent = [["ana", 4000, "kids"], ["ben", 1000, "kids"], ["ben", 700, "other"]];
  const own = await shared(t, [["Kinder", "ana", "EUR", "kids"]], spent);
  await own.remove();
  assert.deepEqual((await own.month()).pockets, { Kinder: [5700, "kids", "other"] });

  const bens = await shared(t, [["Kinder", "ben", "EUR", "kids"]], spent);
  await bens.remove();
  assert.deepEqual((await bens.month()).pockets, { Kinder: [1000, "kids"] });
});
