// A payment counts once, also when the user has recorded it as well: typed in,
// scanned, imported, or reported by Apple Pay or a notification
// (20261229110100). The real sync runs on the real schema, in both orders.
import assert from "node:assert/strict";
import { before, beforeEach, describe, test } from "node:test";
import { bankWorld, daysAgo, decision, payment, rows } from "./bank-world.mjs";
import { createSpace, createUser, newId } from "./full-schema-postgres.mjs";

const SHOP = { label: "GENERAL_MERCHANDISE_SUPERSTORES", sides: ["merchant"] };

let world;
let user;
let bank;
before(async () => {
  world = await bankWorld();
  for (const days of [10, 11, 12]) {
    await world.db.query(
      "insert into public.currency_rate_daily(base_currency, rate_date, rates, source) values ('USD', $1, $2, 'test')",
      [daysAgo(days), JSON.stringify({ USD: 1, CAD: 1.4, EUR: 0.9, JPY: 150, KWD: 0.31 })],
    );
  }
});
beforeEach(async () => {
  bank = await world.connect();
  user = bank.user;
});

const live = async (owner = user) =>
  rows(world.db, "select * from public.expenses where user_id = $1 and deleted_at is null order by date, id", [owner]);
const match = async (own) =>
  (await rows(world.db, "select * from public.bank_payment_matches where expense_id = $1", [own]))[0];
/** Checks that `own` holds the bank's payment, and that it counts once. */
const isOne = async (own, transaction, evidence) => {
  const row = await world.byId(own);
  assert.equal(row.provider_transaction_id, transaction.transaction_id, "the entry holds the bank's payment");
  assert.equal(row.deleted_at, null);
  const held = await match(own);
  assert.equal(held?.evidence, evidence);
  const hidden = await world.byId(held.bank_expense_id);
  assert.deepEqual([hidden.deleted_reason, hidden.provider_transaction_id], ["bank_payment_matched", null]);
  return row;
};
const areTwo = async (own, transaction) => {
  const [entry, payed] = [await world.byId(own), await world.row(transaction)];
  assert.notEqual(entry.id, payed.id);
  assert.deepEqual([entry.provider, entry.deleted_at, payed.deleted_at], [null, null, null]);
};
const asked = async () =>
  (await world.ask(user, "get_bank_payment_questions_v1")).pairs
    .map(({ entry, payment: paid }) => [entry.expense_id, paid.expense_id]);

// Entry and bank payment have the same amount, direction and day.
const SAME_PAYEE = [
  ["a branch number and no accent", { merchant: "Café Nero" }, { name: "CAFE NERO 0412 LONDON" }],
  ["a name only in the description", { raw_text: "Loblaws" }, { name: "LOBLAWS #1029 TORONTO ON", merchant_name: "Loblaws" }],
  ["an apostrophe", { merchant: "McDonald's" }, { name: "MCDONALDS F12345" }],
  ["an umlaut written as two letters", { merchant: "Bäckerei Müller" }, { name: "BAECKEREI MUELLER SAGT DANKE" }],
  ["Nordic letters", { merchant: "Smørrebrød Århus" }, { name: "SMOERREBROED AARHUS DK" }],
  ["Japanese, with a full-width space", { merchant: "スターバックス" }, { name: "スターバックス　渋谷店" }],
  ["Russian, with another letter", { merchant: "Пятёрочка" }, { name: "ПЯТЕРОЧКА 7744" }],
  ["Urdu", { merchant: "کافی شاپ لاہور" }, { name: "کافی شاپ لاہور 22" }],
  ["Thai", { merchant: "สตาร์บัคส์" }, { name: "สตาร์บัคส์ สยาม" }],
  ["Korean", { merchant: "이마트" }, { name: "이마트 성수점" }],
];
// What must stay two payments, and whether the user is asked.
const NOT_CLEAR = [
  ["nobody named", { category: "groceries" }, SHOP, true],
  ["another script", { merchant: "Starbucks" }, { ...SHOP, name: "スターバックス" }, true],
  ["another shop", { merchant: "Esso" }, { ...SHOP, name: "Petro Canada 1290" }, true],
  ["another amount", { merchant: "Loblaws", amount_cents: 1999 }, { ...SHOP, name: "Loblaws" }, false],
  ["the other direction", { merchant: "Loblaws", type: "income" }, { ...SHOP, name: "Loblaws" }, false],
  ["a week before", { merchant: "Loblaws", date: daysAgo(16) }, { ...SHOP, name: "Loblaws" }, false],
  ["a week after", { merchant: "Loblaws", date: daysAgo(4) }, { ...SHOP, name: "Loblaws" }, false],
  ["a few days after and nobody named", { category: "groceries", date: daysAgo(7) }, SHOP, false],
  ["a few days after in another currency", { merchant: "Loblaws", currency: "EUR", amount_cents: 1286, date: daysAgo(7) }, { ...SHOP, name: "Loblaws" }, false],
  ["another currency that is not worth the same", { merchant: "Loblaws", currency: "EUR" }, { ...SHOP, name: "Loblaws" }, false],
];

for (const isBankFirst of [false, true]) {
  describe(isBankFirst ? "the bank first, the entry later" : "the entry first, the bank later", () => {
    /** Entry and payment in this order. */
    const both = async (entry, says, amount = 20) => {
      const transaction = payment("checking", amount, says);
      const fields = { category: "coffee", ...entry };
      let own;
      if (isBankFirst) await bank.sync([transaction]);
      own = await world.record(user, amount, fields);
      if (!isBankFirst) await bank.sync([transaction]);
      return [own, transaction];
    };

    for (const [what, entry, says] of SAME_PAYEE) {
      test(`the same payee: ${what}`, async () => {
        const [own, transaction] = await both(entry, says);
        const row = await isOne(own, transaction, "payee");
        assert.equal(row.category, "coffee", "the entry keeps its words");
        assert.deepEqual(await world.totals(user), { spending: 20, income: 0 });
      });
    }

    for (const [what, entry, says, isAsked] of NOT_CLEAR) {
      test(`never one payment by itself: ${what}`, async () => {
        const [own, transaction] = await both(entry, says);
        await areTwo(own, transaction);
        await bank.sync();
        await areTwo(own, transaction);
        assert.deepEqual(await asked(), isAsked ? [[own, (await world.row(transaction)).id]] : []);
      });
    }

    // The bank: bought ten days ago, booked the day after.
    const bought = { name: "ZALANDO SE 4711", authorized_date: daysAgo(10), date: daysAgo(9) };

    for (const [what, days, isInWallet] of [
      ["an order written down when it was placed and charged when it shipped", 15, false],
      ["written down days later with that day", 4, false],
      ["without a name, in the wallet of the account", 13, true],
    ]) {
      test(`a few days off, and nothing else fits: ${what}`, async () => {
        await bank.sync();
        const [own, transaction] = await both({
          date: daysAgo(days), ...(isInWallet ? { account_id: (await bank.wallet("checking")).id } : { merchant: "Zalando" }),
        }, bought, 89.9);
        const row = await isOne(own, transaction, isInWallet ? "wallet" : "payee");
        assert.equal(row.date.toISOString().slice(0, 10), daysAgo(days), "the entry keeps its day");
        assert.deepEqual(await world.totals(user), { spending: 89.9, income: 0 });
      });
    }

    test("a few days off, and it is not clear: both stay, and nobody is asked", async () => {
      await bank.sync([payment("checking", 4.5, { name: "Tim Hortons 0412", date: daysAgo(24) })]);
      const wallet = (await bank.wallet("checking")).id;
      // One coffee is paid in cash, another by card.
      const coffee = await both({ merchant: "Tim Hortons", date: daysAgo(14) }, { name: "Tim Hortons 0412", authorized_date: daysAgo(10) }, 4.5);
      await areTwo(...coffee);
      // Two shops charged what the entry says, and two entries say what one shop charged.
      const shops = [["Esso 12", 10], ["Shell 7", 16]].map(([name, days]) =>
        payment("checking", 60, { name, authorized_date: daysAgo(days), date: daysAgo(days) }));
      const order = payment("checking", 89.9, bought);
      const record = async () => [
        await world.record(user, 60, { date: daysAgo(13), account_id: wallet }),
        await world.record(user, 89.9, { merchant: "Zalando", date: daysAgo(14) }),
        await world.record(user, 89.9, { merchant: "Zalando", date: daysAgo(13) }),
      ];
      if (isBankFirst) await bank.sync([...shops, order]);
      const own = await record();
      if (!isBankFirst) await bank.sync([...shops, order]);
      await bank.sync();
      if (!isBankFirst) {
        await areTwo(own[0], shops[0]);
        await areTwo(own[0], shops[1]);
        await areTwo(own[1], order);
        await areTwo(own[2], order);
      }
      assert.deepEqual(await asked(), []);
      // Three coffees, three times 60 and the order three times; where the bank was first,
      // the order was matched before the user wrote the second one.
      assert.deepEqual(await world.totals(user), { spending: isBankFirst ? 373.3 : 463.2, income: 0 });
    });

    test("a purchase in another currency, at the rate of its day", async () => {
      // 45.00 EUR are 70.00 CAD that day; the bank took a little more.
      const [own, transaction] = await both(
        { merchant: "Hotel Adlon", currency: "EUR", amount_cents: 4500 }, { ...SHOP, name: "HOTEL ADLON BERLIN" }, 71.5);
      const row = await isOne(own, transaction, "foreign_payee");
      assert.deepEqual(
        [row.currency, row.amount_cents, row.original_currency, row.original_amount_cents], ["CAD", 7150, "EUR", 4500]);
      assert.deepEqual(await world.totals(user), { spending: 71.5, income: 0 });
    });

    test("income is matched like spending", async () => {
      const [own, transaction] = await both(
        { merchant: "ACME GmbH", category: "salary" }, { label: "INCOME_WAGES", name: "ACME GMBH PAYROLL" }, -2400);
      await isOne(own, transaction, "payee");
      assert.deepEqual(await world.totals(user), { spending: 0, income: 2400 });
    });

    test("one entry takes one of two equal payments, and one payment one of two entries", async () => {
      const coffees = [payment("checking", 4.5, { name: "Tim Hortons" }), payment("checking", 4.5, { name: "Tim Hortons" })];
      const bus = payment("checking", 3.35, { name: "TTC Transit" });
      const record = async () => [
        await world.record(user, 4.5, { merchant: "Tim Hortons" }),
        await world.record(user, 3.35, { merchant: "TTC" }),
        await world.record(user, 3.35, { merchant: "TTC" }),
      ];
      if (isBankFirst) await bank.sync([...coffees, bus]);
      const own = await record();
      if (!isBankFirst) await bank.sync([...coffees, bus]);
      assert.equal((await live()).length, 4);
      assert.deepEqual(await world.totals(user), { spending: 15.7, income: 0 });
      assert.ok(await match(own[0]));
      assert.equal(Boolean(await match(own[1])) !== Boolean(await match(own[2])), true);
    });

    test("somebody else's entry, or one in another Space, is another payment", async () => {
      const friend = await createUser(world.db);
      const space = await createSpace(world.db, user, [friend]);
      const transaction = payment("checking", 20, { name: "Loblaws" });
      if (isBankFirst) await bank.sync([transaction]);
      const theirs = await world.record(friend, 20, { merchant: "Loblaws" });
      const shared = await world.record(user, 20, { merchant: "Loblaws", household_id: space });
      if (!isBankFirst) await bank.sync([transaction]);
      await areTwo(theirs, transaction);
      await areTwo(shared, transaction);
    });

    test("an entry that a friend has paid is not on the user's account", async () => {
      const friend = await createUser(world.db);
      const space = await createSpace(world.db, user, [friend]);
      const shared = await world.connect({ user, household: space });
      const transaction = payment("checking", 20, { name: "Loblaws" });
      if (isBankFirst) await shared.sync([transaction]);
      const own = await world.record(user, 20, { merchant: "Loblaws", household_id: space, payer_user_id: friend });
      if (!isBankFirst) await shared.sync([transaction]);
      await areTwo(own, transaction);
    });
  });
}

