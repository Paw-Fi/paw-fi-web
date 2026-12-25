// Varied Pocket months for tests that compare two ways of reading them: three
// people, three Spaces, four currencies, financial months from day 1, 25 and
// 31, carry-over, multi-currency Pockets, entries added to and kept out of a
// Pocket, private, deleted, recurring and refunded entries. The same seed gives
// the same months.
import { asUser, createSpace, createUser, grantPlus, newId } from "./full-schema-postgres.mjs";

export const MONTHS = ["2026-08-01", "2026-09-01", "2026-10-01", "2026-11-01", "2026-12-01"];
const CURRENCIES = ["EUR", "USD", "JPY"];
const CATEGORIES = ["groceries", "Dining Out", "travel", "rent", "Haustier", "日用品", "coffee", " Gifts ", null];

function randomOf(seed) {
  let state = seed;
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    chance: (share) => next() < share,
    int: (from, to) => from + Math.floor(next() * (to - from + 1)),
    pick: (list) => list[Math.floor(next() * list.length)],
  };
}

const insert = (db, table, rows) => rows.length === 0 ? undefined : db.query(
  `insert into public.${table}(${Object.keys(rows[0]).join(", ")})
   select ${Object.keys(rows[0]).map((column) => `r.${column}`).join(", ")}
   from jsonb_populate_recordset(null::public.${table}, $1::jsonb) r`, [JSON.stringify(rows)]);

/** Users, Spaces and every scope whose months can be read. */
export async function pocketWorld(db, { seed = 7, entries = 900 } = {}) {
  const random = randomOf(seed);
  const [ana, ben, cleo] = [await createUser(db), await createUser(db), await createUser(db)];
  for (const user of [ana, ben]) await grantPlus(db, user);
  const home = await createSpace(db, ana, [ben]);
  const trip = await createSpace(db, ben, [ana, cleo], "Trip");
  const solo = await createSpace(db, ana, [], "Solo");
  for (const [user, day] of [[ana, 1], [ben, 25], [cleo, 31]]) {
    const { affectedRows } = await db.query("update public.user_contacts set financial_month_start_day = $2 where user_id = $1", [user, day]);
    if (!affectedRows) await db.query("insert into public.user_contacts(user_id, financial_month_start_day) values ($1, $2)", [user, day]);
  }
  const scopes = [
    { user: ana, scope: "personal", household: null },
    { user: ben, scope: "personal", household: null },
    { user: cleo, scope: "personal", household: null },
    { user: ana, scope: "household", household: home },
    { user: ben, scope: "household", household: home },
    { user: cleo, scope: "household", household: trip },
    { user: ana, scope: "portfolio", household: solo },
  ];
  const plans = [
    { user: ana, household: null }, { user: ben, household: null }, { user: cleo, household: null },
    { user: ana, household: home }, { user: ben, household: trip }, { user: ana, household: solo },
  ];

  const [budgets, pockets, amounts, links] = [[], [], [], []];
  for (const plan of plans) for (const currency of CURRENCIES) {
    if (currency === "JPY" && random.chance(0.6)) continue;
    const lineages = Array.from({ length: random.int(3, 7) }, (_, index) => ({
      name: `${random.pick(["Food", "Fun", "Home", "Säule", "旅行"])} ${index}`, group: newId(),
      rollover_enabled: random.chance(0.4), rollover_negative: random.chance(0.4),
      rollover_cap_cents: random.chance(0.3) ? random.int(500, 4000) : null,
      opening_rollover_cents: random.chance(0.2) ? random.int(100, 3000) : 0,
      currency_tracking: random.pick([null, null, "base", "all"]),
      categories: CATEGORIES.filter((category) => category && random.chance(0.25)),
    }));
    for (const month of MONTHS) {
      if (random.chance(0.2)) continue;
      // A short-lived version stored the first day of the custom month.
      const early = plan.user === ben && !plan.household && random.chance(0.3);
      const budget = { id: newId(), user_id: plan.user, household_id: plan.household, currency,
        period_month: early ? `${month.slice(0, 8)}25` : month, total_budget_cents: random.int(0, 900) * 100,
        created_at: `${month}T08:00:00Z`, updated_at: `${month}T08:00:00Z` };
      budgets.push(budget);
      for (const lineage of lineages) {
        if (random.chance(0.12)) continue;
        const { name, group, categories, ...settings } = lineage;
        const pocket = { id: newId(), budget_id: budget.id, user_id: plan.user, household_id: plan.household, name,
          currency: random.chance(0.04) ? "GBP" : currency, icon: random.pick(["🍞", null]), color: random.pick(["#112233", null]),
          budget_amount_cents: random.chance(0.1) ? null : random.int(0, 300) * 100, rollover_group_id: group, ...settings,
          carry_override_cents: settings.rollover_enabled && random.chance(0.1) ? random.int(-20, 20) * 100 : null,
          logo_url: random.chance(0.3) ? `https://example.test/storage/v1/object/public/public/${plan.user}/pocket-logos/${index(pockets)}.png` : null,
          created_at: `${month}T08:00:00Z`, updated_at: `${month}T08:00:00Z` };
        pockets.push(pocket);
        if (random.chance(0.5)) amounts.push({ id: newId(), envelope_id: pocket.id, period_month: budget.period_month,
          amount_cents: random.int(0, 250) * 100, created_at: budget.created_at, updated_at: budget.updated_at });
        for (const category of categories) if (random.chance(0.9)) links.push({ id: newId(), envelope_id: pocket.id, category, created_at: budget.created_at });
      }
    }
  }

  const expenses = Array.from({ length: entries }, () => {
    const place = random.pick([null, null, home, home, trip, solo]);
    const user = random.pick(place === home ? [ana, ben] : place === trip ? [ana, ben, cleo] : place === solo ? [ana] : [ana, ben, cleo]);
    const income = random.chance(0.12);
    const template = random.chance(0.05);
    const day = new Date(Date.UTC(2026, 6, 25 + random.int(0, 175))).toISOString().slice(0, 10);
    const multiplier = income ? 0 : random.chance(0.06) ? -1 : random.chance(0.05) ? 0 : 1;
    return { id: newId(), user_id: user, household_id: place, date: day, amount_cents: random.int(1, 9000),
      currency: random.chance(0.05) ? random.pick(["GBP", "usd", null]) : random.pick(CURRENCIES), category: random.pick(CATEGORIES),
      raw_text: random.pick(["Bäcker", "スーパー", null]), type: income ? "income" : "expense",
      privacy_scope: random.pick(["full", "full", "full", "balances_only", "private"]),
      is_recurring: template, recurrence_rule: template ? { frequency: "monthly", interval: 1 } : null,
      deleted_at: random.chance(0.08) ? `${day}T10:00:00Z` : null,
      analytics_class: income ? "income" : multiplier === -1 ? "refund_or_reversal" : multiplier === 0 ? "transfer_out" : "consumer_spend",
      analytics_direction: income ? "in" : "out", analytics_is_final: !random.chance(0.04), analytics_spending_multiplier: multiplier,
      analytics_counts_toward_income: income, classification_source: "manual", classification_version: 2, classification_review_state: "not_required",
      provider_pending: false, sync_version: 0, user_overrides: {}, created_at: `${day}T09:00:00Z`, updated_at: `${day}T09:00:00Z` };
  });
  const assignments = [];
  const policies = [];
  for (const entry of expenses) {
    if (entry.is_recurring || !random.chance(0.12)) continue;
    const pocket = random.pick(pockets.filter((row) => row.household_id === entry.household_id && (entry.household_id || row.user_id === entry.user_id)));
    if (!pocket) continue;
    const decided = { expense_id: entry.id, owner_user_id: entry.user_id, household_id: entry.household_id, last_mutation_id: newId(),
      created_at: entry.created_at, updated_at: entry.updated_at };
    assignments.push({ id: newId(), ...decided, pocket_id: pocket.rollover_group_id, state: random.pick(["include", "include", "exclude", "automatic"]), revision: 1 });
    if (random.chance(0.4)) policies.push({ ...decided, mode: "explicit" });
  }

  // The rows as they are stored, without what the triggers would add to them.
  await db.exec("set session_replication_role = replica");
  await insert(db, "budgets", budgets);
  await insert(db, "budget_envelopes", pockets);
  await insert(db, "envelope_allocations", amounts);
  await insert(db, "envelope_category_links", links);
  await insert(db, "expenses", expenses);
  await insert(db, "pocket_transaction_assignments", assignments);
  await insert(db, "pocket_transaction_policies", policies);
  await insert(db, "currency_rate_daily", [
    { base_currency: "USD", rate_date: "2026-09-10", rates: { USD: 1, EUR: 0.9, GBP: 0.8, JPY: 150 }, source: "test", captured_at: "2026-09-10T00:00:00Z" },
    { base_currency: "USD", rate_date: "2026-11-20", rates: { USD: 1, EUR: 0.87, GBP: 0.77, JPY: 155 }, source: "test", captured_at: "2026-11-20T00:00:00Z" },
  ]);
  await db.exec("set session_replication_role = origin; analyze");
  return { ana, ben, cleo, home, trip, solo, scopes, budgets, pockets, expenses };
}

