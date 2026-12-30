// Banks on the shipped schema. The real Edge Functions run against it; only
// Plaid, the model and the error reports are stand-ins. A payment goes the way
// it goes for a user: Plaid's answer, plaid-sync-transactions, then
// apply_plaid_sync_batch_v2 with every trigger.
import assert from "node:assert/strict";
import {
  internalHeaders,
  loadE2EHandler,
  runOnPostgres,
  session,
} from "./e2e-harness.mjs";
import {
  asUser,
  createUser,
  fullSchema,
  grantPlus,
  newId,
} from "./full-schema-postgres.mjs";

export const rows = async (db, sql, params = []) =>
  (await db.query(sql, params)).rows;

/** Kinds of accounts, as Plaid names them. */
const KINDS = {
  checking: ["depository", "checking"],
  savings: ["depository", "savings"],
  card: ["credit", "credit card"],
  mortgage: ["loan", "mortgage"],
  line: ["loan", "line of credit"],
  student: ["loan", "student"],
  // A credit line on the home, by the name Plaid gives it.
  heloc: ["loan", "home equity"],
  payLater: ["loan", "buy now pay later"],
  payPalCredit: ["credit", "paypal"],
  personalLoan: ["loan", "consumer"],
  // How a small bank lists a car or a home.
  someLoan: ["loan", "loan"],
};

/** A day before today, or after it with a negative number. */
export const daysAgo = (days) =>
  new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);

let count = 0;
/**
 * A transaction as Plaid sends it. Money that leaves the account is positive.
 * `label` is Plaid's detailed category, `sides` the kinds of the other side.
 */
export function payment(
  account,
  amount,
  {
    label = null,
    confidence = "HIGH",
    sides = [],
    name = `Payment ${(count += 1)}`,
    code = null,
    date = daysAgo(10),
    ...fields
  } = {},
) {
  return {
    transaction_id: `txn-${newId()}`,
    account,
    amount,
    date,
    name,
    pending: false,
    transaction_code: code,
    personal_finance_category: label && {
      primary: PRIMARY.find((value) => label.startsWith(value)),
      detailed: label,
      confidence_level: confidence,
      version: "v2",
    },
    counterparties: sides.map((type) => ({ type, name })),
    ...fields,
  };
}

// Longest first where one is the start of another.
const PRIMARY = [
  "INCOME",
  "TRANSFER_IN",
  "TRANSFER_OUT",
  "LOAN_PAYMENTS",
  "LOAN_DISBURSEMENTS",
  "BANK_FEES",
  "ENTERTAINMENT",
  "FOOD_AND_DRINK",
  "GENERAL_MERCHANDISE",
  "HOME_IMPROVEMENT",
  "MEDICAL",
  "PERSONAL_CARE",
  "GENERAL_SERVICES",
  "GOVERNMENT_AND_NON_PROFIT",
  "TRANSPORTATION",
  "TRAVEL",
  "RENT_AND_UTILITIES",
  "OTHER",
];

/**
 * A month of a household with every kind of debt, most of it at the same bank.
 * [what it is, account, amount, what the bank says, what it is in the books]:
 * 1 for an expense, -1 for one that comes back, "income", or 0 for money that is
 * only moved, borrowed or paid back.
 */
