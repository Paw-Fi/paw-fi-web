// Scripted RPC fixture for the Edge handler's wire contract.
// The SQL itself is exercised by siri-spending-snapshot-postgres.test.mjs.
export function siriSpendingFixture(transactions, args, isPortfolio = false) {
  const {
    p_actor: actor, p_space: space, p_start: start, p_end: end,
    p_budget_end: budgetEnd, p_currency: currency,
  } = args;
  const groups = new Map();
  for (const row of transactions) {
    if (row.household_id !== space || row.analytics_is_final !== true ||
        row.deleted_at !== null || row.date < start ||
        (row.date > end && (!budgetEnd || row.date > budgetEnd)) ||
        (currency && row.currency !== currency) ||
        (row.user_id !== actor && (!space || isPortfolio || row.privacy_scope !== "full")) ||
        row.analytics_spending_multiplier === 0 || row.amount_cents === 0) continue;
    const category = row.category?.trim().toLowerCase() || "other";
    const key = JSON.stringify([row.currency, category]);
    const group = groups.get(key) ?? {
      currency: row.currency, category, valid: true,
      transaction_count: 0, spending_cents: 0n, cycle_cents: 0n,
    };
    if (![-1, 1].includes(row.analytics_spending_multiplier) ||
        (typeof row.amount_cents !== "bigint" && !Number.isInteger(row.amount_cents))) {
      group.valid = false;
    } else {
      const amount = BigInt(row.amount_cents);
      const cents = (amount < 0n ? -amount : amount) * BigInt(row.analytics_spending_multiplier);
      group.cycle_cents += cents;
      if (row.date <= end) {
        group.spending_cents += cents;
        group.transaction_count += 1;
      }
    }
    groups.set(key, group);
  }
  return {
    error: null,
    data: [...groups.values()].map((row) => ({
      ...row, spending_cents: String(row.spending_cents), cycle_cents: String(row.cycle_cents),
    })),
  };
}
