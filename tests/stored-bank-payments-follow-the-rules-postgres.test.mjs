// Payments stored before the release are decided again (20261229110400): they end
// up as a new sync would store them, nothing the user did is lost, no balance
// kept by hand moves, and whoever cannot be repaired keeps what they had.
// Everything is stored first as the sync did until then, then the release runs.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { before, test } from "node:test";
import { bankWorld, daysAgo, decision, EVERY_KIND_OF_DEBT, EVERY_TOTAL, everyKindOfDebt, payment, rows } from "./bank-world.mjs";
import { applyMigration, createSpace, createUser, newId } from "./full-schema-postgres.mjs";

const RELEASE = [
  "20261229110000_bank_payments_sort_themselves.sql",
  "20261229110100_one_payment_counts_once.sql",
  "20261229110200_bank_sync_keeps_every_payment.sql",
  "20261229110300_apps_read_bank_payment_questions.sql",
];
const REPAIR = "20261229110400_stored_bank_payments_follow_the_rules.sql";
// Shipped with 6.0.5. It decided the payments of banks that were gone.
const FIRST_REPAIR = "20261226010100_repair_disconnected_bank_spending.sql";

const M = ["merchant"];
const F = ["financial_institution"];
// [account, amount, what the bank says, what the sync before the release stored:
//  type, category, class, source, and why it asked]
const KINDS = [
  ["checking", 10, { label: "FOOD_AND_DRINK_GROCERIES", sides: M }, ["expense", "groceries", "consumer_spend", "plaid_pfc_v2", null]],
  ["checking", 11, { label: "FOOD_AND_DRINK_GROCERIES", confidence: "LOW", sides: M }, ["expense", "groceries", "consumer_spend", "plaid_pfc_v2", null]],
  ["checking", 12, { label: "GENERAL_MERCHANDISE_OTHER_GENERAL_MERCHANDISE", confidence: "VERY_LOW" }, ["expense", "shopping", "consumer_spend", "plaid_pfc_v2", null]],
  ["checking", 13, { sides: M }, ["expense", null, "unknown", "plaid_pfc_v2", "unknown_provider_intent"]],
  ["checking", 14, {}, ["expense", null, "unknown", "plaid_pfc_v2", "unknown_provider_intent"]],
  ["checking", 15, { sides: F }, ["expense", null, "unknown", "plaid_structured_counterparty", "structured_financial_counterparty"]],
  ["checking", 16, { label: "OTHER_OTHER", confidence: "LOW" }, ["expense", "other", "unknown", "plaid_low_confidence", "low_provider_confidence"]],
  ["checking", 17, { code: "purchase" }, ["expense", null, "consumer_spend", "plaid_transaction_code", null]],
  ["checking", 18, { code: "atm" }, ["expense", null, "cash_movement", "plaid_transaction_code", null]],
  ["checking", 19, { code: "bill payment" }, ["expense", null, "unknown", "plaid_pfc_v2", "unknown_provider_intent"]],
  ["checking", 20, { code: "direct debit", sides: F }, ["expense", null, "unknown", "plaid_structured_counterparty", "structured_financial_counterparty"]],
  ["checking", 21, { label: "TRANSFER_OUT_ACCOUNT_TRANSFER", code: "purchase", sides: M }, ["expense", "transfers", "unknown", "plaid_transaction_code", "structured_provider_signal_conflict"]],
  ["checking", 45, { label: "LOAN_PAYMENTS_CREDIT_CARD_PAYMENT", code: "purchase" }, ["expense", "debt payments", "unknown", "plaid_transaction_code", "structured_provider_signal_conflict"]],
  ["checking", 22, { label: "TRANSFER_OUT_ACCOUNT_TRANSFER", sides: M }, ["expense", "transfers", "transfer_out", "plaid_pfc_v2", null]],
  ["checking", 23, { label: "TRANSFER_OUT_ACCOUNT_TRANSFER", confidence: "LOW", sides: ["payment_app"] }, ["expense", "transfers", "transfer_out", "plaid_pfc_v2", null]],
  // Money that left, stored as income.
  ["checking", 24, { label: "INCOME_OTHER_INCOME", confidence: "LOW" }, ["income", "income", "unknown", "plaid_low_confidence", "low_provider_confidence"]],
  ["checking", 25, { label: "INCOME_WAGES" }, ["income", "salary", "unknown", "plaid_pfc_v2", "unknown_provider_intent"]],
  ["checking", -26, { label: "INCOME_WAGES" }, ["income", "salary", "income", "plaid_pfc_v2", null]],
  ["checking", -27, { label: "INCOME_OTHER_INCOME", confidence: "LOW" }, ["income", "income", "unknown", "plaid_low_confidence", "low_provider_confidence"]],
  ["checking", -28, {}, ["income", null, "unknown", "plaid_pfc_v2", "unknown_provider_intent"]],
  ["checking", -29, { label: "TRANSFER_IN_ACCOUNT_TRANSFER" }, ["income", "transfers", "transfer_in", "plaid_pfc_v2", null]],
  ["checking", 30, { label: "BANK_FEES_OVERDRAFT_FEES" }, ["expense", "fees & charges", "bank_fee", "plaid_pfc_v2", null]],
  ["checking", -31, { label: "BANK_FEES_OVERDRAFT_FEES" }, ["income", "fees & charges", "bank_fee", "plaid_pfc_v2", null]],
  ["checking", 32, { label: "LOAN_PAYMENTS_MORTGAGE_PAYMENT" }, ["expense", "mortgage", "debt_payment", "plaid_pfc_v2", null]],
  ["checking", 33, { label: "LOAN_PAYMENTS_STUDENT_LOAN_PAYMENT" }, ["expense", "debt payments", "debt_payment", "plaid_pfc_v2", null]],
  ["checking", 34, { label: "LOAN_PAYMENTS_PERSONAL_LOAN_PAYMENT" }, ["expense", "debt payments", "debt_payment", "plaid_pfc_v2", null]],
  ["checking", 35, { label: "LOAN_PAYMENTS_CREDIT_CARD_PAYMENT", sides: F }, ["expense", "debt payments", "unknown", "plaid_possible_transfer", "possible_transfer_match"]],
  ["card", -35, { label: "LOAN_PAYMENTS_CREDIT_CARD_PAYMENT" }, ["income", "debt payments", "unknown", "plaid_possible_transfer", "possible_transfer_match"]],
  ["card", -36, { label: "GENERAL_MERCHANDISE_CLOTHING_AND_ACCESSORIES", sides: M }, ["income", "clothing & shoes", "refund_or_reversal", "plaid_pfc_v2", null]],
  ["card", -37, {}, ["income", null, "unknown", "plaid_pfc_v2", "unknown_provider_intent"]],
  ["checking", 38, { label: "TRANSFER_OUT_WITHDRAWAL" }, ["expense", "transfers", "transfer_out", "plaid_pfc_v2", null]],
  ["checking", -39, { label: "TRANSFER_IN_DEPOSIT" }, ["income", "transfers", "transfer_in", "plaid_pfc_v2", null]],
  ["checking", 40, { label: "TRANSFER_OUT_SAVINGS" }, ["expense", "savings", "transfer_out", "plaid_pfc_v2", null]],
  ["savings", -40, { label: "TRANSFER_IN_SAVINGS" }, ["income", "savings", "transfer_in", "plaid_pfc_v2", null]],
  ["savings", -41, { label: "INCOME_INTEREST_EARNED" }, ["income", "investment income", "income", "plaid_pfc_v2", null]],
  ["mortgage", -42, { label: "LOAN_PAYMENTS_MORTGAGE_PAYMENT" }, ["income", "mortgage", "debt_payment", "plaid_pfc_v2", null]],
  ["card", 43, { label: "BANK_FEES_CASH_ADVANCE" }, ["expense", "fees & charges", "bank_fee", "plaid_pfc_v2", null]],
  ["checking", 44, { label: "FOOD_AND_DRINK_COFFEE", pending: true }, ["expense", "coffee & snacks", "consumer_spend", "plaid_pfc_v2", null]],
];
const UNEXPLAINED = [null, "unknown", "plaid_pfc_v2", "unknown_provider_intent"];

