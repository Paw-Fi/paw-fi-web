import { mapPlaidPersonalFinanceCategory } from "./category-colors.ts";
import {
  classifyPlaidTransaction,
  derivePlaidClassificationReview,
} from "./plaid-transaction-classification.ts";
import { fetchWithRetry } from "./bank-retry.ts";

export const PLAID_PROVIDER = "plaid";

const BASE_URLS = {
  sandbox: "https://sandbox.plaid.com",
  development: "https://development.plaid.com",
  production: "https://production.plaid.com",
};

type PlaidEnv = keyof typeof BASE_URLS;

// Test-only seam for the disposable Local Supabase runner, which serves a
// deterministic Plaid stub on the Docker host (tests/local/plaid-stub.mjs).
// It is honoured only inside the local CLI stack (the Edge runtime reaches the
// API as http://kong:8000 there, never in hosted projects), in sandbox mode,
// for a plain http origin on the Docker host. Any other value fails closed
// instead of falling back to a real Plaid environment.
const LOCAL_PLAID_STUB_URL_ENV = "MONEKO_LOCAL_PLAID_STUB_URL";
const LOCAL_PLAID_STUB_HOST = "host.docker.internal";
const LOCAL_SUPABASE_EDGE_API_HOST = "kong";

export function resolvePlaidBaseUrl(
  env: string,
  readEnv: (name: string) => string | undefined,
): string {
  const stubUrl = readEnv(LOCAL_PLAID_STUB_URL_ENV)?.trim();
  if (!stubUrl) {
    return BASE_URLS[env as PlaidEnv] || BASE_URLS.sandbox;
  }
  const parse = (value: string | undefined) => {
    try {
      return value ? new URL(value) : null;
    } catch {
      return null;
    }
  };
  const stub = parse(stubUrl);
  const api = parse(readEnv("SUPABASE_URL")?.trim());
  const isLocalStub = env === "sandbox" &&
    api?.hostname === LOCAL_SUPABASE_EDGE_API_HOST &&
    stub?.protocol === "http:" &&
    stub.hostname === LOCAL_PLAID_STUB_HOST &&
    stub.port !== "" &&
    stub.username === "" &&
    stub.password === "" &&
    stub.pathname === "/" &&
    stub.search === "" &&
    stub.hash === "";
  if (!isLocalStub) {
    throw new Error(
      `${LOCAL_PLAID_STUB_URL_ENV} is only allowed in a local test stack`,
    );
  }
  return stub!.origin;
}

interface PlaidConfig {
  clientId: string;
  secret: string;
  env: PlaidEnv;
  baseUrl: string;
  products: string[];
  countryCodes: string[];
  clientName: string;
  redirectUri: string;
  androidPackageName: string;
  linkCustomizationName?: string;
  apiVersion: string;
}

let cachedConfig: PlaidConfig | null = null;
const MAX_TRANSACTIONS_DAYS_REQUESTED = 730;

export function getPlaidConfig(): PlaidConfig {
  if (cachedConfig) return cachedConfig;
  const redirectUri = "https://moneko.io/plaid/redirect";
  const androidPackageName = "com.moneko.mobile";
  const clientId = Deno.env.get("PLAID_CLIENT_ID")?.trim();
  const secret = Deno.env.get("PLAID_SECRET")?.trim();
  const env = (Deno.env.get("PLAID_ENV")?.trim()?.toLowerCase() ||
    "sandbox") as PlaidEnv;
  if (!clientId || !secret) {
    throw new Error("PLAID_CLIENT_ID and PLAID_SECRET must be configured");
  }
  const products = (Deno.env.get("PLAID_PRODUCTS") || "transactions")
    .split(",")
    .map((prod) => prod.trim())
    .filter(Boolean);
  const countryCodes = (Deno.env.get("PLAID_COUNTRY_CODES") || "US,CA")
    .split(",")
    .map((code) => code.trim().toUpperCase())
    .filter(Boolean);
  cachedConfig = {
    clientId,
    secret,
    env,
    baseUrl: resolvePlaidBaseUrl(env, (name) => Deno.env.get(name)),
    products,
    countryCodes,
    clientName: Deno.env.get("PLAID_CLIENT_NAME")?.trim() || "Moneko",
    redirectUri,
    androidPackageName,
    linkCustomizationName:
      Deno.env.get("PLAID_LINK_CUSTOMIZATION_NAME")?.trim() || undefined,
    apiVersion: Deno.env.get("PLAID_API_VERSION")?.trim() || "2020-09-14",
  };
  return cachedConfig;
}

