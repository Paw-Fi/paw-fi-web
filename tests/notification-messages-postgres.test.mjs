// What people read on their phone. The real jobs, triggers and both real
// senders run in-process on the whole shipped schema (push-world.mjs); only
// Firebase and the clock are stand-ins. All names and amounts are made up.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createSpace, grantPlus, newId } from "./full-schema-postgres.mjs";
import { MINUTE, world as pushWorld } from "./push-world.mjs";

const THREE_DAYS_AGO = "2026-12-26";
const YESTERDAY = "2026-12-28";
const TODAY = "2026-12-29";
const STATEMENT = "SEPA DD DE89370400440532013000 REF 4711";

async function world(t) {
  const w = await pushWorld(t);
  w.on = (time) => w.at(Date.parse(time));
  w.on(`${TODAY}T09:05:00Z`);
  /** The database webhooks of all new events, and the pushes they send. */
  w.deliver = async () => {
    await w.webhooks();
    w.received();
    return w.last;
  };
  /** Both recurring jobs, as cron runs them, and what they make people receive. */
  w.recurring = async () => {
    await w.rows("select public.check_recurring_reminders(now())");
    await w.rows("select public.enqueue_recurring_overdue_confirmation_nudges_v1()");
    return w.deliver();
  };
  /** Somebody with a phone who is known to others by this name. */
  w.member = async (name, options) => {
    const id = await w.person(name, options);
    await w.rows("update public.users set full_name = $2 where id = $1", [id, name]);
    return id;
  };
  /** A recurring item due on `day`, monthly and without a reminder before. */
  w.series = (user, day, { rule = {}, ...fields } = {}) =>
    w.log(user, {
      date: day, amount_cents: 1000, raw_text: null, is_recurring: true,
      recurrence_rule: { frequency: "monthly", interval: 1, anchor_date: day, ...rule },
      ...fields,
    });
  w.event = (space, user, type, payload) => w.rows(
    "insert into public.notification_events(household_id, user_id, event_type, payload) values ($1, $2, $3, $4)",
    [space, user, type, payload],
  );
  return w;
}

const reminder = (value, unit = "days", rule = {}) => ({ rule: { reminder: { enabled: true, value, unit }, ...rule } });
const text = ({ notification: { title, body } }) => `${title}\n${body}`;
/** The push of one person or about one item, or the only one. */
const one = (pushes, who) => {
  const mine = pushes.filter(({ token, data }) => !who || token === who || data.expense_id === who);
  assert.equal(mine.length, 1, pushes.map(text).join("\n\n"));
  return mine[0];
};
const says = (push, ...parts) => {
  for (const part of parts) assert.ok(text(push).includes(part), `“${part}” is missing in:\n${text(push)}`);
};
const hides = (push, ...parts) => {
  for (const part of parts) assert.ok(!JSON.stringify(push).includes(part), `“${part}” is in:\n${JSON.stringify(push)}`);
};

// Recurring payments, income and reminders

test("payments that need attention at the same time can be told apart", async (t) => {
  const w = await world(t);
  const ana = await w.person("ana");
  const netflix = await w.series(ana, TODAY, { merchant: "Netflix", amount_cents: 1299, ...reminder(0) });
  const rent = await w.series(ana, TODAY, { raw_text: "Flat rent", amount_cents: 80000, category: "rent", ...reminder(0) });

  // Due today: a push each, which names its own and opens it.
  const due = await w.recurring();
  assert.equal(due.length, 2);
  for (const [series, name, amount] of [[netflix, "Netflix", "€12.99"], [rent, "Flat rent", "€800"]]) {
    const push = one(due, series);
    assert.ok(push.notification.title.includes(name), text(push));
    says(push, amount, "today");
    assert.equal(push.data.deep_link, `moneko://recurring/${series}?occurrence_date=${TODAY}`);
  }
  assert.notEqual(due[0].apns.headers["apns-collapse-id"], due[1].apns.headers["apns-collapse-id"]);

  // Still open on the next day: one push that names both and opens the list.
  w.on("2026-12-30T09:05:00Z");
  const late = one(await w.recurring());
  says(late, "2 recurring items", "Flat rent, Netflix\n");
  assert.equal(late.data.deep_link, "moneko://recurring");
  hides(late, netflix, rent);
  assert.deepEqual(w.reports, []);
});