let world;
const people = {};
const said = [];
let copy;

/** Accounts, and their wallets as the app made them. */
const open = async (bank) => {
  for (const account of bank.item.accounts) {
    const id = newId();
    await world.db.query(
      `insert into public.bank_accounts(id, user_id, bank_connection_id, provider, plaid_account_id, provider_account_id,
         name, mask, currency, type, subtype, status) values ($1, $2, $3, 'plaid', $4, $4, $5, $6, $7, $8, $9, 'active')`,
      [id, bank.user, bank.id, account.account_id, account.name, account.mask, bank.currency, account.type, account.subtype]);
    await world.db.query(
      `insert into public.accounts(user_id, household_id, name, icon, color, currency, linked_bank_account_id)
       values ($1, $2, $3, 'bank', '#6B7280', $4, $5)`,
      [bank.user, bank.household, account.name, bank.currency, id]);
  }
};
/** Stores a payment as the sync before the release did. */
const store = async (bank, item, [type, category, of, by, why], fields = {}) => {
  const [account, wallet] = [await bank.account(item.account), await bank.wallet(item.account)];
  const payload = {
    transaction_id: item.transaction_id, account_id: account.provider_account_id, amount: item.amount, pending: item.pending,
    pending_transaction_id: null, transaction_code: item.transaction_code, merchant_name: null, counterparties: item.counterparties,
    counterparty_types: item.counterparties.map((side) => side.type), personal_finance_category: item.personal_finance_category,
  };
  const shown = {
    amount_cents: Math.round(Math.abs(item.amount) * 100), currency: bank.currency, date: item.date, type, category,
    raw_text: item.name, merchant: item.name, source: item.name, household_id: bank.household, account_id: wallet.id,
    bank_account_id: account.id, is_recurring: false,
  };
  return world.record(bank.user, 1, {
    ...shown, provider: "plaid", provider_transaction_id: item.transaction_id, raw_provider_payload: payload,
    provider_fields: { ...shown, raw_provider_payload: payload },
    analytics_class: of, classification_source: by,
    classification_review_state: why ? "needs_review" : "not_required", classification_review_reason: why, ...fields,
  });
};
/** What disconnecting a bank did before the release. */
const cutOff = async (bank) => {
  for (const sql of [
    `update public.bank_connections set status = 'disabled', item_status = 'removed', removed_at = now(),
       access_token_encrypted = null, plaid_access_token_encrypted = null where id = $1`,
    `update public.expenses set bank_account_id = null, raw_provider_payload = null
     where bank_account_id in (select id from public.bank_accounts where bank_connection_id = $1)`,
    "delete from public.bank_accounts where bank_connection_id = $1",
  ]) await world.db.query(sql, [bank.id]);
};
/**
 * What a disconnect also did until 6.0.5: only the copy in provider_fields kept
 * the bank's words, and what was pending went as booked.
 */
const forget = async (items, { source = "plaid_pfc_v2", isBooked = false } = {}) => {
  await world.db.exec("alter table public.expenses disable trigger user");
  await world.db.query(
    `update public.expenses set provider_pfc_primary = null, provider_pfc_detailed = null, provider_pfc_confidence = null,
       provider_transaction_code = null, raw_provider_payload = null, analytics_class = 'unknown', analytics_direction = 'none',
       analytics_spending_multiplier = 0, analytics_counts_toward_income = false, classification_source = $2,
       classification_review_state = 'needs_review', classification_review_reason = 'unknown_provider_intent',
       provider_pending = provider_pending and not $3, analytics_is_final = analytics_is_final or $3
     where provider_transaction_id = any($1)`, [`{${items.map((item) => item.transaction_id)}}`, source, isBooked]);
  await world.db.exec("alter table public.expenses enable trigger user");
};
/** The user excludes payments from their totals. */
const leaveOut = async (bank, ...items) => {
  for (const item of items) {
    await world.ask(bank.user, "set_transaction_analytics_override_v1", bank.user, (await world.row(item)).id, "unknown");
  }
};
const everyDebt = async (bank) => {
  for (const [what, account, amount, says] of EVERY_KIND_OF_DEBT) {
    // The trigger of that time decides from what the bank says.
    await store(bank, payment(account, amount, { name: what, ...says }),
      [amount < 0 ? "income" : "expense", null, "unknown", "plaid_pfc_v2", null]);
  }
};
const person = async (name, seed, connect = {}) => {
  const bank = typeof connect === "function" ? await connect(world) : await world.connect(connect);
  await open(bank);
  people[name] = { bank, user: bank.user, ...(await seed(bank)) };
};
const run = async (file, changed = (sql) => sql) => {
  const sql = await readFile(new URL(`../supabase/migrations/${file}`, import.meta.url), "utf8");
  try {
    await world.db.exec(changed(sql), { onNotice: ({ severity, message }) => said.push(`${severity}: ${message}`) });
  } finally {
    // Every run has a connection of its own.
    await world.db.exec("rollback; discard temp; reset all; set search_path = public, extensions");
  }
};
const all = async (user) =>
  rows(world.db, "select * from public.expenses where user_id = $1 order by id", [user]);

