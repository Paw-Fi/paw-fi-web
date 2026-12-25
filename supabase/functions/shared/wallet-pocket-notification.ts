/**
 * Post-save expense confirmation shared by automatic wallet capture and
 * explicitly requested chat/app confirmations: amount, Space, category and
 * the Pocket or monthly budget position in the saved native currency.
 */

import { formatMoney } from "./currency-symbols.ts";
import {
  buildFcmDeliveryContent,
  buildNotificationDeepLink,
} from "./notification-delivery.ts";
import {
  createNotificationTranslator,
  localizeNotificationCategory,
} from "./notification-localization.ts";
import {
  ensurePocketMonthsForSpace,
  loadPocketSpentCents,
  resolveFinancialPeriodRangeForUser,
} from "./budgets-helpers.ts";
import {
  type HouseholdEconomicTransaction,
  householdSpendingEffectCents,
} from "./household-summary-economics.ts";
import { readWalletLedgerPages } from "./wallet-ledger-pages.ts";
import { reportEdgeFunctionError } from "./edge-error-alert.ts";

const readRuntimeEnv = (name: string): string | null => {
  const env = (
    globalThis as {
      Deno?: { env?: { get?: (key: string) => string | undefined } };
    }
  ).Deno?.env;
  if (!env?.get) return null;
  return env.get(name) ?? null;
};

const iosBundleId = readRuntimeEnv("IOS_BUNDLE_ID") || "com.moneko.mobile";
const firebaseServiceAccount = readRuntimeEnv("FIREBASE_SERVICE_ACCOUNT_JSON");
const firebaseProjectId = readRuntimeEnv("FIREBASE_PROJECT_ID");

export type WalletBudgetScope = "personal" | "portfolio" | "household";

interface WalletNotificationExpense extends HouseholdEconomicTransaction {
  id: string;
  user_id: string;
  privacy_scope: string | null;
  category: string | null;
}

interface PocketSummary {
  id: string;
  name: string;
  limitCents: number;
  spentCents: number;
  remainingCents: number;
  hasLimit: boolean;
}

interface WalletPocketInsight {
  scenario: "no_budget" | "no_pockets" | "category_unlinked" | "linked";
  monthTotalBudgetCents: number;
  monthTotalSpentCents: number;
  monthTotalRemainingCents: number;
  pocket?: PocketSummary;
}

function normalizePocketCategory(value: string | null | undefined): string {
  return (value ?? "").trim().toLowerCase();
}

export function resolveWalletBudgetScope(
  householdId: string | null,
  isPortfolio: boolean,
): WalletBudgetScope {
  if (!householdId) return "personal";
  return isPortfolio ? "portfolio" : "household";
}

export function applyWalletScopeFilter(params: {
  query: any;
  scope: WalletBudgetScope;
  userId: string;
  householdId: string | null;
}): any {
  const { query, scope, userId, householdId } = params;
  if (scope === "personal") {
    return query.eq("user_id", userId).is("household_id", null);
  }
  if (scope === "portfolio") {
    return query.eq("user_id", userId).eq("household_id", householdId);
  }
  return query.eq("household_id", householdId);
}

export function formatCurrencyAmount(cents: number, currency: string): string {
  return formatMoney(cents, currency);
}

