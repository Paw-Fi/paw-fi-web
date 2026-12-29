// Suggested recurring series, from the request an app sends to the stored rows:
// the real recurring-read and recurring-lifecycle functions on the whole
// shipped schema. What is detected is tested in
// supabase/functions/_tests/recurring_suggestions_test.ts; here it is that
// accepting links the user's own payments without changing them, once, that a
// dismissal is permanent, and that both can be taken back.
import assert from "node:assert/strict";
import { test } from "node:test";
import { asUser, createSpace, createUser, fullSchema, newId } from "./full-schema-postgres.mjs";
import { loadModule, SUPABASE_JS } from "./verify-harness.mjs";

const DAY = 86_400_000;
const ymd = (time) => new Date(time).toISOString().slice(0, 10);
/** The same day `count` months later, or the last day of a shorter month. */
const addMonths = (date, count) => {
  const [year, month, day] = date.split("-").map(Number);
  const last = new Date(Date.UTC(year, month + count, 0)).getUTCDate();
  return ymd(Date.UTC(year, month - 1 + count, Math.min(day, last)));
};
const TODAY = ymd(Date.now());
const LATEST = ymd(Date.now() - 3 * DAY);
/** The dates of the last `count` monthly payments, the latest three days ago. */
const months = (count, latest = LATEST) =>
  Array.from({ length: count }, (_, index) => addMonths(latest, index - count + 1));
const NEXT = addMonths(LATEST, 1);

const rows = async (db, sql, params) => (await db.query(sql, params)).rows;
const one = async (db, sql, params) => (await rows(db, sql, params))[0];

async function insert(db, table, values) {
  const row = { id: newId(), ...values };
  const keys = Object.keys(row);
  await db.query(
    `insert into public.${table}(${keys.join(", ")}) values (${keys.map((_, i) => `$${i + 1}`).join(", ")})`,
    Object.values(row),
  );
  return row.id;
}
const pay = (db, user, date, extra = {}) =>
  insert(db, "expenses", {
    user_id: user, date, amount_cents: 1599, currency: "EUR", category: "subscriptions", merchant: "Netflix",
    raw_text: "Netflix", ...extra,
  });
async function payAll(db, user, dates, extra = {}) {
  const ids = [];
  for (const date of dates) ids.push(await pay(db, user, date, extra));
  return ids;
}
/** 30.00 that `user` paid in the Space, split equally among the members. */
async function paySplit(db, user, space, date, members) {
  const id = newId();
  await db.query(`select public.households_create_transaction_with_split_v1($1, $2, $3, $4, $1, 'equal', 'EUR', 3000, 'Internet', $5, null, false)`,
    [user, { id, user_id: user, household_id: space, date, amount_cents: 3000, currency: "EUR", category: "internet & phone", merchant: "Fibre", raw_text: "Fibre", type: "expense" },
      newId(), space, members.map((member) => ({ user_id: member, amount_cents: 3000 / members.length }))]);
  return id;
}
/** The splits of these payments, except which occurrence they belong to. */
const splitsOf = (db, ids) =>
  rows(db, `select to_jsonb(g) - array['updated_at', 'recurring_occurrence_id'] as row from public.expense_split_groups g
    where expense_id = any($1) union all select to_jsonb(l) from public.expense_split_lines l
    join public.expense_split_groups g on g.id = l.split_group_id where g.expense_id = any($1) order by 1`, [ids]);
/** A connected bank account and the fields of a row it reports. */
async function bankAccount(db, user) {
  const connection = await insert(db, "bank_connections", { user_id: user, provider: "plaid", plaid_item_id: "item", status: "active" });
  const id = await insert(db, "bank_accounts", {
    user_id: user, bank_connection_id: connection, provider: "plaid", provider_account_id: "account", plaid_account_id: "account",
    name: "Bank", type: "depository", currency: "EUR",
  });
  const row = (key, { primary = "ENTERTAINMENT", detailed = primary, pending = false } = {}) => ({
    provider: "plaid", bank_account_id: id, provider_transaction_id: key,
    raw_provider_payload: {
      transaction_id: key, amount: 15.99, pending, personal_finance_category: { primary, detailed, confidence_level: "HIGH" },
    },
  });
  return { id, row };
}
const wallet = (db, user, household = null, extra = {}) =>
  insert(db, "accounts", {
    user_id: user, household_id: household, name: "Wallet", icon: "wallet", color: "#000", currency: "EUR", ...extra,
  });

/** Everything about a transaction except its link to a series. */
const stored = (db, ids) =>
  rows(db, `select to_jsonb(e) - array['parent_recurring_id', 'scheduled_occurrence_date', 'recurring_confirmed_at',
      'recurring_confirmation_source', 'updated_at', 'sync_revision'] as row
    from public.expenses e where id = any($1) order by date, id`, [ids]);
const links = (db, ids) =>
  rows(db, `select parent_recurring_id, scheduled_occurrence_date::text as slot from public.expenses
    where id = any($1) order by date, id`, [ids]);
const templates = (db, user) =>
  rows(db, "select * from public.expenses where user_id = $1 and is_recurring and deleted_at is null order by created_at", [user]);
const ledger = (db, series) =>
  rows(db, `select scheduled_occurrence_date::text as slot, status, actual_transaction_id as paid, amount_cents::int as cents
    from public.recurring_occurrences where recurring_id = $1 order by 1`, [series]);

/** The two functions as an app calls them; `before` runs ahead of a database call. */
async function edge(db, { before = async () => {} } = {}) {
  const rpc = async (name, args) => {
    await before(name, args);
    const keys = Object.keys(args);
    try {
      const { reply } = await one(db,
        `select public.${name}(${keys.map((key, index) => `${key} => $${index + 1}`).join(", ")}) as reply`,
        Object.values(args));
      return { data: reply, error: null };
    } catch (error) {
      return { data: null, error: { code: error.code, message: error.message } };
    }
  };
  const options = {
    env: { SUPABASE_URL: "https://example.invalid", SUPABASE_SERVICE_ROLE_KEY: "test-key" },
    stubs: {
      [SUPABASE_JS]: { createClient: () => ({ rpc }) },
      "shared/auth.ts": {
        authenticateUserOrInternalSecret: async (request) => ({ success: true, userId: request.headers.get("x-user") }),
      },
    },
  };
  const read = await loadModule("recurring-read/index.ts", options);
  const lifecycle = await loadModule("recurring-lifecycle/index.ts", options);
  const scope = (household) => (household ? { householdId: household } : {});
  const answer = (operation) => (user, suggestion, household) =>
    lifecycle.send({
      operation, ...scope(household), transactionIds: suggestion.transaction_ids ?? suggestion,
      idempotencyKey: `suggestion:${suggestion.id}`,
    }, { "x-user": user });
  return {
    list: async (user, household) => {
      const { status, body } = await read.send({ operation: "listSuggestions", ...scope(household) }, { "x-user": user });
      return status === 200 ? body.data.items : [status, body.code];
    },
    series: async (user, household) => {
      const { body } = await read.send(
        { operation: "listSeries", reminderHistoryVersion: 1, ...scope(household) }, { "x-user": user });
      return body.data.items;
    },
    accept: answer("acceptSuggestion"),
    dismiss: answer("dismissSuggestion"),
  };
}

