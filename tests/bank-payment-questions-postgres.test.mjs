// What the apps show and ask about bank payments (20261229110300), and the
// categories AI finds where a bank named none (sort-bank-payments). Everything
// counts in the meantime, and nothing has to be answered.
import assert from "node:assert/strict";
import { before, beforeEach, test } from "node:test";
import { bankWorld, daysAgo, decision, payment, rows } from "./bank-world.mjs";
import { modelAnswering } from "./e2e-harness.mjs";
import { asUser, createSpace, createUser, grantPlus } from "./full-schema-postgres.mjs";

const PURCHASE = "GENERAL_MERCHANDISE_OTHER_GENERAL_MERCHANDISE";
const TO_ACCOUNT = "TRANSFER_OUT_ACCOUNT_TRANSFER";

let world;
let bank;
before(async () => {
  world = await bankWorld();
});
beforeEach(async () => {
  bank = await world.connect();
  world.model = () => assert.fail("AI is not asked");
});

const ask = (user) => world.ask(user, "get_bank_payment_questions_v1");
const answer = async (transaction, analyticsClass) =>
  world.ask(bank.user, "set_transaction_analytics_override_group_v1", bank.user, (await world.row(transaction)).id, analyticsClass);
const from = (name, amount, fields) => payment("checking", amount, { name, ...fields });
/** What a list shows of each entry. */
const shown = (entries) =>
  entries.map((entry) => [
    entry.raw_text, entry.direction, entry.payment_count,
    ...entry.totals.map((total) => `${total.amount_cents / 100} ${total.currency}`),
  ]);

test("one question per payee and direction, the most money first, and an answer ends it", async () => {
  const rent = Array.from({ length: 30 }, (_, month) => from("Interac Rent", 1200 + month, { date: daysAgo(3 + month * 5) }));
  const club = [from("نادي النور", 25), from("نادي النور", 25, { date: daysAgo(40) })];
  const back = from("Interac Rent", -80);
  await bank.sync([...rent, ...club, back, from("Loblaws", 60, { label: PURCHASE }), from("Later", 5, { pending: true })]);
  const list = await ask(bank.user);
  assert.deepEqual(shown(list.questions), [
    ["Interac Rent", "out", 30, "36435 CAD"],
    ["Interac Rent", "in", 1, "80 CAD"],
    ["نادي النور", "out", 2, "50 CAD"],
  ]);
  assert.deepEqual([list.questions[0].first_date, list.questions[0].last_date], [daysAgo(148), daysAgo(3)]);
  assert.equal(list.questions[0].expense_id, (await world.row(rent[0])).id, "the latest one stands for them");
  const ids = async (payments) => Promise.all(payments.map(async (item) => (await world.row(item)).id));
  assert.deepEqual(list.questions.map((question) => question.expense_ids), [await ids(rent), await ids([back]), await ids(club)]);
  assert.deepEqual([list.question_count, list.transfer_count, list.transfers, list.pairs], [3, 0, [], []]);
  // All of it counts already.
  assert.deepEqual(await world.totals(bank.user), { spending: 36435 + 50 + 60, income: 80 });

  await answer(rent[7], "consumer_spend");
  await bank.sync([from("Interac Rent", 1300)]);
  assert.deepEqual(shown((await ask(bank.user)).questions).map(([name, direction]) => [name, direction]),
    [["Interac Rent", "in"], ["نادي النور", "out"]]);
  // Taken back, it is worth asking again.
  await answer(rent[7], "provider");
  assert.equal((await ask(bank.user)).question_count, 3);
});

