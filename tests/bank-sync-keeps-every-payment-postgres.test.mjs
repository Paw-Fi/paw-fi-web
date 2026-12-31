// A sync keeps every payment (20261229110200). One odd payment stops nothing
// and is not lost, a sync that breaks off is repeated without doubling anything,
// and what the user changed outlives whatever a bank does to a payment.
import assert from "node:assert/strict";
import { before, beforeEach, test } from "node:test";
import { bankWorld, daysAgo, payment, rows } from "./bank-world.mjs";
import { createSpace, createUser, newId } from "./full-schema-postgres.mjs";

let world;
let user;
let bank;
before(async () => {
  world = await bankWorld();
});
beforeEach(async () => {
  bank = await world.connect();
  user = bank.user;
  world.fails = null;
});

const live = async (owner = user) =>
  rows(world.db,
    "select * from public.expenses where user_id = $1 and deleted_at is null and is_recurring is not true order by date, id",
    [owner]);
const wallets = async () =>
  rows(world.db, 'select * from public.accounts where user_id = $1 order by lower(name) collate "C"', [user]);
/** The edit sheet of the app. */
const edit = async (id, updates) => {
  const reply = await world.call("update-expense", { expenseId: id, updates }, user);
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
};
const remove = (id) =>
  world.db.query("update public.expenses set deleted_at = now(), deleted_reason = 'user_deleted' where id = $1", [id]);

// ── Odd payments ────────────────────────────────────────────────────────────

test("odd payments stop nothing, wait with a reason, and are stored as soon as they can be", async () => {
  const good = [payment("checking", 5), payment("card", 6), payment("checking", -100)];
  const odd = {
    unsupported_currency: payment("checking", 9, { iso_currency_code: null, unofficial_currency_code: "USDT" }),
    unknown_account: payment("shared later", 8),
    22007: payment("checking", 7, { date: "soon" }),
  };
  const all = () => Object.fromEntries(Object.entries(odd).map(([code, item]) => [item.transaction_id, code]));
  const reply = await bank.sync([good[0], ...Object.values(odd), ...good.slice(1)]);
  assert.deepEqual([reply.status, reply.inserted], ["succeeded", 3]);
  assert.deepEqual(await world.totals(user), { spending: 11, income: 100 });
  assert.deepEqual(await bank.waiting(), all());
  assert.deepEqual(world.reports, [{
    code: "SYNC_PARTLY_DONE", severity: "error",
    "payment:unsupported_currency": 1, "payment:unknown_account": 1, "payment:22007": 1,
  }]);

  // Every later sync tries again, and says so only once.
  await bank.sync([payment("checking", 1)]);
  assert.deepEqual(await bank.waiting(), all());
  assert.deepEqual(world.reports, []);

  bank.share("shared later", { kind: "savings" });
  await bank.sync([], { modified: [{ ...odd.unsupported_currency, iso_currency_code: "CAD" }], removed: [odd[22007]] });
  assert.deepEqual(await bank.waiting(), {});
  assert.deepEqual(await world.totals(user), { spending: 29, income: 100 });
  assert.equal((await world.row(odd.unknown_account)).account_id, (await bank.wallet("shared later")).id);
  assert.equal((await live()).length, 6);
});

test("a coin with a code of three letters is no currency", async () => {
  const coin = { iso_currency_code: null, unofficial_currency_code: "BTC" };
  bank.share("coins", { kind: "savings", balances: { current: 1, ...coin } });
  const [bought, sold] = [payment("coins", 1, coin), payment("checking", 2, coin)];
  await bank.sync([bought, sold, payment("checking", 3)]);
  assert.deepEqual(Object.values(await bank.waiting()), ["unsupported_currency", "unsupported_currency"]);
  assert.deepEqual(await world.totals(user), { spending: 3, income: 0 });
  assert.equal(await bank.wallet("coins"), undefined);
});

test("when time runs out after the payments, they stay, and the next sync does the rest", async () => {
  const long = { date: daysAgo(90) };
  // What the user has said about a payee holds without any of the later steps.
  const rent = { name: "To landlord", label: "TRANSFER_OUT_ACCOUNT_TRANSFER", ...long };
  const [answered, next] = [payment("checking", 7, rent), payment("checking", 8, rent)];
  await bank.sync([answered]);
  await world.ask(user, "set_transaction_analytics_override_group_v1", user, (await world.row(answered)).id, "consumer_spend");
  const own = await world.record(user, 20, { merchant: "Loblaws", ...long });
  const bought = payment("checking", 20, { name: "LOBLAWS 12", ...long });
  // Nothing about these two waits for an answer, so only a look at everything finds them later.
  const moved = [
    payment("checking", 500, { label: "TRANSFER_OUT_ACCOUNT_TRANSFER", ...long }),
    payment("savings", -500, { label: "INCOME_OTHER_INCOME", ...long }),
  ];
  const slow = ["match_bank_payments_v1(uuid, date, date, boolean)", "settle_bank_transactions_v1(uuid, uuid[])"];
  const originals = [];
  for (const name of slow) {
    const [{ ddl }] = await rows(world.db, "select pg_get_functiondef($1::regprocedure) as ddl", [`public.${name}`]);
    originals.push(ddl);
    await world.db.exec(ddl.replace(/AS \$function\$[\s\S]*\$function\$/, `AS $function$ begin
      raise exception 'canceling statement due to statement timeout' using errcode = 'query_canceled';
    end; $function$`));
  }
  const reply = await bank.sync([bought, ...moved, next]);
  for (const ddl of originals) await world.db.exec(ddl);
  assert.deepEqual([reply.status, reply.inserted], ["succeeded", 4]);
  assert.deepEqual(world.reports, [{ code: "SYNC_PARTLY_DONE", severity: "warning", "entries:57014": 1, "transfers:57014": 1 }]);
  assert.deepEqual(await world.totals(user), { spending: 40 + 15, income: 500 });
  const flag = async () =>
    (await rows(world.db, "select metadata ->> 'unsettled_from' as day from public.bank_connections where id = $1", [bank.id]))[0].day;
  assert.ok((await flag()) <= long.date);

  await bank.sync();
  assert.deepEqual(world.reports, []);
  assert.equal((await world.byId(own)).provider_transaction_id, bought.transaction_id);
  assert.deepEqual(await world.totals(user), { spending: 20 + 15, income: 0 });
  assert.equal(await flag(), null);
});