before(async () => {
  world = await bankWorld(undefined, { until: RELEASE[0] });

  await person("kinds", async (bank) => {
    const items = KINDS.map(([account, amount, says], index) =>
      payment(account, amount, { name: `Payee ${String.fromCharCode(65 + index % 26)}${"x".repeat(index % 5)}`, ...says }));
    for (const [index, item] of items.entries()) await store(bank, item, KINDS[index][3]);
    return { items };
  }, { accounts: ["checking", "savings", "card", "mortgage"] });

  await person("payees", async (bank) => {
    const from = (name, amount, says) => payment("checking", amount, { name, ...says });
    const items = {
      named: from("LOBLAWS 1029", 21, { label: "FOOD_AND_DRINK_GROCERIES" }), silent: from("Loblaws 1029", 22),
      other: from("LOBLAWS 1029", 23, { label: "OTHER_OTHER", confidence: "LOW" }), filed: from("LOBLAWS 1029", 24),
      back: from("LOBLAWS 1029", -5),
    };
    await store(bank, items.named, ["expense", "groceries", "consumer_spend", "plaid_pfc_v2", null]);
    await store(bank, items.silent, ["expense", ...UNEXPLAINED]);
    await store(bank, items.other, ["expense", "other", "unknown", "plaid_low_confidence", "low_provider_confidence"]);
    await store(bank, items.filed, ["expense", "gifts", "consumer_spend", "user_override", null],
      { user_overrides: { category: "gifts", analytics_class: "consumer_spend" } });
    await store(bank, items.back, ["income", ...UNEXPLAINED]);
    return { items };
  });

  await person("answers", async (bank) => {
    const items = {};
    const put = async (name, amount, says, stored, fields) => {
      items[name] = payment("checking", amount, { name: `Who ${name}`, ...says });
      await store(bank, items[name], stored, fields);
    };
    const answer = (of) => ({
      user_overrides: { analytics_class: of, classification_source: "user_override", classification_review_state: "user_override" },
    });
    await put("answered", 10, {}, ["expense", null, "debt_payment", "user_override", null], answer("debt_payment"));
    // The shipped sync wrote its own class over an answer.
    await put("written over", 11, { label: "FOOD_AND_DRINK_GROCERIES" },
      ["expense", "groceries", "consumer_spend", "plaid_pfc_v2", null], answer("transfer_out"));
    // The shipped picker offered every class for every payment. The last one of
    // it said "Exclude from budget totals".
    await put("other direction", -12, {}, ["income", null, "consumer_spend", "user_override", null], answer("consumer_spend"));
    await put("left out", 13, {}, ["expense", null, "unknown", "user_override", null], answer("unknown"));
    await put("filed", 14, { label: "GENERAL_MERCHANDISE_OTHER_GENERAL_MERCHANDISE" },
      ["expense", "transfers", "consumer_spend", "plaid_pfc_v2", null], { user_overrides: { category: "transfers" } });
    await put("sorted by hand", 15, {},
      ["expense", "gifts", "unknown", "plaid_pfc_v2", "unknown_provider_intent"], { user_overrides: { category: "gifts", merchant: "Mia" }, merchant: "Mia" });
    return { items };
  });

  await person("books", async (bank) => {
    const book = await world.openWallet(bank.user, { name: "Book" });
    const own = [];
    const items = [];
    for (const [index, name] of ["Loblaws", "Metro", "Shell", "Hydro", "Rogers", "Costco"].entries()) {
      items.push(payment("checking", 20 + index, { label: "GENERAL_MERCHANDISE_SUPERSTORES", name: `${name} #12`, date: daysAgo(20 + index) }));
      await store(bank, items.at(-1), ["expense", "shopping", "consumer_spend", "plaid_pfc_v2", null]);
      own.push(await world.record(bank.user, 20 + index, { merchant: name, category: "own word", account_id: book, date: daysAgo(20 + index) }));
    }
    const cash = await world.record(bank.user, 7, { merchant: "Market", account_id: book });
    const unassigned = await world.record(bank.user, 30, { merchant: "Ikea" });
    items.push(payment("checking", 30, { name: "IKEA TORONTO" }));
    await store(bank, items.at(-1), ["expense", ...UNEXPLAINED]);
    // Paid from one wallet by hand, and the user has moved the bank's row to another.
    const other = await world.openWallet(bank.user, { name: "Other" });
    const moved = payment("checking", 40, { label: "FOOD_AND_DRINK_GROCERIES", name: "Sobeys" });
    await store(bank, moved, ["expense", "groceries", "consumer_spend", "plaid_pfc_v2", null], {
      account_id: other, user_overrides: { account_id: other },
    });
    const kept = await world.record(bank.user, 40, { merchant: "Sobeys", account_id: book });
    return { book, other, own, items, cash, unassigned, moved, kept };
  });

  await person("bill", async (bank) => {
    const item = payment("checking", 52, { label: "RENT_AND_UTILITIES_GAS_AND_ELECTRICITY", name: "OPG 77123" });
    const series = await world.record(bank.user, 50, {
      is_recurring: true, recurrence_rule: { frequency: "monthly", interval: 1, anchor_date: item.date }, merchant: "Power",
      provider_fields: { source: "plaid_recurring_template", bank_account_id: (await bank.account("checking")).id, transaction_ids: [item.transaction_id] },
    });
    // The old sync gave the bank's id to the bill the user had confirmed.
    const hidden = await store(bank, item, ["expense", "utilities", "consumer_spend", "plaid_pfc_v2", null], {
      provider_transaction_id: null, deleted_at: new Date(), deleted_reason: "recurring_reconciled",
    });
    const own = await store(bank, item, ["expense", "cabin", "consumer_spend", "plaid_pfc_v2", null], {
      merchant: "Power", raw_text: "Electricity cabin", parent_recurring_id: series, scheduled_occurrence_date: item.date,
      recurring_confirmed_at: new Date(), recurring_confirmation_source: "user",
    });
    await world.db.query(
      `insert into public.recurring_occurrences(recurring_id, scheduled_occurrence_date, status, confirmation_source,
         actual_transaction_id, paid_date, amount_cents, currency, confirmed_at)
       values ($1, $2, 'confirmed', 'user', $3, $2, 5200, 'CAD', now())`, [series, item.date, own]);
    return { item, own, hidden };
  });

  await person("gone", async (bank) => {
    const items = {
      fee: payment("checking", 4, { label: "BANK_FEES_ATM_FEES" }),
      shop: payment("checking", 5, { label: "FOOD_AND_DRINK_COFFEE" }),
      silent: payment("checking", 6),
      home: payment("checking", 1800, { label: "LOAN_PAYMENTS_MORTGAGE_PAYMENT" }),
      // On the account of the mortgage, which only its wallet remembers.
      arrived: payment("mortgage", -1800, { label: "LOAN_PAYMENTS_MORTGAGE_PAYMENT" }),
      interest: payment("mortgage", 950, { label: "BANK_FEES_INTEREST_CHARGE" }),
      lateFee: payment("mortgage", 12, { label: "BANK_FEES_LATE_FEES" }),
    };
    await store(bank, items.fee, ["expense", "fees & charges", "bank_fee", "plaid_pfc_v2", null]);
    await store(bank, items.shop, ["expense", "coffee & snacks", "consumer_spend", "plaid_pfc_v2", null]);
    await store(bank, items.silent, ["expense", ...UNEXPLAINED]);
    await store(bank, items.home, ["expense", "mortgage", "debt_payment", "plaid_pfc_v2", null]);
    await store(bank, items.arrived, ["income", "mortgage", "debt_payment", "plaid_pfc_v2", null]);
    await store(bank, items.interest, ["expense", "fees & charges", "bank_fee", "plaid_pfc_v2", null]);
    await store(bank, items.lateFee, ["expense", "fees & charges", "bank_fee", "plaid_pfc_v2", null]);
    await cutOff(bank);
    return { items };
  }, { accounts: ["checking", "mortgage"] });

  await person("another bank next", async (bank) => {
    const [gym, barber] = ["Gym", "Barber"].map((name) => payment("checking", 30, { name, label: "PERSONAL_CARE_OTHER_PERSONAL_CARE" }));
    const stored = ["expense", "personal care", "consumer_spend", "plaid_pfc_v2", null];
    await store(bank, gym, stored);
    await cutOff(bank);
    await forget([gym]);
    const next = await world.connect({ user: bank.user, accounts: ["checking"] });
    await open(next);
    await store(next, barber, stored);
    await run(FIRST_REPAIR);
    return {};
  });

  const [mover, partner] = [await createUser(world.db), await createUser(world.db)];
  await person("then for a Space", async (bank) => {
    const history = () => [61, 62, 63].map((amount) => payment("checking", amount, { label: "FOOD_AND_DRINK_COFFEE", name: `Shop ${amount}` }));
    const stored = ["expense", "coffee & snacks", "consumer_spend", "plaid_pfc_v2", null];
    const first = history();
    for (const item of first) await store(bank, item, stored);
    await cutOff(bank);
    await forget(first);
    const link = await world.connect({ user: mover, household: await createSpace(world.db, mover, [partner]), accounts: ["checking"] });
    await open(link);
    for (const item of history()) await store(link, item, stored);
    await run(FIRST_REPAIR);
    return {};
  }, { user: mover, accounts: ["checking"] });

  await person("two in common", async (bank) => {
    const pay = (amount, more) => payment("checking", amount, { label: "FOOD_AND_DRINK_COFFEE", name: `Shop ${amount}`, ...more });
    const stored = ["expense", "coffee & snacks", "consumer_spend", "plaid_pfc_v2", null];
    const first = [pay(20), pay(40, { pending: true })];
    for (const item of first) await store(bank, item, stored);
    await cutOff(bank);
    await forget(first, { isBooked: true });
    const link = await world.connect({ user: bank.user, accounts: ["checking"] });
    await open(link);
    for (const item of [pay(20), pay(40, { date: daysAgo(8) })]) await store(link, item, stored);
    await run(FIRST_REPAIR);
    return {};
  });

  await person("three in a row", async (bank) => {
    // Of 97 the user left out the first, the second counted and the third waited.
    for (const place of [1, 2, 3]) {
      const link = place === 1 ? bank : await world.connect({ user: bank.user, accounts: ["checking"] });
      if (place > 1) await open(link);
      for (const amount of [97, 98]) {
        const waits = place === 3 && amount === 97;
        const item = payment("checking", amount, { name: `Shop ${amount}`, label: waits ? null : "FOOD_AND_DRINK_COFFEE" });
        await store(link, item, waits ? ["expense", ...UNEXPLAINED] : ["expense", "coffee & snacks", "consumer_spend", "plaid_pfc_v2", null]);
        if (place === 1 && amount === 97) await leaveOut(bank, item);
      }
      if (place < 3) await cutOff(link);
    }
    return {};
  });

  await person("connected again", async (bank) => {
    const says = {
      coffee: { label: "FOOD_AND_DRINK_COFFEE" }, nothing: {}, mortgage: { label: "LOAN_PAYMENTS_MORTGAGE_PAYMENT" },
    };
    const knew = {
      coffee: ["expense", "coffee & snacks", "consumer_spend", "plaid_pfc_v2", null], nothing: ["expense", ...UNEXPLAINED],
      mortgage: ["expense", "mortgage", "unknown", "plaid_possible_transfer", "possible_transfer_match"],
    };
    // Its history came again under new ids. 84 came only once.
    const history = [[81, "coffee"], [82, "coffee"], [83, "coffee"], [84, "coffee"], [85, "nothing"], [86, "coffee"], [87, "coffee"],
      [88, "coffee"], [89, "coffee"], [90, "coffee"], [91, "coffee"], [92, "coffee"], [93, "coffee"], [94, "coffee"], [95, "nothing"],
      [96, "coffee"], [1800, "mortgage"]];
    const sent = ([amount, kind], more) => payment("checking", amount, { ...says[kind], name: `Shop ${amount}`, ...more });
    const first = history.map((row) => sent(row, { pending: [86, 87].includes(row[0]) }));
    const second = history.filter(([amount]) => amount !== 84).map((row) => sent(row, row[0] === 87 ? { date: daysAgo(8) } : {}));
    const of = (items, ...amounts) => items.filter(({ amount }) => amounts.includes(amount));
    // The user wrote these down before any bank was connected.
    for (const amount of [82, 92, 93, 96]) await world.record(bank.user, amount, { merchant: `Shop ${amount}` });
    for (const [index, item] of first.entries()) {
      // The user had said what 88 and 96 are.
      const isAnswered = [88, 96].includes(item.amount);
      await store(bank, item, isAnswered ? ["expense", "coffee & snacks", "consumer_spend", "user_override", null] : knew[history[index][1]],
        isAnswered ? { user_overrides: { analytics_class: "consumer_spend" } } : {});
    }
    await cutOff(bank);
    await forget(of(first, 81, 82, 83, 84, 85, 89, 90, 91, 92, 93, 94, 95));
    await forget(of(first, 86, 87), { isBooked: true });
    await forget(of(first, 1800), { source: "plaid_possible_transfer" });
    const link = await world.connect({ user: bank.user, accounts: ["checking"] });
    await open(link);
    for (const item of second) await store(link, item, knew[history.find(([amount]) => amount === item.amount)[1]]);
    // The payloads of a connected bank are cleared after some time.
    await forget(of(second, 88));
    await run(FIRST_REPAIR);
    const change = (items, amount, sql, ...values) => world.db.query(
      `update public.expenses set ${sql} where provider_transaction_id = $1`, [of(items, amount)[0].transaction_id, ...values]);
    // One of two equal payments was too many for the user: the one that counted.
    await change(second, 83, "deleted_at = now(), deleted_reason = 'user_deleted'");
    // And one of them belongs to a Space.
    await change(second, 89, "household_id = $2::uuid, account_id = null, user_overrides = jsonb_build_object('household_id', $2::uuid)",
      await createSpace(world.db, bank.user, [partner]));
    // The repair of 6.0.5 took a link for older than it is when an entry of the
    // user had taken in one of its payments, and then counted both copies.
    await world.db.exec("alter table public.expenses disable trigger user");
    for (const amount of [81, 90, 92]) {
      await change(first, amount, "analytics_class = 'consumer_spend', analytics_direction = 'out', analytics_spending_multiplier = 1");
    }
    await world.db.exec("alter table public.expenses enable trigger user");
    // The user left out the second one of these, of 91 the only one that counted,
    // and here the first. The second one of 95 has waited since.
    await leaveOut(bank, ...of(second, 90, 91, 92, 93, 96), ...of(first, 94, 95));
    return { first, second, link };
  });

  await person("moved twice", async (bank) => {
    // Its history came again, and nobody counted the first three in either copy.
    const history = [
      [61, { label: "TRANSFER_OUT_ACCOUNT_TRANSFER" }, ["expense", "transfers", "transfer_out", "plaid_pfc_v2", null]],
      [62, { label: "LOAN_PAYMENTS_CREDIT_CARD_PAYMENT" }, ["expense", "debt payments", "debt_payment", "plaid_pfc_v2", null]],
      [63, {}, ["expense", ...UNEXPLAINED]],
      [64, { label: "FOOD_AND_DRINK_COFFEE" }, ["expense", "coffee & snacks", "consumer_spend", "plaid_pfc_v2", null]],
    ];
    const link = await world.connect({ user: bank.user, accounts: ["checking"] });
    const copies = [];
    for (const each of [bank, link]) {
      if (each === link) await open(link);
      copies.push(history.map(([amount, says]) => payment("checking", amount, { ...says, name: `Payee ${amount}` })));
      for (const [index, item] of copies.at(-1).entries()) await store(each, item, history[index][2]);
      if (each === bank) await cutOff(bank);
    }
    return { kept: copies[1] };
  });

  await person("two links at once", async (bank) => {
    // The bank was connected a second time while the first link was still there.
    const amounts = [70, 71, 72, 73, 74, 75, 76, 77];
    // There and back by bus on many days, and all of it was written down.
    const fares = Array.from({ length: 24 }, (_, index) => 2 + Math.floor(index / 2) / 100);
    const links = [bank, await world.connect({ user: bank.user, accounts: ["checking"] })];
    await open(links[1]);
    const [first, second] = [[], []];
    for (const [index, items] of [first, second].entries()) {
      for (const amount of amounts) {
        items.push(payment("checking", amount, { label: "FOOD_AND_DRINK_COFFEE", name: `Shop ${amount}` }));
        await store(links[index], items.at(-1), ["expense", "coffee & snacks", "consumer_spend", "plaid_pfc_v2", null]);
      }
      for (const fare of fares) {
        await store(links[index], payment("checking", fare, { label: "TRANSPORTATION_PUBLIC_TRANSIT", name: "Bus" }),
          ["expense", "public transport", "consumer_spend", "plaid_pfc_v2", null]);
      }
    }
    const own = {};
    for (const amount of [70, 71, 72, 75, 76, 77]) {
      own[amount] = await world.record(bank.user, amount, { merchant: `Shop ${amount}`, category: "own word" });
    }
    // Paid in cash the day after.
    await world.record(bank.user, 77, { merchant: "Shop 77", date: daysAgo(9) });
    for (const fare of fares) await world.record(bank.user, fare, { merchant: "Bus" });
    await leaveOut(bank, first[1], second[2], second[3], first[6], second[6]);
    await world.ask(bank.user, "set_transaction_analytics_override_v1", bank.user, (await world.row(first[5])).id, "debt_payment");
    return { own };
  });

  await person("left out for an entry", async (bank) => {
    // Everything was there twice, so the user left out what the bank had sent.
    const put = async (amount, name, fields = {}) => {
      const label = amount < 0 ? "INCOME_OTHER_INCOME" : "GENERAL_SERVICES_OTHER_GENERAL_SERVICES";
      const item = payment("checking", amount, { name, label });
      await store(bank, item, [amount < 0 ? "income" : "expense", "services", amount < 0 ? "income" : "consumer_spend", "plaid_pfc_v2", null]);
      return { item, own: await world.record(bank.user, Math.abs(amount), { merchant: name, type: amount < 0 ? "income" : "expense", ...fields }) };
    };
    const shop = await put(71, "Loblaws", { category: "own word" });
    await leaveOut(bank, shop.item, (await put(-500, "Tutoring")).item);
    // Two rides on one day, and only one of them was written down.
    for (const fare of [3.1, 3.2, 3.3, 3.4, 3.5]) {
      await leaveOut(bank, (await put(fare, "Bus")).item);
      await store(bank, payment("checking", fare, { name: "Bus", label: "TRANSPORTATION_PUBLIC_TRANSIT" }),
        ["expense", "services", "consumer_spend", "plaid_pfc_v2", null]);
    }
    return shop;
  });

  await person("look alike", async (bank) => {
    const other = await world.connect({ user: bank.user, accounts: ["checking"] });
    const still = await world.connect({ user: bank.user, accounts: ["checking"] });
    for (const link of [other, still]) await open(link);
    // On one day, and the banks say nothing about any of them.
    const items = [];
    for (const [link, account, amount, name, says] of [
      [bank, "checking", 50, "Landscaper Mike"], [bank, "savings", 50, "Dentist Dr. Wu"], [still, "checking", 50, "Esso"],
      [bank, "checking", 5, "Bus"], [bank, "checking", 5, "Bus"], [still, "checking", 5, "Cafe"],
      [bank, "checking", -1000, "Rent, first floor"], [other, "checking", -1000, "Rent, second floor"],
      [bank, "checking", 20, "Museum"], [other, "checking", 20, "Museum", { pending: true }],
    ]) {
      items.push(payment(account, amount, { name, ...says }));
      await store(link, items.at(-1), [amount < 0 ? "income" : "expense", ...UNEXPLAINED]);
    }
    await cutOff(bank);
    await cutOff(other);
    await forget(items.filter((_, index) => ![2, 5].includes(index)));
    return { items };
  }, { accounts: ["checking", "savings"] });

  await person("moved back and forth", async (bank) => {
    // Twice the same way on one day, and once a card was paid. The sync before the
    // release only said that they could be transfers.
    const items = [
      payment("checking", 300, { label: "TRANSFER_OUT_ACCOUNT_TRANSFER" }), payment("savings", -300, { label: "TRANSFER_IN_ACCOUNT_TRANSFER" }),
      payment("checking", 300, { label: "GENERAL_SERVICES_OTHER_GENERAL_SERVICES", code: "transfer", confidence: "LOW" }),
      payment("savings", -300, { label: "TRANSFER_IN_ACCOUNT_TRANSFER" }),
      payment("checking", 90, { label: "LOAN_PAYMENTS_CREDIT_CARD_PAYMENT" }),
    ];
    const possible = [null, "unknown", "plaid_possible_transfer", "possible_transfer_match"];
    for (const item of items) await store(bank, item, [item.amount < 0 ? "income" : "expense", ...possible]);
    await cutOff(bank);
    await forget(items, { source: "plaid_possible_transfer" });
    return { items };
  }, { accounts: ["checking", "savings"] });

  await person("debts", everyDebt, everyKindOfDebt);
  await person("old debts", async (bank) => {
    await everyDebt(bank);
    await cutOff(bank);
  }, everyKindOfDebt);

  await person("two banks", async (bank) => {
    const lender = await world.connect({ user: bank.user, accounts: ["payLater"] });
    await open(lender);
    await store(lender, payment("payLater", 160, { label: "GENERAL_MERCHANDISE_CLOTHING_AND_ACCESSORIES", sides: M }),
      ["expense", "clothing & shoes", "consumer_spend", "plaid_pfc_v2", null]);
    await store(lender, payment("payLater", -40, { label: "LOAN_PAYMENTS_BNPL" }), ["income", "debt payments", "debt_payment", "plaid_pfc_v2", null]);
    await store(bank, payment("checking", 40, { label: "LOAN_PAYMENTS_BNPL" }), ["expense", "debt payments", "debt_payment", "plaid_pfc_v2", null]);
    return { lender };
  });

  await person("gone long ago", async (bank) => {
    const items = [
      payment("checking", 70, { label: "FOOD_AND_DRINK_COFFEE" }),
      payment("checking", 71, { label: "FOOD_AND_DRINK_COFFEE" }),
      payment("checking", -72, { label: "INCOME_WAGES" }),
    ];
    for (const item of items) {
      await store(bank, item, [item.amount < 0 ? "income" : "expense", ...UNEXPLAINED]);
    }
    const wallet = (await bank.wallet("checking")).id;
    await cutOff(bank);
    // Earlier versions left some booked although the last word of the bank was
    // "pending", and others open although they had been booked.
    await world.db.exec("alter table public.expenses disable trigger user");
    const put = (item, sql) =>
      world.db.query(`update public.expenses set ${sql} where provider_transaction_id = $1`, [item.transaction_id]);
    await put(items[0], "provider_fields = jsonb_set(provider_fields, '{raw_provider_payload,pending}', 'true')");
    await put(items[1], "analytics_is_final = false, analytics_direction = 'none'");
    await world.db.exec("alter table public.expenses enable trigger user");
    return { items, wallet };
  });

  await person("unclear shop", async (bank) => {
    const item = payment("checking", 33, { label: "GENERAL_MERCHANDISE_SPORTING_GOODS", name: "Decathlon" });
    await store(bank, item, ["expense", "shopping", "consumer_spend", "plaid_pfc_v2", null]);
    // The database marks an entry like this while nobody knows the shop.
    const own = await world.record(bank.user, 33, {
      raw_text: "Decathlon", merchant: null, user_overrides: { merchant_auto_resolution_blocked: true },
    });
    return { item, own };
  });

  await person("nothing left", async (bank) => {
    await store(bank, payment("checking", 8), ["expense", ...UNEXPLAINED], { deleted_at: new Date() });
  });

  await person("broken", async (bank) => {
    const item = payment("checking", 9);
    await store(bank, item, ["expense", ...UNEXPLAINED]);
    const own = await world.record(bank.user, 9, { merchant: item.name });
    // Something in the database that nobody has thought of.
    await world.db.exec(`
      create function public.odd() returns trigger language plpgsql as $$ begin new.date := new.date - 1; return new; end $$;
      create trigger zz_odd before update on public.expenses for each row when (new.user_id = '${bank.user}') execute function public.odd();`);
    return { item, own };
  });

  const owner = await createUser(world.db);
  const friend = await createUser(world.db);
  const space = await createSpace(world.db, owner, [friend]);
  await person("shared", async (bank) => {
    const item = payment("checking", 60, { label: "RENT_AND_UTILITIES_RENT", name: "Landlord" });
    const id = await store(bank, item, ["expense", "rent", "consumer_spend", "plaid_pfc_v2", null]);
    const group = await world.split(id, owner, space, [[owner, 3000], [friend, 3000]]);
    return { item, group, friend };
  }, { user: owner, household: space });

  copy = new Map((await rows(world.db, "select * from public.expenses")).map((row) => [row.id, row]));
  people.totals = Object.fromEntries(await Promise.all(
    Object.entries(people).map(async ([name, { user }]) => [name, await world.totals(user)])));
  for (const file of RELEASE) await applyMigration(world.db, file);
  await run(REPAIR);
});

