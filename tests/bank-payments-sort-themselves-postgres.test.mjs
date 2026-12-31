// A connected bank sorts its own payments. Every payment counts, by its
// direction where nobody can say more, and a question never holds anything up
// (20261229110000). The real sync runs on the real schema.
import assert from "node:assert/strict";
import { before, beforeEach, test } from "node:test";
import { bankWorld, daysAgo, decision, EVERY_KIND_OF_DEBT, EVERY_TOTAL, everyKindOfDebt, payment, rows } from "./bank-world.mjs";
import { createSpace, createUser, grantPlus } from "./full-schema-postgres.mjs";

const CARD_PAYMENT = "LOAN_PAYMENTS_CREDIT_CARD_PAYMENT";
const PURCHASE = "GENERAL_MERCHANDISE_SUPERSTORES";
const SERVICE = "GENERAL_SERVICES_OTHER_GENERAL_SERVICES";
const TO_ACCOUNT = "TRANSFER_OUT_ACCOUNT_TRANSFER";
const FROM_ACCOUNT = "TRANSFER_IN_ACCOUNT_TRANSFER";
const MORTGAGE = "LOAN_PAYMENTS_MORTGAGE_PAYMENT";

const spending = ["consumer_spend", "spending", "not_required"];
const refund = ["refund_or_reversal", "refund", "not_required"];
const income = ["income", "income", "not_required"];
const nothing = (kind) => [kind, "nothing", "not_required"];
const sent = nothing("transfer_out");
const received = nothing("transfer_in");
const debt = nothing("debt_payment");
// Nobody can say what it is: it counts by its direction, and is worth a look.
const paidForSomething = ["unknown", "spending", "needs_review"];
const gotSomething = ["unknown", "income", "needs_review"];

let world;
let bank;
before(async () => {
  world = await bankWorld();
});
beforeEach(async () => {
  bank = await world.connect({
    accounts: ["checking", "savings", "card", "mortgage", "line"],
  });
});

const decided = async (transaction) => decision(await world.row(transaction));
const answer = async (transaction, analyticsClass, { all = true } = {}) =>
  world.ask(
    bank.user,
    `set_transaction_analytics_override${all ? "_group" : ""}_v1`,
    bank.user,
    (await world.row(transaction)).id,
    analyticsClass,
  );
/** The edit sheet of the app. */
const edit = async (transaction, updates) => {
  const reply = await world.call(
    "update-expense",
    { expenseId: (await world.row(transaction)).id, updates },
    bank.user,
  );
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  return reply.body;
};

// [what it is, account, amount, what the bank says, what Moneko makes of it]
const SORTED = [
  // On a card
  ["a card payment", "card", -210, { label: CARD_PAYMENT, sides: ["financial_institution"] }, debt],
  ["an unsure card payment", "card", -211, { label: CARD_PAYMENT, confidence: "LOW" }, debt],
  ["money into a card without a category", "card", -212, { name: "PAYMENT THANK YOU/PAIEMENT MERCI" }, debt],
  ["money into a card from a shop", "card", -13, { sides: ["merchant"] }, refund],
  ["a card purchase without a category", "card", 14, {}, spending],
  ["a card purchase the bank calls OTHER", "card", 15, { label: "OTHER_OTHER", confidence: "LOW" }, spending],
  ["a card purchase that names only a bank", "card", 16, { label: SERVICE, sides: ["financial_institution"] }, spending],
  ["money sent with a card", "card", 17, { label: TO_ACCOUNT, sides: ["payment_app"] }, spending],
  ["an unsure purchase", "card", 18, { label: PURCHASE, confidence: "LOW" }, spending],
  ["an unsure refund", "card", -20, { label: PURCHASE, confidence: "LOW" }, refund],
  // From and to an account
  ["a purchase through a payment app", "checking", 21, { label: PURCHASE, sides: ["merchant", "payment_app"] }, spending],
  ["a purchase that names only the app", "checking", 22, { label: PURCHASE, sides: ["payment_app"] }, spending],
  ["a purchase without a category", "checking", 23, { sides: ["merchant"] }, spending],
  ["a transfer to a shop", "checking", 24, { label: TO_ACCOUNT, sides: ["merchant"] }, spending],
  ["a transfer from a shop", "checking", -25, { label: FROM_ACCOUNT, sides: ["merchant"] }, refund],
  ["an unsure salary", "checking", -2400, { label: "INCOME_WAGES", confidence: "LOW" }, income],
  ["money from an employer, without a category", "checking", -2401, { sides: ["income_source"] }, income],
  ["interest", "savings", -2, { label: "INCOME_INTEREST_EARNED" }, income],
  ["a bank fee", "checking", 4, { label: "BANK_FEES_OVERDRAFT_FEES", sides: ["financial_institution"] }, ["bank_fee", "spending", "not_required"]],
  ["a bank fee that comes back", "checking", -4, { label: "BANK_FEES_OVERDRAFT_FEES" }, refund],
  // Money that only moved
  ["an unsure transfer that names a bank", "checking", 26, { label: TO_ACCOUNT, confidence: "LOW", sides: ["financial_institution"] }, sent],
  ["money out under the label for money in", "checking", 27, { label: FROM_ACCOUNT }, sent],
  ["money in under the label for money out", "checking", -28, { label: TO_ACCOUNT }, received],
  ["money put aside", "checking", 29, { label: "TRANSFER_OUT_SAVINGS" }, sent],
  ["cash from a machine", "checking", 40, { label: "TRANSFER_OUT_WITHDRAWAL" }, nothing("cash_movement")],
  // What is bought counts, also when it is paid off. Borrowed money and
  // repaying it do not: what was bought with it did.
  ["a mortgage", "checking", 1800, { label: MORTGAGE }, spending],
  ["a car", "checking", 330, { label: "LOAN_PAYMENTS_CAR_PAYMENT" }, spending],
  ["a student loan", "checking", 331, { label: "LOAN_PAYMENTS_STUDENT_LOAN_PAYMENT" }, spending],
  ["a purchase paid later", "checking", 31, { label: "LOAN_PAYMENTS_BNPL", confidence: "VERY_HIGH" }, spending],
  ["an instalment that comes back", "checking", -32, { label: "LOAN_PAYMENTS_BNPL", confidence: "LOW" }, refund],
  ["an instalment paid with a card", "card", 32, { label: "LOAN_PAYMENTS_BNPL", sides: ["financial_institution"] }, spending],
  ["an instalment that comes back to the card", "card", -32, { label: "LOAN_PAYMENTS_BNPL", sides: ["financial_institution"] }, refund],
  ["a personal loan", "checking", 332, { label: "LOAN_PAYMENTS_PERSONAL_LOAN_PAYMENT" }, debt],
  ["a loan paid out", "checking", -5000, { label: "LOAN_DISBURSEMENTS_PERSONAL", sides: ["financial_institution"] }, nothing("loan_disbursement")],
  ["wages paid ahead", "checking", -100, { label: "TRANSFER_IN_CASH_ADVANCES_AND_LOANS" }, nothing("loan_disbursement")],
  ["what arrives on a loan account", "mortgage", -1801, {}, debt],
  // The payment for a home has the interest in it. A line of credit is like a
  // card, except that money can also be paid out of it.
  ["interest on a mortgage", "mortgage", 601, { label: "BANK_FEES_INTEREST_CHARGE" }, debt],
  ["a purchase with a line of credit", "line", 51, { label: PURCHASE, sides: ["merchant"] }, spending],
  ["interest on a line of credit", "line", 52, { label: "BANK_FEES_INTEREST_CHARGE" }, ["bank_fee", "spending", "not_required"]],
  ["a purchase with a line of credit that comes back", "line", -51.5, { label: PURCHASE, sides: ["merchant"] }, refund],
  ["money into a line of credit", "line", -53, {}, debt],
  ["interest listed in a payment for a line of credit", "line", -52, { label: "BANK_FEES_INTEREST_CHARGE" }, debt],
  ["interest given back on a card", "card", -52, { label: "BANK_FEES_INTEREST_CHARGE" }, refund],
  ["a car paid with a line of credit", "line", 56, { label: "LOAN_PAYMENTS_CAR_PAYMENT" }, spending],
  ["money paid out of a line of credit", "line", 54, { label: TO_ACCOUNT }, sent],
  // Banks that send a transaction code
  ["a card purchase by its code", "checking", 41, { code: "purchase" }, spending],
  ["a refund by its code", "checking", -42, { code: "refund" }, refund],
  ["a fee by its code", "checking", 43, { code: "bank charge" }, ["bank_fee", "spending", "not_required"]],
  ["cash by its code", "checking", 44, { code: "atm" }, nothing("cash_movement")],
  ["interest by its code", "savings", -45, { code: "interest" }, income],
  ["a transfer by its code alone", "checking", 46, { code: "transfer" }, sent],
  ["rent sent as a transfer", "checking", 1200, { code: "transfer", label: "RENT_AND_UTILITIES_RENT" }, spending],
  ["a standing order for a gym", "checking", 47, { code: "standing order", label: "PERSONAL_CARE_GYMS_AND_FITNESS_CENTERS" }, spending],
  // Some banks call whatever is paid by debit card a purchase.
  ["a card bill paid by debit card", "checking", 48, { code: "purchase", label: CARD_PAYMENT, confidence: "VERY_HIGH" }, debt],
  ["money sent by debit card", "checking", 49, { code: "purchase", label: TO_ACCOUNT, confidence: "MEDIUM", sides: ["payment_app"] }, sent],
  ["a transfer to a shop by debit card", "checking", 50, { code: "purchase", label: TO_ACCOUNT, sides: ["merchant"] }, spending],
  ["a purchase by its code, an unsure transfer by its category", "checking", 57, { code: "purchase", label: TO_ACCOUNT, confidence: "LOW" }, spending],
  // Nobody can say
  ["money that left for a bank, called a service", "checking", 3000, { label: SERVICE, confidence: "VERY_HIGH", sides: ["financial_institution"] }, paidForSomething],
  ["money that left without a category", "checking", 3100, {}, paidForSomething],
  ["money that arrived without a category", "checking", -33, {}, gotSomething],
  ["money that left as income", "checking", 34, { label: "INCOME_WAGES" }, paidForSomething],
  // Nothing to decide
  ["a payment of nothing", "checking", 0, { label: PURCHASE }, nothing("unknown")],
];