test("several contracts with one company stay apart, also at the same price and on the same day", async (t) => {
  const w = await world(t);
  const [ana, ben] = [await w.person("ana"), await w.person("ben")];
  const contract = (user, fields) => w.series(user, TODAY, { merchant: "Vodafone", amount_cents: 3000, ...reminder(0), ...fields });
  const mobile = await contract(ana, { raw_text: "Mum’s phone" });
  const home = await contract(ana, { raw_text: "Home internet" });
  // Nobody wrote down what these two are for.
  for (const amount_cents of [2000, 3000]) await contract(ben, { amount_cents });

  const due = await w.recurring();
  assert.equal(due.length, 4);
  for (const [series, name] of [[mobile, "Vodafone (Mum’s phone)"], [home, "Vodafone (Home internet)"]])
    assert.ok(one(due, series).notification.title.includes(name), text(one(due, series)));

  w.on("2026-12-30T09:05:00Z");
  const late = await w.recurring();
  says(one(late, "ana"), "2 recurring items", "Vodafone (Home internet)", ", ", "Vodafone (Mum’s phone)");
  says(one(late, "ben"), "2 recurring items", "Vodafone ×2\n");
});

test("before, on and after its day a payment keeps its name and amount, and nothing claims it was paid", async (t) => {
  const w = await world(t);
  const amounts = { Netflix: "€12.99", Gym: "€30", Cleaner: "€45" };
  for (const [name, amount_cents, when] of [
    ["Netflix", 1299, reminder(2)],
    ["Gym", 3000, reminder(0)],
    ["Cleaner", 4500, reminder(3, "hours", { due_time: "18:00:00" })],
  ])
    await w.series(await w.person(name), TODAY, { merchant: name, amount_cents, ...when });
  const day = async (time) => {
    w.on(time);
    const pushes = await w.recurring();
    for (const push of pushes) {
      assert.deepEqual([push.data.type, push.data.occurrence_date], ["expense", TODAY]);
      assert.ok(push.notification.title.includes(push.token), text(push));
      says(push, amounts[push.token]);
    }
    return pushes;
  };
  const asksToConfirm = /confirm/i;

  const early = one(await day("2026-12-27T09:05:00Z"), "Netflix");
  says(early, "in 2 days");
  assert.doesNotMatch(text(early), asksToConfirm);

  const due = one(await day("2026-12-29T09:05:00Z"), "Gym");
  says(due, "today");
  assert.match(text(due), asksToConfirm);

  // Hours before: still ahead, on the same day.
  const later = one(await day("2026-12-29T15:05:00Z"), "Cleaner");
  says(later, "today");
  assert.doesNotMatch(text(later), asksToConfirm);

  for (const [time, when] of [["2026-12-30T09:05:00Z", "yesterday"], ["2027-01-01T09:05:00Z", "3 days ago"]]) {
    const pushes = await day(time);
    assert.equal(pushes.length, 3);
    for (const push of pushes) {
      says(push, when);
      assert.match(text(push), asksToConfirm);
      assert.doesNotMatch(text(push), /overdue|late|missed|forgot|urgent|!/i);
    }
  }
  assert.deepEqual(w.reports, []);
});

test("income is something that arrives, a reminder something to do, and neither shows an amount it does not have", async (t) => {
  const w = await world(t);
  await w.series(await w.person("ana"), TODAY, {
    raw_text: "Salary", type: "income", category: "salary", amount_cents: 250000, ...reminder(0),
  });
  await w.series(await w.person("ben"), TODAY, {
    raw_text: "Renew passport", amount_cents: 0, ...reminder(0, "days", { is_reminder: true }),
  });
  for (const [time, when] of [["2026-12-29T09:05:00Z", "today"], ["2026-12-30T09:05:00Z", "yesterday"], ["2027-01-01T09:05:00Z", "3 days ago"]]) {
    w.on(time);
    const pushes = await w.recurring();
    assert.equal(pushes.length, 2);
    const income = one(pushes, "ana");
    says(income, "Salary", "€2,500", when);
    assert.equal(income.data.type, "income");
    assert.doesNotMatch(text(income), /paid|due|payment/i);
    const task = one(pushes, "ben");
    assert.equal(task.notification.title, "Renew passport");
    says(task, when);
    assert.doesNotMatch(text(task), /€|\$|0\.00|paid|payment|confirm|null/i);
  }
});