test("a stored payment ends up as the same payment does in a new sync", async () => {
  const { items } = people.kinds;
  const twin = await world.connect({ accounts: ["checking", "savings", "card", "mortgage"] });
  const sent = items.map((item) => ({ ...item, transaction_id: `twin-${item.transaction_id}` }));
  await twin.sync(sent);
  const what = (row) => [row.type, row.category ?? "uncategorized", ...decision(row), row.analytics_is_final, row.classification_version];
  for (const [index, item] of items.entries()) {
    assert.deepEqual(what(await world.row(item)), what(await world.row(sent[index])), JSON.stringify(KINDS[index]));
  }
  assert.deepEqual(await world.totals(people.kinds.user), await world.totals(twin.user));
  assert.deepEqual(people.totals.kinds, { spending: 14, income: 67 }, "before: 8 purchases less a refund, and three incomes");
});

test("payments without a word get the one of their payee's other payments", async () => {
  const { user, items } = people.payees;
  const state = {};
  for (const [name, item] of Object.entries(items)) {
    const row = await world.row(item);
    state[name] = [row.category, ...decision(row)];
  }
  assert.deepEqual(state, {
    named: ["groceries", "consumer_spend", "spending", "not_required"],
    silent: ["groceries", "consumer_spend", "spending", "not_required"],
    other: ["groceries", "consumer_spend", "spending", "not_required"],
    filed: ["gifts", "consumer_spend", "spending", "user_override"],
    back: ["groceries", "refund_or_reversal", "refund", "not_required"],
  });
  assert.deepEqual([people.totals.payees, await world.totals(user)], [{ spending: 45, income: 0 }, { spending: 85, income: 0 }]);
});