test("transfers nobody else received are listed apart, one entry per payee", async () => {
  const friend = [31, 32].map((amount) => from("E-Transfer Sam", amount, { label: TO_ACCOUNT }));
  const own = [from("To savings", 500, { label: TO_ACCOUNT }), payment("savings", -500, { name: "From checking" })];
  await bank.sync([...friend, ...own]);
  const list = await ask(bank.user);
  assert.deepEqual(shown(list.transfers), [["E-Transfer Sam", "out", 2, "63 CAD"]]);
  assert.deepEqual(list.transfers[0].expense_ids.sort(), [(await world.row(friend[0])).id, (await world.row(friend[1])).id].sort());
  assert.deepEqual([list.question_count, list.transfer_count], [0, 1]);
  assert.deepEqual(await world.totals(bank.user), { spending: 0, income: 0 });
  // A dinner the friend had paid.
  await answer(friend[0], "consumer_spend");
  assert.deepEqual((await ask(bank.user)).transfers, []);
  assert.deepEqual(await world.totals(bank.user), { spending: 63, income: 0 });
});

test("nobody is asked about a bank they have disconnected, and its payments go on counting", async () => {
  const unknown = from("Kiosk", 14);
  await bank.sync([unknown, from("E-Transfer Sam", 31, { label: TO_ACCOUNT })]);
  const asked = async () => {
    const list = await ask(bank.user);
    return [list.question_count, list.questions.length, list.transfer_count, list.transfers.length];
  };
  assert.deepEqual(await asked(), [1, 1, 1, 1]);
  await bank.disconnect();
  assert.deepEqual(await asked(), [0, 0, 0, 0]);
  assert.deepEqual(await world.totals(bank.user), { spending: 14, income: 0 });
  // Each can still be changed.
  await world.ask(bank.user, "set_transaction_analytics_override_v1", bank.user, (await world.row(unknown)).id, "transfer_out");
  assert.deepEqual(await world.totals(bank.user), { spending: 0, income: 0 });
});

test("a card or a loan at a bank that is not connected is listed as well, and one answer counts it", async () => {
  bank = await world.connect({ accounts: ["checking", "card", "mortgage"] });
  const label = "LOAN_PAYMENTS_CREDIT_CARD_PAYMENT";
  const elsewhere = [300, 310].map((amount) => from("OTHER BANK VISA", amount, { label }));
  await bank.sync([
    ...elsewhere,
    from("LENDER", 210, { label: "LOAN_PAYMENTS_PERSONAL_LOAN_PAYMENT" }),
    from("LENDER", -3000, { label: "LOAN_DISBURSEMENTS_PERSONAL" }),
    // The connected card, once with the payment for it, once paid from elsewhere
    from("MY VISA", 120, { label }), payment("card", -120, { label }), payment("card", -80, { label }),
    // In the payments for the home, which count.
    from("MORTGAGE", 1800, { label: "LOAN_PAYMENTS_MORTGAGE_PAYMENT" }),
    payment("mortgage", 950, { label: "BANK_FEES_INTEREST_CHARGE" }),
  ]);
  const list = await ask(bank.user);
  assert.deepEqual(list.transfers.map((entry) => [...shown([entry])[0], entry.analytics_class]), [
    ["LENDER", "in", 1, "3000 CAD", "loan_disbursement"],
    ["OTHER BANK VISA", "out", 2, "610 CAD", "debt_payment"],
    ["LENDER", "out", 1, "210 CAD", "debt_payment"],
  ]);
  assert.deepEqual(await world.totals(bank.user), { spending: 1800, income: 0 });

  // Nothing else shows what was bought with that card.
  await answer(elsewhere[0], "consumer_spend");
  await bank.sync([from("OTHER BANK VISA", 320, { label })]);
  assert.deepEqual(shown((await ask(bank.user)).transfers).map(([name]) => name), ["LENDER", "LENDER"]);
  assert.deepEqual(await world.totals(bank.user), { spending: 1800 + 610 + 320, income: 0 });
});