const unconfirm = async (db, user, series, slot) =>
  (await one(db, "select public.unconfirm_recurring_occurrence_v1($1, $2, $3) reply", [user, series, slot])).reply;
const removeSeries = async (db, user, series) =>
  (await one(db, "select public.delete_recurring_series_v1($1, $2) reply", [user, series])).reply;
const confirm = async (db, user, series, slot, cents = 1599) =>
  (await one(db, "select public.confirm_recurring_occurrence_v1($1, $2, $3, $3, $4, null, null, null, null, null, false) reply",
    [user, series, slot, cents])).reply;

test("payments are suggested whatever recorded them; transfers, refunds, unfinished and other people's payments are not", async (t) => {
  const db = await fullSchema(t);
  const app = await edge(db);
  const [ana, ben] = [await createUser(db), await createUser(db)];
  const main = await wallet(db, ana);
  const dates = months(3);
  const bank = await bankAccount(db, ana);
  const byBank = (merchant, details) => (_, index) => ({ merchant, raw_text: merchant, ...bank.row(`${merchant}-${index}`, details) });
  const recorded = {
    "By hand": () => ({ merchant: "By hand", account_id: main }),
    "By phone payment": (_, index) => ({ merchant: "By phone payment", wallet_capture_idempotency_key: `capture-${index}`, raw_text: "Wallet auto capture" }),
    "By file": () => ({ merchant: "By file", source: "import" }),
    "By bank": byBank("By bank"),
    "Only described": () => ({ merchant: null, raw_text: "Only described" }),
  };
  const ignored = [
    () => ({ merchant: "To savings", category: "transfers" }),
    () => ({ merchant: "Money back", type: "income", category: "refunds" }),
    byBank("Not booked yet", { pending: true }),
    byBank("Loan", { primary: "LOAN_PAYMENTS" }),
    byBank("Instalments", { primary: "LOAN_PAYMENTS", detailed: "LOAN_PAYMENTS_BNPL" }),
    byBank("Own account", { primary: "TRANSFER_OUT" }),
    byBank("Waiting for review", { primary: null }),
    () => ({ merchant: "Deleted", deleted_at: new Date() }),
    () => ({ merchant: null, raw_text: "Wallet auto capture" }),
    () => ({ merchant: "Nothing", amount_cents: 0 }),
  ];
  for (const make of [...Object.values(recorded), ...ignored]) {
    for (const [index, date] of dates.entries()) await pay(db, ana, date, make(date, index));
  }
  await payAll(db, ben, dates, { merchant: "Of Ben" });
  // Dated ahead: nothing has been paid yet.
  await payAll(db, ana, [1, 2, 3].map((count) => addMonths(LATEST, count)), { merchant: "Planned" });

  const waiting = await rows(db, "select distinct classification_review_state as state from public.expenses where merchant = 'Waiting for review'");
  assert.deepEqual(waiting, [{ state: "needs_review" }]);

  const items = await app.list(ana);
  assert.deepEqual(items.map((item) => item.merchant).sort(), Object.keys(recorded).sort());
  const { id, transaction_ids: ids, ...card } = items.find((item) => item.merchant === "By hand");
  assert.equal(id, ids[0]);
  assert.deepEqual(card, {
    type: "expense", currency: "EUR", merchant: "By hand", merchant_id: null, merchant_domain: null, merchant_logo_url: null,
    merchant_structured_name: null, category: "subscriptions", category_icon_key: null, amount_cents: 1599, amount_varies: false,
    min_amount_cents: 1599, max_amount_cents: 1599, frequency: "monthly", interval: 1, next_date: NEXT,
  });
  assert.deepEqual((await app.list(ben)).map((item) => item.merchant), ["Of Ben"]);
});

test("payments of any country are suggested and accepted, by the user's own day", async (t) => {
  const db = await fullSchema(t);
  const app = await edge(db);
  const livingIn = async (zone) => {
    const user = await createUser(db);
    await db.query("insert into public.user_contacts (user_id, preferred_timezone) values ($1, $2)", [user, zone]);
    return user;
  };
  const ana = await livingIn("Asia/Kolkata");
  const payees = [["東京電力", "JPY"], ["การไฟฟ้านครหลวง", "THB"], ["بجلی کا بل", "PKR"], ["ЖКХ Квартира", "UAH"]];
  for (const [merchant, currency] of payees) await payAll(db, ana, months(3), { merchant, raw_text: merchant, currency });
  const items = await app.list(ana);
  assert.deepEqual(items.map((item) => [item.merchant, item.currency]).sort(), payees.toSorted());
  for (const item of items) assert.equal((await app.accept(ana, item)).body.data.status, "accepted", item.merchant);
  assert.deepEqual((await templates(db, ana)).map((row) => [row.merchant, row.currency]).sort(), payees.toSorted());

  // It is never the same day in these two: a payment of today in one is dated ahead in the other.
  const { today } = await one(db, "select (now() at time zone 'Pacific/Kiritimati')::date::text as today");
  const [first, last] = [await livingIn("Pacific/Kiritimati"), await livingIn("Pacific/Pago_Pago")];
  for (const user of [first, last]) await payAll(db, user, months(3, today));
  assert.deepEqual((await app.list(first)).map((item) => item.next_date), [addMonths(today, 1)]);
  assert.deepEqual(await app.list(last), []);
});