test("a recurring payment goes by what people call it, never by a long note, bank text or a number", async (t) => {
  const w = await world(t);
  const TRANSFER = "SEPA LASTSCHRIFT ERIKA EXAMPLE";
  const fromBank = { provider_fields: { source: "plaid_recurring_template", template_fields: { raw_text: TRANSFER } } };
  const cases = {
    merchant: [{ merchant: "Netflix" }, "Netflix"],
    "merchant and description": [{ merchant: "Acme", raw_text: "Office chairs" }, "Acme (Office chairs)"],
    "merchant in the description": [{ merchant: "netflix", raw_text: "Netflix family plan" }, "Netflix family plan"],
    "description in the merchant": [{ merchant: "Spotify AB", raw_text: "Spotify" }, "Spotify AB"],
    "a note": [{ merchant: "Gym", raw_text: "Secret: cancel before anybody sees what this costs" }, "Gym"],
    description: [{ raw_text: "Hausratversicherung für die Wohnung am Bahnhof" }, "Hausratversicherung für die Wohnung am…"],
    category: [{ category: "rent" }, "Rent"],
    "known to the bank": [{ ...fromBank, merchant: "City Power", raw_text: TRANSFER }, "City Power"],
    "unknown to the bank": [{ ...fromBank, raw_text: TRANSFER, category: "utilities" }, "Utilities"],
    "bank text of an older app": [{ provider_fields: { source: "plaid_recurring_template" }, raw_text: TRANSFER, category: "rent" }, "Rent"],
    "renamed since the bank named it": [{ ...fromBank, raw_text: "Flat rent" }, "Flat rent"],
    // An imported file has no merchants: the apps store its text as one.
    imported: [{ merchant: STATEMENT, raw_text: STATEMENT, category: "utilities" }, "Utilities"],
    card: [{ merchant: "Tesco 4111 1111 1111 1111", category: "groceries" }, "Groceries"],
    "other digits": [{ raw_text: "حساب ٠١٢٣٤٥٦٧٨٩", category: "utilities" }, "Utilities"],
  };
  for (const [name, [fields]] of Object.entries(cases)) await w.series(await w.person(name), THREE_DAYS_AGO, fields);
  const pushes = await w.recurring();
  assert.equal(pushes.length, Object.keys(cases).length);
  for (const [name, [, called]] of Object.entries(cases)) {
    const push = one(pushes, name);
    assert.ok(push.notification.title.includes(called), `${name}: ${text(push)}`);
    says(push, "€10");
    hides(push, "Secret", "SEPA", "ERIKA", "DE89", "REF 4711", "4111 1111", "٠١٢٣");
  }
});

test("the text counts the days on the recipient's own calendar and speaks their language", async (t) => {
  const w = await world(t);
  // 9:05 on December 30 in Auckland is still December 29 in UTC.
  const people = { en: ["today", "€12.99"], de: ["heute", "12,99\u00a0€"], ja: ["今日", "€12.99"], zh_TW: ["今天", "€12.99"] };
  for (const language of Object.keys(people)) {
    const id = await w.person(language, { language, zone: "Pacific/Auckland" });
    await w.series(id, "2026-12-30", { merchant: "Netflix", amount_cents: 1299, ...reminder(0) });
  }
  w.on("2026-12-29T20:05:00Z");
  const pushes = await w.recurring();
  assert.equal(pushes.length, 4);
  for (const [language, [today, amount]] of Object.entries(people)) {
    const push = one(pushes, language);
    says(push, "Netflix", amount);
    assert.ok(text(push).toLowerCase().includes(today), text(push));
  }
});

