// Several Pocket months in one request: the same answers as one by one, and
// "you have it already" only while the month is exactly the same.
import assert from "node:assert/strict";
import { test } from "node:test";
import { asUser, fullSchema, newId } from "./full-schema-postgres.mjs";
import { MONTHS, pocketWorld, readMonth } from "./pocket-month-world.mjs";

const call = async (db, user, months, as = user) => (await asUser(db, as,
  "select public.read_pocket_months_v1($1, $2) reply", [user, JSON.stringify(months)]))[0].reply;
/** Like the apps: what a slow computer left for later is asked for again. */
const together = async (db, user, months, as = user) => {
  const replies = await call(db, user, months, as);
  const later = replies.flatMap((reply, index) => (reply.later ? [index] : []));
  if (later.length === 0) return replies;
  assert.ok(later.length < months.length, "every call reads at least one month");
  const rest = await together(db, user, later.map((index) => months[index]), as);
  for (const [position, index] of later.entries()) replies[index] = rest[position];
  return replies;
};
const ask = ({ scope, household }, month, currency, more = {}) =>
  ({ scope, household_id: household, budget_month: month, currency, ...more });

test("the months are the ones a single read returns, in the order asked", async (t) => {
  const db = await fullSchema(t);
  const { scopes, ana } = await pocketWorld(db);
  for (const user of new Set(scopes.map((place) => place.user))) {
    const places = scopes.filter((place) => place.user === user);
    const asked = MONTHS.flatMap((month) => ["USD", "EUR"].flatMap((currency) => places.toReversed().map((place) => ({ place, month, currency }))));
    for (let from = 0; from < asked.length; from += 24) {
      const part = asked.slice(from, from + 24);
      const replies = await together(db, user, part.map(({ place, month, currency }) => ask(place, month, currency)));
      assert.equal(replies.length, part.length);
      for (const [index, { place, month, currency }] of part.entries()) {
        const { actual_expenses, ...single } = await readMonth(db, place, month, currency);
        assert.ok(Array.isArray(actual_expenses));
        assert.deepEqual(replies[index].month, single, `${place.scope} ${month} ${currency}`);
        assert.match(replies[index].tag, /^[0-9a-f]{32}$/);
      }
    }
  }
  const [other] = await together(db, ana, [ask({ scope: "personal", household: null }, "2026-12-01", "GBP", { allow_currency_fallback: true })]);
  const { actual_expenses, ...single } = await readMonth(db, scopes[0], "2026-12-01", "GBP", { fallback: true });
  assert.deepEqual(other.month, single, "with the fallback to another currency");
});

