import { type SupabaseClient as SupabaseJsClient } from "https://esm.sh/@supabase/supabase-js@2.39.7";
import { withTransientBankReadRetry } from "./bank-retry.ts";
import { resolvePlaidCountryCode } from "./plaid-country.ts";
import {
  type BankExpenseMutationRecord,
  buildBankExpenseMutationPlan,
  type ExistingExpenseProjectionRow,
} from "./bank-expense-projection.ts";
import {
  type ExpenseUpsertInput,
  mapPlaidTransactionToExpense,
  PLAID_PROVIDER,
  PlaidAccount,
  PlaidTransaction,
} from "./plaid-client.ts";

export type SupabaseClient = SupabaseJsClient;

export interface UpsertAccountsParams {
  supabase: SupabaseClient;
  userId: string;
  bankConnectionId: string;
  accounts: PlaidAccount[];
  reactivateExistingAccounts?: boolean;
}

export interface UpsertAccountsResult {
  records: BankAccountRecord[];
  allRecords: BankAccountRecord[];
}

export interface BankAccountRecord {
  id: string;
  plaid_account_id: string;
  provider_account_id: string;
  name: string;
  currency: string;
  mask?: string | null;
  type?: string | null;
  subtype?: string | null;
  status?: string | null;
  provider_balance_current_cents?: number | null;
  provider_balance_available_cents?: number | null;
  provider_balance_limit_cents?: number | null;
  provider_balance_updated_at?: string | null;
}

interface BankAccountRecordWithStatus extends BankAccountRecord {
  status?: string | null;
}

function activeBankAccountRecords(
  rows: BankAccountRecordWithStatus[],
): BankAccountRecord[] {
  return rows
    .filter((row) => (row.status ?? "active") === "active")
    .map(({ status: _status, ...record }) => record);
}

export interface PreparedPlaidAccounts {
  payload: Array<Record<string, unknown>>;
  records: BankAccountRecord[];
  allRecords: BankAccountRecord[];
}

export interface LinkedWalletRecord {
  id: string;
  household_id: string | null;
  name: string;
  icon: string;
  color: string;
  logo_url: string | null;
  currency: string;
  opening_balance_cents: number;
  goal_amount_cents: number | null;
  is_default: boolean;
  exclude_from_analytics: boolean;
  linked_bank_account_id: string | null;
}

export interface PersistTransactionsParams {
  supabase: SupabaseClient;
  userId: string;
  bankAccountId: string;
  householdId?: string | null;
  accountId?: string | null;
  accountCurrency: string;
  accountType?: string | null;
  transactions: PlaidTransaction[];
  cursorGeneration?: number;
  hideNewTransactions?: boolean;
  /** Earlier links of this bank account, and until when they imported it. */
  previousBankAccountIds?: string[];
  historyImportedThrough?: string | null;
  onProgress?: () => Promise<void>;
}

export interface ExpensePreview {
  id: string;
  provider_transaction_id: string;
  amount_cents: number;
  currency: string;
  date: string;
  type: "expense" | "income";
  category: string | null;
  raw_text: string | null;
  merchant?: string | null;
  is_recurring: boolean;
  recurrence_rule: Record<string, unknown> | null;
  created_at: string;
  updated_at: string | null;
  bank_account_id: string;
  account_id?: string | null;
  user_id?: string | null;
  household_id?: string | null;
  contact_id?: string | null;
}

export interface PlaidRecurringTemplateCandidate {
  idempotencyKey: string;
  userId: string;
  householdId: string | null;
  accountId: string | null;
  bankAccountId: string;
  amountCents: number;
  currency: string;
  date: string;
  type: "expense" | "income";
  category: string | null;
  rawText: string | null;
  merchant: string | null;
  structuredMerchant: string | null;
  recurrenceRule: Record<string, unknown>;
  providerFields: Record<string, unknown>;
}

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function sanitizeOptionalUuid(value?: string | null): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  return UUID_REGEX.test(trimmed) ? trimmed : null;
}