export function formatWalletNotificationCategory(
  value: string,
  language: unknown = "en",
): string {
  const { t } = createNotificationTranslator(language);
  const translated = localizeNotificationCategory(value, language);
  if (translated) return translated;
  const normalized = value.replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim();

  if (!normalized || normalized === "other") return t("Other");

  return normalized
    .split(" ")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

export async function getFcmAccessToken(): Promise<string | null> {
  if (!firebaseServiceAccount) {
    console.warn(
      "[wallet-pocket-notification] FIREBASE_SERVICE_ACCOUNT_JSON not configured",
    );
    return null;
  }

  try {
    const serviceAccount = JSON.parse(firebaseServiceAccount);

    const header = {
      alg: "RS256",
      typ: "JWT",
      kid: serviceAccount.private_key_id,
    };

    const now = Math.floor(Date.now() / 1000);
    const claims = {
      iss: serviceAccount.client_email,
      sub: serviceAccount.client_email,
      aud: "https://oauth2.googleapis.com/token",
      iat: now,
      exp: now + 3600,
      scope: "https://www.googleapis.com/auth/firebase.messaging",
    };

    const encoder = new TextEncoder();
    const encodedHeader = btoa(JSON.stringify(header))
      .replace(/=/g, "")
      .replace(/\+/g, "-")
      .replace(/\//g, "_");
    const encodedClaims = btoa(JSON.stringify(claims))
      .replace(/=/g, "")
      .replace(/\+/g, "-")
      .replace(/\//g, "_");
    const unsignedToken = `${encodedHeader}.${encodedClaims}`;

    let privateKeyPem: string = serviceAccount.private_key as string;
    if (!privateKeyPem) {
      return null;
    }
    privateKeyPem = privateKeyPem.replace(/\\n/g, "\n").trim();
    const match = privateKeyPem.match(
      /-----BEGIN PRIVATE KEY-----([\s\S]*?)-----END PRIVATE KEY-----/,
    );
    if (!match || !match[1]) {
      return null;
    }

    const pemBody = match[1].replace(/\r|\n/g, "");
    const binaryKey = Uint8Array.from(atob(pemBody), (c) => c.charCodeAt(0));

    const key = await crypto.subtle.importKey(
      "pkcs8",
      binaryKey,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["sign"],
    );

    const signature = await crypto.subtle.sign(
      "RSASSA-PKCS1-v1_5",
      key,
      encoder.encode(unsignedToken),
    );

    const encodedSignature = btoa(
      String.fromCharCode(...Array.from(new Uint8Array(signature))),
    )
      .replace(/=/g, "")
      .replace(/\+/g, "-")
      .replace(/\//g, "_");

    const jwt = `${unsignedToken}.${encodedSignature}`;

    const tokenResponse = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion: jwt,
      }),
    });

    if (!tokenResponse.ok) {
      // Every push of this isolate fails until the token works again.
      await reportEdgeFunctionError({
        functionName: "shared/wallet-pocket-notification",
        error: new Error(`FCM access token request failed: ${tokenResponse.status}`),
        severity: "warning",
        code: "FCM_ACCESS_TOKEN_FAILED",
        phase: "fcm_access_token",
        retryable: tokenResponse.status >= 500,
        recovery: "degraded",
        context: { provider: "fcm", status: tokenResponse.status },
      });
      return null;
    }

    const tokenData = await tokenResponse.json();
    return tokenData.access_token as string;
  } catch (error) {
    console.error("[wallet-pocket-notification] FCM token error:", error);
    await reportEdgeFunctionError({
      functionName: "shared/wallet-pocket-notification",
      error,
      severity: "warning",
      code: "FCM_ACCESS_TOKEN_FAILED",
      phase: "fcm_access_token",
      recovery: "degraded",
      context: { provider: "fcm" },
    });
    return null;
  }
}