test("in a Space everybody who may see the item reads its name; a private one stays with its owner", async (t) => {
  const w = await world(t);
  const [ana, ben, eve] = [await w.person("ana"), await w.person("ben"), await w.person("eve")];
  const flat = await createSpace(w.db, ana, [ben], "Flat 4");
  await createSpace(w.db, eve, [], "Elsewhere");
  await w.series(ana, YESTERDAY, { merchant: "Fibernet", household_id: flat, privacy_scope: "full" });
  await w.series(ana, YESTERDAY, { merchant: "Jeweller", household_id: flat, privacy_scope: "private" });
  const pushes = await w.recurring();
  assert.deepEqual(pushes.map(({ token }) => token).sort(), ["ana", "ben"]);
  for (const push of pushes) assert.equal(push.data.household_id, flat);
  says(one(pushes, "ben"), "Fibernet", "Shared in Flat 4.");
  hides(one(pushes, "ben"), "Jeweller");
  // Not all of it is shared, so nothing says so.
  says(one(pushes, "ana"), "Fibernet", "Jeweller");
  hides(one(pushes, "ana"), "Shared in");

  // The same for a private one on its own.
  await w.series(ben, TODAY, { merchant: "Surprise party", household_id: flat, privacy_scope: "balances_only", ...reminder(0) });
  const own = one(await w.recurring());
  says(own, "Surprise party", "€10");
  assert.deepEqual([own.token, own.data.household_id], ["ben", flat]);
  hides(own, "Shared in");
});

test("a day that was due before the series changed goes by the name and amount it had then", async (t) => {
  const w = await world(t);
  const [ana, ben] = [await w.person("ana"), await w.person("ben")];
  w.on("2026-11-20T10:00:00Z");
  for (const user of [ana, ben])
    await w.series(user, "2026-11-28", { merchant: "Old Gym", raw_text: "Old Gym", amount_cents: 2000, category: "subscriptions" });
  await w.series(ben, "2026-11-28", { merchant: "Netflix", amount_cents: 1299 });
  w.on(`${TODAY}T08:00:00Z`);
  await w.rows("update public.expenses set merchant = 'New Gym', raw_text = 'New Gym', amount_cents = 3500 where merchant = 'Old Gym'");
  assert.equal((await w.rows("select distinct series_id from public.recurring_series_terms")).length, 2, "the edit has to keep the earlier terms");
  w.on(`${TODAY}T09:05:00Z`);
  const pushes = await w.recurring();
  says(one(pushes, "ana"), "Old Gym", "€20", "yesterday");
  says(one(pushes, "ben"), "Old Gym, Netflix\n");
  for (const push of pushes) hides(push, "New Gym", "€35");

  // Without the earlier terms nobody is told the current ones instead.
  await w.rows("update public.notification_events set is_sent = false, sent_at = null");
  w.intercept = ({ name }) => (name === "recurring_series_terms" ? { data: null, error: { message: "offline" } } : undefined);
  w.wait(11 * MINUTE);
  await w.fallback();
  assert.equal(w.last.length, 2);
  says(one(w.last, "ana"), "Subscriptions", "yesterday");
  for (const push of w.last) hides(push, "New Gym", "€35");
});

// Delivery

