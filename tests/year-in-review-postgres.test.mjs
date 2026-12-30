// The Year in Review on the whole shipped schema, in-process: the figures next
// to the app's own, who may see what, the one-tap actions with Undo and the
// yearly run. The real functions run; only the mail provider is a stand-in.
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildReport } from "../supabase/functions/shared/year-review/build.ts";
import { figuresOf, pocketsOf } from "../supabase/functions/shared/year-review/places.ts";
import { hybridSupabase, runOnPostgres } from "./e2e-harness.mjs";
import { asUser, createSpace, fullSchema, newId } from "./full-schema-postgres.mjs";
import { loadModule, SUPABASE_JS } from "./verify-harness.mjs";
import {
  addALittle, addEntry, addPerson, addRates, addSeries, addWallet, asService, cents, confirm, day, EATING_OUT, facts, fullYear, GROCERIES,
  makeRefund, NOW, rpc, savePockets, split,
} from "./year-in-review-fixture.mjs";

const YEAR = 2026;
const INTERNAL = "internal-key";
const sumBy = (rows, pick) => rows.reduce((total, row) => total + pick(row), 0);
const kinds = (report) => report.scenes.map((scene) => scene.kind);
/** The first of this kind. In a short story a Space can have the same one again. */
const sceneOf = (report, kind, place) =>
  report.scenes.find((scene) => scene.kind === kind && (!place || scene.place === place));
/** What the whole year cost, as the story says it. */
const totalOf = (report) => sceneOf(report, "everything").total;
const control = (db, sql) => db.query(`update public.year_review_control set ${sql} where year = ${YEAR}`);

/** The database, the three functions and what the mail provider received. */
async function world(t, sessions = {}, { url = "http://local", appUrl = "https://site.example" } = {}) {
  const db = await fullSchema(t);
  // The morning after the year ended. The database reads the same clock.
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(NOW) });
  const w = { db, mails: [], reports: [], answers: [] };
  const supabase = hybridSupabase(db, {
    sessions,
    script: async (request) => {
      await w.meanwhile?.(request);
      return runOnPostgres(db, withArrays(request));
    },
  });
  const network = async (input, options = {}) => {
    const { href, hostname } = new URL(input);
    // One function calls the other.
    if (href === `${url}/functions/v1/year-review-worker`) {
      const { body } = await w.worker(JSON.parse(options.body), { internal: options.headers["X-Moneko-Internal-Key"] });
      return Response.json(body);
    }
    assert.equal(hostname, "api.resend.com", `Unexpected request to ${href}`);
    const answer = w.answers.shift() ?? 200;
    if (answer === "none") throw new Error("socket hang up");
    if (answer !== 200) return Response.json({ message: `refused for ${JSON.parse(options.body).to}` }, { status: answer });
    w.mails.push({ ...JSON.parse(options.body), key: options.headers["Idempotency-Key"] });
    return Response.json({ id: `mail-${w.mails.length}` });
  };
  const load = async (name) => {
    const { handler } = await loadModule(`${name}/index.ts`, {
      env: {
        SUPABASE_URL: url, SUPABASE_SECRET_KEYS: JSON.stringify({ default: "sb_secret_test" }),
        INTERNAL_SERVICE_SECRET: INTERNAL, RESEND_API_KEY: "test", APP_URL: appUrl,
      },
      globals: { fetch: network, setTimeout: (run) => void setImmediate(run) },
      stubs: {
        [SUPABASE_JS]: supabase,
        "shared/edge-error-alert.ts": { reportEdgeFunctionError: async ({ code }) => w.reports.push(code) },
      },
      main: true,
    });
    return async (body, { token, internal, method = "POST", query = "" } = {}) => {
      const response = await handler(new Request(`http://local/functions/v1/${name}${query}`, {
        method,
        headers: {
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(internal ? { "X-Moneko-Internal-Key": internal } : {}),
        },
        ...(method === "GET" ? {} : { body: JSON.stringify(body) }),
      }));
      const text = await response.text();
      return { status: response.status, headers: response.headers, body: text ? JSON.parse(text) : null };
    };
  };
  [w.review, w.worker, w.unsubscribe] = await Promise.all(
    ["year-review", "year-review-worker", "year-review-unsubscribe"].map(load),
  );
  return w;
}

/** The harness sends every list as JSON; the API makes a text[] of this one. */
const withArrays = (request) => request.args?.p_categories
  ? { ...request, args: { ...request.args, p_categories: `{${request.args.p_categories.map((c) => JSON.stringify(c)).join(",")}}` } }
  : request;

/** Without switching the year on for everyone. */
const letIn = (db, ...users) =>
  db.query("update public.year_review_control set test_user_ids = $1 where year = $2", [users, YEAR]);

test("the figures equal the app's own summary and pair balance", async (t) => {
  const db = await fullSchema(t);
  const { robin, alex, home, freelance } = await fullYear(db, { isRentConfirmed: true });
  await db.query(
    `insert into public.household_settlement_events(household_id, actor_user_id, payer_user_id, participant_user_id, currency, amount_cents, created_at)
      values ($1, $3, $2, $3, 'EUR', 10000, '2026-07-02')`,
    [home, robin, alex],
  );
  const summaryOf = async (user, space) => (await asUser(db, user,
    "select public.get_user_transactions_summary_v2($1, $2, null, null, null, null, false, null, 'all', null, '2026-01-01', '2026-12-31') as s",
    [user, space]))[0].s;

  // Names the user gave are shown as they are, and only those of this year.
  await db.query("insert into public.user_transaction_categories(user_id, name) values ($1, 'Software tools'), ($1, 'Unused')", [robin]);
  const figures = await facts(db, robin);
  const report = buildReport(figures);
  assert.deepEqual(report.ownCategories, ["software tools"]);
  // Personal first, then the largest, like the scenes of the Spaces.
  const [, ...spaces] = sceneOf(report, "everything").places;
  assert.deepEqual(spaces.map((part) => [part.place, part.cents]), [[freelance, cents(1240)], [home, cents(1200)]]);

  const { data } = figures;
  for (const space of [null, freelance]) {
    const summary = await summaryOf(robin, space);
    const months = data.months.filter((month) => month.place === space);
    assert.equal(sumBy(months, (m) => m.own), summary.expense_total_cents);
    assert.equal(sumBy(months, (m) => m.income), summary.income_total_cents);
  }
  for (const user of [robin, alex]) {
    const whole = (await facts(db, user)).data.months.filter((month) => month.place === home);
    assert.equal(sumBy(whole, (m) => m.whole), (await summaryOf(user, home)).expense_total_cents);
  }
  const [balance] = await asUser(db, robin,
    "select net_cents from public.households_get_pairwise_settlement_balances_v2($1, 'EUR')", [home]);
  const [pair] = data.pairs;
  // The app counts what the user owes; the report what comes back.
  assert.equal(pair.for_other - pair.for_you - pair.other_paid_back + pair.you_paid_back, -Number(balance.net_cents));
});

test("refunds, transfers with a fee, planned payments and deleted entries count as in the app", async (t) => {
  const db = await fullSchema(t);
  const user = await addPerson(db, "Kim");
  await addEntry(db, user, { date: "2026-03-02", amount: 100, category: "clothing" });
  await makeRefund(db, await addEntry(db, user, { date: "2026-03-09", amount: 30, category: "clothing" }));
  const [wallet, savings] = [await addWallet(db, user), await addWallet(db, user)];
  await rpc(db, "mutate_wallet_transfer_v2", { p_actor_user_id: user, p_operation: "create", p_payload: JSON.stringify({
    fromAccountId: wallet, toAccountId: savings, amountCents: 50000, currency: "EUR", toAmountCents: 50000, toCurrency: "EUR",
    exchangeRate: "1", feeAmountCents: 250, date: "2026-04-07", clientRecordId: newId(), transferContractVersion: 2,
  }) });
  const gone = await addEntry(db, user, { date: "2026-03-10", amount: 999, category: "clothing" });
  await db.query("update public.expenses set deleted_at = now() where id = $1", [gone]);
  const series = await addSeries(db, user, { title: "Gym", category: "fitness & gym", amount: 40, from: "2026-01-05" });
  await confirm(db, user, series, "2026-01-05", 40);

  const { data } = await facts(db, user);
  const [{ s }] = await asUser(db, user,
    "select public.get_user_transactions_summary_v2($1, null, null, null, null, null, false, null, 'all', null, '2026-01-01', '2026-12-31') as s", [user]);
  assert.equal(sumBy(data.months, (m) => m.own), s.expense_total_cents);
  const spent = (month) => data.months.find((m) => m.month === month).own;
  assert.equal(spent(0), cents(40), "only the confirmed payment counts");
  assert.equal(spent(2), cents(70), "the refund is taken off, the deleted entry is gone");
  assert.equal(spent(3), 250, "of a transfer only its fee was spent");
  assert.equal(sumBy(data.months, (m) => m.income), 0, "neither is income");
  assert.deepEqual(data.open.map((o) => [o.title, o.cents, o.dates.length]), [["Gym", cents(40), 11]]);
});

test("a large bill every month does not hide what was bought once", async (t) => {
  const db = await fullSchema(t);
  const { robin } = await fullYear(db, { isRentConfirmed: true });
  // Twelve times 700 at the department store is more than the laptop once.
  const names = (report) => sceneOf(report, "normal_month").oneOffs.map((o) => [o.title, o.month, o.cents]);
  const hotel = ["Seaside hotel", 7, cents(1120)];
  const laptop = ["Laptop store", 8, cents(529)];
  assert.deepEqual(names(buildReport(await facts(db, robin))), [hotel, laptop]);

  // Bought from there the year before: they know the place, so it is no exception.
  await addEntry(db, robin, { date: "2025-11-20", amount: 80, category: "electronics & tech", title: "LAPTOP STORE" });
  assert.deepEqual(names(buildReport(await facts(db, robin))), [hotel]);
});