export async function upsertBankConnection(params: {
  supabase: SupabaseClient;
  userId: string;
  provider: string;
  providerItemId: string;
  duplicateGroupKey?: string | null;
  accessTokenEncrypted: string;
  refreshTokenEncrypted?: string | null;
  expiresAt?: string | null;
  countryCode?: string | null;
  idempotencyKey?: string | null;
  householdId?: string | null;
  metadata?: Record<string, unknown> | null;
  actorUserId?: string;
}): Promise<{ connectionId: string; isNewConnection: boolean }> {
  const normalizedCountryCode =
    resolvePlaidCountryCode({
      requestedCountryCode: params.countryCode,
    }) ?? null;

  const selectExisting = async () => {
    const { data, error } = await params.supabase
      .from("bank_connections")
      .select("id, metadata, country_code, household_id")
      .eq("user_id", params.userId)
      .eq("provider", params.provider)
      .eq("provider_item_id", params.providerItemId)
      .maybeSingle();

    if (error) {
      throw error;
    }

    return data as {
      id: string;
      country_code?: string | null;
      household_id?: string | null;
      metadata?: Record<string, unknown> | null;
    } | null;
  };

  const existing = await selectExisting();
  if (existing?.id) {
    const existingHouseholdId = existing.household_id ?? null;
    const requestedHouseholdId = params.householdId ?? null;
    if (existingHouseholdId !== requestedHouseholdId) {
      throw new Error("Bank connection already belongs to a different space");
    }

    const mergedMetadata = {
      ...(existing.metadata || {}),
      ...(params.metadata || {}),
    };

    if (params.actorUserId) {
      const { data: updated, error } = await params.supabase.rpc(
        "reactivate_plaid_connection_v1",
        {
          p_actor_user_id: params.actorUserId,
          p_connection_id: existing.id,
          p_household_id: requestedHouseholdId,
          p_access_token_encrypted: params.accessTokenEncrypted,
          p_refresh_token_encrypted: params.refreshTokenEncrypted ?? null,
          p_expires_at: params.expiresAt ?? null,
          p_country_code: normalizedCountryCode,
          p_duplicate_group_key: params.duplicateGroupKey ?? null,
          p_idempotency_key: params.idempotencyKey ?? null,
          p_metadata: mergedMetadata,
        },
      );
      if (error) throw error;
      if (updated !== true) throw new Error("Plaid connection was not updated");
      return { connectionId: existing.id, isNewConnection: false };
    }

    const { error } = await params.supabase
      .from("bank_connections")
      .update({
        access_token_encrypted: params.accessTokenEncrypted,
        plaid_access_token_encrypted: params.accessTokenEncrypted,
        refresh_token_encrypted:
          params.refreshTokenEncrypted === undefined
            ? undefined
            : params.refreshTokenEncrypted,
        expires_at:
          params.expiresAt === undefined ? undefined : params.expiresAt,
        country_code:
          resolvePlaidCountryCode({
            requestedCountryCode: normalizedCountryCode,
            connectionCountryCode: existing.country_code,
          }) ?? null,
        duplicate_group_key: params.duplicateGroupKey || undefined,
        idempotency_key: params.idempotencyKey || undefined,
        status: "active",
        metadata: mergedMetadata,
        updated_at: new Date().toISOString(),
      })
      .eq("id", existing.id);

    if (error) {
      throw error;
    }

    return {
      connectionId: existing.id,
      isNewConnection: false,
    };
  }

  const payload = {
    user_id: params.userId,
    provider: params.provider,
    provider_item_id: params.providerItemId,
    plaid_item_id: params.providerItemId,
    access_token_encrypted: params.accessTokenEncrypted,
    plaid_access_token_encrypted: params.accessTokenEncrypted,
    refresh_token_encrypted: params.refreshTokenEncrypted || null,
    expires_at: params.expiresAt || null,
    status: "active",
    country_code: normalizedCountryCode,
    duplicate_group_key: params.duplicateGroupKey || null,
    idempotency_key: params.idempotencyKey || null,
    household_id: params.householdId || null,
    metadata: params.metadata || {},
  };

  const { data, error } = await params.supabase
    .from("bank_connections")
    .insert(payload)
    .select("id")
    .single();

  if (!error && data?.id) {
    return {
      connectionId: data.id as string,
      isNewConnection: true,
    };
  }

  const retry = await selectExisting();
  if (!retry?.id) {
    throw error;
  }

  const retryHouseholdId = retry.household_id ?? null;
  const requestedHouseholdId = params.householdId ?? null;
  if (retryHouseholdId !== requestedHouseholdId) {
    throw new Error("Bank connection already belongs to a different space");
  }

  const mergedMetadata = {
    ...(retry.metadata || {}),
    ...(params.metadata || {}),
  };

  if (params.actorUserId) {
    const { data: updated, error } = await params.supabase.rpc(
      "reactivate_plaid_connection_v1",
      {
        p_actor_user_id: params.actorUserId,
        p_connection_id: retry.id,
        p_household_id: requestedHouseholdId,
        p_access_token_encrypted: params.accessTokenEncrypted,
        p_refresh_token_encrypted: params.refreshTokenEncrypted ?? null,
        p_expires_at: params.expiresAt ?? null,
        p_country_code: normalizedCountryCode,
        p_duplicate_group_key: params.duplicateGroupKey ?? null,
        p_idempotency_key: params.idempotencyKey ?? null,
        p_metadata: mergedMetadata,
      },
    );
    if (error) throw error;
    if (updated !== true) throw new Error("Plaid connection was not updated");
    return { connectionId: retry.id, isNewConnection: false };
  }

  const { error: retryError } = await params.supabase
    .from("bank_connections")
    .update({
      access_token_encrypted: params.accessTokenEncrypted,
      plaid_access_token_encrypted: params.accessTokenEncrypted,
      refresh_token_encrypted:
        params.refreshTokenEncrypted === undefined
          ? undefined
          : params.refreshTokenEncrypted,
      expires_at: params.expiresAt === undefined ? undefined : params.expiresAt,
      country_code:
        resolvePlaidCountryCode({
          requestedCountryCode: normalizedCountryCode,
          connectionCountryCode: retry.country_code,
        }) ?? null,
      duplicate_group_key: params.duplicateGroupKey || undefined,
      idempotency_key: params.idempotencyKey || undefined,
      status: "active",
      metadata: mergedMetadata,
      updated_at: new Date().toISOString(),
    })
    .eq("id", retry.id);

  if (retryError) {
    throw retryError;
  }

  return {
    connectionId: retry.id,
    isNewConnection: false,
  };
}

