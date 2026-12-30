// How right the books are. Six people in six countries, half a year each, whose
// payments are known one by one; what their banks send about them is as poor as
// it is in reality: categories are missing, unsure or wrong, a payment is
// pending first, and some people record the same payment themselves. Measured is
// what Moneko makes of it before anybody answers anything, how much there is to
// answer, and what is left once it is answered.
//
// The same file measures an older state of the code when it is run in a copy of
// it with BANK_ACCURACY_UNTIL set to the migration to stop before.
import assert from "node:assert/strict";
import { test } from "node:test";
import { mapPlaidPersonalFinanceCategory } from "../supabase/functions/shared/category-colors.ts";
import { bankWorld, daysAgo, payment, rows } from "./bank-world.mjs";

const UNTIL = process.env.BANK_ACCURACY_UNTIL;
const DAYS = 180;

/** The same numbers in every run. */
const dice = (seed) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const GROCERIES = "FOOD_AND_DRINK_GROCERIES";
const COFFEE = "FOOD_AND_DRINK_COFFEE";
const FOOD = "FOOD_AND_DRINK_RESTAURANT";
const FUEL = "TRANSPORTATION_GAS";
const TRANSIT = "TRANSPORTATION_PUBLIC_TRANSIT";
const SHOP = "GENERAL_MERCHANDISE_OTHER_GENERAL_MERCHANDISE";
const PHARMACY = "MEDICAL_PHARMACIES_AND_SUPPLEMENTS";
const VIDEO = "ENTERTAINMENT_TV_AND_MOVIES";
const PHONE = "RENT_AND_UTILITIES_TELEPHONE";