test("a new bank sorts its payments, and each counts at once", async () => {
  const payments = SORTED.map(([, account, amount, says]) => payment(account, amount, says));
  const summary = await bank.sync(payments);
  assert.deepEqual([summary.inserted, world.reports], [payments.length, []]);
  for (const [index, [what, , , , expected]] of SORTED.entries()) {
    assert.deepEqual(await decided(payments[index]), expected, what);
  }
});

test("money that left is spending although the bank calls it income, and never comes in", async () => {
  const wrong = payment("checking", 34, { label: "INCOME_WAGES" });
  await bank.sync([wrong]);
  assert.equal((await world.row(wrong)).type, "expense");
  assert.deepEqual(await world.totals(bank.user), { spending: 34, income: 0 });
});

test("a pending payment counts once it is posted, whatever was decided meanwhile", async () => {
  const pending = payment("checking", 61, { pending: true });
  const decidedEarly = payment("checking", 62, { pending: true });
  await bank.sync([pending, decidedEarly]);
  assert.deepEqual(await decided(pending), nothing("unknown"));
  await answer(decidedEarly, "bank_fee", { all: false });
  assert.deepEqual(await world.totals(bank.user), { spending: 0, income: 0 });

  const posted = [pending, decidedEarly].map((item) =>
    payment("checking", item.amount, { pending_transaction_id: item.transaction_id }));
  await bank.sync(posted, { removed: [pending, decidedEarly] });
  assert.deepEqual(await decided(posted[0]), paidForSomething);
  assert.deepEqual(await decided(posted[1]), ["bank_fee", "spending", "user_override"]);
  assert.deepEqual(await world.totals(bank.user), { spending: 123, income: 0 });
});

const arrive = async (amount, name, fields) => {
  const item = payment("checking", amount, { name, ...fields });
  await bank.sync([item]);
  return item;
};
/** The bank posts a pending payment under this name. */
const post = async (pending, name) => {
  const posted = payment("checking", pending.amount, { name, pending_transaction_id: pending.transaction_id });
  await bank.sync([posted], { removed: [pending] });
  return posted;
};

test("an answer for similar payments holds also when the bank posts them under another name, and is taken back for both", async () => {
  const alone = await arrive(4, "LYFT", { pending: true });
  await answer(alone, "unknown", { all: false });
  assert.deepEqual(await decided(await post(alone, "LYFT RIDE")), ["unknown", "nothing", "user_override"]);

  const out = nothing("unknown");
  // Whichever of these it is taken back for
  for (const last of [0, 1, 2, 3]) {
    const [name, booked] = [`UBER ${last}`, `UBER ${last} HELP.UBER.COM`];
    // The bank has said what these two are, and no answer below is given for them.
    const known = [payment("checking", 11, { name, label: PURCHASE, sides: ["merchant"] }), payment("checking", 12, { name, label: CARD_PAYMENT })];
    await bank.sync(known);
    const first = await arrive(5, name, { pending: true });
    await answer(first, "unknown");
    const rides = [
      await post(first, booked), await post(await arrive(6, name, { pending: true }), booked), await arrive(7, name), await arrive(8, booked),
    ];
    const are = async (...expected) => {
      for (const _sync of [1, 2]) {
        assert.deepEqual(await Promise.all([...known, ...rides].map(decided)), [spending, debt, ...expected], `${last}`);
        await bank.sync();
      }
    };
    await are(out, out, out, out);
    // The payment that was answered is known by both names, any other by its own.
    await answer(rides[3], "consumer_spend");
    await are(spending, spending, out, spending);
    if (last !== 1) {
      const lent = nothing("debt_payment");
      await answer(rides[0], "debt_payment");
      await are(lent, lent, lent, lent);
    }
    await answer(rides[last], "provider");
    await are(paidForSomething, paidForSomething, paidForSomething, paidForSomething);
    for (const later of [await arrive(9, name), await arrive(10, booked)]) assert.deepEqual(await decided(later), paidForSomething);
  }
});

test("when a payment gets a name that was answered before, the latest answer holds", async () => {
  const out = nothing("unknown");
  // The answer for the payment is the later one.
  const known = await arrive(9, "UBER TRIP");
  await answer(known, "consumer_spend");
  const ride = await arrive(5, "UBER", { pending: true });
  await answer(ride, "unknown");
  const rides = [known, await post(ride, "UBER TRIP"), await arrive(6, "UBER TRIP")];
  assert.deepEqual(await Promise.all(rides.map(decided)), [spending, out, out]);

  // The answer for the name is. This payment was answered itself.
  const lift = await arrive(15, "LYFT", { pending: true });
  await answer(lift, "unknown");
  await answer(await arrive(16, "LYFT RIDE"), "consumer_spend");
  const lifts = [await post(lift, "LYFT RIDE"), await arrive(17, "LYFT RIDE")];
  assert.deepEqual(await Promise.all(lifts.map(decided)), [out, spending]);

  // Two that were answered differently get one name.
  const pending = [await arrive(21, "Taxi A", { pending: true }), await arrive(22, "Taxi B", { pending: true })];
  await answer(pending[0], "unknown");
  await answer(pending[1], "consumer_spend");
  const taxis = pending.map(({ amount, transaction_id }) => payment("checking", amount, { name: "TAXI", pending_transaction_id: transaction_id }));
  await bank.sync(taxis, { removed: pending });
  assert.deepEqual(await Promise.all([...taxis, await arrive(23, "TAXI")].map(decided)), [out, spending, spending]);

  // What is said about money sent says nothing about money received, also when both
  // get the new name at once.
  const both = [await arrive(24, "Marketplace", { pending: true }), await arrive(-25, "Marketplace", { pending: true })];
  for (const item of both) await answer(item, "unknown");
  await bank.sync(both.map(({ amount, transaction_id }) =>
    payment("checking", amount, { name: "MARKETPLACE EU", pending_transaction_id: transaction_id })), { removed: both });
  assert.deepEqual(await Promise.all([await arrive(26, "MARKETPLACE EU"), await arrive(-27, "MARKETPLACE EU")].map(decided)), [out, out]);

  // What was said about it first is not said again under a third name.
  await answer(lifts[1], "consumer_spend");
  assert.deepEqual(await decided(lifts[0]), spending);
  await bank.sync([], { modified: [{ ...lifts[0], name: "LYFT CANADA" }] });
  assert.deepEqual(await Promise.all([lifts[0], await arrive(18, "LYFT CANADA")].map(decided)), [spending, paidForSomething]);
});

test("what the user has said about a payment stays, whatever the bank or another payment changes about its name", async () => {
  const out = nothing("unknown");
  // Both had one name when they were answered, one after the other.
  const alike = [await arrive(41, "POS PURCHASE", { pending: true }), await arrive(42, "POS PURCHASE", { pending: true })];
  for (const item of alike) await answer(item, "unknown");
  assert.deepEqual(await Promise.all([await post(alike[0], "BAR 12"), await post(alike[1], "SHOP 7")].map(decided)), [out, out]);

  // Another payment, left out later, gets the name of the rent before that is posted.
  for (const booked of ["LANDLORD", "LANDLORD LTD"]) {
    const rent = await arrive(900, "LANDLORD", { label: TO_ACCOUNT, pending: true });
    await answer(rent, "consumer_spend");
    const other = await arrive(5, "LANDL", { pending: true });
    await answer(other, "unknown");
    const posted = await post(other, "LANDLORD");
    assert.deepEqual(await Promise.all([await post(rent, booked), posted].map(decided)), [spending, out], booked);
    await answer(posted, "provider");
  }

  // Those that were listed with it as well, also when the bank explains them later.
  const listed = [await arrive(43, "SQ MARIA"), await arrive(44, "SQ MARIA")];
  await answer(listed[0], "consumer_spend");
  const explained = listed.map((item) => ({ ...payment("checking", item.amount, { name: "MARIA", label: TO_ACCOUNT }), transaction_id: item.transaction_id }));
  await bank.sync([], { modified: explained });
  assert.deepEqual(await Promise.all(explained.map(decided)), [spending, spending]);
});

test("an answer the user has corrected for its own payment does not follow that to a new name", async () => {
  const corrections = [(item) => answer(item, "consumer_spend", { all: false }), (item) => edit(item, { category: "groceries" })];
  for (const [index, correct] of corrections.entries()) {
    const hold = await arrive(5, "POS PURCHASE", { pending: true });
    await answer(hold, "unknown");
    await correct(hold);
    const rides = [await post(hold, `BAR ${index}`), await arrive(9, `BAR ${index}`)];
    assert.deepEqual((await Promise.all(rides.map(decided))).map(([, effect, state]) => [effect, state]),
      [["spending", index ? "not_required" : "user_override"], ["spending", "needs_review"]]);
  }
});

