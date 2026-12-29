import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { actor, literal, ok, refused, sharedSpace, sql, sqlJson, unwrap } from "./edge-http.mjs";

// Recurring series context against the disposable stack.
// list_recurring_series_lifecycle_context_v1 is read by Mobile's recurring
// list (recurring_providers.dart) with the signed-in user as p_actor_user_id
// and up to 100 series ids per call; it decides deletion eligibility, limit
// progress and the terms historical slots keep. Expected values follow
// 20261210120000_recurring_lifecycle.sql: has_history is any ledger row, any
// payment row, or any slot already due; scheduled_elapsed is the ordinal of
// the last due slot (limited series only); effective_terms only after a
// template edit recorded dated terms.
// "associate-recurring-series" has no Mobile or Desktop caller today. It joins a
// reconnected bank's new recurring template (replacement) to the series the
// user already manages (canonical) and pairs each imported bank payment with
// the payment the user recorded for that slot. Bank connections, accounts,
// templates and bank payments are seeded as the bank sync writes them
// (provider boundary, including the service-role reconciliation the sync
// runs); every user action goes through the Edge Functions the apps use.
// Owners have no preferred timezone, so due dates are UTC days.
// Edge endpoints exercised (register in backend-inventory.mjs): "save-expense",
// "update-expense", "save-wallet", "confirm-recurring-occurrence",
// "skip-recurring-occurrence", "recurring-lifecycle", "recurring-read",
// "delete-recurring-template", "associate-recurring-series",
// "households-create-invite", "households-accept-invite" (via sharedSpace).

const DAY = 86_400_000;
const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);
const today = () => isoDay(Date.now());
const addDays = (iso, days) => isoDay(Date.parse(`${iso}T00:00:00Z`) + days * DAY);
const firstOfMonth = (offset) => {
  const now = new Date(`${today()}T00:00:00Z`);
  return isoDay(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset, 1));
};

async function series(owner, { anchor, rule = {}, ...overrides }) {
  const { data } = await ok(owner, "save-expense", {
    amount: 30, category: "groceries", currency: "EUR", accountId: null, categoryAlreadyResolved: true,
    idempotencyKey: randomUUID(), date: anchor, isRecurring: true,
    recurrence_rule: { frequency: "monthly", interval: 1, anchor_date: anchor, ...rule }, ...overrides,
  });
  assert.equal(data.is_recurring, true);
  return data;
}
const confirmation = (recurringId, scheduled, overrides = {}) => ({
  recurringId, scheduledOccurrenceDate: scheduled, paidDate: scheduled, amount: 30, accountId: null,
  clientRecordId: randomUUID(), idempotencyKey: randomUUID(), ...overrides,
});

// Exactly what Mobile sends.
const context = async (caller, seriesIds, actorId = caller.id) => unwrap(await caller.client.rpc(
  "list_recurring_series_lifecycle_context_v1", { p_actor_user_id: actorId, p_series_ids: seriesIds }));
const entry = ({ history, elapsed = null, terms = null }) =>
  ({ has_history: history, can_delete: !history, scheduled_elapsed: elapsed, effective_terms: terms });
const termsOf = (row) => (row.effective_terms ?? []).map(({ through_date, amount_cents, currency, category, account_id }) =>
  [through_date, Number(amount_cents), currency, category, account_id]);