test("among a thousand payments only the odd one waits", async () => {
  const many = Array.from({ length: 1100 }, (_, index) => payment("checking", 1, { name: `Kiosk ${index}` }));
  many[700].date = "soon";
  const reply = await bank.sync(many);
  assert.equal(reply.inserted, 1099);
  assert.deepEqual(Object.keys(await bank.waiting()), [many[700].transaction_id]);
  assert.deepEqual(await world.totals(user), { spending: 1099, income: 0 });
});

test("a recurring bill that does not fit holds up neither the payments nor the other bills", async () => {
  await bank.sync();
  const account = (await bank.account("checking")).id;
  const [paid, odd] = [payment("checking", 12), payment("checking", 13)];
  const series = (transaction, rule) =>
    world.record(user, transaction.amount, {
      is_recurring: true, recurrence_rule: rule, date: daysAgo(10),
      provider_fields: { source: "plaid_recurring_template", bank_account_id: account, transaction_ids: [transaction.transaction_id] },
    });
  const bill = await series(paid, { frequency: "monthly", anchor_date: daysAgo(10) });
  const misfit = await series(odd, { frequency: "whenever", anchor_date: daysAgo(10) });
  await bank.sync([paid, odd]);
  assert.deepEqual(await world.totals(user), { spending: 25, income: 0 });
  assert.equal((await world.row(paid)).parent_recurring_id, bill);
  assert.equal((await world.row(odd)).parent_recurring_id, null);
  const [event] = await rows(world.db,
    `select payload -> 'problems' as problems from public.plaid_sync_events
     where bank_connection_id = $1 and event_type = 'batch_applied' order by created_at desc limit 1`, [bank.id]);
  assert.deepEqual(event.problems.map(({ step, code, id }) => [step, code, id]),
    [["series", "OCCURRENCE_UNSUPPORTED_BANK_SCHEDULE", misfit]]);
});

test("a private bill whose payment is shared in the Space holds up nothing", async () => {
  const space = await createSpace(world.db, user);
  const shared = await world.connect({ user, household: space });
  await shared.sync();
  const [paid, other] = [payment("checking", 12), payment("checking", 13)];
  const bill = await world.record(user, 12, {
    household_id: space, privacy_scope: "private", is_recurring: true,
    recurrence_rule: { frequency: "monthly", anchor_date: daysAgo(10) },
    provider_fields: {
      source: "plaid_recurring_template", bank_account_id: (await shared.account("checking")).id,
      transaction_ids: [paid.transaction_id],
    },
  });
  await shared.sync([paid, other]);
  assert.deepEqual(await world.totals(user), { spending: 25, income: 0 });
  assert.equal((await world.row(paid)).privacy_scope, "full");
  assert.equal((await world.row(paid)).parent_recurring_id, null);
  assert.equal((await world.byId(bill)).deleted_at, null);
});

// ── Interrupted and repeated ────────────────────────────────────────────────

test("a sync that breaks off stores nothing, and the next one everything", async () => {
  const news = [payment("checking", 5), payment("savings", 6)];
  let calls = 0;
  world.fails = ({ name }) => {
    if (name !== "apply_plaid_sync_batch_v2") return null;
    calls += 1;
    return { data: null, error: { code: "40P01", message: "deadlock detected" } };
  };
  const reply = await bank.sync(news, { fails: "SYNC_DATABASE_TIMEOUT" });
  assert.deepEqual([reply.status, calls], ["error", 1]);
  assert.deepEqual(await live(), []);
  world.fails = null;
  assert.equal((await bank.sync(news)).inserted, 2);
  assert.deepEqual(await world.totals(user), { spending: 11, income: 0 });
});