test("entries without any name are matched where the user keeps their books alongside the bank", async () => {
  const amounts = [11, 12, 13, 14, 15];
  const own = [];
  for (const amount of amounts) own.push(await world.record(user, amount, { category: "groceries" }));
  // Two of three more were paid in cash, one names another shop.
  for (const amount of [101, 102]) await world.record(user, amount, { category: "groceries" });
  const named = await world.record(user, 16, { merchant: "Esso" });
  const paid = amounts.map((amount) => payment("checking", amount, SHOP));
  const other = payment("checking", 16, { ...SHOP, name: "Petro Canada" });
  await bank.sync([...paid, other]);
  for (const [index, id] of own.entries()) await isOne(id, paid[index], "habit");
  await areTwo(named, other);
  assert.deepEqual(await asked(), [[named, (await world.row(other)).id]], "another name is a question here");
  assert.deepEqual(await world.totals(user), { spending: 65 + 203 + 32, income: 0 });
});

test("with four such entries, or among many paid in cash, the user is asked", async () => {
  for (const [repeated, cash] of [[4, 0], [5, 5]]) {
    const other = await world.connect();
    const paid = [];
    for (let index = 0; index < repeated; index += 1) {
      await world.record(other.user, 11 + index, { category: "groceries" });
      paid.push(payment("checking", 11 + index, SHOP));
    }
    for (let index = 0; index < cash; index += 1) await world.record(other.user, 200 + index);
    await other.sync(paid);
    assert.equal((await live(other.user)).length, 2 * repeated + cash);
    const { pairs } = await world.ask(other.user, "get_bank_payment_questions_v1");
    assert.equal(pairs.length, repeated);
  }
});

test("an entry in the wallet of the account is the account's payment, unless it names somebody else", async () => {
  await bank.sync();
  const wallet = await bank.wallet("checking");
  const own = await world.record(user, 30, { category: "groceries", account_id: wallet.id });
  const other = await world.record(user, 31, { merchant: "Corner Store", account_id: wallet.id });
  const paid = [payment("checking", 30, SHOP), payment("checking", 31, { ...SHOP, name: "7-ELEVEN 2931" })];
  await bank.sync(paid);
  await isOne(own, paid[0], "wallet");
  await areTwo(other, paid[1]);
  assert.deepEqual(await asked(), [[other, (await world.row(paid[1])).id]]);
});

// Planned badly, this took minutes: after a first sync the database expects one row.
test("a thousand entries kept by hand are matched in seconds", async () => {
  const shop = (index) => `Shop ${index % 90}`;
  const said = Array.from({ length: 1000 }, (_, index) => ({
    amount: 3 + (index * 7) % 397, date: daysAgo(2 + index % 300), name: shop(index),
    own: index % 100 === 0 ? "Aunt Mia" : shop(index),
  }));
  await world.db.query(
    `insert into public.expenses(user_id, date, amount_cents, currency, category, merchant, type)
     select $1, entry.date::date, entry.amount * 100, 'CAD', 'groceries', entry.own, 'expense'
     from jsonb_to_recordset($2) entry(date text, amount integer, own text)`, [user, JSON.stringify(said)]);
  const start = performance.now();
  await bank.sync(said.map(({ amount, ...says }) => payment("checking", amount, { ...SHOP, ...says })));
  const [{ matched }] = await rows(world.db,
    "select count(*)::integer as matched from public.bank_payment_matches where user_id = $1", [user]);
  assert.equal(matched, 990);
  const questions = await world.ask(user, "get_bank_payment_questions_v1");
  assert.equal(questions.pairs.length, 10, "another name is a question here");
  const seconds = (performance.now() - start) / 1000;
  assert.ok(seconds < 30, `it took ${seconds} seconds`);
});

// In the wallet of the account, where only another payee keeps two rows apart.
test("two shops are told apart in any script, also when a note names what both sell", async () => {
  await bank.sync();
  const wallet = (await bank.wallet("checking")).id;
  const cases = [
    // Not one letter in common
    [{ merchant: "Lidl" }, { name: "COSTCO" }, null],
    [{ merchant: "KFC" }, { name: "SUBWAY 231" }, null],
    [{ merchant: "星巴克" }, { name: "麦当劳" }, null],
    [{ merchant: "Старбакс" }, { name: "МУЖ" }, null],
    [{ merchant: "Starbucks", raw_text: "Coffee" }, { name: "BLUE BOTTLE COFFEE" }, null],
    [{ merchant: "Lidl", raw_text: "Food" }, { name: "COSTCO", merchant_name: "Costco", original: "FOOD" }, null],
    // The bank's name in the note, and a note where nobody is named
    [{ merchant: "Lunch", raw_text: "With Ana at Sushi Kiro" }, { name: "SUSHI KIRO 12", merchant_name: "Sushi Kiro" }, "payee"],
    [{ raw_text: "Coffee" }, { name: "BLUE BOTTLE COFFEE" }, "payee"],
    // Another script says nothing.
    [{ merchant: "Starbucks" }, { name: "スターバックス" }, "wallet"],
    [{ merchant: "星巴克" }, { name: "STARBUCKS 0412" }, "wallet"],
  ];
  const own = [];
  for (const [index, [entry]] of cases.entries()) {
    own.push(await world.record(user, 31 + index, { ...entry, account_id: wallet }));
  }
  const paid = cases.map(([, { original, ...says }], index) =>
    payment("checking", 31 + index, { ...SHOP, ...says, ...(original && { name: original }) }));
  await bank.sync(paid);
  for (const [index, [entry, says, evidence]] of cases.entries()) {
    const what = `${entry.merchant} and ${says.name}`;
    assert.equal((await match(own[index]))?.evidence ?? null, evidence, what);
    if (!evidence) await areTwo(own[index], paid[index]);
  }
  assert.equal((await asked()).length, cases.filter(([, , evidence]) => !evidence).length, "the user is asked");
});

test("when two shops charged the same, the user says which", async () => {
  await bank.sync();
  const wallet = await bank.wallet("checking");
  const own = await world.record(user, 9.99, { category: "groceries", account_id: wallet.id });
  const paid = ["Netflix", "Spotify"].map((name) =>
    payment("checking", 9.99, { label: "ENTERTAINMENT_TV_AND_MOVIES", sides: ["merchant"], name }));
  await bank.sync(paid);
  assert.equal(await match(own), undefined);
  const [[entry, suspected]] = await asked();
  assert.equal(entry, own);
  const { provider_transaction_id: id } = await world.byId(suspected);
  await world.ask(user, "join_bank_payment_v1", own, suspected);
  await isOne(own, { transaction_id: id }, "user");
  assert.deepEqual(await asked(), []);
});

test("the entry keeps what the user wrote and follows the bank from then on", async () => {
  const own = await world.record(user, 50, {
    merchant: "Chez Léa", raw_text: "Birthday dinner", category: "gifts", date: daysAgo(11),
    receipt_image_url: "https://example.test/receipt.jpg",
  });
  const pending = payment("checking", 50, { ...SHOP, name: "CHEZ LEA", pending: true });
  await bank.sync([pending]);
  const held = await isOne(own, pending, "payee");
  const words = (row) => [row.merchant, row.raw_text, row.category, row.receipt_image_url, row.date.toISOString().slice(0, 10)];
  const written = words(held);
  assert.deepEqual(written.slice(0, 4), ["Chez Léa", "Birthday dinner", "gifts", "https://example.test/receipt.jpg"]);
  assert.deepEqual(await world.totals(user), { spending: 50, income: 0 }, "it counts before the bank has posted it");

  // Posted with a tip, under another name and a day later.
  const posted = payment("checking", 58, {
    ...SHOP, name: "CHEZ LEA PARIS 11", date: daysAgo(9), pending_transaction_id: pending.transaction_id,
  });
  await bank.sync([posted], { removed: [pending] });
  const row = await isOne(own, posted, "payee");
  assert.deepEqual([words(row), row.amount_cents], [written, 5800]);
  assert.deepEqual(await world.totals(user), { spending: 58, income: 0 });

  // The bank takes it back: what the user recorded is theirs.
  await bank.sync([], { removed: [posted] });
  const left = await world.byId(own);
  assert.deepEqual([words(left), left.amount_cents, left.provider, left.deleted_at], [written, 5000, null, null]);
  assert.deepEqual(await world.totals(user), { spending: 50, income: 0 });
  assert.equal((await live()).length, 1);
});

test("the day the user wrote stays, also when the bank agreed with it at first", async () => {
  const own = [];
  for (const amount of [51, 52]) own.push(await world.record(user, amount, { merchant: "Loblaws" }));
  const booked = payment("checking", 51, { ...SHOP, name: "LOBLAWS", authorized_date: null });
  const pending = payment("checking", 52, { ...SHOP, name: "LOBLAWS", pending: true });
  await bank.sync([booked, pending]);
  // Now the bank names the day of the purchase, and posts the other one later.
  const posted = payment("checking", 52, { ...SHOP, name: "LOBLAWS", date: daysAgo(8), pending_transaction_id: pending.transaction_id });
  await bank.sync([posted], { modified: [{ ...booked, authorized_date: daysAgo(12) }], removed: [pending] });
  const days = async () => (await live()).map((row) => row.date.toISOString().slice(0, 10));
  for (const [index, transaction] of [booked, posted].entries()) await isOne(own[index], transaction, "payee");
  assert.deepEqual(await days(), [daysAgo(10), daysAgo(10)]);
  // Taken apart, the bank's payment has the bank's day.
  await world.ask(user, "separate_bank_payment_v1", own[0]);
  assert.deepEqual(await days(), [daysAgo(12), daysAgo(10), daysAgo(10)]);
});