// shops: [how people write it, how the bank writes it, category, from, to]
const PEOPLE = {
  // Apple Pay reports most card payments as well.
  Canada: {
    currency: "CAD", accounts: ["checking", "savings", "card"], rent: 1850, salary: 2600, books: "captures",
    shops: [
      ["Loblaws", "LOBLAWS #1029 TORONTO ON", GROCERIES, 20, 180], ["Tim Hortons", "TIM HORTONS #2210", COFFEE, 2, 12],
      ["Petro-Canada", "PETRO-CANADA 88120", FUEL, 30, 90], ["Dollarama", "DOLLARAMA # 412", SHOP, 3, 40],
      ["Pharmaprix", "PHARMAPRIX 0077 MONTRÉAL QC", PHARMACY, 5, 60], ["Netflix", "NETFLIX.COM", VIDEO, 17, 17],
      ["St-Hubert", "ROTISSERIE ST-HUBERT 118", FOOD, 18, 70],
    ],
    landlord: "Interac e-Transfer Gestion Lavoie", employer: "PAYROLL ACME INC", client: "Interac e-Transfer K. Singh",
    friends: ["Interac e-Transfer Marie", "Interac e-Transfer Sam"],
  },
  // Every kind of loan, all connected but the car. Types some purchases without a name, and what was paid in cash.
  "United States": {
    currency: "USD", accounts: ["checking", "savings", "card", "mortgage", "student"], salary: 3400, books: "typed", hasLoans: true,
    shops: [
      ["Trader Joe's", "TRADER JOE S #552 QPS", GROCERIES, 20, 160], ["Starbucks", "STARBUCKS STORE 10021", COFFEE, 4, 14],
      ["Shell", "SHELL OIL 57444212", FUEL, 25, 70], ["Target", "TARGET 00012345", SHOP, 8, 130], ["CVS", "CVS/PHARMACY #08123", PHARMACY, 4, 50],
      ["Chipotle", "CHIPOTLE 2231", FOOD, 11, 45], ["AT&T", "ATT*BILL PAYMENT", PHONE, 75, 75],
    ],
    employer: "ACME CORP DIRECT DEP", client: "ZELLE FROM R JONES", friends: ["ZELLE TO MAYA P", "VENMO PAYMENT 1029"],
  },
  // The bank sends codes with its payments.
  "United Kingdom": {
    currency: "GBP", accounts: ["checking", "savings", "card"], rent: 1100, salary: 2300, books: "none", hasCodes: true,
    shops: [
      ["Tesco", "TESCO STORES 3297", GROCERIES, 5, 90], ["Pret", "PRET A MANGER LONDON", COFFEE, 3, 12], ["TfL", "TFL TRAVEL CH", TRANSIT, 2, 9],
      ["Boots", "BOOTS 0412", PHARMACY, 3, 40], ["Argos", "ARGOS RETAIL GRP", SHOP, 9, 120], ["Nando's", "NANDOS SOHO", FOOD, 12, 50],
      ["O2", "O2 UK PAY & GO", PHONE, 22, 22],
    ],
    landlord: "FOXTONS RENT STO", employer: "ACME LTD SALARY", client: "FASTER PAYMENT R PATEL", friends: ["J O'NEILL", "MONZO POT AMY"],
  },
  // Kept the books by hand, in a wallet, long before the bank was connected.
  Germany: {
    currency: "EUR", accounts: ["checking", "savings"], rent: 980, salary: 2450, books: "by hand", hasCodes: true,
    shops: [
      ["Bäckerei Müller", "BAECKEREI MUELLER SAGT DANKE", COFFEE, 2, 14], ["REWE", "REWE MARKT GMBH//KOELN", GROCERIES, 8, 110],
      ["Aral", "ARAL STATION 281200", FUEL, 35, 95], ["dm-drogerie", "DM-DROGERIE MARKT 2204", PHARMACY, 4, 45],
      ["Müller Café", "MUELLER CAFE BONN", FOOD, 9, 48], ["Telekom", "TELEKOM DEUTSCHLAND GMBH", PHONE, 45, 45], ["Thalia", "THALIA BUECHER 77", SHOP, 9, 60],
    ],
    landlord: "Miete Hausverwaltung Schröder", employer: "Lohn Gehalt ACME GmbH", client: "Honorar Fr. Weiß", friends: ["Überweisung Jörg", "Überweisung Anaïs"],
  },
  // A bank that says nothing but text, amount and day. Scans receipts.
  Japan: {
    currency: "JPY", accounts: ["checking", "savings", "card"], rent: 92000, salary: 310000, books: "receipts", isBare: true, unit: 100,
    shops: [
      ["セブン-イレブン", "セブン-イレブン　渋谷店", GROCERIES, 3, 25], ["スターバックス", "スターバックス　新宿", COFFEE, 4, 12],
      ["ＥＮＥＯＳ", "ENEOS 0412", FUEL, 30, 80], ["ユニクロ", "ユニクロ　銀座店", SHOP, 15, 120], ["マツモトキヨシ", "マツモトキヨシ 88", PHARMACY, 5, 40],
      ["松屋", "松屋　池袋", FOOD, 5, 14], ["ドコモ", "ＮＴＴドコモ　ご利用料金", PHONE, 65, 65],
    ],
    landlord: "家賃　山田不動産", employer: "給与　カ）アクメ", client: "フリコミ　タナカ　ケンジ", friends: ["フリコミ　サトウ　ユキ", "振込　鈴木一郎"],
  },
  // Writes what it was, not where: the names never agree.
  Pakistan: {
    currency: "PKR", accounts: ["checking", "savings"], rent: 45000, salary: 160000, books: "own words", isBare: true, unit: 100,
    shops: [
      ["سودا سلف", "امتیاز سپر مارکیٹ کراچی", GROCERIES, 10, 90], ["چائے", "کوئٹہ کیفے 22", COFFEE, 2, 9], ["پٹرول", "پی ایس او 118", FUEL, 20, 70],
      ["دوا", "سروائیو فارمیسی", PHARMACY, 5, 35], ["کپڑے", "گل احمد 9", SHOP, 20, 120], ["کھانا", "کولاچی ریسٹورنٹ", FOOD, 15, 60],
    ],
    landlord: "کرایہ مکان احمد", employer: "تنخواہ اکمی", client: "بلال ٹریڈرز", friends: ["علی رضا", "فاطمہ"],
  },
};