test("what the user answered or filed themselves counts, also where a sync had written over it", async () => {
  const { items } = people.answers;
  const result = {};
  for (const [name, item] of Object.entries(items)) {
    const row = await world.row(item);
    result[name] = [...decision(row), row.category ?? "uncategorized"];
  }
  assert.deepEqual(result, {
    answered: ["debt_payment", "nothing", "user_override", "uncategorized"],
    "written over": ["transfer_out", "nothing", "user_override", "groceries"],
    "other direction": ["refund_or_reversal", "refund", "user_override", "uncategorized"],
    "left out": ["unknown", "nothing", "user_override", "uncategorized"],
    filed: ["transfer_out", "nothing", "not_required", "transfers"],
    "sorted by hand": ["consumer_spend", "spending", "not_required", "gifts"],
  });
  assert.equal((await world.row(items["sorted by hand"])).merchant, "Mia");
});

test("a history kept by hand and the bank's become one, and no balance kept by hand moves", async () => {
  const { user, book, other, own, items, cash, unassigned, moved, kept } = people.books;
  assert.deepEqual(people.totals.books, { spending: 2 * 135 + 7 + 30 + 80, income: 0 });
  // The pair that would take money out of one of two wallets kept by hand stays.
  assert.deepEqual(await world.totals(user), { spending: 135 + 7 + 30 + 80, income: 0 });
  for (const [index, id] of own.entries()) {
    const row = await world.byId(id);
    assert.deepEqual([row.provider_transaction_id, row.account_id, row.category], [items[index].transaction_id, book, "own word"]);
  }
  assert.equal((await world.row(items.at(-1))).id, unassigned);
  assert.equal((await world.byId(cash)).provider, null);
  assert.equal((await world.byId(kept)).provider, null);
  assert.equal((await world.row(moved)).account_id, other);
  const balances = await rows(world.db,
    `select account_id, sum(amount_cents)::integer as cents from public.expenses
     where user_id = $1 and account_id in ($2, $3) and deleted_at is null group by account_id`, [user, book, other]);
  assert.deepEqual(Object.fromEntries(balances.map((row) => [row.account_id, row.cents])), { [book]: 13500 + 700 + 4000, [other]: 4000 });
});