test("a long imported history is read and accepted in time", { timeout: 60_000 }, async (t) => {
  const db = await fullSchema(t);
  const app = await edge(db);
  const ana = await createUser(db);
  // Ten years, most of it older than what decides. Without its triggers, or the insert is what takes long.
  await db.exec("set session_replication_role = replica");
  await db.query(`insert into public.expenses(id, user_id, date, amount_cents, currency, category, merchant, raw_text, sync_revision)
    select gen_random_uuid(), $1, current_date - n % 3650, 300 + n * 7919 % 9000, 'EUR', 'groceries', 'Shop ' || n % 420, 'x', -n
    from generate_series(1, 30000) n`, [ana]);
  await db.exec("set session_replication_role = origin");
  const ids = await payAll(db, ana, months(40));
  await payAll(db, ana, [24, 18, 12, 6, 0].map((ago) => addMonths(LATEST, -ago)), { merchant: "Insurance" });
  const [suggestion] = await app.list(ana);
  assert.equal(suggestion.transaction_ids.length, 14);
  // An accept decides on the payments a list reads: the latest 5000.
  const read = async (accepted) => (await one(db, "select public.list_recurring_suggestion_evidence_v1($1, null, $2) reply",
    [ana, accepted])).reply.payments;
  assert.deepEqual((await read(ids)).filter((row) => !row.older), await read(null));
  assert.deepEqual((await app.accept(ana, suggestion)).body.data.linked_transaction_ids, ids);
});

test("accepting makes one ordinary series of the payments and changes nothing about them", async (t) => {
  const db = await fullSchema(t);
  const app = await edge(db);
  const ana = await createUser(db);
  const main = await wallet(db, ana);
  // Six months ago nobody recorded a payment.
  const dates = months(8).filter((_, index) => index !== 1);
  const names = ["NETFLIX.COM", "Netflix", "Netflix", "Netflix", "Netflix", "Netflix", "Netflix"];
  const ids = [];
  for (const [index, date] of dates.entries()) {
    ids.push(await pay(db, ana, date, {
      merchant: names[index], account_id: index > 2 ? main : null, amount_cents: index < 3 ? 1299 : 1599,
      category: index === 4 ? "entertainment" : "subscriptions", raw_text: `Movie night ${index}`,
      user_overrides: index === 5 ? { amount_cents: 1599 } : {},
    }));
  }
  const before = await stored(db, ids);
  const all = Number((await one(db, "select count(*) n from public.expenses")).n);
  const [suggestion] = await app.list(ana);
  assert.deepEqual(suggestion.transaction_ids, ids);

  const { status, body } = await app.accept(ana, suggestion);
  assert.equal(status, 200);
  assert.deepEqual(body.data, { status: "accepted", recurring_id: body.data.recurring_id, linked_transaction_ids: ids });

  const [series, ...others] = await templates(db, ana);
  assert.deepEqual(others, []);
  assert.equal(series.id, body.data.recurring_id);
  const { recurrence_rule: rule } = series;
  assert.deepEqual(
    [series.type, Number(series.amount_cents), series.currency, series.category, series.merchant, series.raw_text, series.account_id,
      series.household_id, series.privacy_scope, ymd(series.date)],
    ["expense", 1599, "EUR", "subscriptions", "Netflix", null, main, null, "full", dates[0]],
  );
  assert.deepEqual(rule, {
    frequency: "monthly", interval: 1, anchor_date: dates[0], reminder: { enabled: true, value: 1, unit: "days" },
    // Also the month nobody paid: it is over, not overdue.
    excluded_dates: months(8),
  });

  assert.equal(Number((await one(db, "select count(*) n from public.expenses")).n), all + 1, "only the series is new");
  assert.deepEqual(await stored(db, ids), before, "no payment changed");
  assert.deepEqual(await links(db, ids), dates.map((slot) => ({ parent_recurring_id: series.id, slot })));
  assert.deepEqual(await ledger(db, series.id), dates.map((slot, index) => ({
    slot, status: "confirmed", paid: ids[index], cents: index < 3 ? 1299 : 1599,
  })));

  // The Recurring page: due next on the real date, nothing overdue, no second suggestion.
  const [listed] = await app.series(ana);
  assert.deepEqual(
    [listed.id, listed.next_occurrence_date, listed.actionable_count, listed.has_history, listed.can_delete],
    [series.id, NEXT, 0, true, true],
  );
  assert.deepEqual(await app.list(ana), []);
  const { reply: history } = await one(db, "select public.list_recurring_occurrences_v2($1, $2, null, 50) reply", [ana, series.id]);
  assert.deepEqual(
    history.items.filter((item) => item.status === "confirmed").map((item) => item.actual_transaction_id).sort(),
    [...ids].sort(),
  );
  // Other devices receive the links.
  const [{ reply: delta }] = await asUser(db, ana, "select public.mobile_sync_pull_v1($1, 0, null, null, 200, true) reply", [ana]);
  assert.equal(JSON.stringify(delta).split(`"parent_recurring_id":"${series.id}"`).length - 1, ids.length);
});

test("a retry or a second device accepts the same series, never another one", async (t) => {
  const db = await fullSchema(t);
  const ana = await createUser(db);
  const ids = await payAll(db, ana, months(4));
  let plan;
  const app = await edge(db, {
    before: async (name, args) => {
      if (name === "accept_recurring_suggestion_v1") plan ??= args.p_plan;
    },
  });
  const [suggestion] = await app.list(ana);
  const first = (await app.accept(ana, suggestion)).body.data;
  const state = async () => [await templates(db, ana), await ledger(db, first.recurring_id), await links(db, ids)];
  const after = await state();

  // The same request again, and one of a device that saw fewer payments.
  for (const again of [suggestion, { id: suggestion.id, transaction_ids: ids.slice(0, 3) }]) {
    const { status, body } = await app.accept(ana, again);
    assert.deepEqual([status, body.data], [200, { status: "already_accepted", recurring_id: first.recurring_id }]);
  }
  // Detected before the first one was stored, written after it.
  const late = (await one(db, "select public.accept_recurring_suggestion_v1($1, null, $2, $3) reply", [ana, ids, plan])).reply;
  assert.deepEqual(late, { status: "already_accepted", recurring_id: first.recurring_id });
  // A dismissal from a device that had not heard of it changes nothing either.
  assert.equal((await app.dismiss(ana, suggestion)).status, 200);
  assert.deepEqual(await state(), after);
});