for (const words of [{ merchant: "Loblaws", raw_text: "Snacks" }, { raw_text: "Loblaws" }]) {
  test(`a match is undone with one tap, for good, and both are complete again: ${Object.keys(words)}`, async () => {
    const own = await world.record(user, 20, { ...words, category: "coffee" });
    const transaction = payment("checking", 20, {
      ...SHOP,
      name: "LOBLAWS 1029",
      merchant_name: "Loblaws",
      website: "loblaws.ca",
      logo_url: "https://plaid-merchant-logos.plaid.com/loblaws_1.png",
    });
    const before = await world.byId(own);
    await bank.sync([transaction]);
    const held = await isOne(own, transaction, "payee");
    const { bank_expense_id: hidden } = await match(own);
    assert.deepEqual(await world.ask(user, "separate_bank_payment_v1", own), { expense_id: own, bank_expense_id: hidden });

    const after = await world.byId(own);
    const counters = ["updated_at", "sync_revision", "sync_version", "classification_version"];
    for (const row of [before, after]) for (const key of counters) delete row[key];
    assert.deepEqual(after, before);
    const paid = await world.row(transaction);
    assert.deepEqual([paid.id, paid.merchant, paid.raw_text, paid.deleted_at], [hidden, "Loblaws", "LOBLAWS 1029", null]);
    assert.equal(paid.account_id, (await bank.wallet("checking")).id);
    assert.deepEqual(await world.totals(user), { spending: 40, income: 0 });
    assert.notEqual(held.account_id, undefined);

    // Neither a sync, nor a change by the bank, nor the question brings it back.
    await bank.sync([], { modified: [{ ...transaction, amount: 21 }] });
    await bank.sync([], { modified: [transaction] });
    await areTwo(own, transaction);
    assert.deepEqual(await asked(), []);

    // The user can.
    await world.ask(user, "join_bank_payment_v1", own, hidden);
    await isOne(own, transaction, "user");
    assert.deepEqual(await world.totals(user), { spending: 20, income: 0 });
  });
}

test("taken apart, each has its own words again, and the entry what the user has changed since", async () => {
  const change = async (id, updates) => {
    const reply = await world.call("update-expense", { expenseId: id, updates }, user);
    assert.equal(reply.status, 200, JSON.stringify(reply.body));
  };
  const [cash, other] = [await world.openWallet(user), await world.openWallet(user, { name: "Other" })];
  const transaction = payment("checking", 20, { ...SHOP, name: "LOBLAWS 1029", merchant_name: "Loblaws" });
  await bank.sync([transaction]);
  const paid = (await world.row(transaction)).id;
  await change(paid, { category: "cabin", merchant: "Loblaws cabin", account_id: other });
  const own = await world.record(user, 20, { merchant: "Loblaws", raw_text: "Snacks", category: "coffee", account_id: cash });
  const words = async (id) => {
    const row = await world.byId(id);
    return [row.merchant, row.raw_text, row.category, row.account_id];
  };
  // While they are one, what the user had changed on the bank's row goes first.
  await isOne(own, transaction, "payee");
  assert.deepEqual(await words(own), ["Loblaws cabin", "Snacks", "cabin", other]);
  await change(own, { raw_text: "Snacks for Sam" });
  await world.ask(user, "separate_bank_payment_v1", own);
  assert.deepEqual(await words(own), ["Loblaws", "Snacks for Sam", "coffee", cash]);
  assert.deepEqual(await words(paid), ["Loblaws cabin", "LOBLAWS 1029", "cabin", other]);
});

test("what the user says and corrects while they are one stays with the entry", async () => {
  const change = async (id, updates) => {
    const reply = await world.call("update-expense", { expenseId: id, updates }, user);
    assert.equal(reply.status, 200, JSON.stringify(reply.body));
  };
  const counts = async (id) => decision(await world.byId(id)).slice(0, 2);
  const paid = [20, 21, 22, 23].map((amount) => payment("checking", amount, { ...SHOP, name: "Sam", pending: amount === 21 }));
  const own = [];
  for (const { amount } of paid) own.push(await world.record(user, amount, { merchant: "Sam", category: "family" }));
  await world.ask(user, "set_transaction_analytics_override_v1", user, own[2], "debt_payment");
  await bank.sync(paid);
  for (const [index, transaction] of paid.entries()) await isOne(own[index], transaction, "payee");

  // Taken apart: the answer was given for the entry, the bank's row goes by the bank.
  await change(own[0], { analytics_class: "debt_payment" });
  await world.ask(user, "separate_bank_payment_v1", own[0]);
  assert.deepEqual(await counts(own[0]), ["debt_payment", "nothing"]);
  assert.deepEqual(await counts((await world.row(paid[0])).id), ["consumer_spend", "spending"]);
  // The bank takes back a pending payment, and posts it later.
  await change(own[1], { analytics_class: "debt_payment" });
  await bank.sync([], { removed: [paid[1]] });
  assert.equal((await world.byId(own[1])).provider, null);
  assert.deepEqual(await counts(own[1]), ["debt_payment", "nothing"]);
  const posted = payment("checking", 21, { ...SHOP, name: "Sam", date: daysAgo(9) });
  await bank.sync([posted]);
  await isOne(own[1], posted, "payee");
  assert.deepEqual(await counts(own[1]), ["debt_payment", "nothing"]);
  // An answer from before the match that was taken back since does not return.
  assert.deepEqual(await counts(own[2]), ["debt_payment", "nothing"]);
  await change(own[2], { analytics_class: null });
  await world.ask(user, "separate_bank_payment_v1", own[2]);
  assert.deepEqual(await counts(own[2]), ["consumer_spend", "spending"]);
  // A corrected amount stays, without the converted value of the one before it.
  await world.db.query("update public.bank_payment_matches set entry = entry || '{\"normalized_amount_cents\": 2300}' where expense_id = $1", [own[3]]);
  await change(own[3], { amount_cents: 2500 });
  await world.ask(user, "separate_bank_payment_v1", own[3]);
  const row = await world.byId(own[3]);
  assert.deepEqual([row.amount_cents, row.normalized_amount_cents, row.currency], [2500, null, "CAD"]);
});

test("a suspected pair is answered once, and the answer can be changed", async () => {
  const own = await world.record(user, 20, { category: "groceries" });
  const transaction = payment("checking", 20, SHOP);
  await bank.sync([transaction]);
  const [[, suspected]] = await asked();
  await world.ask(user, "separate_bank_payment_v1", own, suspected);
  await bank.sync();
  assert.deepEqual(await asked(), []);
  await areTwo(own, transaction);
  // Each answer can be given again: the app does so when no reply had come.
  const pair = { expense_id: own, bank_expense_id: suspected };
  for (const _time of [1, 2]) {
    assert.deepEqual(await world.ask(user, "join_bank_payment_v1", own, suspected), pair);
    await isOne(own, transaction, "user");
  }
  for (const _time of [1, 2]) {
    assert.deepEqual(await world.ask(user, "separate_bank_payment_v1", own), pair);
    await areTwo(own, transaction);
  }
  assert.deepEqual(await asked(), []);

  // Not any more, once only the bank's row holds something of its own.
  await world.db.query("update public.expenses set receipt_image_url = 'receipts/1.jpg' where id = $1", [suspected]);
  await assert.rejects(world.ask(user, "join_bank_payment_v1", own, suspected), /not the same payment/);
  await areTwo(own, transaction);
});

test("an answer that is taken back leaves the question open", async () => {
  const own = await world.record(user, 20, { category: "groceries" });
  const transaction = payment("checking", 20, SHOP);
  await bank.sync([transaction]);
  const [pair] = await asked();
  for (const answer of ["separate_bank_payment_v1", "join_bank_payment_v1"]) {
    await world.ask(user, answer, ...pair);
    assert.deepEqual(await asked(), [], answer);
    await world.ask(user, "separate_bank_payment_v1", ...pair, true);
    await bank.sync();
    await areTwo(own, transaction);
    assert.deepEqual(await asked(), [pair], answer);
  }
});

test("only two rows that can be one payment are taken apart or joined", async () => {
  const own = await world.record(user, 20, { merchant: "Loblaws" });
  const other = payment("checking", 75, { ...SHOP, name: "Esso" });
  await bank.sync([other]);
  const paid = (await world.row(other)).id;
  assert.equal((await world.ask(user, "separate_bank_payment_v1", own, paid)).bank_expense_id, null);
  assert.equal(await match(own), undefined);
  await assert.rejects(world.ask(user, "join_bank_payment_v1", own, paid), /not the same payment/);
  await areTwo(own, other);
});

test("only the user can join or separate their payments", async () => {
  const stranger = await createUser(world.db);
  const own = await world.record(user, 20, { category: "groceries" });
  await bank.sync([payment("checking", 20, SHOP)]);
  const [[, suspected]] = await asked();
  await assert.rejects(world.ask(stranger, "join_bank_payment_v1", own, suspected), /Transaction not found/);
  await assert.rejects(world.ask(stranger, "separate_bank_payment_v1", own, suspected), /Transaction not found/);
  await world.ask(user, "separate_bank_payment_v1", own, suspected);
  await assert.rejects(world.ask(stranger, "join_bank_payment_v1", own, suspected), /Transaction not found/);
  assert.equal((await world.byId(own)).provider, null);
});

test("nobody joins or separates payments in a Space they have left", async () => {
  const owner = await createUser(world.db);
  const space = await createSpace(world.db, owner, [user]);
  await world.db.query("update public.household_members set role = 'admin' where household_id = $1", [space]);
  const shared = await world.connect({ user, household: space });
  const [one, two] = [payment("checking", 20, SHOP), payment("checking", 21, { name: "Loblaws" })];
  const suspected = await world.record(user, 20, { category: "groceries", household_id: space });
  const joined = await world.record(user, 21, { merchant: "Loblaws", category: "groceries", household_id: space });
  await shared.sync([one, two]);
  await isOne(joined, two, "payee");
  const pair = [suspected, (await world.row(one)).id];
  assert.deepEqual(await asked(), [pair]);
  await world.db.query("delete from public.household_members where household_id = $1 and user_id = $2", [space, user]);
  assert.deepEqual(await asked(), []);
  await assert.rejects(world.ask(user, "join_bank_payment_v1", ...pair), /Transaction not found/);
  await assert.rejects(world.ask(user, "separate_bank_payment_v1", ...pair), /Transaction not found/);
  await assert.rejects(world.ask(user, "separate_bank_payment_v1", joined), /Transaction not found/);
  await isOne(joined, two, "payee");
});

test("deleting the entry deletes the payment, or gives back the one the bank had first", async () => {
  const early = await world.record(user, 20, { merchant: "Loblaws" });
  const [first, second] = [payment("checking", 20, { name: "Loblaws" }), payment("checking", 21, { name: "Loblaws" })];
  await bank.sync([first, second]);
  const late = await world.record(user, 21, { merchant: "Loblaws" });
  await isOne(early, first, "payee");
  await isOne(late, second, "payee");
  for (const id of [early, late]) {
    const reply = await world.call("delete-expense", { expenseId: id }, user);
    assert.equal(reply.status, 200, JSON.stringify(reply.body));
  }
  for (const _sync of [1, 2]) {
    // Somebody who deletes the one entry they made wants the payment gone. Who
    // recorded a payment that was there already takes only their entry back.
    assert.deepEqual((await live()).map((row) => row.provider_transaction_id), [second.transaction_id]);
    await bank.sync([], { modified: [first, second] });
  }
});