test("a payment the user moves to a Space keeps what they said about its payee", async () => {
  const space = await createSpace(world.db, bank.user);
  const text = { name: "Interac Sam", label: TO_ACCOUNT };
  const pending = [40, 41].map((amount) => payment("checking", amount, { ...text, pending: true }));
  await bank.sync(pending);
  await answer(pending[0], "consumer_spend");
  for (const item of pending) {
    const reply = await world.call("update-expense", {
      expenseId: (await world.row(item)).id, updates: { household_id: space },
    }, bank.user);
    assert.equal(reply.status, 200, JSON.stringify(reply.body));
  }
  // Also when the bank calls it something else once it is posted.
  const booked = pending.map((item, index) =>
    payment("checking", item.amount, { ...text, ...(index === 0 && { name: "SAM SMITH" }), pending_transaction_id: item.transaction_id }));
  await bank.sync(booked, { removed: pending });
  for (const _sync of [1, 2]) {
    assert.deepEqual(await Promise.all(booked.map(decided)), [spending, spending]);
    await bank.sync();
  }
  const later = payment("checking", 42, { ...text, name: "SAM SMITH" });
  await bank.sync([later]);
  assert.deepEqual(await decided(later), spending);

  // They take it back where the payments came from, not for what they had moved.
  await answer(later, "provider");
  for (const news of [{}, { website: "sam.test" }, { name: "SAM S." }]) {
    await bank.sync([], { modified: booked.map((item) => ({ ...item, ...news })) });
    assert.deepEqual(await Promise.all([...booked, later].map(decided)), [spending, spending, sent]);
  }
});

test("payments that look alike only while they are pending are not taken for one payee", async () => {
  const pending = [31, 32].map((amount) => payment("checking", amount, { name: "POS PURCHASE", pending: true }));
  await bank.sync(pending);
  await answer(pending[0], "unknown");
  const booked = pending.map((item, index) =>
    payment("checking", item.amount, { name: ["BAR 12", "GROCER 7"][index], pending_transaction_id: item.transaction_id }));
  const later = payment("checking", 33, { name: "BAR 12" });
  const bill = payment("checking", 35, { name: "POS PURCHASE", label: CARD_PAYMENT });
  await bank.sync([...booked, later, bill], { removed: pending });
  assert.deepEqual(await Promise.all([...booked, later].map(decided)), [nothing("unknown"), paidForSomething, nothing("unknown")]);

  // Also when both have been answered while they looked alike.
  const next = await arrive(34, "POS PURCHASE", { pending: true });
  await answer(next, "consumer_spend");
  assert.deepEqual(await decided(booked[0]), nothing("unknown"));
  const flowers = await post(next, "FLORIST 3");
  for (const value of ["debt_payment", "unknown"]) {
    await answer(booked[0], value);
    assert.deepEqual(await Promise.all([booked[0], flowers].map(decided)), [nothing(value), spending]);
  }
  // A later answer takes the place of the one before it, and was given for another payment.
  const [early, late] = [await arrive(36, "SQ 1", { pending: true }), await arrive(37, "SQ 1", { pending: true })];
  await answer(early, "unknown");
  await answer(late, "consumer_spend");
  assert.deepEqual(await decided(early), nothing("consumer_spend"));
  assert.deepEqual(await Promise.all([await post(early, "BISTRO"), await post(late, "BOOKS")].map(decided)), [paidForSomething, spending]);
});

test("what the user takes back about one payment, or has lost its other half, is what they said about its payee", async () => {
  const text = { name: "Online transfer", label: TO_ACCOUNT };
  const [first, other, saved] = [51, 52, 53].map((amount) => payment("checking", amount, text));
  const arrived = payment("savings", -53, { name: "Deposit", label: FROM_ACCOUNT });
  await bank.sync([first, other, saved, arrived]);
  await answer(first, "consumer_spend");
  assert.deepEqual(await Promise.all([first, other, saved].map(decided)), [spending, spending, sent]);
  await answer(other, "debt_payment", { all: false });
  await answer(other, "provider", { all: false });
  assert.deepEqual(await decided(other), spending);
  await bank.sync([], { removed: [arrived] });
  for (const _sync of [1, 2]) {
    assert.deepEqual(await Promise.all([first, other, saved].map(decided)), [spending, spending, spending]);
    await bank.sync();
  }
});

test("an answer that a payment brings to its new name holds for what has that name already", async () => {
  const hold = await arrive(54, "SQ LYFT", { pending: true });
  await answer(hold, "consumer_spend");
  // One waits for an answer. Another is the first of so many new ones that the
  // payment itself is stored long after it.
  const waiting = await arrive(55, "LYFT");
  assert.deepEqual(await decided(waiting), paidForSomething);
  const named = payment("checking", 56, { name: "LYFT", label: TO_ACCOUNT });
  const others = Array.from({ length: 500 }, () => payment("checking", 1, { label: PURCHASE, sides: ["merchant"] }));
  const posted = payment("checking", 54, { name: "LYFT", pending_transaction_id: hold.transaction_id });
  await bank.sync([named, ...others, posted], { removed: [hold] });
  assert.deepEqual(await Promise.all([waiting, named, posted].map(decided)), [spending, spending, spending]);
});

test("after an answer for a payee no sync changes a payment about which there is no news", async () => {
  for (const [value, expected] of [["consumer_spend", spending], ["transfer_out", sent], ["unknown", nothing("unknown")]]) {
    bank = await world.connect();
    // One text for many things: sent to somebody, to the user's savings, for a card, and paid in a shop.
    const text = { name: "Online transfer" };
    const [open, saved, bill, bought] = [
      payment("checking", 61, text), payment("checking", 62, text),
      payment("checking", 63, { ...text, label: CARD_PAYMENT }), payment("checking", 64, { ...text, label: PURCHASE, sides: ["merchant"] }),
    ];
    const arrived = payment("savings", -62, { name: "Deposit", label: FROM_ACCOUNT });
    await bank.sync([open, saved, bill, bought, arrived]);
    await answer(open, value);
    for (const _sync of [1, 2]) {
      assert.deepEqual(await Promise.all([open, saved, bill, bought, arrived].map(decided)), [expected, sent, debt, spending, received], value);
      await bank.sync();
    }
    // Nor does a detail that says nothing about who was paid, or for what.
    await bank.sync([], { modified: [open, saved, bill, bought].map((item) => ({ ...item, website: "bank.test" })) });
    assert.deepEqual(await Promise.all([open, saved, bill, bought].map(decided)), [expected, sent, debt, spending], value);
    // It holds for what comes after it. A transfer whose other half is known stays one.
    const later = payment("checking", 65, { ...text, label: CARD_PAYMENT });
    await bank.sync([later], { modified: [{ ...saved, date: daysAgo(9) }] });
    assert.deepEqual(await Promise.all([later, saved, arrived].map(decided)), [expected, sent, received], value);
  }
});

test("once there is news about a payment, the answer for its payee holds for it, too", async () => {
  const text = { name: "Online transfer", label: CARD_PAYMENT };
  const [open, pending, withdrawn, another] = [
    payment("checking", 66, { name: text.name }), payment("checking", 67, { ...text, pending: true }),
    payment("checking", 68, { ...text, label: "TRANSFER_OUT_WITHDRAWAL" }), payment("checking", 69, text),
  ];
  await bank.sync([open, pending, withdrawn, another]);
  await bank.sync([], { removed: [withdrawn] });
  await answer(open, "consumer_spend");
  assert.deepEqual(await Promise.all([open, pending, another].map(decided)), [spending, debt, debt]);
  // The bank posts one, sends one again, and calls one something else.
  const posted = payment("checking", 67, { ...text, pending_transaction_id: pending.transaction_id });
  const explained = { ...payment("checking", 69, { ...text, label: TO_ACCOUNT }), transaction_id: another.transaction_id };
  await bank.sync([posted, withdrawn], { removed: [pending], modified: [explained] });
  assert.deepEqual(await Promise.all([posted, withdrawn, explained].map(decided)), [spending, spending, spending]);
});

test("what was pending when its bank was disconnected counts once the user says what it is", async () => {
  const items = [71, 72, 73].map((amount) => payment("checking", amount, { pending: true }));
  await bank.sync(items);
  await bank.disconnect();
  assert.deepEqual(await world.totals(bank.user), { spending: 0, income: 0 });
  const booked = async () => Promise.all(items.map(async (item) => (await world.row(item)).analytics_is_final));
  await answer(items[0], "consumer_spend", { all: false });
  await answer(items[1], "transfer_out", { all: false });
  assert.deepEqual([await booked(), await world.totals(bank.user)], [[true, true, false], { spending: 71, income: 0 }]);
  // A new name is no answer, and an answer that is taken back is none any more.
  await edit(items[2], { merchant: "Sam" });
  await answer(items[0], "provider", { all: false });
  assert.deepEqual([await booked(), await world.totals(bank.user)], [[false, true, false], { spending: 0, income: 0 }]);
});

test("what the user said about a payee holds also when its bank is disconnected", async () => {
  const items = [74, 75].map((amount) => payment("checking", amount, { name: "Interac Sam" }));
  await bank.sync(items);
  await answer(items[0], "transfer_out", { all: false });
  await answer(items[1], "unknown");
  await bank.disconnect();
  await answer(items[0], "provider", { all: false });
  assert.deepEqual(await Promise.all(items.map(decided)), [nothing("unknown"), nothing("unknown")]);
});