export async function loadLinkedWalletsForBankAccounts(params: {
  supabase: SupabaseClient;
  userId: string;
  targetHouseholdId?: string | null;
  bankAccountIds: string[];
}): Promise<Map<string, LinkedWalletRecord>> {
  const bankAccountIds = Array.from(
    new Set(params.bankAccountIds.filter((value) => value.trim().length > 0)),
  );
  if (!bankAccountIds.length) {
    return new Map<string, LinkedWalletRecord>();
  }

  const { data: bankAccountRows, error: bankAccountError } =
    await params.supabase
      .from("bank_accounts")
      .select("id, currency")
      .in("id", bankAccountIds);

  if (bankAccountError) {
    throw bankAccountError;
  }

  const bankCurrencyById = new Map<string, string>();
  for (const row of (bankAccountRows || []) as Array<{
    id?: string | null;
    currency?: string | null;
  }>) {
    const id = row.id?.trim();
    const currency = row.currency?.trim().toUpperCase();
    if (id && currency) {
      bankCurrencyById.set(id, currency);
    }
  }

  let query = params.supabase
    .from("accounts")
    .select(
      "id, household_id, name, icon, color, logo_url, currency, opening_balance_cents, goal_amount_cents, is_default, exclude_from_analytics, linked_bank_account_id",
    )
    .eq("is_archived", false)
    .in("linked_bank_account_id", bankAccountIds);

  if (params.targetHouseholdId) {
    query = query.eq("household_id", params.targetHouseholdId);
  } else {
    query = query.eq("user_id", params.userId).is("household_id", null);
  }

  const { data, error } = await query;
  if (error) {
    throw error;
  }

  const linkedWallets = new Map<string, LinkedWalletRecord>();
  for (const row of (data || []) as LinkedWalletRecord[]) {
    if (!row.linked_bank_account_id) continue;
    const bankCurrency = bankCurrencyById.get(row.linked_bank_account_id);
    if (bankCurrency !== row.currency.trim().toUpperCase()) continue;
    linkedWallets.set(row.linked_bank_account_id, row);
  }

  return linkedWallets;
}

const RECONNECT_OVERLAP_DAYS = 14;
const PENDING_POST_DAYS = 10;
const EXISTING_EXPENSE_COLUMNS =
  "id, provider_transaction_id, deleted_at, deleted_reason, provider_deleted_at, sync_version, user_overrides, amount_cents, currency, date, type, category, merchant, merchant_structured_name, raw_text, bank_account_id, account_id, household_id, split_group_id, is_recurring, recurrence_rule, analytics_class, classification_source";

interface ExpenseUpsertRecord extends ExpenseUpsertInput {
  id?: string;
}

interface SupabaseErrorLike {
  code?: string | null;
}

const PROVIDER_TRANSACTION_LOOKUP_BATCH_SIZE = 75;

function normalizeCurrency(
  record: ExpenseUpsertRecord,
  accountCurrency: string | null,
): { record: ExpenseUpsertRecord; mismatch: boolean } {
  if (!accountCurrency || record.currency === accountCurrency) {
    return { record, mismatch: false };
  }

  return {
    record: {
      ...record,
      account_id: null,
      base_currency: accountCurrency,
      fx_rate: record.fx_rate ?? 1,
      normalized_amount_cents: record.amount_cents,
    },
    mismatch: true,
  };
}