/** What happened, and what the bank sends of it. */
function live(place, random) {
  const { unit = 1, isBare, hasCodes, hasLoans, accounts, currency } = place;
  const hasCard = accounts.includes("card");
  const events = [];
  const between = (from, to) => Math.round((from + random() * (to - from)) * unit * (unit > 1 ? 1 : 100)) / (unit > 1 ? 1 : 100);
  /** A payment as the bank writes it. Categories get lost the way they do in reality. */
  const sent = (account, amount, day, { name, label, code, sides = [], isUnsure = random() < 0.3 }) => {
    const lost = isBare || random() < 0.04;
    const vague = !lost && isUnsure && random() < 0.35;
    return payment(account, amount, {
      name, date: daysAgo(day), currency,
      ...(!lost && {
        label: vague ? "OTHER_OTHER" : label,
        confidence: isUnsure ? "LOW" : random() < 0.5 ? "VERY_HIGH" : "HIGH",
        sides: random() < 0.25 ? [] : sides,
      }),
      ...(hasCodes && random() < 0.7 && { code }),
    });
  };
  const add = (truth, payments, more = {}) => events.push({ truth, payments, ...more });

  for (let day = DAYS; day > 0; day -= 1) {
    const daily = random() < 0.35 ? 2 : random() < 0.75 ? 1 : 0;
    for (let i = 0; i < daily; i += 1) {
      const [word, name, label, from, to] = place.shops[Math.floor(random() * place.shops.length)];
      const amount = between(from, to);
      const account = hasCard && random() < 0.75 ? "card" : "checking";
      const bought = sent(account, amount, day, { name, label, code: "purchase", sides: ["merchant"] });
      add("spending", [bought], { word, label, day });
      if (random() < 0.03) {
        add("refund", [sent(account, -amount, Math.max(1, day - 4), { name, label, code: "refund", sides: ["merchant"] })]);
      }
    }
    // Between the user's own accounts
    if (day % 14 === 3) {
      const [amount, late] = [between(100, 600), random() < 0.4 ? 1 : 0];
      add("nothing", [
        sent("checking", amount, day, { name: "Transfer 7731", label: "TRANSFER_OUT_ACCOUNT_TRANSFER", code: "transfer", isUnsure: true }),
        sent("savings", -amount, Math.max(1, day - late), { name: "Transfer 7731", label: "TRANSFER_IN_ACCOUNT_TRANSFER", code: "transfer", isUnsure: true }),
      ]);
    }
    if (day % 30 === 12) {
      add("income", [sent("savings", -between(1, 9), day, { name: "Interest", label: "INCOME_INTEREST_EARNED", code: "interest" })]);
      add("fee", [sent("checking", between(4, 12), day, { name: "Monthly fee", label: "BANK_FEES_OTHER_BANK_FEES", code: "bank charge" })]);
    }
    if (hasCard && day % 30 === 20) {
      const amount = between(700, 1600);
      add("nothing", [
        sent("checking", amount, day, { name: "Card payment", label: "LOAN_PAYMENTS_CREDIT_CARD_PAYMENT", code: "bill payment", sides: ["financial_institution"], isUnsure: false }),
        sent("card", -amount, Math.max(1, day - Math.floor(random() * 3)), { name: "Payment received", label: "LOAN_PAYMENTS_CREDIT_CARD_PAYMENT", isUnsure: random() < 0.4 }),
      ]);
    }
    if (day % 30 === 28 && place.landlord) {
      add("spending", [sent("checking", place.rent, day, { name: place.landlord, label: "OTHER_OTHER", code: "standing order", isUnsure: true })]);
    }
    if (day % 15 === 1) {
      add("income", [sent("checking", -place.salary, day, { name: place.employer, label: "INCOME_SALARY", code: "direct debit", sides: ["income_source"], isUnsure: random() < 0.5 })]);
    }
    if (day % 45 === 10) {
      add("income", [sent("checking", -between(200, 900), day, { name: place.client, label: "TRANSFER_IN_ACCOUNT_TRANSFER", code: "transfer", isUnsure: true })]);
    }
    if (day % 11 === 5) {
      const isLent = random() < 0.3;
      const name = isLent ? place.friends[1] : place.friends[0];
      add(isLent ? "nothing" : "spending", [
        sent("checking", between(10, 80), day, { name, label: "TRANSFER_OUT_ACCOUNT_TRANSFER", code: "transfer", sides: random() < 0.2 ? ["payment_app"] : [], isUnsure: true }),
      ]);
    }
    if (day % 30 === 7) {
      add("nothing", [sent("checking", between(4, 12) * 10, day, { name: "ATM 00412", label: "TRANSFER_OUT_WITHDRAWAL", code: "atm" })]);
    }
    if (hasLoans && day % 30 === 25) {
      add("instalment", [
        sent("checking", 2150, day, { name: "MORTGAGE SERVICING", label: "LOAN_PAYMENTS_MORTGAGE_PAYMENT", isUnsure: false }),
        sent("mortgage", -2150, day - 1, { name: "PAYMENT", label: "LOAN_PAYMENTS_MORTGAGE_PAYMENT", isUnsure: false }),
      ]);
      add("instalment", [sent("checking", 389, day, { name: "AUTO FINANCE", label: "LOAN_PAYMENTS_CAR_PAYMENT", isUnsure: false })]);
      add("instalment", [
        sent("checking", 240, day, { name: "STUDENT LN SERVICER", label: "LOAN_PAYMENTS_STUDENT_LOAN_PAYMENT", isUnsure: false }),
        sent("student", -240, day - 2, { name: "PAYMENT RECEIVED", label: "LOAN_PAYMENTS_STUDENT_LOAN_PAYMENT", isUnsure: false }),
      ]);
      add("instalment", [sent("checking", 41.25, day, { name: "AFFIRM * PAY", label: "LOAN_PAYMENTS_BNPL", isUnsure: false })]);
    }
  }
  return events;
}