test("an error that passes is not taken for an odd payment", async () => {
  await world.db.exec(`
    create function public.break_off() returns trigger language plpgsql as $$
    begin raise exception 'canceling statement due to lock timeout' using errcode = '55P03'; end $$;
    create trigger break_off before insert on public.expenses
      for each row when (new.raw_text = 'Break off') execute function public.break_off();`);
  const news = [payment("checking", 5), payment("checking", 6, { name: "Break off" })];
  try {
    await bank.sync(news, { fails: "SYNC_DATABASE_TIMEOUT" });
    assert.deepEqual(await live(), []);
    assert.deepEqual(await bank.waiting(), {});
  } finally {
    await world.db.exec("drop trigger break_off on public.expenses; drop function public.break_off();");
  }
  await bank.sync(news);
  assert.equal((await live()).length, 2);
});

test("payments the bank sends twice are stored once and not written again", async () => {
  const news = [payment("checking", 5), payment("card", 6), payment("savings", -7)];
  await bank.sync(news);
  const before = await live();
  const again = await bank.sync(news);
  assert.deepEqual([again.inserted, again.updated], [0, 0]);
  assert.deepEqual(await live(), before);
});

test("of two syncs at the same time only one stores", async () => {
  await bank.sync();
  await world.db.query(
    `insert into public.bank_sync_locks(bank_connection_id, locked_until, lock_token) values ($1, now() + interval '10 minutes', $2)
     on conflict (bank_connection_id) do update set locked_until = excluded.locked_until, lock_token = excluded.lock_token`,
    [bank.id, newId()]);
  await bank.sync([payment("checking", 5)], { fails: "SYNC_IN_PROGRESS" });
  assert.deepEqual(await live(), []);
});

test("a bank that is still collecting changes nothing", async () => {
  bank.item.status = "NOT_READY";
  const reply = await bank.sync([payment("checking", 5)]);
  assert.equal(reply.status, "pending");
  assert.deepEqual([await live(), await wallets()], [[], []]);
  const [link] = await rows(world.db, "select cursor, status from public.bank_connections where id = $1", [bank.id]);
  assert.deepEqual(link, { cursor: null, status: "pending" });
});

// ── Pending and posted ──────────────────────────────────────────────────────

const PENDING = { name: "SQ *LUNA", pending: true, date: daysAgo(4) };
const POSTED = { name: "SQ *LUNA CAFE", date: daysAgo(2) };
for (const [how, amount, steps] of [
  ["names it and takes it back", 12, (pending, posted) => [[[named(posted, pending)], { removed: [pending] }]]],
  ["names it and does not take it back", 12, (pending, posted) => [[[named(posted, pending)], {}]]],
  ["does not name it", 10, (pending, posted) => [[[posted], { removed: [pending] }]]],
  ["does not name it and is late", 10, (pending, posted) => [[[], { removed: [pending] }], [[posted], {}]]],
  ["takes the pending one back later", 12, (pending, posted) => [
    [[posted], {}], [[], { removed: [pending], modified: [named(posted, pending)] }],
  ]],
  ["names it only later", 12, (pending, posted) => [
    [[posted], { removed: [pending] }], [[], { modified: [named(posted, pending)] }],
  ]],
  ["names it only later and never takes it back", 12, (pending, posted) => [
    [[posted], {}], [[], { modified: [named(posted, pending)] }],
  ]],
]) {
  test(`a payment is posted once, with the user's changes, when the bank ${how}`, async () => {
    const pending = payment("checking", 10, PENDING);
    await bank.sync([pending]);
    const { id } = await world.row(pending);
    assert.deepEqual(await world.totals(user), { spending: 0, income: 0 }, "a pending payment does not count yet");
    await edit(id, { category: "coffee", merchant: "Luna" });

    const posted = payment("checking", amount, POSTED);
    for (const [added, changes] of steps(pending, posted)) await bank.sync(added, changes);
    const [row, ...others] = await live();
    assert.deepEqual(others, []);
    assert.deepEqual([row.id, row.provider_transaction_id, row.category, row.merchant],
      [id, posted.transaction_id, "coffee", "Luna"]);
    assert.deepEqual(await world.totals(user), { spending: amount, income: 0 });
    await bank.sync([], { modified: [named(posted, pending)] });
    assert.deepEqual(await world.totals(user), { spending: amount, income: 0 });
  });
}
function named(posted, pending) {
  return { ...posted, pending_transaction_id: pending.transaction_id };
}

test("what the user made of a cancelled payment does not pass to their next purchase", async () => {
  const held = payment("checking", 20, { name: "Esso", pending: true });
  await bank.sync([held]);
  await edit((await world.row(held)).id, { amount_cents: 1500, category: "gifts" });
  await bank.sync([], { removed: [held] });
  const next = payment("checking", 20, { name: "Esso", date: daysAgo(4) });
  await bank.sync([next]);
  assert.deepEqual((await live()).map((row) => row.amount_cents), [2000]);
});