test("recurring-context: lifecycle context reports history, limit progress and dated terms for pending, confirmed, skipped, edited, stopped and replaced series", { timeout: 180_000 }, async () => {
  const owner = await actor();
  const other = await actor();
  const ahead = addDays(today(), 40);
  const [s3, s2, s1, s0, f2] = [-3, -2, -1, 0, 2].map(firstOfMonth);

  // Not started yet: nothing due, nothing recorded.
  const early = await series(owner, { anchor: ahead, rule: { occurrence_count: 3 } });
  const skipped = await series(owner, { anchor: ahead });
  const discarded = await series(owner, { anchor: ahead });
  // Four of six slots due (s-3 … s0, the newest on the 1st of this month).
  const limited = await series(owner, { anchor: s3, rule: { occurrence_count: 6 } });
  assert.equal(limited.recurrence_rule.end_date, f2, "the limit decides the end date");
  const stopped = await series(owner, { anchor: s2 });
  const edited = await series(owner, { anchor: s1 });
  const ordinary = (await ok(owner, "save-expense", {
    amount: 5, category: "groceries", currency: "EUR", date: today(), accountId: null,
    categoryAlreadyResolved: true, idempotencyKey: randomUUID(),
  })).data;
  const foreign = await series(other, { anchor: s3 });

  assert.deepEqual(await context(owner, [early.id, skipped.id, discarded.id, limited.id, stopped.id, edited.id]), {
    [early.id]: entry({ history: false, elapsed: 0 }),
    [skipped.id]: entry({ history: false }),
    [discarded.id]: entry({ history: false }),
    [limited.id]: entry({ history: true, elapsed: 4 }),
    [stopped.id]: entry({ history: true }),
    [edited.id]: entry({ history: true }),
  });

  // Paying the next slot early and skipping a future slot both make history;
  // a confirmation does not change how many slots are due.
  await ok(owner, "confirm-recurring-occurrence", confirmation(early.id, ahead, { paidDate: today() }));
  await ok(owner, "skip-recurring-occurrence", { recurringId: skipped.id, scheduledOccurrenceDate: ahead });
  await ok(owner, "confirm-recurring-occurrence", confirmation(limited.id, s0));
  // A series without history can be discarded and leaves the list.
  assert.deepEqual(await ok(owner, "delete-recurring-template", { recurringId: discarded.id }),
    { success: true, deleted: true, deletedOccurrenceTransactionCount: 0 });
  // A template edit keeps due slots on the terms they fell due under.
  await ok(owner, "update-expense", { expenseId: edited.id, updates: { amount_cents: 3500, category: "dining" } });
  await ok(owner, "recurring-lifecycle", { operation: "stop", recurringId: stopped.id });

  let read = await context(owner, [early.id, skipped.id, discarded.id, limited.id, stopped.id, edited.id,
    ordinary.id, foreign.id, randomUUID()]);
  assert.deepEqual(Object.keys(read).sort(), [early.id, skipped.id, limited.id, stopped.id, edited.id].sort(),
    "deleted, ordinary, unknown and another user's rows are never described");
  assert.deepEqual(read[early.id], entry({ history: true, elapsed: 0 }));
  assert.deepEqual(read[skipped.id], entry({ history: true }));
  assert.deepEqual(read[limited.id], entry({ history: true, elapsed: 4 }));
  assert.deepEqual(read[stopped.id], entry({ history: true }));
  assert.deepEqual([read[edited.id].has_history, read[edited.id].scheduled_elapsed, termsOf(read[edited.id])],
    [true, null, [[s0, 3000, "EUR", "groceries", null]]]);

  // The replacement budget and the context agree: 6 - 4 due = 2 slots remain.
  const budget = (await ok(owner, "recurring-read", { operation: "getReplacementBudget", recurringId: limited.id })).data;
  assert.deepEqual([budget.remaining_count, budget.occurrence_limited], [2, true]);
  const replacementId = randomUUID();
  const replaced = (await ok(owner, "recurring-lifecycle", {
    operation: "replace", recurringId: limited.id, replacementId, startDate: budget.first_start_date, frequency: "monthly", interval: 1,
  })).data;
  assert.deepEqual([replaced.replaced_end_date, replaced.remaining_occurrence_count, replaced.replacement_occurrence_count],
    [s0, 2, 2]);
  read = await context(owner, [limited.id, replacementId]);
  assert.deepEqual(read, {
    [limited.id]: entry({ history: true, elapsed: 4 }),
    [replacementId]: entry({ history: false, elapsed: 0 }),
  }, "the stopped original keeps its four due slots; the replacement has none yet");

  // Other users and oversized batches get nothing (Mobile sends at most 100).
  assert.deepEqual(await context(other, [limited.id, edited.id]), {});
  assert.deepEqual(await context(other, [limited.id, edited.id], owner.id), {}, "another user's id is not accepted");
  assert.deepEqual(await context(owner, [limited.id, ...Array.from({ length: 200 }, () => randomUUID())]), {});
  assert.equal((await context(owner, [limited.id, ...Array.from({ length: 199 }, () => randomUUID())]))[limited.id].has_history, true);
});