test("the worker that takes over says exactly what the first sender says, in its place", async (t) => {
  const w = await world(t);
  const [ana, ben] = [await w.member("Ana", { language: "fr" }), await w.member("Ben", { language: "ja" })];
  const flat = await createSpace(w.db, ana, [ben], "Flat 4");
  await w.series(ana, YESTERDAY, { merchant: "Netflix", household_id: flat, privacy_scope: "full" });
  await w.series(ben, YESTERDAY, { merchant: "Fibernet", household_id: flat, privacy_scope: "private" });
  const tent = await w.log(ana, { merchant: "Tent shop", household_id: flat, privacy_scope: "full" });
  for (const user of [ana, ben])
    await w.event(flat, user, "expense_added", {
      expense_id: tent, actor_user_id: ana, expense_data: { actor_name: "Ana", amount_cents: 9000, currency: "EUR" },
    });
  await w.event(null, ana, "pockets_month_review", { cycle_start: "2026-12-28" });
  const shown = (push) => {
    // Only the first sender repeats the Android action in the data.
    const { click_action: _, ...data } = push.data;
    return [push.token, text(push), data, push.android.notification.tag, push.apns.headers["apns-collapse-id"]];
  };

  const first = (await w.recurring()).map(shown);
  assert.equal(first.length, 5);
  await w.rows("update public.notification_events set is_sent = false, sent_at = null");
  w.wait(11 * MINUTE);
  await w.fallback();
  const byText = (a, b) => (a[1] < b[1] ? -1 : 1);
  assert.deepEqual(w.last.map(shown).sort(byText), first.sort(byText));
  for (const [, , data, tag, collapseId] of first) assert.deepEqual([tag, collapseId], [data.notification_id, data.notification_id]);
  // And only once.
  w.wait(20 * MINUTE);
  assert.deepEqual(await w.fallback(), []);
});

test("while names cannot be read the push still goes out, with what the event knows", async (t) => {
  const w = await world(t);
  const [ana, ben, cat] = [await w.person("ana"), await w.person("ben"), await w.person("cat")];
  await w.series(ana, TODAY, { merchant: "Netflix", amount_cents: 1299, category: "rent", ...reminder(0) });
  await w.series(ben, YESTERDAY, { merchant: "Netflix", amount_cents: 1299, category: "rent" });
  for (const [category, amount_cents] of [["rent", 80000], ["utilities", 5000]])
    await w.series(cat, YESTERDAY, { merchant: "Netflix", category, amount_cents });
  await w.series(await w.person("dan"), YESTERDAY, { merchant: "Netflix", category: null });
  w.intercept = ({ name }) =>
    ["expenses", "households"].includes(name) ? { data: null, error: { message: "offline" } } : undefined;
  const pushes = await w.recurring();
  assert.equal(pushes.length, 4);
  says(one(pushes, "ana"), "Rent", "€12.99", "today");
  // Of a late one the sender knows only that it is open and its category: not
  // even whether there is something to pay.
  says(one(pushes, "ben"), "Still to confirm: Rent", "yesterday");
  says(one(pushes, "cat"), "2 recurring items", "Rent, Utilities\n");
  says(one(pushes, "dan"), "A reminder for you", "yesterday");
  for (const name of ["ben", "cat", "dan"]) assert.doesNotMatch(text(one(pushes, name)), /paid|arrived|€/);
  for (const push of pushes) assert.doesNotMatch(text(push), /null|undefined|NaN|\{\d\}/);
  assert.deepEqual([...new Set(w.reports)], ["NOTIFICATION_DETAILS_UNAVAILABLE"]);
});

// Spaces

test("news from a Space names the item for whoever may see it, and nobody else", async (t) => {
  const w = await world(t);
  const [ana, ben] = [await w.member("Ana Example"), await w.member("Ben")];
  await grantPlus(w.db, ana);
  const flat = await createSpace(w.db, ana, [ben], "Flat 4");
  const other = await createSpace(w.db, ana, [], "Surprise party");
  const add = (merchant, fields) => w.log(ana, { merchant, privacy_scope: "full", ...fields });
  const open = await add("Tent shop", { household_id: flat });
  const secret = await add("Jeweller", { household_id: flat, privacy_scope: "balances_only" });
  const elsewhere = await add("Balloon shop", { household_id: other });
  const personal = await add("Clinic", {});
  const data = { actor_name: "Ana Example", amount_cents: 9000, currency: "EUR", category: "shopping" };

  for (const [type, id] of [
    ["expense_added", open], ["expense_added", secret], ["expense_added", elsewhere], ["expense_added", personal],
    ["split_created", open], ["split_created", secret], ["expense_edited", secret], ["recurring_reminder", secret],
  ])
    await w.event(flat, ben, type, {
      expense_id: id, actor_user_id: ana, expense_data: data, occurrence_date: YESTERDAY,
      amount_cents: 4500, total_amount_cents: 9000, currency: "EUR", split_group_id: newId(),
    });
  const pushes = await w.deliver();
  // The recurring one is not even delivered: the database decides that.
  assert.equal(pushes.length, 7);
  for (const push of pushes) {
    hides(push, "Jeweller", "Balloon", "Clinic", "Surprise", "Private clinic", "Dr. Example");
    says(push, "Flat 4");
    if (push.data.expense_id === open) says(push, "Tent shop");
  }

  // Several at once: only the visible ones are listed, "…" stands for the rest.
  await w.event(flat, ben, "expense_added", {
    actor_name: "Ana Example", actor_user_id: ana, batch_count: 4, expense_ids: [open, secret, personal],
  });
  const batch = one(await w.deliver());
  says(batch, "New expenses in Flat 4: 4", "Ana Example added: Tent shop…");
  hides(batch, "Jeweller", "Clinic");
  assert.equal(batch.data.deep_link, `moneko://household/${flat}`);
});