test("a pending payment the user deleted stays deleted once it is posted, and hides nothing else", async () => {
  const held = payment("checking", 20, { name: "Esso", pending: true });
  await bank.sync([held]);
  await remove((await world.row(held)).id);
  await bank.sync([payment("checking", 20, { name: "ESSO 4711", date: daysAgo(9) })], { removed: [held] });
  assert.deepEqual(await live(), []);

  const [other, again] = [payment("checking", 30, { name: "Esso", pending: true }), payment("checking", 30, { name: "Esso", date: daysAgo(4) })];
  await bank.sync([other]);
  await remove((await world.row(other)).id);
  // Another shop in the same sync, and the same one later, are other purchases.
  await bank.sync([payment("checking", 30, { name: "Metro" })], { removed: [other] });
  await bank.sync([again]);
  assert.equal((await live()).length, 2);
});

test("of two equal pending payments the one the user deleted never takes the other's place", async () => {
  for (const [index, isNamed] of [false, true].entries()) {
    const amount = 20 + index;
    const held = [1, 2].map(() => payment("checking", amount, { name: "Esso", pending: true }));
    await bank.sync(held);
    const stored = await Promise.all(held.map((item) => world.row(item)));
    // Neither what they are called nor their order in the table decides.
    const [deleted, kept] = stored[0].id < stored[1].id ? stored : stored.toReversed();
    await remove(deleted.id);
    await edit(kept.id, { category: "gifts" });

    const posted = payment("checking", amount, { name: "Esso" });
    const double = held[stored.indexOf(deleted)];
    await bank.sync([isNamed ? named(posted, double) : posted], { removed: held });
    const row = await world.row(posted);
    assert.deepEqual([row.id, row.category, row.deleted_at], [kept.id, "gifts", null], `named: ${isNamed}`);
    assert.equal((await world.byId(deleted.id)).deleted_reason, "user_deleted");
  }
  assert.deepEqual(await world.totals(user), { spending: 41, income: 0 });

  // Two that are both posted are one the user kept and one they deleted.
  const held = [1, 2].map(() => payment("checking", 30, { name: "Esso", pending: true }));
  await bank.sync(held);
  await remove((await world.row(held[0])).id);
  await bank.sync([1, 2].map(() => payment("checking", 30, { name: "Esso" })), { removed: held });
  assert.deepEqual(await world.totals(user), { spending: 71, income: 0 });
});

test("two payments that name the same pending one are both kept", async () => {
  const pending = payment("checking", 10, PENDING);
  await bank.sync([pending]);
  const { id } = await world.row(pending);
  const parts = [6, 4].map((amount) => named(payment("checking", amount, POSTED), pending));
  await bank.sync(parts, { removed: [pending] });
  assert.deepEqual(await world.totals(user), { spending: 10, income: 0 });
  assert.equal((await live()).length, 2);
  assert.ok((await live()).some((row) => row.id === id));
});

test("when the bank says later that two payments are one, what the user has said about it stays", async () => {
  for (const all of ["", "_group"]) {
    const link = await world.connect();
    const [hold, ride] = [payment("checking", 5, { name: "UBER", pending: true }), payment("checking", 5, { name: "UBER TRIP" })];
    await link.sync([hold, ride]);
    await world.ask(link.user, `set_transaction_analytics_override${all}_v1`, link.user, (await world.row(hold)).id, "unknown");
    await link.sync([], { modified: [{ ...ride, pending_transaction_id: hold.transaction_id }], removed: [hold] });
    assert.equal((await live(link.user)).length, 1);
    assert.deepEqual(await world.totals(link.user), { spending: 0, income: 0 });
  }
});

test("a pending payment that vanishes is not taken for one of another shop, day or amount", async () => {
  const pending = [1, 2, 3].map((index) => payment("checking", 10, { ...PENDING, name: `Shop ${"ABC"[index - 1]}lpha` }));
  await bank.sync(pending);
  await bank.sync([], { removed: pending });
  await bank.sync([
    payment("checking", 10, { ...POSTED, name: "Bakery" }),
    payment("checking", 10.5, { ...POSTED, name: "Shop Alpha" }),
    payment("card", 10, { ...POSTED, name: "Shop Alpha" }),
    payment("checking", -10, { ...POSTED, name: "Shop Alpha" }),
  ]);
  assert.equal((await live()).length, 4);
  for (const item of pending) assert.equal((await world.row(item)).deleted_reason, "provider_removed");
});

// ── What the bank changes, takes back and sends again ───────────────────────

test("what the bank corrects arrives, what the user changed stays", async () => {
  const item = payment("checking", 10, { name: "AMZN MKTP", label: "GENERAL_MERCHANDISE_ONLINE_MARKETPLACES" });
  await bank.sync([item]);
  const before = await world.row(item);
  await bank.sync([], { modified: [{
    ...item, amount: 11, date: daysAgo(9), name: "AMAZON", personal_finance_category: {
      primary: "ENTERTAINMENT", detailed: "ENTERTAINMENT_VIDEO_GAMES", confidence_level: "HIGH", version: "v2",
    },
  }] });
  const corrected = await world.row(item);
  assert.equal(corrected.id, before.id);
  assert.notEqual(corrected.category, before.category);
  assert.deepEqual([corrected.amount_cents, corrected.raw_text], [1100, "AMAZON"]);

  await edit(corrected.id, { category: "gifts", merchant: "Present for Mia", amount_cents: 700, date: daysAgo(8) });
  await bank.sync([], { modified: [{ ...item, amount: 12, date: daysAgo(7), name: "AMAZON.CA" }] });
  const kept = await world.row(item);
  assert.deepEqual([kept.category, kept.merchant, kept.amount_cents], ["gifts", "Present for Mia", 700]);
  assert.equal(kept.date.toISOString().slice(0, 10), daysAgo(8));
  assert.deepEqual(await world.totals(user), { spending: 7, income: 0 });
});