test("recurring-context: Space series context is visible to members only and follows member confirmations", { timeout: 180_000 }, async () => {
  const owner = await actor();
  const member = await actor();
  const stranger = await actor();
  const householdId = await sharedSpace(owner, [member]);
  const ahead = addDays(today(), 40);
  const due = await series(owner, { anchor: firstOfMonth(-1), householdId });
  const upcoming = await series(owner, { anchor: ahead, householdId, rule: { occurrence_count: 2 } });
  const personal = await series(owner, { anchor: firstOfMonth(-1) });
  const ids = [due.id, upcoming.id, personal.id];

  const expected = {
    [due.id]: entry({ history: true }),
    [upcoming.id]: entry({ history: false, elapsed: 0 }),
  };
  assert.deepEqual(await context(member, ids), expected, "a member sees the Space series, not the owner's personal one");
  assert.deepEqual(await context(owner, ids), { ...expected, [personal.id]: entry({ history: true }) });

  // A member pays the upcoming slot early: every member now sees its history.
  await ok(member, "confirm-recurring-occurrence", confirmation(upcoming.id, ahead, { paidDate: today() }));
  assert.deepEqual((await context(owner, [upcoming.id]))[upcoming.id], entry({ history: true, elapsed: 0 }));
  assert.deepEqual((await context(member, [upcoming.id]))[upcoming.id], entry({ history: true, elapsed: 0 }));

  assert.deepEqual(await context(stranger, ids), {});
  assert.deepEqual(await context(stranger, ids, owner.id), {});
  unwrap(await owner.client.from("household_members").delete().eq("household_id", householdId).eq("user_id", member.id));
  assert.deepEqual(await context(member, ids), {}, "a removed member loses the Space series");
  assert.deepEqual(Object.keys(await context(owner, ids)).sort(), [...ids].sort());
});