/** What the person recorded themselves of it, and what they paid in cash. */
function ownEntries({ books }, events, random) {
  const shopping = events.filter((event) => event.word);
  const entry = (event, fields) => ({
    event, amount: event.payments[0].amount, date: event.payments[0].date, category: "shopping", ...fields,
  });
  const some = (share, fields) => shopping.filter(() => random() < share).map((event) => entry(event, fields(event)));
  const entries = {
    none: () => [],
    captures: () => shopping.filter((event) => event.payments[0].account === "card" && event.day < 120 && random() < 0.8)
      .map((event) => entry(event, { merchant: event.word })),
    receipts: () => some(0.3, (event) => ({ merchant: event.word })),
    typed: () => some(0.3, () => ({ merchant: null })),
    "own words": () => some(0.25, (event) => ({ merchant: event.word })),
    "by hand": () => some(0.9, (event) => ({ merchant: event.word, isInWallet: true })),
  }[books]();
  if (books === "none") return entries;
  // Paid in cash, now and then the same amount as a payment of these days.
  for (let i = 0; i < 24; i += 1) {
    const near = shopping[Math.floor(random() * shopping.length)];
    const isEqual = i % 6 === 0;
    entries.push({
      event: null, isInWallet: books === "by hand", merchant: ["typed"].includes(books) ? null : `Bazar ${i}`, category: "gifts",
      amount: isEqual ? near.payments[0].amount : Math.round(near.payments[0].amount * 1.37) + 5, date: near.payments[0].date,
    });
  }
  return entries;
}

const HOW = { spending: ["spending", 1], fee: ["spending", 1], instalment: ["spending", 1], refund: ["spending", -1], income: ["income", 1], nothing: [null, 0] };
const month = (date) => date.slice(0, 7);

/** What the books should say, by month. */
function trueBooks(events, entries, counts = () => true) {
  const books = { spending: {}, income: {} };
  const count = (truth, amount, date) => {
    const [side, sign] = HOW[truth];
    if (side && counts(truth)) books[side][month(date)] = (books[side][month(date)] ?? 0) + sign * Math.round(amount * 100);
  };
  for (const { truth, payments } of events) count(truth, Math.abs(payments[0].amount), payments[0].date);
  for (const entry of entries) if (!entry.event) count("spending", entry.amount, entry.date);
  return books;
}

/** Sum of what the months are off by, as a share of what they should be. */
const off = (is, should) => {
  const months = new Set([...Object.keys(is), ...Object.keys(should)]);
  const total = Object.values(should).reduce((sum, value) => sum + value, 0);
  return [...months].reduce((sum, name) => sum + Math.abs((is[name] ?? 0) - (should[name] ?? 0)), 0) / total;
};