test("a payment the user moved stays where they put it", async () => {
  const names = ["another wallet", "no wallet", "another Space", "another currency"];
  const items = names.map((name) => payment("checking", 10, { name }));
  await bank.sync(items);
  const space = await createSpace(world.db, user);
  const [cash, euros] = [await world.openWallet(user), await world.openWallet(user, { name: "Euros", currency: "EUR" })];
  const moves = [
    { account_id: cash }, { account_id: null }, { household_id: space, account_id: null }, { currency: "EUR", account_id: euros },
  ];
  for (const [index, item] of items.entries()) await edit((await world.row(item)).id, moves[index]);
  await bank.sync([], { modified: items.map((item) => ({ ...item, amount: 11 })) });
  const kept = [];
  for (const item of items) {
    const row = await world.row(item);
    kept.push([row.account_id, row.household_id, row.currency, row.amount_cents]);
  }
  assert.deepEqual(kept, [[cash, null, "CAD", 1100], [null, null, "CAD", 1100], [null, space, "CAD", 1100], [euros, null, "EUR", 1100]]);
  assert.deepEqual(world.reports, []);
});

test("a payment in another Space or currency never gets a wallet linked later", async () => {
  const items = ["another Space", "another currency", "as it came"].map((name) => payment("checking", 10, { name }));
  await bank.sync(items);
  const wallet = (await bank.wallet("checking")).id;
  const account = (await bank.account("checking")).id;
  const link = (id) => world.db.query("update public.accounts set linked_bank_account_id = $2 where id = $1", [wallet, id]);
  await link(null);
  await world.db.query("update public.expenses set account_id = null where bank_account_id = $1", [account]);
  const [space, currency] = await Promise.all(items.map((item) => world.row(item)));
  await edit(space.id, { household_id: await createSpace(world.db, user) });
  await edit(currency.id, { currency: "EUR" });
  await link(account);
  await bank.sync([], { modified: items.map((item) => ({ ...item, amount: 11 })) });
  const wallets = [];
  for (const item of items) wallets.push((await world.row(item)).account_id);
  assert.deepEqual([wallets, world.reports], [[null, null, wallet], []]);
});

test("a payment the user deleted stays deleted, whatever the bank says of it", async () => {
  const pending = payment("checking", 10, PENDING);
  await bank.sync([pending]);
  await remove((await world.row(pending)).id);
  const posted = named(payment("checking", 10, POSTED), pending);
  await bank.sync([posted], { removed: [pending] });
  await bank.sync([], { modified: [{ ...posted, amount: 11 }] });
  assert.deepEqual(await live(), []);
});

test("a payment the bank takes back is gone, and the same one when it comes again", async () => {
  const [item, both] = [payment("checking", 10), payment("checking", 20)];
  await bank.sync([item]);
  const { id } = await world.row(item);
  await edit(id, { category: "gifts" });
  // Sent and taken back within one sync: the end counts.
  const reply = await bank.sync([both], { removed: [item, both] });
  assert.equal(reply.status, "succeeded");
  assert.deepEqual(await live(), []);
  await bank.sync([item]);
  const [back] = await live();
  assert.deepEqual([back.id, back.category], [id, "gifts"]);
  assert.deepEqual(await world.totals(user), { spending: 10, income: 0 });
});

test("a category the user has deleted does not come back with the bank's next word", async () => {
  const item = payment("checking", 10, { label: "FOOD_AND_DRINK_COFFEE" });
  await bank.sync([item]);
  // manage-user-categories moves the payments of a deleted category.
  await world.db.query("update public.expenses set category = 'other' where id = $1", [(await world.row(item)).id]);
  await bank.sync([], { modified: [{ ...item, amount: 11 }] });
  const row = await world.row(item);
  assert.deepEqual([row.category, row.amount_cents], ["other", 1100]);
});

test("a shared payment takes the bank's final amount in the same parts, unless a share is settled", async () => {
  const friend = await createUser(world.db);
  const space = await createSpace(world.db, user, [friend]);
  const shared = await world.connect({ user, household: space });
  const [open, settled] = [payment("checking", 40, { name: "Dinner" }), payment("checking", 20, { name: "Taxi" })];
  await shared.sync([open, settled]);
  const groups = [];
  for (const [item, parts] of [[settled, [1000, 1000]], [open, [1000, 3000]]]) {
    if (item === open) {
      const { snapshot_token: token } = await world.ask(friend, "households_get_settlement_calculation_v3", space, user, "CAD");
      const reply = await world.ask(friend, "households_settle_amount_and_notify_v2", space, user, "both", 1000, "CAD", token, newId());
      assert.equal(reply.status, "applied");
    }
    groups.push(await world.split((await world.row(item)).id, user, space, [[user, parts[0]], [friend, parts[1]]]));
  }
  await shared.sync([], { modified: [{ ...open, amount: 50 }, { ...settled, amount: 24 }] });
  assert.deepEqual(world.reports, []);
  assert.deepEqual(await world.shares(groups[1]), { [user]: 1250, [friend]: 3750 });
  assert.equal((await world.row(open)).amount_cents, 5000);
  assert.deepEqual(await world.shares(groups[0]), { [user]: 1000, [friend]: 1000 });
  assert.equal((await world.row(settled)).amount_cents, 2000);
});