test("in the news of a Space a note stays a note, and bank text stays with the bank", async (t) => {
  const w = await world(t);
  const [ana, ben] = [await w.member("Ana"), await w.member("Ben")];
  const flat = await createSpace(w.db, ana, [ben], "Flat 4");
  const cases = [
    [{ raw_text: "Pizza" }, "Pizza"],
    [{ raw_text: "Therapy with Dr. Example, please do not tell anybody about this", category: "health" }, "Health"],
    [{ raw_text: "Pizza\nwith a friend", category: "restaurants" }, "Restaurants"],
    [{ merchant: STATEMENT, raw_text: STATEMENT, category: "shopping" }, "Shopping"],
    [{ provider: "plaid", raw_text: "PAYPAL *JOHNDOE", merchant: "PAYPAL *JOHNDOE", category: "shopping" }, "Shopping"],
    [{ provider: "plaid", raw_text: "PAYPAL *JOHNDOE", merchant_structured_name: "Tesco" }, "Tesco"],
    [{ merchant: "VISA 1234 PRAXIS DR EXAMPLE", category: "health" }, "Health", { is_import: true }],
  ];
  for (const [fields, called, data] of cases) {
    const id = await w.log(ana, { household_id: flat, privacy_scope: "full", raw_text: null, ...fields });
    await w.event(flat, ben, "expense_added", {
      expense_id: id, actor_user_id: ana, expense_data: { amount_cents: 1234, currency: "EUR", category: fields.category, ...data },
    });
    const push = one(await w.deliver());
    assert.ok(push.notification.title.includes(called), `${called}: ${text(push)}`);
    hides(push, "Therapy", "friend", "SEPA", "DE89", "REF 4711", "JOHNDOE", "VISA", "PRAXIS");
  }
});

test("a settlement carries the payer's name and note, never an address or somebody else's note", async (t) => {
  const w = await world(t);
  const [ana, ben, eve] = [await w.member("Ana"), await w.member("Ben"), await w.member("Eve")];
  const flat = await createSpace(w.db, ana, [ben, eve], "Flat 4");
  await w.rows("update public.users set full_name = null, email = 'ben.miller@example.test' where id = $1", [ben]);
  const settle = (payer, participant, actor, cents, note) => w.rows(
    `insert into public.household_settlement_events
       (household_id, actor_user_id, payer_user_id, participant_user_id, currency, amount_cents, settlement_note)
     values ($1, $2, $3, $4, 'EUR', $5, $6)`,
    [flat, actor, payer, participant, cents, note],
  );
  await settle(ben, ana, ben, 4500, "Pizza and cinema");
  await settle(eve, ana, eve, 4500, "Between Eve and Ana");
  await settle(ben, eve, ben, 4500, "Between Ben and Eve");
  await w.event(flat, ana, "split_settled", {
    from_user_id: ben, to_user_id: ana, amount_cents: 4500, currency: "EUR", actor_name: null, line_count: 1,
  });
  const push = one(await w.deliver());
  assert.deepEqual(push.notification, { title: "ben.miller settled €45 with you", body: "Recorded in Flat 4.\nPizza and cinema" });
  hides(push, "example.test", "Between");
  assert.equal(push.data.deep_link, `moneko://household/${flat}`);
});