test("what others keep private never leaves the database, and their balances-only rows have no details", async (t) => {
  const db = await fullSchema(t);
  const { robin, alex, home } = await fullYear(db);
  await addEntry(db, alex, { space: home, date: "2026-05-05", amount: 543.21, category: "gifts", title: "Surprise", privacy: "private" });
  const doctor = await addEntry(db, alex, { space: home, date: "2026-05-06", amount: 317.65, category: "medical", title: "Doctor", privacy: "balances_only" });
  await split(db, home, doctor, alex, { [robin]: 30, [alex]: 287.65 });

  const answer = await facts(db, robin);
  const text = JSON.stringify(answer);
  for (const secret of ["Surprise", "gifts", "Doctor", "medical", "54321", "31765", "28765"]) {
    assert(!text.includes(secret), `${secret} is in the figures`);
  }
  const hidden = answer.data.categories.filter((c) => c.place === home && c.category === "uncategorized");
  assert.deepEqual(hidden.map((c) => [c.month, c.own, c.whole]), [[4, cents(30), 0]], "the own part still counts");
  assert.equal(answer.places.find((place) => place.id === home).whole_is_known, false);
  // Whoever recorded it sees all of it.
  assert((await facts(db, alex)).data.categories.some((c) => c.category === "medical"));
});

test("a Space someone left is not in their report, and it changes the report of the others", async (t) => {
  const db = await fullSchema(t);
  const owner = await addPerson(db, "Owner");
  const [robin, zoe] = [await addPerson(db, "Robin"), await addPerson(db, "Zoe")];
  const flat = await createSpace(db, owner, [robin, zoe], "Flat");
  const paid = await addEntry(db, zoe, { space: flat, date: day(1, 9), amount: 60, category: "groceries" });
  await split(db, flat, paid, zoe, { [robin]: 20, [zoe]: 20, [owner]: 20 });
  const keyOf = () => rpc(db, "year_review_places_key_v1", { p_user_id: robin, p_year: YEAR });
  const before = await keyOf();
  await db.query("delete from public.household_members where household_id = $1 and user_id = $2", [flat, zoe]);

  assert.notEqual(await keyOf(), before);
  const { places, data } = await facts(db, zoe);
  assert.deepEqual(places, []);
  assert.deepEqual(data.months, []);
});

test("a Space from after the year is not in the report, unless something of the year is in it", async (t) => {
  const db = await fullSchema(t);
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(NOW) });
  const { robin, alex, home, freelance } = await fullYear(db);
  const later = await createSpace(db, alex, [robin], "New flat");
  const spaces = async () => [...new Set(buildReport(await facts(db, robin)).scenes.map((scene) => scene.place))]
    .filter((place) => place && place !== "personal");
  assert.deepEqual(await spaces(), [freelance, home]);

  // Written down later, but bought in the year. One entry is enough for a scene.
  await addEntry(db, robin, { space: later, date: "2026-12-20", amount: 60, category: "furniture", title: "Lamp" });
  assert.deepEqual(await spaces(), [freelance, home, later]);
});

test("amounts in another currency are converted once; without a rate nothing is claimed for the year", async (t) => {
  const db = await fullSchema(t);
  const { robin, alex, home } = await fullYear(db, { isRentConfirmed: true });
  const before = buildReport(await facts(db, robin));
  await addEntry(db, robin, { date: "2026-08-03", amount: 200, currency: "USD", category: "hotels", title: "New York" });
  const inDollars = await addEntry(db, robin, { space: home, date: "2026-08-04", amount: 50, currency: "USD", category: "hotels", title: "Boston" });
  await split(db, home, inDollars, robin, { [robin]: 25, [alex]: 25 }, "USD");

  const without = buildReport(await facts(db, robin));
  for (const kind of ["normal_month", "cash_flow", "change", "top_category", "everything"]) {
    assert.equal(sceneOf(without, kind, "personal"), undefined, `${kind} would leave out what was spent in dollars`);
  }
  const cost = sceneOf(without, "space_cost", home);
  assert.deepEqual([sceneOf(without, "everything"), cost.share, cost.whole], [undefined, cents(1200), cents(2400)]);
  const placeOf = (report) => report.places.find((place) => place.id === home);
  assert.deepEqual(placeOf(without).withoutRate, ["USD"], "the Space is told, and what is not in it");

  // Not split, so the balance is still exact. What everyone spent is not known.
  const unsplit = await facts(db, robin);
  unsplit.data.pairs = unsplit.data.pairs.filter((pair) => pair.currency === "EUR");
  const { open: owed, share, whole } = sceneOf(buildReport(unsplit), "shared_balance", home);
  assert.deepEqual([owed, share, whole], [cents(240), null, null]);
  // All of this year in dollars, and something from before in euros.
  unsplit.data.months.filter((month) => month.place === home).forEach((month) => { month.currency = "USD"; });
  Object.assign(unsplit.data.pairs[0], { opening: 5000, for_other: 0, for_you: 0 });
  const { currency: told, balance } = placeOf(buildReport(unsplit));
  assert.deepEqual([told, balance], ["USD", null], "never euros as dollars");

  await addRates(db, { EUR: 0.8 });
  const report = buildReport(await facts(db, robin));
  assert.deepEqual([totalOf(report) - totalOf(before), sceneOf(report, "everything").isAbout], [cents(160 + 20), true]);
  assert.equal(sceneOf(report, "cash_flow").isAbout, true);
  const { isAbout, currency, open } = sceneOf(report, "space_cost", home);
  assert.deepEqual([isAbout, currency, open], [true, "EUR", null], "two currencies are not one balance");
});

test("a month nobody recorded, or with a planned payment open, does not count as within a limit", async (t) => {
  const db = await fullSchema(t);
  const user = await addPerson(db, "Kim");
  const [food, sport] = [newId(), newId()];
  for (let month = 0; month < 12; month += 1) {
    await savePockets(db, user, day(month, 1), [
      { name: "Groceries", limit: 400, categories: ["groceries"], lineage: food },
      { name: "Sport", limit: 90, categories: ["fitness & gym"], lineage: sport },
    ]);
  }
  // Kim writes everything down for seven months, and then nothing any more.
  for (let month = 0; month < 7; month += 1) {
    for (const date of [2, 9, 16, 23, 28]) {
      await addEntry(db, user, { date: day(month, date), amount: 50 + month * 3, category: "groceries", title: "Market" });
    }
    await addEntry(db, user, { date: day(month, 12), amount: 20 + month, category: "fitness & gym", title: "Climbing" });
  }
  // Nobody confirmed the gym. In March the limit was passed without it.
  await addSeries(db, user, { title: "Gym", category: "fitness & gym", amount: 45, from: "2026-01-05", end: "2026-04-30" });
  await addEntry(db, user, { date: day(2, 13), amount: 100, category: "fitness & gym", title: "Shoes" });

  const year = await facts(db, user);
  const { pocket, months, kept } = sceneOf(buildReport(year), "plan_held");
  assert.deepEqual([pocket.name, months.map((m) => m.month), kept], ["Groceries", [0, 1, 2, 3, 4, 5, 6], 7]);
  const figures = figuresOf(year);
  const judged = pocketsOf(figures, figures.personal).find((p) => p.name === "Sport").months;
  assert.deepEqual(judged.map((m) => [m.month, m.spent <= m.available]), [[2, false], [4, true], [5, true], [6, true]]);
});

test("\"since\" only stands for months in a row until the end of the year", async (t) => {
  const db = await fullSchema(t);
  const { robin } = await fullYear(db, { isRentConfirmed: true });
  const figures = await facts(db, robin);
  const over = (edit) => {
    const changed = structuredClone(figures);
    edit(changed.data.pockets.find((pocket) => pocket.name === "Eating out").months);
    const { since, over: months } = sceneOf(buildReport(changed), "revisit_pocket");
    return [since, months];
  };
  assert.deepEqual(over(() => {}), [5, [5, 6, 7, 8, 9, 10, 11]]);
  assert.deepEqual(over((months) => { months[7].is_known = false; }), [8, [8, 9, 10, 11]], "a month without a figure ends the row");
  assert.deepEqual(over((months) => { months[11].is_known = false; }), [null, [5, 6, 7, 8, 9, 10]], "nothing is known about the end");
});