test("two rows that can be one payment are asked about until the user says", async () => {
  const own = await world.record(bank.user, 45, { merchant: "Dinner", category: "dining" });
  const item = from("SQ *KIRO 88", 45, { label: "FOOD_AND_DRINK_RESTAURANT" });
  const other = await world.record(bank.user, 46, { merchant: "Lunch", category: "dining" });
  const second = from("TST* 4711", 46, { label: "FOOD_AND_DRINK_RESTAURANT" });
  // Another shop, paid from a wallet that has nothing to do with the bank.
  const cash = await world.openWallet(bank.user);
  await world.record(bank.user, 47, { merchant: "Farmers Market", account_id: cash });
  const third = from("SOBEYS 77", 47, { label: "FOOD_AND_DRINK_GROCERIES" });
  await bank.sync([item, second, third]);
  const { pairs } = await ask(bank.user);
  assert.deepEqual(
    pairs.map((pair) => [pair.entry.expense_id, pair.payment.expense_id, pair.amount_cents, pair.currency, pair.direction]).sort(),
    [[own, (await world.row(item)).id, 4500, "CAD", "out"], [other, (await world.row(second)).id, 4600, "CAD", "out"]].sort());
  await world.ask(bank.user, "join_bank_payment_v1", own, (await world.row(item)).id);
  await world.ask(bank.user, "separate_bank_payment_v1", other, (await world.row(second)).id);
  assert.deepEqual((await ask(bank.user)).pairs, []);
  await bank.sync();
  assert.deepEqual((await ask(bank.user)).pairs, []);
  assert.deepEqual(await world.totals(bank.user), { spending: 45 + 46 + 46 + 47 + 47, income: 0 });
});

test("nobody is asked about what they have recorded or left out themselves", async () => {
  const items = [41, 42].map((amount) => from("Interac Sam", amount));
  await world.record(bank.user, 42, { merchant: "Sam", category: null });
  await world.record(bank.user, 45, { merchant: "Dinner", category: "dining" });
  const dinner = from("SQ *KIRO 88", 45, { label: "FOOD_AND_DRINK_RESTAURANT" });
  await bank.sync([...items, dinner]);
  const list = await ask(bank.user);
  assert.deepEqual(shown(list.questions), [["Interac Sam", "out", 1, "41 CAD"]]);
  assert.deepEqual([list.question_count, list.pairs.length], [1, 1]);
  assert.deepEqual(await world.totals(bank.user), { spending: 41 + 42 + 45 + 45, income: 0 });
  // The dinner counts once now, whether or not the two are one.
  await world.ask(bank.user, "set_transaction_analytics_override_v1", bank.user, (await world.row(dinner)).id, "unknown");
  assert.deepEqual((await ask(bank.user)).pairs, []);
  assert.deepEqual(await world.totals(bank.user), { spending: 41 + 42 + 45, income: 0 });
});

test("a payee that was left out is not listed again because of what the user recorded", async () => {
  const sent = [40, 41].map((amount) => from("To Sam", amount, { label: TO_ACCOUNT }));
  await world.record(bank.user, 40, { merchant: "Sam", category: null });
  await bank.sync(sent);
  assert.deepEqual(shown((await ask(bank.user)).transfers), [["To Sam", "out", 2, "81 CAD"]]);
  await answer(sent[1], "unknown");
  for (const _sync of [1, 2]) {
    const list = await ask(bank.user);
    assert.deepEqual([list.transfers, list.transfer_count], [[], 0]);
    await bank.sync();
  }
  // The bank calls it something else: what the user recorded counts, without a question.
  await bank.sync([], { modified: [{ ...sent[0], ...from("To Sam", 40), transaction_id: sent[0].transaction_id }] });
  assert.deepEqual([(await ask(bank.user)).question_count, await world.totals(bank.user)], [0, { spending: 40, income: 0 }]);
});

test("what the bank had named before an answer stays, and stays listed when it counts as nothing", async () => {
  const [open, named] = [from("To Sam", 40), from("To Sam", 41, { label: TO_ACCOUNT })];
  await bank.sync([open, named]);
  await answer(open, "consumer_spend");
  for (const _sync of [1, 2]) {
    const list = await ask(bank.user);
    assert.deepEqual([shown(list.questions), shown(list.transfers)], [[], [["To Sam", "out", 1, "41 CAD"]]]);
    assert.deepEqual(await world.totals(bank.user), { spending: 40, income: 0 });
    await bank.sync();
  }
  await answer(named, "consumer_spend");
  assert.deepEqual([(await ask(bank.user)).transfers, await world.totals(bank.user)], [[], { spending: 81, income: 0 }]);
});