test("a payment that changes while a suggestion is accepted stops it with nothing written", async (t) => {
  const db = await fullSchema(t);
  const ana = await createUser(db);
  const ids = await payAll(db, ana, months(4));
  const changes = {
    "its amount": "update public.expenses set amount_cents = 9900 where id = $1",
    "its date": "update public.expenses set date = date - 9 where id = $1",
    "deleted": "update public.expenses set deleted_at = now() where id = $1",
    "moved to income": "update public.expenses set type = 'income' where id = $1",
    "made private": "update public.expenses set privacy_scope = 'private' where id = $1",
  };
  for (const [change, sql] of Object.entries(changes)) {
    await db.exec("begin");
    let app = await edge(db, {
      before: async (name) => {
        if (name !== "accept_recurring_suggestion_v1") return;
        await db.query(sql, [ids[1]]);
        await db.exec("savepoint accept");
      },
    });
    const [suggestion] = await app.list(ana);
    const { status, body } = await app.accept(ana, suggestion);
    await db.exec("rollback to savepoint accept");
    assert.deepEqual([status, body.code], [503, "SERVER_ERROR"], `${change}: the app keeps it queued and tries again`);
    assert.deepEqual(await templates(db, ana), []);
    assert.deepEqual((await links(db, ids)).map((link) => link.parent_recurring_id), [null, null, null, null]);
    // The retry detects from what is stored by then.
    app = await edge(db);
    const retried = await app.accept(ana, suggestion);
    assert.deepEqual([retried.status, retried.body.code], [400, "OCCURRENCE_SUGGESTION_UNAVAILABLE"], `${change}: no longer a series`);
    await db.exec("rollback");
  }
});

test("a dismissal is permanent, and wins over a late accept", async (t) => {
  const db = await fullSchema(t);
  const app = await edge(db);
  const ana = await createUser(db);
  const ids = await payAll(db, ana, months(4).slice(0, 3));
  const music = await payAll(db, ana, months(4), { merchant: "Spotify", amount_cents: 999 });
  const [netflix] = (await app.list(ana)).filter((item) => item.merchant === "Netflix");
  const before = await stored(db, [...ids, ...music]);
  assert.deepEqual([(await app.dismiss(ana, netflix)).body.data, (await app.dismiss(ana, netflix)).status], [{ status: "dismissed" }, 200]);
  assert.equal(Number((await one(db, "select count(*) n from public.recurring_suggestion_dismissals")).n), 1);

  const names = async () => (await app.list(ana)).map((item) => item.merchant);
  assert.deepEqual(await names(), ["Spotify"]);
  // Another matching payment, and another price.
  await pay(db, ana, LATEST);
  assert.deepEqual(await names(), ["Spotify"]);
  await db.query("update public.expenses set amount_cents = 1799 where user_id = $1 and merchant = 'Netflix' and date = $2", [ana, LATEST]);
  assert.deepEqual(await names(), ["Spotify"]);
  // The same payments recorded again, as a bank that is connected again does.
  await db.query("update public.expenses set deleted_at = now() where id = any($1)", [ids]);
  await payAll(db, ana, months(4).slice(0, 3));
  assert.deepEqual(await names(), ["Spotify"]);

  const { status, body } = await app.accept(ana, netflix);
  assert.deepEqual([status, body.code], [400, "OCCURRENCE_SUGGESTION_UNAVAILABLE"]);
  // Dismissed on another device between the detection and the write.
  const overlapping = await edge(db, {
    before: async (name) => {
      if (name === "accept_recurring_suggestion_v1") await app.dismiss(ana, { id: music[0], transaction_ids: music });
    },
  });
  const [spotify] = await app.list(ana);
  assert.equal((await overlapping.accept(ana, spotify)).body.code, "OCCURRENCE_SUGGESTION_UNAVAILABLE");
  assert.deepEqual(await templates(db, ana), []);
  assert.deepEqual(await stored(db, music), before.filter(({ row }) => music.includes(row.id)));
});

test("whatever came before the payments on a card, it can be accepted", async (t) => {
  const db = await fullSchema(t);
  const app = await edge(db);
  const accept = async (user, card) => {
    const { status, body } = await app.accept(user, card);
    assert.deepEqual([status, body.code], [200, undefined]);
    assert.deepEqual(await app.list(user), []);
    return body.data.linked_transaction_ids;
  };

  // A series of the same bill that the user stopped, while the payments went on.
  const ana = await createUser(db);
  const paid = await payAll(db, ana, months(36));
  const end = addMonths(LATEST, -21);
  await pay(db, ana, addMonths(LATEST, -30), {
    is_recurring: true, recurrence_rule: { frequency: "monthly", interval: 1, anchor_date: addMonths(LATEST, -30), end_date: end },
  });
  const [bill, ...more] = await app.list(ana);
  assert.deepEqual([more, paid.slice(-bill.transaction_ids.length)], [[], bill.transaction_ids]);
  assert.deepEqual(await accept(ana, bill), paid.slice(-21));

  // Dismissed at its old price, and that is what another subscription costs today.
  const ben = await createUser(db);
  const old = await payAll(db, ben, months(20, addMonths(LATEST, -14)), { amount_cents: 1299 });
  await app.dismiss(ben, old);
  const now = await payAll(db, ben, months(14));
  await payAll(db, ben, months(4), { amount_cents: 1299 });
  const card = (await app.list(ben)).find((item) => item.amount_cents === 1599);
  const { body } = await app.accept(ben, card);
  assert.deepEqual(body.data.linked_transaction_ids, now);

  // Another subscription, paid on the same day for longer.
  const eve = await createUser(db);
  const others = await payAll(db, eve, months(36));
  const own = await payAll(db, eve, months(16), { amount_cents: 999 });
  const [first, second] = await app.list(eve);
  assert.deepEqual([first.amount_cents, second.amount_cents].sort(), [1599, 999]);
  const [cheap, dear] = first.amount_cents === 999 ? [first, second] : [second, first];
  assert.deepEqual((await app.accept(eve, cheap)).body.data.linked_transaction_ids, own);
  assert.deepEqual(await accept(eve, dear), others);
});