test("a bill confirmed by hand keeps the user's words from now on", async () => {
  const { bank, item, own } = people.bill;
  await bank.sync([], { modified: [{ ...item, name: "OPG 77123 ONTARIO", amount: 53 }] });
  const row = await world.row(item);
  assert.deepEqual([row.id, row.merchant, row.raw_text, row.category, row.amount_cents], [own, "Power", "Electricity cabin", "cabin", 5300]);
  assert.deepEqual(await world.totals(people.bill.user), { spending: 53, income: 0 });
});

test("payments of a bank that is gone are decided by its words that are left, else by their direction", async () => {
  const { user, items } = people.gone;
  assert.deepEqual(people.totals.gone, { spending: 5, income: 0 });
  assert.deepEqual(await world.totals(user), { spending: 1815, income: 0 });
  assert.deepEqual(decision(await world.row(items.silent)).slice(0, 2), ["unknown", "spending"]);
  for (const item of [items.arrived, items.interest, items.lateFee]) {
    assert.deepEqual(decision(await world.row(item)), ["debt_payment", "nothing", "not_required"], item.name);
  }
});

test("payments that came twice, because the bank was connected again, count once", async () => {
  const { user, first, second, link } = people["connected again"];
  assert.deepEqual(people.totals["connected again"],
    { spending: 2 * 81 + 2 * 82 + 84 + 86 + 87 + 88 + 89 + 90 + 2 * 92 + 93 + 94 + 2 * 96, income: 0 },
    "82, 92, 93 and 96 had an entry too, 83 was lost with the one the user deleted, 85 and the mortgage waited");
  // Nobody counted 91 and 95 any more, and whatever counted still does.
  assert.deepEqual(await world.totals(user), { spending: 81 + 82 + 83 + 84 + 85 + 86 + 87 + 88 + 89 + 90 + 92 + 93 + 94 + 96 + 1800, income: 0 });
  // The one of the bank that is still there counts, unless the user has answered the other, or deleted or left out this one.
  const counting = async (items) => {
    const seen = await Promise.all(items.map(async (item) => [item.amount, await world.row(item)]));
    return seen.filter(([, row]) => row.deleted_at === null && decision(row)[1] === "spending").map(([amount]) => amount);
  };
  const each = async () => [await counting(first), await counting(second)];
  const once = [[83, 84, 88, 90, 96], [81, 82, 85, 86, 87, 89, 92, 93, 94, 1800]];
  assert.deepEqual(await each(), once);
  // Neither when the bank sends them again.
  await link.sync(second);
  assert.deepEqual(await each(), once);
  // One of the two that both had was still open when the bank went away.
  assert.deepEqual([people.totals["two in common"], await world.totals(people["two in common"].user)],
    [{ spending: 60, income: 0 }, { spending: 60, income: 0 }]);
  assert.deepEqual([people.totals["three in a row"], await world.totals(people["three in a row"].user)],
    [{ spending: 97 + 3 * 98, income: 0 }, { spending: 97 + 98, income: 0 }]);
});

