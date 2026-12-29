/**
 * Push confirmations sent only to the person who stored a transaction.
 *
 * Expenses use the wallet capture message (what was saved, category, Space and
 * the Pocket or monthly budget position). Income reports the cycle's income so
 * far. Several transactions logged together produce one summary. Other Space
 * members keep receiving their existing household notifications separately.
 *
 * Every sender is best-effort: a failed lookup or delivery is logged and never
 * changes the outcome of the save that triggered it. A receipt summary is sent
 * by the save that stores its last item, so a receipt with an item that never
 * reaches the server (permanently rejected or removed while queued) gets no
 * push. Delivery is direct FCM without a retry queue.
 */

import { buildNotificationDeepLink } from "./notification-delivery.ts";
import {
  createNotificationCopy,
  itemLabels,
  type NotificationCopy,
} from "./notification-copy.ts";
import { loadNotificationDetails } from "./notification-details.ts";
import { resolveFinancialPeriodRangeForUser } from "./budgets-helpers.ts";
import {
  type HouseholdEconomicTransaction,
  householdIncomeEffectCents,
} from "./household-summary-economics.ts";
import { readWalletLedgerPages } from "./wallet-ledger-pages.ts";
import {
  applyWalletScopeFilter,
  describeSavedItem,
  describeSavedPlace,
  fetchActiveDevices,
  getFcmAccessToken,
  requireWalletNotificationCents,
  resolveWalletBudgetScope,
  sendFcmV1Notification,
  sendWalletPocketNotificationBestEffort,
} from "./wallet-pocket-notification.ts";

// ─── Actor confirmations for ordinary saves ─────────────────────────────────

const MAX_GROUP_IDEMPOTENCY_KEYS = 500;
const MAX_IDEMPOTENCY_KEY_LENGTH = 255;
const GROUP_READ_CHUNK_SIZE = 100;

export type ActorNotificationRequest =
  | { kind: "single" }
  | { kind: "group"; idempotencyKeys: string[] };

export interface ActorNotificationTransaction {
  id: string;
  type: "expense" | "income";
  amountCents: number;
  currency: string;
  category: string;
  dateYmd: string;
  householdId: string | null;
  isPortfolio: boolean;
}

interface WalletNotificationIncome extends HouseholdEconomicTransaction {
  id: string;
  user_id: string;
  privacy_scope: string | null;
}

// Callers opt in explicitly. A receipt group lists the save keys of every
// ordinary item it produced; a malformed group cannot be trusted to complete,
// so this transaction is then confirmed on its own.
export function parseActorNotificationRequest(
  value: unknown,
  ownIdempotencyKey: string | null,
): ActorNotificationRequest | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const request = value as Record<string, unknown>;
  if (request.version !== 1) return null;
  if (request.groupIdempotencyKeys === undefined) return { kind: "single" };

  const keys = request.groupIdempotencyKeys;
  const ownKey = ownIdempotencyKey?.trim();
  if (
    !Array.isArray(keys) ||
    !ownKey ||
    keys.length < 2 ||
    keys.length > MAX_GROUP_IDEMPOTENCY_KEYS
  ) {
    return { kind: "single" };
  }
  const normalized: string[] = [];
  for (const key of keys) {
    if (typeof key !== "string") return { kind: "single" };
    const trimmed = key.trim();
    if (!trimmed || trimmed.length > MAX_IDEMPOTENCY_KEY_LENGTH) {
      return { kind: "single" };
    }
    normalized.push(trimmed);
  }
  if (
    new Set(normalized).size !== normalized.length ||
    !normalized.includes(ownKey)
  ) {
    return { kind: "single" };
  }
  return { kind: "group", idempotencyKeys: normalized };
}

export function actorNotificationTransactionFromRow(
  row: unknown,
  isPortfolio: boolean,
): ActorNotificationTransaction | null {
  if (!row || typeof row !== "object") return null;
  const record = row as Record<string, unknown>;
  const id = typeof record.id === "string" ? record.id.trim() : "";
  const type = record.type;
  const amountCents = Number(record.amount_cents);
  const currency =
    typeof record.currency === "string"
      ? record.currency.trim().toUpperCase()
      : "";
  const dateYmd =
    typeof record.date === "string" ? record.date.trim().slice(0, 10) : "";
  if (
    !id ||
    (type !== "expense" && type !== "income") ||
    !Number.isSafeInteger(amountCents) ||
    !currency ||
    dateYmd.length !== 10
  ) {
    return null;
  }
  const householdId =
    typeof record.household_id === "string" && record.household_id.trim()
      ? record.household_id.trim()
      : null;
  return {
    id,
    type,
    amountCents,
    currency,
    category: typeof record.category === "string" ? record.category : "",
    dateYmd,
    householdId,
    isPortfolio: householdId !== null && isPortfolio,
  };
}