test("the claims stay within what the figures show", async (t) => {
  const db = await fullSchema(t);
  const { robin } = await fullYear(db, { isRentConfirmed: true });
  const figures = await facts(db, robin);
  const reportOf = (edit) => {
    const changed = structuredClone(figures);
    edit(changed.data);
    return buildReport(changed);
  };

  const normal = sceneOf(reportOf(() => {}), "normal_month");
  const without = normal.months.map((m) => m.spent - m.oneOff);
  assert(without.includes(normal.low) && without.includes(normal.high));
  assert(without.filter((cents) => cents >= normal.low && cents <= normal.high).length * 2 >= without.length);

  // Hardly any costs: nine of ten parts stayed, never all ten.
  const freelance = (data) => data.months.filter((month) => month.income && month.place);
  const kept = sceneOf(reportOf((data) => freelance(data).forEach((month) => { month.own = 100; })), "private_kept");
  assert.deepEqual([kept.keptOfTen, kept.costs], [9, 700]);
  const all = sceneOf(reportOf((data) => freelance(data).forEach((month) => { month.own = 0; })), "private_kept");
  assert.deepEqual([all.keptOfTen, all.costs], [10, 0], "all ten only without any costs");

  // One category is everything: ten coins of ten say nothing.
  const onlyRent = reportOf((data) => {
    data.categories = data.categories.filter((c) => c.place !== null || c.category === "rent" || c.category === "groceries");
    data.categories.forEach((c) => { if (c.category === "groceries") c.own = 10; });
    data.months.filter((month) => month.place === null).forEach((month) => { month.own = cents(1200) + 10; month.income = 0; });
    data.pockets = [];
  });
  assert.equal(sceneOf(onlyRent, "top_category", "personal"), undefined);

  // What is left over has a name when it is a single category.
  const partsOf = (...amounts) => sceneOf(reportOf((data) => {
    data.categories = amounts.map(([category, amount]) => ({ ...data.categories[0], place: null, month: 3, category, own: cents(amount), expenses: 5 }));
    data.months = data.months.filter((month) => month.place === null);
    data.months.forEach((month) => { month.income = 0; month.own = month.month === 3 ? cents(1000) : 0; });
    data.pockets = [];
  }), "top_category").categories.map((part) => part.category);
  assert.deepEqual(partsOf(["rent", 600], ["groceries", 250], ["books", 100], ["gifts", 50]), ["rent", "groceries", "books", "gifts"]);
  assert.deepEqual(
    partsOf(["rent", 600], ["groceries", 250], ["books", 90], ["gifts", 40], ["sports", 20]),
    ["rent", "groceries", "books", "everything else"],
  );
});

test("with several others there can be money to come and money to pay", async (t) => {
  const db = await fullSchema(t);
  const { robin, alex, home } = await fullYear(db, { isRentConfirmed: true });
  const bo = await addPerson(db, "Bo");
  await db.query("insert into public.household_members(household_id, user_id, role) values ($1, $2, 'member')", [home, bo]);
  const paid = await addEntry(db, bo, { space: home, date: "2026-10-02", amount: 500, category: "household", title: "Table" });
  await split(db, home, paid, bo, { [robin]: 250, [bo]: 250 });
  const report = buildReport(await facts(db, robin));
  const { balance } = report.places.find((place) => place.id === home);
  // Alex owes 60 and gets 40 in each of the twelve months.
  assert.deepEqual([balance.other, balance.toYou, balance.toPay], [null, cents(240), cents(250)]);
  assert.equal(balance.toYou - balance.toPay, balance.forOthers - balance.forYou);
  const cost = sceneOf(report, "space_cost", home);
  assert.deepEqual([cost.share, cost.whole, cost.people, cost.joinedOn], [cents(1200 + 250), cents(2400 + 500), null, null]);
  assert.equal(cost.open, null, "neither to come back nor to pay: both");
  // For Alex only one of the two is there.
  const theirs = buildReport(await facts(db, alex)).places.find((place) => place.id === home).balance;
  assert.deepEqual([theirs.toYou, theirs.toPay], [0, cents(240)]);
});

test("every Space is in the story: as a whole where nothing is split, and with more than one scene in a short story", async (t) => {
  const db = await fullSchema(t);
  const [mia, noa] = [await addPerson(db, "Mia"), await addPerson(db, "Noa")];
  // Mia only uses the Space the two share.
  const home = await createSpace(db, mia, [noa], "Home");
  for (let month = 0; month < 12; month += 1) {
    const rent = await addEntry(db, mia, { space: home, date: day(month, 2), amount: 900, category: "rent", title: "Landlord" });
    await split(db, home, rent, mia, { [mia]: 450, [noa]: 450 });
    const food = await addEntry(db, noa, { space: home, date: day(month, 12), amount: 300, category: "groceries", title: "Market" });
    await split(db, home, food, noa, { [mia]: 150, [noa]: 150 });
  }
  const storyOf = async () => buildReport(await facts(db, mia)).scenes;
  const short = await storyOf();
  assert.deepEqual(short.map((scene) => [scene.kind, scene.place]), [["top_category", home], ["shared_balance", home]]);
  const [where, balance] = short;
  assert.deepEqual([where.isWhole, where.isShare, where.total], [false, true, cents(12 * 600)], "Mia's part, not everyone's");
  assert.deepEqual([balance.share, balance.whole, balance.open, balance.owes], [cents(12 * 600), cents(12 * 1200), cents(12 * 300), "other"]);

  // Nothing is split here. Three times books, and that is all there is to say.
  const club = await createSpace(db, noa, [mia], "Book club");
  await db.query("update public.household_members set joined_at = '2026-01-05' where household_id = $1", [club]);
  for (const month of [6, 8, 10]) await addEntry(db, noa, { space: club, date: day(month, 9), amount: 42, category: "books", title: "Books" });
  const [cost] = (await storyOf()).filter((scene) => scene.place === club);
  assert.deepEqual([cost.kind, cost.share, cost.whole, cost.expenses], ["space_cost", null, cents(126), 3]);
  assert.equal(sceneOf({ scenes: await storyOf() }, "everything"), undefined, "one place with an own part is no sum");

  // A second one: now there is a sum, and it names what is not in it.
  await addEntry(db, mia, { date: day(3, 3), amount: 20, category: "gifts", title: "Flowers" });
  const total = sceneOf({ scenes: await storyOf() }, "everything");
  assert.deepEqual([total.total, total.places.map((part) => part.place), total.leftOut], [cents(12 * 600 + 20), ["personal", home], [club]]);
  // A planned payment nobody confirmed is missing in the Space and in the sum.
  await addSeries(db, mia, { space: home, title: "Energy", category: "utilities", amount: 95, from: day(0, 5) });
  const open = await storyOf();
  assert.equal(sceneOf({ scenes: open }, "missing_payments"), undefined, "not asked: it would create a debt");
  assert.deepEqual(sceneOf({ scenes: open }, "everything").missing.map((one) => [one.title, one.dates.length]), [["Energy", 12]]);
});

test("every Space that was used has a slide, whatever is recorded in it", async (t) => {
  const db = await fullSchema(t);
  const { robin, alex, home, freelance } = await fullYear(db, { isRentConfirmed: true });
  const [bo, cem] = [await addPerson(db, "Bo"), await addPerson(db, "Cem")];
  const before = await facts(db, robin);
  const [trip, flat, garden] = [
    await createSpace(db, alex, [robin, bo], "Trip"),
    await createSpace(db, bo, [robin], "Flat"),
    await createSpace(db, cem, [robin], "Garden"),
  ];
  // Only for the others.
  const tickets = await addEntry(db, robin, { space: trip, date: day(5, 3), amount: 600, category: "hotels", title: "Tickets" });
  await split(db, trip, tickets, robin, { [alex]: 300, [bo]: 300 });
  await addEntry(db, robin, { space: flat, date: day(4, 1), amount: 500, category: "rental income", title: "Tenant", type: "income" });
  await addSeries(db, robin, { space: garden, title: "Lease", amount: 50, from: day(0, 5) });

  const report = buildReport(await facts(db, robin));
  const costOf = (space) => {
    const { share, whole, open, people, missing } = sceneOf(report, "space_cost", space);
    const { income } = report.places.find((place) => place.id === space);
    return { share, whole, open, people, income, missing: missing.map((one) => [one.title, one.dates.length]) };
  };
  assert.deepEqual(costOf(trip), { share: 0, whole: cents(600), open: cents(600), people: null, income: 0, missing: [] });
  assert.deepEqual(costOf(flat), { share: 0, whole: 0, open: null, people: null, income: cents(500), missing: [] });
  assert.deepEqual(costOf(garden), { share: 0, whole: 0, open: null, people: null, income: 0, missing: [["Lease", 12]] });

  // More came back than was spent.
  const refunded = (space, each) => {
    const changed = structuredClone(before);
    changed.data.months.filter((month) => month.place === space).forEach(each);
    return buildReport(changed);
  };
  const studio = refunded(freelance, (month) => { month.own = month.whole = -1000; });
  const kept = sceneOf(studio, "private_kept", freelance);
  assert.deepEqual([kept.costs, kept.kept, kept.keptOfTen], [-7000, cents(6400) + 7000, 10]);
  assert.equal(totalOf(studio), totalOf(buildReport(before)) - cents(1240) - 7000, "it is taken off the total");
  assert.deepEqual(sceneOf(studio, "everything").places.at(-1), { place: freelance, cents: -7000, months: [5, 6, 7, 8, 9, 10, 11] });
  const alone = sceneOf(refunded(freelance, (month) => { month.income = 0; month.own = month.whole = -1000; }), "space_cost", freelance);
  assert.deepEqual([alone.share, alone.whole], [-7000, -7000]);
  const whole = refunded(home, (month) => { month.own = -10; month.whole = month.month ? 0 : 60; month.split = 0; });
  assert.deepEqual(whole.scenes.filter((scene) => scene.place === home).map((scene) => scene.whole), [60], "as a whole");

  // The question names the Space it is about, also once nothing else is there.
  const answered = structuredClone(before);
  for (const list of ["months", "categories"]) {
    answered.data[list] = answered.data[list].filter((row) => row.place !== freelance);
  }
  const hosting = { ...(await facts(db, robin)).data.open[0], place: freelance, can_confirm: true };
  answered.data.open = [hosting];
  answered.not_paid = { [hosting.id]: hosting.dates };
  const { places, scenes } = buildReport(answered);
  assert.equal(scenes.find((scene) => scene.kind === "missing_payments").place, freelance);
  assert(places.some((place) => place.id === freelance));

  // Nothing of it can be converted: that is not nothing.
  const foreign = refunded(home, (month) => { month.currency = month.month % 2 ? "USD" : "GBP"; });
  assert.equal(sceneOf(foreign, "everything"), undefined);
  assert.deepEqual(foreign.places.find((place) => place.id === home).withoutRate, ["GBP", "USD"]);
});