test("everybody is asked about their own payments, wherever they are", async () => {
  const owner = (await world.connect()).user;
  const space = await createSpace(world.db, owner, [bank.user]);
  await world.db.query("update public.household_members set role = 'admin' where household_id = $1", [space]);
  const shared = await world.connect({ user: bank.user, household: space });
  await bank.sync([from("Kiosk", 9), from("Kiosk", 10)]);
  await shared.sync([from("Kiosk", 20), from("To Sam", 7, { label: TO_ACCOUNT })]);
  const spaces = ({ questions, transfers }) =>
    [questions, transfers].map((entries) => entries.map((entry) => [entry.raw_text, entry.payment_count, entry.household_id]));
  assert.deepEqual(spaces(await ask(bank.user)), [[["Kiosk", 1, space], ["Kiosk", 2, null]], [["To Sam", 1, space]]]);
  assert.equal((await ask(owner)).question_count, 0, "the bank of another member is theirs to explain");

  // An answer holds where it was given: a Space can count things its own way.
  const [inSpace] = (await ask(bank.user)).questions;
  const reply = (id) => world.ask(bank.user, "set_transaction_analytics_override_group_v1", bank.user, id, "consumer_spend");
  await reply(inSpace.expense_id);
  assert.deepEqual(spaces(await ask(bank.user))[0], [["Kiosk", 2, null]]);
  await world.ask(bank.user, "set_transaction_analytics_override_group_v1", bank.user, inSpace.expense_id, "provider");

  // Who has left a Space sees and changes nothing there.
  await world.db.query("delete from public.household_members where household_id = $1 and user_id = $2", [space, bank.user]);
  assert.deepEqual(spaces(await ask(bank.user)), [[["Kiosk", 2, null]], []]);
  await assert.rejects(reply(inSpace.expense_id), /Transaction not found/);
  await assert.rejects(
    world.ask(bank.user, "set_transaction_analytics_override_v1", bank.user, inSpace.expense_id, "unknown"),
    /Transaction not found/);
  assert.deepEqual((await sort({ Kiosk: "shopping" })).asked.map(([, name]) => name), ["Kiosk"], "only the private one");

  await assert.rejects(asUser(world.db, null, "select public.get_bank_payment_questions_v1()"), /permission denied|Unauthorized/);
  for (const [name, args] of [["get_unsorted_bank_payments_v1", "null, 1"], ["save_ai_bank_categories_v1", "null, null"]]) {
    await assert.rejects(asUser(world.db, bank.user, `select * from public.${name}(${args})`), /permission denied/);
  }
});

const letAi = (user, allowed) => world.ask(user, "set_ai_processing_choice_v1", allowed, "2026-12-30.v1");

/** The apps' call for a user who lets AI sort, with the categories AI gives by the text of a payment. */
const sort = async (categories = {}, user = bank.user) => {
  await letAi(user, true);
  const asked = [];
  world.model = (body, config) => modelAnswering((transaction) => {
    asked.push([transaction.type, transaction.description, transaction.currency]);
    // Nothing else about a payment leaves Moneko.
    assert.deepEqual(Object.keys(transaction).filter((key) => !["type", "merchant", "description", "currency"].includes(key)), []);
    for (const offered of [body.expenseCategories, body.incomeCategories]) {
      assert.ok(offered.length > 5);
      assert.deepEqual(offered.filter((name) => ["transfers", "debt payments", "savings", "investments"].includes(name)), []);
    }
    return categories[transaction.description] ?? "other";
  })(body, config);
  const reply = await world.call("sort-bank-payments", {}, user);
  return { status: reply.status, ...reply.body, asked };
};

