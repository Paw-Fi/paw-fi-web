// A user with a full 2026 for the Year in Review tests: Personal with a wallet,
// a salary, rent that was never confirmed, two Pockets and a lasting change; a
// shared Space with one other person; a private Space with its own income.
import { asUser, createSpace, createUser, newId } from "./full-schema-postgres.mjs";

export const YEAR = 2026;
/** The morning after the year ended. */
export const NOW = "2027-01-01T09:00:00Z";
export const GROCERIES = [372, 351, 438, 365, 382, 376, 389, 455, 384, 378, 341, 396];
export const EATING_OUT = [168, 182, 175, 191, 179, 262, 281, 296, 258, 271, 264, 289];
export const SALARY = 3450;
export const RENT = 1200;

export const day = (month, date) =>
  `${YEAR}-${String(month + 1).padStart(2, "0")}-${String(date).padStart(2, "0")}`;
export const cents = (amount) => Math.round(amount * 100);

export async function rpc(db, name, args = {}) {
  const names = Object.keys(args);
  const list = names.map((arg, i) => `${arg} => $${i + 1}`).join(", ");
  const { rows } = await db.query(`select public.${name}(${list}) as result`, Object.values(args));
  return rows[0].result;
}

export const facts = (db, user, now = NOW) =>
  rpc(db, "year_review_facts_v1", { p_user_id: user, p_year: YEAR, p_now: now });

export async function addEntry(db, user, {
  id = newId(), space = null, date, amount, currency = "EUR", category = "shopping",
  title = "Corner shop", type = "expense", privacy = "full", account = null,
}) {
  await db.query(
    `insert into public.expenses(id, user_id, household_id, date, amount_cents, currency, category, raw_text,
        merchant, type, privacy_scope, account_id)
      values ($1, $2, $3, $4, $5, $6, $7, $8, $8, $9::public.transaction_type, $10::public.privacy_scope, $11)`,
    [id, user, space, date, cents(amount), currency, category, title, type, privacy, account],
  );
  return id;
}

export async function addWallet(db, user, { space = null, currency = "EUR" } = {}) {
  const id = newId();
  await db.query(
    `insert into public.accounts(id, user_id, household_id, name, icon, color, currency, opening_balance_cents)
      values ($1, $2, $3, 'Everyday', 'wallet', '#7BC96F', $4, 100000)`,
    [id, user, space, currency],
  );
  return id;
}

/** `rates`: units of each currency for one US dollar. */
export const addRates = (db, rates, on = "2026-12-30") => db.query(
  "insert into public.currency_rate_daily(base_currency, rate_date, rates, source) values ('USD', $1, $2, 'test')",
  [on, JSON.stringify({ USD: 1, ...rates })],
);

/** Money that came in, and the user says it is a refund. */
export const makeRefund = (db, expense) => db.query(
  `update public.expenses set type = 'income', classification_source = 'user_override', analytics_class = 'refund_or_reversal'
    where id = $1`, [expense]);

/** `payer` paid; `parts` is what everyone owes, in whole units. */
export async function split(db, space, expense, payer, parts, currency = "EUR") {
  const group = newId();
  const total = Object.values(parts).reduce((a, b) => a + cents(b), 0);
  await db.query("select set_config('moneko.settlement_split_write_expense_id', $1, false)", [expense]);
  await db.query(
    `insert into public.expense_split_groups(id, household_id, expense_id, payer_user_id, split_type, currency, total_amount_cents)
      values ($1, $2, $3, $4, 'amount', $5, $6)`,
    [group, space, expense, payer, currency, total],
  );
  for (const [user, amount] of Object.entries(parts)) {
    await db.query(
      `insert into public.expense_split_lines(split_group_id, user_id, amount_cents, is_settled, settled_at)
        values ($1, $2, $3, false, null)`,
      [group, user, cents(amount)],
    );
  }
  await db.query("update public.expenses set split_group_id = $1 where id = $2", [group, expense]);
  await db.query(
    `insert into public.household_settlement_finalized_split_groups(split_group_id) values ($1)
      on conflict do nothing`,
    [group],
  );
  await db.query("select set_config('moneko.settlement_split_write_expense_id', '', false)");
  return group;
}

export async function addSeries(db, user, {
  id = newId(), space = null, title = "Rent", category = "rent", amount = RENT, from = day(0, 1),
  frequency = "monthly", type = "expense", currency = "EUR", account = null, end = null,
}) {
  await db.query(
    `insert into public.expenses(id, user_id, household_id, date, amount_cents, currency, category, raw_text, merchant,
        type, is_recurring, recurrence_rule, account_id)
      values ($1, $2, $3, $4, $5, $6, $7, $8, $8, $9::public.transaction_type, true, $10, $11)`,
    [id, user, space, from, cents(amount), currency, category, title, type,
      JSON.stringify({ frequency, interval: 1, anchor_date: from, ...(end ? { end_date: end } : {}) }), account],
  );
  return id;
}

export const asService = async (db, work) => {
  await db.query("select set_config('request.jwt.claim.role', 'service_role', false)");
  try {
    return await work();
  } finally {
    await db.query("select set_config('request.jwt.claim.role', '', false)");
  }
};

/** Confirms the way the apps do: through the function the Edge Function calls. */
export const confirm = (db, user, series, date, amount = RENT) => asService(db, () =>
  rpc(db, "confirm_recurring_occurrence_v1", {
    p_actor_user_id: user, p_recurring_id: series, p_scheduled_occurrence_date: date, p_paid_date: date,
    p_amount_cents: cents(amount), p_account_id: null, p_merchant: "Rent", p_description: "Rent",
  }));