test("how a Pocket of a Space did is told in a long story as well", async (t) => {
  const db = await fullSchema(t);
  const { robin, alex, home } = await fullYear(db, { isRentConfirmed: true });
  const storyOf = async () => buildReport(await facts(db, robin)).scenes;
  const atHome = (scenes) => scenes.filter((scene) => scene.place === home).map((scene) => scene.kind);
  assert.deepEqual(atHome(await storyOf()), ["shared_balance"]);

  const lineage = newId();
  for (let month = 0; month < 12; month += 1) {
    await addEntry(db, alex, { space: home, date: day(month, 9), amount: GROCERIES[month] / 2, category: "groceries", title: "Market" });
    await savePockets(db, alex, day(month, 1), [{ name: "Food", limit: 200, categories: ["groceries"], lineage }], { space: home });
  }
  const scenes = await storyOf();
  assert.deepEqual([atHome(scenes), scenes.length], [["plan_held", "shared_balance"], 10]);
  // Alex paid, and Robin sees how the two of them did.
  const { pocket, kept, months } = sceneOf({ scenes }, "plan_held", home);
  assert.deepEqual([pocket.name, kept, months.length], ["Food", 10, 12]);

  // Alex shares one of them as a balance only. Its month would tell how much it was.
  await db.query("update public.expenses set privacy_scope = 'balances_only' where user_id = $1 and household_id = $2 and date = $3",
    [alex, home, day(3, 9)]);
  assert.deepEqual(atHome(await storyOf()), ["shared_balance"]);
});

test("a private Space tells what came in, also when that was not enough or all of it", async (t) => {
  const db = await fullSchema(t);
  const { robin, freelance } = await fullYear(db, { isRentConfirmed: true });
  const figures = await facts(db, robin);
  const sceneWith = (edit) => {
    const changed = structuredClone(figures);
    changed.data.months.filter((month) => month.place === freelance).forEach(edit);
    return buildReport(changed).scenes.find((scene) => scene.place === freelance);
  };
  assert.equal(sceneWith(() => {}).kind, "private_kept");
  const loss = sceneWith((month) => { month.own = month.whole = month.income + 1000; });
  assert.deepEqual([loss.kind, loss.alone.months.length, loss.share, loss.whole], ["space_cost", 7, cents(6400) + 7000, cents(6400) + 7000]);
  // Without any income the categories would say more, but a single one is no comparison.
  const spent = sceneWith((month) => { month.income = 0; });
  assert.deepEqual([spent.kind, spent.alone.largest.category], ["space_cost", "software tools"]);
});

test("a shared Space is the user's own only while nobody else has used it", async (t) => {
  const db = await fullSchema(t);
  const { robin, alex, home } = await fullYear(db, { isRentConfirmed: true });
  const sam = await addPerson(db, "Sam");
  const trip = await createSpace(db, sam, [], "Trip");
  for (let month = 0; month < 12; month += 1) {
    await addEntry(db, sam, { space: trip, date: day(month, 2), amount: 80, category: "hotels", title: "Hostel" });
  }
  const costOf = async (user, space) => {
    const scene = buildReport(await facts(db, user)).scenes.find((one) => one.place === space);
    return [scene.kind, scene.share, scene.whole, scene.isSplit, scene.people, scene.alone?.months.length];
  };
  assert.deepEqual(await costOf(sam, trip), ["space_cost", cents(12 * 80), cents(12 * 80), false, null, 12]);
  // Alex is gone, but half of it was theirs.
  await db.query("delete from public.household_members where household_id = $1 and user_id = $2", [home, alex]);
  assert.deepEqual(await costOf(robin, home), ["space_cost", cents(1200), cents(2400), true, null, undefined]);
});

test("a leap year has its 366 days", async (t) => {
  const db = await fullSchema(t);
  const user = await addPerson(db, "Kim");
  const days = Array.from({ length: 46 }, (_, i) => new Date(Date.UTC(2028, 0, 1 + i * 8)).toISOString().slice(0, 10));
  for (const date of [...days, "2028-02-29"]) await addEntry(db, user, { date, amount: GROCERIES[0] / 10, category: "groceries", title: "Market" });
  const figures = await rpc(db, "year_review_facts_v1", { p_user_id: user, p_year: 2028, p_now: "2029-01-01T09:00:00Z" });
  assert(figures.data.entry_days.includes(60), "29 February");
  const { months } = sceneOf(buildReport(figures), "normal_month");
  assert.deepEqual([months.length, sumBy(months, (m) => m.spent)], [12, 47 * cents(GROCERIES[0] / 10)]);
});

test("one tap confirms open payments without touching a wallet, once, and Undo takes them back", async (t) => {
  const sessions = {};
  const w = await world(t, sessions);
  const { db } = w;
  const { robin, alex, home, rent, wallet } = await fullYear(db);
  Object.assign(sessions, { robin, alex });
  await letIn(db, robin, alex);
  assert.equal((await db.query("select account_id from public.expenses where id = $1", [rent])).rows[0].account_id, wallet);
  const ask = async (body, token = "robin") => (await w.review({ year: YEAR, ...body }, { token }));

  const first = (await ask({ action: "read" })).body.data;
  assert.equal(first.state, "ready");
  const question = sceneOf(first.report, "missing_payments");
  assert.equal(question.series[0].dates.length, 7);
  assert.deepEqual(sceneOf(first.report, "everything").missing, question.series, "the total says what is not in it");
  assert(!kinds(first.report).includes("normal_month"), "no average while rent is missing");
  const wallets = JSON.stringify((await db.query("select * from public.accounts order by id")).rows);

  // One of them was not paid.
  const dates = question.series[0].dates;
  const answer = { action: "confirm_payments", paid: { [rent]: dates.slice(1) }, notPaid: { [rent]: dates.slice(0, 1) } };
  const done = (await ask(answer)).body.data;
  assert.deepEqual(sceneOf(done.report, "everything").missing, []);
  assert.equal(totalOf(done.report), totalOf(first.report) + 6 * cents(1200));
  assert(kinds(done.report).includes("normal_month"));
  const shown = sceneOf(done.report, "missing_payments");
  assert.deepEqual([shown.series, shown.notPaid].map((list) => list.map((s) => [s.title, s.dates])),
    [[["Rent", dates.slice(1)]], [["Rent", dates.slice(0, 1)]]], "the story still shows what was answered");
  assert.deepEqual(done.actions.map((a) => [a.kind, a.count]), [["confirm_payments", 6]]);

  const again = (await ask(answer)).body.data;
  assert.deepEqual(again.actions, done.actions, "a second tap or a retry adds nothing");
  const { rows: made } = await db.query(
    "select amount_cents::int as cents, account_id from public.expenses where parent_recurring_id = $1 and deleted_at is null", [rent]);
  assert.deepEqual([made.length, made.every((row) => row.cents === cents(1200) && row.account_id === null)], [11, true]);
  assert.equal(JSON.stringify((await db.query("select * from public.accounts order by id")).rows), wallets);

  // Never someone else's action.
  assert.equal((await ask({ action: "undo", actionId: done.actions[0].id }, "alex")).status, 404);
  const undone = (await ask({ action: "undo", actionId: done.actions[0].id })).body.data;
  assert.deepEqual([undone.actions, undone.report], [[], first.report], "everything is as before");

  // None of them was paid: nothing is added, and the year is complete without them.
  const noneOfThem = (await ask({ action: "confirm_payments", paid: {}, notPaid: { [rent]: dates } })).body.data;
  assert.deepEqual([sceneOf(noneOfThem.report, "everything").missing, noneOfThem.actions.map((a) => a.count)], [[], [0]]);
  assert.deepEqual([sceneOf(noneOfThem.report, "missing_payments").series, sceneOf(noneOfThem.report, "missing_payments").notPaid],
    [[], question.series]);
  assert.equal(totalOf(noneOfThem.report), totalOf(first.report));
  await ask({ action: "undo", actionId: noneOfThem.actions[0].id });

  // In a shared Space it would create a debt, and others confirm their own.
  const shared = await addSeries(db, robin, { space: home, title: "Streaming", amount: 10, from: "2026-10-01" });
  const foreign = await addSeries(db, alex, { title: "Gym", amount: 30, from: "2026-10-01" });
  const none = (await ask({ action: "confirm_payments", paid: { [shared]: ["2026-10-01"], [foreign]: ["2026-10-01"] } })).body.data;
  assert.deepEqual(none.actions.map((a) => a.count), [0]);
});

test("a payment someone edits after the tap stays when it is undone", async (t) => {
  const db = await fullSchema(t);
  const { robin, rent, wallet } = await fullYear(db);
  const done = await asService(db, () => rpc(db, "year_review_confirm_payments_v1", {
    p_user_id: robin, p_year: YEAR, p_paid: JSON.stringify({ [rent]: [0, 1, 2, 3, 4].map((month) => day(month, 1)) }),
  }));
  const edit = (month, sql, ...values) =>
    db.query(`update public.expenses set ${sql} where parent_recurring_id = $1 and date = $2`, [rent, day(month, 1), ...values]);
  await edit(1, "amount_cents = 125000");
  await edit(2, "account_id = $3", wallet);
  await edit(3, "category = 'housing', raw_text = 'Rent and heating'");
  const undone = await asService(db, () => rpc(db, "year_review_undo_v1", { p_user_id: robin, p_action_id: done.actionId }));
  assert.equal(undone.kept, 3);
  const { rows } = await db.query(
    "select date::text from public.expenses where parent_recurring_id = $1 and deleted_at is null and date < '2026-08-01' order by date", [rent]);
  assert.deepEqual(rows.map((row) => row.date), [day(1, 1), day(2, 1), day(3, 1)]);
});