// ── Accounts and wallets ────────────────────────────────────────────────────

test("every account has its wallet after the first sync, and only one", async () => {
  bank = await world.connect({ accounts: [] });
  user = bank.user;
  bank.share("credit", { kind: "card", mask: "1111" });
  bank.share("one", { kind: "checking", name: "Everyday", mask: "2222" });
  bank.share("two", { kind: "savings", name: "Everyday", mask: "3333" });
  bank.share("coins", {
    kind: "savings", name: "Coins", balances: { current: 1, iso_currency_code: null, unofficial_currency_code: "USDT" },
  });
  const item = payment("one", 10);
  await bank.sync([item]);
  await bank.sync();
  assert.deepEqual((await wallets()).map((wallet) => [wallet.name, wallet.icon, wallet.is_default, wallet.currency]), [
    ["credit", "card", false, "CAD"],
    ["Everyday ••••2222", "checking", true, "CAD"],
    ["Everyday ••••3333", "savings", false, "CAD"],
  ]);
  assert.equal((await world.row(item)).account_id, (await bank.wallet("one")).id);
});

test("a wallet the user already has keeps its name and stays the default", async () => {
  await world.db.query(
    `insert into public.accounts(user_id, name, icon, color, currency, is_default) values ($1, 'Checking', 'cash', '#6B7280', 'CAD', true)`,
    [user]);
  await bank.sync();
  assert.deepEqual((await wallets()).map((wallet) => [wallet.name, wallet.is_default]), [
    ["card", false], ["Checking", true], ["checking ••••1234", false], ["savings", false],
  ]);
});

test("a deleted or archived wallet is not made again", async () => {
  await bank.sync([payment("savings", 10), payment("card", 20)]);
  const [savings, card] = [await bank.wallet("savings"), await bank.wallet("card")];
  await world.db.query("update public.accounts set is_archived = true where id = $1", [card.id]);
  await world.db.query("select public.delete_wallet_hard($1, $2)", [savings.id, user]);
  await bank.sync([payment("savings", 11), payment("card", 21)]);
  assert.deepEqual((await wallets()).map((wallet) => [wallet.name, wallet.is_archived]), [["card", true], ["checking", false]]);
  // The archived wallet keeps what it has and takes nothing new.
  assert.deepEqual((await live()).map((row) => [row.amount_cents, row.account_id]).sort(), [[2000, card.id], [2100, null]]);
});

test("an account that is not shared for a while hides its payments and brings them back", async () => {
  const [mine, card] = [payment("checking", 10), payment("card", 20)];
  await bank.sync([mine, card]);
  await edit((await world.row(card)).id, { category: "gifts" });
  await bank.choose("checking", "savings");
  await bank.sync();
  assert.deepEqual(await world.totals(user), { spending: 10, income: 0 });
  await bank.choose("checking", "savings", "card");
  await bank.sync();
  assert.deepEqual(await world.totals(user), { spending: 30, income: 0 });
  assert.equal((await world.row(card)).category, "gifts");
});

test("what the bank takes back while an account is not shared does not come back with it", async () => {
  const [hold, bought] = [payment("card", 20, { pending: true }), payment("card", 30)];
  const booked = payment("card", 40, { name: "Metro", pending: true });
  await bank.sync([hold, bought, booked]);
  await edit((await world.row(booked)).id, { category: "gifts" });
  await bank.choose("checking", "savings");
  await bank.sync();
  // One is posted, without the bank saying that it is the pending one.
  const posted = payment("card", 40, { name: "Metro" });
  await bank.sync([posted], { removed: [hold, bought, booked] });
  await bank.choose("checking", "savings", "card");
  for (const _sync of [1, 2]) {
    await bank.sync();
    assert.deepEqual((await live()).map((row) => [row.amount_cents, row.category]), [[4000, "gifts"]]);
    assert.deepEqual(await world.totals(user), { spending: 40, income: 0 });
  }
});

test("the payments of an account that is shared again are what the user says about their payees by now", async () => {
  const text = { name: "To landlord", label: "TRANSFER_OUT_ACCOUNT_TRANSFER", date: daysAgo(90) };
  const [here, there] = [payment("checking", 10, text), payment("savings", 20, text)];
  const kept = payment("savings", 30, { ...text, name: "To Sam" });
  await bank.sync([here, there, kept]);
  const answer = async (item, value) =>
    world.ask(user, "set_transaction_analytics_override_group_v1", user, (await world.row(item)).id, value);
  await answer(here, "consumer_spend");
  await answer(kept, "consumer_spend");
  await bank.choose("checking", "card");
  await bank.sync();
  assert.deepEqual(await world.totals(user), { spending: 10, income: 0 });
  await answer(here, "provider");
  // Also of one that arrives meanwhile
  await bank.sync([payment("savings", 40, { ...text, name: "To Sam" })]);
  assert.deepEqual(await world.totals(user), { spending: 0, income: 0 });
  await bank.choose("checking", "savings", "card");
  for (const _sync of [1, 2]) {
    await bank.sync();
    assert.deepEqual(await world.totals(user), { spending: 70, income: 0 });
  }
});