test("money that reaches another own account is not spent, although the user has said that this payee's payments count", async () => {
  const text = { name: "Online transfer", label: TO_ACCOUNT };
  const deposit = (amount, fields) => payment("savings", -amount, { name: "Deposit", label: FROM_ACCOUNT, ...fields });
  const rent = payment("checking", 80, text);
  const waiting = payment("checking", 88, { ...text, pending: true });
  await bank.sync([rent, waiting]);
  await answer(rent, "consumer_spend");
  // The answer was given for the rent, whatever arrives. It was not for what is
  // pending or comes later, also when that takes days, or the bank says nothing
  // about one side.
  const booked = payment("checking", 88, { ...text, pending_transaction_id: waiting.transaction_id });
  const later = [payment("checking", 81, text), payment("checking", 82, text), payment("checking", 83, { name: text.name })];
  const arrived = [deposit(81), deposit(82, { date: daysAgo(6) }), deposit(83)];
  // Nobody says what arrived here, so the user's answer goes before a guess.
  const [lent, given] = [payment("checking", 84, text), payment("checking", 85, { name: text.name })];
  const [unnamed, unknown] = [payment("savings", -84), payment("savings", -85)];
  await bank.sync([booked, ...later, lent, given, deposit(80), deposit(88), ...arrived, unnamed, unknown], { removed: [waiting] });
  for (const _sync of [1, 2]) {
    assert.deepEqual(await Promise.all([rent, booked, ...later].map(decided)), [spending, sent, sent, sent, sent]);
    assert.deepEqual(await Promise.all(arrived.map(decided)), [received, received, received]);
    assert.deepEqual(await Promise.all([lent, given, unnamed, unknown].map(decided)), [spending, spending, gotSomething, gotSomething]);
    await bank.sync();
  }
  // Once the user says so, it is one, too.
  await answer(unnamed, "transfer_in", { all: false });
  assert.deepEqual(await Promise.all([lent, unnamed].map(decided)), [sent, ["transfer_in", "nothing", "user_override"]]);
  // Without its other half a payment is what they said about the payee: when the
  // bank takes that back, or no longer calls it money moved.
  await bank.sync([], { removed: [arrived[1]], modified: [{ ...arrived[0], name: "Cheque", personal_finance_category: null }] });
  for (const _sync of [1, 2]) {
    assert.deepEqual(await Promise.all([rent, ...later, lent].map(decided)), [spending, spending, spending, sent, sent]);
    assert.deepEqual(await decided(arrived[0]), gotSomething);
    await bank.sync();
  }
  // With it, it stays one, also when the bank gives it a name that was answered
  // since, or left out before.
  await answer(await arrive(1, "Left out"), "unknown");
  const [moved, wages, saved] = [[86, "Moved"], [87, "Nanny"], [89, "Saved"]].map(([amount, name]) => payment("checking", amount, { ...text, name }));
  const cheques = [payment("savings", -86), payment("savings", -89)];
  await bank.sync([moved, wages, saved, ...cheques]);
  await answer(wages, "consumer_spend");
  await bank.sync([], { modified: [{ ...moved, name: "Nanny" }, { ...saved, name: "Left out" }] });
  assert.deepEqual(await Promise.all([moved, wages, saved, ...cheques].map(decided)), [sent, spending, sent, received, received]);
  // An answer that was taken back is none. This one has its new name's, and that yields.
  const once = await arrive(90, "Once", { label: TO_ACCOUNT });
  for (const value of ["consumer_spend", "provider"]) await answer(once, value);
  await bank.sync([], { modified: [{ ...once, name: "Nanny" }] });
  assert.deepEqual(await decided(once), spending);
  await bank.sync([deposit(90)]);
  assert.deepEqual(await decided(once), sent);
});

test("money moved between the user's own accounts is recognised on both sides", async () => {
  const out = (amount, says) => payment("checking", amount, says);
  const into = (account, amount, says) => payment(account, -amount, says);
  const cases = [
    // Both sides named
    [out(500, { label: CARD_PAYMENT }), debt, into("card", 500, { label: CARD_PAYMENT, date: daysAgo(8) }), debt],
    // One side named, the other not, or as an income the bank cannot place
    [out(501, { label: TO_ACCOUNT }), sent, into("savings", 501, {}), received],
    [out(502, { label: TO_ACCOUNT }), sent, into("savings", 502, { label: "INCOME_OTHER_INCOME" }), received],
    [out(503, { label: SERVICE, confidence: "LOW", sides: ["financial_institution"] }), debt, into("card", 503, { label: CARD_PAYMENT }), debt],
    [out(504, { date: daysAgo(12) }), debt, into("card", 504, {}), debt],
    // Nobody says what either side is, and nothing else fits
    [out(505, {}), sent, into("savings", 505, {}), received],
    // Borrowed
    [payment("line", 506, {}), sent, into("checking", 506, {}), nothing("loan_disbursement")],
  ];
  await bank.sync(cases.flatMap(([left, , arrived]) => [left, arrived]));
  for (const [left, atHome, arrived, there] of cases) {
    assert.deepEqual([await decided(left), await decided(arrived)], [atHome, there], `${left.amount}`);
  }
  assert.deepEqual(await world.totals(bank.user), { spending: 0, income: 0 });
});

test("a transfer that takes days stays one, also when only the payee's other payments say what one side is", async () => {
  const deposit = (amount, date, label) => payment("savings", -amount, { name: "Deposit", date: daysAgo(date), label });
  await bank.sync([61, 62, 63].map((amount) => deposit(amount, 40, FROM_ACCOUNT)));
  const sides = [payment("checking", 90, { label: TO_ACCOUNT, date: daysAgo(12) }), deposit(90, 7, null)];
  await bank.sync(sides);
  for (const _sync of [1, 2, 3]) {
    assert.deepEqual(await Promise.all(sides.map(decided)), [sent, received]);
    await bank.sync();
  }
});

test("a mortgage counts once, also when the loan account is connected", async () => {
  const paid = payment("checking", 1800, { label: MORTGAGE });
  const arrived = payment("mortgage", -1800, { date: daysAgo(9) });
  const unnamed = payment("checking", 1801, {});
  const alsoArrived = payment("mortgage", -1801, {});
  await bank.sync([paid, arrived, unnamed, alsoArrived]);
  assert.deepEqual(await decided(paid), spending);
  assert.deepEqual(await decided(unnamed), spending);
  assert.deepEqual([await decided(arrived), await decided(alsoArrived)], [debt, debt]);
  assert.deepEqual(await world.totals(bank.user), { spending: 3601, income: 0 });
});

test("an instalment counts once, whatever kind of account the bank says it goes to", async () => {
  const mine = await world.connect({ accounts: ["checking"] });
  const labels = ["LOAN_PAYMENTS_CAR_PAYMENT", MORTGAGE, "LOAN_PAYMENTS_BNPL"];
  const kinds = [
    // A loan shows nowhere what it has paid for, whatever its bank calls it.
    ...["auto", "mortgage", "student", "loan", "consumer", "business", "commercial", "construction", "home equity loan", "other", "", null, "a new one"]
      .map((subtype) => ["loan", subtype, [spending, spending, spending]]),
    // An account its bank cannot name either.
    ["other", "other", [spending, spending, spending]],
    // What is bought with a credit line, or later paid for, is on the account.
    ...["line of credit", "commercial line of credit", "home equity", "overdraft", "buy now pay later"]
      .map((subtype) => ["loan", subtype, [debt, debt, debt]]),
    // Neither a home nor what is paid later is paid for on a card, which has the
    // same amount from elsewhere. PayPal Credit is what is paid later.
    ["credit", "credit card", [spending, spending, spending]],
    ["credit", "paypal", [spending, spending, debt]],
  ];
  const pairs = kinds.flatMap(([type, subtype, expected], place) => {
    mine.share(`${type} ${subtype}`, { kind: "line", type, subtype });
    return labels.map((label, index) => {
      const amount = 400 + place * 10 + index;
      const says = { label: subtype === "credit card" ? CARD_PAYMENT : label };
      return [payment("checking", amount, { label }), payment(`${type} ${subtype}`, -amount, says), expected[index]];
    });
  });
  await mine.sync(pairs.flatMap(([paid, arrived]) => [paid, arrived]));
  for (const [paid, arrived, expected] of pairs) {
    assert.deepEqual([await decided(paid), await decided(arrived)], [expected, debt], `${arrived.account} ${paid.amount}`);
  }
});

test("a household with every kind of debt: each expense counts once, and nothing else does", async () => {
  const mine = await everyKindOfDebt(world);
  const month = EVERY_KIND_OF_DEBT.map(([what, account, amount, says, counts]) => ({
    what, counts, sent: payment(account, amount, { name: what, ...says }),
  }));
  await mine.sync(month.map(({ sent }) => sent));
  const effects = { 1: "spending", [-1]: "refund", 0: "nothing", income: "income" };
  for (const { what, counts, sent } of month) {
    assert.deepEqual((await decided(sent)).slice(1), [effects[counts], "not_required"], what);
  }
  assert.deepEqual(await world.totals(mine.user), EVERY_TOTAL);
  const { questions, transfers } = await world.ask(mine.user, "get_bank_payment_questions_v1");
  assert.deepEqual([questions, transfers], [[], []], "there is nothing to ask");

  // The same in any order, one payment at a time.
  const slowly = await everyKindOfDebt(world);
  for (const { sent } of month.toReversed()) {
    await slowly.sync([{ ...sent, transaction_id: `late-${sent.transaction_id}` }]);
  }
  assert.deepEqual(await world.totals(slowly.user), EVERY_TOTAL);
});

test("what a loan charges counts, unless it is in instalments that do", async () => {
  const mine = await world.connect({ accounts: ["checking", "someLoan"] });
  const interest = payment("someLoan", 61, { label: "BANK_FEES_INTEREST_CHARGE" });
  const answered = payment("someLoan", 9, { label: "BANK_FEES_LATE_FEES" });
  const arrived = payment("someLoan", -389, {});
  await mine.sync([interest, answered, arrived]);
  assert.deepEqual(await decided(interest), ["bank_fee", "spending", "not_required"], "nobody says what the loan is for");
  await world.ask(mine.user, "set_transaction_analytics_override_v1", mine.user, (await world.row(answered)).id, "bank_fee");

  const paid = payment("checking", 389, { label: "LOAN_PAYMENTS_CAR_PAYMENT" });
  await mine.sync([paid]);
  assert.deepEqual([await decided(paid), await decided(arrived), await decided(interest)], [spending, debt, debt]);
  assert.deepEqual(await decided(answered), ["bank_fee", "spending", "user_override"], "the user has said so");

  const later = payment("someLoan", 60, { label: "BANK_FEES_INTEREST_CHARGE", date: daysAgo(2) });
  await mine.sync([later]);
  assert.deepEqual(await decided(later), debt, "the next month as well");
  assert.deepEqual(await world.totals(mine.user), { spending: 398, income: 0 });

  await mine.sync([], { removed: [paid] });
  assert.deepEqual(
    [await decided(interest), await decided(later)], Array(2).fill(["bank_fee", "spending", "not_required"]));
});