export const EVERY_KIND_OF_DEBT = [
  // A card: what is bought, its fees and its interest count. Paying it does not.
  ["groceries by card", "card", 120, { label: "FOOD_AND_DRINK_GROCERIES", sides: ["merchant"] }, 1],
  ["the yearly fee of the card", "card", 95, { label: "BANK_FEES_OTHER_BANK_FEES" }, 1],
  ["interest on the card", "card", 23.4, { label: "BANK_FEES_INTEREST_CHARGE" }, 1],
  ["a late fee", "card", 35, { label: "BANK_FEES_LATE_FEES" }, 1],
  ["the late fee given back", "card", -35, { label: "BANK_FEES_LATE_FEES" }, -1],
  ["the card is paid", "checking", 300, { label: "LOAN_PAYMENTS_CREDIT_CARD_PAYMENT", sides: ["financial_institution"] }, 0],
  ["the card receives it", "card", -300, { label: "LOAN_PAYMENTS_CREDIT_CARD_PAYMENT" }, 0],
  // Its debt moves to another card, and cash from the card to the account.
  ["another card pays the card off", "otherCard", 800, { label: "TRANSFER_OUT_ACCOUNT_TRANSFER" }, 0],
  ["the card is paid off", "card", -800, { label: "LOAN_PAYMENTS_CREDIT_CARD_PAYMENT", date: daysAgo(8) }, 0],
  ["what moving it costs", "otherCard", 24, { label: "BANK_FEES_OTHER_BANK_FEES" }, 1],
  ["cash taken from the card", "card", 400, { label: "TRANSFER_OUT_ACCOUNT_TRANSFER" }, 0],
  ["the cash arrives", "checking", -400, { label: "LOAN_DISBURSEMENTS_CASH_ADVANCES" }, 0],
  ["what the cash costs", "card", 12, { label: "BANK_FEES_CASH_ADVANCE" }, 1],
  // A credit line pays for a roof. The roof counts, and so does the interest.
  ["money from the credit line", "heloc", 5000, { label: "TRANSFER_OUT_ACCOUNT_TRANSFER" }, 0],
  ["it arrives", "checking", -5000, { label: "LOAN_DISBURSEMENTS_OTHER_DISBURSEMENT" }, 0],
  ["the roof", "checking", 5000, { label: "HOME_IMPROVEMENT_REPAIR_AND_MAINTENANCE", sides: ["merchant"] }, 1],
  ["interest on the credit line", "heloc", 41.1, { label: "BANK_FEES_INTEREST_CHARGE" }, 1],
  ["the credit line is paid back", "checking", 250, { label: "LOAN_PAYMENTS_MORTGAGE_PAYMENT" }, 0],
  ["the credit line receives it", "heloc", -250, {}, 0],
  // The home. Its bank lists what is in a payment, and what it does with it.
  ["the mortgage is paid", "checking", 1800, { label: "LOAN_PAYMENTS_MORTGAGE_PAYMENT" }, 1],
  ["principal in it", "mortgage", -700, { label: "LOAN_PAYMENTS_MORTGAGE_PAYMENT" }, 0],
  ["interest in it", "mortgage", -950, { label: "BANK_FEES_INTEREST_CHARGE" }, 0],
  ["property tax in it", "mortgage", -150, {}, 0],
  ["interest of the month", "mortgage", 950, { label: "BANK_FEES_INTEREST_CHARGE" }, 0],
  ["property tax paid from it", "mortgage", 1100, { label: "GOVERNMENT_AND_NON_PROFIT_TAX_PAYMENT" }, 0],
  // A car, at a bank that only calls it a loan.
  ["the car is paid", "checking", 389, { label: "LOAN_PAYMENTS_CAR_PAYMENT" }, 1],
  ["the car loan receives it", "someLoan", -389, {}, 0],
  ["interest on the car", "someLoan", 61, { label: "BANK_FEES_INTEREST_CHARGE" }, 0],
  ["an unnamed charge on the car loan", "someLoan", 15, {}, 0],
  // Borrowed, and spent on something that counts already.
  ["a loan is paid out", "personalLoan", 3000, {}, 0],
  ["borrowed money arrives", "checking", -3000, { label: "LOAN_DISBURSEMENTS_PERSONAL" }, 0],
  ["the loan is paid back", "checking", 210, { label: "LOAN_PAYMENTS_PERSONAL_LOAN_PAYMENT" }, 0],
  ["the loan receives it", "personalLoan", -210, { date: daysAgo(9) }, 0],
  ["interest on the loan", "personalLoan", 33, { label: "BANK_FEES_INTEREST_CHARGE" }, 1],
  // Paid later: at a connected account the purchase is there, else only its parts.
  ["shoes, paid later", "payLater", 160, { label: "GENERAL_MERCHANDISE_CLOTHING_AND_ACCESSORIES", sides: ["merchant"] }, 1],
  ["a part of the shoes", "checking", 40, { label: "LOAN_PAYMENTS_BNPL" }, 0],
  ["it arrives for the shoes", "payLater", -40, { label: "LOAN_PAYMENTS_BNPL" }, 0],
  ["a part of a lamp", "checking", 55, { label: "LOAN_PAYMENTS_BNPL" }, 1],
  ["a book with PayPal Credit", "payPalCredit", 75, { label: "GENERAL_MERCHANDISE_BOOKSTORES_AND_NEWSSTANDS", sides: ["merchant"] }, 1],
  ["PayPal Credit is paid", "checking", 75, { label: "LOAN_PAYMENTS_BNPL" }, 0],
  ["PayPal Credit receives it", "payPalCredit", -75, { label: "LOAN_PAYMENTS_BNPL" }, 0],
  // At another bank
  ["studies", "checking", 240, { label: "LOAN_PAYMENTS_STUDENT_LOAN_PAYMENT" }, 1],
  // Fees, savings and wages
  ["the fee of the account", "checking", 5, { label: "BANK_FEES_OTHER_BANK_FEES" }, 1],
  ["money put aside", "checking", 500, { label: "TRANSFER_OUT_SAVINGS" }, 0],
  ["it arrives in savings", "savings", -500, { label: "TRANSFER_IN_SAVINGS" }, 0],
  ["interest earned", "savings", -3, { label: "INCOME_INTEREST_EARNED" }, "income"],
  ["wages", "checking", -2600, { label: "INCOME_SALARY", sides: ["income_source"] }, "income"],
];
/** What its books should say: 18 expenses, one of them given back. */
export const EVERY_TOTAL = { spending: 8072.5, income: 2603 };
/** Its bank. */
export const everyKindOfDebt = async (world) => {
  const bank = await world.connect({
    accounts: ["checking", "savings", "card", "heloc", "mortgage", "someLoan", "personalLoan", "payLater", "payPalCredit"],
  });
  bank.share("otherCard", { kind: "card" });
  return bank;
};

