import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { client } from "./actors.mjs";
import { overlapWrites } from "./contention.mjs";
import { actor, call, grantPlus, literal, ok, sqlJson, unwrap } from "./edge-http.mjs";

// Stateful sequence checks. Each seed drives a reproducible, bounded sequence
// of valid and deliberately invalid operations through the real Edge
// Functions and RPCs as one signed-in user (plus a second device of the same
// user and an outsider). A plain in-test model, written independently of the
// production calculations, predicts every wallet balance, Pocket spend, stored
// row and feed entry; it is compared after every step and in full every few
// steps. Reproduce a failure with
//   MONEKO_SEQUENCE_SEEDS=<seed> MONEKO_SEQUENCE_STEPS=<n>
// and the operation log printed with the failure.

const SEEDS = (process.env.MONEKO_SEQUENCE_SEEDS ?? "20261216,7,424242").split(",").map(Number);
const STEPS = Number(process.env.MONEKO_SEQUENCE_STEPS ?? 60);
const FULL_CHECK_EVERY = 6;

const today = new Date().toISOString().slice(0, 10);
const monthStart = (monthsBack) => {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - monthsBack, 1)).toISOString().slice(0, 10);
};
const thisMonth = monthStart(0);
const lastMonthDay = `${monthStart(1).slice(0, 8)}10`;
const CATEGORIES = ["groceries", "dining", "transport"];

function generator(seed) {
  let state = seed >>> 0;
  const next = () => { // mulberry32
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    chance: (p) => next() < p,
    int: (lo, hi) => lo + Math.floor(next() * (hi - lo + 1)),
    pick: (items) => items[Math.floor(next() * items.length)],
  };
}

const entry = (overrides) => ({
  currency: "EUR", categoryAlreadyResolved: true, idempotencyKey: randomUUID(), ...overrides,
});