// The bank-sync side of a reconnect: the old connection is gone, the user's
// card wallet now follows a new bank account, and the bank reports the same
// bill as a new recurring stream with its own payment.
async function reconnectedBankFixture(owner) {
  const wallet = (await ok(owner, "save-wallet", { name: "Synthetic card", currency: "EUR", openingBalanceCents: 0 })).data;
  const spare = (await ok(owner, "save-wallet", { name: "Synthetic spare", currency: "EUR", openingBalanceCents: 0 })).data;
  const ids = {
    oldConnection: randomUUID(), oldBank: randomUUID(), newConnection: randomUUID(), newBank: randomUUID(),
    canonical: randomUUID(), replacement: randomUUID(), imported: randomUUID(), actual: randomUUID(),
    usdReplacement: randomUUID(), spareReplacement: randomUUID(),
  };
  const paymentKey = `synthetic-payment-${ids.imported}`;
  const user = literal(owner.id);
  const template = (id, bank, identity, { currency = "EUR", accountId = wallet.id, transactionIds = [] } = {}) => `(
    ${literal(id)}, ${user}, ${accountId ? literal(accountId) : "null"}, '2026-09-24', 11760, ${literal(currency)}, 'expense',
    'utilities', 'Synthetic Telecom', true,
    '{"frequency":"monthly","interval":1,"anchor_date":"2026-09-24","projection_enabled":false}'::jsonb,
    ${literal(JSON.stringify({ source: "plaid_recurring_template", provider: "plaid", bank_account_id: bank,
      template_identity: identity, transaction_ids: transactionIds }))}::jsonb,
    ${literal(`synthetic-bank-stream:${id}`)})`;
  const insertTemplates = (...rows) => sql(`insert into public.expenses (id, user_id, account_id, date, amount_cents,
    currency, type, category, merchant, is_recurring, recurrence_rule, provider_fields, idempotency_key) values ${rows.join(", ")}`);

  await sql(`
    insert into public.bank_connections (id, user_id, plaid_item_id, status, item_status, item_health_state)
    values (${literal(ids.oldConnection)}, ${user}, ${literal(`item-${ids.oldConnection}`)}, 'active', 'active', 'healthy');
    insert into public.bank_accounts (id, user_id, bank_connection_id, plaid_account_id, name, currency, type)
    values (${literal(ids.oldBank)}, ${user}, ${literal(ids.oldConnection)}, ${literal(`acct-${ids.oldBank}`)}, 'Synthetic card', 'EUR', 'credit');
  `);
  await insertTemplates(template(ids.canonical, ids.oldBank, "stream-old"));
  await sql(`update public.bank_connections set status = 'disabled', item_status = 'removed', removed_at = now()
    where id = ${literal(ids.oldConnection)}`);

  // The user recorded September's bill themselves while the bank was gone.
  const recorded = (await ok(owner, "confirm-recurring-occurrence", {
    recurringId: ids.canonical, scheduledOccurrenceDate: "2026-09-24", paidDate: "2026-09-24", amount: 117.6,
    accountId: wallet.id, clientRecordId: ids.actual, idempotencyKey: randomUUID(),
  })).data;
  assert.equal(recorded.transaction.id, ids.actual);

  await sql(`
    insert into public.bank_connections (id, user_id, plaid_item_id, status, item_status, item_health_state)
    values (${literal(ids.newConnection)}, ${user}, ${literal(`item-${ids.newConnection}`)}, 'active', 'active', 'healthy');
    insert into public.bank_accounts (id, user_id, bank_connection_id, plaid_account_id, name, currency, type)
    values (${literal(ids.newBank)}, ${user}, ${literal(ids.newConnection)}, ${literal(`acct-${ids.newBank}`)}, 'Synthetic card', 'EUR', 'credit');
    update public.accounts set linked_bank_account_id = ${literal(ids.newBank)} where id = ${literal(wallet.id)};
  `);
  await insertTemplates(
    template(ids.replacement, ids.newBank, "stream-new", { transactionIds: [paymentKey] }),
    template(ids.usdReplacement, ids.newBank, "stream-usd", { currency: "USD", accountId: null }),
    template(ids.spareReplacement, ids.newBank, "stream-spare", { accountId: spare.id }),
  );
  await sql(`insert into public.expenses (id, user_id, account_id, bank_account_id, provider, provider_transaction_id,
      date, amount_cents, currency, type, category, merchant, raw_provider_payload)
    values (${literal(ids.imported)}, ${user}, ${literal(wallet.id)}, ${literal(ids.newBank)}, 'plaid', ${literal(paymentKey)},
      '2026-09-23', 11760, 'EUR', 'expense', 'utilities', 'Synthetic Telecom',
      ${literal(JSON.stringify({ transaction_id: paymentKey, pending: false, amount: 117.6 }))}::jsonb)`);
  // The sync's own reconciliation (service role) links the payment to its new stream.
  await sql(`begin;
    select set_config('request.jwt.claims', '{"role":"service_role"}', true);
    select public.reconcile_bank_recurring_occurrences_v1(${user}, array[${literal(ids.replacement)}]::uuid[], null);
    commit;`);
  assert.deepEqual(await sqlJson(`select parent_recurring_id from public.expenses where id = ${literal(ids.imported)}`),
    [{ parent_recurring_id: ids.replacement }], "the bank payment belongs to the new stream before association");
  return { wallet, spare, ids, paymentKey };
}

const liveSlotPayments = (recurringId) => sqlJson(`select id, scheduled_occurrence_date::text as slot, date::text as date,
    amount_cents::int as cents, provider, bank_account_id, provider_transaction_id
  from public.expenses where parent_recurring_id = ${literal(recurringId)} and is_recurring is false and deleted_at is null
  order by id`);