test("in a Space only the member's own payments are suggested, and the series continues their split", async (t) => {
  const db = await fullSchema(t);
  const app = await edge(db);
  const [ana, ben, eve] = [await createUser(db), await createUser(db), await createUser(db)];
  const space = await createSpace(db, ana, [ben]);
  const ids = [];
  for (const date of months(3)) ids.push(await paySplit(db, ana, space, date, [ana, ben]));
  // Hers alone, in the same Space.
  await payAll(db, ana, months(3), { household_id: space, privacy_scope: "private", merchant: "Surprise" });
  const before = [await stored(db, ids), await splitsOf(db, ids)];

  assert.deepEqual(await app.list(ben, space), [], "Ben sees none of Ana's payments as his bills");
  assert.deepEqual(await app.list(ana), [], "Personal is another scope");
  assert.deepEqual(await app.list(eve, space), [403, "OCCURRENCE_UNAUTHORIZED"]);
  const items = await app.list(ana, space);
  assert.deepEqual(items.map((item) => item.merchant).sort(), ["Fibre", "Surprise"]);
  const fibre = items.find((item) => item.merchant === "Fibre");
  for (const command of [app.accept, app.dismiss]) {
    assert.deepEqual((await command(eve, fibre, space)).status, 403);
  }
  // Naming someone else's payments accepts nothing and remembers nothing.
  assert.equal((await app.accept(ben, fibre, space)).body.code, "OCCURRENCE_SUGGESTION_UNAVAILABLE");
  await app.dismiss(ben, fibre, space);
  assert.equal(Number((await one(db, "select count(*) n from public.recurring_suggestion_dismissals")).n), 0);

  assert.equal((await app.accept(ana, fibre, space)).status, 200);
  assert.deepEqual([await stored(db, ids), await splitsOf(db, ids)], before, "payments and splits are unchanged");
  const [series] = await templates(db, ana);
  assert.equal(series.household_id, space);
  assert.deepEqual(
    await rows(db, `select l.user_id, l.amount_cents::int as cents from public.expense_split_lines l
      join public.expense_split_groups g on g.id = l.split_group_id where g.id = $1 order by l.amount_cents, l.user_id`, [series.split_group_id]),
    [ana, ben].sort().map((user_id) => ({ user_id, cents: 1500 })),
  );
  assert.equal((await one(db, `select count(*)::int n from public.expense_split_groups g join public.recurring_occurrences o
    on o.id = g.recurring_occurrence_id where o.recurring_id = $1 and g.expense_id = o.actual_transaction_id`, [series.id])).n, 3);
  // Private payments make a private series.
  const surprise = items.find((item) => item.merchant === "Surprise");
  assert.equal((await app.accept(ana, surprise, space)).status, 200);
  assert.deepEqual((await templates(db, ana)).map((row) => row.privacy_scope).sort(), ["full", "private"]);
  assert.deepEqual((await app.series(ben, space)).map((row) => row.merchant), ["Fibre"]);
});

test("a series of a member's payments is not split with someone who left", async (t) => {
  const db = await fullSchema(t);
  const app = await edge(db);
  const [ana, ben, eve] = [await createUser(db), await createUser(db), await createUser(db)];
  const space = await createSpace(db, ana, [ben, eve]);
  for (const date of months(3)) await paySplit(db, ana, space, date, [ana, ben, eve]);
  await db.query("delete from public.household_members where household_id = $1 and user_id = $2", [space, eve]);
  const [fibre] = await app.list(ana, space);
  assert.equal((await app.accept(ana, fibre, space)).status, 200);
  const [series] = await templates(db, ana);
  assert.equal(series.split_group_id, null);
  // Eve is out: she can neither read nor answer suggestions there.
  assert.deepEqual(await app.list(eve, space), [403, "OCCURRENCE_UNAUTHORIZED"]);
});

test("payments the members have settled are linked and released without a change to what anyone owes", async (t) => {
  const db = await fullSchema(t);
  const app = await edge(db);
  const [ana, ben] = [await createUser(db), await createUser(db)];
  const space = await createSpace(db, ana, [ben]);
  const dates = months(4);
  const ids = [];
  for (const date of dates) ids.push(await paySplit(db, ana, space, date, [ana, ben]));
  const owed = async (user, other) => (await asUser(db, user,
    "select public.households_get_settlement_calculation_v3($1, $2, 'EUR') reply", [space, other]))[0].reply;
  const { snapshot_token: token } = await owed(ben, ana);
  // Three of Ben's four parts.
  const [{ reply }] = await asUser(db, ben, "select public.households_settle_amount_and_notify_v2($1, $2, 'to_member', 4500, 'EUR', $3, $4) reply",
    [space, ana, token, newId()]);
  assert.deepEqual([reply.status, reply.current_net_cents], ["applied", 1500]);

  const state = async () => [await stored(db, ids), await splitsOf(db, ids), await owed(ana, ben), await owed(ben, ana)];
  const before = await state();
  const [suggestion] = await app.list(ana, space);
  const { body } = await app.accept(ana, suggestion, space);
  assert.deepEqual(body.data.linked_transaction_ids, ids);
  assert.deepEqual(await state(), before);
  // Undo of a payment the series recorded would be refused here, as it deletes it. This one only lets it go.
  await unconfirm(db, ana, body.data.recurring_id, dates[0]);
  assert.deepEqual(await state(), before);
  assert.equal((await removeSeries(db, ana, body.data.recurring_id)).success, true);
  assert.deepEqual(await state(), before);
});

test("undoing or deleting a linked payment never makes an old date due", async (t) => {
  const db = await fullSchema(t);
  const app = await edge(db);
  const ana = await createUser(db);
  const dates = months(5);
  const ids = await payAll(db, ana, dates.slice(0, 1), { merchant: "NETFLIX.COM", user_overrides: { category: "subscriptions" } });
  ids.push(...await payAll(db, ana, dates.slice(1)));
  const whole = () => rows(db, "select to_jsonb(e) - array['updated_at', 'sync_revision'] as row from public.expenses e where id = $1", [ids[0]]);
  const before = await whole();
  const [suggestion] = await app.list(ana);
  const series = (await app.accept(ana, suggestion)).body.data.recurring_id;
  const due = async () => {
    const [listed] = await app.series(ana);
    const { reply } = await one(db, "select public.list_recurring_occurrences_v2($1, $2, null, 50) reply", [ana, series]);
    return [listed.next_occurrence_date, listed.actionable_count, reply.items.map((item) => item.scheduled_occurrence_date).reverse()];
  };
  assert.deepEqual(await due(), [NEXT, 0, [...dates, NEXT]]);

  // Undone: an ordinary transaction again, exactly as it was.
  assert.equal((await unconfirm(db, ana, series, dates[0])).detached_transaction_id, ids[0]);
  assert.deepEqual(await whole(), before);
  assert.deepEqual(await due(), [NEXT, 0, [...dates.slice(1), NEXT]]);
  assert.deepEqual(await app.list(ana), [], "one payment less is no new suggestion");
  await assert.rejects(unconfirm(db, ana, series, dates[0]), /OCCURRENCE_NOT_CONFIRMED/);

  // Deleted like any transaction, and restored; deleted for good, as with its wallet.
  const remove = (deleted) => db.query("update public.expenses set deleted_at = $2, deleted_reason = $3 where id = $1",
    [ids[1], deleted ? new Date() : null, deleted ? "user_deleted" : null]);
  await remove(true);
  assert.deepEqual(await due(), [NEXT, 0, [...dates.slice(2), NEXT]]);
  await remove(false);
  assert.deepEqual(await due(), [NEXT, 0, [...dates.slice(1), NEXT]]);
  assert.deepEqual((await links(db, [ids[1]]))[0], { parent_recurring_id: series, slot: dates[1] });
  await db.query("delete from public.expenses where id = $1", [ids[2]]);
  assert.deepEqual(await due(), [NEXT, 0, [dates[1], ...dates.slice(3), NEXT]]);

  // A payment the series itself recorded: Undo deletes it, and its date is due again.
  const recorded = await confirm(db, ana, series, NEXT);
  const paid = recorded.transaction.id;
  assert.equal((await due())[0], addMonths(LATEST, 2));
  await unconfirm(db, ana, series, NEXT);
  assert.notEqual((await one(db, "select deleted_at from public.expenses where id = $1", [paid])).deleted_at, null);
  assert.equal((await due())[0], NEXT);
});