async function upsertPlaidRecurringTemplates(params: {
  supabase: SupabaseClient;
  candidates: PlaidRecurringTemplateCandidate[];
}): Promise<void> {
  const selectExistingTemplate = async (
    candidate: PlaidRecurringTemplateCandidate,
  ) => {
    return await withTransientBankReadRetry(
      async () => {
        // Build a fresh query for each retry; PostgREST builders are single-use.
        let existingQuery = params.supabase
          .from("expenses")
          .select(
            "id, user_id, date, account_id, contact_id, amount_cents, currency, category, raw_text, merchant, source, type, is_recurring, recurrence_rule, household_id, provider, bank_account_id, provider_transaction_id, idempotency_key, deleted_at, deleted_reason, provider_fields, user_overrides",
          )
          .eq("user_id", candidate.userId)
          .eq("idempotency_key", candidate.idempotencyKey)
          .limit(1);

        existingQuery = candidate.householdId
          ? existingQuery.eq("household_id", candidate.householdId)
          : existingQuery.is("household_id", null);

        const { data, error } = await existingQuery;
        if (error) throw error;
        return data?.[0] as PlaidRecurringTemplateRow | undefined;
      },
      {
        maxRetries: 2,
        initialDelayMs: 250,
        maxDelayMs: 1000,
      },
    );
  };

  const updateExistingTemplate = async (
    existing: PlaidRecurringTemplateRow,
    payload: Record<string, unknown>,
  ) => {
    const { error } = await params.supabase
      .from("expenses")
      .update(payload)
      .eq("id", existing.id);
    if (error) throw error;
  };

  for (const candidate of params.candidates) {
    const existing = await selectExistingTemplate(candidate);
    const date = candidate.date;
    const accountId = candidate.accountId || existing?.account_id || null;
    const recurrenceRule = {
      ...candidate.recurrenceRule,
      anchor_date: date,
    };
    const payload = {
      user_id: candidate.userId,
      household_id: candidate.householdId,
      account_id: accountId,
      contact_id: null,
      amount_cents: candidate.amountCents,
      currency: candidate.currency,
      category: candidate.category,
      date,
      raw_text: candidate.rawText,
      merchant: candidate.merchant,
      merchant_structured_name: candidate.structuredMerchant,
      source: candidate.merchant || candidate.rawText,
      type: candidate.type,
      is_recurring: true,
      recurrence_rule: recurrenceRule,
      provider: null,
      bank_account_id: null,
      provider_transaction_id: null,
      idempotency_key: candidate.idempotencyKey,
      deleted_at: null,
      deleted_reason: null,
      provider_fields: {
        ...candidate.providerFields,
        account_id: accountId,
        template_fields: {
          account_id: accountId,
          amount_cents: candidate.amountCents,
          currency: candidate.currency,
          category: candidate.category,
          date,
          raw_text: candidate.rawText,
          merchant: candidate.merchant,
          merchant_structured_name: candidate.structuredMerchant,
          source: candidate.merchant || candidate.rawText,
          type: candidate.type,
          is_recurring: true,
          recurrence_rule: recurrenceRule,
          household_id: candidate.householdId,
        },
      },
      updated_at: new Date().toISOString(),
    };

    if (existing?.id) {
      const mergedPayload = mergePlaidRecurringTemplatePayload(
        existing,
        payload,
      );
      if (mergedPayload) {
        await updateExistingTemplate(existing, mergedPayload);
      }
      continue;
    }

    const { error } = await params.supabase.from("expenses").insert({
      ...payload,
      created_at: new Date().toISOString(),
    });
    if (error) {
      if ((error as SupabaseErrorLike).code !== "23505") throw error;
      const racedExisting = await selectExistingTemplate(candidate);
      if (!racedExisting?.id) throw error;
      const mergedPayload = mergePlaidRecurringTemplatePayload(
        racedExisting,
        payload,
      );
      if (mergedPayload) {
        await updateExistingTemplate(racedExisting, mergedPayload);
      }
    }
  }
}

interface PlaidRecurringTemplateRow extends Record<string, unknown> {
  id: string;
  date?: string | null;
  account_id?: string | null;
  deleted_at?: string | null;
  deleted_reason?: string | null;
  provider_fields?: Record<string, unknown> | null;
  user_overrides?: Record<string, unknown> | null;
}

const PLAID_RECURRING_TEMPLATE_VISIBLE_FIELDS = [
  "account_id",
  "amount_cents",
  "currency",
  "category",
  "date",
  "raw_text",
  "merchant",
  "source",
  "type",
  "is_recurring",
  "recurrence_rule",
  "household_id",
] as const;

const PLAID_RECURRING_TEMPLATE_PERSISTED_FIELDS = [
  ...PLAID_RECURRING_TEMPLATE_VISIBLE_FIELDS,
  "user_id",
  "contact_id",
  "provider",
  "bank_account_id",
  "provider_transaction_id",
  "idempotency_key",
  "deleted_at",
  "deleted_reason",
  "provider_fields",
] as const;

function sameJsonValue(left: unknown, right: unknown): boolean {
  return (
    JSON.stringify(normalizeJsonValue(left)) ===
    JSON.stringify(normalizeJsonValue(right))
  );
}

function normalizeJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((nestedValue) =>
      nestedValue === undefined ? null : normalizeJsonValue(nestedValue),
    );
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, nestedValue]) => nestedValue !== undefined)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, nestedValue]) => [key, normalizeJsonValue(nestedValue)]),
    );
  }
  return value ?? null;
}