test("how a sync goes is seen by who connected the bank and by who runs its Space", async () => {
  const [admin, member, stranger] = [await createUser(world.db), await createUser(world.db), await createUser(world.db)];
  const space = await createSpace(world.db, bank.user, [admin, member]);
  await world.db.query("update public.household_members set role = 'admin' where household_id = $1 and user_id = $2", [space, admin]);
  await grantPlus(world.db, admin);
  const shared = await world.connect({ user: admin, household: space });
  await shared.sync([from("Loblaws", 1)]);
  const seen = async (user, connection) =>
    (await asUser(world.db, user, "select status from public.get_mobile_bank_connection_sync_snapshot($1)", [connection.id]))
      .map((row) => row.status);
  for (const user of [admin, bank.user]) assert.deepEqual(await seen(user, shared), ["active"]);
  for (const user of [member, stranger]) assert.deepEqual(await seen(user, shared), []);
  assert.deepEqual([await seen(bank.user, bank), await seen(admin, bank)], [["active"], []], "a private bank stays private");
});

test("AI is asked once per payee, for a category and nothing else", async () => {
  const items = {
    bakery: [from("PEKÁRNA U ANDĚLA", 3), from("PEKÁRNA U ANDĚLA", 4)],
    // The bank named a purchase, but not what kind.
    shop: [from("ร้านสมชาย", 5, { label: "OTHER_OTHER", sides: ["merchant"] })],
    wages: [from("ООО Ромашка", -900)],
    riddle: [from("X-99120", 6)],
    transfer: [from("To Sam", 7, { label: TO_ACCOUNT })],
    named: [from("Metro", 8, { label: "FOOD_AND_DRINK_GROCERIES" })],
  };
  await bank.sync(Object.values(items).flat());
  assert.equal((await ask(bank.user)).has_unsorted, true);
  const before = await rows(world.db, "select id, amount_cents, date, type, currency from public.expenses where user_id = $1 order by id", [bank.user]);
  const reply = await sort({ "PEKÁRNA U ANDĚLA": "groceries", "ร้านสมชาย": "shopping", "ООО Ромашка": "salary" });
  assert.deepEqual([reply.status, reply.success, reply.sorted, reply.hasMore], [200, true, 4, false]);
  // The riddle is tried with every model before it is given up.
  const names = [...new Set(reply.asked.map(([, name]) => name))].sort();
  assert.deepEqual(names, ["PEKÁRNA U ANDĚLA", "X-…", "ООО Ромашка", "ร้านสมชาย"].sort());
  assert.equal(reply.asked.filter(([, name]) => name === "PEKÁRNA U ANDĚLA").length, 1);
  assert.deepEqual(reply.asked.find(([, name]) => name === "ООО Ромашка"), ["income", "ООО Ромашка", "CAD"]);

  const state = async (item) => {
    const row = await world.row(item);
    return [row.category ?? "uncategorized", ...decision(row)];
  };
  const check = async () => {
    for (const item of items.bakery) assert.deepEqual(await state(item), ["groceries", "consumer_spend", "spending", "not_required"]);
    assert.deepEqual(await state(items.wages[0]), ["salary", "income", "income", "not_required"]);
    assert.deepEqual(await state(items.riddle[0]), ["uncategorized", "unknown", "spending", "needs_review"]);
    assert.deepEqual(await state(items.transfer[0]), ["transfers", "transfer_out", "nothing", "not_required"]);
  };
  await check();
  assert.deepEqual(await rows(world.db, "select id, amount_cents, date, type, currency from public.expenses where user_id = $1 order by id", [bank.user]), before);

  // Nothing is asked twice, and a sync that brings them again keeps the answers.
  assert.equal((await ask(bank.user)).has_unsorted, false);
  assert.deepEqual((await sort()).asked, []);
  await bank.sync([], { modified: Object.values(items).flat().map((item) => ({ ...item, date: daysAgo(9) })) });
  await check();
  assert.deepEqual((await sort()).asked.map(([, name]) => name).filter((name) => name !== "X-…"), [],
    "only a payment the bank has changed is tried again");

  // The next payment of a payee that AI has sorted needs neither AI nor the app.
  const next = from("PEKÁRNA U ANDĚLA", 9);
  await bank.sync([next]);
  assert.deepEqual(await state(next), ["groceries", "consumer_spend", "spending", "not_required"]);
  assert.deepEqual((await sort()).asked, []);
});