const CAR = "LOAN_PAYMENTS_CAR_PAYMENT";
const LATER = "LOAN_PAYMENTS_BNPL";
const INTEREST = { label: "BANK_FEES_INTEREST_CHARGE" };
const ONCE = { all: false };
const shoes = (amount = 160) => payment("payLater", amount, { label: PURCHASE, sides: ["merchant"] });
const carMonth = (days = 10, label = CAR) => [
  payment("checking", 389, { label, name: "TOYOTA FINANCIAL", date: daysAgo(days) }),
  payment("someLoan", -389, { date: daysAgo(days) }),
  payment("someLoan", 61, { ...INTEREST, date: daysAgo(days) }),
];
const say = async (bank, transaction, analyticsClass, { all = true } = {}) =>
  world.ask(bank.user, `set_transaction_analytics_override${all ? "_group" : ""}_v1`, bank.user, (await world.row(transaction)).id, analyticsClass);
const file = async (bank, transaction, category) => {
  const reply = await world.call(
    "update-expense", { expenseId: (await world.row(transaction)).id, updates: { category } }, bank.user);
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
};

// [what happens, accounts, payments, spending, what the user does before or after the sync]
const BORROWED = [
  ["the user says the car is spending", ["checking", "someLoan"], () => carMonth(), 389,
    { after: (bank, [paid]) => say(bank, paid, "consumer_spend", ONCE) }],
  ["for every month of the car", ["checking", "someLoan"], () => [...carMonth(40), ...carMonth()], 778,
    { after: (bank, [paid]) => say(bank, paid, "consumer_spend") }],
  ["the user files the car", ["checking", "someLoan"], () => carMonth(), 389,
    { after: (bank, [paid]) => file(bank, paid, "car payment") }],
  ["the user had written the car down", ["checking", "someLoan"], () => carMonth(), 389,
    { before: (bank) => world.record(bank.user, 389, { merchant: "Toyota Financial", category: "car payment" }) }],
  ["the bank names the car in one month only", ["checking", "someLoan"],
    () => [...carMonth(40), ...carMonth(10, "LOAN_PAYMENTS_OTHER_PAYMENT")], 778],
  ["the car is paid with a card", ["card", "someLoan"],
    () => carMonth().map((item) => (item.account === "checking" ? { ...item, account: "card" } : item)), 389],
  ["the lender lists principal and interest", ["checking", "someLoan"], () => [
    payment("checking", 389, { label: CAR }), payment("someLoan", -328, {}), payment("someLoan", -61, INTEREST), payment("someLoan", 61, INTEREST),
  ], 389],
  ["the lender books it a week later", ["checking", "someLoan"], () => [
    payment("checking", 389, { label: CAR, date: daysAgo(17) }), payment("someLoan", -389, {}), payment("someLoan", 61, INTEREST),
  ], 389],
  ["a part of the shoes is paid with a card", ["card", "payLater"], () => [
    shoes(), payment("card", 40, { label: LATER }), payment("payLater", -40, { label: LATER }),
  ], 160],
  ["two parts are paid at once", ["checking", "payLater"], () => [
    shoes(), payment("checking", 80, { label: LATER }), payment("payLater", -40, { label: LATER }), payment("payLater", -40, { label: LATER }),
  ], 160],
  ["the user files a part under debt payments", ["checking", "payLater"], () => [
    payment("checking", 40, { label: LATER }), payment("payLater", -40, { label: LATER }), shoes(),
  ], 160, { after: (bank, [part]) => file(bank, part, "debt payments") }],
  ["the user had written the part down as one", ["checking", "payLater"], () => [
    shoes(), payment("checking", 40, { label: LATER, name: "KLARNA" }), payment("payLater", -40, { label: LATER }),
  ], 160, { before: (bank) => world.record(bank.user, 40, { merchant: "Klarna", category: "debt payments" }) }],
  ["a card is paid with the same amount from elsewhere", ["checking", "card"], () => [
    payment("checking", 50, { label: LATER, name: "KLARNA" }), payment("card", -50, { label: CARD_PAYMENT, date: daysAgo(7) }),
  ], 50],
  ["a credit line lists principal and interest", ["checking", "heloc"], () => [
    payment("heloc", 5000, { label: PURCHASE, sides: ["merchant"] }), payment("heloc", 41, INTEREST),
    payment("checking", 250, { label: MORTGAGE }), payment("heloc", -209, {}), payment("heloc", -41, INTEREST),
  ], 5041],
  ["a personal loan is paid with a card", ["card", "personalLoan"], () => [
    payment("card", 210, { label: "LOAN_PAYMENTS_PERSONAL_LOAN_PAYMENT" }), payment("personalLoan", -210, {}), payment("personalLoan", 33, INTEREST),
  ], 33],
  // Only this one, as the user said: the loan stays what it is.
  ["the user counts one payment of a personal loan", ["checking", "personalLoan"], () => [40, 10].flatMap((days) => [
    payment("checking", 210, { label: "LOAN_PAYMENTS_PERSONAL_LOAN_PAYMENT", date: daysAgo(days) }),
    payment("personalLoan", -210, { date: daysAgo(days) }), payment("personalLoan", 33, { ...INTEREST, date: daysAgo(days) }),
  ]), 276, { after: (bank, [paid]) => say(bank, paid, "consumer_spend", ONCE) }],
  ["a car payment bounces", ["checking", "someLoan"], () => [
    ...[389, -389].map((amount, index) => payment("checking", amount, { label: CAR, date: daysAgo(10 - index * 3) })),
    ...[-389, 389].map((amount, index) => payment("someLoan", amount, { label: CAR, date: daysAgo(10 - index * 3) })),
  ], 0],
];

test("what is bought with borrowed money counts once, however it is paid back, listed or answered", async (t) => {
  for (const [what, accounts, bought, expected, { before: first, after: then } = {}] of BORROWED) {
    await t.test(what, async () => {
      const mine = await world.connect({ accounts });
      const items = bought();
      await first?.(mine);
      await mine.sync(items);
      await then?.(mine, items);
      assert.deepEqual(await world.totals(mine.user), { spending: expected, income: 0 });
      // Whatever comes later: a day without news, and one with another payment.
      await mine.sync();
      await mine.sync([payment(accounts[0], 7, { label: PURCHASE, sides: ["merchant"], date: daysAgo(1) })]);
      assert.deepEqual(await world.totals(mine.user), { spending: expected + 7, income: 0 });
    });
  }
});

test("a loan stays paid with instalments when the bank they came from is gone", async () => {
  const from = await world.connect({ accounts: ["checking"] });
  const lender = await world.connect({ user: from.user, accounts: ["someLoan"] });
  const [paid, ...onLoan] = carMonth();
  await from.sync([paid]);
  await lender.sync(onLoan);
  await from.disconnect();
  await lender.sync([payment("someLoan", 60, { ...INTEREST, date: daysAgo(2) })]);
  assert.deepEqual(await world.totals(from.user), { spending: 389, income: 0 });
});

test("transfers are matched across banks and Spaces of one user, never with somebody else's", async () => {
  const space = await createSpace(world.db, bank.user);
  const other = await world.connect({ user: bank.user, household: space, accounts: ["savings"] });
  const stranger = await world.connect({ accounts: ["savings"] });
  const left = payment("checking", 700, { label: TO_ACCOUNT });
  const arrived = payment("savings", -700, {});
  const unrelated = payment("checking", 701, { label: TO_ACCOUNT });
  const theirs = payment("savings", -701, {});
  await bank.sync([left, unrelated]);
  await other.sync([arrived]);
  await stranger.sync([theirs]);
  assert.deepEqual([await decided(left), await decided(arrived)], [sent, received]);
  assert.equal((await world.row(arrived)).classification_source, "matched_transfer");
  assert.deepEqual(await decided(theirs), gotSomething);
});

test("equal amounts that are no transfer stay what they are", async () => {
  const cases = [
    // A purchase and a salary, both known
    [payment("card", 40, { label: PURCHASE, sides: ["merchant"] }), spending],
    [payment("checking", -40, { label: "INCOME_WAGES" }), income],
    // A shop, or an unsure purchase, against an unnamed payment in
    [payment("card", 41, { sides: ["merchant"] }), spending],
    [payment("checking", -41, {}), gotSomething],
    [payment("card", 42, { label: PURCHASE, confidence: "LOW" }), spending],
    [payment("checking", -42, {}), gotSomething],
    // Bought by card for a friend, who pays it back
    [payment("card", 49, { label: "OTHER_OTHER", confidence: "LOW" }), spending],
    [payment("checking", -49, { label: FROM_ACCOUNT }), received],
    // Two that fit one: nobody can say which
    [payment("checking", 48, {}), paidForSomething],
    [payment("checking", 48, {}), paidForSomething],
    [payment("savings", -48, {}), gotSomething],
    // Too far apart, the same direction, the same account, another currency
    [payment("checking", 43, {}), paidForSomething],
    [payment("savings", -43, { label: FROM_ACCOUNT, date: daysAgo(6) }), received],
    [payment("checking", 44, {}), paidForSomething],
    [payment("savings", 44, { label: TO_ACCOUNT }), sent],
    [payment("checking", 45, {}), paidForSomething],
    [payment("checking", -45, { label: FROM_ACCOUNT }), received],
    [payment("checking", 46, {}), paidForSomething],
    [payment("savings", -46, { label: FROM_ACCOUNT, iso_currency_code: "USD" }), received],
    // Still open on one side
    [payment("checking", 47, {}), paidForSomething],
    [payment("savings", -47, { label: FROM_ACCOUNT, pending: true }), received],
  ];
  await bank.sync(cases.map(([item]) => item));
  for (const [item, expected] of cases) {
    assert.deepEqual(await decided(item), expected, `${item.account} ${item.amount}`);
  }
});

