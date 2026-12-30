import { mapPlaidPersonalFinanceCategory } from "./category-colors.ts";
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

/**
 * One payment as its bank tells it. What it is, how it counts and which stored
 * row it belongs to is decided in the database, for every bank the same way
 * (apply_plaid_sync_batch_v2).
 */
export interface BankPayment {
  provider_transaction_id: string;
  provider_pending_transaction_id: string | null;
  bank_account_id: string;
  amount_cents: number;
  /** Null when neither the payment nor its account names one. */
  currency: string | null;
  /** False for crypto coins and the like, whatever their code looks like. */
  has_official_currency: boolean;
  /** The day of the purchase, where the bank knows it. */
  date: string;
  /** The day the bank booked it. */
  posted_date: string;
  type: "expense" | "income";
  category: string | null;
  /** "memory": the user had chosen this category for the payee. */
  category_source: "memory" | null;
  raw_text: string | null;
  merchant: string | null;
  // Only Plaid's explicit merchant_name is structured merchant evidence.
  // `merchant` may fall back to a payment payee or statement name for display.
  merchant_structured_name: string | null;
  source: string | null;
  raw_provider_payload: Record<string, unknown>;
}

export interface MapPlaidTransactionInput {
  bankAccountId: string;
  /** The currency of the account, for a payment that names none. */
  accountCurrency?: string | null;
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
): BankPayment {
  const txn = params.transaction;
  const amount = Number(txn.amount);
  // Plaid counts money that leaves the account as positive.
  const isIncome = amount < 0;
  const merchant = txn.merchant_name ||
    (isIncome ? txn.payment_meta?.payer : txn.payment_meta?.payee) ||
    txn.name ||
    null;

  return {
    provider_transaction_id: txn.transaction_id,
    provider_pending_transaction_id: txn.pending_transaction_id || null,
    bank_account_id: params.bankAccountId,
    amount_cents: Math.round(Math.abs(amount) * 100),
    currency: txn.iso_currency_code || txn.unofficial_currency_code ||
      params.accountCurrency || null,
    has_official_currency: Boolean(txn.iso_currency_code) ||
      !txn.unofficial_currency_code,
    date: txn.authorized_date || txn.date,
    posted_date: txn.date,
    type: isIncome ? "income" : "expense",
    // A kind of income is no category for money that left.
    category: !isIncome && txn.personal_finance_category?.primary === "INCOME"
      ? null
      : mapPlaidPersonalFinanceCategory(txn.personal_finance_category),
    category_source: null,
    raw_text: txn.name || txn.merchant_name || null,
    merchant,
    merchant_structured_name: txn.merchant_name?.trim() || null,
    source: merchant,
    raw_provider_payload: {
      transaction_id: txn.transaction_id,
      account_id: txn.account_id,
      amount: txn.amount,
      authorized_date: txn.authorized_date ?? null,
      pending: txn.pending ?? false,
      pending_transaction_id: txn.pending_transaction_id ?? null,
      transaction_code: txn.transaction_code ?? null,
      personal_finance_category: txn.personal_finance_category ?? null,
      merchant_name: txn.merchant_name ?? null,
      merchant_entity_id: txn.merchant_entity_id ?? null,
      logo_url: txn.logo_url ?? null,
      website: txn.website ?? null,
      counterparties: txn.counterparties ?? [],
      merchant_enrichment: buildPlaidMerchantEnrichment(txn),
    },
  };
}
