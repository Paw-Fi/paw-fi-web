import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { actor, ok, refused, sharedSpace } from "./edge-http.mjs";

const today = new Date().toISOString().slice(0, 10);
const monthStart = `${today.slice(0, 7)}-01`;
const entry = (overrides = {}) => ({
  amount: 12.34, category: "groceries", currency: "EUR", date: today,
  accountId: null, categoryAlreadyResolved: true, idempotencyKey: randomUUID(), ...overrides,
});

test("regression: wallets-overview agrees with list-wallets and the ledger for the current month", { timeout: 180_000 }, async () => {
  const owner = await actor();
  const other = await actor();
  const eur = (await ok(owner, "save-wallet", { name: "Synthetic EUR", currency: "EUR", openingBalanceCents: 10_000 })).data;
  const usd = (await ok(owner, "save-wallet", { name: "Synthetic USD", currency: "USD", openingBalanceCents: 70_000 })).data;
  await ok(owner, "save-expense", entry({ accountId: eur.id }));
  await ok(owner, "save-income", entry({ accountId: eur.id, amount: 50, category: "salary" }));
  await ok(owner, "save-expense", entry({ accountId: usd.id, currency: "USD", amount: 99 }));
  await ok(owner, "save-expense", entry({ amount: 7 })); // unassigned: no wallet effect

  const request = { selectedCurrency: "eur", currentMonthStart: monthStart };
  for (const body of [{ currentMonthStart: monthStart }, { selectedCurrency: "EUR" }, { ...request, householdId: "x" }]) {
    await refused(owner, "wallets-overview", body, 400);
  }
  await refused(other, "wallets-overview", { ...request, householdId: await sharedSpace(owner) }, 403);

  const overview = await ok(owner, "wallets-overview", request);
  const text = JSON.stringify(overview);
  assert.equal(text.includes(usd.id), false, "a USD wallet is not part of an EUR overview");
  const month = overview.data.month_snapshots.find((snapshot) => snapshot.month_start === monthStart);
  assert.equal(month.income_total_cents, 5000);
  assert.equal(month.spent_total_cents, 1934, "month spending includes unassigned EUR spending");
  assert.equal(month.net_worth_cents, 13_766, "unassigned spending never changes a wallet balance");
  assert.deepEqual(month.wallet_balances, [{ wallet_id: eur.id, balance_cents: 13_766 }]);
  const listed = (await ok(owner, "list-wallets", { currency: "EUR" })).data.find(({ id }) => id === eur.id);
  assert.equal(listed.current_balance_cents, 13_766, "both wallet reads use the same ledger");

  const empty = await ok(other, "wallets-overview", request);
  assert.equal(JSON.stringify(empty).includes(eur.id), false);
});