test("a planned payment the app cannot confirm any more is not asked for and does not hold up the others", async (t) => {
  const db = await fullSchema(t);
  const { robin, rent } = await fullYear(db);
  const gym = await addSeries(db, robin, { title: "Gym", category: "fitness & gym", amount: 300, from: "2026-01-05" });
  // Its days were moved since: the old ones are open, but not in the plan any more.
  await db.query("select set_config('moneko.recurring_series_writer', $1, false)", [gym]);
  await db.query("update public.expenses set recurrence_rule = jsonb_set(recurrence_rule, '{anchor_date}', '\"2025-12-20\"') where id = $1", [gym]);

  const { data } = await facts(db, robin);
  const moved = data.open.filter((series) => series.id === gym);
  assert(moved.length > 0 && moved.every((series) => !series.can_confirm));
  const report = buildReport(await facts(db, robin));
  assert.deepEqual(sceneOf(report, "missing_payments").series.map((series) => series.title), ["Rent"]);
  assert.deepEqual(sceneOf(report, "everything").missing.map((series) => series.title).sort(), ["Gym", "Rent"]);

  const paid = Object.fromEntries(data.open.map((series) => [series.id, series.dates]));
  const done = await asService(db, () => rpc(db, "year_review_confirm_payments_v1", {
    p_user_id: robin, p_year: YEAR, p_paid: JSON.stringify(paid),
  }));
  assert.equal(done.count, data.open.find((series) => series.id === rent).dates.length);
});

test("raising a Pocket keeps the other limits, only as shown, and Undo puts it back", async (t) => {
  const sessions = {};
  const w = await world(t, sessions);
  const { db } = w;
  const { robin } = await fullYear(db, { isRentConfirmed: true });
  sessions.robin = robin;
  await letIn(db, robin);
  const ask = async (body) => await w.review({ year: YEAR, ...body }, { token: "robin" });
  const limits = async () => (await facts(db, robin, new Date().toISOString())).now.pockets.map((p) => [p.name, p.base]);

  const { report } = (await ask({ action: "read" })).body.data;
  const scene = sceneOf(report, "revisit_pocket");
  assert.deepEqual([scene.pocket.name, scene.limit, scene.over.length], ["Eating out", cents(200), 7]);
  assert(scene.suggested >= cents(Math.max(...EATING_OUT)));
  assert.equal((await ask({ action: "raise_pocket", limit: scene.suggested + 100 })).status, 409, "another amount than the one shown");

  const raised = (await ask({ action: "raise_pocket", limit: scene.suggested })).body.data;
  assert.deepEqual(await limits(), [["Eating out", scene.suggested], ["Groceries", cents(400)]]);
  assert.deepEqual(raised.actions.map((a) => [a.kind, a.limit, a.total]), [["raise_pocket", scene.suggested, scene.suggested + cents(400)]]);
  const updated = (await ask({ action: "update" })).body.data;
  assert.deepEqual(sceneOf(updated.report, "revisit_pocket"), scene, "the scene stays, with its Undo");

  const undone = (await ask({ action: "undo", actionId: raised.actions[0].id })).body.data;
  assert.deepEqual(undone.actions, []);
  assert.deepEqual(await limits(), [["Eating out", cents(200)], ["Groceries", cents(400)]]);

  // Changed on another device in between: that change stays.
  const once = (await ask({ action: "raise_pocket", limit: scene.suggested })).body.data;
  await db.query("update public.envelope_allocations set amount_cents = 45000 where envelope_id in (select id from public.budget_envelopes where name = 'Eating out')");
  await db.query("update public.budget_envelopes set budget_amount_cents = 45000 where name = 'Eating out'");
  assert.deepEqual([(await ask({ action: "undo", actionId: once.actions[0].id })).status], [409]);
});

test("the first Pocket is made for someone without one, and Undo removes it", async (t) => {
  const sessions = {};
  const w = await world(t, sessions);
  const { db } = w;
  const mia = await addPerson(db, "Mia", { createdAt: "2026-08-14T10:00:00Z" });
  sessions.mia = mia;
  await letIn(db, mia);
  for (let month = 8; month < 12; month += 1) {
    for (const date of [2, 9, 16, 23, 28]) {
      await addEntry(db, mia, { date: day(month, date), amount: 45, category: "groceries", title: "Market" });
      await addEntry(db, mia, { date: day(month, date), amount: 30, category: "clothing", title: "Shoes" });
    }
  }
  const ask = async (body) => await w.review({ year: YEAR, ...body }, { token: "mia" });
  const { report } = (await ask({ action: "read" })).body.data;
  const scene = sceneOf(report, "first_pocket");
  assert.equal(scene.category, "groceries");
  assert.equal(report.scenes.at(-1), scene);

  const input = { action: "create_pocket", limit: scene.suggested, name: "Lebensmittel", icon: "🛒", color: "#7BC96F" };
  const made = (await ask(input)).body.data;
  assert.deepEqual(made.actions.map((a) => [a.kind, a.limit]), [["create_pocket", scene.suggested]]);
  const pockets = async () => (await db.query(
    `select envelope.name, envelope.budget_amount_cents::int as cents,
        (select array_agg(category) from public.envelope_category_links link where link.envelope_id = envelope.id) as categories
      from public.budget_envelopes envelope join public.budgets budget on budget.id = envelope.budget_id where budget.user_id = $1`, [mia])).rows;
  assert.deepEqual(await pockets(), [{ name: "Lebensmittel", cents: scene.suggested, categories: ["groceries"] }]);
  assert.equal((await ask(input)).body.data.actions[0].id, made.actions[0].id, "a retry makes no second one");
  assert.deepEqual(sceneOf((await ask({ action: "update" })).body.data.report, "first_pocket"), scene);
  await ask({ action: "undo", actionId: made.actions[0].id });
  assert.deepEqual(await pockets(), []);
});

test("only the signed-in user reads a report, and only when it is their turn", async (t) => {
  const sessions = {};
  const w = await world(t, sessions);
  const { db } = w;
  const { robin, alex } = await fullYear(db);
  Object.assign(sessions, { robin, alex });
  const read = (token) => w.review({ action: "read", year: YEAR }, { token });

  assert.equal((await read()).status, 401);
  assert.equal((await read("someone")).status, 401);
  assert.deepEqual((await read("robin")).body.data, { state: "not_yet" }, "off at first");
  await letIn(db, robin);
  const own = await read("robin");
  assert.equal(own.headers.get("cache-control"), "no-store");
  assert.equal(own.body.data.state, "ready");
  assert.deepEqual((await read("alex")).body.data, { state: "not_yet" });
  // A user id in the request changes nothing.
  assert.deepEqual((await w.review({ action: "read", year: YEAR, userId: robin }, { token: "alex" })).body.data, { state: "not_yet" });
  for (const body of [null, {}, { action: "read" }, { action: "read", year: "2026" }, { action: "drop", year: YEAR },
    { action: "confirm_payments", year: YEAR, paid: {} }, { action: "confirm_payments", year: YEAR, paid: { [newId()]: [] } },
    { action: "confirm_payments", year: YEAR, paid: { [newId()]: ["2026-02-30"] } },
    { action: "raise_pocket", year: YEAR, limit: -5 }, { action: "undo", year: YEAR, actionId: "1" }]) {
    assert.equal((await w.review(body, { token: "robin" })).status, 400, JSON.stringify(body));
  }
});

test("a stored report is shown at once, made anew when the year has changed, and never shown when they may see something else", async (t) => {
  const sessions = {};
  const w = await world(t, sessions);
  const { db } = w;
  const { robin, alex, home } = await fullYear(db, { isRentConfirmed: true });
  sessions.robin = robin;
  await letIn(db, robin);
  const ask = async (action) => (await w.review({ action, year: YEAR }, { token: "robin" })).body.data;
  const { report } = await ask("read");
  assert.equal(await ask("refresh"), null, "nothing has changed");
  // A year of today's entries is another one.
  await addEntry(db, robin, { date: "2027-01-01", amount: 5, category: "groceries", title: "Market" });
  assert.equal(await ask("refresh"), null);

  await addEntry(db, robin, { date: day(2, 4), amount: 75, category: "groceries", title: "Market" });
  assert.deepEqual((await ask("read")).report, report);
  const refreshed = await ask("refresh");
  assert.equal(totalOf(refreshed.report), totalOf(report) + cents(75));
  assert.deepEqual(await ask("read"), refreshed);
  assert.equal(await ask("refresh"), null);

  // Alex hides something they had shared: it may not stay in Robin's stored report.
  const atHome = (r) => sceneOf(r, "everything").places.find((part) => part.place === home).cents;
  const before = atHome((await ask("read")).report);
  await db.query("update public.expenses set privacy_scope = 'private' where user_id = $1 and date = $2", [alex, day(5, 20)]);
  assert.equal(atHome((await ask("read")).report), before - cents(40));

  // The same with a planned payment nobody confirmed. The total names those.
  const therapy = await addSeries(db, alex, { space: home, title: "Therapy", category: "medical", amount: 300, from: day(0, 5) });
  assert.match(JSON.stringify(await ask("refresh")), /Therapy/);
  await db.query("update public.expenses set privacy_scope = 'private' where id = $1", [therapy]);
  assert.doesNotMatch(JSON.stringify(await ask("read")), /Therapy/);

  await db.query("delete from public.household_members where household_id = $1 and user_id = $2", [home, alex]);
  assert.deepEqual((await ask("read")).report.places.find((place) => place.id === home).others, []);
});