export async function sendFcmV1Notification(params: {
  supabase: any;
  deviceToken: string;
  title: string;
  body: string;
  data: Record<string, string>;
  accessToken: string;
  platform?: string;
}): Promise<boolean> {
  const { supabase, deviceToken, title, body, data, accessToken, platform } =
    params;

  if (!firebaseProjectId) {
    console.warn(
      "[wallet-pocket-notification] FIREBASE_PROJECT_ID not configured",
    );
    return false;
  }

  try {
    const deepLink = data.deep_link || "";
    const isWeb =
      typeof platform === "string" &&
      /^(web|webpush|web_push|browser)$/i.test(platform);
    const message = {
      message: {
        token: deviceToken,
        ...buildFcmDeliveryContent(
          title,
          body,
          { ...data, click_action: "FLUTTER_NOTIFICATION_CLICK" },
          isWeb,
        ),
        android: {
          priority: "high",
          notification: {
            sound: "default",
            click_action: "FLUTTER_NOTIFICATION_CLICK",
          },
        },
        apns: {
          headers: {
            "apns-topic": iosBundleId,
            "apns-push-type": "alert",
            "apns-priority": "10",
          },
          payload: {
            aps: {
              sound: "default",
              badge: 1,
            },
            ...(deepLink ? { deep_link: deepLink } : {}),
            click_action: "FLUTTER_NOTIFICATION_CLICK",
          },
        },
      },
    };

    const response = await fetch(
      `https://fcm.googleapis.com/v1/projects/${firebaseProjectId}/messages:send`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(message),
      },
    );

    if (response.ok) {
      return true;
    }

    const errorText = await response.text();
    if (
      errorText.includes("UNREGISTERED") ||
      errorText.includes("INVALID_ARGUMENT")
    ) {
      try {
        await supabase
          .from("devices")
          .update({ is_active: false, updated_at: new Date().toISOString() })
          .eq("push_token", deviceToken);
      } catch (deactivateError) {
        console.error(
          "[wallet-pocket-notification] Failed to deactivate invalid token:",
          deactivateError,
        );
      }
    }

    console.error(
      "[wallet-pocket-notification] FCM send failed:",
      response.status,
      errorText,
    );
    return false;
  } catch (error) {
    console.error("[wallet-pocket-notification] FCM send error:", error);
    return false;
  }
}

export async function fetchActiveDevices(
  supabase: any,
  userId: string,
): Promise<Array<{ token: string; platform: string | null }>> {
  const { data, error } = await supabase
    .from("devices")
    .select("push_token, platform")
    .eq("user_id", userId)
    .or("is_active.is.true,is_active.is.null")
    .not("push_token", "is", null);

  if (error || !Array.isArray(data)) {
    return [];
  }

  return data
    .map((row: any) => ({
      token: typeof row?.push_token === "string" ? row.push_token.trim() : "",
      platform: typeof row?.platform === "string" ? row.platform : null,
    }))
    .filter((row: { token: string }) => row.token.length > 0)
    .filter(
      (row, index, rows) =>
        rows.findIndex((item) => item.token === row.token) === index,
    );
}

export function requireWalletNotificationCents(value: unknown): number {
  const cents = Number(value ?? 0);
  if (!Number.isSafeInteger(cents)) {
    throw new Error("Invalid wallet notification amount");
  }
  return cents;
}