test("equal transfers are matched one to one: both named, then unexplained, then nearest", async () => {
  const [from, to] = [{ label: FROM_ACCOUNT }, { label: TO_ACCOUNT }];
  const out = [10, 10, 9].map((days) => payment("checking", 70, { date: daysAgo(days) }));
  const into = [payment("savings", -70, from), payment("savings", -70, from)];
  // Its named other side is further away than a payment nobody explains.
  const named = payment("checking", 71, to);
  const otherSide = payment("savings", -71, { ...from, date: daysAgo(9) });
  const unnamed = payment("savings", -71, {});
  // A salary the bank is unsure about, and further away the unexplained one.
  const saved = payment("checking", 72, to);
  const salary = payment("savings", -72, { label: "INCOME_WAGES", confidence: "LOW" });
  const arrived = payment("savings", -72, { date: daysAgo(9) });
  await bank.sync([...out, ...into, named, otherSide, unnamed, saved, salary, arrived]);
  assert.deepEqual([await decided(out[0]), await decided(out[1])], [sent, sent]);
  assert.deepEqual(await decided(out[2]), paidForSomething, "no payment in is left");
  assert.deepEqual(await decided(unnamed), gotSomething);
  assert.deepEqual(await decided(salary), income);
  assert.deepEqual(await decided(arrived), received);
});

test("a transfer is recognised when the other side comes later, and let go when the bank takes it back", async () => {
  const unnamed = payment("savings", -81, {});
  const named = payment("checking", 81, { label: TO_ACCOUNT, date: daysAgo(9) });
  await bank.sync([unnamed]);
  assert.deepEqual(await decided(unnamed), gotSomething);
  const { addedTransactions } = await bank.sync([named, payment("savings", -82, {}), payment("checking", 82, { label: TO_ACCOUNT })]);
  assert.deepEqual(await decided(unnamed), received);
  assert.deepEqual(
    addedTransactions.filter(({ type }) => type === "income").map((row) => [row.analytics_class, row.classification_review_state]),
    [["transfer_in", "not_required"]],
    "the app gets the settled row at once",
  );

  // The user hid the other side; it happened all the same.
  const hidden = (await world.row(named)).id;
  await world.db.query("update public.expenses set deleted_at = now(), deleted_reason = 'user_deleted' where id = $1", [hidden]);
  await bank.sync();
  assert.deepEqual(await decided(unnamed), received);
  await world.db.query("update public.expenses set deleted_at = null, deleted_reason = null where id = $1", [hidden]);

  await bank.sync([], { removed: [named] });
  assert.deepEqual(await decided(unnamed), gotSomething);
});

test("one answer covers the payee, now and later, in any script", async () => {
  // The same payee, as banks write it from month to month.
  const payees = [
    ["Interac  J. Landlord ", "INTERAC  J. LANDLORD"],
    ["家賃　山田不動産", "家賃 山田不動産"],
    ["ОПЛАТА КВАРТИРЫ ИВАНОВ", "Оплата квартиры Иванов"],
    ["کرایہ مکان احمد", "کرایہ مکان احمد"],
    ["ค่าเช่าห้อง คุณสมชาย", "ค่าเช่าห้อง คุณสมชาย"],
    ["ＳＥＰＡ Überweisung Müller", "SEPA ÜBERWEISUNG MÜLLER"],
  ];
  for (const [index, [first, again]] of payees.entries()) {
    const rent = (amount, name, fields) => payment("checking", amount + index, { name, ...fields });
    const waiting = [rent(900, first), rent(950, again, { date: daysAgo(40) })];
    const back = rent(-50, first);
    const other = rent(901, `${first} 2`);
    const known = rent(75, first, { label: TO_ACCOUNT });
    await bank.sync([...waiting, back, other, known]);
    assert.equal((await answer(waiting[1], "consumer_spend")).updated_count, 2, first);
    for (const item of waiting) assert.deepEqual(await decided(item), spending, first);
    // The other direction, another payee and what the bank had named stay.
    assert.deepEqual(await decided(back), gotSomething);
    assert.deepEqual(await decided(other), paidForSomething);
    assert.deepEqual(await decided(known), sent);

    const next = rent(1000, again, { date: daysAgo(3) });
    await bank.sync([next]);
    assert.deepEqual(await decided(next), spending, first);
    // The bank corrects the payment: the answer still holds.
    await bank.sync([], { modified: [{ ...next, amount: 1100 + index }] });
    assert.deepEqual(await decided(next), spending);
  }
});

test("what the bank says about a payee holds for its payments that come without a word", async () => {
  const from = (name) => (account, amount, fields) => payment(account, amount, { name, ...fields });
  const [bakery, club, person, mixed, shop] = ["パン屋 やまだ", "نادي النور", "J. Tremblay", "Kiosk", "ZARA 0412"].map(from);
  const groceries = { label: "FOOD_AND_DRINK_GROCERIES" };
  const silent = {
    bakery: bakery("checking", 11, {}), club: club("checking", 12, {}), person: person("checking", 13, {}), mixed: mixed("checking", 14, {}),
    // Money back: from a shop the bank has named, and on a card from one that it has not.
    back: bakery("savings", -5, {}), cardBack: shop("card", -30, {}), cardPayment: payment("card", -300, { name: "Payment received" }),
  };
  // Without a word about anybody they are all open, whatever comes later.
  await bank.sync([...Object.values(silent), shop("card", 80, {}), mixed("checking", 15, { label: PURCHASE }), mixed("checking", 16, { label: TO_ACCOUNT })]);
  assert.deepEqual(await decided(silent.bakery), paidForSomething);
  assert.deepEqual(await decided(silent.back), gotSomething);
  assert.deepEqual(await decided(silent.cardBack), refund);
  await bank.sync([
    bakery("card", 20, groceries),
    ...[21, 22, 23].map((amount) => club("checking", amount, { label: TO_ACCOUNT, confidence: "LOW" })),
    ...[24, 25].map((amount) => person("checking", amount, { label: TO_ACCOUNT, confidence: "LOW" })),
  ]);
  const state = async (item) => [...(await decided(item)), (await world.row(item)).category];
  assert.deepEqual(await state(silent.bakery), [...spending, "groceries"]);
  assert.deepEqual(await state(silent.back), [...refund, "groceries"]);
  assert.deepEqual(await state(silent.club), [...sent, "transfers"]);
  // Twice is not enough to count money as nothing, and neither are two opinions.
  assert.deepEqual(await decided(silent.person), paidForSomething);
  assert.deepEqual(await decided(silent.mixed), paidForSomething);
  assert.deepEqual(await decided(silent.cardPayment), debt);

  // The bank's own word on a payment, and the user's, go before it.
  await edit(silent.club, { category: "fitness" });
  await bank.sync([], { modified: [{ ...silent.bakery, ...payment("checking", 11, { label: "FOOD_AND_DRINK_COFFEE", name: "パン屋 やまだ" }), transaction_id: silent.bakery.transaction_id }] });
  assert.deepEqual(await state(silent.club), [...spending, "fitness"]);
  assert.deepEqual(await state(silent.bakery), [...spending, "coffee & snacks"]);
  // It holds in one Space of one user.
  const elsewhere = await world.connect();
  const theirs = club("checking", 26, {});
  await elsewhere.sync([theirs]);
  assert.deepEqual(await decided(theirs), paidForSomething);
  await bank.disconnect();
  assert.deepEqual(await state(silent.back), [...refund, "groceries"]);
});

test("a payment without a word that arrived in another account is a transfer, whoever is paid with this text otherwise", async () => {
  const text = { name: "Online banking 0091" };
  const paid = [31, 32, 33].map((amount) => payment("checking", amount, { ...text, label: SERVICE, confidence: "LOW" }));
  const [left, arrived] = [payment("checking", 400, text), payment("savings", -400, { name: "Deposit", label: FROM_ACCOUNT })];
  await bank.sync([...paid, left, arrived]);
  assert.deepEqual([await decided(left), await decided(arrived)], [sent, received]);
  // The other half can come later than the first guess.
  const [early, late] = [payment("checking", 500, text), payment("savings", -500, { name: "Deposit", label: FROM_ACCOUNT })];
  await bank.sync([early]);
  assert.deepEqual(await decided(early), spending);
  await bank.sync([late]);
  assert.deepEqual([await decided(early), await decided(late)], [sent, received]);
});

test("one answer covers one person, not everybody paid through the same app", async () => {
  const zelle = (amount, name) => payment("checking", amount, { name, merchant_name: "Zelle" });
  const [landlord, savings] = [zelle(1500, "ZELLE TO LANDLORD"), zelle(3000, "ZELLE TO MY SAVINGS")];
  await bank.sync([landlord, savings]);
  assert.equal((await answer(landlord, "transfer_out")).updated_count, 1);
  assert.deepEqual(await decided(savings), paidForSomething);
  const [next, loan] = [zelle(1550, "Zelle to landlord"), zelle(7000, "ZELLE TO BROTHER LOAN")];
  await bank.sync([next, loan]);
  assert.deepEqual(await decided(next), sent);
  assert.deepEqual(await decided(loan), paidForSomething);
});