test("an account that is no longer shared leaves the entries", async () => {
  const own = await world.record(user, 20, { merchant: "Loblaws" });
  const transaction = payment("checking", 20, { name: "Loblaws" });
  await bank.sync([transaction, payment("checking", 22, { name: "Esso" })]);
  await isOne(own, transaction, "payee");
  await bank.choose("savings", "card");
  assert.deepEqual((await live()).map((row) => [row.id, row.provider]), [[own, null]]);
  await bank.sync();
  assert.equal((await live()).length, 1);
  // Shared again: matched again.
  await bank.choose("checking", "savings", "card");
  await bank.sync();
  await isOne(own, transaction, "payee");
  assert.deepEqual(await world.totals(user), { spending: 42, income: 0 });
});

test("an entry from before the connection keeps its wallet, a later one goes to the account's", async () => {
  const book = await world.openWallet(user);
  const early = await world.record(user, 20, { merchant: "Loblaws", account_id: book });
  await bank.sync([payment("checking", 20, { name: "Loblaws" }), payment("checking", 21, { name: "Loblaws" })]);
  const late = await world.record(user, 21, { merchant: "Loblaws", account_id: book });
  assert.equal((await world.byId(early)).account_id, book);
  assert.equal((await world.byId(late)).account_id, (await bank.wallet("checking")).id);
  // Undone, the entry goes back to where the user had put it.
  await world.ask(user, "separate_bank_payment_v1", late);
  assert.equal((await world.byId(late)).account_id, book);
});

test("a shared entry keeps its split, and the shares follow the bank's amount", async () => {
  const friend = await createUser(world.db);
  const space = await createSpace(world.db, user, [friend]);
  const shared = await world.connect({ user, household: space });
  const own = await world.record(user, 30.01, { merchant: "Loblaws", household_id: space });
  const group = await world.split(own, user, space, [[user, 1501], [friend, 1500]]);
  const pending = payment("checking", 30.01, { name: "Loblaws", pending: true });
  await shared.sync([pending]);
  await isOne(own, pending, "payee");
  assert.deepEqual(await world.shares(group), { [user]: 1501, [friend]: 1500 });
  await shared.sync([payment("checking", 60.02, { name: "Loblaws", pending_transaction_id: pending.transaction_id })]);
  assert.equal((await world.byId(own)).amount_cents, 6002);
  assert.deepEqual(await world.shares(group), { [user]: 3002, [friend]: 3000 });
  // Undone, the entry and its shares are what they were.
  await world.ask(user, "separate_bank_payment_v1", own);
  assert.deepEqual((await live()).map((row) => row.amount_cents).sort(), [3001, 6002]);
  assert.deepEqual(await world.shares(group), { [user]: 1501, [friend]: 1500 });
});

test("a bank payment that holds more of the user's work is left alone", async () => {
  const friend = await createUser(world.db);
  const space = await createSpace(world.db, user, [friend]);
  const shared = await world.connect({ user, household: space });
  const items = [21, 22, 23].map((amount) => payment("checking", amount, { name: "Loblaws" }));
  await shared.sync(items);
  const [split, receipt, priced] = await Promise.all(items.map(async (item) => (await world.row(item)).id));
  await world.split(split, user, space, [[user, 1000], [friend, 1100]]);
  await world.db.query("update public.expenses set receipt_image_url = 'https://example.test/r.jpg' where id = $1", [receipt]);
  await world.db.query(
    `update public.expenses set user_overrides = user_overrides || '{"amount_cents": 2300}' where id = $1`, [priced]);
  for (const [index, item] of items.entries()) {
    const own = await world.record(user, 21 + index, { merchant: "Loblaws", household_id: space });
    await areTwo(own, item);
  }
});

test("the user's answer and category survive the match, on either row", async () => {
  // The bank's row was answered, then the entry is recorded.
  const lent = payment("checking", 80, { name: "Interac Sam" });
  await bank.sync([lent]);
  await world.ask(user, "set_transaction_analytics_override_v1", user, (await world.row(lent)).id, "debt_payment");
  const own = await world.record(user, 80, { merchant: "Sam", category: "family" });
  const row = await isOne(own, lent, "payee");
  assert.deepEqual([row.analytics_class, row.classification_review_state, row.category], ["debt_payment", "user_override", "family"]);
  assert.deepEqual(await world.totals(user), { spending: 0, income: 0 });
  await bank.sync([], { modified: [{ ...lent, name: "Interac Sam 2" }] });
  assert.equal((await world.byId(own)).analytics_class, "debt_payment");
});

/** "Doesn't count", for this payment only. */
const leaveOut = async (item, owner = user) =>
  world.ask(owner, "set_transaction_analytics_override_v1", owner, (await world.row(item)).id, "unknown");
/** The same, for similar payments too. */
const leaveOutPayee = async (id, owner = user) =>
  world.ask(owner, "set_transaction_analytics_override_group_v1", owner, id, "unknown");

test("who leaves out what the bank sent and records it themselves has it once", async () => {
  const [shop, wage] = [payment("checking", 71, { ...SHOP, name: "Loblaws" }), payment("checking", -500, { name: "Tutoring" })];
  await bank.sync([shop, wage]);
  await leaveOut(shop);
  await leaveOut(wage);
  assert.deepEqual(await world.totals(user), { spending: 0, income: 0 });
  const own = await world.record(user, 71, { merchant: "Loblaws" });
  await isOne(own, shop, "payee");
  await isOne(await world.record(user, 500, { merchant: "Tutoring", type: "income" }), wage, "payee");
  await bank.sync([], { modified: [{ ...shop, name: "LOBLAWS 12" }] });
  assert.deepEqual(await world.totals(user), { spending: 71, income: 500 });
  // Taken apart and joined again it is what it was.
  const bankRow = (await match(own)).bank_expense_id;
  await world.ask(user, "separate_bank_payment_v1", own);
  assert.deepEqual([(await world.byId(bankRow)).deleted_at, await world.totals(user)], [null, { spending: 71, income: 500 }]);
  await world.ask(user, "join_bank_payment_v1", own, bankRow);
  assert.deepEqual(await world.totals(user), { spending: 71, income: 500 });

  // What they leave out while it is one payment counts as nothing.
  const lunch = payment("checking", 12, { name: "Diner" });
  const entry = await world.record(user, 12, { merchant: "Diner" });
  await bank.sync([lunch]);
  await leaveOut(lunch);
  await bank.sync([], { modified: [{ ...lunch, name: "DINER 4" }] });
  assert.deepEqual(await world.totals(user), { spending: 71, income: 500 });
  const { bank_expense_id: paid } = await match(entry);
  await world.ask(user, "separate_bank_payment_v1", entry);
  await world.ask(user, "join_bank_payment_v1", entry, paid);
  assert.deepEqual(await world.totals(user), { spending: 71, income: 500 });
});

test("who leaves out a payee and records some of its payments has these once", async () => {
  const [filed, bare, next] = [40, 41, 42].map((amount) => payment("checking", amount, { name: "Interac Sam" }));
  await bank.sync([filed, bare]);
  await leaveOutPayee((await world.row(filed)).id);
  await isOne(await world.record(user, 40, { merchant: "Sam", category: "family" }), filed, "payee");
  await isOne(await world.record(user, 41, { merchant: "Sam", category: null }), bare, "payee");
  // The next ones stay out, also under the name the bank gives a recorded one.
  const renamed = payment("checking", 44, { name: "Interac Sam Lee" });
  await bank.sync([next]);
  await bank.sync([renamed], { modified: [{ ...filed, name: "Interac Sam Lee" }] });
  for (const item of [next, renamed]) assert.deepEqual(decision(await world.row(item)), ["unknown", "nothing", "not_required"]);
  assert.deepEqual(await world.totals(user), { spending: 40 + 41, income: 0 });
  // The apps hear only of what they show.
  const { id } = await world.row(next);
  assert.deepEqual((await leaveOutPayee(id)).updated_ids, [id]);
});

test("leaving out a payee leaves alone what the user recorded, whichever came first", async () => {
  for (const [sign, once] of [[1, { spending: 43, income: 0 }], [-1, { spending: 0, income: 43 }]]) {
    for (const category of [null, "uncategorized", "family"]) {
      for (const isBankFirst of [true, false]) {
        const link = await world.connect();
        const [known, item] = [40, 43].map((amount) => payment("checking", sign * amount, { name: "Interac Sam" }));
        await link.sync([known]);
        await leaveOutPayee((await world.row(known)).id, link.user);
        if (isBankFirst) await link.sync([item]);
        const own = await world.record(link.user, sign * 43, { merchant: "Sam", category });
        if (!isBankFirst) await link.sync([item]);
        await isOne(own, item, "payee");
        await link.sync();
        assert.deepEqual(await world.totals(link.user), once, `${category}, ${isBankFirst ? "the bank" : "the entry"} first`);
      }
    }
  }
});

test("an entry goes on counting when its payment is posted under a name that was left out", async () => {
  const coffee = (amount, fields) => payment("checking", amount, { name: "STARBUCKS 1234", label: "FOOD_AND_DRINK_COFFEE", ...fields });
  const known = coffee(4);
  await bank.sync([known]);
  await leaveOutPayee((await world.row(known)).id);
  // Apple Pay, with AI off
  const own = await world.record(user, 5.5, { merchant: "Starbucks", category: "uncategorized" });
  const pending = coffee(5.5, { name: "STARBUCKS", pending: true });
  await bank.sync([pending]);
  await isOne(own, pending, "payee");
  assert.deepEqual(await world.totals(user), { spending: 5.5, income: 0 });
  const posted = coffee(5.5, { pending_transaction_id: pending.transaction_id });
  await bank.sync([posted], { removed: [pending] });
  await isOne(own, posted, "payee");
  assert.deepEqual(await world.totals(user), { spending: 5.5, income: 0 });
});

test("a card bill and money put aside, left out and recorded without a category, still count as nothing", async () => {
  for (const isLeftOut of [false, true]) {
    const link = await world.connect();
    const bill = { name: "AMEX EPAYMENT", label: "LOAN_PAYMENTS_CREDIT_CARD_PAYMENT" };
    const [paid, saved] = [payment("checking", 500, bill), payment("checking", 300, { name: "EB TO SAV" })];
    await link.sync([
      payment("card", 500, { name: "Hotel", label: "TRAVEL_LODGING" }), paid, payment("card", -500, bill),
      saved, payment("savings", -300, { name: "EB FROM CHQ" }),
    ]);
    if (isLeftOut) for (const item of [paid, saved]) await leaveOut(item, link.user);
    const own = [];
    for (const [amount, merchant] of [[500, "Amex epayment"], [300, "EB to sav"]]) {
      own.push(await world.record(link.user, amount, { merchant, category: null }));
    }
    await isOne(own[0], paid, "payee");
    await isOne(own[1], saved, "payee");
    await link.sync();
    assert.deepEqual(await world.totals(link.user), { spending: 500, income: 0 }, `left out: ${isLeftOut}`);
  }
});