async function buildWalletPocketInsight(params: {
  supabase: any;
  userId: string;
  householdId: string | null;
  isPortfolio: boolean;
  category: string;
  currency: string;
  dateYmd: string;
}): Promise<WalletPocketInsight> {
  const {
    supabase,
    userId,
    householdId,
    isPortfolio,
    category,
    currency,
    dateYmd,
  } = params;
  const scope = resolveWalletBudgetScope(householdId, isPortfolio);
  const normalizedCategory = normalizePocketCategory(category);
  // Reads that do not need each other's result run together.
  // Persistent Pockets: a Space nobody opened this cycle still has its plan.
  const monthsEnsured = ensurePocketMonthsForSpace(
    supabase,
    userId,
    householdId,
  );
  const { monthStartStr: monthStart, nextMonthStr: monthEndExclusive } =
    await resolveFinancialPeriodRangeForUser(supabase, userId, dateYmd);
  const periodMonth = `${monthStart.slice(0, 7)}-01`;

  // Read recorded spending even when no budget or pockets exist. Keyset paging
  // avoids reporting a full budget from an API-capped or failed expense read.
  const expenseRead = readWalletLedgerPages<WalletNotificationExpense>(
    (afterId) => {
      let query = supabase
        .from("expenses")
        .select(
          "id,user_id,privacy_scope,amount_cents,category,analytics_is_final,analytics_spending_multiplier",
        )
        .eq("currency", currency)
        .eq("analytics_is_final", true)
        .or("is_recurring.eq.false,is_recurring.is.null")
        .is("deleted_at", null)
        .gte("date", monthStart)
        .lt("date", monthEndExclusive)
        .order("id", { ascending: true })
        .limit(1000);
      query = applyWalletScopeFilter({ query, scope, userId, householdId });
      if (afterId !== null) query = query.gt("id", afterId);
      return query;
    },
  );
  const budgetRead = monthsEnsured.then(() =>
    applyWalletScopeFilter({
      query: supabase
        .from("budgets")
        .select("id,total_budget_cents,currency")
        .eq("period_month", periodMonth)
        .eq("currency", currency),
      scope,
      userId,
      householdId,
    }).maybeSingle(),
  );
  budgetRead.catch(() => undefined);

  let monthTotalSpentCents = 0;
  for (const row of await expenseRead) {
    const isOtherMember = scope === "household" && row.user_id !== userId;
    if (
      isOtherMember &&
      row.privacy_scope !== "full" &&
      row.privacy_scope !== "balances_only"
    )
      continue;
    const spentCents = requireWalletNotificationCents(
      householdSpendingEffectCents(row),
    );
    monthTotalSpentCents = requireWalletNotificationCents(
      monthTotalSpentCents + spentCents,
    );
  }

  const { data: matchedBudget, error: matchedBudgetError } = await budgetRead;
  if (matchedBudgetError) throw matchedBudgetError;

  const budget = matchedBudget;

  if (!budget?.id) {
    return {
      scenario: "no_budget",
      monthTotalBudgetCents: 0,
      monthTotalSpentCents,
      monthTotalRemainingCents: -monthTotalSpentCents,
    };
  }

  const budgetCurrency =
    typeof budget.currency === "string" && budget.currency.trim().length > 0
      ? budget.currency.trim().toUpperCase()
      : currency;
  const monthTotalBudgetCents = requireWalletNotificationCents(
    budget.total_budget_cents,
  );
  const monthTotalRemainingCents = requireWalletNotificationCents(
    monthTotalBudgetCents - monthTotalSpentCents,
  );

  let envelopeQuery = supabase
    .from("budget_envelopes")
    .select(
      "id,name,budget_amount_cents,budget_percentage,rollover_enabled,rollover_group_id,opening_rollover_cents,carry_override_cents",
    )
    .eq("budget_id", budget.id)
    .eq("currency", budgetCurrency);
  envelopeQuery = applyWalletScopeFilter({
    query: envelopeQuery,
    scope,
    userId,
    householdId,
  });

  const { data: envelopesData, error: envelopesError } = await envelopeQuery;
  if (envelopesError) throw envelopesError;
  if (!Array.isArray(envelopesData)) throw new Error("Missing pocket rows");
  const envelopes = envelopesData as Array<any>;
  if (envelopes.length === 0) {
    return {
      scenario: "no_pockets",
      monthTotalBudgetCents,
      monthTotalSpentCents,
      monthTotalRemainingCents,
    };
  }

  const envelopeIds = envelopes
    .map((row) => (typeof row?.id === "string" ? row.id : null))
    .filter((id): id is string => Boolean(id));

  const [
    { data: allocationRowsData, error: allocationRowsError },
    { data: categoryLinksData, error: categoryLinksError },
    pocketSpent,
  ] = await Promise.all([
    supabase
      .from("envelope_allocations")
      .select("envelope_id,amount_cents")
      .eq("period_month", periodMonth)
      .in("envelope_id", envelopeIds),
    supabase
      .from("envelope_category_links")
      .select("envelope_id,category")
      .in("envelope_id", envelopeIds),
    loadPocketSpentCents(supabase, {
      userId,
      scope,
      householdId,
      budgetMonth: periodMonth,
      currency: budgetCurrency,
    }),
  ]);
  if (allocationRowsError) throw allocationRowsError;
  if (!Array.isArray(allocationRowsData)) {
    throw new Error("Missing pocket allocations");
  }
  const allocationRows = allocationRowsData as Array<any>;
  const allocationByEnvelopeId = new Map<string, number>();
  for (const row of allocationRows) {
    const envelopeId =
      typeof row?.envelope_id === "string" ? row.envelope_id : "";
    if (!envelopeId) continue;
    const amountCents = requireWalletNotificationCents(row?.amount_cents);
    allocationByEnvelopeId.set(envelopeId, amountCents);
  }

  if (categoryLinksError) throw categoryLinksError;
  if (!Array.isArray(categoryLinksData)) {
    throw new Error("Missing pocket links");
  }
  const categoryLinks = categoryLinksData as Array<any>;
  const categoriesByEnvelopeId = new Map<string, string[]>();
  for (const row of categoryLinks) {
    const envelopeId =
      typeof row?.envelope_id === "string" ? row.envelope_id : "";
    const linkedCategory = normalizePocketCategory(row?.category);
    if (!envelopeId || !linkedCategory) continue;
    const current = categoriesByEnvelopeId.get(envelopeId) ?? [];
    if (!current.includes(linkedCategory)) current.push(linkedCategory);
    categoriesByEnvelopeId.set(envelopeId, current);
  }

  // The category link decides which Pockets this capture is about (it has no
  // decisions yet); their spending is the app's month read. An unavailable
  // read leaves the Pocket out of the push instead of guessing.
  if (!pocketSpent.ok) {
    // The push still reports the month; it never names a Pocket figure the
    // server could not confirm.
    console.warn("[wallet-pocket-notification] Pocket spending unavailable");
    return {
      scenario: "category_unlinked",
      monthTotalBudgetCents,
      monthTotalSpentCents,
      monthTotalRemainingCents,
    };
  }

  const linkedPocketSummaries: PocketSummary[] = [];
  for (const row of envelopes) {
    const id = String(row.id);
    const linkedCategories = categoriesByEnvelopeId.get(id) ?? [];
    if (!linkedCategories.includes(normalizedCategory)) continue;
    // Only Pockets the app shows for this month.
    if (!pocketSpent.spentByEnvelopeId.has(id)) continue;
    const spentCents = requireWalletNotificationCents(
      pocketSpent.spentByEnvelopeId.get(id) ?? 0,
    );
    const baseLimit = requireWalletNotificationCents(
      allocationByEnvelopeId.get(id) ??
        row.budget_amount_cents ??
        Math.round(
          (Number(row.budget_percentage ?? 0) / 100) * monthTotalBudgetCents,
        ),
    );
    let incomingRolloverCents = 0;
    const rolloverEnabled = row.rollover_enabled === true;
    if (rolloverEnabled && row.carry_override_cents != null) {
      // A carry-over the user set replaces the calculated one and the
      // opening, as in the month the apps show.
      incomingRolloverCents =
        requireWalletNotificationCents(row.carry_override_cents) -
        requireWalletNotificationCents(row.opening_rollover_cents);
    } else if (rolloverEnabled) {
      const { data, error } = await supabase.rpc(
        "calculate_pocket_rollover_carry_v2",
        {
          p_user_id: userId,
          p_scope: scope,
          p_household_id: householdId,
          p_currency: budgetCurrency,
          p_envelope_name: row.name ?? "",
          p_rollover_group_id: row.rollover_group_id ?? null,
          p_budget_month: periodMonth,
        },
      );
      if (error) throw error;
      if (data == null) throw new Error("Missing pocket rollover");
      incomingRolloverCents = requireWalletNotificationCents(data);
    }
    const limitCents = requireWalletNotificationCents(
      baseLimit +
        incomingRolloverCents +
        (rolloverEnabled
          ? requireWalletNotificationCents(row.opening_rollover_cents)
          : 0),
    );
    linkedPocketSummaries.push({
      id,
      name: typeof row.name === "string" ? row.name.trim() : "",
      limitCents,
      hasLimit: baseLimit > 0 || rolloverEnabled,
      spentCents,
      remainingCents: requireWalletNotificationCents(limitCents - spentCents),
    });
  }

  if (linkedPocketSummaries.length === 0) {
    return {
      scenario: "category_unlinked",
      monthTotalBudgetCents,
      monthTotalSpentCents,
      monthTotalRemainingCents,
    };
  }

  linkedPocketSummaries.sort(
    (a, b) =>
      Number(b.hasLimit && Boolean(b.name)) -
        Number(a.hasLimit && Boolean(a.name)) ||
      a.remainingCents - b.remainingCents,
  );
  return {
    scenario: "linked",
    monthTotalBudgetCents,
    monthTotalSpentCents,
    monthTotalRemainingCents,
    pocket: linkedPocketSummaries[0],
  };
}