test("payments that came twice, because the bank is connected twice, count once, as the user recorded them", async () => {
  const { user, own } = people["two links at once"];
  assert.deepEqual(people.totals["two links at once"],
    { spending: 3 * 70 + 2 * 71 + 2 * 72 + 73 + 2 * 74 + 2 * 75 + 76 + 4 * 77 + 6 * 24.66, income: 0 });
  // The user had called one copy of 75 a debt they paid back, and 77 and the bus were paid twice.
  const once = { spending: 70 + 71 + 72 + 73 + 74 + 76 + 2 * 77 + 2 * 24.66, income: 0 };
  assert.deepEqual(await world.totals(user), once);
  for (const amount of [70, 71, 72, 76, 77]) {
    const row = await world.byId(own[amount]);
    assert.deepEqual([row.provider, row.category, decision(row)[1]], ["plaid", "own word", "spending"], `${amount}`);
  }
  // What they write down later goes into the copy that counts, whoever left out the other.
  for (const amount of [73, 74]) await world.record(user, amount, { merchant: `Shop ${amount}` });
  assert.deepEqual(await world.totals(user), once);
});

test("what the user says about a payee later counts none of its second copies", async () => {
  const { user, kept } = people["moved twice"];
  assert.deepEqual([people.totals["moved twice"], await world.totals(user)], [{ spending: 2 * 64, income: 0 }, { spending: 63 + 64, income: 0 }]);
  for (const item of kept.slice(0, 3)) {
    await world.ask(user, "set_transaction_analytics_override_group_v1", user, (await world.row(item)).id, "consumer_spend");
  }
  assert.deepEqual(await world.totals(user), { spending: 61 + 62 + 63 + 64, income: 0 });
});

test("a payment that the user left out next to their own entry still counts once", async () => {
  const { user, item, own } = people["left out for an entry"];
  assert.deepEqual(people.totals["left out for an entry"], { spending: 71 + 2 * 16.5, income: 500 });
  assert.deepEqual(await world.totals(user), { spending: 71 + 2 * 16.5, income: 500 });
  const row = await world.row(item);
  assert.deepEqual([row.id, row.category, ...decision(row).slice(0, 2)], [own, "own word", "consumer_spend", "spending"]);
});

test("an account that was moved to a Space counts there, and what it had brought before where it was", async () => {
  const { user } = people["then for a Space"];
  assert.deepEqual(people.totals["then for a Space"], { spending: 61 + 62 + 63, income: 0 });
  assert.deepEqual(await world.totals(user), { spending: 2 * (61 + 62 + 63), income: 0 });
});

test("a bank that was connected after another one is gone is not taken for the same", async () => {
  const { user } = people["another bank next"];
  assert.deepEqual(people.totals["another bank next"], { spending: 30, income: 0 });
  assert.deepEqual(await world.totals(user), { spending: 60, income: 0 });
});

test("payments of a bank that is gone count next to others of the same day and amount", async () => {
  const { user, items } = people["look alike"];
  assert.deepEqual(people.totals["look alike"], { spending: 0, income: 0 });
  assert.deepEqual(await world.totals(user), { spending: 3 * 50 + 3 * 5 + 20, income: 2000 });
  const pending = await world.row(items.at(-1));
  assert.deepEqual([pending.provider_pending, ...decision(pending)], [true, "unknown", "nothing", "not_required"]);
});

test("what only could have been a transfer is decided by the words that are left", async () => {
  const { user, items } = people["moved back and forth"];
  assert.deepEqual(await world.totals(user), { spending: 0, income: 0 });
  const kinds = await Promise.all(items.map(async (item) => (await world.row(item)).analytics_class));
  assert.deepEqual(kinds, ["transfer_out", "transfer_in", "transfer_out", "transfer_in", "debt_payment"]);
});

test("payments of a bank that is gone stay booked or open, so the balance of its wallet stays", async () => {
  const { user, items, wallet } = people["gone long ago"];
  const seen = await Promise.all(items.map(world.row));
  assert.deepEqual(seen.map((row) => [row.provider_pending, row.analytics_is_final]), [[false, true], [true, false], [false, true]]);
  assert.deepEqual(seen.map((row) => row.analytics_class), ["consumer_spend", "consumer_spend", "income"]);
  assert.deepEqual(await world.totals(user), { spending: 70, income: 72 });
  assert.ok(seen.every((row) => row.account_id === wallet));
});

test("an entry of an unknown shop takes the name of it from the bank", async () => {
  const { user, item, own } = people["unclear shop"];
  const row = await world.row(item);
  assert.deepEqual([row.id, row.merchant], [own, item.name]);
  assert.ok(!("merchant_auto_resolution_blocked" in row.user_overrides));
  assert.deepEqual(await world.totals(user), { spending: 33, income: 0 });
});

test("a stored history with every kind of debt: each expense counts once, and nothing else does", async () => {
  assert.deepEqual(people.totals.debts, { spending: 5195, income: 2603 }, "before: what was bought with money or a card, and nothing else");
  assert.deepEqual(await world.totals(people.debts.user), EVERY_TOTAL);
  assert.deepEqual(people.totals["old debts"], people.totals.debts);
  assert.deepEqual(await world.totals(people["old debts"].user), EVERY_TOTAL, "also when its bank was disconnected before");
});

test("what was decided again stays so when the lender is disconnected later", async () => {
  const { bank, user, lender } = people["two banks"];
  // Nothing on the account of a loan counted before.
  assert.deepEqual([people.totals["two banks"], await world.totals(user)], [{ spending: 0, income: 0 }, { spending: 160, income: 0 }]);
  await lender.disconnect();
  await bank.sync([payment("checking", 7, { label: "FOOD_AND_DRINK_COFFEE", date: daysAgo(1) })]);
  assert.deepEqual(await world.totals(user), { spending: 167, income: 0 });
});

test("a shared payment keeps its split", async () => {
  const { user, item, group, friend } = people.shared;
  assert.equal((await world.row(item)).split_group_id, group);
  assert.deepEqual(await world.shares(group), { [user]: 3000, [friend]: 3000 });
});