test("a linked payment is still edited like any transaction, and the ledger follows it", async (t) => {
  const db = await fullSchema(t);
  const app = await edge(db);
  const ana = await createUser(db);
  const ids = await payAll(db, ana, months(4));
  const [suggestion] = await app.list(ana);
  const series = (await app.accept(ana, suggestion)).body.data.recurring_id;
  const recorded = async () => (await rows(db, `select paid_date::text as paid, amount_cents::int as cents
    from public.recurring_occurrences where recurring_id = $1 and actual_transaction_id = $2`, [series, ids[3]]))[0];

  await db.query("update public.expenses set amount_cents = 1799, date = date - 1, category = 'streaming' where id = $1", [ids[3]]);
  assert.deepEqual(await recorded(), { paid: ymd(Date.parse(LATEST) - DAY), cents: 1799 });
  assert.equal((await links(db, ids)).every((row) => row.parent_recurring_id === series), true);
  // An amount the ledger cannot hold never fails the edit.
  await db.query("update public.expenses set amount_cents = 0 where id = $1", [ids[3]]);
  assert.equal((await recorded()).cents, 1799);
});

test("a linked payment and its series part when either moves to where the other's readers are not", async (t) => {
  const db = await fullSchema(t);
  const app = await edge(db);
  const [ana, ben] = [await createUser(db), await createUser(db)];
  const space = await createSpace(db, ana, [ben]);
  const accept = async (merchant) => {
    const ids = await payAll(db, ana, months(4), { merchant, raw_text: merchant });
    const suggestion = (await app.list(ana)).find((item) => item.merchant === merchant);
    return { ids, series: (await app.accept(ana, suggestion)).body.data.recurring_id };
  };
  const linked = async ({ ids, series }) =>
    (await links(db, ids)).filter((row) => row.parent_recurring_id === series).length;
  const inLedger = async ({ series }) => (await ledger(db, series)).length;
  const move = (ids, change) => db.query(`update public.expenses set ${change} where id = any($1)`, [ids]);

  // One payment moved to the Space: ordinary there, and its date does not become due.
  const music = await accept("Spotify");
  await move([music.ids[1]], `household_id = '${space}'`);
  assert.deepEqual([await linked(music), await inLedger(music)], [3, 3]);
  assert.deepEqual(await links(db, [music.ids[1]]), [{ parent_recurring_id: null, slot: null }]);
  const [listed] = await app.series(ana);
  assert.deepEqual([listed.next_occurrence_date, listed.actionable_count], [NEXT, 0]);

  // The series moved to the Space: Ben reads it, not the Personal payments.
  const video = await accept("Netflix");
  await move([video.series], `household_id = '${space}'`);
  assert.deepEqual([await linked(video), await inLedger(video)], [0, 0]);
  const history = await one(db, "select public.list_recurring_occurrences_v2($1, $2, null, 50) reply", [ben, video.series]);
  assert.deepEqual(history.reply.items.map((item) => item.status), ["pending"]);
  assert.deepEqual((await app.list(ana)).map((item) => item.merchant), [], "its payments are not suggested again");

  // Nor one that is hidden or deleted at that time and comes back later.
  const clinic = await accept("Clinic");
  const removed = (ids, reason) => db.query("update public.expenses set deleted_at = $2, deleted_reason = $3 where id = any($1)",
    [ids, reason && new Date(), reason]);
  await removed([clinic.ids[1]], "bank_account_inactive");
  await removed([clinic.ids[2]], "user_deleted");
  await move([clinic.series], `household_id = '${space}'`);
  assert.deepEqual(await inLedger(clinic), 0);
  await removed(clinic.ids, null);
  assert.deepEqual([await linked(clinic), await inLedger(clinic)], [0, 0]);

  // Both moved together, as when a Space is dissolved: nothing changes.
  const gym = await accept("Gym");
  await move([gym.series, ...gym.ids], `household_id = '${space}'`);
  assert.deepEqual([await linked(gym), await inLedger(gym)], [4, 4]);
  // Hidden from the other members afterwards: the payments stay as private as they were.
  await move(gym.ids.slice(0, 2), "privacy_scope = 'private'");
  assert.deepEqual([await linked(gym), await inLedger(gym)], [2, 2]);
});

test("renaming the series leaves the payments it linked as they were", async (t) => {
  const db = await fullSchema(t);
  const app = await edge(db);
  const ana = await createUser(db);
  const ids = await payAll(db, ana, months(4));
  const before = await stored(db, ids);
  const series = (await app.accept(ana, (await app.list(ana))[0])).body.data.recurring_id;
  const recorded = (await confirm(db, ana, series, NEXT)).transaction.id;
  await db.query("update public.expenses set merchant = 'Netflix Premium' where id = $1", [series]);
  // Nor does "this is not that company" for the series mark them.
  await db.query(`update public.expenses set user_overrides = user_overrides || '{"merchant_auto_resolution_blocked": true}' where id = $1`, [series]);
  assert.deepEqual(await stored(db, ids), before);
  assert.equal((await one(db, "select merchant from public.expenses where id = $1", [recorded])).merchant, "Netflix Premium", "its own payments follow it");
  // Renaming a payment from the transaction list renames that payment.
  await db.query(`select public.bulk_update_transactions($1, array[$2::uuid], null, null, '{"merchant": "NETFLIX"}')`, [ana, ids[0]]);
  const names = await rows(db, "select merchant from public.expenses where id = any($1) order by date", [[...ids, series]]);
  assert.deepEqual(names.map((row) => row.merchant).sort(), ["NETFLIX", "Netflix", "Netflix", "Netflix", "Netflix Premium"]);
  assert.equal((await links(db, ids)).every((row) => row.parent_recurring_id === series), true);
});