test("AI sorts nothing without the user's yes, and the bank syncs either way", async () => {
  const [before, refused, later] = [from("Kiosk 1", 11), from("Kiosk 2", 12), from("Kiosk 3", 13)];
  const refuse = async () => {
    const reply = await world.call("sort-bank-payments", {}, bank.user);
    assert.deepEqual([reply.status, reply.body.code], [403, "AI_PROCESSING_OFF"]);
  };
  await bank.sync([before]);
  await refuse(); // never asked
  await letAi(bank.user, false);
  await bank.sync([refused, from("Metro", 8, { label: "FOOD_AND_DRINK_GROCERIES" })]);
  await refuse();
  // Everything is there and counts, and the user can explain it without AI.
  assert.deepEqual(await world.totals(bank.user), { spending: 11 + 12 + 8, income: 0 });
  assert.equal((await ask(bank.user)).question_count, 2);
  await answer(before, "consumer_spend");
  await bank.sync([later]);
  assert.deepEqual(await world.totals(bank.user), { spending: 11 + 12 + 8 + 13, income: 0 });
  assert.equal((await sort({ "Kiosk 1": "shopping", "Kiosk 2": "shopping", "Kiosk 3": "shopping" })).sorted, 3);
  await letAi(bank.user, false);
  await bank.sync([from("Kiosk 4", 14)]);
  await refuse();
});

test("the user's word goes before AI's, whichever came first", async () => {
  const [mine, renamed, later] = [from("Kiosk 1", 11), from("Kiosk 2", 12), from("Kiosk 3", 13)];
  await bank.sync([mine, renamed, later]);
  const edit = async (item, category) => {
    const reply = await world.call("update-expense", { expenseId: (await world.row(item)).id, updates: { category } }, bank.user);
    assert.equal(reply.status, 200, JSON.stringify(reply.body));
  };
  await edit(mine, "gifts");
  // Their rule for a category holds for one that AI has found, too.
  const rule = { action: "save_rule", transactionType: "expense", fromCategory: "shopping", toCategory: "hobbies" };
  assert.equal((await world.call("manage-user-categories", rule, bank.user)).status, 200);
  const reply = await sort({ "Kiosk 1": "shopping", "Kiosk 2": "shopping", "Kiosk 3": "groceries" });
  assert.deepEqual(reply.asked.map(([, name]) => name).sort(), ["Kiosk 2", "Kiosk 3"]);
  assert.deepEqual([(await world.row(mine)).category, (await world.row(renamed)).category], ["gifts", "hobbies"]);
  await edit(later, "transfers");
  assert.deepEqual(decision(await world.row(later)), ["transfer_out", "nothing", "not_required"]);
  // What AI got wrong there does not come back with the next payment.
  const next = from("Kiosk 3", 14, { date: daysAgo(2) });
  await bank.sync([next]);
  assert.deepEqual(decision(await world.row(next)), ["unknown", "spending", "needs_review"]);
  await bank.sync([], { modified: [mine, renamed, later].map((item) => ({ ...item, amount: item.amount + 1 })) });
  assert.deepEqual([(await world.row(mine)).category, (await world.row(renamed)).category, (await world.row(later)).category],
    ["gifts", "hobbies", "transfers"]);
  assert.deepEqual(await world.totals(bank.user), { spending: 12 + 13 + 14, income: 0 });
});