export function mergePlaidRecurringTemplatePayload(
  existing: PlaidRecurringTemplateRow,
  providerPayload: Record<string, unknown>,
): Record<string, unknown> | null {
  if (existing.deleted_reason === "user_deleted") {
    return null;
  }
  if (
    existing.deleted_at &&
    existing.deleted_reason !== "provider_recurring_retired" &&
    existing.deleted_reason !== "provider_inference_retired"
  ) {
    return null;
  }

  const previousProviderFields = existing.provider_fields || {};
  const previousTemplateFields =
    previousProviderFields.template_fields &&
    typeof previousProviderFields.template_fields === "object"
      ? (previousProviderFields.template_fields as Record<string, unknown>)
      : null;
  const userOverrides = existing.user_overrides || {};
  const merged = { ...providerPayload };
  const providerFields = (providerPayload.provider_fields ?? {}) as Record<
    string,
    unknown
  >;
  const categoryProjectionChanged =
    providerPayload.category !== existing.category &&
    typeof providerFields.legacy_category === "string" &&
    previousTemplateFields?.category === providerFields.legacy_category &&
    (previousProviderFields.legacy_category === undefined ||
      previousProviderFields.legacy_category ===
        providerFields.legacy_category);
  const previousRule = existing.recurrence_rule as Record<
    string,
    unknown
  > | null;
  const nextRule = providerPayload.recurrence_rule as Record<
    string,
    unknown
  > | null;
  if (
    previousRule?.frequency === nextRule?.frequency &&
    (previousRule?.interval ?? 1) === (nextRule?.interval ?? 1) &&
    typeof previousRule?.anchor_date === "string" &&
    typeof existing.date === "string"
  ) {
    // Bank payment/prediction dates are evidence, not a new nominal schedule.
    merged.date = existing.date;
    merged.recurrence_rule = {
      ...nextRule,
      anchor_date: previousRule.anchor_date,
    };
    const fields = (providerPayload.provider_fields ?? {}) as Record<
      string,
      unknown
    >;
    merged.provider_fields = {
      ...fields,
      template_fields: {
        ...((fields.template_fields as Record<string, unknown>) ?? {}),
        date: existing.date,
        recurrence_rule: merged.recurrence_rule,
      },
    };
  }

  for (const field of PLAID_RECURRING_TEMPLATE_VISIBLE_FIELDS) {
    const hasExplicitOverride = Object.prototype.hasOwnProperty.call(
      userOverrides,
      field,
    );
    const matchedPreviousProviderValue =
      previousTemplateFields != null &&
      sameJsonValue(existing[field], previousTemplateFields[field]);
    if (
      (field === "category" && categoryProjectionChanged) ||
      hasExplicitOverride ||
      !matchedPreviousProviderValue
    ) {
      merged[field] = existing[field] ?? null;
    }
  }

  if (categoryProjectionChanged) {
    const fields = (merged.provider_fields ?? {}) as Record<string, unknown>;
    merged.provider_fields = {
      ...fields,
      template_fields: {
        ...((fields.template_fields as Record<string, unknown>) ?? {}),
        category: previousTemplateFields?.category,
      },
    };
  }

  return PLAID_RECURRING_TEMPLATE_PERSISTED_FIELDS.some(
    (field) => !sameJsonValue(existing[field], merged[field]),
  )
    ? merged
    : null;
}

export interface PreparedPlaidTransactionMutations {
  inserts: BankExpenseMutationRecord[];
  updates: BankExpenseMutationRecord[];
  skipped: number;
  currencyMismatches: number;
}

/**
 * The archived wallets still linked to this bank account that its rows sit in.
 * Archiving a wallet changes none of its rows, and neither does a sync.
 */
async function loadArchivedLinkedWalletIds(
  params: PersistTransactionsParams,
  rows: ExistingExpenseProjectionRow[],
): Promise<Set<string>> {
  const walletIds = Array.from(
    new Set(
      rows.map((row) => row.account_id).filter((id): id is string => !!id),
    ),
  );
  if (params.accountId || !walletIds.length) return new Set();
  const { data, error } = await params.supabase
    .from("accounts")
    .select("id, household_id, currency")
    .in("id", walletIds)
    .eq("is_archived", true)
    .eq("linked_bank_account_id", params.bankAccountId);
  if (error) throw error;
  return new Set(
    ((data || []) as Array<
      { id: string; household_id: string | null; currency: string }
    >)
      .filter((wallet) =>
        (wallet.household_id ?? null) === (params.householdId ?? null) &&
        wallet.currency.trim().toUpperCase() ===
          params.accountCurrency.trim().toUpperCase()
      )
      .map((wallet) => wallet.id),
  );
}

/**
 * The wallet, Space and currency apply_plaid_sync_batch_v1 checks are the bank
 * account's own. It keeps the stored value of every field `user_overrides`
 * names, so the user's own choice need not be sent, and would be refused.
 */