test("what is said about a payee while an account is not shared holds for its payments as long as they have that name", async () => {
  const [here, there] = [payment("checking", 10, { name: "Interac Sam" }), payment("savings", 20, { name: "Interac Sam" })];
  await bank.sync([here, there]);
  await bank.choose("checking", "card");
  await bank.sync();
  await world.ask(user, "set_transaction_analytics_override_group_v1", user, (await world.row(here)).id, "transfer_out");
  await bank.choose("checking", "savings", "card");
  await bank.sync();
  assert.deepEqual(await world.totals(user), { spending: 0, income: 0 });
  await bank.sync([], { modified: [{ ...there, name: "Interac Mia" }] });
  assert.deepEqual(await world.totals(user), { spending: 20, income: 0 });
});

test("what an account had to say while it was not shared arrives once it is shared again", async () => {
  await bank.sync([payment("checking", 10), payment("card", 20)]);
  await bank.choose("checking", "savings");
  await bank.sync();
  // The bank stays silent about it, and does not make up for that later.
  const missed = payment("card", 7);
  await bank.sync([payment("checking", 1)], { unheard: [missed] });
  assert.deepEqual(await world.totals(user), { spending: 11, income: 0 });
  // Meanwhile nothing is read twice.
  const { cursor } = bank.item;
  await bank.sync();
  assert.equal(bank.item.cursor, cursor + 1);
  await bank.choose("checking", "savings", "card");
  await bank.sync();
  assert.deepEqual(await world.totals(user), { spending: 38, income: 0 });
  assert.equal((await live()).length, 4);
  await bank.sync();
  assert.equal(bank.item.cursor, cursor + 4);
});

test("a bank that is connected again brings nothing twice, and nothing the user did is lost", async () => {
  const known = { persistent_account_id: `persistent-${newId()}` };
  bank = await world.connect({ user, accounts: [] });
  bank.share("checking", known);
  const old = [
    payment("checking", 10, { name: "Loblaws" }),
    payment("checking", 20, { name: "Hydro" }),
    payment("checking", 30, { name: "Gone" }),
    payment("checking", 40, { name: "Metro" }),
  ];
  const own = await world.record(user, 10, { merchant: "Loblaws", category: "party" });
  await bank.sync(old);
  await edit((await world.row(old[1])).id, { category: "gifts" });
  await remove((await world.row(old[2])).id);
  const before = (await live()).map((row) => [row.id, row.category, row.amount_cents, row.account_id]);
  assert.deepEqual(await world.totals(user), { spending: 70, income: 0 });

  await bank.disconnect();
  assert.deepEqual(await world.totals(user), { spending: 70, income: 0 });
  // An entry made meanwhile, of a payment the bank tells about later.
  const meanwhile = await world.record(user, 50, { merchant: "Costco", date: daysAgo(1) });

  bank = await world.connect({ user, accounts: [] });
  bank.share("checking", known);
  const again = old.map((item) => ({ ...item, transaction_id: `new-${newId()}` }));
  await bank.sync([...again, payment("checking", 50, { name: "COSTCO W502", date: daysAgo(1) })]);
  assert.deepEqual(await world.totals(user), { spending: 120, income: 0 });
  const after = (await live()).map((row) => [row.id, row.category, row.amount_cents, row.account_id]);
  assert.deepEqual(after.filter(([id]) => id !== meanwhile).sort(), before.sort());
  assert.equal(after.length, before.length + 1);
  assert.equal((await world.byId(own)).category, "party");
  assert.equal((await wallets()).length, 1);
});

/** The user connects the same account again, and the bank sends its history with new ids. */
const connectAgain = async (known, history, more = []) => {
  await bank.disconnect();
  bank = await world.connect({ user, accounts: [] });
  bank.share("checking", known);
  await bank.sync([...history.map((item) => ({ ...item, transaction_id: `new-${newId()}` })), ...more]);
};

test("a bank that is connected again is compared by the day it booked a payment, not by the day of the purchase", async () => {
  const known = { persistent_account_id: `persistent-${newId()}` };
  const booked = (days, amount, bought = days) =>
    payment("checking", amount, { name: `Shop ${amount}`, date: daysAgo(days), authorized_date: daysAgo(bought) });
  bank = await world.connect({ user, accounts: [] });
  bank.share("checking", known);
  const history = [booked(60, 1, 75), booked(40, 2), booked(9, 3, 50), booked(9, 4)];
  await bank.sync(history);
  // This time the bank goes further back.
  await connectAgain(known, history, [booked(70, 5), booked(1, 6)]);
  assert.deepEqual((await live()).map((row) => row.amount_cents / 100), [1, 5, 3, 2, 4, 6]);
});