test("an answer is never lost to a slower request, or to one that did not finish", async (t) => {
  const sessions = {};
  const w = await world(t, sessions);
  const { db } = w;
  const { robin, rent } = await fullYear(db);
  sessions.robin = robin;
  await letIn(db, robin);
  const ask = async (body) => (await w.review({ year: YEAR, ...body }, { token: "robin" })).body.data;
  const question = (answer) => sceneOf(answer.report, "missing_payments");
  const { series: [{ dates }] } = question(await ask({ action: "read" }));

  // The year has changed, so a refresh makes a new report. While it does, the
  // user answers.
  await addEntry(db, robin, { date: day(2, 4), amount: 75, category: "groceries", title: "Market" });
  let isAnswered = false;
  w.meanwhile = async ({ name }) => {
    if (name !== "year_review_keep_v1" || isAnswered) return;
    isAnswered = true;
    t.mock.timers.tick(1000);
    await ask({ action: "confirm_payments", paid: {}, notPaid: { [rent]: dates } });
  };
  await ask({ action: "refresh" });
  w.meanwhile = null;
  assert(isAnswered);
  const after = await ask({ action: "read" });
  assert.deepEqual([question(after).series, question(after).notPaid[0].dates], [[], dates]);
  assert.equal(await ask({ action: "refresh" }), null);

  // An answer that was saved, but its report was not made any more.
  await ask({ action: "undo", actionId: after.actions[0].id });
  await asService(db, () => rpc(db, "year_review_confirm_payments_v1", {
    p_user_id: robin, p_year: YEAR, p_paid: "{}", p_not_paid: JSON.stringify({ [rent]: dates }) }));
  assert.deepEqual(question(await ask({ action: "read" })).series[0].dates, dates);
  assert.deepEqual(question(await ask({ action: "refresh" })).series, []);
});

test("the yearly run makes every report once and goes on after a failure", async (t) => {
  const w = await world(t);
  const { db } = w;
  const { robin, alex } = await fullYear(db);
  const few = await addPerson(db, "Few");
  for (let i = 0; i < 9; i += 1) await addEntry(db, few, { date: day(i, 3), amount: 5 });
  await control(db, "reports_enabled = true, visible_percent = 100");
  assert.equal(await rpc(db, "year_review_collect_v1", { p_year: YEAR, p_now: NOW }), 2, "nine entries are too few");

  const claim = async (now) => (await db.query("select * from public.year_review_claim_reports_v1($1, $2)", [YEAR, now])).rows;
  assert.deepEqual(await claim("2026-12-31T23:00:00Z"), [], "not before the year is over");
  const first = await claim(NOW);
  assert.deepEqual(first.map((row) => row.user_id).sort(), [robin, alex].sort());
  assert.deepEqual(await claim(NOW), [], "two workers never get the same account");
  const second = await claim("2027-01-01T09:11:00Z");
  assert.equal(second.length, 2, "a worker that died gives them back after ten minutes");
  assert(second.every((row) => first.every((old) => old.claim_token !== row.claim_token)));

  assert.equal((await w.worker({ action: "build", year: YEAR })).status, 403, "only with the internal key");
});

test("the yearly run starts anew with someone who tried it out before the year was over", async (t) => {
  const w = await world(t);
  const { db } = w;
  const { robin } = await fullYear(db);
  const at = (time) => t.mock.timers.setTime(Date.parse(time));
  const run = (action) => w.worker({ action, year: YEAR, userId: robin }, { internal: INTERNAL });
  const collect = () => rpc(db, "year_review_collect_v1", { p_year: YEAR });
  const stored = async () => (await db.query("select * from public.year_review_reports where user_id = $1", [robin])).rows[0];

  at("2026-12-30T10:00:00Z");
  await letIn(db, robin);
  assert.equal((await run("test")).body.email, "sent");
  const early = totalOf((await stored()).report);
  await rpc(db, "year_review_mark_v1", { p_user_id: robin, p_year: YEAR, p_event: "opened" });
  await db.query("insert into public.year_review_actions(user_id, year, kind, undo) values ($1, $2, 'confirm_payments', '{}')", [robin, YEAR]);
  await addEntry(db, robin, { date: day(11, 31), amount: 500, category: "groceries", title: "Market" });
  await control(db, "reports_enabled = true, visible_percent = 100, email_enabled = true, email_percent = 100");

  at("2026-12-31T20:00:00Z");
  await collect();
  assert.equal((await stored()).status, "ready", "not before the year is over where they are");
  at(NOW);
  await collect();
  await run("build");
  const real = await stored();
  assert.deepEqual([totalOf(real.report), real.first_opened_at], [early + cents(500), null]);
  assert.deepEqual((await db.query("select * from public.year_review_actions")).rows, [], "they are asked again");
  await run("send");
  assert.equal(w.mails.filter((mail) => mail.key === `year-in-review/${YEAR}/${robin}`).length, 1, "and told like everyone");

  // From now on it is their report: the next round leaves it alone.
  at("2027-01-02T09:00:00Z");
  await collect();
  assert.deepEqual([(await stored()).status, await statuses(db)], ["ready", ["sent 2"]]);
});

test("the email goes out once per account and year, never to someone who opted out or has seen the report", async (t) => {
  const w = await world(t);
  const { db } = w;
  const { robin, alex } = await fullYear(db);
  const [seen, unconfirmed] = [await addPerson(db, "Seen"), await addPerson(db, "New")];
  await db.query("update auth.users set email_confirmed_at = null where id = $1", [unconfirmed]);
  const report = buildReport(await facts(db, robin));
  for (const user of [robin, alex, seen, unconfirmed]) {
    await db.query(`insert into public.year_review_reports(user_id, year, status, report, source_digest, places_key, built_at, first_opened_at)
      values ($1, $2, 'ready', $3, 'x', 'x', now(), $4)`, [user, YEAR, JSON.stringify(report), user === seen ? NOW : null]);
  }
  const claim = async (now = NOW) => (await db.query("select * from public.year_review_claim_emails_v1($1, $2)", [YEAR, now])).rows;
  await control(db, "reports_enabled = true, visible_percent = 100");
  assert.deepEqual(await claim(), [], "off at first");
  await control(db, "email_enabled = true, email_percent = 100");
  assert.deepEqual(await claim("2027-01-01T08:59:00Z"), [], "not before nine where the user is");
  assert.deepEqual(await claim("2027-01-01T12:00:00Z"), []);
  const { would_send: dryRun } = (await rpc(db, "year_review_overview_v1", { p_year: YEAR, p_now: NOW })).email;
  assert.deepEqual([dryRun.recipients, dryRun.already_opened, dryRun.no_confirmed_email], [2, 1, 1]);
  assert(!JSON.stringify(dryRun).includes("@"), "counts only");

  await db.query("update public.users set unsubscribed_from_newsletter = true where id = $1", [alex]);
  const [told, ...others] = await claim();
  assert.deepEqual([told.user_id, others], [robin, []]);
  assert.deepEqual(await claim(), [], "claimed once");
  const finish = (outcome) => rpc(db, "year_review_finish_email_v1", { p_user_id: robin, p_year: YEAR, p_outcome: outcome });
  await finish("retry");
  const [retried] = await claim("2027-01-01T09:11:00Z");
  assert.deepEqual([retried.attempts, retried.unsubscribe_token], [2, told.unsubscribe_token], "again, with the same content");
  await finish("retry");
  assert.deepEqual(await claim("2027-01-01T23:30:00Z"), [], "not at night");
  assert.deepEqual(await claim("2027-01-02T09:05:00Z"), [], "not after the provider has forgotten the key");
  assert.equal((await db.query("select status from public.year_review_emails where user_id = $1", [robin])).rows[0].status, "unclear");
  await finish("sent");
  assert.deepEqual(await claim("2027-01-09T09:05:00Z"), []);
});

test("the dry run counts exactly those the settings reach: users who see their report", async (t) => {
  const db = await fullSchema(t);
  for (let i = 0; i < 60; i += 1) {
    await db.query(`insert into public.year_review_reports(user_id, year, status, report, source_digest, places_key, built_at)
      values ($1, $2, 'ready', '{}', 'x', 'x', now())`, [await addPerson(db, `Person ${i}`), YEAR]);
  }
  for (const [visible, email] of [[30, 60], [60, 30]]) {
    await db.query("delete from public.year_review_emails");
    await control(db, `reports_enabled = true, visible_percent = ${visible}, email_enabled = true, email_percent = ${email}, email_batch_size = 100`);
    const counted = (await rpc(db, "year_review_overview_v1", { p_year: YEAR, p_now: NOW })).email.would_send.recipients_in_rollout;
    const { rows } = await db.query("select user_id from public.year_review_claim_emails_v1($1, $2)", [YEAR, NOW]);
    assert.equal(rows.length, counted);
    assert(counted > 0 && counted < 40, `${counted} of 60 at 30 percent`);
  }
});

test("the daily limit holds across calls", async (t) => {
  const db = await fullSchema(t);
  const people = [];
  for (let i = 0; i < 5; i += 1) people.push(await addPerson(db, `Person ${i}`));
  for (const user of people) {
    await db.query(`insert into public.year_review_reports(user_id, year, status, report, source_digest, places_key, built_at)
      values ($1, $2, 'ready', '{}', 'x', 'x', now())`, [user, YEAR]);
  }
  await control(db, "reports_enabled = true, visible_percent = 100, email_enabled = true, email_percent = 100, email_batch_size = 2, email_daily_limit = 3");
  const claim = async (now) => (await db.query("select * from public.year_review_claim_emails_v1($1, $2)", [YEAR, now])).rows.length;
  assert.deepEqual([await claim(NOW), await claim("2027-01-01T09:05:00Z"), await claim("2027-01-01T09:09:00Z")], [2, 1, 0]);
});