test("an answer for a payee goes before the category of the payment it was given for", async () => {
  const brother = (amount, fields) => payment("checking", amount, { name: "Interac Brother", ...fields });
  const [lent, gift, open] = [brother(71), brother(72), brother(73, { date: daysAgo(40) })];
  await bank.sync([lent, gift, open]);
  await edit(gift, { category: "gifts" });
  // As the apps do it: the payment itself is saved, then the answer for its payee.
  await edit(lent, { category: "family", analytics_class: "debt_payment" });
  assert.equal((await answer(lent, "debt_payment")).updated_count, 2);
  const expectAll = async (...expected) => {
    for (const [index, item] of [lent, gift, open].entries()) assert.deepEqual(await decided(item), expected[index]);
  };
  await expectAll([...debt.slice(0, 2), "user_override"], spending, debt);
  await bank.sync([], { modified: [{ ...lent, amount: 74 }] });
  await expectAll([...debt.slice(0, 2), "user_override"], spending, debt);
  // Taken back, its category says what it is.
  await answer(lent, "provider");
  await expectAll(spending, spending, paidForSomething);
});

test("another answer replaces the one before it, and can be taken back", async () => {
  const member = (amount, fields) => payment("checking", amount, { name: "Interac Member", ...fields });
  const waiting = [member(151), member(152)];
  await bank.sync(waiting);
  await answer(waiting[0], "debt_payment");
  const older = member(153, { date: daysAgo(60) });
  await bank.sync([older]);
  assert.deepEqual(await decided(older), debt);
  // The same answer again, as after a lost reply, and then another one.
  for (const [value, expected] of [["debt_payment", debt], ["transfer_out", sent], ["transfer_out", sent]]) {
    assert.equal((await answer(waiting[1], value)).updated_count, 3);
    for (const item of [...waiting, older]) assert.deepEqual(await decided(item), expected);
  }

  for (const _twice of [1, 2]) {
    await answer(waiting[1], "provider");
    for (const item of [...waiting, older]) assert.deepEqual(await decided(item), paidForSomething);
  }
  const later = member(154);
  await bank.sync([later]);
  assert.deepEqual(await decided(later), paidForSomething, "it is forgotten for later payments too");
  assert.deepEqual(await rows(world.db, "select 1 from public.bank_payee_answers where user_id = $1", [bank.user]), []);
});

test("an answer stays with the user and the Space it was given in", async () => {
  const name = "Interac Shared Name";
  const first = payment("checking", 300, { name });
  await bank.sync([first]);
  await answer(first, "transfer_out");
  const inSpace = await world.connect({ user: bank.user, household: await createSpace(world.db, bank.user) });
  const stranger = await world.connect();
  for (const elsewhere of [inSpace, stranger]) {
    const item = payment("checking", 300, { name });
    await elsewhere.sync([item]);
    assert.deepEqual(await decided(item), paidForSomething);
    const { id } = await world.row(item);
    await assert.rejects(
      world.ask(bank.user, "set_transaction_analytics_override_group_v1", stranger.user, id, "income"),
      /Unauthorized/,
    );
  }
  await assert.rejects(
    world.ask(stranger.user, "set_transaction_analytics_override_v1", stranger.user, (await world.row(first)).id, "income"),
    /Transaction not found/,
  );
});

test("the user's word on one payment beats the payee's, and an answer fits the direction", async () => {
  const club = (amount) => payment("checking", amount, { name: "Interac Club" });
  const [first, second] = [club(141), club(142)];
  await bank.sync([first, second]);
  await answer(first, "transfer_out");
  await answer(second, "bank_fee", { all: false });
  await bank.sync([], { modified: [first, second].map((item) => ({ ...item, amount: item.amount + 10 })) });
  assert.deepEqual(await decided(first), sent);
  assert.deepEqual(await decided(second), ["bank_fee", "spending", "user_override"]);

  // "Spending" for money that came back is a refund, not more spending.
  const back = payment("checking", -20, { name: "Interac Club" });
  await bank.sync([back]);
  await answer(back, "consumer_spend", { all: false });
  assert.deepEqual(await decided(back), ["refund_or_reversal", "refund", "user_override"]);
  await answer(back, "provider", { all: false });
  assert.deepEqual(await decided(back), gotSomething);
});

test("what the user leaves out of the totals stays out, and so does the other half of a transfer", async () => {
  const [once, always] = [payment("checking", 181, { name: "Interac Once" }), payment("checking", 182, { name: "Interac Always" })];
  // Money moved between two accounts, without a word from the bank.
  const [left, arrived] = [payment("checking", 183, { name: "Out" }), payment("savings", -183, { name: "In" })];
  // A shop, and an equal gift on the same day.
  const [bought, gift] = [payment("checking", 184, { label: PURCHASE, sides: ["merchant"] }), payment("savings", -184, { name: "Gift" })];
  await bank.sync([once, always, left, arrived, bought, gift]);
  await answer(once, "unknown", { all: false });
  await answer(always, "unknown");
  await answer(left, "unknown", { all: false });
  await answer(bought, "unknown", { all: false });
  const next = payment("checking", 185, { name: "Interac Always" });
  const [moved, landed] = [payment("checking", 186, { name: "Interac Always", label: TO_ACCOUNT }), payment("savings", -186, { label: FROM_ACCOUNT })];
  await bank.sync([next, moved, landed], { modified: [once, always, left].map((item) => ({ ...item, date: daysAgo(9) })) });
  const [out, outByPayee] = [["unknown", "nothing", "user_override"], nothing("unknown")];
  assert.deepEqual(await decided(once), out);
  assert.deepEqual([await decided(always), await decided(next)], [outByPayee, outByPayee]);
  assert.deepEqual([await decided(left), await decided(arrived)], [out, received]);
  assert.deepEqual([await decided(moved), await decided(landed)], [outByPayee, received]);
  assert.deepEqual([await decided(bought), await decided(gift)], [out, gotSomething]);
  assert.deepEqual(await world.totals(bank.user), { spending: 0, income: 184 });
});

test("the category a user picks decides what a payment is, for this payment alone", async () => {
  const gym = (amount, fields) => payment("checking", amount, { name: "Interac Gym", ...fields });
  const [bought, waits, moved, aside, wages] = [
    gym(171), gym(172), gym(173, { label: PURCHASE }), gym(174, { label: TO_ACCOUNT }), payment("checking", -175, {}),
  ];
  await bank.sync([bought, waits, moved, aside, wages]);
  await edit(bought, { category: "fitness" });
  await edit(moved, { category: "transfers" });
  await edit(aside, { category: "savings" });
  await edit(wages, { category: "salary" });
  const check = async () => {
    assert.deepEqual(await decided(bought), spending);
    assert.deepEqual(await decided(waits), paidForSomething, "no word about the payee");
    assert.deepEqual(await decided(moved), sent);
    assert.deepEqual(await decided(aside), spending, "money put aside counts where the user budgets it");
    assert.deepEqual(await decided(wages), income);
  };
  await check();
  // The bank sends them all again, changed.
  await bank.sync([], { modified: [bought, waits, moved, aside, wages].map((item) => ({ ...item, name: `${item.name} 2`, amount: item.amount * 2 })) });
  await check();
  assert.deepEqual(
    [await world.row(bought), await world.row(moved)].map((row) => [row.category, row.amount_cents / 100]),
    [["fitness", 342], ["transfers", 346]],
  );
});

test("what a payment counts as can be changed in the app, and left to the bank again", async () => {
  const bought = payment("checking", 176, { label: PURCHASE, sides: ["merchant"] });
  await bank.sync([bought]);
  const { data } = await edit(bought, { analytics_class: "transfer_out" });
  const byHand = ["transfer_out", "nothing", "user_override"];
  assert.deepEqual(decision(data), byHand, "the app gets the payment as it is now");
  await edit(bought, { date: daysAgo(12) });
  await bank.sync([], { modified: [{ ...bought, amount: 177 }] });
  assert.deepEqual(await decided(bought), byHand);

  // An answer in the same edit goes before the category, a later category decides anew.
  await edit(bought, { category: "groceries", analytics_class: "debt_payment" });
  assert.deepEqual(await decided(bought), ["debt_payment", "nothing", "user_override"]);
  await edit(bought, { category: "clothing", analytics_class: "debt_payment" });
  assert.deepEqual(await decided(bought), ["debt_payment", "nothing", "user_override"], "also the same one again");
  await edit(bought, { category: "gifts" });
  assert.deepEqual(await decided(bought), spending);

  await edit(bought, { analytics_class: "income" });
  assert.deepEqual(await decided(bought), ["consumer_spend", "spending", "user_override"], "no income leaves an account");
  await edit(bought, { category: "transfers", analytics_class: "cash_movement" });
  assert.deepEqual(decision((await edit(bought, { analytics_class: null })).data), sent, "the category is still the user's");

  const reply = await world.call(
    "update-expense",
    { expenseId: (await world.row(bought)).id, updates: { analytics_class: "salary" } },
    bank.user,
  );
  assert.deepEqual([reply.status, reply.body.code], [400, "VALIDATION_ERROR"]);
});