test("what was recorded after the list was read goes on counting, unless the entry itself is left out", async () => {
  const [listed, other] = [43, 44].map((amount) => payment("checking", amount, { name: "Interac Sam" }));
  const nameless = payment("checking", 90, { name: "" });
  await bank.sync([listed, other, nameless]);
  const [listedId, otherId, namelessId] = await Promise.all([listed, other, nameless].map(async (item) => (await world.row(item)).id));
  const own = await world.record(user, 43, { merchant: "Sam", category: null });
  await isOne(own, listed, "payee");
  await isOne(await world.record(user, 90, { category: null, account_id: (await bank.wallet("checking")).id }), nameless, "wallet");
  assert.deepEqual((await leaveOutPayee(listedId)).updated_ids, [otherId]);
  assert.deepEqual((await leaveOutPayee(namelessId)).updated_ids, []);
  assert.deepEqual(await world.totals(user), { spending: 43 + 90, income: 0 });

  assert.deepEqual((await leaveOutPayee(own)).updated_ids.toSorted(), [own, otherId].toSorted());
  await bank.sync([], { modified: [{ ...listed, name: "Interac Sam 2" }] });
  assert.deepEqual(await world.totals(user), { spending: 90, income: 0 });
});

test("an entry the user left out stays out when the bank's payment is taken apart from it, or taken back", async () => {
  const either = [false, true];
  const ways = either.flatMap((isPaymentLeftOut) => either.flatMap((isForPayee) =>
    either.flatMap((isWithdrawn) => ["groceries", null].map((category) => ({ isPaymentLeftOut, isForPayee, isWithdrawn, category })))));
  for (const way of ways) {
    const { isPaymentLeftOut, isForPayee, isWithdrawn, category } = way;
    const link = await world.connect();
    const item = payment("checking", 71, { ...SHOP, name: "Loblaws" });
    await link.sync([item]);
    if (isPaymentLeftOut) await leaveOut(item, link.user);
    const own = await world.record(link.user, 71, { merchant: "Loblaws", category });
    await isOne(own, item, "payee");
    await (isForPayee ? leaveOutPayee(own, link.user) : leaveOut(item, link.user));
    assert.deepEqual(await world.totals(link.user), { spending: 0, income: 0 });
    if (isWithdrawn) await link.sync([], { removed: [item] });
    else await world.ask(link.user, "separate_bank_payment_v1", own);
    await link.sync();
    // Taken apart, the bank's payment is what it was before.
    const counts = isWithdrawn || isPaymentLeftOut || isForPayee ? 0 : 71;
    assert.deepEqual(await world.totals(link.user), { spending: counts, income: 0 }, JSON.stringify(way));
  }
});

test("an entry the user left out stays out, whatever they say about its payee afterwards", async () => {
  for (const category of ["family", null]) {
    for (const then of ["unknown", "consumer_spend", "provider"]) {
      const link = await world.connect();
      const [held, other] = [40, 41].map((amount) => payment("checking", amount, { name: "Interac Sam" }));
      await link.sync([held, other]);
      const own = await world.record(link.user, 40, { merchant: "Sam", category });
      await leaveOutPayee(own, link.user);
      await world.ask(link.user, "set_transaction_analytics_override_group_v1", link.user, (await world.row(other)).id, then);
      for (const _sync of [1, 2]) {
        assert.deepEqual(await world.totals(link.user), { spending: then === "unknown" ? 0 : 41, income: 0 }, `${category}, ${then}`);
        await link.sync([], { modified: [{ ...held, name: "Interac Sam 2" }] });
      }
    }
  }
});

test("what the user said about an entry before the bank had its payment stays with the entry", async () => {
  for (const category of ["groceries", null]) {
    for (const value of ["transfer_out", "unknown", "consumer_spend"]) {
      const link = await world.connect();
      const counts = value === "consumer_spend" ? 72 : 0;
      const isStill = async (spending) => {
        for (const _sync of [1, 2]) {
          assert.deepEqual([(await world.byId(own)).analytics_class, await world.totals(link.user)], [value, { spending, income: 0 }], `${category} ${value}`);
          await link.sync();
        }
      };
      const own = await world.record(link.user, 72, { merchant: "Loblaws", category });
      await world.ask(link.user, "set_transaction_analytics_override_v1", link.user, own, value);
      const item = payment("checking", 72, { ...SHOP, name: "Loblaws" });
      await link.sync([item]);
      await isOne(own, item, "payee");
      await isStill(counts);
      // Two payments now, and the other one is a purchase.
      const { bank_expense_id: other } = await world.ask(link.user, "separate_bank_payment_v1", own);
      await isStill(counts + 72);
      await world.ask(link.user, "join_bank_payment_v1", own, other);
      await isStill(counts);
      // Also when they have said the same about the other one.
      await world.ask(link.user, "separate_bank_payment_v1", own);
      await world.ask(link.user, "set_transaction_analytics_override_v1", link.user, other, value);
      await world.ask(link.user, "join_bank_payment_v1", own, other);
      await isStill(counts);
      await world.ask(link.user, "separate_bank_payment_v1", own);
      await isStill(counts * 2);
    }
  }
});

test("the payment that comes back for a deleted entry is what the user says about its payee by now", async () => {
  for (const [first, then, expected] of [["unknown", "provider", 81], ["provider", "unknown", 0]]) {
    // Too long ago for a sync to look at them again.
    const [held, other] = [40, 41].map((amount) => payment("checking", amount, { ...SHOP, name: "Loblaws", date: daysAgo(60) }));
    const link = await world.connect();
    await link.sync([held, other]);
    const say = async (value) =>
      world.ask(link.user, "set_transaction_analytics_override_group_v1", link.user, (await world.row(other)).id, value);
    await say(first);
    const own = await world.record(link.user, 40, { merchant: "Loblaws", date: daysAgo(60) });
    await isOne(own, held, "payee");
    await say(then);
    const reply = await world.call("delete-expense", { expenseId: own }, link.user);
    assert.equal(reply.status, 200, JSON.stringify(reply.body));
    for (const _sync of [1, 2]) {
      assert.deepEqual(await world.totals(link.user), { spending: expected, income: 0 }, `${first}, then ${then}`);
      await link.sync();
    }
  }
});

test("what the user has said about a bank payment holds for the entry they record of it, also when it was about similar ones", async () => {
  const text = { name: "Online transfer", label: "TRANSFER_OUT_ACCOUNT_TRANSFER" };
  const say = async (item, value) =>
    world.ask(user, "set_transaction_analytics_override_group_v1", user, (await world.row(item)).id, value);
  const [rent, hold] = [payment("checking", 500, text), payment("checking", 5, { ...text, name: "Transfer", pending: true })];
  await bank.sync([rent, payment("savings", -500, { label: "TRANSFER_IN_ACCOUNT_TRANSFER" }), hold]);
  await say(rent, "consumer_spend");
  // A later answer gets the same name.
  await say(hold, "unknown");
  await bank.sync([payment("checking", 5, { ...text, pending_transaction_id: hold.transaction_id })], { removed: [hold] });
  const own = await world.record(user, 500, { merchant: "Online transfer", category: null });
  for (const _sync of [1, 2]) {
    await isOne(own, rent, "payee");
    assert.deepEqual(await world.totals(user), { spending: 500, income: 0 });
    await bank.sync();
  }
  // It was not given for the entry.
  await say(rent, "debt_payment");
  await world.ask(user, "separate_bank_payment_v1", own);
  await world.ask(user, "join_bank_payment_v1", own, (await world.row(rent)).id);
  assert.deepEqual(await world.totals(user), { spending: 0, income: 0 });
});

test("an entry taken apart from its payment keeps no answer that was given for another payment", async () => {
  const sam = (amount, fields) => payment("checking", amount, { name: "Interac Sam", ...fields });
  const answer = (id, value) => world.ask(user, "set_transaction_analytics_override_group_v1", user, id, value);
  const pending = sam(40, { pending: true });
  await bank.sync([pending]);
  const own = await world.record(user, 40, { merchant: "Sam", category: null });
  await answer(own, "consumer_spend");
  // The bank posts it under another name, and another payment of that name is answered.
  const [posted, other] = [sam(40, { name: "Interac Sam Lee", pending_transaction_id: pending.transaction_id }), sam(41, { name: "Interac Sam Lee" })];
  await bank.sync([posted, other], { removed: [pending] });
  await answer((await world.row(other)).id, "transfer_out");
  assert.deepEqual(await world.totals(user), { spending: 0, income: 0 });
  await world.ask(user, "separate_bank_payment_v1", own);
  assert.deepEqual([(await world.byId(own)).analytics_class, (await world.row(posted)).analytics_class], ["consumer_spend", "transfer_out"]);
  assert.deepEqual(await world.totals(user), { spending: 40, income: 0 });

  // One that was given for the entry stays, although it was about similar payments,
  // too, and the same was said again about one of them.
  const [lent, again] = [50, 51].map((amount) => payment("checking", amount, { name: "Interac Mia" }));
  await bank.sync([lent, again]);
  const entry = await world.record(user, 50, { merchant: "Mia", category: null });
  await answer(entry, "transfer_out");
  await answer((await world.row(again)).id, "transfer_out");
  await world.ask(user, "separate_bank_payment_v1", entry);
  assert.deepEqual([(await world.byId(entry)).analytics_class, (await world.row(lent)).analytics_class], ["transfer_out", "transfer_out"]);
});

test("an answer for the entry is its own, also when the bank's payment had the same", async () => {
  for (const [givenFirst, givenAgain] of ["", "_group"].flatMap((first) => [null, "", "_group"].map((again) => [first, again]))) {
    const link = await world.connect();
    const item = payment("checking", 71, { ...SHOP, name: "Loblaws" });
    await link.sync([item]);
    const say = (id, all = "") =>
      world.ask(link.user, `set_transaction_analytics_override${all}_v1`, link.user, id, "transfer_out");
    await say((await world.row(item)).id, givenFirst);
    const own = await world.record(link.user, 71, { merchant: "Loblaws", category: null });
    await isOne(own, item, "payee");
    if (givenAgain !== null) await say(own, givenAgain);
    assert.deepEqual(await world.totals(link.user), { spending: 0, income: 0 });
    await world.ask(link.user, "separate_bank_payment_v1", own);
    assert.deepEqual(await world.totals(link.user), { spending: givenAgain === null ? 71 : 0, income: 0 }, `${givenFirst} ${givenAgain}`);
  }
});