/** The emails of these people are due. */
async function sendNow(w, people) {
  const { db } = w;
  const claims = [];
  for (const user of people) {
    const { rows: [row] } = await db.query(`insert into public.year_review_emails(user_id, year, status, language, attempts, first_attempt_at, next_attempt_at)
      values ($1, $2, 'retry', (select preferred_language from public.user_contacts where user_id = $1 limit 1), 1, now(), now() - interval '1 minute') returning *`, [user, YEAR]);
    claims.push(row);
  }
  await control(db, "email_enabled = true, email_percent = 100");
  return claims;
}
const statuses = async (db) => (await db.query("select status, count(*)::int as n from public.year_review_emails group by 1 order by 1")).rows
  .map((row) => `${row.status} ${row.n}`);

test("the worker sends localized emails with figures of the review, and asks for the opt-out right before", async (t) => {
  const sessions = {};
  const w = await world(t, sessions);
  const { db } = w;
  const { robin: german, alex: optedOut } = await fullYear(db, { isRentConfirmed: true });
  await db.query("update public.user_contacts set preferred_language = 'de' where user_id = $1", [german]);
  const [claim] = await sendNow(w, [german, optedOut]);
  await db.query("create function public.opt_out_late() returns trigger language plpgsql as $$ begin update public.users set unsubscribed_from_newsletter = true where id = new.user_id; return null; end $$");
  await db.query(`create trigger opt_out_late after update on public.year_review_emails for each row when (new.user_id = '${optedOut}' and new.status = 'sending') execute function public.opt_out_late()`);

  const { body } = await w.worker({ action: "send", year: YEAR }, { internal: INTERNAL });
  assert.deepEqual(body, { claimed: 2, sent: 1, skipped: 1, retry: 0, failed: 0 });
  assert.deepEqual(await statuses(db), ["sent 1", "skipped 1"]);
  const [mail] = w.mails;
  assert.equal(mail.subject, "Dein Jahresrückblick 2026 ist da");
  assert.equal(mail.key, `year-in-review/2026/${german}`);
  assert.equal(mail.headers["List-Unsubscribe"], `<http://local/functions/v1/year-review-unsubscribe?token=${claim.unsubscribe_token}>`);
  assert.equal(mail.headers["List-Unsubscribe-Post"], "List-Unsubscribe=One-Click");
  assert(mail.text.includes("https://dashboard.moneko.io/year-in-review/2026?from=email&lang=de"));
  assert(mail.text.includes(`https://moneko.io/unsubscribe?token=${claim.unsubscribe_token}`));
  assert(mail.html.includes(`cid:${mail.attachments[0].content_id}`), "the picture is in the email itself");

  // Whoever opens the review finds these figures there.
  sessions.german = german;
  await control(db, "reports_enabled = true, visible_percent = 100");
  const { report } = (await w.review({ year: YEAR, action: "read" }, { token: "german" })).body.data;
  const { total, categories } = sceneOf(report, "top_category", "personal");
  const euros = (amount) => `${Math.round(amount / 100).toLocaleString("de")}\u00a0€`;
  assert(mail.text.includes(`Deine Ausgaben in Persönlich: ${euros(total)}\nMiete: ${euros(categories[0].cents)}\n`), mail.text);
  // Nobody else, no shop and no single purchase.
  for (const secret of ["Robin", "Alex", "Trattoria", "Seaside hotel", "Employer", "Energy", german, mail.to]) {
    assert(!(mail.subject + mail.html + mail.text).includes(secret), `${secret} is in the email`);
  }

  const opened = await w.unsubscribe(null, { method: "GET", query: `?token=${claim.unsubscribe_token}` });
  assert.equal(opened.status, 303, "opening the address alone changes nothing");
  const isOut = async () => (await db.query("select unsubscribed_from_newsletter as is_out from public.users where id = $1", [german])).rows[0].is_out;
  assert.notEqual(await isOut(), true);
  assert.equal((await w.unsubscribe(null, { query: `?token=${newId()}` })).status, 404);
  assert.equal((await w.unsubscribe(null, { query: "?token=x" })).status, 400);
  assert.equal((await w.unsubscribe(null, { query: `?token=${claim.unsubscribe_token}` })).status, 200);
  assert.equal(await isOut(), true);
});

test("one account whose email cannot be made is tried again and does not hold up the others; one without a report gets none", async (t) => {
  const w = await world(t);
  const { db } = w;
  const [broken, empty, fine] = [await addPerson(db, "Kim"), await addPerson(db, "Lou"), await addPerson(db, "Robin")];
  await addALittle(db, broken);
  await addALittle(db, fine);
  await sendNow(w, [broken, empty, fine]);
  w.meanwhile = async ({ name, args }) => {
    if (name === "year_review_facts_v1" && args.p_user_id === broken) throw new Error("€12 at the Trattoria");
  };
  const send = async () => (await w.worker({ action: "send", year: YEAR }, { internal: INTERNAL })).body;
  assert.deepEqual(await send(), { claimed: 3, sent: 1, skipped: 1, retry: 1, failed: 0 });
  assert.deepEqual(w.reports, ["YEAR_REVIEW_EMAIL_NOT_MADE"]);
  const { rows: [row] } = await db.query("select status, last_error from public.year_review_emails where user_id = $1", [broken]);
  assert.deepEqual(row, { status: "retry", last_error: "unknown" }, "never the message");

  w.meanwhile = null;
  await db.query("update public.year_review_emails set next_attempt_at = now() where status = 'retry'");
  assert.deepEqual(await send(), { claimed: 1, sent: 1, skipped: 0, retry: 0, failed: 0 });
  assert.deepEqual(w.mails.map((mail) => mail.key), [fine, broken].map((user) => `year-in-review/${YEAR}/${user}`));
});

test("a provider that does not answer is asked again later; one that refuses the email itself stops the run", async (t) => {
  const w = await world(t);
  const { db } = w;
  const people = [];
  for (let i = 0; i < 6; i += 1) people.push(await addPerson(db, `Person ${i}`));
  for (const user of people) await addALittle(db, user);
  await sendNow(w, people);
  w.answers = Array(9).fill("none"); // Three tries for each of three emails.
  const first = (await w.worker({ action: "send", year: YEAR }, { internal: INTERNAL })).body;
  assert.deepEqual([first.retry, first.sent], [3, 0], "the others wait for the next call");
  assert.equal((await db.query("select email_enabled from public.year_review_control")).rows[0].email_enabled, true);

  await db.query("update public.year_review_emails set status = 'retry', next_attempt_at = now() - interval '1 minute'");
  w.answers = [422, 200, 422, 422, 422];
  const second = (await w.worker({ action: "send", year: YEAR }, { internal: INTERNAL })).body;
  assert.deepEqual([second.failed, second.sent], [4, 1]);
  assert.equal((await db.query("select email_enabled from public.year_review_control")).rows[0].email_enabled, false);
  assert(w.reports.includes("YEAR_REVIEW_EMAIL_SWITCHED_OFF"));
  const { rows } = await db.query("select last_error from public.year_review_emails where last_error is not null");
  assert(rows.every((row) => !row.last_error.includes("@")), "no address in an error");
});

test("after a stop those who were not tried yet are told later, and the refused ones once an operator lets them", async (t) => {
  const w = await world(t);
  const { db } = w;
  for (let i = 0; i < 5; i += 1) {
    const user = await addPerson(db, `Person ${i}`);
    await addALittle(db, user);
    await db.query(`insert into public.year_review_reports(user_id, year, status, report, source_digest, places_key, built_at)
      values ($1, $2, 'ready', '{}', 'x', 'x', now())`, [user, YEAR]);
  }
  const switchOn = () => control(db, "reports_enabled = true, visible_percent = 100, email_enabled = true, email_percent = 100");
  const send = async () => (await w.worker({ action: "send", year: YEAR }, { internal: INTERNAL })).body;
  await switchOn();
  w.answers = [422, 422, 422];
  assert.deepEqual(await send(), { claimed: 5, sent: 0, skipped: 0, retry: 0, failed: 3 });
  assert.deepEqual(await statuses(db), ["failed 3"], "the other two are free again");
  await switchOn();
  assert.equal((await send()).sent, 2);
  // As the migration describes it, once the email is repaired.
  await db.query("delete from public.year_review_emails where year = $1 and status = 'failed' and updated_at > '2026-12-31'", [YEAR]);
  assert.equal((await send()).sent, 3);
  assert.equal(new Set(w.mails.map((mail) => mail.key)).size, 5, "everyone once");
});

test("a test email goes to test users only and keeps them out of the real run", async (t) => {
  const w = await world(t);
  const { db } = w;
  const { robin, alex } = await fullYear(db);
  await letIn(db, robin);
  const send = (userId) => w.worker({ action: "test", year: YEAR, userId }, { internal: INTERNAL });
  assert.deepEqual((await send(alex)).body, { error: "NOT_A_TEST_USER" });
  assert.equal((await send(robin)).body.email, "sent");
  assert.equal((await send(robin)).body.email, "sent", "it can be repeated");
  assert.notEqual(w.mails[0].key, w.mails[1].key);
  await control(db, "reports_enabled = true, visible_percent = 100, email_enabled = true, email_percent = 100");
  const { rows } = await db.query("select * from public.year_review_claim_emails_v1($1, $2)", [YEAR, NOW]);
  assert.deepEqual(rows, []);
});