// Income recorded in the saved currency for the actor's current financial
// cycle and Space. Other members' private income is never counted.
export async function readMonthIncomeCents(params: {
  supabase: any;
  userId: string;
  householdId: string | null;
  isPortfolio: boolean;
  currency: string;
  dateYmd: string;
}): Promise<number> {
  const { supabase, userId, householdId, isPortfolio, currency, dateYmd } =
    params;
  const scope = resolveWalletBudgetScope(householdId, isPortfolio);
  const { monthStartStr: monthStart, nextMonthStr: monthEndExclusive } =
    await resolveFinancialPeriodRangeForUser(supabase, userId, dateYmd);

  const rows = await readWalletLedgerPages<WalletNotificationIncome>(
    (afterId) => {
      let query = supabase
        .from("expenses")
        .select(
          "id,user_id,privacy_scope,amount_cents,analytics_is_final,analytics_counts_toward_income",
        )
        .eq("currency", currency)
        .eq("analytics_is_final", true)
        .eq("analytics_counts_toward_income", true)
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

  let totalCents = 0;
  for (const row of rows) {
    const isOtherMember = scope === "household" && row.user_id !== userId;
    if (
      isOtherMember &&
      row.privacy_scope !== "full" &&
      row.privacy_scope !== "balances_only"
    )
      continue;
    totalCents = requireWalletNotificationCents(
      totalCents + householdIncomeEffectCents(row),
    );
  }
  return totalCents;
}

export function buildIncomeNotificationMessage(
  copy: NotificationCopy,
  income: {
    name: string | null | undefined;
    amountCents: number;
    currency: string;
    category: string;
    householdId: string | null;
    spaceName: string | null | undefined;
    monthIncomeCents: number;
  },
): { title: string; body: string } {
  const { t } = copy;
  const total = copy.amount(income.monthIncomeCents, income.currency);
  return {
    title: describeSavedItem(
      copy,
      income.name,
      copy.amount(income.amountCents, income.currency),
    ),
    body: [
      describeSavedPlace(
        copy,
        income.category,
        income.householdId,
        income.spaceName,
      ),
      t`${total} income so far this month`,
    ].join("\n"),
  };
}

type SavedAmount = Pick<
  ActorNotificationTransaction,
  "type" | "amountCents" | "currency"
>;

// Amounts stay in their own currencies; they are never converted or added
// across currencies.
function formatNativeAmounts(
  copy: NotificationCopy,
  transactions: SavedAmount[],
): string {
  const totals = new Map<string, number>();
  for (const transaction of transactions) {
    totals.set(
      transaction.currency,
      requireWalletNotificationCents(
        (totals.get(transaction.currency) ?? 0) + transaction.amountCents,
      ),
    );
  }
  return [...totals]
    .map(([currency, cents]) => copy.amount(cents, currency))
    .join(" + ");
}

export function buildTransactionSummaryMessage(
  copy: NotificationCopy,
  {
    transactions,
    names,
    spaceNames,
  }: {
    transactions: SavedAmount[];
    /** What the first of them are called; empty when that is not known. */
    names: string[];
    spaceNames: string[];
  },
): { title: string; body: string } {
  const { t } = copy;
  const count = transactions.length;
  const saved = copy.list([...new Set(names)], names.length < count);
  const expenses = transactions.filter((item) => item.type === "expense");
  const income = transactions.filter((item) => item.type === "income");
  return {
    title:
      names.length > 0
        ? t`All saved: ${saved}`
        : t`Transactions saved: ${count}`,
    body: [
      expenses.length > 0 &&
        t`Expenses: ${expenses.length} · ${formatNativeAmounts(copy, expenses)}`,
      income.length > 0 &&
        t`Income: ${income.length} · ${formatNativeAmounts(copy, income)}`,
      copy.list(spaceNames),
    ]
      .filter(Boolean)
      .join("\n"),
  };
}

// Returns the receipt's live ordinary transactions once every listed save key
// is stored for this actor, or null while any item is still on its way.
export async function loadCompletedActorNotificationGroup(params: {
  supabase: any;
  userId: string;
  idempotencyKeys: string[];
}): Promise<ActorNotificationTransaction[] | null> {
  const { supabase, userId, idempotencyKeys } = params;
  const rowsByKey = new Map<string, Record<string, unknown>>();
  for (
    let offset = 0;
    offset < idempotencyKeys.length;
    offset += GROUP_READ_CHUNK_SIZE
  ) {
    const chunk = idempotencyKeys.slice(offset, offset + GROUP_READ_CHUNK_SIZE);
    const { data, error } = await supabase
      .from("expenses")
      .select(
        "id,idempotency_key,type,amount_cents,currency,category,date,household_id,is_recurring,deleted_at",
      )
      .eq("user_id", userId)
      .in("idempotency_key", chunk);
    if (error) throw error;
    if (!Array.isArray(data))
      throw new Error("Receipt group read returned no rows");
    for (const row of data) {
      const key = row?.idempotency_key;
      if (typeof key === "string") rowsByKey.set(key, row);
    }
  }
  if (idempotencyKeys.some((key) => !rowsByKey.has(key))) return null;

  // A row removed after saving still completes the receipt but is not listed.
  const live = idempotencyKeys
    .map((key) => rowsByKey.get(key)!)
    .filter((row) => row.deleted_at == null && row.is_recurring !== true);
  const householdIds = [
    ...new Set(
      live
        .map((row) => row.household_id)
        .filter((id): id is string => typeof id === "string" && id.length > 0),
    ),
  ];
  const portfolioIds = new Set<string>();
  if (householdIds.length > 0) {
    const { data, error } = await supabase
      .from("households")
      .select("id,is_portfolio")
      .in("id", householdIds);
    if (error) throw error;
    if (!Array.isArray(data))
      throw new Error("Receipt group Space read returned no rows");
    for (const row of data) {
      if (row?.is_portfolio === true && typeof row.id === "string") {
        portfolioIds.add(row.id);
      }
    }
  }
  return live
    .map((row) =>
      actorNotificationTransactionFromRow(
        row,
        typeof row.household_id === "string" &&
          portfolioIds.has(row.household_id),
      ),
    )
    .filter((item): item is ActorNotificationTransaction => item !== null);
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value),
  );
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

// Items of one receipt reach the server separately and can complete it in
// overlapping requests. The unique service-only key lets exactly one of them
// send the summary; the key stores a digest, never the save keys themselves.
export async function claimActorNotificationGroup(params: {
  supabase: any;
  userId: string;
  idempotencyKeys: string[];
}): Promise<boolean> {
  const { supabase, userId, idempotencyKeys } = params;
  const digest = await sha256Hex([...idempotencyKeys].sort().join("\n"));
  const { error } = await supabase.from("idempotency_keys").insert({
    key: `actor_notification_group|${userId}|${digest}`,
    user_id: userId,
  });
  if (!error) return true;
  if (error.code === "23505") return false;
  throw error;
}

async function loadActorNotificationLanguage(
  supabase: any,
  userId: string,
): Promise<unknown> {
  const { data: contact, error } = await supabase
    .from("user_contacts")
    .select("preferred_language")
    .eq("user_id", userId)
    .order("id", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw new Error("Actor notification language lookup failed");
  return contact?.preferred_language;
}

async function deliverActorNotification(params: {
  supabase: any;
  devices: Array<{ token: string; platform: string | null }>;
  accessToken: string;
  title: string;
  body: string;
  data: Record<string, string>;
}): Promise<void> {
  const { supabase, devices, accessToken, title, body, data } = params;
  await Promise.allSettled(
    devices.map((device) =>
      sendFcmV1Notification({
        supabase,
        deviceToken: device.token,
        title,
        body,
        data,
        accessToken,
        platform: device.platform ?? undefined,
      }),
    ),
  );
}

export async function sendActorTransactionNotificationBestEffort(params: {
  supabase: any;
  userId: string;
  transaction: ActorNotificationTransaction;
}): Promise<void> {
  const { supabase, userId, transaction } = params;
  if (transaction.type === "expense") {
    await sendWalletPocketNotificationBestEffort({
      supabase,
      userId,
      householdId: transaction.householdId,
      isPortfolio: transaction.isPortfolio,
      amountCents: transaction.amountCents,
      currency: transaction.currency,
      category: transaction.category,
      dateYmd: transaction.dateYmd,
      expenseId: transaction.id,
    });
    return;
  }

  try {
    const devices = await fetchActiveDevices(supabase, userId);
    if (!devices.length) return;
    const language = await loadActorNotificationLanguage(supabase, userId);
    const accessToken = await getFcmAccessToken();
    if (!accessToken) return;

    const [details, monthIncomeCents] = await Promise.all([
      loadNotificationDetails(
        supabase,
        {
          id: transaction.id,
          household_id: transaction.householdId,
          event_type: "income_added",
          payload: { expense_id: transaction.id },
        },
        userId,
      ),
      readMonthIncomeCents({
        supabase,
        userId,
        householdId: transaction.householdId,
        isPortfolio: transaction.isPortfolio,
        currency: transaction.currency,
        dateYmd: transaction.dateYmd,
      }),
    ]);
    const message = buildIncomeNotificationMessage(
      createNotificationCopy(language, { eventId: transaction.id }),
      {
        ...transaction,
        name: details.items.get(transaction.id)?.name,
        spaceName: details.space?.name,
        monthIncomeCents,
      },
    );
    const householdId = transaction.householdId ?? "";
    await deliverActorNotification({
      supabase,
      devices,
      accessToken,
      title: message.title,
      body: message.body,
      data: {
        event_type: "income_added",
        notification_type: "actor_income_update",
        expense_id: transaction.id,
        scope: resolveWalletBudgetScope(
          transaction.householdId,
          transaction.isPortfolio,
        ),
        currency: transaction.currency,
        category: transaction.category,
        amount_cents: String(transaction.amountCents),
        household_id: householdId,
        deep_link: buildNotificationDeepLink("income_added", {
          expense_id: transaction.id,
          household_id: householdId,
        }),
      },
    });
  } catch (error) {
    console.error(
      "[actor-transaction-notification] Income notification failed (non-blocking):",
      error,
    );
  }
}

export async function sendActorTransactionSummaryBestEffort(params: {
  supabase: any;
  userId: string;
  transactions: ActorNotificationTransaction[];
}): Promise<void> {
  const { supabase, userId, transactions } = params;
  if (transactions.length === 0) return;
  if (transactions.length === 1) {
    await sendActorTransactionNotificationBestEffort({
      supabase,
      userId,
      transaction: transactions[0],
    });
    return;
  }

  try {
    const devices = await fetchActiveDevices(supabase, userId);
    if (!devices.length) return;
    const language = await loadActorNotificationLanguage(supabase, userId);
    const accessToken = await getFcmAccessToken();
    if (!accessToken) return;

    const copy = createNotificationCopy(language, {
      eventId: transactions[0].id,
    });
    const spaceIds = [...new Set(transactions.map((item) => item.householdId))];
    const details = await Promise.all(
      spaceIds.map((spaceId) =>
        loadNotificationDetails(
          supabase,
          {
            id: transactions[0].id,
            household_id: spaceId,
            event_type: "transactions_logged",
            payload: {
              expense_ids: transactions
                .filter((item) => item.householdId === spaceId)
                .slice(0, 3)
                .map((item) => item.id),
            },
          },
          userId,
        ),
      ),
    );
    const message = buildTransactionSummaryMessage(copy, {
      transactions,
      names: itemLabels(
        details.flatMap((space) => [...space.items.values()]),
        copy,
      ).slice(0, 3),
      spaceNames: spaceIds.flatMap((spaceId, index) =>
        spaceId ? (details[index].space?.name ?? []) : copy.t("Personal"),
      ),
    });
    const householdId = spaceIds.length === 1 ? (spaceIds[0] ?? "") : "";
    await deliverActorNotification({
      supabase,
      devices,
      accessToken,
      title: message.title,
      body: message.body,
      data: {
        event_type: "transactions_logged",
        notification_type: "actor_transaction_summary",
        transaction_count: String(transactions.length),
        household_id: householdId,
        deep_link: buildNotificationDeepLink("transactions_logged", {
          household_id: householdId,
        }),
      },
    });
  } catch (error) {
    console.error(
      "[actor-transaction-notification] Summary notification failed (non-blocking):",
      error,
    );
  }
}

export async function notifyActorAfterSave(params: {
  supabase: any;
  userId: string;
  request: ActorNotificationRequest | null;
  isRecurring: boolean;
  transaction: ActorNotificationTransaction | null;
}): Promise<void> {
  const { supabase, userId, request, isRecurring, transaction } = params;
  if (!request || isRecurring || !transaction) return;
  if (request.kind === "single") {
    await sendActorTransactionNotificationBestEffort({
      supabase,
      userId,
      transaction,
    });
    return;
  }
  try {
    const group = await loadCompletedActorNotificationGroup({
      supabase,
      userId,
      idempotencyKeys: request.idempotencyKeys,
    });
    if (
      group &&
      (await claimActorNotificationGroup({
        supabase,
        userId,
        idempotencyKeys: request.idempotencyKeys,
      }))
    ) {
      await sendActorTransactionSummaryBestEffort({
        supabase,
        userId,
        transactions: group,
      });
    }
  } catch (error) {
    console.error(
      "[actor-transaction-notification] Receipt summary failed (non-blocking):",
      error,
    );
  }
}

// Delivery continues after the response when the platform keeps the worker
// alive; otherwise the caller waits so the push is not cut off.
export function scheduleActorNotification(
  task: Promise<void>,
): Promise<void> | null {
  const guarded = task.catch((error) => {
    console.error(
      "[actor-transaction-notification] Notification task failed (non-blocking):",
      error,
    );
  });
  const runtime = (
    globalThis as {
      EdgeRuntime?: { waitUntil?: (task: Promise<unknown>) => void };
    }
  ).EdgeRuntime;
  if (typeof runtime?.waitUntil === "function") {
    runtime.waitUntil(guarded);
    return null;
  }
  return guarded;
}
