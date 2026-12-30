// A connected bank in the real schema: accounts, bank rows and syncs, stored
// the way plaid-sync-transactions stores them.
import { createUser, newId } from "../full-schema-postgres.mjs";

export const rows = async (db, sql, params) =>
  (await db.query(sql, params)).rows;

/** A bank link with one active account per entry of `accounts`. */
export async function bankLink(
  db,
  { user, household = null, accounts = [{}], ...fields } = {},
) {
  const id = newId();
  const userId = user ?? (await createUser(db));
  const columns = {
    id,
    user_id: userId,
    household_id: household,
    provider: "plaid",
    plaid_item_id: `item-${id}`,
    provider_item_id: `item-${id}`,
    status: "active",
    item_status: "active",
    item_health_state: "healthy",
    ...fields,
  };
  const names = Object.keys(columns);
  await db.query(
    `insert into public.bank_connections(${names}) values (${names.map((_, index) => `$${index + 1}`)})`,
    Object.values(columns),
  );
  const stored = [];
  for (const [index, account] of accounts.entries()) {
    const accountId = newId();
    await db.query(
      `insert into public.bank_accounts(id, user_id, bank_connection_id, provider, plaid_account_id,
        provider_account_id, name, currency, type, subtype, status, provider_balance_current_cents)
      values ($1, $2, $3, 'plaid', $4, $4, $5, $6, $7, $8, $9, 100000)`,
      [
        accountId,
        userId,
        id,
        `plaid-${accountId}`,
        account.name ?? `Account ${index + 1}`,
        account.currency ?? "USD",
        account.type ?? "depository",
        account.subtype ?? "checking",
        account.status ?? "active",
      ],
    );
    stored.push(accountId);
  }
  return { id, user: userId, household, accounts: stored };
}

/** One bank row as the sync hands it to the database. */
export function bankRow(
  link,
  account,
  { cents, date, income = false, pfc, ...fields },
) {
  const transactionId = fields.transactionId ?? `txn-${newId()}`;
  const currency = fields.currency ?? "USD";
  const payload = {
    transaction_id: transactionId,
    amount: (income ? -cents : cents) / 100,
    iso_currency_code: currency,
    date,
    name: fields.name ?? "Synthetic payment",
    pending: fields.pending ?? false,
    ...(pfc && {
      personal_finance_category: {
        primary: pfc.primary,
        detailed: pfc.detailed ?? `${pfc.primary}_OTHER`,
        confidence_level: pfc.confidence ?? "HIGH",
        version: "v2",
      },
    }),
    ...(fields.code && { transaction_code: fields.code }),
    ...(fields.counterparties && {
      counterparty_types: fields.counterparties,
    }),
  };
  return {
    id: fields.id ?? newId(),
    user_id: link.user,
    bank_account_id: account,
    provider: "plaid",
    provider_transaction_id: transactionId,
    amount_cents: cents,
    currency,
    date,
    type: income ? "income" : "expense",
    category: "other",
    raw_text: payload.name,
    merchant: fields.merchant ?? null,
    source: "bank",
    raw_provider_payload: payload,
    is_recurring: false,
    household_id: link.household,
    account_id: null,
    normalized_amount_cents: cents,
    base_currency: currency,
    fx_rate: 1,
    analytics_class: "unknown",
    analytics_direction: "none",
    analytics_is_final: !payload.pending,
    analytics_spending_multiplier: 0,
    analytics_counts_toward_income: false,
    classification_source: "plaid_pfc_v2",
    classification_version: 2,
    classification_review_state: "not_required",
    provider_pending: payload.pending,
    provider_fields: {
      raw_provider_payload: payload,
      bank_account_id: account,
    },
    user_overrides: {},
    sync_version: 1,
    provider_sync_cursor_generation: 0,
  };
}

/** The start of a sync: its audit row and its lock. */
export async function startSync(db, link) {
  // PGlite's clock counts in milliseconds: what came before this sync must not
  // carry the time of its start.
  await db.query("select pg_sleep(0.003)");
  const [{ id: audit }] = await rows(
    db,
    `insert into public.bank_sync_audit(bank_connection_id, triggered_by, sync_scope, status)
    values ($1, $2, 'manual', 'running') returning id`,
    [link.id, link.user],
  );
  const lock = newId();
  const [{ locked }] = await rows(
    db,
    "select public.acquire_bank_sync_lock_v2($1, $2, 900, 'plaid-sync') as locked",
    [link.id, lock],
  );
  const [{ cursor_generation: generation }] = await rows(
    db,
    "select cursor_generation from public.bank_connections where id = $1",
    [link.id],
  );
  return { audit, lock, locked, generation };
}

/** What a sync stores at its end; `endSync` gives the lock back. */
export async function applySync(
  db,
  link,
  sync,
  {
    inserts = [],
    updates = [],
    removed = [],
    accounts = [],
    ready = true,
  } = {},
) {
  const [{ result }] = await rows(
    db,
    `select public.apply_plaid_sync_batch_v2($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, '{}', '[]', '{}', $11, false, $12, $13) as result`,
    [
      link.user,
      link.id,
      sync.generation,
      `cursor-${sync.generation + 1}`,
      JSON.stringify(inserts),
      JSON.stringify(updates),
      removed,
      removed.length ? link.accounts : [],
      link.accounts,
      JSON.stringify(accounts),
      ready,
      sync.lock,
      sync.audit,
    ],
  );
  return result;
}

export const endSync = (db, link, sync) =>
  db.query("select public.release_bank_sync_lock_v2($1, $2)", [
    link.id,
    sync.lock,
  ]);

/** One whole sync that found `batch`. */
export async function sync(db, link, batch) {
  const started = await startSync(db, link);
  const result = await applySync(db, link, started, batch);
  await endSync(db, link, started);
  return result;
}

export const storedLink = async (db, link) =>
  (
    await rows(db, "select * from public.bank_connections where id = $1", [
      link.id,
    ])
  )[0];