test("a transfer to another own account stays one when the entry that held it goes", async () => {
  // Also when the user has said before that this payee's payments count.
  for (const [isDeleted, isAnswered] of [[true, false], [false, false], [true, true]]) {
    const link = await world.connect();
    const [bought, moved] = [1, 300].map((amount) => payment("checking", amount, { name: "Interac savings" }));
    await link.sync([bought]);
    if (isAnswered) {
      await world.ask(link.user, "set_transaction_analytics_override_group_v1", link.user, (await world.row(bought)).id, "consumer_spend");
    }
    await link.sync([moved]);
    const own = await world.record(link.user, 300, { merchant: "Interac savings", category: null });
    await link.sync([payment("savings", -300, { label: "TRANSFER_IN_ACCOUNT_TRANSFER" })]);
    assert.deepEqual([(await isOne(own, moved, "payee")).analytics_class, await world.totals(link.user)], ["transfer_out", { spending: 1, income: 0 }]);
    if (isDeleted) {
      const reply = await world.call("delete-expense", { expenseId: own }, link.user);
      assert.equal(reply.status, 200, JSON.stringify(reply.body));
    } else await world.ask(link.user, "separate_bank_payment_v1", own);
    for (const _sync of [1, 2]) {
      assert.equal((await world.row(moved)).analytics_class, "transfer_out");
      assert.deepEqual(await world.totals(link.user), { spending: isDeleted ? 1 : 301, income: 0 }, `${isDeleted} ${isAnswered}`);
      await link.sync();
    }
  }
});

test("what comes back with an answer that is not its own is a known transfer again with the next sync, however old it is", async () => {
  const old = { date: daysAgo(60) };
  const moved = payment("checking", 300, { name: "Interac savings", ...old });
  await bank.sync([moved]);
  const own = await world.record(user, 300, { merchant: "Interac savings", category: null, ...old });
  await bank.sync([payment("savings", -300, { label: "TRANSFER_IN_ACCOUNT_TRANSFER", ...old })]);
  await world.ask(user, "set_transaction_analytics_override_group_v1", user, own, "consumer_spend");
  assert.deepEqual(await world.totals(user), { spending: 300, income: 0 });
  // The user said it of their entry, and has deleted that.
  const reply = await world.call("delete-expense", { expenseId: own }, user);
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  await bank.sync();
  assert.equal((await world.row(moved)).analytics_class, "transfer_out");
  assert.deepEqual(await world.totals(user), { spending: 0, income: 0 });
});

test("an entry that takes in a known transfer is one, whatever the user has said about its payee since", async () => {
  const link = await world.connect();
  const text = { name: "Online transfer", label: "TRANSFER_OUT_ACCOUNT_TRANSFER" };
  const [moved, rent] = [payment("checking", 320, text), payment("checking", 321, text)];
  await link.sync([moved, rent, payment("savings", -320)]);
  // This entry was there before the answer.
  const own = await world.record(link.user, 320, { merchant: "Online transfer", category: null });
  await world.ask(link.user, "separate_bank_payment_v1", own);
  await world.ask(link.user, "set_transaction_analytics_override_group_v1", link.user, (await world.row(rent)).id, "consumer_spend");
  await world.ask(link.user, "join_bank_payment_v1", own, (await world.row(moved)).id);
  for (const _sync of [1, 2]) {
    assert.equal((await isOne(own, moved, "user")).analytics_class, "transfer_out");
    assert.deepEqual(await world.totals(link.user), { spending: 321, income: 0 });
    await link.sync();
  }
});

test("a payment that was left out is left out again once the entry that held it goes", async () => {
  for (const [isForPayee, source] of [[false, "user_override"], [true, "payee_answer"]]) {
    const link = await world.connect();
    const moved = payment("checking", 310, { name: "Interac savings" });
    await link.sync([moved]);
    await (isForPayee ? leaveOutPayee((await world.row(moved)).id, link.user) : leaveOut(moved, link.user));
    const own = await world.record(link.user, 310, { merchant: "Interac savings", category: null });
    await link.sync([payment("savings", -310, { label: "TRANSFER_IN_ACCOUNT_TRANSFER" })]);
    assert.equal((await isOne(own, moved, "payee")).classification_source, "matched_transfer");
    await world.ask(link.user, "separate_bank_payment_v1", own);
    for (const _sync of [1, 2]) {
      const { analytics_class, classification_source } = await world.row(moved);
      assert.deepEqual([analytics_class, classification_source], ["unknown", source]);
      assert.deepEqual(await world.totals(link.user), { spending: 310, income: 0 });
      await link.sync();
    }
  }
});

test("a payee that is left out after another answer lets go of what the user recorded at once", async () => {
  const [held, other] = [40, 41].map((amount) => payment("checking", amount, { name: "Interac Sam" }));
  await bank.sync([held, other]);
  await isOne(await world.record(user, 40, { merchant: "Sam", category: null }), held, "payee");
  const { id } = await world.row(other);
  await world.ask(user, "set_transaction_analytics_override_group_v1", user, id, "transfer_out");
  assert.deepEqual(await world.totals(user), { spending: 0, income: 0 });
  await leaveOutPayee(id);
  for (const _sync of [1, 2]) {
    assert.deepEqual(await world.totals(user), { spending: 40, income: 0 });
    await bank.sync();
  }
});

test("of two equal payments, an entry is the one that counts, whichever came first", async () => {
  for (const isEntryFirst of [true, false]) {
    const link = await world.connect();
    const record = () => world.record(link.user, 5, { merchant: "Cafe Nero" });
    let own = isEntryFirst ? await record() : null;
    await link.sync([1, 2].map(() => payment("checking", 5, { ...SHOP, name: "Cafe Nero" })));
    // One of the two was for a friend.
    const theirs = (await live(link.user)).find((row) => row.id !== own);
    await world.ask(link.user, "set_transaction_analytics_override_v1", link.user, theirs.id, "unknown");
    own ??= await record();
    await link.sync();
    assert.deepEqual(await world.totals(link.user), { spending: 5, income: 0 }, `the entry first: ${isEntryFirst}`);
    const row = await world.byId(theirs.id);
    assert.deepEqual([row.deleted_at, row.analytics_class], [null, "unknown"], "what the user left out stays out");
  }
});

test("of two equal payments, the one the user left out because of their entry goes into it", async () => {
  // Two rides on one day. One was written down, but not where it was.
  for (const isForPayee of [false, true]) {
    const link = await world.connect();
    const rides = [3.1, 3.2, 3.3, 3.4, 3.5].flatMap((fare) => [fare, fare])
      .map((fare, index) => payment("checking", fare, { name: `Bus ${isForPayee ? index : 7}` }));
    await link.sync(rides);
    for (const [index, ride] of rides.entries()) {
      if (index % 2) continue;
      const own = await world.record(link.user, ride.amount, { raw_text: "downtown" });
      await areTwo(own, ride);
      await (isForPayee ? leaveOutPayee((await world.row(ride)).id, link.user) : leaveOut(ride, link.user));
      await world.db.query("update public.expenses set merchant = 'Bus' where id = $1", [own]);
    }
    await link.sync();
    assert.deepEqual(await world.totals(link.user), { spending: 2 * 16.5, income: 0 }, `${isForPayee}`);
  }
});

test("an account that is connected twice pays once, two accounts that pay the same pay twice", async () => {
  for (const [mask, fees] of [["1234", 1], ["9876", 2]]) {
    const first = await world.connect({ accounts: ["checking"] });
    const second = await world.connect({ user: first.user, accounts: [] });
    second.share("checking", { mask });
    const [one, other] = [first, second].map(() => payment("checking", 4.95, { name: "Monthly fee" }));
    await first.sync([one]);
    await second.sync([other]);
    const own = await world.record(first.user, 4.95, { raw_text: "the bank" });
    await leaveOut(one, first.user);
    await world.db.query("update public.expenses set merchant = 'Monthly fee' where id = $1", [own]);
    await second.sync();
    // With one account it is the fee that still counts, with two the one that was left out for this entry.
    await isOne(own, fees === 1 ? other : one, "payee");
    assert.deepEqual(await world.totals(first.user), { spending: fees * 4.95, income: 0 });
  }
});

test("an answer about a payment that was just matched counts for its payee and for the entry that holds it", async () => {
  const sam = (amount, fields) => payment("checking", amount, { name: "Interac Sam", ...fields });
  const answer = (id) => world.ask(user, "set_transaction_analytics_override_group_v1", user, id, "debt_payment");
  const [lent, before] = [sam(80), sam(81, { date: daysAgo(40) })];
  await bank.sync([lent, before]);
  // The list was read, then the user recorded the latest payment of it.
  const [{ expense_id: listed }] = (await world.ask(user, "get_bank_payment_questions_v1")).questions;
  const own = await world.record(user, 80, { merchant: "Sam", category: "family" });
  assert.equal((await match(own)).bank_expense_id, listed);
  const older = (await world.row(before)).id;
  assert.deepEqual((await answer(listed)).updated_ids.toSorted(), [own, older].toSorted());
  const next = sam(82);
  await bank.sync([next]);
  // The entry has a category of its own, so it holds the answer itself.
  assert.deepEqual(
    [await isOne(own, lent, "payee"), await world.row(before), await world.row(next)].map((row) => [row.analytics_class, row.classification_source]),
    [["debt_payment", "user_override"], ["debt_payment", "payee_answer"], ["debt_payment", "payee_answer"]],
  );
  assert.deepEqual(await world.totals(user), { spending: 0, income: 0 });
  // Taken apart, the bank's payment is still one of this payee.
  await world.ask(user, "separate_bank_payment_v1", own);
  assert.equal((await world.row(lent)).analytics_class, "debt_payment");

  // One without a name is only about itself.
  const wallet = (await bank.wallet("checking")).id;
  const nameless = payment("checking", 90, {});
  await bank.sync([nameless]);
  const hidden = (await world.row(nameless)).id;
  const entry = await world.record(user, 90, { category: "family", account_id: wallet });
  await isOne(entry, nameless, "wallet");
  assert.deepEqual((await answer(hidden)).updated_ids, [entry]);
  assert.equal((await world.byId(entry)).analytics_class, "debt_payment");

  // Deleted since, there is nothing to answer about.
  const reply = await world.call("delete-expense", { expenseId: entry }, user);
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  await assert.rejects(answer(entry), /Transaction not found/);
});