test("a known month comes back only when something in it has changed", async (t) => {
  const db = await fullSchema(t);
  const { ana, ben, home, expenses } = await pocketWorld(db);
  const mine = { scope: "personal", household: null };
  const ours = { scope: "household", household: home };
  // Two Pockets of December that carry over, and one entry of each month.
  const plan = async (user, household) => {
    const lineage = newId();
    for (const month of ["2026-11-01", "2026-12-01"]) {
      const budget = (await db.query(`insert into public.budgets(user_id, household_id, period_month, currency, total_budget_cents)
        values ($1, $2, $3, 'CHF', 10000) returning id`, [user, household, month])).rows[0].id;
      const pocket = (await db.query(`insert into public.budget_envelopes(budget_id, user_id, household_id, name, currency, budget_amount_cents, rollover_group_id, rollover_enabled)
        values ($1, $2, $3, 'Food', 'CHF', 5000, $4, true) returning id`, [budget, user, household, lineage])).rows[0].id;
      await db.query("insert into public.envelope_category_links(envelope_id, category) values ($1, 'food')", [pocket]);
    }
    return lineage;
  };
  const myLineage = await plan(ana, null);
  const ourLineage = await plan(ana, home);
  const entry = async (user, household, date, more = {}) => (await db.query(
    `insert into public.expenses(user_id, household_id, date, amount_cents, currency, category, privacy_scope)
     values ($1, $2, $3, 700, 'CHF', 'food', $4) returning id`, [user, household, date, more.privacy ?? "full"])).rows[0].id;
  const [mineOld, mineNew, theirs] = [await entry(ana, null, "2026-11-05"), await entry(ana, null, "2026-12-05"), await entry(ben, home, "2026-12-06")];

  const asked = [ask(mine, "2026-11-01", "CHF"), ask(mine, "2026-12-01", "CHF"), ask(ours, "2026-11-01", "CHF"), ask(ours, "2026-12-01", "CHF")];
  const names = ["my November", "my December", "our November", "our December"];
  let known = (await together(db, ana, asked)).map(({ tag }) => tag);
  /** Which of the four months come back after a change. */
  const changed = async () => {
    const replies = await together(db, ana, asked.map((month, index) => ({ ...month, known: known[index] })));
    const news = names.filter((_, index) => {
      if (!replies[index].month) assert.equal(replies[index].tag, known[index]);
      else assert.notEqual(replies[index].tag, known[index]);
      return replies[index].month;
    });
    known = replies.map(({ tag }) => tag);
    return news;
  };
  assert.deepEqual(await changed(), [], "nothing changed");
  const change = async (what, months, sql, params = []) => {
    await db.query(sql, params);
    assert.deepEqual(await changed(), months, what);
    assert.deepEqual(await changed(), [], `${what}: known afterwards`);
  };

  await change("an entry's amount", ["my December"], "update public.expenses set amount_cents = 900 where id = $1", [mineNew]);
  await change("an entry of last month: its Pocket carries over", ["my November", "my December"], "update public.expenses set amount_cents = 800 where id = $1", [mineOld]);
  await change("an entry deleted", ["my December"], "update public.expenses set deleted_at = now() where id = $1", [mineNew]);
  await change("another member's entry", ["our December"], "update public.expenses set amount_cents = 1200 where id = $1", [theirs]);
  await change("another member shares only the amount", ["our December"], "update public.expenses set privacy_scope = 'balances_only' where id = $1", [theirs]);
  await change("another member makes it private", ["our December"], "update public.expenses set privacy_scope = 'private' where id = $1", [theirs]);
  await change("a private change of another member stays private", [], "update public.expenses set amount_cents = 1300 where id = $1", [theirs]);
  await change("the category moves", ["my November", "my December"], "update public.expenses set category = 'travel' where id = $1", [mineOld]);
  await change("a Pocket's name", ["our December"], `update public.budget_envelopes e set name = 'Essen' from public.budgets b
    where b.id = e.budget_id and b.period_month = '2026-12-01' and e.rollover_group_id = $1`, [ourLineage]);
  await change("a Pocket's picture", ["my December"], `update public.budget_envelopes e set logo_url = 'https://example.test/storage/v1/object/public/public/' || e.user_id || '/pocket-logos/a.png'
    from public.budgets b where b.id = e.budget_id and b.period_month = '2026-12-01' and e.rollover_group_id = $1`, [myLineage]);
  await change("a Pocket's amount", ["our November", "our December"], `insert into public.envelope_allocations(envelope_id, period_month, amount_cents)
    select e.id, '2026-11-01', 6000 from public.budget_envelopes e join public.budgets b on b.id = e.budget_id
    where b.period_month = '2026-11-01' and e.rollover_group_id = $1`, [ourLineage]);
  await change("a Pocket's category", ["my December"], `insert into public.envelope_category_links(envelope_id, category)
    select e.id, 'coffee' from public.budget_envelopes e join public.budgets b on b.id = e.budget_id
    where b.period_month = '2026-12-01' and e.rollover_group_id = $1`, [myLineage]);
  await change("the month's budget", ["my December"], "update public.budgets set total_budget_cents = 12000 where user_id = $1 and household_id is null and currency = 'CHF' and period_month = '2026-12-01'", [ana]);
  await change("the category moves back", ["my November", "my December"], "update public.expenses set category = 'food' where id = $1", [mineOld]);
  await change("an entry with a Pocket of its own choice", ["my November", "my December"], `insert into public.pocket_transaction_policies(expense_id, owner_user_id, last_mutation_id)
    values ($1, $2, 'test')`, [mineOld, ana]);
  await change("the Pocket it was added to", ["my November", "my December"], `insert into public.pocket_transaction_assignments(expense_id, pocket_id, owner_user_id, state, last_mutation_id)
    values ($1, $2, $3, 'include', 'test')`, [mineOld, myLineage, ana]);
  await change("the first day of the financial month", names, "update public.user_contacts set financial_month_start_day = 6 where user_id = $1", [ana]);
  await change("an entry in another currency", [], "update public.expenses set amount_cents = amount_cents + 100 where id = $1",
    [expenses.find((row) => row.user_id === ana && !row.household_id && row.currency === "EUR" && !row.is_recurring && !row.deleted_at).id]);
  await db.query("delete from public.household_members where household_id = $1 and user_id = $2", [home, ben]);
  const [left] = await together(db, ben, [ask(ours, "2026-12-01", "CHF", { known: known[3] })]);
  assert.equal(left.error.code, "42501", "a former member gets an error, not 'you have it already'");
});

test("one month that fails doesn't take the others with it", async (t) => {
  const db = await fullSchema(t);
  const { ana, cleo, home } = await pocketWorld(db, { entries: 20 });
  const mine = { scope: "personal", household: null };
  const [first, foreign, badDate, last] = await together(db, cleo, [
    ask(mine, "2026-12-01", "EUR"), ask({ scope: "household", household: home }, "2026-12-01", "EUR"), ask(mine, "soon", "EUR"), ask(mine, "2026-11-01", "EUR"),
  ]);
  assert.ok(first.month && last.month);
  assert.deepEqual(foreign, { error: { code: "42501", message: "Unauthorized household pockets access" } });
  assert.equal(badDate.error.code, "22007");
  const [notMine] = await together(db, ana, [ask(mine, "2026-12-01", "EUR")], cleo);
  assert.equal(notMine.error.code, "42501");
  for (const months of [[], Array.from({ length: 25 }, () => ask(mine, "2026-12-01", "EUR")), { scope: "personal" }]) {
    await assert.rejects(together(db, ana, months), { code: "22023" });
  }
  assert.equal((await db.query("select has_function_privilege('anon', 'public.read_pocket_months_v1(uuid, jsonb)', 'execute') as ok")).rows[0].ok, false);
});

test("a slow month leaves the rest for the next call", async (t) => {
  const db = await fullSchema(t);
  const { ana } = await pocketWorld(db, { entries: 20 });
  await db.exec(`create or replace function public.get_pockets_month_v4(p_user_id uuid, p_scope text, p_budget_month date, p_household_id uuid default null,
      p_currency text default null, p_include_projected_recurring boolean default true, p_allow_currency_fallback boolean default false)
    returns jsonb language plpgsql set search_path = '' as $$
    begin
      if p_budget_month = '2026-11-01' then perform pg_sleep(2.1); end if;
      return jsonb_build_object('budget_month', p_budget_month);
    end $$`);
  const mine = { scope: "personal", household: null };
  const replies = await call(db, ana, ["2026-12-01", "2026-11-01", "2026-10-01", "2026-09-01"].map((month) => ask(mine, month, "EUR")));
  assert.deepEqual(replies.map((reply) => reply.month?.budget_month ?? reply), ["2026-12-01", "2026-11-01", { later: true }, { later: true }]);
});