async function measure(world, name, seed) {
  const place = PEOPLE[name];
  const random = dice(seed);
  const events = live(place, random);
  const entries = ownEntries(place, events, random);
  const bank = await world.connect({ currency: place.currency, accounts: place.accounts });
  const { user } = bank;
  const { db } = world;

  // Books kept by hand are older than the connection.
  const book = place.books === "by hand" ? await world.openWallet(user, { currency: place.currency }) : null;
  const ids = new Map();
  for (const entry of entries) {
    ids.set(entry, await world.record(user, entry.amount, {
      date: entry.date, currency: place.currency, merchant: entry.merchant, category: entry.category,
      account_id: entry.isInWallet ? book : null,
      created_at: new Date(Date.parse(entry.date) - (entry.isInWallet ? 0 : -3_600_000)),
    }));
  }

  // The accounts with their wallets first, as before the history arrives.
  await bank.sync();
  if (UNTIL) {
    for (const account of place.accounts) {
      await db.query(
        "insert into public.accounts(user_id, name, icon, color, currency, linked_bank_account_id) values ($1, $2, 'bank', '#6B7280', $3, $4)",
        [user, account, place.currency, (await bank.account(account)).id]);
    }
  }
  const all = events.flatMap((event) => event.payments);
  const recent = all.filter((item) => item.date >= daysAgo(30));
  await bank.sync(all.filter((item) => !recent.includes(item)));
  // Some of the last ones are pending first, and get another id. A few banks
  // forget to say which one they were.
  const early = recent.filter((item) => item.amount > 0 && random() < 0.4)
    .map((item) => ({ ...item, transaction_id: `early-${item.transaction_id}`, pending: true }));
  await bank.sync(early);
  for (const item of early) {
    const posted = all.find((other) => `early-${other.transaction_id}` === item.transaction_id);
    if (random() < 0.8) posted.pending_transaction_id = item.transaction_id;
  }
  await bank.sync(recent, { removed: early });

  // Both sides of what is known and what is stored
  const stored = async () => new Map((await rows(db,
    `select provider_transaction_id as id, analytics_spending_multiplier as spending, analytics_counts_toward_income as is_income,
       id as row_id, classification_review_state as review, provider_fields ->> 'category' as category from public.expenses where user_id = $1 and deleted_at is null and provider is not null`,
    [user])).map((row) => [row.id, row]));
  const isRight = (row, truth, isFirst) => {
    const [side, sign] = isFirst ? HOW[truth] : [null, 0];
    return row.is_income === (side === "income") && row.spending === (side === "spending" ? sign : 0);
  };
  const state = async (counts) => {
    const now = await stored();
    const is = { spending: {}, income: {} };
    for (const row of await rows(db,
      `select to_char(date, 'YYYY-MM') as month, sum(amount_cents * analytics_spending_multiplier)::float8 as spending,
         coalesce(sum(amount_cents) filter (where analytics_counts_toward_income), 0)::float8 as income
       from public.expenses where user_id = $1 and deleted_at is null and is_recurring is not true group by 1`, [user])) {
      is.spending[row.month] = row.spending;
      is.income[row.month] = row.income;
    }
    const should = trueBooks(events, entries, counts);
    let right = 0;
    for (const { truth, payments } of events) {
      payments.forEach((item, index) => {
        const row = now.get(item.transaction_id);
        if (row && isRight(row, counts(truth) ? truth : "nothing", index === 0)) right += 1;
      });
    }
    return { stored: now, right: right / all.length, spending: off(is.spending, should.spending), income: off(is.income, should.income) };
  };

  // The released code counts neither fees nor payments for a home, a car or
  // studies, on purpose. It is measured by its own rule.
  const counts = UNTIL ? (truth) => truth !== "fee" && truth !== "instalment" : () => true;
  const before = await state(counts);
  // Purchases to which the person has given no category of their own
  const bought = events.filter((event) => event.word && !entries.some((entry) => entry.event === event));
  const result = {
    payments: all.length, missing: all.filter((item) => !before.stored.has(item.transaction_id)).length,
    categories: bought.filter(({ label, payments: [item] }) =>
      before.stored.get(item.transaction_id)?.category === mapPlaidPersonalFinanceCategory({ detailed: label })).length / bought.length,
    right: before.right, spendingOff: before.spending, incomeOff: before.income,
  };

  // Which rows are one payment, and which are not
  const live2 = await rows(db, "select id, provider, provider_transaction_id from public.expenses where user_id = $1 and deleted_at is null", [user]);
  const byId = new Map(live2.map((row) => [row.id, row]));
  const twice = entries.filter((entry) => entry.event);
  result.duplicates = twice.length;
  result.duplicatesLeft = twice.filter((entry) => byId.get(ids.get(entry))?.provider == null).length;
  // One of two equal payments to the same payee is as good as the other.
  result.wrongMatches = entries.filter((entry) => {
    const held = byId.get(ids.get(entry))?.provider_transaction_id;
    return held && all.find((item) => item.transaction_id === held).name !== entry.event?.payments[0].name;
  }).length;

  // The answers the person gives
  const truthOf = new Map(events.flatMap((event) => event.payments.map((item, index) => [item.transaction_id, index === 0 ? event.truth : "nothing"])));
  const answerFor = (truth, direction) =>
    ({ income: "income", refund: "refund_or_reversal", nothing: direction === "in" ? "transfer_in" : "transfer_out" })[truth] ?? "consumer_spend";
  if (UNTIL) {
    const waiting = [...before.stored.values()].filter((row) => row.review === "needs_review");
    result.questions = waiting.length;
    for (const row of waiting) {
      const [{ direction }] = await rows(db, "select analytics_direction as direction from public.expenses where id = $1", [row.row_id]);
      const truth = truthOf.get(row.id);
      await world.ask(user, "set_transaction_analytics_override_v1", user, row.row_id,
        truth === "fee" ? "bank_fee" : truth === "instalment" ? "debt_payment" : answerFor(truth, direction));
    }
  } else {
    const list = await world.ask(user, "get_bank_payment_questions_v1");
    result.questions = list.question_count + list.pairs.length;
    result.optional = list.transfer_count;
    for (const { expense_id: id, direction } of [...list.questions, ...list.transfers]) {
      const { provider_transaction_id: transaction } = byId.get(id);
      await world.ask(user, "set_transaction_analytics_override_group_v1", user, id, answerFor(truthOf.get(transaction), direction));
    }
    // Twenty of them are shown at a time.
    for (let shown = list.pairs; shown.length; { pairs: shown } = await world.ask(user, "get_bank_payment_questions_v1")) {
      for (const pair of shown) {
        const entry = [...ids].find(([, id]) => id === pair.entry.expense_id)[0];
        const paid = byId.get(pair.payment.expense_id).provider_transaction_id;
        const isOne = entry.event?.payments[0].transaction_id === paid;
        await world.ask(user, isOne ? "join_bank_payment_v1" : "separate_bank_payment_v1", pair.entry.expense_id, pair.payment.expense_id);
      }
      if (shown !== list.pairs) result.questions += shown.length;
    }
  }
  const after = await state(counts);
  return { ...result, rightAfter: after.right, spendingOffAfter: after.spending, incomeOffAfter: after.income };
}