test("an entry that turns out to be a transfer to another own account does not count", async () => {
  const own = await world.record(user, 300, { raw_text: "Interac savings", category: "uncategorized" });
  await bank.sync([
    payment("checking", 300, { name: "INTERAC SAVINGS", label: "TRANSFER_OUT_ACCOUNT_TRANSFER" }),
    payment("savings", -300, { label: "TRANSFER_IN_ACCOUNT_TRANSFER" }),
  ]);
  assert.equal((await world.byId(own)).analytics_class, "transfer_out");
  assert.deepEqual(await world.totals(user), { spending: 0, income: 0 });

  // Recorded after both sides are known it is one too, whatever else has this name.
  const text = { name: "Online transfer" };
  const [bought, moved] = [payment("checking", 301, text), payment("checking", 302, text)];
  await bank.sync([bought, moved, payment("savings", -302, { label: "TRANSFER_IN_ACCOUNT_TRANSFER" })]);
  await world.ask(user, "set_transaction_analytics_override_group_v1", user, (await world.row(bought)).id, "consumer_spend");
  const entry = await world.record(user, 302, { merchant: "Online transfer", category: null });
  await isOne(entry, moved, "payee");
  for (const _sync of [1, 2]) {
    assert.deepEqual(await world.totals(user), { spending: 301, income: 0 });
    await bank.sync();
  }

  // The user has said before the bank sent it that this payee's payments count, and
  // had recorded it before that. It is what they said once the bank no longer
  // knows what arrived.
  const early = await world.record(user, 303, { merchant: "Standing order", category: null });
  const order = { name: "Standing order", label: "TRANSFER_OUT_ACCOUNT_TRANSFER" };
  const rent = payment("checking", 304, order);
  await bank.sync([rent]);
  await world.ask(user, "set_transaction_analytics_override_group_v1", user, (await world.row(rent)).id, "consumer_spend");
  const [sent, landed] = [payment("checking", 303, order), payment("savings", -303, { label: "TRANSFER_IN_ACCOUNT_TRANSFER" })];
  await bank.sync([sent, landed]);
  await isOne(early, sent, "payee");
  assert.deepEqual(await world.totals(user), { spending: 301 + 304, income: 0 });
  await bank.sync([], { modified: [{ ...landed, name: "Cheque", personal_finance_category: null }] });
  assert.deepEqual(await world.totals(user), { spending: 301 + 304 + 303, income: 303 });
});

// ── Recurring bills ─────────────────────────────────────────────────────────

const DUE = daysAgo(10);
/** A monthly bill; `ids` are the payments of a series the bank has found. */
const bill = async (amount, fields, ids) =>
  world.record(user, amount, {
    is_recurring: true,
    recurrence_rule: { frequency: "monthly", interval: 1, anchor_date: DUE },
    date: DUE,
    ...fields,
    ...(ids && {
      provider_fields: {
        source: "plaid_recurring_template", bank_account_id: (await bank.account("checking")).id, transaction_ids: ids,
      },
    }),
  });
const confirm = async (series, cents, wallet = null) => {
  await world.db.query(
    `select public.confirm_recurring_occurrence_v1($1, $2, $3::date, $3::date, $4, $5, merchant, raw_text, null, null, false)
     from public.expenses where id = $2`,
    [user, series, DUE, cents, wallet],
  );
  return (await occurrence(series)).actual_transaction_id;
};
const occurrence = async (series) =>
  (await rows(world.db,
    `select status, actual_transaction_id, amount_cents::integer as amount_cents
     from public.recurring_occurrences where recurring_id = $1`, [series]))[0];

test("a bill confirmed by hand and its bank payment are one, and undoing either leaves the other right", async () => {
  const series = await bill(49.99, { merchant: "Hydro Ottawa", category: "utilities" });
  const own = await confirm(series, 4999);
  const paid = payment("checking", 49.99, { label: "RENT_AND_UTILITIES_GAS_AND_ELECTRICITY", name: "HYDRO OTTAWA BILL 88" });
  await bank.sync([paid]);
  await isOne(own, paid, "payee");
  assert.deepEqual(await occurrence(series), { status: "confirmed", actual_transaction_id: own, amount_cents: 4999 });
  assert.deepEqual(await world.totals(user), { spending: 49.99, income: 0 });

  await world.ask(user, "separate_bank_payment_v1", own);
  assert.deepEqual(await occurrence(series), { status: "confirmed", actual_transaction_id: own, amount_cents: 4999 });
  assert.deepEqual(await world.totals(user), { spending: 99.98, income: 0 });
});

test("a bill confirmed by hand counts as the user has said about its payee", async () => {
  // The bank calls the rent a transfer. Nothing in the bill says otherwise.
  const rent = { name: "To landlord", label: "TRANSFER_OUT_ACCOUNT_TRANSFER" };
  const [first, paid] = [payment("checking", 900, { ...rent, date: daysAgo(40) }), payment("checking", 900, rent)];
  await bank.sync([first]);
  await world.ask(user, "set_transaction_analytics_override_group_v1", user, (await world.row(first)).id, "consumer_spend");
  const own = await confirm(await bill(900, { merchant: "Rent", category: null }, [paid.transaction_id]), 90000);
  await bank.sync([paid]);
  await isOne(own, paid, "bill");
  assert.deepEqual(await world.totals(user), { spending: 1800, income: 0 });
});

test("a bill that is not confirmed any more leaves the bank's payment", async () => {
  const series = await bill(49.99, { merchant: "Hydro Ottawa", category: "utilities" });
  const own = await confirm(series, 4999);
  const paid = payment("checking", 49.99, { name: "HYDRO OTTAWA BILL 88" });
  await bank.sync([paid]);
  await isOne(own, paid, "payee");
  await world.db.query("select public.unconfirm_recurring_occurrence_v1($1, $2, $3)", [user, series, DUE]);
  assert.deepEqual((await live()).filter((row) => !row.is_recurring).map((row) => row.provider_transaction_id), [paid.transaction_id]);
  assert.deepEqual(await world.totals(user), { spending: 49.99, income: 0 });
});

for (const isBankFirst of [false, true]) {
  test(`an entry takes over the bill the bank has found, ${isBankFirst ? "recorded later" : "recorded before"}`, async () => {
    const paid = payment("checking", 15.49, { label: "ENTERTAINMENT_TV_AND_MOVIES", name: "Netflix.com" });
    await bank.sync();
    const series = await bill(15.49, { merchant: "Netflix", category: "subscriptions" }, [paid.transaction_id]);
    let own;
    if (!isBankFirst) own = await world.record(user, 15.49, { merchant: "Netflix" });
    await bank.sync([paid]);
    if (isBankFirst) {
      assert.equal((await occurrence(series)).actual_transaction_id, (await world.row(paid)).id);
      own = await world.record(user, 15.49, { merchant: "Netflix" });
    }
    await isOne(own, paid, "payee");
    assert.deepEqual(await occurrence(series), { status: "confirmed", actual_transaction_id: own, amount_cents: 1549 });
    await bank.sync();
    assert.deepEqual(await world.totals(user), { spending: 15.49, income: 0 });

    // Undone, the bank's payment is the one of the bank's series again.
    await world.ask(user, "separate_bank_payment_v1", own);
    await bank.sync();
    assert.deepEqual(await occurrence(series), { status: "confirmed", actual_transaction_id: (await world.row(paid)).id, amount_cents: 1549 });
    assert.equal((await world.byId(own)).parent_recurring_id, null);
    assert.deepEqual(await world.totals(user), { spending: 30.98, income: 0 });
  });
}

for (const chosen of ["the account's wallet", "a wallet of their own", "no wallet"]) {
  test(`a bill the bank has found, confirmed by hand with another amount and ${chosen}, is one payment`, async () => {
    await bank.sync();
    const { id: linked } = await bank.wallet("checking");
    const wallet = { "the account's wallet": linked, "a wallet of their own": await world.openWallet(user), "no wallet": null }[chosen];
    const paid = payment("checking", 52.1, { label: "RENT_AND_UTILITIES_GAS_AND_ELECTRICITY", name: "OPG 77123", date: daysAgo(1) });
    const series = await bill(49.99, { merchant: "Power", raw_text: "Electricity cabin", category: "cabin" }, [paid.transaction_id]);
    const own = await confirm(series, 4999, wallet);
    await bank.sync([paid]);
    const row = await isOne(own, paid, "bill");
    const words = (entry) => [entry.merchant, entry.raw_text, entry.category, entry.amount_cents, entry.account_id];
    assert.deepEqual(words(row), ["Power", "Electricity cabin", "cabin", 5210, wallet ?? linked]);
    await bank.sync([], { modified: [{ ...paid, name: "OPG 77123 ONTARIO", amount: 52.2 }] });
    assert.deepEqual(words(await world.byId(own)), ["Power", "Electricity cabin", "cabin", 5220, wallet ?? linked]);
    assert.equal((await occurrence(series)).amount_cents, 5220);
    assert.deepEqual(await world.totals(user), { spending: 52.2, income: 0 });
    assert.deepEqual(world.reports, []);

    // "Not the same payment" holds, however often the bank says it is this bill's.
    await world.ask(user, "separate_bank_payment_v1", own);
    await bank.sync();
    await bank.sync([], { modified: [{ ...paid, amount: 52.3 }] });
    await areTwo(own, paid);
    assert.deepEqual(words(await world.byId(own)), ["Power", "Electricity cabin", "cabin", 4999, wallet]);
    assert.deepEqual(await occurrence(series), { status: "confirmed", actual_transaction_id: own, amount_cents: 4999 });
    assert.deepEqual(await world.totals(user), { spending: 102.29, income: 0 });
    assert.deepEqual(world.reports, []);
  });
}

for (const isConfirmed of [false, true]) {
  test(`a bill counts once while its payment is pending and follows what is posted, ${isConfirmed ? "confirmed by hand" : "found by the bank"}`, async () => {
    await bank.sync();
    const pending = payment("checking", 50, { name: "OPG 77123", label: "RENT_AND_UTILITIES_GAS_AND_ELECTRICITY", pending: true });
    const posted = { ...pending, transaction_id: `posted-${newId()}`, pending_transaction_id: pending.transaction_id, pending: false, amount: 51, date: daysAgo(8) };
    const series = await bill(50, { merchant: "Power" }, [pending.transaction_id, posted.transaction_id]);
    const own = isConfirmed ? await confirm(series, 5000) : null;
    await bank.sync([pending]);
    const paid = (await occurrence(series)).actual_transaction_id;
    if (isConfirmed) assert.equal(paid, own);
    assert.deepEqual(await world.totals(user), { spending: 50, income: 0 });
    await bank.sync([posted], { removed: [pending] });
    await bank.sync([], { modified: [posted] });
    assert.deepEqual(await occurrence(series), { status: "confirmed", actual_transaction_id: paid, amount_cents: 5100 });
    assert.deepEqual(await world.totals(user), { spending: 51, income: 0 });
    assert.deepEqual(world.reports, []);
  });
}

test("money that comes in is no payment of a bill, and a payment belongs to one bill", async () => {
  await bank.sync();
  const repaid = payment("card", -60, { name: "Structured bank payment", label: "TRANSFER_IN_ACCOUNT_TRANSFER" });
  const paid = payment("checking", 61, { name: "OPG 77123" });
  const wrong = await bill(60, { merchant: "Power" }, [repaid.transaction_id]);
  const right = await bill(61, { merchant: "Power" }, [paid.transaction_id]);
  await bank.sync([repaid, paid]);
  assert.equal(await occurrence(wrong), undefined);
  assert.deepEqual(decision(await world.row(repaid)), ["debt_payment", "nothing", "not_required"]);
  // The bank lists the same payment in a new series, and corrects it.
  const again = await bill(61, { merchant: "Power" }, [paid.transaction_id]);
  await bank.sync([], { modified: [{ ...paid, amount: 62, date: daysAgo(9) }] });
  assert.deepEqual(await occurrence(right), { status: "confirmed", actual_transaction_id: (await world.row(paid)).id, amount_cents: 6200 });
  assert.equal(await occurrence(again), undefined);
  assert.deepEqual(await world.totals(user), { spending: 62, income: 0 });
});