function withBankScope(
  update: BankExpenseMutationRecord,
  row: ExistingExpenseProjectionRow,
  archivedWalletIds: Set<string>,
  accountCurrency: string,
): BankExpenseMutationRecord {
  const overrides = row.user_overrides ?? {};
  const bank = update.provider_fields as unknown as ExpenseUpsertInput;
  if (Object.hasOwn(overrides, "account_id")) {
    return {
      ...update,
      account_id: bank.account_id,
      ...(Object.hasOwn(overrides, "household_id") && {
        household_id: bank.household_id,
      }),
      ...(Object.hasOwn(overrides, "currency") && { currency: bank.currency }),
    };
  }
  if (
    Object.hasOwn(overrides, "household_id") ||
    Object.hasOwn(overrides, "currency")
  ) {
    // The linked wallet cannot hold a row of another Space or currency.
    return {
      ...update,
      account_id: null,
      household_id: bank.household_id,
      currency: bank.currency,
    };
  }
  return row.account_id && archivedWalletIds.has(row.account_id) &&
      update.currency === accountCurrency
    ? {
      ...update,
      account_id: row.account_id,
      provider_fields: {
        ...update.provider_fields,
        account_id: row.account_id,
      },
    }
    : update;
}

/**
 * A reconnected bank account sends its whole history again under new ids.
 * Around the last day the earlier link imported, a row it already stored is
 * found by its bank date and amount and takes the new id; unmatched ones are
 * new. Anything older was imported before and is left out.
 */
async function reattachImportedHistory(
  params: PersistTransactionsParams,
  records: ExpenseUpsertRecord[],
): Promise<{
  reattached: ExistingExpenseProjectionRow[];
  alreadyImported: Set<string>;
}> {
  const windowStart = shiftIsoDate(
    params.historyImportedThrough!,
    -RECONNECT_OVERLAP_DAYS,
  );
  const alreadyImported = new Set(
    records
      .filter((record) => record.date < windowStart)
      .map((record) => record.provider_transaction_id),
  );
  const recent = records.filter((record) => record.date >= windowStart);
  if (!recent.length) return { reattached: [], alreadyImported };

  const { data, error } = await params.supabase
    .from("expenses")
    .select(`${EXISTING_EXPENSE_COLUMNS}, provider_fields`)
    .eq("user_id", params.userId)
    .eq("provider", PLAID_PROVIDER)
    .is("bank_account_id", null)
    .in("provider_fields->>bank_account_id", params.previousBankAccountIds!)
    .gte("provider_fields->>date", windowStart);
  if (error) throw error;

  // A row the bank took back must not return beside the one that replaced it,
  // and a visible row goes before one the user deleted.
  const rows = ((data || []) as unknown as ImportedHistoryRow[])
    .filter((row) => row.deleted_reason !== "provider_removed")
    .sort((a, b) => Number(!!a.deleted_at) - Number(!!b.deleted_at));
  const pairs = matchImportedHistory(recent, rows);
  const reattached: ExistingExpenseProjectionRow[] = [];
  for (const [providerTransactionId, row] of pairs) {
    await params.onProgress?.();
    const { error: updateError } = await params.supabase
      .from("expenses")
      .update({
        bank_account_id: params.bankAccountId,
        provider_transaction_id: providerTransactionId,
      })
      .eq("id", row.id)
      .is("bank_account_id", null);
    if (updateError) throw updateError;
    reattached.push({
      ...row,
      bank_account_id: params.bankAccountId,
      provider_transaction_id: providerTransactionId,
    });
  }
  return { reattached, alreadyImported };
}

export interface ImportedHistoryRow extends ExistingExpenseProjectionRow {
  provider_fields?: Record<string, unknown> | null;
}

/** Pairs each stored row with at most one incoming bank transaction. */
export function matchImportedHistory(
  records: Array<
    Pick<
      ExpenseUpsertInput,
      "provider_transaction_id" | "date" | "amount_cents" | "currency" | "type"
    >
  >,
  rows: ImportedHistoryRow[],
): Map<string, ImportedHistoryRow> {
  const pairs = new Map<string, ImportedHistoryRow>();
  const free = new Set(rows);
  const pair = (
    accepts: (row: ImportedHistoryRow, rowDate: string, date: string) => boolean,
  ) => {
    for (const record of records) {
      if (pairs.has(record.provider_transaction_id)) continue;
      for (const row of free) {
        // What the bank reported, not what the user changed it to.
        const bank = row.provider_fields ?? {};
        if (
          Number(bank.amount_cents) !== Number(record.amount_cents) ||
          bank.currency !== record.currency ||
          bank.type !== record.type ||
          !accepts(row, String(bank.date), record.date)
        ) continue;
        pairs.set(record.provider_transaction_id, row);
        free.delete(row);
        break;
      }
    }
  };
  pair((_row, rowDate, date) => rowDate === date);
  // A charge still pending at the disconnect posts some days later. The bank's
  // stored fields keep that it was pending.
  pair((row, rowDate, date) =>
    (row.provider_fields?.raw_provider_payload as { pending?: boolean } | null)
        ?.pending === true &&
    date > rowDate &&
    date <= shiftIsoDate(rowDate, PENDING_POST_DAYS)
  );
  return pairs;
}