const associations = (replacementId) => sqlJson(`select canonical_recurring_id from public.recurring_series_associations
  where replacement_recurring_id = ${literal(replacementId)}`);

test("recurring-context: associating a reconnected bank's series pairs its payment with the recorded slot once, is idempotent and refuses mismatched or foreign series and payments", { timeout: 180_000 }, async () => {
  const owner = await actor();
  const stranger = await actor();
  const { ids, paymentKey } = await reconnectedBankFixture(owner);
  const pair = { importedTransactionId: ids.imported, canonicalTransactionId: ids.actual };
  const request = (overrides = {}) => ({
    canonicalRecurringId: ids.canonical, replacementRecurringId: ids.replacement, paymentAssociations: [pair], ...overrides,
  });
  const before = await liveSlotPayments(ids.canonical);
  assert.deepEqual(before.map(({ id, slot, provider }) => [id, slot, provider]), [[ids.actual, "2026-09-24", null]]);

  const strangerBill = await series(stranger, { anchor: "2026-09-24", amount: 117.6, category: "utilities" });
  const strangerPayment = (await ok(stranger, "save-expense", {
    amount: 117.6, category: "utilities", currency: "EUR", date: "2026-09-23", accountId: null,
    categoryAlreadyResolved: true, idempotencyKey: randomUUID(),
  })).data;
  const unrelated = (await ok(owner, "save-expense", {
    amount: 117.6, category: "utilities", currency: "EUR", date: "2026-09-23", accountId: null,
    categoryAlreadyResolved: true, idempotencyKey: randomUUID(),
  })).data;
  const [manualA, manualB] = [await series(owner, { anchor: "2026-09-01" }), await series(owner, { anchor: "2026-09-02" })];

  // Refusals change nothing.
  assert.equal((await refused(null, "associate-recurring-series", request(), 401)).code, "UNAUTHORIZED");
  assert.equal((await refused(owner, "associate-recurring-series", request({ replacementRecurringId: ids.canonical }), 400)).code,
    "VALIDATION_ERROR");
  for (const [caller, body, status, code] of [
    [owner, request({ canonicalRecurringId: randomUUID() }), 404, "ASSOCIATION_NOT_FOUND"],
    [stranger, request(), 403, "ASSOCIATION_UNAUTHORIZED"],
    [owner, request({ replacementRecurringId: strangerBill.id }), 409, "ASSOCIATION_SCOPE_MISMATCH"],
    [owner, request({ canonicalRecurringId: manualA.id, replacementRecurringId: manualB.id, paymentAssociations: [] }), 409,
      "ASSOCIATION_INVALID_SERIES"],
    [owner, request({ replacementRecurringId: ids.usdReplacement, paymentAssociations: [] }), 409, "ASSOCIATION_SCOPE_MISMATCH"],
    [owner, request({ replacementRecurringId: ids.spareReplacement, paymentAssociations: [] }), 409, "ASSOCIATION_WALLET_MISMATCH"],
    // The bank payment falls in a slot the user already paid: it needs an explicit pair.
    [owner, request({ paymentAssociations: [] }), 409, "ASSOCIATION_PAYMENT_REVIEW_REQUIRED"],
    [owner, request({ paymentAssociations: [{ importedTransactionId: strangerPayment.id, canonicalTransactionId: ids.actual }] }), 409,
      "ASSOCIATION_PAYMENT_CONFLICT"],
    [owner, request({ paymentAssociations: [{ importedTransactionId: ids.imported, canonicalTransactionId: unrelated.id }] }), 409,
      "ASSOCIATION_PAYMENT_CONFLICT"],
  ]) {
    const body1 = await refused(caller, "associate-recurring-series", body, status);
    assert.deepEqual([body1.success, body1.code], [false, code]);
  }
  assert.deepEqual(await associations(ids.replacement), []);
  assert.deepEqual(await liveSlotPayments(ids.canonical), before);
  assert.deepEqual(await sqlJson(`select deleted_at is null as live, parent_recurring_id from public.expenses
    where id = ${literal(ids.imported)}`), [{ live: true, parent_recurring_id: ids.replacement }]);

  const result = await ok(owner, "associate-recurring-series", request());
  assert.deepEqual(result, { success: true, data: {
    canonicalRecurringId: ids.canonical, replacementRecurringId: ids.replacement,
    canonicalTransactionIds: [ids.actual], retiredTransactionIds: [ids.imported], duplicate: false,
  } });
  // A retry returns the stored result; a different mapping for it is refused.
  const retry = await ok(owner, "associate-recurring-series", request());
  assert.deepEqual(retry.data, { ...result.data, duplicate: true });
  assert.equal((await refused(owner, "associate-recurring-series", request({ paymentAssociations: [] }), 409)).code,
    "ASSOCIATION_RETRY_CONFLICT");
  assert.deepEqual(await associations(ids.replacement), [{ canonical_recurring_id: ids.canonical }]);

  // Exactly one payment for the slot: the user's own record, now carrying the
  // bank's identity and date. The duplicate bank row and the new stream retire.
  assert.deepEqual(await liveSlotPayments(ids.canonical), [{
    id: ids.actual, slot: "2026-09-24", date: "2026-09-23", cents: 11760, provider: "plaid",
    bank_account_id: ids.newBank, provider_transaction_id: paymentKey,
  }]);
  assert.deepEqual(await sqlJson(`select status, actual_transaction_id, paid_date::text as paid, amount_cents::int as cents
    from public.recurring_occurrences where recurring_id = ${literal(ids.canonical)}`),
  [{ status: "confirmed", actual_transaction_id: ids.actual, paid: "2026-09-23", cents: 11760 }]);
  assert.deepEqual(await sqlJson(`select id, deleted_reason, provider_transaction_id from public.expenses
    where id in (${literal(ids.imported)}, ${literal(ids.replacement)}) order by deleted_reason`), [
    { id: ids.imported, deleted_reason: "recurring_reconciled", provider_transaction_id: null },
    { id: ids.replacement, deleted_reason: "recurring_series_associated", provider_transaction_id: null },
  ]);
  const feed = unwrap(await owner.client.rpc("get_user_transactions_page_v6", {
    p_user_id: owner.id, p_currencies: ["EUR"], p_start_date: "2026-09-20", p_end_date: "2026-09-30",
  })).items.map(({ id }) => id).filter((id) => [ids.actual, ids.imported, unrelated.id].includes(id));
  assert.deepEqual(feed.sort(), [ids.actual, unrelated.id].sort(), "the bill shows once in the feed");

  // The series list keeps the canonical series with its history; the retired stream is gone.
  assert.deepEqual(await context(owner, [ids.canonical, ids.replacement]), { [ids.canonical]: entry({ history: true }) });
});

test("recurring-context: Space series association is refused to plain members and strangers before any change", { timeout: 180_000 }, async () => {
  const owner = await actor();
  const member = await actor();
  const stranger = await actor();
  const householdId = await sharedSpace(owner, [member]);
  const canonical = await series(owner, { anchor: "2026-09-01", householdId });
  const replacement = await series(owner, { anchor: "2026-09-02", householdId });
  const body = { canonicalRecurringId: canonical.id, replacementRecurringId: replacement.id, paymentAssociations: [] };
  // Only the owner or an admin may associate a Space series.
  assert.equal((await refused(member, "associate-recurring-series", body, 403)).code, "ASSOCIATION_UNAUTHORIZED");
  assert.equal((await refused(stranger, "associate-recurring-series", body, 403)).code, "ASSOCIATION_UNAUTHORIZED");
  // The owner passes authorization; manual series are not bank series.
  assert.equal((await refused(owner, "associate-recurring-series", body, 409)).code, "ASSOCIATION_INVALID_SERIES");
  assert.deepEqual(await associations(replacement.id), []);
  assert.deepEqual(await context(member, [canonical.id, replacement.id]), {
    [canonical.id]: entry({ history: true }), [replacement.id]: entry({ history: true }),
  });
});