function getDefaultPlaidWebhookUrl(): string | undefined {
  const supabaseUrl = Deno.env.get("SUPABASE_URL")?.trim();
  if (!supabaseUrl) return undefined;
  const normalized = supabaseUrl.replace(/\/+$/, "");
  return `${normalized}/functions/v1/plaid-webhook`;
}

export class PlaidError extends Error {
  constructor(
    message: string,
    public code?: string,
    public type?: string,
    public details?: unknown,
    public requestId?: string,
  ) {
    super(message);
    this.name = "PlaidError";
  }
}

async function plaidRequest<T>(
  path: string,
  body: Record<string, unknown>,
): Promise<T> {
  const config = getPlaidConfig();
  const response = await fetchWithRetry(`${config.baseUrl}${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Plaid-Version": config.apiVersion,
    },
    body: JSON.stringify({
      ...body,
      client_id: config.clientId,
      secret: config.secret,
    }),
  });

  const payload = await response.json();
  if (!response.ok) {
    throw new PlaidError(
      payload?.error_message || `Plaid request failed: ${response.status}`,
      payload?.error_code,
      payload?.error_type,
      payload,
      payload?.request_id,
    );
  }
  return payload as T;
}

export interface CreateLinkTokenParams {
  userId: string;
  accessToken?: string;
  products?: string[];
  language?: string;
  countryCodes?: string[];
  transactionsDaysRequested?: number;
  platform?: "android" | "ios" | string;
  omitProducts?: boolean;
  omitTransactions?: boolean;
  update?: {
    accountSelectionEnabled?: boolean;
  };
}

export interface CreateLinkTokenResponse {
  link_token: string;
  expiration: string;
  request_id?: string;
}

export async function createPlaidLinkToken(
  params: CreateLinkTokenParams,
): Promise<CreateLinkTokenResponse> {
  const config = getPlaidConfig();
  const countryCodes = params.countryCodes && params.countryCodes.length > 0
    ? params.countryCodes
      .map((code) => code.trim().toUpperCase())
      .filter(Boolean)
    : config.countryCodes;

  const platform = params.platform?.toLowerCase();
  const request: Record<string, unknown> = {
    user: { client_user_id: params.userId },
    client_name: config.clientName,
    country_codes: countryCodes,
    language: params.language || "en",
  };

  if (!params.omitProducts) {
    const products = params.products && params.products.length > 0
      ? params.products
      : config.products;
    request.products = products;
    if (!params.accessToken && products.includes("transactions")) {
      request.account_filters = {
        depository: { account_subtypes: ["all"] },
        credit: { account_subtypes: ["all"] },
        loan: { account_subtypes: ["mortgage", "student"] },
      };
    }
  }

  if (platform === "android") {
    request.android_package_name = config.androidPackageName;
  } else {
    request.redirect_uri = config.redirectUri;
  }

  const webhookUrl = getDefaultPlaidWebhookUrl();
  if (webhookUrl) request.webhook = webhookUrl;
  if (config.linkCustomizationName) {
    request.link_customization_name = config.linkCustomizationName;
  }
  if (params.accessToken) request.access_token = params.accessToken;
  if (params.update?.accountSelectionEnabled) {
    request.update = { account_selection_enabled: true };
  }
  const transactionsDaysRequested = normalizeTransactionsDaysRequested(
    params.transactionsDaysRequested,
  );
  if (!params.omitTransactions && transactionsDaysRequested != null) {
    request.transactions = { days_requested: transactionsDaysRequested };
  }

  return plaidRequest<CreateLinkTokenResponse>("/link/token/create", request);
}

function normalizeTransactionsDaysRequested(
  value?: number,
): number | undefined {
  if (!Number.isFinite(value)) {
    return undefined;
  }

  const roundedValue = Math.round(value!);
  if (roundedValue < 1) {
    return undefined;
  }

  return Math.min(roundedValue, MAX_TRANSACTIONS_DAYS_REQUESTED);
}

export interface ExchangePublicTokenResponse {
  access_token: string;
  item_id: string;
  request_id?: string;
}

export async function exchangePublicToken(
  publicToken: string,
): Promise<ExchangePublicTokenResponse> {
  return plaidRequest<ExchangePublicTokenResponse>(
    "/item/public_token/exchange",
    {
      public_token: publicToken,
    },
  );
}

export interface PlaidAccount {
  account_id: string;
  persistent_account_id?: string | null;
  name: string;
  official_name?: string | null;
  mask?: string | null;
  type?: string | null;
  subtype?: string | null;
  balances?: {
    iso_currency_code?: string | null;
    unofficial_currency_code?: string | null;
    current?: number | null;
    available?: number | null;
    limit?: number | null;
  };
}

export interface PlaidInstitution {
  institution_id: string;
  name: string;
  logo?: string | null;
  primary_color?: string | null;
  url?: string | null;
}

interface InstitutionGetByIdResponse {
  institution: PlaidInstitution;
  request_id?: string;
}

interface AccountsGetResponse {
  accounts: PlaidAccount[];
  item?: {
    item_id?: string | null;
    institution_id?: string | null;
  };
  request_id?: string;
}

export interface PlaidAccountsGetResult {
  accounts: PlaidAccount[];
  itemId: string | null;
  institutionId: string | null;
}

export async function getPlaidAccounts(
  accessToken: string,
): Promise<PlaidAccount[]> {
  return (await getPlaidAccountsWithItem(accessToken)).accounts;
}

export async function getPlaidAccountsWithItem(
  accessToken: string,
): Promise<PlaidAccountsGetResult> {
  const response = await plaidRequest<AccountsGetResponse>("/accounts/get", {
    access_token: accessToken,
  });
  return {
    accounts: response.accounts || [],
    itemId: response.item?.item_id?.trim() || null,
    institutionId: response.item?.institution_id?.trim() || null,
  };
}

export async function getPlaidInstitutionById(params: {
  institutionId: string;
  countryCodes: string[];
}): Promise<PlaidInstitution> {
  const response = await plaidRequest<InstitutionGetByIdResponse>(
    "/institutions/get_by_id",
    {
      institution_id: params.institutionId,
      country_codes: params.countryCodes,
      options: { include_optional_metadata: true },
    },
  );
  return response.institution;
}

export interface PlaidPersonalFinanceCategory {
  primary?: string;
  detailed?: string;
  confidence_level?: string | null;
  version?: string | null;
}

export interface PlaidCounterparty {
  name?: string | null;
  type?: string | null;
  logo_url?: string | null;
  website?: string | null;
  entity_id?: string | null;
  confidence_level?: string | null;
}

export interface PlaidTransaction {
  transaction_id: string;
  account_id: string;
  name: string;
  merchant_name?: string | null;
  merchant_entity_id?: string | null;
  logo_url?: string | null;
  website?: string | null;
  amount: number;
  iso_currency_code?: string | null;
  unofficial_currency_code?: string | null;
  date: string;
  authorized_date?: string | null;
  pending?: boolean;
  pending_transaction_id?: string | null;
  payment_channel?: string | null;
  transaction_type?: string | null;
  transaction_code?: string | null;
  personal_finance_category?: PlaidPersonalFinanceCategory;
  payment_meta?: {
    payment_method?: string | null;
    by_order_of?: string | null;
    payee?: string | null;
    payer?: string | null;
  };
  counterparties?: PlaidCounterparty[] | null;
}

export interface PlaidSyncResponse {
  added: PlaidTransaction[];
  modified: PlaidTransaction[];
  removed: { transaction_id: string; account_id?: string | null }[];
  has_more: boolean;
  next_cursor: string;
  transactions_update_status?: string | null;
  request_id?: string;
}

export interface PlaidRecurringAmount {
  amount?: number | null;
  iso_currency_code?: string | null;
  unofficial_currency_code?: string | null;
}

export interface PlaidRecurringStream {
  stream_id: string;
  account_id: string;
  merchant_name?: string | null;
  description?: string | null;
  frequency?: string | null;
  status?: string | null;
  is_active?: boolean | null;
  first_date?: string | null;
  last_date?: string | null;
  predicted_next_date?: string | null;
  average_amount?: PlaidRecurringAmount | null;
  last_amount?: PlaidRecurringAmount | null;
  transaction_ids?: string[] | null;
  personal_finance_category?: PlaidPersonalFinanceCategory | null;
}

export interface PlaidRecurringResponse {
  inflow_streams?: PlaidRecurringStream[];
  outflow_streams?: PlaidRecurringStream[];
  updated_datetime?: string | null;
  request_id?: string;
}

interface PlaidTransactionsRefreshResponse {
  request_id: string;
}

interface PlaidItemRemoveResponse {
  removed: boolean;
  request_id: string;
}

export async function syncPlaidTransactions(
  accessToken: string,
  cursor?: string | null,
): Promise<PlaidSyncResponse> {
  return plaidRequest<PlaidSyncResponse>("/transactions/sync", {
    access_token: accessToken,
    cursor: cursor || undefined,
    count: 500,
    options: {
      include_personal_finance_category: true,
      personal_finance_category_version: "v2",
    },
  });
}

export async function getPlaidRecurringTransactions(
  accessToken: string,
  accountIds?: string[],
): Promise<PlaidRecurringResponse> {
  return plaidRequest<PlaidRecurringResponse>("/transactions/recurring/get", {
    access_token: accessToken,
    account_ids: accountIds?.length ? accountIds : undefined,
    options: {
      include_personal_finance_category: true,
      personal_finance_category_version: "v2",
    },
  });
}

export async function requestPlaidTransactionsRefresh(
  accessToken: string,
): Promise<PlaidTransactionsRefreshResponse> {
  return plaidRequest<PlaidTransactionsRefreshResponse>(
    "/transactions/refresh",
    {
      access_token: accessToken,
    },
  );
}

export async function removePlaidItem(
  accessToken: string,
): Promise<PlaidItemRemoveResponse> {
  return plaidRequest<PlaidItemRemoveResponse>("/item/remove", {
    access_token: accessToken,
  });
}

export interface ExpenseUpsertInput {
  user_id: string;
  bank_account_id: string;
  provider: string;
  provider_transaction_id: string;
  amount_cents: number;
  currency: string;
  date: string;
  type: "expense" | "income";
  category: string | null;
  raw_text: string | null;
  merchant: string | null;
  // Only Plaid's explicit merchant_name is structured merchant evidence.
  // `merchant` may fall back to a payment payee or statement name for display.
  merchant_structured_name?: string | null;
  source: string | null;
  raw_provider_payload: unknown;
  is_recurring: boolean;
  recurrence_rule: Record<string, unknown> | null;
  household_id: string | null;
  account_id?: string | null;
  contact_id: string | null;
  normalized_amount_cents: number;
  base_currency: string | null;
  fx_rate: number | null;
  provider_pfc_primary: string | null;
  provider_pfc_detailed: string | null;
  provider_pfc_confidence: string | null;
  provider_pfc_version: string | null;
  provider_transaction_code: string | null;
  provider_pending: boolean;
  analytics_class: string;
  analytics_direction: string;
  analytics_is_final: boolean;
  analytics_spending_multiplier: number;
  analytics_counts_toward_income: boolean;
  classification_source: string;
  classification_version: number;
  classification_review_state?: string;
  classification_review_reason?: string | null;
}

export interface MapPlaidTransactionInput {
  userId: string;
  bankAccountId: string;
  defaultCurrency?: string | null;
  accountType?: string | null;
  transaction: PlaidTransaction;
}

function sanitizePlaidLogoUrl(value?: string | null): string | null {
  const input = value?.trim();
  if (!input) return null;
  try {
    const url = new URL(input);
    if (url.protocol !== "https:") return null;
    if (
      url.hostname !== "plaid-merchant-logos.plaid.com" &&
      url.hostname !== "plaid-counterparty-logos.plaid.com"
    ) {
      return null;
    }
    return url.toString();
  } catch {
    return null;
  }
}

function canonicalPlaidMerchantDomain(value?: string | null): string | null {
  const input = value?.trim();
  if (!input) return null;
  try {
    const url = new URL(input.includes("://") ? input : `https://${input}`);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    let hostname = url.hostname.toLowerCase().replace(/\.$/, "");
    if (hostname.startsWith("www.")) hostname = hostname.slice(4);
    return hostname.includes(".") &&
        /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/
          .test(
            hostname,
          )
      ? hostname
      : null;
  } catch {
    return null;
  }
}