function shiftIsoDate(date: string, days: number): string {
  const shifted = new Date(`${date.slice(0, 10)}T00:00:00Z`);
  shifted.setUTCDate(shifted.getUTCDate() + days);
  return shifted.toISOString().slice(0, 10);
}

export async function preparePlaidTransactionMutations(
  params: PersistTransactionsParams,
): Promise<PreparedPlaidTransactionMutations> {
  if (!params.transactions.length) {
    return {
      inserts: [],
      updates: [],
      skipped: 0,
      currencyMismatches: 0,
    };
  }

  const mapped: ExpenseUpsertRecord[] = params.transactions
    .filter((transaction) => transaction.transaction_id)
    .map((transaction) => ({
      ...mapPlaidTransactionToExpense({
        userId: params.userId,
        bankAccountId: params.bankAccountId,
        defaultCurrency: params.accountCurrency,
        accountType: params.accountType,
        transaction,
      }),
      household_id: params.householdId ?? null,
      account_id: params.accountId ?? null,
    }));
  const normalized = mapped.map((record) =>
    normalizeCurrency(record, params.accountCurrency),
  );
  const currencyMismatches = normalized.filter(
    (entry) => entry.mismatch,
  ).length;
  let normalizedRecords = normalized.map((entry) => entry.record);
  if (!mapped.length) {
    return {
      inserts: [],
      updates: [],
      skipped: params.transactions.length,
      currencyMismatches: 0,
    };
  }

  const postedIds = normalizedRecords.map(
    (record) => record.provider_transaction_id,
  );
  const pendingIds = params.transactions
    .map((transaction) => transaction.pending_transaction_id)
    .filter((id): id is string => Boolean(id));
  const lookupIds = Array.from(new Set([...postedIds, ...pendingIds]));
  const existingRows: ExistingExpenseProjectionRow[] = [];
  for (
    let index = 0;
    index < lookupIds.length;
    index += PROVIDER_TRANSACTION_LOOKUP_BATCH_SIZE
  ) {
    await params.onProgress?.();
    const batch = lookupIds.slice(
      index,
      index + PROVIDER_TRANSACTION_LOOKUP_BATCH_SIZE,
    );
    if (!batch.length) continue;
    const { data, error } = await params.supabase
      .from("expenses")
      .select(
        EXISTING_EXPENSE_COLUMNS,
      )
      .eq("user_id", params.userId)
      .eq("provider", PLAID_PROVIDER)
      .eq("bank_account_id", params.bankAccountId)
      .in("provider_transaction_id", batch);
    if (error) throw error;
    existingRows.push(...((data || []) as ExistingExpenseProjectionRow[]));
    await params.onProgress?.();
  }

  const providerPendingTransactionIds = new Map<string, string>();
  for (const transaction of params.transactions) {
    if (transaction.pending_transaction_id) {
      providerPendingTransactionIds.set(
        transaction.transaction_id,
        transaction.pending_transaction_id,
      );
    }
  }
  if (params.historyImportedThrough && params.previousBankAccountIds?.length) {
    const known = new Set(
      existingRows.map((row) => row.provider_transaction_id),
    );
    const unknown = normalizedRecords.filter((record) =>
      !known.has(record.provider_transaction_id) &&
      !known.has(
        providerPendingTransactionIds.get(record.provider_transaction_id) ??
          null,
      )
    );
    const { reattached, alreadyImported } = await reattachImportedHistory(
      params,
      unknown,
    );
    existingRows.push(...reattached);
    normalizedRecords = normalizedRecords.filter((record) =>
      !alreadyImported.has(record.provider_transaction_id)
    );
  }
  const mutationPlan = buildBankExpenseMutationPlan({
    records: normalizedRecords.map((record) => ({
      ...record,
      is_recurring: false,
      recurrence_rule: null,
    })),
    transactions: params.transactions,
    existingRows,
    providerPendingTransactionIds,
    cursorGeneration: params.cursorGeneration ?? 0,
  });
  const inserts = params.hideNewTransactions
    ? mutationPlan.inserts.map((record) => ({
        ...record,
        deleted_at: new Date().toISOString(),
        deleted_reason: "bank_account_inactive",
      }))
    : mutationPlan.inserts;
  const archivedWalletIds = await loadArchivedLinkedWalletIds(
    params,
    existingRows,
  );
  const existingById = new Map(existingRows.map((row) => [row.id, row]));
  return {
    inserts,
    updates: mutationPlan.updates.map((update) =>
      withBankScope(
        update,
        existingById.get(update.id!)!,
        archivedWalletIds,
        params.accountCurrency.trim().toUpperCase(),
      )
    ),
    skipped: params.transactions.length - normalizedRecords.length,
    currencyMismatches,
  };
}

export async function persistPreparedPlaidRecurringTemplates(params: {
  supabase: SupabaseClient;
  candidates: PlaidRecurringTemplateCandidate[];
}): Promise<void> {
  await upsertPlaidRecurringTemplates(params);
}