export async function resolveWalletNotificationSpaceLabel(params: {
  supabase: any;
  householdId: string | null;
  isPortfolio: boolean;
  language?: unknown;
}): Promise<string> {
  const { supabase, householdId, isPortfolio, language } = params;
  const { t } = createNotificationTranslator(language);

  if (!householdId) {
    return t("your personal space");
  }

  try {
    const { data: household, error } = await supabase
      .from("households")
      .select("name")
      .eq("id", householdId)
      .maybeSingle();

    if (!error && typeof household?.name === "string") {
      const trimmedName = household.name.replace(/\s+/g, " ").trim();
      if (trimmedName.length > 0) {
        const displayName =
          trimmedName.length <= 40
            ? trimmedName
            : `${trimmedName.slice(0, 37)}...`;
        return displayName;
      }
    }
  } catch (_) {
    // Non-blocking best-effort lookup only.
  }

  return isPortfolio ? t("your private space") : t("your shared space");
}

function buildWalletPocketNotificationMessage(params: {
  insight: WalletPocketInsight;
  amountCents: number;
  currency: string;
  category: string;
  spaceLabel: string;
  language?: unknown;
}): { title: string; body: string; scenario: string } {
  const { insight, amountCents, currency, category, spaceLabel, language } =
    params;
  const { t } = createNotificationTranslator(language);
  const amountLabel = formatCurrencyAmount(amountCents, currency);
  const displayCategory = formatWalletNotificationCategory(category, language);
  const title = t`Moneko captured ${amountLabel}`;
  const headerLine = t`💸 ${amountLabel} -> ${spaceLabel}`;
  const categoryLine = t`🏷️ ${displayCategory}`;
  const buildBody = (thirdLine: string) =>
    `${headerLine}\n${categoryLine}\n${thirdLine}`;

  const pocket = insight.scenario === "linked" ? insight.pocket : undefined;
  const hasPocketLimit = pocket && pocket.hasLimit && pocket.name;
  if (hasPocketLimit) {
    if (pocket.remainingCents < 0) {
      const overLabel = formatCurrencyAmount(
        Math.abs(pocket.remainingCents),
        currency,
      );
      return {
        title,
        body: buildBody(
          t`⚠️ ${overLabel} over budget for ${pocket.name} this month`,
        ),
        scenario: "linked_over",
      };
    }
    const remainingLabel = formatCurrencyAmount(
      pocket.remainingCents,
      currency,
    );
    return {
      title,
      body: buildBody(
        t`🪙 ${remainingLabel} left for ${pocket.name} this month`,
      ),
      scenario: "linked",
    };
  }

  if (insight.monthTotalBudgetCents > 0) {
    if (insight.monthTotalRemainingCents < 0) {
      const overLabel = formatCurrencyAmount(
        Math.abs(insight.monthTotalRemainingCents),
        currency,
      );
      return {
        title,
        body: buildBody(t`⚠️ ${overLabel} over budget this month`),
        scenario: insight.scenario,
      };
    }
    const remainingLabel = formatCurrencyAmount(
      insight.monthTotalRemainingCents,
      currency,
    );
    return {
      title,
      body: buildBody(t`🪙 ${remainingLabel} left in your budget this month`),
      scenario: insight.scenario,
    };
  }

  const spentLabel = formatCurrencyAmount(
    insight.monthTotalSpentCents,
    currency,
  );
  return {
    title,
    body: buildBody(t`💰 ${spentLabel} spent this month`),
    scenario: insight.scenario,
  };
}