test("after a test everything can be answered anew, also when it ends while the report is being made", async (t) => {
  const sessions = {};
  const w = await world(t, sessions);
  const { db } = w;
  const { robin, rent } = await fullYear(db);
  sessions.robin = robin;
  const ask = async (body) => (await w.review({ year: YEAR, ...body }, { token: "robin" })).body.data;
  const open = (answer) => sceneOf(answer.report, "missing_payments").series[0].dates;
  const off = () => rpc(db, "year_review_set_test_user_v1", { p_user_id: robin, p_year: YEAR, p_on: false });

  await letIn(db, robin);
  const dates = open(await ask({ action: "read" }));
  await ask({ action: "confirm_payments", paid: { [rent]: dates.slice(3) }, notPaid: { [rent]: dates.slice(0, 3) } });
  await off();

  await letIn(db, robin);
  w.meanwhile = async ({ name }) => {
    if (name !== "year_review_keep_v1") return;
    w.meanwhile = null;
    await off();
  };
  await ask({ action: "read" });
  assert.equal(w.meanwhile, null);
  assert.deepEqual((await db.query("select * from public.year_review_reports")).rows, [], "not kept after the end of the test");

  await control(db, "reports_enabled = true, visible_percent = 100");
  const real = await ask({ action: "read" });
  assert.deepEqual([real.actions, open(real)], [[], dates.slice(0, 3)], "what was paid stays paid, the rest is asked again");
  const done = await ask({ action: "confirm_payments", paid: { [rent]: dates.slice(0, 3) }, notPaid: {} });
  assert.deepEqual(done.actions.map((action) => action.count), [3]);
});

test("an operator tries the review out with one line, and takes it back with another", async (t) => {
  const db = await fullSchema(t);
  const [kim, lou] = [await addPerson(db, "Kim"), await addPerson(db, "Lou")];
  const { rows: [{ email }] } = await db.query("select email from auth.users where id = $1", [kim]);
  const run = async (...args) => (await db.query(`select public.year_review_test_v1(${args.map((_, i) => `$${i + 1}`)}) as said`, args)).rows[0].said;
  const isVisible = (user) => rpc(db, "year_review_is_visible_v1", { p_user_id: user, p_year: YEAR });
  const count = async (table) => (await db.query(`select count(*)::int as n from public.${table} where user_id = $1`, [kim])).rows[0].n;

  assert.match(await run("nobody@example.test"), /No account/);
  assert.match(await run(email), /missing in the Vault/, "it says so instead of doing nothing");
  await db.query("insert into vault.decrypted_secrets values ('supabase_url', 'https://example.test'), ('internal_service_secret', 'secret')");
  assert.match(await run(` ${email.toUpperCase()} `), /^On/);
  assert.match(await run(email), /^On/, "it can be repeated");
  const { rows: calls } = await db.query("select url, body from net.requests order by id");
  assert.deepEqual(calls, Array(2).fill({
    url: "https://example.test/functions/v1/year-review-worker", body: { action: "test", year: YEAR, userId: kim } }));
  assert.deepEqual([await isVisible(kim), await isVisible(lou)], [true, false]);
  assert.deepEqual((await db.query("select test_user_ids from public.year_review_control")).rows, [{ test_user_ids: [kim] }], "once");

  // What the worker does then.
  await db.query("insert into public.year_review_reports(user_id, year) values ($1, $2)", [kim, YEAR]);
  await rpc(db, "year_review_test_email_v1", { p_user_id: kim, p_year: YEAR });
  assert.match(await run(email, false), /^Off/);
  assert.equal(await isVisible(kim), false);
  assert.deepEqual([await count("year_review_reports"), await count("year_review_emails")], [0, 0], "the real run can tell them");

  // The record of the real email stays, whatever is tried afterwards.
  await db.query("insert into public.year_review_emails(user_id, year, status) values ($1, $2, 'sent')", [kim, YEAR]);
  await run(email);
  await rpc(db, "year_review_test_email_v1", { p_user_id: kim, p_year: YEAR });
  await run(email, false);
  assert.equal(await count("year_review_emails"), 1);
});

test("the switch in the dashboard shows the review on Dev to the account that is signed in", async (t) => {
  const sessions = {};
  const dev = { url: "https://qbuynyxyemigtnvdujts.supabase.co", appUrl: "http://localhost:3001" };
  const w = await world(t, sessions, dev);
  const { robin, alex } = await fullYear(w.db);
  Object.assign(sessions, { robin, alex });
  const ask = (body, token = "robin") => w.review({ year: YEAR, ...body }, { token });
  const step = (step, more) => ask({ action: "test", step, ...more });
  const state = async (token) => (await ask({ action: "read" }, token)).body.data.state;

  assert.equal(await state(), "not_yet");
  assert.match((await step("email")).body.code, /NOT_A_TEST_USER/, "not before it is on");
  assert.deepEqual((await step("on")).body, { success: true, data: null });
  assert.deepEqual([await state(), await state("alex")], ["ready", "not_yet"]);
  assert.equal((await step("email", { language: "ja" })).status, 200);
  const [mail] = w.mails;
  assert.equal(mail.subject, "2026年の振り返りができました");
  // Production knows neither the accounts nor the tokens of Dev.
  assert(mail.text.includes("http://127.0.0.1:3000/year-in-review/2026?from=email&lang=ja"));
  assert(mail.text.includes("http://localhost:3001/unsubscribe?token="));
  w.answers.push(401);
  assert.match((await step("email")).body.code, /http_401/, "it says why");
  assert.equal((await step("off")).status, 200);
  assert.equal(await state(), "not_yet");
});

test("the switch in the dashboard does nothing in Production", async (t) => {
  const sessions = {};
  const w = await world(t, sessions, { url: "https://pbopcsmrcykdzbilpilf.supabase.co" });
  sessions.kim = await addPerson(w.db, "Kim");
  for (const step of ["on", "email", "off"]) {
    const { status, body } = await w.review({ year: YEAR, action: "test", step }, { token: "kim" });
    assert.deepEqual([status, body.code], [409, "YEAR_REVIEW_TEST_ONLY_ON_DEV"]);
  }
  assert.deepEqual(w.mails, []);
  assert.deepEqual((await w.db.query("select test_user_ids from public.year_review_control")).rows, [{ test_user_ids: [] }]);
});

test("the schedule calls the worker only for a year that is on and over", async (t) => {
  const db = await fullSchema(t);
  const user = await addPerson(db, "Kim");
  for (let i = 0; i < 10; i += 1) await addEntry(db, user, { date: day(i, 3), amount: 5 });
  await db.query("insert into vault.decrypted_secrets values ('supabase_url', 'https://example.test/'), ('internal_service_secret', 'secret')");
  const tick = (now) => rpc(db, "year_review_tick_v1", { p_now: now });
  assert.equal(await tick(NOW), 0, "off at first");
  await control(db, "reports_enabled = true, email_enabled = true");
  assert.equal(await tick("2026-12-30T10:00:00Z"), 0);
  assert.equal(await tick("2027-04-02T10:00:00Z"), 0);
  assert.equal(await tick(NOW), 2);
  assert.deepEqual((await db.query("select body ->> 'action' as action from net.requests order by id")).rows.map((r) => r.action), ["build", "send"]);
  assert.equal((await db.query("select schedule from cron.job where jobname = 'year-in-review'")).rows[0].schedule, "*/5 * * * *");
});

test("a financial reset removes the report but not the record of who was told", async (t) => {
  const db = await fullSchema(t);
  const user = await addPerson(db, "Kim");
  await letIn(db, user);
  await db.query("insert into public.year_review_reports(user_id, year) values ($1, $2)", [user, YEAR]);
  await db.query("insert into public.year_review_emails(user_id, year, status) values ($1, $2, 'sent')", [user, YEAR]);
  await db.query("update public.users set financial_data_reset_at = now() where id = $1", [user]);
  const count = async (table) => (await db.query(`select count(*)::int as n from public.${table}`)).rows[0].n;
  assert.deepEqual([await count("year_review_reports"), await count("year_review_emails")], [0, 1]);

  // A report whose figures were read before the reset is not kept after it.
  const keep = (resetAt) => rpc(db, "year_review_keep_v1", {
    p_user_id: user, p_year: YEAR, p_report: "{}", p_digest: "x", p_places_key: "x", p_reset_at: resetAt, p_read_at: NOW });
  await keep(null);
  assert.equal(await count("year_review_reports"), 0);
  await keep((await facts(db, user)).reset_at);
  assert.equal(await count("year_review_reports"), 1);
});

test("the apps can call only the status, and read none of the tables", async (t) => {
  const db = await fullSchema(t);
  for (const role of ["anon", "authenticated"]) {
    const { rows: callable } = await db.query(`select p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and p.proname like 'year\\_review\\_%' and has_function_privilege($1, p.oid, 'execute')`, [role]);
    assert.deepEqual(callable.map((row) => row.proname), role === "anon" ? [] : ["year_review_status_v1"]);
    const { rows: readable } = await db.query(`select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind = 'r' and c.relname like 'year\\_review\\_%' and has_table_privilege($1, c.oid, 'select')`, [role]);
    assert.deepEqual(readable, []);
  }
});

test("a Pocket month follows the user's own month, not the calendar", async (t) => {
  const db = await fullSchema(t);
  const user = await addPerson(db, "Kim");
  await db.query("update public.users set financial_month_start_day = 15 where id = $1", [user]).catch(async () => {
    await db.query("update public.user_contacts set financial_month_start_day = 15 where user_id = $1", [user]);
  });
  const { month_start_day: start } = await facts(db, user);
  assert.equal(start, 15);
  const lineage = newId();
  await savePockets(db, user, day(2, 15), [{ name: "Groceries", limit: 100, categories: ["groceries"], lineage }]);
  await addEntry(db, user, { date: "2026-03-10", amount: 70, category: "groceries" });
  await addEntry(db, user, { date: "2026-04-10", amount: 90, category: "groceries" });
  const { data } = await facts(db, user);
  const months = data.pockets[0]?.months ?? [];
  const april = months.find((month) => month.from <= "2026-04-10" && month.until >= "2026-04-10");
  assert.deepEqual([april.from, april.until, april.spent], ["2026-03-15", "2026-04-14", cents(90)]);
});