function buildPlaidMerchantEnrichment(
  transaction: PlaidTransaction,
): Record<string, unknown> | null {
  const merchantCounterparty = transaction.counterparties?.find(
    (counterparty) => counterparty.type?.trim().toLowerCase() === "merchant",
  );
  const name = transaction.merchant_name?.trim() ||
    merchantCounterparty?.name?.trim() ||
    null;
  const externalEntityId = transaction.merchant_entity_id?.trim() ||
    merchantCounterparty?.entity_id?.trim() ||
    null;
  const website = transaction.website?.trim() ||
    merchantCounterparty?.website?.trim() ||
    null;
  const domain = canonicalPlaidMerchantDomain(website);
  const logoUrl = sanitizePlaidLogoUrl(transaction.logo_url) ??
    sanitizePlaidLogoUrl(merchantCounterparty?.logo_url);
  if (!name || (!externalEntityId && !domain)) return null;

  return {
    name,
    domain,
    website,
    logo_url: logoUrl,
    external_entity_id: externalEntityId,
    confidence_level: transaction.merchant_entity_id
      ? "VERY_HIGH"
      : merchantCounterparty?.confidence_level?.trim().toUpperCase() || null,
    source: transaction.merchant_name ? "transaction" : "merchant_counterparty",
  };
}