test("a series that only links older payments can be deleted, and does not come back", async (t) => {
  const db = await fullSchema(t);
  const app = await edge(db);
  const ana = await createUser(db);
  const ids = await payAll(db, ana, months(4));
  const before = [await stored(db, ids), await links(db, ids)];
  const [suggestion] = await app.list(ana);
  const series = (await app.accept(ana, suggestion)).body.data.recurring_id;

  assert.deepEqual(await removeSeries(db, ana, series), { success: true, deleted: true, deletedOccurrenceTransactionCount: 0 });
  assert.deepEqual([await stored(db, ids), await links(db, ids)], before);
  assert.deepEqual([await templates(db, ana), await ledger(db, series), await app.list(ana)], [[], [], []]);
  assert.equal((await app.accept(ana, suggestion)).body.code, "OCCURRENCE_SUGGESTION_UNAVAILABLE", "a queued accept does not return it");

  // Also while its next payment is late, and when the user has deleted the payments themselves.
  const [late, gone] = [["Late", months(4, addMonths(LATEST, -1))], ["Gone", months(4)]];
  for (const [merchant, dates] of [late, gone]) {
    const paid = await payAll(db, ana, dates, { merchant });
    const id = (await app.accept(ana, (await app.list(ana))[0])).body.data.recurring_id;
    if (merchant === "Gone") {
      await db.query("update public.expenses set deleted_at = now(), deleted_reason = 'user_deleted' where id = any($1)", [paid]);
    }
    const [listed] = await app.series(ana);
    assert.deepEqual([listed.actionable_count, listed.has_history, listed.can_delete], [merchant === "Late" ? 1 : 0, true, true], merchant);
    assert.equal((await removeSeries(db, ana, id)).success, true, merchant);
    assert.deepEqual([await templates(db, ana), await app.list(ana)], [[], []], merchant);
  }

  // From its first own payment on, a series is stopped instead.
  await payAll(db, ana, months(4), { merchant: "Spotify", amount_cents: 999 });
  const [music] = await app.list(ana);
  const spotify = (await app.accept(ana, music)).body.data.recurring_id;
  for (const act of [
    () => confirm(db, ana, spotify, NEXT, 999),
    () => db.query("select public.skip_recurring_occurrence_v1($1, $2, $3)", [ana, spotify, NEXT]),
  ]) {
    await db.exec("begin");
    await act();
    const [listed] = await app.series(ana);
    assert.deepEqual([listed.has_history, listed.can_delete], [true, false]);
    assert.equal((await removeSeries(db, ana, spotify)).code, "RECURRING_HAS_HISTORY");
    assert.equal((await ledger(db, spotify)).length, 5);
    await db.exec("rollback");
  }
});

test("a series someone made by hand is deleted and stopped as before", async (t) => {
  const db = await fullSchema(t);
  const app = await edge(db);
  const ana = await createUser(db);
  const rule = (anchor) => ({ frequency: "monthly", interval: 1, anchor_date: anchor });
  const due = await pay(db, ana, LATEST, { is_recurring: true, recurrence_rule: rule(LATEST), merchant: "Rent" });
  const ahead = await pay(db, ana, NEXT, { is_recurring: true, recurrence_rule: rule(NEXT), merchant: "Gym" });
  const flags = Object.fromEntries((await app.series(ana)).map((row) => [row.id, [row.has_history, row.can_delete]]));
  assert.deepEqual(flags, { [due]: [true, false], [ahead]: [false, true] });
  assert.equal((await removeSeries(db, ana, due)).code, "RECURRING_HAS_HISTORY");
  assert.equal((await removeSeries(db, ana, ahead)).success, true);
});

test("a series hides its own bill, also once it is confirmed, and no other one of the payee", async (t) => {
  const db = await fullSchema(t);
  const app = await edge(db);
  const ana = await createUser(db);
  const byHand = (anchor, extra) =>
    pay(db, ana, anchor, { is_recurring: true, recurrence_rule: { frequency: "monthly", interval: 1, anchor_date: anchor }, ...extra });
  // Recorded four times before the user made a series of it.
  await payAll(db, ana, months(5).slice(0, 4));
  const series = await byHand(LATEST);
  assert.deepEqual(await app.list(ana), []);
  await confirm(db, ana, series, LATEST);
  assert.deepEqual((await ledger(db, series)).map(({ slot, status }) => [slot, status]), [[LATEST, "confirmed"]]);
  assert.deepEqual(await app.list(ana), []);
  // Confirmed at about the amount that the bank records as well.
  const gym = { merchant: "Gym", raw_text: "Gym", category: "health" };
  await payAll(db, ana, months(5), gym);
  const club = await byHand(months(2)[0], { ...gym, amount_cents: 1500 });
  for (const date of months(2)) await confirm(db, ana, club, date, 1500);
  assert.deepEqual(await app.list(ana), []);

  // Two bills of one company on the same days, at alike amounts.
  const company = { merchant: "Stadtwerke", raw_text: "Stadtwerke", category: "utilities" };
  const water = await payAll(db, ana, months(5), { ...company, amount_cents: 7000 });
  const power = [];
  for (const [index, date] of months(5).entries()) {
    power.push(await pay(db, ana, date, { ...company, amount_cents: [6412, 7198, 5984, 8020, 6655][index] }));
  }
  const shown = await app.list(ana);
  const paidBy = (ids) => shown.find((item) => ids.includes(item.id));
  assert.deepEqual([shown.length, paidBy(water)?.transaction_ids, paidBy(power)?.transaction_ids], [2, water, power]);
  assert.equal((await app.accept(ana, paidBy(water))).status, 200);
  assert.deepEqual((await app.list(ana)).map((item) => item.transaction_ids), [power]);
});