export async function sendWalletPocketNotificationBestEffort(params: {
  supabase: any;
  userId: string;
  householdId: string | null;
  isPortfolio: boolean;
  amountCents: number;
  currency: string;
  category: string;
  dateYmd: string;
  expenseId: string;
  /** The user's preferred language, when the caller has just read it. */
  language?: unknown;
}): Promise<void> {
  const {
    supabase,
    userId,
    householdId,
    isPortfolio,
    amountCents,
    currency,
    category,
    dateYmd,
    expenseId,
  } = params;

  try {
    const devices = await fetchActiveDevices(supabase, userId);
    if (!devices.length) return;

    let language = params.language;
    if (language === undefined) {
      const { data: contact, error: contactError } = await supabase
        .from("user_contacts")
        .select("preferred_language")
        .eq("user_id", userId)
        .order("id", { ascending: false })
        .limit(1)
        .maybeSingle();
      if (contactError)
        throw new Error("Wallet notification language lookup failed");
      language = contact?.preferred_language;
    }

    const content = Promise.all([
      resolveWalletNotificationSpaceLabel({
        supabase,
        householdId,
        isPortfolio,
        language,
      }),
      buildWalletPocketInsight({
        supabase,
        userId,
        householdId,
        isPortfolio,
        category,
        currency,
        dateYmd,
      }),
    ]);
    // Without a token nothing is sent, whatever the content.
    content.catch(() => undefined);
    const accessToken = await getFcmAccessToken();
    if (!accessToken) return;
    const [spaceLabel, insight] = await content;
    const message = buildWalletPocketNotificationMessage({
      insight,
      amountCents,
      currency,
      category,
      spaceLabel,
      language,
    });
    const deepLink = buildNotificationDeepLink("expense_added", {
      expense_id: expenseId,
      household_id: householdId ?? "",
    });

    const scope = resolveWalletBudgetScope(householdId, isPortfolio);
    const payloadData: Record<string, string> = {
      event_type: "expense_added",
      notification_type: "wallet_pocket_update",
      expense_id: expenseId,
      scope,
      scenario: message.scenario,
      currency,
      category,
      amount_cents: String(amountCents),
      household_id: householdId ?? "",
      deep_link: deepLink,
    };

    await Promise.allSettled(
      devices.map((device) =>
        sendFcmV1Notification({
          supabase,
          deviceToken: device.token,
          title: message.title,
          body: message.body,
          data: payloadData,
          accessToken,
          platform: device.platform ?? undefined,
        }),
      ),
    );
  } catch (error) {
    console.error(
      "[wallet-pocket-notification] Wallet pocket notification failed (non-blocking):",
      error,
    );
    // The transaction is saved; only its push is missing.
    await reportEdgeFunctionError({
      functionName: "shared/wallet-pocket-notification",
      error,
      severity: "warning",
      code: "WALLET_POCKET_NOTIFICATION_FAILED",
      phase: "send_wallet_pocket_notification",
      recovery: "degraded",
      persistence: "persisted",
      userId,
      context: { expenseId },
    });
  }
}