test("AI is given the bank's words, never what the user has written about a payment", async () => {
  const [renamed, noted, nameless] = [
    from("Kiosk 1", 11), from("Kiosk 2", 12), from("Kiosk 3", 13, { merchant_name: null }),
  ];
  await bank.sync([renamed, noted, nameless]);
  const edit = async (item, updates) => {
    const reply = await world.call("update-expense", { expenseId: (await world.row(item)).id, updates }, bank.user);
    assert.equal(reply.status, 200, JSON.stringify(reply.body));
  };
  await edit(renamed, { merchant: "Dr. Novák, therapy" });
  await edit(noted, { raw_text: "for the lawyer" });
  await edit(nameless, { merchant: "My ex", raw_text: "alimony" });
  await letAi(bank.user, true);
  const told = [];
  world.model = (body, config) => modelAnswering((transaction) => (told.push(transaction), "shopping"))(body, config);
  assert.equal((await world.call("sort-bank-payments", {}, bank.user)).body.sorted, 3);
  assert.deepEqual(told.map(({ description }) => description).sort(), ["Kiosk 1", "Kiosk 2", "Kiosk 3"]);
  for (const word of ["Novák", "lawyer", "My ex", "alimony"])
    assert.ok(!JSON.stringify(told).includes(word), word);
  // Their own words stay on the payment.
  assert.deepEqual([(await world.row(renamed)).merchant, (await world.row(nameless)).merchant], ["Dr. Novák, therapy", "My ex"]);
});

test("when AI fails, payments go on counting and are tried again", async () => {
  const item = from("Kiosk", 14);
  await bank.sync([item]);
  world.reports.length = 0;
  await letAi(bank.user, true);
  world.model = () => { throw new Error("no answer"); };
  const reply = await world.call("sort-bank-payments", {}, bank.user);
  assert.deepEqual([reply.status, reply.body], [200, { success: true, sorted: 0, hasMore: false }]);
  assert.deepEqual(world.reports, [{ code: "BANK_PAYMENTS_NOT_SORTED" }]);
  assert.deepEqual(decision(await world.row(item)), ["unknown", "spending", "needs_review"]);
  assert.equal((await sort({ Kiosk: "shopping" })).sorted, 1);
});

test("nobody can sort the payments of somebody else", async () => {
  const stranger = await world.connect();
  await stranger.sync([from("Kiosk", 15)]);
  assert.deepEqual((await sort()).asked, []);
  assert.equal((await world.call("sort-bank-payments", { userId: stranger.user })).status, 401);
});

test("the chat's list of transactions says how each counts", async () => {
  await bank.sync([
    from("Loblaws", 60, { label: PURCHASE }), from("Zara", -20, { label: PURCHASE }), from("Sam", 70, { label: TO_ACCOUNT }),
    from("Employer", -900, { label: "INCOME_WAGES" }),
  ]);
  const [{ list }] = await rows(world.db,
    `select public.read_chat_finance_v1($1, 'transactions', null, '{"limit": 50}') as list`, [bank.user]);
  assert.deepEqual(
    Object.fromEntries(list.items.map((item) => [item.raw_text, item.spending_multiplier])),
    { Loblaws: 1, Zara: -1, Sam: 0, Employer: 0 },
  );
});

test("a phone learns from its sync what it needs to show a bank payment", async () => {
  const own = await world.record(bank.user, 45, { merchant: "Metro" });
  const items = [from("METRO 12", 45), from("Kiosk", 16), from("Later", 5, { pending: true })];
  await bank.sync(items);
  const [{ reply }] = await asUser(world.db, bank.user, "select public.mobile_sync_pull_v1($1, 0, null, null, 500, true) reply", [bank.user]);
  const synced = Object.fromEntries(reply.transactions.map((row) => [row.id, row]));
  const pick = ({ provider_pending, classification_source, has_bank_match }) =>
    [provider_pending, classification_source, has_bank_match];
  const [kiosk, later] = [(await world.row(items[1])).id, (await world.row(items[2])).id];
  assert.deepEqual([own, kiosk, later].map((id) => pick(synced[id])), [
    [false, "user_category", true],
    [false, "plaid_pfc_v2", false],
    [true, "plaid_pfc_v2", false],
  ]);
  const [{ reply: some }] = await asUser(world.db, bank.user, "select public.mobile_sync_rows_v1($1, 'transactions', $2) reply", [bank.user, [own]]);
  assert.deepEqual(some.rows.map(pick), [[false, "user_category", true]]);
});