test("a purchase moves to its day when the bank names it later, and to no other day for any other reason", async () => {
  bank = await world.connect({ user, accounts: ["checking"] });
  const booked = daysAgo(10);
  const [unknown, chosen, named, old] = [11, 12, 13, 14].map((amount) =>
    payment("checking", amount, { date: booked, authorized_date: amount === 13 ? daysAgo(12) : null }));
  await bank.sync([unknown, chosen, named, old]);
  await world.db.query("update public.expenses set date = $2, user_overrides = '{\"date\": true}' where provider_transaction_id = $1",
    [chosen.transaction_id, daysAgo(20)]);
  // Stored by the version before, which read the booking day and kept no other.
  await world.db.query(`update public.expenses set provider_fields = provider_fields - 'posted_date',
      raw_provider_payload = raw_provider_payload - 'authorized_date' where provider_transaction_id = $1`, [old.transaction_id]);
  const days = async () => (await rows(world.db,
    "select date::text as day from public.expenses where user_id = $1 order by amount_cents", [user])).map(({ day }) => day);
  assert.deepEqual(await days(), [booked, daysAgo(20), daysAgo(12), booked]);

  const later = (transaction, authorized_date) => ({ ...transaction, authorized_date, name: "Changed" });
  const says = [later(unknown, daysAgo(11)), later(chosen, daysAgo(11)), later(named, null), later(old, daysAgo(11))];
  await bank.sync([], { modified: says });
  assert.deepEqual(await days(), [daysAgo(11), daysAgo(20), daysAgo(12), booked]);
  await bank.sync([], { modified: says.map((item) => ({ ...item, name: "Changed again" })) });
  assert.deepEqual(await days(), [daysAgo(11), daysAgo(20), daysAgo(12), booked]);
});

test("a payment that was still waiting when the bank was disconnected arrives once it is connected again", async () => {
  const known = { persistent_account_id: `persistent-${newId()}` };
  bank = await world.connect({ user, accounts: [] });
  bank.share("checking", known);
  const on = (days, amount, says) => payment("checking", amount, { name: `Shop ${amount}`, date: daysAgo(days), ...says });
  const history = [on(90, 1), on(50, 2, { name: "Odd" }), on(45, 3), on(9, 4), on(30, 5, { date: "soon" })];
  await world.db.exec(`
    create function public.refuse() returns trigger language plpgsql as $$ begin raise exception 'Odd'; end $$;
    create trigger refuse before insert on public.expenses
      for each row when (new.raw_text = 'Odd') execute function public.refuse();`);
  await bank.sync(history);
  await world.db.exec("drop trigger refuse on public.expenses; drop function public.refuse();");
  assert.deepEqual(Object.values(await bank.waiting()).sort(), ["22007", "P0001"]);
  assert.deepEqual(await world.totals(user), { spending: 8, income: 0 });
  history[4].date = daysAgo(30);
  await connectAgain(known, history);
  assert.deepEqual(await world.totals(user), { spending: 15, income: 0 });
  assert.equal((await live()).length, 5);
});

test("what an account had to say while it was connected twice arrives once the other link is gone", async () => {
  for (const way of ["the sync finds it", "the user chooses it"]) {
    const known = { persistent_account_id: `persistent-${newId()}` };
    const { user: owner } = await world.connect();
    const first = await world.connect({ user: owner, accounts: [] });
    first.share("checking", known);
    const old = payment("checking", 10, { name: "Loblaws", date: daysAgo(60) });
    await first.sync([old]);
    const second = await world.connect({ user: owner, accounts: ["savings"] });
    second.share("checking", known);
    // The first link is broken: only the second one hears of the later payment.
    await second.sync([{ ...old, transaction_id: `second-${newId()}` }, payment("savings", 5)]);
    const { skipped } = await second.sync([payment("checking", 20, { name: "Metro", date: daysAgo(5) })]);
    assert.equal(skipped, 1);
    assert.deepEqual(await world.totals(owner), { spending: 15, income: 0 });

    await first.disconnect();
    if (way === "the user chooses it") await second.choose("savings", "checking");
    await second.sync();
    assert.deepEqual(await world.totals(owner), { spending: 35, income: 0 }, way);
    assert.equal((await live(owner)).length, 3, way);
    // The history is read once.
    const { cursor } = second.item;
    await second.sync();
    assert.equal(second.item.cursor, cursor + 1);
  }
});

test("an account that is already connected through another link brings nothing twice", async () => {
  const known = { persistent_account_id: `persistent-${newId()}` };
  bank = await world.connect({ user, accounts: [] });
  bank.share("checking", known);
  await bank.sync([payment("checking", 10, { name: "Loblaws" })]);
  const second = await world.connect({ user, accounts: ["savings"] });
  second.share("checking", known);
  const reply = await second.sync([payment("checking", 10, { name: "Loblaws" }), payment("savings", 5)]);
  assert.deepEqual([reply.status, reply.skipped], ["succeeded", 1]);
  assert.deepEqual(await world.totals(user), { spending: 15, income: 0 });
  assert.deepEqual(await second.waiting(), {});
});