test("whoever cannot be repaired keeps what they had, and is named", async () => {
  const { user, item, own } = people.broken;
  assert.deepEqual(await all(user), [...copy.values()].filter((row) => row.user_id === user).sort((a, b) => (a.id < b.id ? -1 : 1)));
  // PGlite reports every transaction it undoes with a warning of its own.
  const warnings = said.filter((line) => line.startsWith("WARNING: Bank payments"));
  assert.equal(warnings.length, 1, warnings.join("\n"));
  assert.match(warnings[0], new RegExp(`of user ${user} stay as they were: payment (${(await world.row(item)).id}|${own}) `));
  // Once the reason is gone, the same call repairs them too.
  await world.db.exec("drop trigger zz_odd on public.expenses; drop function public.odd();");
  const [{ report }] = await rows(world.db, "select public.repair_bank_payments_v1($1) as report", [user]);
  assert.equal(report.matched, 1);
  assert.deepEqual(await world.totals(user), { spending: 9, income: 0 });
});

test("no other field of any row changed", async () => {
  // Marks of the decision, and what an entry takes over with a bank payment.
  const decided = new Set([
    "analytics_class", "analytics_direction", "analytics_spending_multiplier", "analytics_counts_toward_income", "analytics_is_final",
    "classification_source", "classification_version", "classification_review_state", "classification_review_reason",
    "classification_reviewed_at", "classification_reviewed_by", "updated_at", "sync_revision", "import_semantic_key",
  ]);
  // The tests above changed some of them, and the entries of "books" took payments in.
  const others = new Set(["bill", "broken", "books", "payees", "two banks", "unclear shop", "connected again", "three in a row",
    "two links at once", "left out for an entry"].map((name) => people[name].user));
  // What the user answered is checked above.
  const shown = ({ user_overrides: { analytics_class, classification_source, classification_review_state, ...changes }, ...row }) =>
    ({ ...row, user_overrides: changes });
  let compared = 0;
  for (const old of [...copy.values()].filter((row) => !others.has(row.user_id)).map(shown)) {
    const row = shown(await world.byId(old.id));
    // The bank's words are back in their columns when only its copy had them, and
    // one that was open is called pending.
    const isBack = (key) => (/^provider_(pfc_\w+|transaction_code)$/.test(key) && old[key] === null)
      || (key === "provider_pending" && !old.analytics_is_final);
    const changed = Object.keys(old).filter((key) =>
      !decided.has(key) && !isBack(key) && JSON.stringify(row[key]) !== JSON.stringify(old[key]));
    // Two went the other way than the bank's category said, and lose that.
    assert.deepEqual(changed.sort(), row.type === old.type ? [] : ["category", "provider_fields", "type"], old.raw_text);
    compared += 1;
  }
  assert.ok(compared > 45);
});

test("the totals before and after are printed", async () => {
  const lines = said.filter((line) => line.startsWith("NOTICE"));
  const users = Object.keys(people).filter((name) => !["totals", "broken"].includes(name)).map((name) => people[name].user);
  assert.ok(lines.includes(`NOTICE: Users: ${users.length} done, 1 left as they were`), lines.join("\n"));
  const before = { spending: 0, income: 0, payments: 0 };
  for (const row of copy.values()) {
    if (!users.includes(row.user_id) || row.deleted_at || row.is_recurring) continue;
    if (row.provider) before.payments += 1;
    before.spending += Number(row.amount_cents) * row.analytics_spending_multiplier;
    if (row.analytics_counts_toward_income) before.income += Number(row.amount_cents);
  }
  const line = lines.find((text) => text.startsWith("NOTICE: CAD"));
  assert.ok(line.startsWith(`NOTICE: CAD in hundredths: spending ${before.spending} before, `), line);
  assert.ok(line.includes(`; income ${before.income} before, `), line);
  assert.ok(lines.includes(
    `NOTICE: Bank payments: ${before.payments} before, ${before.payments} after; 50 one with an entry of the user, 2 with another direction`,
  ), lines.join("\n"));
});

test("a second run and the next sync change nothing", async () => {
  const users = ["kinds", "payees", "answers", "books", "gone", "old debts", "connected again", "three in a row", "then for a Space",
    "two links at once", "left out for an entry"].map((name) => people[name].user);
  const before = await Promise.all(users.map(all));
  for (const user of users) await world.db.query("select public.repair_bank_payments_v1($1)", [user]);
  assert.deepEqual(await Promise.all(users.map(all)), before);
  for (const { bank } of [people.kinds, people.payees, people.answers]) {
    const reply = await bank.sync();
    assert.equal(reply.status, "succeeded");
  }
  assert.deepEqual(await Promise.all(users.map(all)), before);
  // The same payments again, for example after a new sign-in with the bank.
  const totals = await world.totals(people.kinds.user);
  await people.kinds.bank.sync(people.kinds.items);
  assert.deepEqual(await world.totals(people.kinds.user), totals);
  assert.equal((await all(people.kinds.user)).length, KINDS.length);
});

test("what the repair left apart is asked about, and a sync settles the last days by the wallet the user chose", async () => {
  const { bank, user, moved, kept, other } = people.books;
  const { pairs } = await world.ask(user, "get_bank_payment_questions_v1");
  assert.deepEqual(pairs.map((pair) => [pair.entry.expense_id, pair.payment.expense_id]), [[kept, (await world.row(moved)).id]]);
  await bank.sync();
  const row = await world.row(moved);
  assert.deepEqual([row.id, row.account_id], [kept, other]);
  assert.deepEqual(await world.totals(user), { spending: 135 + 7 + 30 + 40, income: 0 });
});

test("a repair that is stopped keeps what is done, and one that takes too long says who is left", async () => {
  const usersWith = async (what) =>
    (await rows(world.db, `select distinct user_id from public.expenses where ${what} order by user_id`)).map((row) => row.user_id);
  const decided = "bank_account_id is not null and deleted_at is null and classification_version = 3";
  const users = await usersWith(decided);
  const slow = users[Math.floor(users.length / 2)];
  await world.db.exec(`
    create table public.waiting as select id from public.expenses where ${decided};
    alter table public.expenses disable trigger user;
    update public.expenses set classification_version = 2 where id in (select id from public.waiting);
    alter table public.expenses enable trigger user;
    create function public.stop() returns trigger language plpgsql as $$
      begin raise exception 'canceling statement' using errcode = 'query_canceled'; end $$;
    create trigger zz_stop before update on public.expenses for each row when (new.user_id = '${slow}') execute function public.stop();`);
  const undone = () => usersWith("id in (select id from public.waiting) and classification_version = 2");
  assert.deepEqual(await undone(), users);

  await assert.rejects(run(REPAIR), /canceling statement/);
  assert.deepEqual(await undone(), users.filter((user) => user[0] >= slow[0]), "the operator stopped it");

  said.length = 0;
  await run(REPAIR, (sql) => sql.replaceAll("'10min'", "'1ms'"));
  // The limit does not hold twice in one statement, so the rest of that part
  // waits too. The next part has a limit of its own.
  const everybody = await usersWith("provider is not null");
  const left = everybody.filter((user) => user[0] === slow[0] && user >= slow);
  assert.deepEqual(await undone(), users.filter((user) => left.includes(user)));
  assert.ok(said.includes(`WARNING: Time ran out at the bank payments of user ${slow}`), said.join("\n"));
  assert.ok(said.includes(`NOTICE: Users: ${everybody.length - left.length} done, ${left.length} left as they were`), said.join("\n"));
  const calls = left.map((user) => `select public.repair_bank_payments_v1('${user}');`);
  assert.ok(said.includes(["WARNING: For the others run:", ...calls].join("\n")), said.join("\n"));

  await world.db.exec("drop trigger zz_stop on public.expenses; drop function public.stop();");
  for (const call of calls) await world.db.exec(call);
  assert.deepEqual(await undone(), []);
  await world.db.exec("drop table public.waiting");
});