const index = (list) => list.length;

/** Pockets of `spaces` other Spaces, as every account finds them around it. */
export async function otherSpaces(db, spaces) {
  const owner = await createUser(db);
  await db.exec("set session_replication_role = replica");
  await db.query(`with space as (
      insert into public.households(id, name, owner_id, currency) select gen_random_uuid(), 'Other', $1, 'EUR' from generate_series(1, $2) returning id
    ), member as (
      insert into public.household_members(household_id, user_id, role) select id, $1, 'owner' from space
    ), budget as (
      insert into public.budgets(user_id, household_id, period_month, currency, total_budget_cents) select $1, id, '2026-12-01', 'EUR', 50000 from space returning id, household_id
    )
    insert into public.budget_envelopes(budget_id, user_id, household_id, name, currency, budget_amount_cents)
    select id, $1, household_id, 'Pocket ' || n, 'EUR', 5000 from budget cross join generate_series(1, 10) n`, [owner, spaces]);
  await db.exec("set session_replication_role = origin; analyze");
}

/** One month, or the error the client gets, as `version` answers it. */
export async function readMonth(db, { user, scope, household }, month, currency, { version = "v4", fallback = false, forecasts = false, as = user } = {}) {
  try {
    return (await asUser(db, as, `select public.get_pockets_month_${version}(p_user_id => $1, p_scope => $2, p_budget_month => $3,
      p_household_id => $4, p_currency => $5, p_include_projected_recurring => $6, p_allow_currency_fallback => $7) reply`,
    [user, scope, month, household, currency, forecasts, fallback]))[0].reply;
  } catch (error) {
    return { error: error.code, message: error.message };
  }
}