test("a bill confirmed by hand is one with its payment also after the user has edited that", async () => {
  const paid = payment("checking", 52.1, { label: "RENT_AND_UTILITIES_GAS_AND_ELECTRICITY", name: "OPG 77123" });
  await bank.sync([paid]);
  const reply = await world.call(
    "update-expense", { expenseId: (await world.row(paid)).id, updates: { category: "cabin", merchant: "Cabin power" } }, user);
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  const series = await bill(49.99, { merchant: "Power", category: "utilities" }, []);
  const own = await confirm(series, 4999);
  // The bank says only later that this payment is the bill's.
  await world.db.query(
    "update public.expenses set provider_fields = provider_fields || jsonb_build_object('transaction_ids', jsonb_build_array($2::text)) where id = $1",
    [series, paid.transaction_id]);
  await bank.sync();
  const words = (row) => [row.merchant, row.category, row.amount_cents];
  // What the user changed themselves goes before what the bill had filled in.
  assert.deepEqual(words(await isOne(own, paid, "bill")), ["Cabin power", "cabin", 5210]);
  assert.equal((await occurrence(series)).amount_cents, 5210);
  assert.deepEqual([await world.totals(user), world.reports], [{ spending: 52.1, income: 0 }, []]);
  // Taken apart, each has its own words again.
  await world.ask(user, "separate_bank_payment_v1", own);
  assert.deepEqual(words(await world.row(paid)), ["Cabin power", "cabin", 5210]);
  assert.deepEqual(words(await world.byId(own)), ["Power", "utilities", 4999]);
  assert.deepEqual(await world.totals(user), { spending: 102.09, income: 0 });
});

/** A bill the user has confirmed by hand, and the bank they have moved to, which has found a series of the same. */
const followOn = async (fields, says) => {
  await bank.sync();
  const wallet = (await bank.wallet("checking")).id;
  const old = await bill(49.99, { merchant: "Power", account_id: wallet, ...fields }, []);
  const own = await confirm(old, 4999, wallet);
  await bank.disconnect();
  const next = await world.connect({ user });
  await next.sync();
  const account = (await next.account("checking")).id;
  await world.db.query("update public.accounts set linked_bank_account_id = null where linked_bank_account_id = $1", [account]);
  await world.db.query("update public.accounts set linked_bank_account_id = $1 where id = $2", [account, wallet]);
  const paid = payment("checking", 52.1, { name: "OPG 77123", ...says });
  const found = await world.record(user, 52.1, {
    merchant: "OPG", is_recurring: true, date: DUE, account_id: wallet, idempotency_key: `found-${account}`,
    recurrence_rule: { frequency: "monthly", interval: 1, anchor_date: DUE },
    provider_fields: { source: "plaid_recurring_template", bank_account_id: account, transaction_ids: [paid.transaction_id] },
  });
  /** The two series are one. */
  const join = async () => {
    await areTwo(own, paid);
    await world.db.query("select set_config('request.jwt.claims', '{\"role\":\"service_role\"}', false)");
    await world.db.query("select public.associate_recurring_series($1, $2, $3, $4)", [
      user, old, found,
      JSON.stringify([{ importedTransactionId: (await world.row(paid)).id, canonicalTransactionId: own }]),
    ]);
  };
  return { own, next, paid, join };
};

test("a bill followed on to another bank counts, although the user has left its payee out", async () => {
  for (const isLeftOutFirst of [true, false]) {
    for (const category of ["cabin", null]) {
      bank = await world.connect();
      user = bank.user;
      const { own, next, paid, join } = await followOn({ category }, {});
      const other = payment("checking", 7, { name: "OPG 77123", date: daysAgo(40) });
      await next.sync([paid, other]);
      if (isLeftOutFirst) await leaveOutPayee((await world.row(other)).id);
      await join();
      if (!isLeftOutFirst) await leaveOutPayee((await world.row(other)).id);
      for (const _sync of [1, 2]) {
        assert.equal((await world.byId(own)).provider_transaction_id, paid.transaction_id);
        assert.deepEqual(await world.totals(user), { spending: 52.1, income: 0 }, `${category}, ${isLeftOutFirst}`);
        assert.deepEqual((await world.ask(user, "get_bank_payment_questions_v1")).questions, []);
        await next.sync();
      }
    }
  }
});

test("a bill followed on to another bank keeps what the user wrote", async () => {
  const { own, next, paid, join } = await followOn(
    { raw_text: "Electricity cabin", category: "cabin" }, { label: "RENT_AND_UTILITIES_GAS_AND_ELECTRICITY" });
  await next.sync([paid]);
  await join();
  const words = async () => {
    const row = await world.byId(own);
    return [row.provider_transaction_id, row.merchant, row.raw_text, row.category, row.amount_cents, row.analytics_class];
  };
  const kept = [paid.transaction_id, "Power", "Electricity cabin", "cabin"];
  assert.deepEqual(await words(), [...kept, 5210, "consumer_spend"]);
  // The bank's next word changes what is the bank's, nothing else.
  await next.sync([], { modified: [{ ...paid, name: "OPG 77123 ONTARIO", amount: 52.2 }] });
  assert.deepEqual(await words(), [...kept, 5220, "consumer_spend"]);
  assert.deepEqual(await world.totals(user), { spending: 52.2, income: 0 });
});

test("a bill paid from another account of a bank, or met by two payments, is left alone", async () => {
  await bank.sync();
  const { id: savings } = await bank.wallet("savings");
  const [one, two, other] = [31, 32, 33].map((amount) => payment("checking", amount, { name: `OPG ${amount}` }));
  const twice = await bill(30, { merchant: "Power" }, [one.transaction_id, two.transaction_id]);
  const elsewhere = await bill(30, { merchant: "Water" }, [other.transaction_id]);
  const own = [await confirm(twice, 3000), await confirm(elsewhere, 3000, savings)];
  await bank.sync([one, two, other]);
  assert.deepEqual(await world.totals(user), { spending: 156, income: 0 });
  for (const id of own) assert.equal((await world.byId(id)).provider, null);
});

// ── What the apps and the captures save, through the real functions ─────────

const save = async (name, body) => {
  const reply = await world.call(name, body, user);
  assert.ok([200, 201].includes(reply.status), `${name}: ${JSON.stringify(reply.body)}`);
  return reply.body;
};
for (const [how, record] of [
  ["typed in", () => save("save-expense", {
    amount: 12.5, category: "coffee", description: "Caffè Nero", currency: "CAD", date: daysAgo(10),
  })],
  ["reported by Apple Pay", () => save("save-wallet-transaction", {
    captureSource: "ios_wallet_shortcut",
    transaction: { amount: 12.5, currency: "CAD", merchant: "Caffè Nero", note: "Caffè Nero", type: "expense", date: daysAgo(10) },
  })],
  ["imported with many others", () => save("save-transactions-batch", {
    transactions: [12.5, 99].map((amount) => ({
      type: "expense", amount, currency: "CAD", date: daysAgo(10), category: "coffee",
      merchant: "CAFFE NERO", description: "CAFFE NERO LONDON",
    })),
  })],
]) {
  for (const isBankFirst of [false, true]) {
    test(`a payment ${how} counts once, ${isBankFirst ? "after" : "before"} the bank`, async () => {
      const paid = payment("checking", 12.5, { label: "FOOD_AND_DRINK_COFFEE", name: "Caffe Nero 0412", merchant_name: "Caffè Nero" });
      if (isBankFirst) await bank.sync([paid]);
      await record();
      if (!isBankFirst) await bank.sync([paid]);
      const equal = (await live()).filter((row) => row.amount_cents === 1250);
      assert.deepEqual(equal.map((row) => row.provider_transaction_id), [paid.transaction_id]);
      assert.equal((await match(equal[0].id)).evidence, "payee");
    });
  }
}

// ── Whatever happens ────────────────────────────────────────────────────────

test("saving never fails because of the bank's payments", async () => {
  await bank.sync([payment("checking", 20, { name: "Loblaws" })]);
  await world.db.exec("alter function public.merge_bank_payment_v1(uuid, uuid, text, boolean) rename to merge_away");
  await world.db.exec("alter function public.settle_bank_transactions_v1(uuid, uuid[]) rename to settle_away");
  let own;
  try {
    own = await world.record(user, 20, { merchant: "Loblaws" });
  } finally {
    await world.db.exec("alter function public.merge_away(uuid, uuid, text, boolean) rename to merge_bank_payment_v1");
    await world.db.exec("alter function public.settle_away(uuid, uuid[]) rename to settle_bank_transactions_v1");
  }
  assert.equal((await world.byId(own)).provider, null);
  await bank.sync();
  assert.equal((await live()).length, 1, "the next sync makes it good");
});

/** Saves what does not find its payment by itself, because a sync or another
 * save of the same user is looking at that moment. */
const meanwhile = async (run) => {
  await world.db.exec("alter table public.expenses disable trigger match_saved_entry_v1");
  try {
    return await run();
  } finally {
    await world.db.exec("alter table public.expenses enable trigger match_saved_entry_v1");
  }
};

test("entries saved at the same moment all find their payments", async () => {
  const amounts = [20, 30, 40];
  await bank.sync(amounts.map((amount) => payment("checking", amount, { name: "Loblaws", date: daysAgo(200 + amount) })));
  const saved = await meanwhile(() => save("save-transactions-batch", {
    transactions: amounts.map((amount) => ({
      type: "expense", amount, currency: "CAD", date: daysAgo(200 + amount), category: "groceries",
      merchant: "Loblaws", description: "Loblaws",
    })),
  }));
  assert.equal(saved.results.filter((result) => result.success).length, 3);
  assert.equal((await live()).length, 3);
  assert.deepEqual(await world.totals(user), { spending: 90, income: 0 });
});

test("an old entry saved or corrected since the last sync finds its payment with the next one", async () => {
  const [shop, fuel] = [
    payment("checking", 20, { name: "Loblaws", date: daysAgo(200) }),
    payment("checking", 45, { name: "Esso", date: daysAgo(300) }),
  ];
  await bank.sync([shop, fuel]);
  const [own, mistyped] = await meanwhile(async () => [
    await world.record(user, 20, { merchant: "Loblaws", date: daysAgo(200) }),
    await world.record(user, 54, { merchant: "Esso", date: daysAgo(300) }),
  ]);
  await bank.sync();
  await isOne(own, shop, "payee");
  await areTwo(mistyped, fuel);

  const reply = await world.call("update-expense", { expenseId: mistyped, updates: { amount_cents: 4500 } }, user);
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  await bank.sync();
  await isOne(mistyped, fuel, "payee");
  assert.deepEqual(await world.totals(user), { spending: 65, income: 0 });
});

test("a match leaves nothing behind when the data is erased", async () => {
  const own = await world.record(user, 20, { merchant: "Loblaws" });
  await bank.sync([payment("checking", 20, { name: "Loblaws" })]);
  await world.db.query("delete from public.expenses where user_id = $1", [user]);
  assert.equal(await match(own), undefined);
  assert.ok(newId());
});