const percent = (value) => `${(value * 100).toFixed(1)}%`;

test("the books are nearly right before anybody answers anything", async (t) => {
  const world = await bankWorld(t, { until: UNTIL });
  const results = {};
  let seed = 11;
  for (const name of Object.keys(PEOPLE)) results[name] = await measure(world, name, (seed += 1));
  for (const [name, result] of Object.entries(results)) {
    t.diagnostic([
      name.padEnd(15), `${result.payments} payments, ${result.missing} missing`,
      `counted right ${percent(result.right)} -> ${percent(result.rightAfter)}`,
      `spending off ${percent(result.spendingOff)} -> ${percent(result.spendingOffAfter)}`,
      `income off ${percent(result.incomeOff)} -> ${percent(result.incomeOffAfter)}`,
      `right category ${percent(result.categories)}`,
      `recorded twice ${result.duplicates}, still two ${result.duplicatesLeft}, wrongly one ${result.wrongMatches}`,
      `${result.questions} questions${result.optional === undefined ? "" : ` and ${result.optional} transfers to look at`}`,
    ].join(" | "));
  }
  if (UNTIL) return;
  for (const [name, result] of Object.entries(results)) {
    const isBare = PEOPLE[name].isBare === true;
    const at = (what, value, least, most) =>
      assert.ok(value >= least && value <= most, `${name}: ${what} ${value} is not between ${least} and ${most}`);
    assert.equal(result.missing, 0, `${name}: no payment is missing`);
    // Four purchases in cash cost the same as a payment of that day. One can
    // take the place of the entry that was meant.
    at("wrong matches", result.wrongMatches, 0, 4);
    at("still counted twice", result.duplicatesLeft, 0, 1);
    at("counted right", result.right, 0.94, 1);
    at("spending off", result.spendingOff, 0, 0.06);
    at("income off", result.incomeOff, 0, 0.09);
    at("right categories", result.categories, isBare ? 0 : 0.98, 1);
    at("questions", result.questions, 0, isBare ? 20 : 8);
    at("counted right after the answers", result.rightAfter, 1, 1);
    at("spending off after the answers", result.spendingOffAfter, 0, 0.015);
    at("income off after the answers", result.incomeOffAfter, 0, 0);
  }
});