export function mapPlaidTransactionToExpense(
  params: MapPlaidTransactionInput,
): ExpenseUpsertInput {
  const txn = params.transaction;
  const normalizedCategory = mapPlaidPersonalFinanceCategory(
    txn.personal_finance_category,
  );
  const currency = txn.iso_currency_code ||
    txn.unofficial_currency_code ||
    params.defaultCurrency ||
    "USD";
  const amount = Number(txn.amount || 0);
  const absAmount = Math.abs(amount);
  const amountCents = Math.round(absAmount * 100);
  const personalPrimary = txn.personal_finance_category?.primary || "";
  const isIncome = amount < 0 || personalPrimary.toUpperCase() === "INCOME";
  const transactionType = isIncome ? "income" : "expense";
  const merchantLabel = txn.merchant_name ||
    txn.payment_meta?.payee ||
    txn.payment_meta?.payer ||
    null;
  const description = txn.name || txn.merchant_name || null;
  const merchantEnrichment = buildPlaidMerchantEnrichment(txn);
  const counterpartyTypes = (txn.counterparties || [])
    .map((counterparty) => counterparty.type?.trim().toLowerCase())
    .filter((type): type is string => Boolean(type));
  const hasFinancialCounterparty = counterpartyTypes.some(
    (type) => type === "financial_institution" || type === "payment_app",
  );
  const hasMerchantCounterparty = counterpartyTypes.some(
    (type) =>
      type === "merchant" ||
      type === "marketplace" ||
      type === "payment_terminal",
  );
  const classification = classifyPlaidTransaction({
    amount,
    pending: txn.pending ?? false,
    pfcPrimary: txn.personal_finance_category?.primary,
    transactionCode: txn.transaction_code,
    accountType: params.accountType,
    hasFinancialCounterparty,
    hasMerchantCounterparty,
  });
  const classificationReview = derivePlaidClassificationReview(
    {
      pfcConfidence: txn.personal_finance_category?.confidence_level,
      pfcPrimary: txn.personal_finance_category?.primary,
      pfcDetailed: txn.personal_finance_category?.detailed,
      transactionCode: txn.transaction_code,
      hasFinancialCounterparty,
      hasMerchantCounterparty,
    },
    classification,
  );
  const effectiveClassification =
    classificationReview.reason === "low_provider_confidence"
      ? classifyPlaidTransaction({
        amount,
        pending: txn.pending ?? false,
        pfcPrimary: null,
        transactionCode: txn.transaction_code,
        accountType: params.accountType,
      })
      : classification;

  return {
    user_id: params.userId,
    bank_account_id: params.bankAccountId,
    provider: PLAID_PROVIDER,
    provider_transaction_id: txn.transaction_id,
    amount_cents: amountCents,
    currency,
    date: txn.date || txn.authorized_date ||
      new Date().toISOString().slice(0, 10),
    type: transactionType,
    category: normalizedCategory,
    raw_text: description,
    merchant: merchantLabel || txn.name || null,
    merchant_structured_name: txn.merchant_name?.trim() || null,
    source: merchantLabel || txn.name || null,
    raw_provider_payload: {
      transaction_id: txn.transaction_id,
      account_id: txn.account_id,
      amount: txn.amount,
      pending: txn.pending ?? false,
      pending_transaction_id: txn.pending_transaction_id ?? null,
      transaction_code: txn.transaction_code ?? null,
      personal_finance_category: txn.personal_finance_category ?? null,
      counterparty_types: counterpartyTypes,
      merchant_name: txn.merchant_name ?? null,
      merchant_entity_id: txn.merchant_entity_id ?? null,
      logo_url: txn.logo_url ?? null,
      website: txn.website ?? null,
      counterparties: txn.counterparties ?? [],
      merchant_enrichment: merchantEnrichment,
    },
    is_recurring: false,
    recurrence_rule: null,
    household_id: null,
    contact_id: null,
    normalized_amount_cents: amountCents,
    base_currency: currency,
    fx_rate: 1,
    provider_pfc_primary:
      txn.personal_finance_category?.primary?.trim().toUpperCase() || null,
    provider_pfc_detailed:
      txn.personal_finance_category?.detailed?.trim().toUpperCase() || null,
    provider_pfc_confidence:
      txn.personal_finance_category?.confidence_level?.trim().toUpperCase() ||
      null,
    provider_pfc_version:
      txn.personal_finance_category?.version?.trim().toLowerCase() || "v2",
    provider_transaction_code: txn.transaction_code?.trim().toLowerCase() ||
      null,
    provider_pending: txn.pending ?? false,
    analytics_class: effectiveClassification.analyticsClass,
    analytics_direction: effectiveClassification.direction,
    analytics_is_final: effectiveClassification.isFinal,
    analytics_spending_multiplier: effectiveClassification.spendingMultiplier,
    analytics_counts_toward_income: effectiveClassification.countsTowardIncome,
    classification_source: effectiveClassification.classificationSource,
    classification_version: 2,
    classification_review_state: classificationReview.state,
    classification_review_reason: classificationReview.reason,
  };
}