test("a schedule on the last day of the month stays on it", async (t) => {
  const db = await fullSchema(t);
  const app = await edge(db);
  const ana = await createUser(db);
  const now = new Date();
  // Whatever today is, the last day of the month before it is over.
  const lastDays = [5, 4, 3, 2, 1].map((ago) => ymd(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1 - ago, 0)));
  const ids = await payAll(db, ana, lastDays, { type: "income", category: "salary", merchant: "Employer", amount_cents: 310000 });
  const [salary] = await app.list(ana);
  // Late in a month its salary may be "overdue"; it is a series all the same.
  assert.deepEqual(salary.transaction_ids, ids);
  await app.accept(ana, salary);
  const [series] = await templates(db, ana);
  assert.equal(series.recurrence_rule.anchor_date.slice(8), "31");
  assert.equal(series.type, "income");
  assert.deepEqual((await ledger(db, series.id)).map((row) => row.slot), lastDays);
  const [listed] = await app.series(ana);
  assert.equal(listed.next_occurrence_date, ymd(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0)));
});

test("bank sync leaves payments in the user's own series and adds no second one", async (t) => {
  const db = await fullSchema(t);
  const app = await edge(db);
  const ana = await createUser(db);
  const bank = await bankAccount(db, ana);
  const dates = months(3);
  const ids = [];
  for (const [index, date] of dates.entries()) ids.push(await pay(db, ana, date, bank.row(`netflix-${index}`)));
  const [suggestion] = await app.list(ana);
  const series = (await app.accept(ana, suggestion)).body.data.recurring_id;
  const before = [await stored(db, ids), await links(db, ids)];
  const known = await one(db, "select public.bank_payments_in_own_series_v1($1, $2) as ids", [ana, ["netflix-0", "netflix-2", "other"]]);
  assert.deepEqual(known.ids.sort(), ["netflix-0", "netflix-2"]);

  // A stream the bank reported in the same moment names the same payments.
  const stream = await pay(db, ana, dates[0], {
    is_recurring: true, recurrence_rule: { frequency: "monthly", interval: 1, anchor_date: dates[0] }, provider_fields: {
      source: "plaid_recurring_template", bank_account_id: bank.id, transaction_ids: ["netflix-0", "netflix-1", "netflix-2"],
    },
  });
  await db.query("select public.reconcile_bank_recurring_occurrences_for_sync_v1($1, $2, $3)", [ana, [stream], [bank.id]]);
  assert.deepEqual([await stored(db, ids), await links(db, ids)], before, "the sync goes on and the links stay");
  assert.equal((await ledger(db, series)).length, 3);
});

test("next to a series of the bank, another bill of that price is suggested", async (t) => {
  const db = await fullSchema(t);
  const app = await edge(db);
  const ana = await createUser(db);
  const bank = await bankAccount(db, ana);
  const booked = async (dates, name) => {
    const ids = [];
    for (const [index, date] of dates.entries()) ids.push(await pay(db, ana, date, bank.row(`${name}-${index}`)));
    return ids;
  };
  // The bank found one of two equal bills a month.
  const dates = months(4);
  await booked(dates, "first");
  const stream = await pay(db, ana, dates[0], {
    is_recurring: true, recurrence_rule: { frequency: "monthly", interval: 1, anchor_date: dates[0] }, provider_fields: {
      source: "plaid_recurring_template", bank_account_id: bank.id, transaction_ids: dates.map((_, index) => `first-${index}`),
    },
  });
  await db.query("select public.reconcile_bank_recurring_occurrences_for_sync_v1($1, $2, $3)", [ana, [stream], [bank.id]]);
  assert.deepEqual((await ledger(db, stream)).map(({ status }) => status), dates.map(() => "confirmed"));
  assert.deepEqual(await app.list(ana), []);
  const second = await booked(dates.slice(0, 3).map((date) => ymd(Date.parse(date) + 14 * DAY)), "second");
  assert.deepEqual((await app.list(ana)).map((item) => item.transaction_ids), [second]);
});

test("a data reset forgets the dismissals of what it erases, deleting the account all of them", async (t) => {
  const db = await fullSchema(t);
  const app = await edge(db);
  const [ana, ben] = [await createUser(db), await createUser(db)];
  const space = await createSpace(db, ben, [ana]);
  for (const household of [undefined, space]) {
    await payAll(db, ana, months(3), { household_id: household ?? null });
    const [suggestion] = await app.list(ana, household);
    assert.equal((await app.dismiss(ana, suggestion, household)).status, 200);
  }
  const left = () => rows(db, "select household_id from public.recurring_suggestion_dismissals where user_id = $1", [ana]);
  assert.equal((await left()).length, 2);
  await db.query("update public.users set financial_data_reset_at = now() where id = $1", [ana]);
  assert.deepEqual(await left(), [{ household_id: space }]);
  await db.query("delete from auth.users where id = $1", [ana]);
  assert.deepEqual(await left(), []);
});

test("a dismissal follows its payments out of a deleted Space", async (t) => {
  const db = await fullSchema(t);
  const app = await edge(db);
  const [ana, ben] = [await createUser(db), await createUser(db)];
  const space = await createSpace(db, ben, [ana]);
  await payAll(db, ana, months(4).slice(0, 3), { household_id: space });
  const [suggestion] = await app.list(ana, space);
  assert.equal((await app.dismiss(ana, suggestion, space)).status, 200);
  await asUser(db, ben, `select public.delete_household('${space}')`);
  await pay(db, ana, LATEST);
  assert.equal((await one(db, "select count(*)::int n from public.expenses where user_id = $1 and household_id is null", [ana])).n, 4);
  assert.deepEqual(await app.list(ana), []);
});

test("clients cannot read or write any of it directly", async (t) => {
  const db = await fullSchema(t);
  const ana = await createUser(db);
  const ids = await payAll(db, ana, months(3));
  for (const sql of [
    "select * from public.recurring_suggestion_dismissals",
    `select public.list_recurring_suggestion_evidence_v1('${ana}')`,
    `select public.accept_recurring_suggestion_v1('${ana}', null, array['${ids[0]}']::uuid[])`,
    `select public.dismiss_recurring_suggestion_v1('${ana}', null, array['${ids[0]}']::uuid[])`,
    `select public.bank_payments_in_own_series_v1('${ana}', array['x'])`,
    `select public.detach_linked_recurring_payments_v1('${ids[0]}')`,
  ]) {
    await assert.rejects(asUser(db, ana, sql), /permission denied/, sql);
  }
  assert.equal(TODAY >= LATEST, true);
});