test("an edit of one side of a transfer settles the other at once", async () => {
  const left = payment("checking", 178, { label: TO_ACCOUNT, date: daysAgo(90) });
  const arrived = payment("savings", -178, { label: "INCOME_OTHER_INCOME", confidence: "LOW", date: daysAgo(90) });
  await bank.sync([left, arrived]);
  const both = async () => [await decided(left), await decided(arrived)];
  assert.deepEqual(await both(), [sent, received]);
  await edit(left, { category: "groceries" });
  assert.deepEqual(await both(), [spending, income]);
  await edit(left, { category: "transfers" });
  assert.deepEqual(await both(), [sent, received]);
  const reply = await world.call(
    "update-transactions-batch",
    { transactionIds: [(await world.row(left)).id], updates: { category: "gifts" } },
    bank.user,
  );
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  assert.deepEqual(await both(), [spending, income]);
  await edit(left, { analytics_class: "transfer_out" });
  assert.deepEqual(await both(), [["transfer_out", "nothing", "user_override"], received]);

  // The edit is saved also when this fails: the next sync settles the rest.
  world.fails = ({ name }) =>
    name === "settle_edited_payments_v1" ? { data: null, error: { message: "timeout" } } : null;
  await edit(left, { category: "groceries" });
  world.fails = null;
  assert.deepEqual(await both(), [spending, received]);
  await bank.sync([payment("checking", 5, {})]);
  assert.deepEqual(await both(), [spending, income]);
});

test("a payment whose split changes in the same edit counts as the user says", async () => {
  const partner = await createUser(world.db);
  const space = await createSpace(world.db, bank.user, [partner]);
  const shared = await world.connect({ user: bank.user, household: space });
  const dinner = payment("checking", 90, { name: "Interac Dinner" });
  await shared.sync([dinner]);
  const { id } = await world.row(dinner);
  const group = await world.split(id, bank.user, space, [[bank.user, 4500], [partner, 4500]]);
  // The harness cannot read rows inside rows.
  world.fails = async ({ name, operation }) =>
    name === "expense_split_groups" && operation === "select"
      ? {
        data: {
          ...(await rows(world.db, "select * from public.expense_split_groups where id = $1", [group]))[0],
          expense_split_lines: [{ is_settled: false }, { is_settled: false }],
        },
        error: null,
      }
      : null;
  const reply = await world.call(
    "update-expense",
    {
      expenseId: id,
      updates: { analytics_class: "consumer_spend" },
      splitUpdate: { splitType: "amount", memberSplits: [{ userId: bank.user, amount: 60 }, { userId: partner, amount: 30 }] },
    },
    bank.user,
  );
  world.fails = null;
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  assert.deepEqual(decision(reply.body.data), ["consumer_spend", "spending", "user_override"]);
  assert.deepEqual(await decided(dinner), ["consumer_spend", "spending", "user_override"]);
  assert.deepEqual(await world.shares(group), { [bank.user]: 6000, [partner]: 3000 });
});

test("money the user files under savings still arrived in their other account", async () => {
  const left = payment("checking", 400, { label: TO_ACCOUNT });
  await bank.sync([left]);
  await edit(left, { category: "savings" });
  const arrived = payment("savings", -400, {});
  await bank.sync([arrived]);
  assert.deepEqual([await decided(left), await decided(arrived)], [spending, received]);
  assert.deepEqual(await world.totals(bank.user), { spending: 400, income: 0 });
});

test("what a category says a payment is, by its key in the catalog", async () => {
  const said = [
    ["fees & charges", "out", "bank_fee"],
    ["Fees & Charges", "out", "bank_fee"],
    ["bank fees", "out", "bank_fee"],
    ["bank fees", "in", "refund_or_reversal"],
    ["taxes", "out", "consumer_spend"],
    ["transfers", "in", "transfer_in"],
    ["debt payments", "out", "debt_payment"],
    ["debt payments", "out", "debt_payment", "debt"],
    // A home or a purchase can be filed there as well, so the bank's word stands.
    ["debt payments", "out", null, "instalment"],
    ["debt payments", "out", null, "pay_later"],
    ["salary", "in", "income"],
    ["refunds", "in", "refund_or_reversal"],
    ["uncategorized", "out", null],
    ["家庭菜園", "out", "consumer_spend"],
  ];
  for (const [category, direction, expected, bankSays = null] of said) {
    const [{ kind }] = await rows(
      world.db, "select public.expense_class_from_category_v1($1, $2, $3, false) as kind", [category, direction, bankSays]);
    assert.equal(kind, expected, `${category} ${direction} ${bankSays}`);
  }
});

test("an edit of something else decides nothing", async () => {
  const asked = payment("checking", 181, {});
  const transfer = payment("checking", 182, { label: TO_ACCOUNT });
  await bank.sync([asked, transfer]);
  for (const [item, expected] of [[asked, paidForSomething], [transfer, sent]]) {
    const { category } = await world.row(item);
    await edit(item, { raw_text: "For Anna", category });
    assert.deepEqual(await decided(item), expected);
    assert.equal((await world.row(item)).raw_text, "For Anna");
  }
});

test("a sync without news writes no row", async () => {
  const answered = payment("checking", 101, { name: "Known payee" });
  await bank.sync([
    answered,
    payment("checking", 102, { label: TO_ACCOUNT }), payment("savings", -102, {}),
    payment("checking", 103, { label: CARD_PAYMENT }), payment("card", -103, { label: CARD_PAYMENT }),
    payment("checking", 104, {}), payment("savings", -104, {}),
  ]);
  await answer(answered, "consumer_spend");
  await bank.sync([payment("checking", 105, { name: "Known payee" })]);
  const versions = () =>
    rows(world.db, "select id, sync_revision, updated_at from public.expenses where user_id = $1 order by id", [bank.user]);
  const first = await versions();
  await bank.sync();
  await bank.sync();
  assert.deepEqual(await versions(), first);
});

test("settling the payments of one person does not look at anybody else's", async () => {
  await bank.sync([payment("checking", 106, { label: TO_ACCOUNT }), payment("savings", -106, { label: FROM_ACCOUNT })]);
  // PostgreSQL knows nothing about the tables here, as after a restore, and reads
  // them whole when a statement doesn't name the person.
  const looks = () =>
    world.db.transaction(async (tx) => {
      const calls = async () => (await rows(
        tx, "select coalesce(sum(calls), 0)::int as n from pg_stat_xact_user_functions where funcname = 'bank_transfer_side_v1'"))[0].n;
      await tx.query("set local track_functions = 'all'");
      const start = await calls();
      await tx.query("select public.settle_bank_transactions_v1($1)", [bank.user]);
      return await calls() - start;
    });
  const alone = await looks();
  assert.ok(alone > 0);
  const other = await world.connect();
  await other.sync(Array.from({ length: 30 }, (_, place) => payment("checking", 200 + place, {})));
  assert.equal(await looks(), alone);
});

test("disconnecting keeps what was settled", async () => {
  const first = payment("checking", 111, { name: "Payee" });
  const items = [
    first, payment("checking", 112, {}), payment("savings", -112, { label: FROM_ACCOUNT }),
    payment("card", -113, {}), payment("checking", 115, { label: "BANK_FEES_ATM_FEES" }), payment("checking", 116, {}),
  ];
  await bank.sync(items);
  await answer(first, "transfer_out");
  const before = await Promise.all(items.map(decided));
  assert.deepEqual(before, [sent, sent, received, debt, ["bank_fee", "spending", "not_required"], paidForSomething]);
  const totals = await world.totals(bank.user);
  // cleanupRemovedPlaidConnection (shared/plaid-remove.ts)
  await world.db.query(
    "update public.expenses set bank_account_id = null, raw_provider_payload = null, updated_at = now() where user_id = $1", [bank.user]);
  await world.db.query("delete from public.bank_accounts where user_id = $1", [bank.user]);
  assert.deepEqual(await Promise.all(items.map(decided)), before);
  assert.deepEqual(await world.totals(bank.user), totals);
});

test("what users record themselves counts as it always did", async () => {
  const user = await createUser(world.db);
  await grantPlus(world.db, user);
  await world.record(user, 20);
  await world.record(user, -500, { category: "salary" });
  await world.record(user, 30, { category: "debt payments" });
  assert.deepEqual(await world.totals(user), { spending: 50, income: 500 });
});

test("one place decides what a payment counts as, and nothing of the old one is back", async () => {
  const old = [
    "classify_plaid_transaction_v1", "set_expense_classification_review_v1", "apply_correlated_plaid_classification_v1",
    "persist_expense_classification_override_v1", "finalize_posted_user_override_v1", "plaid_update_keeps_classification_v1",
    "apply_plaid_sync_batch_v1", "apply_plaid_sync_batch_v2_legacy",
  ];
  assert.deepEqual(await rows(
    world.db, "select proname from pg_proc where pronamespace = 'public'::regnamespace and proname = any($1)", [old]), []);
  const deciders = await rows(
    world.db,
    `select t.tgname as name from pg_trigger t join pg_proc p on p.oid = t.tgfoid
    where t.tgrelid = 'public.expenses'::regclass and not t.tgisinternal and p.prosrc ~ 'new\\.(analytics|classification)_[a-z_]+ *:='`);
  assert.deepEqual(deciders.map(({ name }) => name), ["set_expense_analytics_classification_v1"]);
});

test("only the server can settle payments, and nobody reads the answers", async () => {
  const rights = await rows(
    world.db,
    `select name, has_function_privilege('authenticated', to_regproc('public.' || name), 'execute') as allowed
     from unnest(array['settle_bank_transactions_v1', 'settle_edited_payments_v1', 'apply_payee_answers_v1',
       'answer_payee_of_entry_v1', 'bank_payee_key_v1', 'bank_transfer_side_v1',
       'set_transaction_analytics_override_v1']) name order by name`,
  );
  assert.deepEqual(rights.filter(({ allowed }) => allowed).map(({ name }) => name), ["set_transaction_analytics_override_v1"]);
  await assert.rejects(world.ask(bank.user, "settle_bank_transactions_v1", bank.user), /permission denied/);
  const [{ allowed }] = await rows(world.db, "select has_table_privilege('authenticated', 'public.bank_payee_answers', 'select') as allowed");
  assert.equal(allowed, false);
});