/** Pockets of one month, saved the way the apps save them. */
export async function savePockets(db, user, month, pockets, { space = null, currency = "EUR", total } = {}) {
  const [{ result }] = await asUser(
    db, user,
    "select public.save_pockets_month_v1($1, $6, $7, $2, $3, coalesce((select revision from public.pocket_month_revisions where scope_kind = $6 and scope_id = coalesce($7::uuid, $1::uuid) and currency = $3 and period_month = $2), 0), $4, $5) as result",
    [user, month, currency, newId(), JSON.stringify({
      totalBudgetCents: cents(total ?? pockets.reduce((a, p) => a + p.limit, 0)),
      pockets: pockets.map((p) => ({
        ...(p.id ? { id: p.id } : {}), name: p.name, budgetAmountCents: cents(p.limit),
        categories: p.categories, rolloverGroupId: p.lineage, rolloverEnabled: p.rollover ?? false,
      })),
    }), space ? "household" : "personal", space],
  );
  return result;
}

export async function addPerson(db, name, { createdAt = "2025-03-02T10:00:00Z", language = "en", currency = "EUR", timezone = "UTC" } = {}) {
  const id = await createUser(db);
  await db.query("update public.users set full_name = $2, created_at = $3 where id = $1", [id, name, createdAt]);
  await db.query("update auth.users set email_confirmed_at = $2 where id = $1", [id, createdAt]);
  const { rowCount, affectedRows } = await db.query(
    `update public.user_contacts set preferred_currency = $2, preferred_language = $3, preferred_timezone = $4 where user_id = $1`,
    [id, currency, language, timezone],
  );
  if (!(rowCount ?? affectedRows)) {
    await db.query(
      `insert into public.user_contacts(user_id, preferred_currency, preferred_language, preferred_timezone)
        values ($1, $2, $3, $4)`,
      [id, currency, language, timezone],
    );
  }
  return id;
}

/** Just enough for a report: €600, most of it for groceries. */
export async function addALittle(db, user) {
  for (let month = 0; month < 6; month += 1) {
    await addEntry(db, user, { date: day(month, 5), amount: 60, category: "groceries" });
    await addEntry(db, user, { date: day(month, 20), amount: 40, category: "clothing" });
  }
}

/** Everything described at the top. Returns the ids. */
export async function fullYear(db, { isRentConfirmed = false } = {}) {
  const robin = await addPerson(db, "Robin");
  const alex = await addPerson(db, "Alex");

  const groceries = newId();
  const eatingOut = newId();
  for (let month = 0; month < 12; month += 1) {
    await addEntry(db, robin, { date: day(month, 25), amount: SALARY, category: "salary", title: "Employer", type: "income" });
    // Spread over the month, so that no gap is longer than ten days.
    for (const [part, date] of [[0.5, 3], [0.3, 13], [0.2, 23]]) {
      await addEntry(db, robin, { date: day(month, date), amount: GROCERIES[month] * part, category: "groceries", title: "Market" });
    }
    await addEntry(db, robin, { date: day(month, 8), amount: EATING_OUT[month] * 0.75, category: "dining out", title: "Trattoria" });
    await addEntry(db, robin, { date: day(month, 18), amount: EATING_OUT[month] * 0.25, category: "coffee & snacks", title: "Café" });
    await addEntry(db, robin, { date: day(month, 28), amount: 700, category: "shopping", title: "Department store" });
    await savePockets(db, robin, day(month, 1), [
      { name: "Groceries", limit: 400, categories: ["groceries"], lineage: groceries },
      { name: "Eating out", limit: 200, categories: ["dining out", "coffee & snacks"], lineage: eatingOut },
    ]);
  }
  await addEntry(db, robin, { date: day(7, 11), amount: 1120, category: "hotels", title: "Seaside hotel" });
  await addEntry(db, robin, { date: day(8, 16), amount: 529, category: "electronics & tech", title: "Laptop store" });

  const wallet = await addWallet(db, robin);
  const rent = await addSeries(db, robin, { account: wallet });
  for (let month = 0; month < 12; month += 1) {
    if (isRentConfirmed || month > 6) await confirm(db, robin, rent, day(month, 1));
  }

  const home = await createSpace(db, robin, [alex], "Home");
  for (let month = 0; month < 12; month += 1) {
    const mine = await addEntry(db, robin, { space: home, date: day(month, 6), amount: 120, category: "utilities", title: "Energy" });
    await split(db, home, mine, robin, { [robin]: 60, [alex]: 60 });
    const theirs = await addEntry(db, alex, { space: home, date: day(month, 20), amount: 80, category: "household", title: "Drugstore" });
    await split(db, home, theirs, alex, { [robin]: 40, [alex]: 40 });
  }

  const freelance = newId();
  await db.query(
    "insert into public.households(id, name, owner_id, currency, is_portfolio) values ($1, 'Freelance', $2, 'EUR', true)",
    [freelance, robin],
  );
  // After Home, also where a test has stopped the clock. Places are in this order.
  await db.query("update public.household_members set joined_at = joined_at + interval '30 seconds' where household_id = $1", [freelance]);
  for (const [month, income, cost] of [[5, 700, 420], [6, 950, 90], [7, 500, 90], [8, 1100, 180], [9, 1250, 190], [10, 900, 90], [11, 1000, 180]]) {
    await addEntry(db, robin, { space: freelance, date: day(month, 12), amount: income, category: "freelance income", title: "Client", type: "income" });
    await addEntry(db, robin, { space: freelance, date: day(month, 14), amount: cost, category: "software tools", title: "Software" });
  }
  return { robin, alex, home, freelance, rent, wallet, pockets: { groceries, eatingOut } };
}