/** The names of a function's array parameters: supabase-js sends JSON arrays. */
async function withArrays(db, known, request) {
  if (request.kind !== "rpc") return request;
  if (!known.has(request.name)) {
    const found = await rows(
      db,
      `select parameter.name
       from pg_proc p
       cross join lateral unnest(p.proargnames[1:p.pronargs], p.proargtypes::oid[]) parameter(name, type)
       join pg_type t on t.oid = parameter.type
       where p.pronamespace = 'public'::regnamespace and p.proname = $1 and t.typcategory = 'A'`,
      [request.name],
    );
    known.set(
      request.name,
      found.map(({ name }) => name),
    );
  }
  const args = { ...request.args };
  for (const name of known.get(request.name)) {
    if (Array.isArray(args[name])) {
      args[name] = `{${args[name].map((item) => JSON.stringify(String(item))).join(",")}}`;
    }
  }
  return { ...request, args };
}

/** The schema (up to `until`), and banks to connect on it. */
export async function bankWorld(t, { until } = {}) {
  const db = await fullSchema(t, { until });
  const items = new Map(); // What Plaid knows, by access token.
  const arrays = new Map();
  const loaded = new Map();
  const world = { db, reports: [], model: () => [], fails: null };

  const plaid = async (url, { body }) => {
    const { pathname } = new URL(url);
    const { access_token, cursor } = JSON.parse(body);
    const item = items.get(access_token);
    if (item.failure) {
      return Response.json(
        {
          error_type: "ITEM_ERROR",
          error_code: item.failure,
          error_message: item.failure,
        },
        { status: 400 },
      );
    }
    if (pathname === "/transactions/sync") {
      item.cursor += 1;
      return Response.json({
        ...item.news,
        // Without a cursor the bank starts from the beginning.
        ...(!cursor && { added: [...item.history.values()], modified: [] }),
        next_cursor: `cursor-${item.cursor}`,
        has_more: false,
        transactions_update_status: item.status,
      });
    }
    if (pathname === "/transactions/recurring/get") {
      return Response.json({ inflow_streams: [], outflow_streams: [] });
    }
    if (pathname === "/item/remove") return Response.json({ request_id: "r" });
    assert.equal(pathname, "/accounts/get", "Plaid is asked for something else");
    return Response.json({ accounts: item.accounts, item: {} });
  };

  /** Calls an Edge Function, as `user` or, without one, as another function. */
  world.call = async (name, body, user) => {
    if (!loaded.has(name)) {
      loaded.set(
        name,
        await loadE2EHandler(`${name}/index.ts`, db, {
          main: true, // save-transactions-batch only answers as the entry module.
          script: async (request) =>
            (await world.fails?.(request)) ??
            runOnPostgres(db, await withArrays(db, arrays, request)),
          sessions: new Proxy({}, { get: (_, token) => token }),
          model: (...call) => world.model(...call),
          env: {
            PLAID_CLIENT_ID: "id",
            PLAID_SECRET: "secret",
            PLAID_ENV: "sandbox",
          },
          globals: { fetch: plaid },
          stubs: {
            "shared/edge-error-alert.ts": {
              reportEdgeFunctionError: async ({ code, severity, context }) =>
                world.reports.push({ code, severity, ...context?.problems }),
              withEdgeErrorReporting: (_name, handler) => handler,
            },
            "shared/report-vertex-ai-failure.ts": {
              reportVertexAiFailure: async ({ code }) =>
                world.reports.push({ code }),
            },
            "shared/token-encryption.ts": {
              decryptSecret: async (token) => token,
            },
          },
        }),
      );
    }
    return loaded
      .get(name)
      .send(body, user ? session(user) : internalHeaders);
  };

  /** A connected bank. `accounts` are names of KINDS, or name: [type, subtype]. */
  world.connect = async ({
    user,
    household = null,
    currency = "CAD",
    accounts = ["checking", "savings", "card"],
  } = {}) => {
    const id = newId();
    const owner = user ?? (await createUser(db));
    if (!user) await grantPlus(db, owner);
    await db.query(
      `insert into public.bank_connections(id, user_id, household_id, provider, plaid_item_id, provider_item_id,
         access_token_encrypted, status, item_status, item_health_state)
       values ($1, $2, $3, 'plaid', $4, $4, $5, 'active', 'active', 'healthy')`,
      [id, owner, household, `item-${id}`, id],
    );
    const item = {
      cursor: 0,
      status: "HISTORICAL_UPDATE_COMPLETE",
      accounts: [],
      news: { added: [], modified: [], removed: [] },
      history: new Map(),
    };
    items.set(id, item);
    const bank = { id, user: owner, household, currency, item };

    /** Lets the bank list one more account. */
    bank.share = (name, { kind = name, ...fields } = {}) => {
      const [type, subtype] = KINDS[kind];
      item.accounts.push({
        account_id: `${name}-${id}`,
        name,
        mask: "1234",
        type,
        subtype,
        balances: {
          current: 100,
          available: 100,
          limit: null,
          iso_currency_code: currency,
        },
        ...fields,
      });
    };
    accounts.forEach((name) => bank.share(name));

    const sent = ({ account, ...transaction }) => ({
      iso_currency_code: currency,
      ...transaction,
      account_id: `${account}-${id}`,
    });
    /**
     * One sync in which the bank has `added`, and what else changed. `unheard`
     * is what it only says when it is asked for everything. `fails` is the error
     * the sync is expected to end with.
     */
    bank.sync = async (added = [], { modified = [], removed = [], unheard = [], fails } = {}) => {
      item.news = {
        added: added.map(sent),
        modified: modified.map(sent),
        removed: removed.map((transaction) => ({
          transaction_id: transaction.transaction_id,
          account_id: `${transaction.account}-${id}`,
        })),
      };
      for (const transaction of [...item.news.added, ...item.news.modified, ...unheard.map(sent)]) {
        item.history.set(transaction.transaction_id, transaction);
      }
      for (const { transaction_id } of item.news.removed) item.history.delete(transaction_id);
      world.reports.length = 0;
      const reply = await world.call("plaid-sync-transactions", {
        connectionId: id,
      });
      item.news = { added: [], modified: [], removed: [] };
      assert.equal(reply.status, 200, JSON.stringify(reply.body));
      const [summary] = reply.body.connections;
      assert.equal(summary.errorCode ?? summary.error, fails, JSON.stringify(summary));
      return summary;
    };
    /** The user chooses again which accounts the bank shares. */
    bank.choose = async (...names) => {
      const nonce = newId();
      await db.query(
        "update public.bank_connections set relink_state = 'new_accounts_available' where id = $1", [id]);
      await db.query(
        `insert into public.plaid_link_update_sessions
           (user_id, connection_id, nonce, mode, expires_at, target_household_id)
         values ($1, $2, $3, 'update', now() + interval '1 hour', $4)`,
        [owner, id, nonce, household],
      );
      const reply = await world.call("plaid-item-control", {
        action: "update_mode_complete",
        connectionId: id,
        targetHouseholdId: household,
        mode: "update",
        updateCompletionNonce: nonce,
        selectedAccounts: names.map((name) => ({ id: `${name}-${id}` })),
      }, owner);
      assert.equal(reply.status, 200, JSON.stringify(reply.body));
    };
    /** The user disconnects the bank. */
    bank.disconnect = async () => {
      const reply = await world.call(
        "plaid-item-control", { action: "remove_item", connectionId: id }, owner);
      assert.equal(reply.status, 200, JSON.stringify(reply.body));
    };
    /** Payments that could not be stored yet, by id, with the reason. */
    bank.waiting = async () =>
      Object.fromEntries(
        (await rows(db,
          `select provider_transaction_id as id, failure_code as code from public.bank_transaction_raw
           where bank_connection_id = $1 and failed_at is not null`,
          [id],
        )).map((row) => [row.id, row.code]),
      );
    /** The bank account in the database. */
    bank.account = async (name) =>
      (
        await rows(
          db,
          "select * from public.bank_accounts where bank_connection_id = $1 and provider_account_id = $2",
          [id, `${name}-${id}`],
        )
      )[0];
    /** The wallet of a bank account. */
    bank.wallet = async (name) =>
      (
        await rows(
          db,
          "select * from public.accounts where linked_bank_account_id = $1",
          [(await bank.account(name)).id],
        )
      )[0];
    return bank;
  };

  /** The row that holds a payment of the bank. */
  world.row = async (transaction) =>
    (
      await rows(
        db,
        "select * from public.expenses where provider_transaction_id = $1",
        [transaction.transaction_id],
      )
    )[0];
  world.byId = async (id) =>
    (await rows(db, "select * from public.expenses where id = $1", [id]))[0];

  /** What the user records themselves, in whatever way. */
  world.record = async (user, amount, fields = {}) => {
    const row = {
      id: newId(),
      user_id: user,
      amount_cents: Math.round(Math.abs(amount) * 100),
      type: amount < 0 ? "income" : "expense",
      currency: "CAD",
      date: daysAgo(10),
      category: "groceries",
      ...fields,
    };
    const columns = Object.keys(row);
    await db.query(
      `insert into public.expenses(${columns.join(", ")}) values (${columns.map((_, place) => `$${place + 1}`).join(", ")})`,
      Object.values(row),
    );
    return row.id;
  };

  /** A wallet the user keeps by hand. */
  world.openWallet = async (user, { name = "Cash book", household = null, currency = "CAD" } = {}) => {
    const id = newId();
    await db.query(
      `insert into public.accounts(id, user_id, household_id, name, icon, color, currency)
       values ($1, $2, $3, $4, 'cash', '#6B7280', $5)`,
      [id, user, household, name, currency],
    );
    return id;
  };

  /** Splits a payment of `payer` in a Space, as the apps' saves do. `shares` is [[user, cents]]. */
  world.split = async (expense, payer, space, shares, type = "amount") => {
    const row = await world.byId(expense);
    const group = newId();
    await db.query(
      "select public.households_commit_expense_split_write_v3($1, $2, $3, $4, $1, $5, $6, $7, null, $8, $9, null)",
      [
        payer, expense, group, space, type, row.currency, row.amount_cents,
        JSON.stringify(shares.map(([user, cents]) => ({ user_id: user, amount_cents: cents }))),
        JSON.stringify({
          household_id: row.household_id,
          currency: row.currency,
          amount_cents: row.amount_cents,
          split_group_id: row.split_group_id,
          account_id: row.account_id,
        }),
      ],
    );
    return group;
  };
  /** Each member's part of a split, by user. */
  world.shares = async (group) =>
    Object.fromEntries(
      (await rows(db,
        "select user_id, amount_cents::integer as cents from public.expense_split_lines where split_group_id = $1",
        [group],
      )).map(({ user_id, cents }) => [user_id, cents]),
    );

  /** A function of the database, called by the signed-in user. */
  world.ask = async (user, name, ...args) =>
    (
      await asUser(
        db,
        user,
        `select public.${name}(${args.map((_, place) => `$${place + 1}`).join(", ")}) as answer`,
        args,
      )
    )[0].answer;

  /** What every total is made of: live rows, by currency. */
  world.totals = async (user) => {
    const [total] = await rows(
      db,
      `select coalesce(sum(amount_cents * analytics_spending_multiplier), 0)::integer as spending,
         coalesce(sum(amount_cents) filter (where analytics_counts_toward_income), 0)::integer as income
       from public.expenses
       where user_id = $1 and deleted_at is null and is_recurring is not true`,
      [user],
    );
    return { spending: total.spending / 100, income: total.income / 100 };
  };
  return world;
}

/** What a payment is, how it counts, and whether it is worth a question. */
export const decision = (row) => [
  row.analytics_class,
  row.analytics_counts_toward_income
    ? "income"
    : (["refund", "nothing", "spending"][row.analytics_spending_multiplier + 1]),
  row.classification_review_state,
];
