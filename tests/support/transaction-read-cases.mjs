// A deterministic transaction history and a set of read queries, shared by
// the tests of the transaction read contract and by the generator of the
// fixture the mobile app is tested against.
import { as, ids } from "./mobile-sync-postgres.mjs";

// Descriptions and merchants in several scripts: search has to fold case
// wherever a script has case, and match literally everywhere.
const descriptions = [
  "Lunch at cafe", "Train ticket", "Monthly rent", "Payroll", null,
  "Продукты на рынке", "Café crème", "東京メトロ 定期券", "قهوة الصباح", "100% cotton_shirt",
];
const merchants = ["Cafe Uno", "Rail Co", null, "Ελληνικό Καφέ", "Müller Bäckerei"];
const categories = ["food", "travel", "rent", "salary", "Fun", null];

/** Adds 420 transactions for Alice and Bob. No clock, no Math.random. */
export async function seedHistory(db) {
  let seed = 20261211;
  const next = (modulus) => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    // The low bits of this sequence repeat quickly; use the high ones.
    return Math.floor(seed / 65536) % modulus;
  };
  const pick = (values) => values[next(values.length)];
  for (let n = 1; n <= 420; n++) {
    const shared = next(5) === 0;
    const owner = shared ? pick([ids.alice, ids.bob]) : ids.alice;
    const income = next(8) === 0;
    const final = next(14) !== 0;
    const refund = !income && next(20) === 0;
    const day = next(760);
    const created = new Date(Date.UTC(2024, 10, 1) + day * 86400000 + n * 60000);
    await db.query(
      `insert into public.expenses(
         id, user_id, household_id, privacy_scope, date, amount_cents, currency,
         category, raw_text, merchant, account_id, type, analytics_class,
         analytics_is_final, analytics_spending_multiplier,
         analytics_counts_toward_income, created_at, updated_at)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$17)`,
      [
        `20000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
        owner,
        shared ? ids.shared : null,
        shared && owner === ids.bob && next(6) === 0 ? pick(["private", "balances_only"]) : "full",
        created.toISOString().slice(0, 10),
        100 + next(90000),
        pick(["EUR", "EUR", "USD", "SGD"]),
        pick(categories),
        pick(descriptions),
        pick(merchants),
        pick([ids.wallet, ids.wallet2, null]),
        income ? "income" : "expense",
        income ? "income" : refund ? "refund_or_reversal" : "consumer_spend",
        final,
        !final || income ? 0 : refund ? -1 : 1,
        final && income,
        created.toISOString(),
      ],
    );
  }
}

const query = (overrides = {}) => ({
  householdId: null,
  currency: null,
  currencies: null,
  category: null,
  accountId: null,
  includeUnassignedAccount: false,
  categories: null,
  type: "all",
  search: null,
  startDate: null,
  endDate: null,
  granularity: "yearly",
  ...overrides,
});

/** Reads whose result does not depend on the search rule. */
export const filterCases = {
  "personal, all time": query(),
  "personal, monthly buckets": query({ granularity: "monthly" }),
  "personal, one month by day": query({ startDate: "2026-03-01", endDate: "2026-03-31", granularity: "daily" }),
  "personal, quarter by week": query({ startDate: "2025-12-15", endDate: "2026-03-14", granularity: "weekly" }),
  "personal, one currency": query({ currency: "USD", currencies: ["USD"] }),
  "personal, two currencies": query({ currencies: ["EUR", "SGD"], granularity: "monthly" }),
  "personal, category": query({ category: "food" }),
  "personal, mixed-case category": query({ category: "fun" }),
  "personal, uncategorized": query({ category: "uncategorized" }),
  "personal, categories": query({ categories: ["travel", "rent"] }),
  "personal, expenses": query({ type: "expense" }),
  "personal, income": query({ type: "income" }),
  "personal, wallet": query({ accountId: ids.wallet2 }),
  "personal, wallet with unassigned": query({ accountId: ids.wallet2, includeUnassignedAccount: true }),
  "personal, other wallet": query({ accountId: ids.wallet }),
  "personal, wallet in one month": query({ accountId: ids.wallet2, startDate: "2026-11-01", endDate: "2026-11-30" }),
  "personal, wallet expenses": query({ accountId: ids.wallet, type: "expense" }),
  "shared space, all time": query({ householdId: ids.shared, granularity: "monthly" }),
  "shared space, one month": query({ householdId: ids.shared, startDate: "2026-01-01", endDate: "2026-01-31", granularity: "daily" }),
  "shared space, wallet": query({ householdId: ids.shared, accountId: ids.wallet }),
  "personal, empty range": query({ startDate: "2020-01-01", endDate: "2020-01-31" }),
};

/** Reads that exercise the search rule. */
export const searchCases = {
  "search, description": query({ search: "train" }),
  "search, other letter case": query({ search: "TRAIN tick" }),
  "search, merchant": query({ search: "rail co" }),
  "search, category": query({ search: "trav" }),
  "search, uncategorized": query({ search: "uncategor" }),
  "search, Cyrillic in upper case": query({ search: "ПРОДУКТЫ" }),
  "search, accented Latin in upper case": query({ search: "CAFÉ CRÈME" }),
  "search, Greek merchant in upper case": query({ search: "ΕΛΛΗΝΙΚΌ" }),
  "search, German merchant": query({ search: "müller" }),
  "search, Japanese": query({ search: "定期券" }),
  "search, Arabic": query({ search: "قهوة" }),
  "search, percent sign is literal": query({ search: "100%" }),
  "search, underscore is literal": query({ search: "cotton_shirt" }),
  "search, wildcard characters match nothing else": query({ search: "c_fe" }),
  "search, amount with decimals": query({ search: "4.5" }),
  "search, whole amount": query({ search: "123." }),
  "search, with a wallet": query({ search: "transfer", accountId: ids.wallet2 }),
  "search, in a shared space": query({ search: "rent", householdId: ids.shared }),
  "search, with a currency and dates": query({ search: "cafe", currency: "EUR", currencies: ["EUR"], startDate: "2025-01-01", endDate: "2026-12-31" }),
  "search, surrounding spaces": query({ search: "  payroll  " }),
  "search, no match": query({ search: "zzz-nothing" }),
};

const filters = (q) => [
  q.householdId, q.currency, q.currencies, q.category, q.accountId,
  q.includeUnassignedAccount, q.categories, q.type, q.search, q.startDate, q.endDate,
];

export async function readSummary(db, userId, q) {
  const [{ summary }] = await as(
    db,
    userId,
    "select public.get_user_transactions_summary_v2($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) as summary",
    [userId, ...filters(q), q.granularity],
  );
  return summary;
}

/**
 * Every page of a read, in order, as the reply items. [includeTransfers] is
 * what the mobile app asks for; other callers leave it off.
 */
export async function readPages(db, userId, q, pageSize = 200, includeTransfers = false) {
  const items = [];
  let cursor = { date: null, createdAt: null, id: null };
  for (let pages = 0; pages < 500; pages++) {
    const [{ payload }] = await as(
      db,
      userId,
      includeTransfers
        ? "select public.get_user_transactions_page_v6($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,true) as payload"
        : "select public.get_user_transactions_page_v6($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) as payload",
      [userId, ...filters(q), pageSize, cursor.date, cursor.createdAt, cursor.id],
    );
    items.push(...payload.items);
    if (!payload.has_more) return items;
    cursor = {
      date: payload.next_cursor.date,
      createdAt: payload.next_cursor.created_at,
      id: payload.next_cursor.id,
    };
  }
  throw new Error("page read did not end");
}