for (const seed of SEEDS) {
  test(`regression: seeded financial sequence ${seed} keeps balances, Pockets, rows and feed equal to an independent model`, { timeout: 900_000 }, async (t) => {
    const random = generator(seed);
    const owner = await actor();
    const outsider = await actor();
    await grantPlus(owner.id);
    const secondDevice = client();
    unwrap(await secondDevice.auth.signInWithPassword({ email: owner.email, password: owner.password }));
    const device2 = { client: secondDevice };

    const makeWallet = async (name, currency, openingBalanceCents) =>
      (await ok(owner, "save-wallet", { name, currency, openingBalanceCents })).data.id;
    const A = await makeWallet("Sequence main", "EUR", 100_000);
    const B = await makeWallet("Sequence side", "EUR", 60_000);
    const USD = await makeWallet("Sequence dollars", "USD", 10_000);

    const FOOD = randomUUID();
    const DINING = randomUUID();
    const pocketName = { [FOOD]: "Food", [DINING]: "Dining" };
    const automaticPocket = { groceries: FOOD, dining: DINING };
    unwrap(await owner.client.rpc("register_pocket_client_capability_v1", { p_capability: 2, p_platform: "desktop" }));
    const plan = unwrap(await owner.client.rpc("save_pockets_month_v1", {
      p_user_id: owner.id, p_scope: "personal", p_household_id: null, p_period_month: today,
      p_currency: "EUR", p_expected_revision: 0, p_mutation_id: randomUUID(),
      p_snapshot: {
        totalBudgetCents: 100_000,
        pockets: [
          { name: "Food", budgetAmountCents: 50_000, rolloverGroupId: FOOD, categories: ["groceries"], currencyTracking: "base" },
          { name: "Dining", budgetAmountCents: 50_000, rolloverGroupId: DINING, categories: ["dining"], currencyTracking: "base" },
        ],
      },
    }));
    assert.equal(plan.success, true, JSON.stringify(plan));

    // ---- Independent model ------------------------------------------------
    const opening = { [A]: 100_000, [B]: 60_000 };
    const rows = new Map(); // id -> { type, cents, wallet, category, date, pocket, deleted }
    const transfers = new Map(); // id -> { from, to, cents }
    const live = (type) => [...rows.entries()].filter(([, row]) => !row.deleted && (!type || row.type === type));
    const pocketOf = (row) => row.pocket.mode === "explicit" ? row.pocket.id : automaticPocket[row.category] ?? null;

    function expectedBalances() {
      const balance = { ...opening };
      for (const [, row] of live()) {
        if (row.wallet) balance[row.wallet] += row.type === "income" ? row.cents : -row.cents;
      }
      for (const { from, to, cents } of transfers.values()) { balance[from] -= cents; balance[to] += cents; }
      return balance;
    }
    function expectedPockets() {
      const spend = { Food: 0, Dining: 0 };
      for (const [, row] of live("expense")) {
        const pocket = pocketOf(row);
        if (pocket && row.date >= thisMonth) spend[pocketName[pocket]] += row.cents;
      }
      return spend;
    }

    // ---- Observations of the real system -----------------------------------
    async function actualBalances() {
      const { data } = await ok(owner, "list-wallets", { currency: "EUR" });
      return Object.fromEntries(data.map(({ id, current_balance_cents }) => [id, current_balance_cents]));
    }
    async function actualPockets() {
      const month = unwrap(await owner.client.rpc("get_pockets_month_v3", {
        p_user_id: owner.id, p_scope: "personal", p_budget_month: today,
        p_currency: "EUR", p_include_projected_recurring: false,
      }));
      return Object.fromEntries(month.envelopes.map(({ name, spent_cents }) => [name, spent_cents]));
    }
    async function quickCheck() {
      assert.deepEqual(await actualBalances(), expectedBalances(), "wallet balances");
      assert.deepEqual(await actualPockets(), expectedPockets(), "Pocket spend this month");
    }
    async function fullCheck() {
      await quickCheck();
      const stored = await sqlJson(`select id, type, amount_cents::int as cents, account_id, category, date::text as date,
        deleted_at is not null as deleted from public.expenses
        where user_id = ${literal(owner.id)} and type in ('expense', 'income') order by id`);
      const expectedStored = [...rows.entries()].map(([id, row]) => ({
        id, type: row.type, cents: row.cents, account_id: row.wallet, category: row.category, date: row.date, deleted: row.deleted,
      })).sort((a, b) => a.id.localeCompare(b.id));
      assert.deepEqual(stored, expectedStored, "stored rows: no duplicate, lost or partially written row");

      const storedTransfers = unwrap(await owner.client.from("account_transfers")
        .select("id,from_account_id,to_account_id,amount_cents").order("id"));
      assert.deepEqual(storedTransfers.map((t) => ({ id: t.id, from: t.from_account_id, to: t.to_account_id, cents: t.amount_cents })),
        [...transfers.entries()].map(([id, t]) => ({ id, ...t })).sort((a, b) => a.id.localeCompare(b.id)), "stored transfers");

      const { items } = unwrap(await owner.client.rpc("get_user_transactions_page_v6", {
        p_user_id: owner.id, p_currencies: ["EUR"], p_start_date: monthStart(1), p_end_date: today, p_page_size: 100,
      }));
      assert.deepEqual(items.map(({ id, amount_cents }) => [id, Math.abs(amount_cents)]).sort(),
        live().map(([id, row]) => [id, row.cents]).sort(), "feed lists exactly the live rows with their amounts");

      const included = unwrap(await owner.client.from("pocket_transaction_assignments")
        .select("expense_id,pocket_id").eq("state", "include"));
      const liveIds = new Set(live().map(([id]) => id));
      assert.deepEqual(included.filter(({ expense_id }) => liveIds.has(expense_id))
        .map(({ expense_id, pocket_id }) => `${expense_id}:${pocket_id}`).sort(),
      live("expense").filter(([, row]) => row.pocket.mode === "explicit" && row.pocket.id)
        .map(([id, row]) => `${id}:${row.pocket.id}`).sort(), "exactly one explicit Pocket per explicitly placed row");
    }

    // ---- Operations ---------------------------------------------------------
    const log = [];
    const cents = () => random.int(1, 40) * 100 + random.int(0, 99);
    const pickRow = (type) => { const candidates = live(type); return candidates.length ? random.pick(candidates) : null; };
    const unchangedRefusal = (reply, label) => assert(reply.status >= 400 && reply.status < 500,
      `${label} must be refused with a 4xx, got ${reply.status} ${reply.text.slice(0, 300)}`);

    const operations = {
      async createExpense() {
        const amount = cents();
        const category = random.pick(CATEGORIES);
        const wallet = random.pick([A, B, null]);
        const date = random.chance(0.8) ? today : lastMonthDay;
        // A Pocket can be chosen at save time only in a month whose plan has it
        // (this month); an earlier date with a Pocket is refused (409 POCKET_NOT_FOUND).
        const explicit = date === today && random.chance(0.25) ? random.pick([FOOD, DINING]) : null;
        const request = entry({ amount: amount / 100, category, accountId: wallet, date, ...(explicit ? { pocketId: explicit } : {}) });
        const saved = await ok(owner, "save-expense", request);
        rows.set(saved.data.id, { type: "expense", cents: amount, wallet, category, date, deleted: false,
          pocket: explicit ? { mode: "explicit", id: explicit } : { mode: "automatic" } });
        let note = "";
        if (random.chance(0.25)) { // the response was lost; the client resends the same request
          const replay = await ok(owner, "save-expense", request);
          assert.equal(replay.duplicate, true);
          assert.equal(replay.data.id, saved.data.id);
          note = " +retry";
        }
        return `createExpense ${saved.data.id} ${amount} ${category} ${wallet ?? "unassigned"} ${date} pocket=${explicit ? pocketName[explicit] : "auto"}${note}`;
      },
      async createIncome() {
        const amount = cents();
        const wallet = random.pick([A, B, null]);
        const saved = await ok(owner, "save-income", entry({ amount: amount / 100, category: "salary", accountId: wallet, date: today }));
        rows.set(saved.data.id, { type: "income", cents: amount, wallet, category: "salary", date: today, deleted: false, pocket: { mode: "automatic" } });
        return `createIncome ${saved.data.id} ${amount} ${wallet ?? "unassigned"}`;
      },
      async editAmount() {
        const picked = pickRow();
        if (!picked) return operations.createExpense();
        const [id, row] = picked;
        const amount = cents();
        const reply = await ok(owner, "update-expense", {
          expenseId: id, updates: { amount_cents: amount }, baseline: { amount_cents: row.cents, currency: "EUR" },
        });
        assert.notEqual(reply.applied, false, JSON.stringify(reply));
        row.cents = amount;
        return `editAmount ${id} -> ${amount}`;
      },
      async editCategory() {
        const picked = pickRow("expense");
        if (!picked) return operations.createExpense();
        const [id, row] = picked;
        const category = random.pick(CATEGORIES.filter((c) => c !== row.category));
        await ok(owner, "update-expense", { expenseId: id, updates: { category } });
        row.category = category;
        return `editCategory ${id} -> ${category}`;
      },
      async moveWallet() {
        const picked = pickRow();
        if (!picked) return operations.createExpense();
        const [id, row] = picked;
        const wallet = random.pick([A, B, null].filter((w) => w !== row.wallet));
        await ok(owner, "update-expense", { expenseId: id, updates: { account_id: wallet } });
        row.wallet = wallet;
        return `moveWallet ${id} -> ${wallet ?? "unassigned"}`;
      },
      async editDate() {
        const picked = pickRow("expense");
        if (!picked) return operations.createExpense();
        const [id, row] = picked;
        const date = row.date === today ? lastMonthDay : today;
        await ok(owner, "update-expense", { expenseId: id, updates: { date } });
        row.date = date;
        return `editDate ${id} -> ${date}`;
      },
      async deleteRow() {
        const picked = pickRow();
        if (!picked) return operations.createExpense();
        const [id, row] = picked;
        assert.equal((await ok(owner, "delete-expense", { expenseId: id })).deletedCount, 1);
        row.deleted = true;
        if (random.chance(0.3)) {
          const replay = await ok(owner, "delete-expense", { expenseIds: [id] });
          assert.deepEqual([replay.deletedCount, replay.alreadyDeletedCount], [0, 1]);
          return `delete ${id} +replay`;
        }
        return `delete ${id}`;
      },
      async choosePocket() {
        const picked = pickRow("expense");
        if (!picked) return operations.createExpense();
        const [id, row] = picked;
        const choices = [FOOD, DINING].filter((p) => !(row.pocket.mode === "explicit" && row.pocket.id === p));
        if (row.pocket.mode === "explicit") choices.push("automatic");
        if (row.pocket.mode === "explicit" && row.pocket.id) choices.push("none");
        const choice = random.pick(choices);
        const changes = choice === "automatic" ? [{ expenseId: id, membershipPolicy: "automatic" }]
          : choice === "none" ? [{ expenseId: id, pocketId: row.pocket.id, state: "automatic" }]
            : [{ expenseId: id, pocketId: choice, state: "include" }];
        const result = unwrap(await owner.client.rpc("set_pocket_transaction_assignments_v1", {
          p_user_id: owner.id, p_mutation_id: randomUUID(), p_changes: changes,
        }));
        assert.equal(result.success, true, JSON.stringify(result));
        row.pocket = choice === "automatic" ? { mode: "automatic" }
          : choice === "none" ? { mode: "explicit", id: null } : { mode: "explicit", id: choice };
        return `choosePocket ${id} -> ${pocketName[choice] ?? choice}`;
      },
      async createTransfer() {
        const [from, to] = random.chance(0.5) ? [A, B] : [B, A];
        const amount = cents();
        const request = { fromAccountId: from, toAccountId: to, amountCents: amount, currency: "EUR", date: today, clientRecordId: randomUUID() };
        const saved = (await ok(owner, "create-wallet-transfer", request)).data;
        transfers.set(saved.id, { from, to, cents: amount });
        if (random.chance(0.25)) {
          assert.equal((await ok(owner, "create-wallet-transfer", request)).data.id, saved.id, "a resent create replays");
          return `createTransfer ${saved.id} ${amount} +retry`;
        }
        return `createTransfer ${saved.id} ${amount}`;
      },
      async editTransfer() {
        if (!transfers.size) return operations.createTransfer();
        const id = random.pick([...transfers.keys()]);
        const transfer = transfers.get(id);
        const amount = cents();
        const reply = await ok(owner, "update-wallet-transfer", {
          transferId: id, fromAccountId: transfer.from, toAccountId: transfer.to, amountCents: amount,
          currency: "EUR", date: today, baseline: { amount_cents: transfer.cents },
        });
        assert.notEqual(reply.applied, false, JSON.stringify(reply));
        assert.equal(reply.data.amount_cents, amount);
        transfer.cents = amount;
        return `editTransfer ${id} -> ${amount}`;
      },
      async deleteTransfer() {
        if (!transfers.size) return operations.createTransfer();
        const id = random.pick([...transfers.keys()]);
        assert.equal((await ok(owner, "delete-wallet-transfer", { transferId: id })).data.id, id);
        transfers.delete(id);
        return `deleteTransfer ${id}`;
      },
      async bindToOtherCurrencyWallet() {
        const picked = pickRow();
        if (!picked) return operations.createExpense();
        const reply = await call(owner, "update-expense", { expenseId: picked[0], updates: { account_id: USD } });
        unchangedRefusal(reply, "binding an EUR row to a USD wallet");
        return `refused: bind ${picked[0]} to USD wallet (${reply.status})`;
      },
      async staleEdit() {
        const picked = pickRow();
        if (!picked) return operations.createExpense();
        const [id, row] = picked;
        const reply = await ok(owner, "update-expense", {
          expenseId: id, updates: { amount_cents: row.cents + 777 }, baseline: { amount_cents: row.cents + 1, currency: "EUR" },
        });
        assert.equal(reply.applied, false, `a stale baseline must not apply: ${JSON.stringify(reply)}`);
        assert.deepEqual(reply.conflicts, ["amount_cents"]);
        assert.equal(reply.data.amount_cents, row.cents);
        return `refused: stale edit ${id}`;
      },
      async outsiderWrites() {
        const picked = pickRow();
        if (!picked) return operations.createExpense();
        const [id] = picked;
        unchangedRefusal(await call(outsider, "update-expense", { expenseId: id, updates: { amount_cents: 1 } }), "an outsider's edit");
        unchangedRefusal(await call(outsider, "delete-expense", { expenseId: id }), "an outsider's delete");
        if (transfers.size) {
          const transferId = random.pick([...transfers.keys()]);
          unchangedRefusal(await call(outsider, "delete-wallet-transfer", { transferId }), "an outsider's transfer delete");
        }
        return `refused: outsider writes on ${id}`;
      },
      async invalidAmount() {
        const reply = await call(owner, "save-expense", entry({ amount: 0, category: "groceries", accountId: A, date: today }));
        unchangedRefusal(reply, "a zero amount");
        return "refused: zero amount";
      },
      async concurrentDeviceEdits() {
        const picked = pickRow();
        if (!picked) return operations.createExpense();
        const [id, row] = picked;
        const baseline = { amount_cents: row.cents, currency: "EUR" };
        const [one, two] = [cents(), cents() + 5000];
        const replies = await overlapWrites(
          "select id from public.expenses where id = :'fixture_id' for update;", id, [
            () => ok(owner, "update-expense", { expenseId: id, updates: { amount_cents: one }, baseline }),
            () => ok(device2, "update-expense", { expenseId: id, updates: { amount_cents: two }, baseline }),
          ]);
        const applied = replies.filter((reply) => reply.applied !== false);
        assert.equal(applied.length, 1, `exactly one of two edits with the same baseline applies: ${JSON.stringify(replies)}`);
        const rejected = replies.find((reply) => reply.applied === false);
        assert.deepEqual(rejected.conflicts, ["amount_cents"]);
        row.cents = applied[0].data.amount_cents;
        assert(row.cents === one || row.cents === two);
        assert.equal(rejected.data.amount_cents, row.cents, "the refused device learns the winning value");
        return `concurrent device edits ${id} -> ${row.cents}`;
      },
    };
    const weighted = [
      ["createExpense", 6], ["createIncome", 2], ["editAmount", 3], ["editCategory", 3], ["moveWallet", 3], ["editDate", 2],
      ["deleteRow", 2], ["choosePocket", 3], ["createTransfer", 2], ["editTransfer", 2], ["deleteTransfer", 1],
      ["bindToOtherCurrencyWallet", 1], ["staleEdit", 1], ["outsiderWrites", 1], ["invalidAmount", 1], ["concurrentDeviceEdits", 1],
    ].flatMap(([name, weight]) => Array(weight).fill(name));

    const counts = {};
    await quickCheck();
    for (let step = 1; step <= STEPS; step++) {
      const name = random.pick(weighted);
      counts[name] = (counts[name] ?? 0) + 1;
      try {
        log.push(`${step}. ${await operations[name]()}`);
        await quickCheck();
        if (step % FULL_CHECK_EVERY === 0 || step === STEPS) await fullCheck();
      } catch (error) {
        throw new Error(`seed ${seed}, step ${step} (${name}) failed: ${error.message}\nOperation log:\n${log.join("\n")}`,
          { cause: error });
      }
    }

    // Nothing of this user is visible to or writable by the outsider.
    assert.deepEqual(unwrap(await outsider.client.from("expenses").select("id").eq("user_id", owner.id)), []);
    assert.deepEqual(unwrap(await outsider.client.from("account_transfers").select("id").in("from_account_id", [A, B])), []);
    assert.deepEqual(unwrap(await outsider.client.from("pocket_transaction_assignments").select("expense_id")
      .in("expense_id", [...rows.keys()])), []);
    assert(live().length + transfers.size > 0, `seed ${seed} exercised no financial rows`);
    t.diagnostic(`seed ${seed}: ${STEPS} steps ${JSON.stringify(counts)}; final ${live().length} live rows, ${transfers.size} transfers`);
  });
}