export async function upsertPlaidAccounts(
  params: UpsertAccountsParams,
): Promise<UpsertAccountsResult> {
  if (!params.accounts.length) {
    return { records: [], allRecords: [] };
  }
  const prepared = await preparePlaidAccounts(params);

  const { data, error } = await params.supabase
    .from("bank_accounts")
    .upsert(prepared.payload, {
      onConflict: "id",
    })
    .select(
      "id, plaid_account_id, provider_account_id, name, currency, mask, type, subtype, status, provider_balance_current_cents, provider_balance_available_cents, provider_balance_limit_cents, provider_balance_updated_at",
    );
  if (error) throw error;
  const allRecords = (data || []) as BankAccountRecord[];
  const activeAccountIds = allRecords
    .filter((account) => account.status === "active")
    .map((account) => account.id);
  if (activeAccountIds.length > 0) {
    const { error: restoreError } = await params.supabase
      .from("expenses")
      .update({
        deleted_at: null,
        deleted_reason: null,
        updated_at: new Date().toISOString(),
      })
      .eq("user_id", params.userId)
      .eq("provider", PLAID_PROVIDER)
      .eq("deleted_reason", "bank_account_inactive")
      .in("bank_account_id", activeAccountIds);
    if (restoreError) throw restoreError;
  }
  return {
    records: activeBankAccountRecords(allRecords),
    allRecords,
  };
}

export async function preparePlaidAccounts(
  params: UpsertAccountsParams,
): Promise<PreparedPlaidAccounts> {
  if (!params.accounts.length) {
    return { payload: [], records: [], allRecords: [] };
  }

  const { data: existingRows, error: existingError } = await params.supabase
    .from("bank_accounts")
    .select("id, provider_account_id, provider_persistent_account_id, status")
    .eq("bank_connection_id", params.bankConnectionId)
    .eq("provider", PLAID_PROVIDER);
  if (existingError) throw existingError;

  const existingByProviderId = new Map<string, ExistingPlaidAccountIdentity>();
  const existingByPersistentId = new Map<
    string,
    ExistingPlaidAccountIdentity
  >();
  for (const row of (existingRows || []) as ExistingPlaidAccountIdentity[]) {
    if (row.provider_account_id) {
      existingByProviderId.set(row.provider_account_id, row);
    }
    if (row.provider_persistent_account_id) {
      existingByPersistentId.set(row.provider_persistent_account_id, row);
    }
  }

  const nowIso = new Date().toISOString();
  const payload = params.accounts.map((account) => {
    const existing =
      existingByProviderId.get(account.account_id) ||
      (account.persistent_account_id
        ? existingByPersistentId.get(account.persistent_account_id)
        : null);
    return {
      id: existing?.id || crypto.randomUUID(),
      user_id: params.userId,
      bank_connection_id: params.bankConnectionId,
      provider: PLAID_PROVIDER,
      plaid_account_id: account.account_id,
      provider_account_id: account.account_id,
      provider_persistent_account_id: account.persistent_account_id || null,
      name:
        account.name ||
        account.official_name ||
        `Account ${account.account_id}`,
      official_name: account.official_name || null,
      mask: account.mask || null,
      currency:
        account.balances?.iso_currency_code ||
        account.balances?.unofficial_currency_code ||
        "USD",
      type: account.type || null,
      subtype: account.subtype || null,
      status:
        existing?.status === "disabled" && !params.reactivateExistingAccounts
          ? "disabled"
          : "active",
      provider_balance_current_cents: plaidBalanceToCents(
        account.balances?.current,
      ),
      provider_balance_available_cents: plaidBalanceToCents(
        account.balances?.available,
      ),
      provider_balance_limit_cents: plaidBalanceToCents(
        account.balances?.limit,
      ),
      provider_balance_updated_at: nowIso,
      raw_provider_payload: {
        account_id: account.account_id,
        persistent_account_id: account.persistent_account_id || null,
      },
    };
  });
  const allRecords = payload.map((row) => ({
    id: row.id,
    plaid_account_id: row.plaid_account_id,
    provider_account_id: row.provider_account_id,
    name: row.name,
    currency: row.currency,
    mask: row.mask,
    type: row.type,
    subtype: row.subtype,
    status: row.status,
    provider_balance_current_cents: row.provider_balance_current_cents,
    provider_balance_available_cents: row.provider_balance_available_cents,
    provider_balance_limit_cents: row.provider_balance_limit_cents,
    provider_balance_updated_at: row.provider_balance_updated_at,
  }));

  return {
    payload,
    records: activeBankAccountRecords(allRecords),
    allRecords,
  };
}

interface ExistingPlaidAccountIdentity {
  id: string;
  provider_account_id?: string | null;
  provider_persistent_account_id?: string | null;
  status?: string | null;
}

function plaidBalanceToCents(value: number | null | undefined): number | null {
  return Number.isFinite(value) ? Math.round(Number(value) * 100) : null;
}
