import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.7";
import { assertScopeAccess } from "../shared/accounts.ts";
import { corsHeaders, getCorsHeaders } from "../shared/cors.ts";
import { authenticateUserOrInternal } from "../shared/auth.ts";
import { decryptSecret } from "../shared/token-encryption.ts";
import {
  reportEdgeFunctionError,
  withEdgeErrorReporting,
} from "../shared/edge-error-alert.ts";
import { isTransientBankNetworkError } from "../shared/bank-retry.ts";
import { classifyPlaidFailure } from "../shared/plaid-error-report.ts";
import {
  canUsePlaidBankSync,
  loadPlaidUserAccessState,
} from "../shared/plaid-access.ts";
import { enqueuePlaidSyncJob } from "../shared/plaid-sync-jobs.ts";
import {
  type BankPayment,
  getPlaidAccounts,
  PLAID_PROVIDER,
  PlaidError,
  PlaidTransaction,
  syncPlaidTransactions,
} from "../shared/plaid-client.ts";
import {
  mergePlaidSyncStatusMetadata,
  plaidSyncStatusFromTransactionsUpdateStatus,
  readPlaidSyncStatusMetadata,
} from "../shared/plaid-sync-status.ts";
import { fetchCompletePlaidSyncBatch } from "../shared/plaid-sync-batch.ts";
import { readRemovedBankAccountIds } from "../shared/plaid-removed-transactions.ts";
import {
  type ExpensePreview,
  type LinkedWalletRecord,
  loadLinkedWalletsForBankAccounts,
  preparePlaidAccounts,
  preparePlaidPayments,
  sanitizeOptionalUuid,
} from "../shared/bank-sync.ts";
import { applyUserCategories } from "../shared/bank-payment-categories.ts";
import { rebindBankAccountExpensesToWallet } from "../shared/bank-wallet-binding.ts";
import {
  refreshPlaidRecurringTemplates,
  type SyncProblem,
} from "../shared/plaid-recurring.ts";
import {
  PLAID_NO_ACCOUNTS_RELINK_STATE,
  requiresPlaidRelinkForError,
  resolvePlaidRelinkStateForError,
} from "../shared/plaid-update-mode.ts";
import { supabaseSecretKey } from "../shared/supabase-keys.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL");
const SUPABASE_SERVICE_ROLE_KEY = supabaseSecretKey();
const MANUAL_SYNC_COOLDOWN_HOURS = 24;
// Errors that pass by themselves, as is_transient_error_v1 in the database:
// conflicts, no room, locks, timeouts and restarts, system errors.
const TRANSIENT_POSTGRES_CLASSES = ["40", "53", "55", "57", "58"];
const SYNC_LOCK_HEARTBEAT_INTERVAL_MS = 5 * 60 * 1000;
const SYNC_LEASE_NETWORK_RETRY_DELAYS_MS = [250, 750] as const;

if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
  console.error("Supabase credentials missing for plaid-sync-transactions");
}

interface SyncRequest {
  connectionId?: string;
  bankAccountId?: string;
  cursorOverride?: string;
  targetHouseholdId?: string;
  expectedCursorGeneration?: number;
}

interface SyncSummary {
  connectionId: string;
  inserted: number;
  updated: number;
  removed: number;
  /** New payments the user had already recorded themselves. */
  matched: number;
  skipped: number;
  accountsProcessed: number;
  status: "succeeded" | "pending" | "error";
  error?: string;
  errorCode?: string;
  nextEligibleAt?: string;
  addedTransactions: ExpensePreview[];
  syncStatus?: {
    initialUpdateComplete: boolean | null;
    historicalUpdateComplete: boolean | null;
    webhookCode: string | null;
    updatedAt: string | null;
  } | null;
}

Deno.serve(withEdgeErrorReporting("plaid-sync-transactions", async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  const headers = getCorsHeaders(req.headers.get("Origin") || undefined);

  if (req.method !== "POST") {
    return new Response(JSON.stringify({ error: "Method not allowed" }), {
      status: 405,
      headers: { ...headers, "Content-Type": "application/json" },
    });
  }

  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
    return new Response(
      JSON.stringify({ error: "Server configuration error" }),
      {
        status: 500,
        headers: { ...headers, "Content-Type": "application/json" },
      },
    );
  }

  try {
    const body = (await req.json().catch(() => ({}))) as SyncRequest;
    const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
      auth: {
        autoRefreshToken: false,
        persistSession: false,
        detectSessionInUrl: false,
      },
      global: {
        headers: { "X-Client-Info": "moneko-plaid-sync-transactions" },
      },
    });

    const authResult = await authenticateUserOrInternal(
      req,
      supabase,
      body.connectionId,
    );
    if (!authResult.success || !authResult.userId) {
      return new Response(
        JSON.stringify({ error: authResult.error || "Unauthorized" }),
        {
          status: authResult.statusCode || 401,
          headers: { ...headers, "Content-Type": "application/json" },
        },
      );
    }

    const accessState = await loadPlaidUserAccessState(
      supabase,
      authResult.userId,
    );
    if (!canUsePlaidBankSync(accessState)) {
      return new Response(
        JSON.stringify({
          error:
            "Bank sync is available during an active trial or with an active paid plan.",
          errorCode: "plaid_subscription_required",
        }),
        {
          status: 403,
          headers: { ...headers, "Content-Type": "application/json" },
        },
      );
    }

    const enforceManualCooldown = !authResult.isInternalService;

    let accountFilter: BankAccountRow | null = null;
    if (body.bankAccountId) {
      const { data: account, error: accountError } = await supabase
        .from("bank_accounts")
        .select(
          "id, user_id, bank_connection_id, plaid_account_id, currency, type, subtype",
        )
        .eq("id", body.bankAccountId)
        .maybeSingle();

      if (accountError) {
        console.error("[plaid-sync] Failed to load bank account", accountError);
        await reportEdgeFunctionError({
          functionName: "plaid-sync-transactions",
          error: accountError,
          userId: authResult.userId,
          context: {
            phase: "load_bank_account",
            bank_account_id: body.bankAccountId,
          },
        });
        return new Response(
          JSON.stringify({ error: "Failed to load bank account" }),
          {
            status: 500,
            headers: { ...headers, "Content-Type": "application/json" },
          },
        );
      }

      if (!account || account.user_id !== authResult.userId) {
        return new Response(
          JSON.stringify({ error: "Bank account not found" }),
          {
            status: 404,
            headers: { ...headers, "Content-Type": "application/json" },
          },
        );
      }

      accountFilter = account;
    }

    let connectionsQuery = supabase
      .from("bank_connections")
      .select(
        "id, user_id, household_id, country_code, metadata, access_token_encrypted, plaid_access_token_encrypted, cursor, plaid_cursor, cursor_generation, status, item_status, item_health_state, relink_state, last_successful_sync_at, removed_at",
      )
      .eq("user_id", authResult.userId)
      .eq("provider", PLAID_PROVIDER)
      .is("removed_at", null)
      .or("item_status.is.null,item_status.not.in.(removed,pending_removal)")
      .neq("status", "disabled");

    if (
      body.connectionId &&
      accountFilter &&
      accountFilter.bank_connection_id !== body.connectionId
    ) {
      return new Response(
        JSON.stringify({ error: "Bank account does not belong to connection" }),
        {
          status: 400,
          headers: { ...headers, "Content-Type": "application/json" },
        },
      );
    }

    const requestedConnectionId =
      body.connectionId ?? accountFilter?.bank_connection_id;
    if (requestedConnectionId) {
      connectionsQuery = connectionsQuery.eq("id", requestedConnectionId);
    }

    const { data: connections, error: connectionsError } =
      await connectionsQuery;
    if (connectionsError) {
      console.error(
        "[plaid-sync] Failed to load connections",
        connectionsError,
      );
      await reportEdgeFunctionError({
        functionName: "plaid-sync-transactions",
        error: connectionsError,
        userId: authResult.userId,
        context: {
          phase: "load_bank_connections",
          connection_id: body.connectionId || null,
        },
      });
      return new Response(
        JSON.stringify({ error: "Failed to load connections" }),
        {
          status: 500,
          headers: { ...headers, "Content-Type": "application/json" },
        },
      );
    }

    if (!connections?.length) {
      return new Response(
        JSON.stringify({ error: "No bank connections found" }),
        {
          status: 404,
          headers: { ...headers, "Content-Type": "application/json" },
        },
      );
    }

    const requestedTargetHouseholdId = sanitizeOptionalUuid(
      body.targetHouseholdId,
    );
    if (body.targetHouseholdId && !requestedTargetHouseholdId) {
      return new Response(
        JSON.stringify({ error: "Invalid targetHouseholdId" }),
        {
          status: 400,
          headers: { ...headers, "Content-Type": "application/json" },
        },
      );
    }

    if (
      requestedTargetHouseholdId &&
      !authResult.isInternalService &&
      !(await assertScopeAccess(
        supabase as any,
        authResult.userId,
        requestedTargetHouseholdId,
      ))
    ) {
      return new Response(JSON.stringify({ error: "Forbidden scope" }), {
        status: 403,
        headers: { ...headers, "Content-Type": "application/json" },
      });
    }

    const connectionIds = connections.map((conn) => conn.id);
    const { data: bankAccounts, error: bankAccountError } = await supabase
      .from("bank_accounts")
      .select(
        "id, bank_connection_id, plaid_account_id, provider_account_id, currency, type, subtype, status, last_synced_at, previous_bank_account_ids, history_imported_through",
      )
      .in("bank_connection_id", connectionIds);

    if (bankAccountError) {
      console.error(
        "[plaid-sync] Failed to load bank accounts",
        bankAccountError,
      );
      await reportEdgeFunctionError({
        functionName: "plaid-sync-transactions",
        error: bankAccountError,
        userId: authResult.userId,
        context: {
          phase: "load_bank_accounts",
          connection_ids: connectionIds,
        },
      });
      return new Response(
        JSON.stringify({ error: "Failed to load accounts" }),
        {
          status: 500,
          headers: { ...headers, "Content-Type": "application/json" },
        },
      );
    }

    const accountMap = new Map<string, BankAccountRow>();
    (bankAccounts || []).forEach((account) => {
      const providerAccountId =
        account.provider_account_id || account.plaid_account_id;
      const key = `${account.bank_connection_id}:${providerAccountId}`;
      accountMap.set(key, account);
    });
    const cursorOverride = authResult.isInternalService
      ? body.cursorOverride
      : undefined;

    const summaries: SyncSummary[] = [];
    let totalInserted = 0;
    let totalUpdated = 0;
    let totalRemoved = 0;
    const allAdded: ExpensePreview[] = [];

    for (const connection of connections) {
      const summary = await syncConnection({
        connection,
        accountMap,
        supabase: supabase as any,
        userId: authResult.userId,
        accountFilter,
        cursorOverride,
        targetHouseholdId: requestedTargetHouseholdId,
        enforceManualCooldown,
        expectedCursorGeneration: authResult.isInternalService
          ? body.expectedCursorGeneration
          : undefined,
      });
      summaries.push(summary);
      totalInserted += summary.inserted;
      totalUpdated += summary.updated;
      totalRemoved += summary.removed;
      allAdded.push(...summary.addedTransactions);
    }

    const manualCooldownOnly =
      enforceManualCooldown &&
      summaries.length > 0 &&
      summaries.every(
        (summary) => summary.errorCode === "MANUAL_SYNC_COOLDOWN",
      );

    if (manualCooldownOnly) {
      const retryAt = summaries
        .map((summary) => summary.nextEligibleAt)
        .filter((value): value is string => typeof value === "string")
        .sort()[0];
      return new Response(
        JSON.stringify({
          error: "Manual sync is available once every 24 hours.",
          retryAt,
          connections: summaries,
        }),
        {
          status: 429,
          headers: { ...headers, "Content-Type": "application/json" },
        },
      );
    }

    return new Response(
      JSON.stringify({
        success: true,
        status: summaries.every((item) => item.status === "succeeded")
          ? "succeeded"
          : summaries.every((item) => item.status === "pending")
            ? "pending"
            : "partial_error",
        summary: {
          connections: summaries.length,
          inserted: totalInserted,
          updated: totalUpdated,
          removed: totalRemoved,
        },
        connections: summaries,
        addedTransactions: allAdded,
        syncStatus:
          body.connectionId && summaries.length == 1
            ? (summaries[0].syncStatus ?? null)
            : null,
      }),
      {
        status: 200,
        headers: { ...headers, "Content-Type": "application/json" },
      },
    );
  } catch (error) {
    console.error("[plaid-sync] Unexpected error", error);
    await reportEdgeFunctionError({
      functionName: "plaid-sync-transactions",
      error,
    });
    return new Response(
      JSON.stringify({
        error: "Failed to sync transactions",
      }),
      {
        status: 500,
        headers: { ...headers, "Content-Type": "application/json" },
      },
    );
  }
}));

async function syncConnection(params: {
  connection: BankConnectionRow;
  accountMap: Map<string, BankAccountRow>;
  supabase: any;
  userId: string;
  accountFilter: BankAccountRow | null;
  cursorOverride?: string;
  targetHouseholdId?: string | null;
  enforceManualCooldown: boolean;
  expectedCursorGeneration?: number;
}): Promise<SyncSummary> {
  const summary: SyncSummary = {
    connectionId: params.connection.id,
    inserted: 0,
    updated: 0,
    removed: 0,
    matched: 0,
    skipped: 0,
    accountsProcessed: 0,
    status: "succeeded",
    addedTransactions: [],
    syncStatus: readPlaidSyncStatusMetadata(params.connection.metadata),
  };

  if (
    params.expectedCursorGeneration != null &&
    params.expectedCursorGeneration !==
      (params.connection.cursor_generation ?? 0)
  ) {
    summary.status = "error";
    summary.errorCode = "STALE_CURSOR_GENERATION";
    summary.error = "A newer Plaid sync already repaired this cursor";
    return summary;
  }

  const cooldownExemptItemStatuses = new Set([
    "newly_connected",
    "initial_sync_in_progress",
    "reconnected",
    "accounts_updated",
  ]);
  const isInitialOrUserRepairSync = cooldownExemptItemStatuses.has(
    params.connection.item_status ?? "",
  );
  let syncDatabasePhase = "create_sync_audit";

  if (params.enforceManualCooldown && !isInitialOrUserRepairSync) {
    const lastSuccessfulSyncAt = params.connection.last_successful_sync_at
      ? new Date(params.connection.last_successful_sync_at)
      : null;
    if (lastSuccessfulSyncAt && !Number.isNaN(lastSuccessfulSyncAt.getTime())) {
      const nextEligibleAt = new Date(
        lastSuccessfulSyncAt.getTime() +
          MANUAL_SYNC_COOLDOWN_HOURS * 60 * 60 * 1000,
      );
      if (nextEligibleAt.getTime() > Date.now()) {
        summary.status = "error";
        summary.errorCode = "MANUAL_SYNC_COOLDOWN";
        summary.error = "Manual sync is available once every 24 hours.";
        summary.nextEligibleAt = nextEligibleAt.toISOString();
        return summary;
      }
    }
  }

  const auditInsert = await params.supabase
    .from("bank_sync_audit")
    .insert({
      bank_connection_id: params.connection.id,
      triggered_by: params.userId,
      sync_scope: "manual",
      status: "running",
    })
    .select("id")
    .single();

  const auditId = auditInsert.data?.id;
  if (auditInsert.error || !auditId) {
    throw auditInsert.error || new Error("Failed to create Plaid sync audit");
  }
  const auditUpdate = async (patch: Record<string, unknown>) => {
    if (!auditId) return;
    await params.supabase
      .from("bank_sync_audit")
      .update(patch)
      .eq("id", auditId);
  };

  const lockToken = crypto.randomUUID();
  syncDatabasePhase = "acquire_sync_lock";
  const lockResult = await params.supabase.rpc("acquire_bank_sync_lock_v2", {
    p_bank_connection_id: params.connection.id,
    p_lock_token: lockToken,
    p_lock_seconds: 900,
    p_locked_by: "plaid-sync",
  });

  if (lockResult.error) {
    summary.status = "error";
    summary.errorCode = "LOCK_ACQUIRE_FAILED";
    summary.error = "Bank sync lock could not be acquired";
    await auditUpdate({
      status: "failed",
      error_message: summary.error,
      error_code: summary.errorCode,
      finished_at: new Date().toISOString(),
    });
    // The job queue (or the user) retries; a transport blip is a warning, any
    // other lock RPC failure is a defect.
    await reportEdgeFunctionError({
      functionName: "plaid-sync-transactions",
      error: lockResult.error,
      severity: isTransientSyncTransportError(lockResult.error)
        ? "warning"
        : "error",
      code: "LOCK_ACQUIRE_FAILED",
      phase: "acquire_sync_lock",
      retryable: true,
      recovery: "retrying",
      persistence: "not_persisted",
      userId: params.userId,
      context: { connection_id: params.connection.id },
    });
    return summary;
  }
  if (!lockResult.data) {
    summary.status = "error";
    summary.errorCode = "SYNC_IN_PROGRESS";
    summary.error = "Sync already in progress";
    await auditUpdate({
      status: "failed",
      error_message: summary.error,
      error_code: summary.errorCode,
      finished_at: new Date().toISOString(),
    });
    return summary;
  }

  let lastLockHeartbeatAt = Date.now();
  const extendSyncLease = async (force = false) => {
    if (
      !force &&
      Date.now() - lastLockHeartbeatAt < SYNC_LOCK_HEARTBEAT_INTERVAL_MS
    ) {
      return;
    }
    const extendLease = () =>
      params.supabase.rpc("extend_bank_sync_lock_v2", {
        p_bank_connection_id: params.connection.id,
        p_lock_token: lockToken,
        p_lock_seconds: 900,
      });
    syncDatabasePhase = "extend_sync_lock";
    let leaseResult = await extendLease();
    for (const delayMs of SYNC_LEASE_NETWORK_RETRY_DELAYS_MS) {
      if (
        !leaseResult.error ||
        !isTransientSyncTransportError(leaseResult.error)
      ) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      leaseResult = await extendLease();
    }
    if (leaseResult.error) throw leaseResult.error;
    if (leaseResult.data !== true) {
      throw createPlaidSyncLeaseLostError("Plaid sync lock lease was lost");
    }
    lastLockHeartbeatAt = Date.now();
  };

  try {
    const { error: syncStartedEventError } = await params.supabase
      .from("plaid_sync_events")
      .insert({
        bank_connection_id: params.connection.id,
        bank_sync_audit_id: auditId,
        event_type: "sync_started",
        payload: {
          cursor_generation: params.connection.cursor_generation ?? 0,
          account_filter_applied: params.accountFilter != null,
        },
      });
    if (syncStartedEventError) throw syncStartedEventError;

    const encryptedToken =
      params.connection.access_token_encrypted ||
      params.connection.plaid_access_token_encrypted;
    if (!encryptedToken) {
      throw new Error("Missing Plaid access token");
    }
    const accessToken = await decryptSecret(encryptedToken);

    const plaidAccounts = await getPlaidAccounts(accessToken);
    // Plaid cursors belong to the Item, not an individual account. A request
    // started from one account must apply every account update for that Item.
    let paginationRestartCount = 0;
    const cursor = params.cursorOverride === "reset"
      ? undefined
      : params.cursorOverride ||
        params.connection.cursor ||
        params.connection.plaid_cursor ||
        undefined;
    const fetchBatch = (initialCursor?: string) => fetchCompletePlaidSyncBatch({
      initialCursor,
      fetchPage: async (requestCursor) => {
        await extendSyncLease(true);
        return syncPlaidTransactions(accessToken, requestCursor);
      },
      isMutationDuringPagination: (error) =>
        error instanceof PlaidError &&
        error.code === "TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION",
      onRestart: (restartCount, error) => {
        paginationRestartCount = restartCount;
        console.warn(
          "[plaid-sync] Restarting paginated Plaid sync from original cursor",
          JSON.stringify({
            restartCount,
            errorCode: error instanceof PlaidError ? error.code || null : null,
          }),
        );
      },
      onPage: (response, requestCursor) => {
        const pageTransactions = [...response.added, ...response.modified];
        logPlaidTransactionSample({
          connectionId: params.connection.id,
          cursor: requestCursor ?? undefined,
          syncStatus: summary.syncStatus ?? null,
          addedCount: response.added.length,
          modifiedCount: response.modified.length,
          removedCount: response.removed?.length ?? 0,
          sample: pageTransactions.slice(0, 5),
        });
      },
    });
    let batch = await fetchBatch(cursor);
    if (paginationRestartCount > 0) {
      const { error: paginationEventError } = await params.supabase
        .from("plaid_sync_events")
        .insert({
          bank_connection_id: params.connection.id,
          bank_sync_audit_id: auditId,
          event_type: "pagination_restarted",
          severity: "warning",
          payload: { restart_count: paginationRestartCount },
        });
      if (paginationEventError) throw paginationEventError;
    }

    syncDatabasePhase = "load_waiting_transactions";
    const waitingTransactions = await loadWaitingTransactions(
      params.supabase,
      params.connection.id,
    );
    // The bank's latest word on every payment.
    const groupLatest = () => {
      const latest = new Map(
        waitingTransactions.map(
          (transaction) => [transaction.transaction_id, transaction] as const,
        ),
      );
      for (const { transaction_id } of batch.removed) {
        latest.delete(transaction_id);
      }
      for (const transaction of [...batch.added, ...batch.modified]) {
        latest.set(transaction.transaction_id, transaction);
      }
      return groupByAccount(Array.from(latest.values()));
    };
    let grouped = groupLatest();

    // Link offers these kinds of accounts. Another one is taken as well when it
    // brings payments, and then for good.
    const supportedPlaidAccounts = plaidAccounts.filter(
      (account) =>
        account.type === "depository" ||
        account.type === "credit" ||
        (account.type === "loan" &&
          (account.subtype === "mortgage" || account.subtype === "student")) ||
        grouped.has(account.account_id) ||
        params.accountMap.has(
          `${params.connection.id}:${account.account_id}`,
        ),
    );
    syncDatabasePhase = "prepare_plaid_accounts";
    const refreshedAccounts = await preparePlaidAccounts({
      supabase: params.supabase,
      userId: params.userId,
      bankConnectionId: params.connection.id,
      accounts: supportedPlaidAccounts,
      transactionCurrencies: new Map(
        Array.from(grouped, ([plaidAccountId, transactions]) => [
          plaidAccountId,
          transactions
            .map((transaction) =>
              transaction.iso_currency_code ||
              transaction.unofficial_currency_code
            )
            .find(Boolean) ?? "",
        ]),
      ),
    });
    // An account the user added to an existing link is stored before its
    // transactions are prepared: storing it links the wallet an earlier link
    // of it had and names the history that wallet already holds.
    const knownAccountIds = new Set(
      Array.from(params.accountMap.values()).map((account) => account.id),
    );
    const addedAccounts = refreshedAccounts.payload.filter(
      (account) => !knownAccountIds.has(String(account.id)),
    );
    const refusedAccountIds = new Set<string>();
    // Its payments arrive through the user's other link to the same account.
    const plaidAccountsConnectedTwice = new Set<string>();
    const problems: SyncProblem[] = [];
    for (const account of addedAccounts) {
      const { error } = await params.supabase
        .from("bank_accounts")
        .upsert(account, { onConflict: "id" });
      if (!error) continue;
      if (isTransientDatabaseError(error)) throw error;
      refusedAccountIds.add(String(account.id));
      if (error.code === "23505") {
        plaidAccountsConnectedTwice.add(String(account.provider_account_id));
      } else {
        problems.push({ step: "account", code: error.code, id: null });
      }
    }
    const accountRecords = refreshedAccounts.allRecords.filter(
      (account) => !refusedAccountIds.has(account.id),
    );
    const addedAccountHistory = new Map<string, Partial<BankAccountRow>>();
    if (addedAccounts.length > refusedAccountIds.size) {
      // The insert trigger sets these after the row is returned.
      const { data: history, error: historyError } = await params.supabase
        .from("bank_accounts")
        .select("id, previous_bank_account_ids, history_imported_through")
        .in("id", addedAccounts.map((account) => account.id));
      if (historyError) throw historyError;
      for (const account of history || []) {
        addedAccountHistory.set(account.id, account);
      }
    }
    const removalScopeAccountIds = Array.from(params.accountMap.values())
      .filter((account) => account.bank_connection_id === params.connection.id)
      .map((account) => account.id);
    const refreshedBankAccountIds = new Set(
      accountRecords.map((account) => account.id),
    );
    const inactiveAccountIds = Array.from(params.accountMap.values())
      .filter(
        (account) =>
          account.bank_connection_id === params.connection.id &&
          (account.status == null || account.status === "active") &&
          !refreshedBankAccountIds.has(account.id),
      )
      .map((account) => account.id);
    const inactiveAccountIdSet = new Set(inactiveAccountIds);
    const accountMap = new Map<string, BankAccountRow>(
      Array.from(params.accountMap.entries())
        .filter(([key]) => key.startsWith(`${params.connection.id}:`))
        .map(
          ([key, account]) =>
            [
              key,
              inactiveAccountIdSet.has(account.id)
                ? { ...account, status: "inactive" }
                : account,
            ] as const,
        ),
    );
    for (const account of accountRecords) {
      const accountKey =
        `${params.connection.id}:${account.provider_account_id}`;
      accountMap.set(accountKey, {
        ...accountMap.get(accountKey),
        ...account,
        ...addedAccountHistory.get(account.id),
        bank_connection_id: params.connection.id,
      });
    }

    // An account can become part of this link later: the user chose it, now or
    // again, or it came through another link of theirs until that was removed.
    // The cursor is past what the bank had to say about it, so everything is
    // read once more.
    if (
      cursor &&
      Array.from(accountMap.values()).some(
        (account) => isActivePlaidAccount(account) && !account.last_synced_at,
      )
    ) {
      const whole = await fetchBatch();
      batch = { ...whole, removed: [...batch.removed, ...whole.removed] };
      grouped = groupLatest();
    }
    const removedIds = batch.removed
      .map((row) => row.transaction_id)
      .filter(Boolean);

    const connectionBankAccountIds = Array.from(
      new Set(
        Array.from(accountMap.values())
          .filter(
            (account) => account.bank_connection_id === params.connection.id,
          )
          .map((account) => account.id),
      ),
    );
    const connectionHouseholdId = params.connection.household_id || null;
    if (
      params.targetHouseholdId &&
      params.targetHouseholdId !== connectionHouseholdId
    ) {
      throw new Error("Bank connection belongs to a different space");
    }
    const effectiveTargetHouseholdId = connectionHouseholdId;
    logPlaidAccountMappingDebug({
      connectionId: params.connection.id,
      grouped,
      accountMap,
      accountFilterId: params.accountFilter?.id ?? null,
    });

    let payments: BankPayment[] = [];
    const rawTransactions: Array<Record<string, unknown>> = [];
    for (const [plaidAccountId, transactions] of grouped) {
      await extendSyncLease();
      if (plaidAccountsConnectedTwice.has(plaidAccountId)) {
        summary.skipped += transactions.length;
        continue;
      }
      const account = accountMap.get(
        `${params.connection.id}:${plaidAccountId}`,
      );
      rawTransactions.push(
        ...transactions.map((transaction) => ({
          bank_account_id: account?.id ?? null,
          provider_transaction_id: transaction.transaction_id,
          payload: transaction,
        })),
      );
      // The database keeps them until the bank lists their account.
      if (!account) continue;

      syncDatabasePhase = "prepare_payments";
      const prepared = await preparePlaidPayments({
        supabase: params.supabase,
        userId: params.userId,
        bankAccountId: account.id,
        accountCurrency: account.currency,
        transactions,
        previousBankAccountIds: account.previous_bank_account_ids ?? [],
        historyImportedThrough: account.history_imported_through ?? null,
        onProgress: extendSyncLease,
      });
      payments.push(...prepared);
      summary.skipped += transactions.length - prepared.length;
    }
    try {
      syncDatabasePhase = "apply_user_categories";
      payments = await applyUserCategories({
        supabase: params.supabase,
        userId: params.userId,
        householdId: effectiveTargetHouseholdId,
        payments,
      });
    } catch (error) {
      if (isTransientDatabaseError(error)) throw error;
      // The payments keep the bank's categories.
      await reportEdgeFunctionError({
        functionName: "plaid-sync-transactions",
        error,
        severity: "warning",
        code: "USER_CATEGORIES_NOT_APPLIED",
        phase: "apply_user_categories",
        recovery: "degraded",
        persistence: "partial",
        userId: params.userId,
        context: { connection_id: params.connection.id },
      });
    }

    const providerRemovalAccountIds = batch.removed
      .map((row) => {
        if (!row.account_id) return null;
        return accountMap.get(`${params.connection.id}:${row.account_id}`)?.id;
      })
      .filter((id): id is string => Boolean(id));
    let removedBankAccountIds = Array.from(new Set(providerRemovalAccountIds));
    if (removedIds.length && removalScopeAccountIds.length) {
      syncDatabasePhase = "resolve_removed_bank_accounts";
      removedBankAccountIds = Array.from(
        new Set([
          ...removedBankAccountIds,
          ...(await readRemovedBankAccountIds({
            supabase: params.supabase,
            userId: params.userId,
            provider: PLAID_PROVIDER,
            bankAccountIds: removalScopeAccountIds,
            removedIds,
          })),
        ]),
      );
    }
    const atomicAccountIds = connectionBankAccountIds;
    const responseSyncStatus = plaidSyncStatusFromTransactionsUpdateStatus(
      batch.transactionsUpdateStatus,
    );
    const mergedSyncMetadata = responseSyncStatus
      ? mergePlaidSyncStatusMetadata(
          params.connection.metadata as Record<string, unknown> | null,
          responseSyncStatus,
        )
      : (params.connection.metadata as Record<string, unknown> | null);
    summary.syncStatus = readPlaidSyncStatusMetadata(mergedSyncMetadata);
    const isReady =
      batch.transactionsUpdateStatus?.trim().toUpperCase() !== "NOT_READY";
    const recurringRefreshRequired =
      isReady && summary.syncStatus?.historicalUpdateComplete === true;
    await extendSyncLease(true);
    syncDatabasePhase = "apply_atomic_sync_batch";
    const { data: atomicResult, error: atomicError } =
      await params.supabase.rpc("apply_plaid_sync_batch_v2", {
        p_user_id: params.userId,
        p_bank_connection_id: params.connection.id,
        p_expected_cursor_generation: params.connection.cursor_generation ?? 0,
        p_next_cursor: batch.nextCursor,
        p_expense_inserts: payments,
        p_expense_updates: [],
        p_removed_provider_transaction_ids: removedIds,
        p_removed_bank_account_ids: isReady ? removedBankAccountIds : [],
        p_processed_bank_account_ids: isReady ? atomicAccountIds : [],
        p_account_upserts: isReady
          ? refreshedAccounts.payload.filter(
              (account) => !refusedAccountIds.has(String(account.id)),
            )
          : [],
        p_inactive_bank_account_ids: isReady ? inactiveAccountIds : [],
        p_raw_transactions: rawTransactions,
        p_sync_status: responseSyncStatus
          ? {
              initial_update_complete: responseSyncStatus.initialUpdateComplete,
              historical_update_complete:
                responseSyncStatus.historicalUpdateComplete,
              transactions_update_status: batch.transactionsUpdateStatus,
            }
          : {},
        p_is_ready: isReady,
        p_recurring_refresh_required: recurringRefreshRequired,
        p_lock_token: lockToken,
        p_audit_id: auditId ?? null,
      });
    if (atomicError) throw atomicError;

    const result = (atomicResult || {}) as Record<string, unknown>;
    summary.inserted = Number(result.inserted || 0);
    summary.updated = Number(result.updated || 0);
    summary.removed = Number(result.removed || 0);
    summary.matched = Number(result.matched || 0);
    summary.accountsProcessed = Number(result.accounts_processed || 0);
    summary.addedTransactions = Array.isArray(result.inserted_records)
      ? (result.inserted_records as ExpensePreview[])
      : [];
    if (!isReady) {
      summary.status = "pending";
    }
    problems.push(...((result.problems || []) as SyncProblem[]));
    // A payment that waits was reported when it failed first.
    const waitingIds = new Set(
      waitingTransactions.map((transaction) => transaction.transaction_id),
    );
    await reportSyncProblems(
      params,
      problems.filter(({ step, id }) =>
        !(step === "payment" && id && waitingIds.has(id))
      ),
    );

    await auditUpdate({
      skipped_transactions: summary.skipped,
    });

    // After the batch, which gives a new account its wallet.
    syncDatabasePhase = "load_linked_wallets";
    const linkedWalletsByBankAccountId = await loadLinkedWalletsForBankAccounts(
      {
        supabase: params.supabase,
        userId: params.userId,
        targetHouseholdId: effectiveTargetHouseholdId,
        bankAccountIds: connectionBankAccountIds,
      },
    );
    if (isReady) {
      try {
        syncDatabasePhase = "rebind_linked_expenses";
        await rebindLinkedPlaidExpensesForConnection({
          supabase: params.supabase,
          userId: params.userId,
          linkedWalletsByBankAccountId,
        });
      } catch (postProcessingError) {
        summary.status = "error";
        summary.errorCode = "POST_PROCESSING_FAILED";
        summary.error = "Transactions synced, but post-processing failed";
        // The batch and cursor are committed; only the wallet rebind lagged.
        await reportEdgeFunctionError({
          functionName: "plaid-sync-transactions",
          error: postProcessingError,
          code: "POST_PROCESSING_FAILED",
          phase: "post_process_after_atomic_batch",
          recovery: "degraded",
          persistence: "persisted",
          userId: params.userId,
          context: { connection_id: params.connection.id },
        });
      }
    }

    if (recurringRefreshRequired) {
      let recurringRefreshPhase = "initialize";
      try {
        const recurringResult = await refreshPlaidRecurringTemplates({
          supabase: params.supabase,
          accessToken,
          userId: params.userId,
          householdId: effectiveTargetHouseholdId,
          accounts: Array.from(accountMap.values())
            .filter((account) => isActivePlaidAccount(account))
            .map((account) => ({
              id: account.id,
              providerAccountId:
                account.provider_account_id || account.plaid_account_id,
              currency: account.currency,
              type: account.type,
              subtype: account.subtype,
            })),
          linkedWalletsByBankAccountId,
          onStage: async (stage) => {
            recurringRefreshPhase = stage;
            await extendSyncLease();
          },
        });
        console.log(
          "[plaid-sync] Refreshed recurring templates",
          JSON.stringify(recurringResult),
        );
        const { error: recurringEventError } = await params.supabase
          .from("plaid_sync_events")
          .insert({
            bank_connection_id: params.connection.id,
            bank_sync_audit_id: auditId,
            event_type: "recurring_refreshed",
            payload: recurringResult,
          });
        await reportSyncProblems(params, recurringResult.problems);
        if (recurringEventError) {
          console.warn(
            "[plaid-sync] Failed to record recurring refresh event",
            recurringEventError,
          );
        }
        if (!recurringResult.providerAvailable) {
          await params.supabase.from("plaid_sync_events").insert({
            bank_connection_id: params.connection.id,
            bank_sync_audit_id: auditId,
            event_type: "recurring_refresh_deferred",
            severity: "warning",
            payload: { reason: "provider_unavailable" },
          });
        } else {
          const { data: recurringCompleteRows, error: recurringCompleteError } =
            await params.supabase
              .from("bank_connections")
              .update({
                plaid_recurring_refresh_pending: false,
                updated_at: new Date().toISOString(),
              })
              .eq("id", params.connection.id)
              .eq("cursor_generation", Number(result.cursor_generation || 0))
              .select("id");
          if (recurringCompleteError) throw recurringCompleteError;
          if (recurringCompleteRows?.length !== 1) {
            console.warn(
              "[plaid-sync] A newer sync kept recurring reconciliation pending",
            );
            await params.supabase.from("plaid_sync_events").insert({
              bank_connection_id: params.connection.id,
              bank_sync_audit_id: auditId,
              event_type: "recurring_refresh_superseded",
              severity: "warning",
              payload: {
                cursor_generation: Number(result.cursor_generation || 0),
              },
            });
          }
        }
      } catch (recurringError) {
        console.warn("[plaid-sync] Recurring refresh failed", recurringError);
        // Transactions are committed and the recurring refresh stays pending,
        // so scheduled recovery retries it. Provider or transport failures are
        // warnings; anything else is a defect.
        const recurringFailure = classifyPlaidFailure(recurringError);
        await reportEdgeFunctionError({
          functionName: "plaid-sync-transactions",
          error: isTransientSyncTransportError(recurringError)
            ? new Error("Bank sync transport failed after retries")
            : recurringError,
          severity: recurringFailure.severity,
          code: recurringFailure.plaidCode ?? "RECURRING_REFRESH_FAILED",
          phase: "refresh_recurring_templates",
          retryable: recurringFailure.retryable,
          recovery: "retrying",
          persistence: "persisted",
          userId: params.userId,
          context: {
            phase: "refresh_recurring_templates",
            recurring_refresh_phase: recurringRefreshPhase,
            connection_id: params.connection.id,
          },
        });
      }
    } else {
      await params.supabase.from("plaid_sync_events").insert({
        bank_connection_id: params.connection.id,
        bank_sync_audit_id: auditId,
        event_type: "recurring_deferred",
        payload: {
          reason: "historical_update_incomplete",
          transactions_update_status: batch.transactionsUpdateStatus,
        },
      });
    }
  } catch (error) {
    await params.supabase.from("plaid_sync_events").insert({
      bank_connection_id: params.connection.id,
      bank_sync_audit_id: auditId,
      event_type: "sync_failed",
      severity: "error",
      payload: {
        error_code: error instanceof PlaidError ? error.code || null : null,
        phase: "sync_connection",
      },
    });
    console.error("[plaid-sync] Connection sync failed", {
      errorCode: error instanceof PlaidError ? error.code || null : null,
      message: formatUnknownErrorMessage(error),
    });
    summary.status = "error";
    summary.error = formatUnknownErrorMessage(error);
    const errorCode =
      error instanceof PlaidError
        ? error.code || null
        : error && typeof error === "object" && "code" in error
          ? String((error as { code?: unknown }).code || "") || null
          : null;
    if (errorCode) summary.errorCode = errorCode;

    if (errorCode === "TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION") {
      summary.error = "Plaid changed transactions during pagination; retrying";
      await auditUpdate({
        status: "failed",
        error_message: summary.error,
        error_code: errorCode,
        finished_at: new Date().toISOString(),
      });
      return summary;
    }

    if (isTransientSyncTransportError(error)) {
      summary.errorCode = "SYNC_NETWORK_ERROR";
      summary.error =
        "Bank sync network connection was interrupted and will retry";
      await auditUpdate({
        status: "failed",
        error_message: summary.error,
        error_code: summary.errorCode,
        finished_at: new Date().toISOString(),
      });
      // Retried by the job queue; bank-sync-processor reports an error once
      // the job's retries are exhausted.
      await reportEdgeFunctionError({
        functionName: "plaid-sync-transactions",
        error: new Error("Bank sync transport failed after retries"),
        severity: "warning",
        code: "SYNC_NETWORK_ERROR",
        retryable: true,
        recovery: "retrying",
        // A lost response to the atomic batch may still have committed; the
        // cursor generation check makes the retry safe either way.
        persistence:
          syncDatabasePhase === "apply_atomic_sync_batch"
            ? "unknown"
            : "not_persisted",
        userId: params.userId,
        context: {
          phase: "sync_network_error",
          sync_database_phase: syncDatabasePhase,
          connection_id: params.connection.id,
        },
      });
      return summary;
    }

    if (errorCode !== "40001" && isTransientDatabaseError(error)) {
      summary.errorCode = "SYNC_DATABASE_TIMEOUT";
      summary.error = "Bank sync database work was interrupted and will retry";
      await auditUpdate({
        status: "failed",
        error_message: summary.error,
        error_code: errorCode,
        finished_at: new Date().toISOString(),
      });
      // The statement rolled back and the job queue retries.
      await reportEdgeFunctionError({
        functionName: "plaid-sync-transactions",
        error,
        severity: "warning",
        code: "SYNC_DATABASE_TIMEOUT",
        retryable: true,
        recovery: "retrying",
        persistence: "not_persisted",
        userId: params.userId,
        context: {
          phase: "sync_database_timeout",
          sync_database_phase: syncDatabasePhase,
          connection_id: params.connection.id,
        },
      });
      return summary;
    }

    if (errorCode === "40001") {
      summary.errorCode = "STALE_CURSOR_GENERATION";
      summary.error = "A newer Plaid sync already advanced this connection";
      await auditUpdate({
        status: "failed",
        error_message: summary.error,
        error_code: errorCode,
        finished_at: new Date().toISOString(),
      });
      return summary;
    }

    // Handle specific Plaid error codes
    if (error instanceof PlaidError) {
      const relinkState = resolvePlaidRelinkStateForError(errorCode);
      if (relinkState) {
        summary.error =
          relinkState === PLAID_NO_ACCOUNTS_RELINK_STATE
            ? "No eligible bank accounts are shared. Please reconnect and select an account."
            : "Bank re-authentication is required";
        console.log("[plaid-sync] Bank connection requires re-authentication");
        const { error: relinkUpdateError } = await params.supabase
          .from("bank_connections")
          .update({
            status: "needs_reauth",
            item_status: "pending_relink",
            item_health_state: "unhealthy",
            relink_state: relinkState,
            error_code: errorCode,
            error_message: summary.error,
          })
          .eq("id", params.connection.id);
        if (relinkUpdateError) throw relinkUpdateError;
        await auditUpdate({
          status: "failed",
          error_message: summary.error,
          error_code: errorCode,
          finished_at: new Date().toISOString(),
        });
        return summary;
      }

      // INVALID_CURSOR: Cursor is stale/invalid, reset and retry
      if (errorCode === "INVALID_CURSOR") {
        const { data: cursorReset, error: cursorResetError } =
          await params.supabase.rpc("reset_invalid_plaid_cursor_v1", {
            p_user_id: params.userId,
            p_bank_connection_id: params.connection.id,
            p_expected_cursor_generation:
              params.connection.cursor_generation ?? 0,
          });
        if (cursorResetError) {
          summary.errorCode = "CURSOR_RESET_FAILED";
          summary.error = "Plaid cursor could not be reset safely";
          await auditUpdate({
            status: "failed",
            error_message: summary.error,
            error_code: summary.errorCode,
            finished_at: new Date().toISOString(),
          });
          await reportEdgeFunctionError({
            functionName: "plaid-sync-transactions",
            error: cursorResetError,
            code: "CURSOR_RESET_FAILED",
            phase: "reset_invalid_cursor",
            retryable: true,
            recovery: "retrying",
            persistence: "not_persisted",
            userId: params.userId,
            context: { connection_id: params.connection.id },
          });
          return summary;
        }
        if (cursorReset !== true) {
          summary.errorCode = "STALE_CURSOR_GENERATION";
          summary.error = "A newer Plaid sync already repaired this cursor";
          await auditUpdate({
            status: "failed",
            error_message: summary.error,
            error_code: summary.errorCode,
            finished_at: new Date().toISOString(),
          });
          return summary;
        }
        await enqueuePlaidSyncJob({
          supabase: params.supabase,
          connectionId: params.connection.id,
          triggerSource: "invalid_cursor_recovery",
          jobType: "invalid_cursor_recovery",
          dedupeKey: `invalid_cursor_recovery:${params.connection.id}:${
            (params.connection.cursor_generation ?? 0) + 1
          }`,
          payload: {
            cursorOverride: "reset",
            cursorGeneration: (params.connection.cursor_generation ?? 0) + 1,
          },
        });
        // Update error for audit but mark as recoverable
        summary.error = "Cursor reset - sync will retry with fresh cursor";
        await auditUpdate({
          status: "failed",
          error_message: summary.error,
          error_code: errorCode,
          finished_at: new Date().toISOString(),
        });
        return summary;
      }
    }

    // Default error handling for other errors
    await params.supabase
      .from("bank_connections")
      .update({
        status: "error",
        item_status: "degraded_unhealthy",
        item_health_state: "unhealthy",
        error_message: summary.error,
      })
      .eq("id", params.connection.id);
    // The bank's seven-day notice stays until the user has signed in again:
    // the next good sync knows it by this code (apply_plaid_sync_batch_v2).
    await params.supabase
      .from("bank_connections")
      .update({ error_code: errorCode })
      .eq("id", params.connection.id)
      .or(
        "error_code.is.null,error_code.not.in.(PENDING_EXPIRATION,PENDING_DISCONNECT)",
      );
    await auditUpdate({
      status: "failed",
      error_message: summary.error,
      error_code: errorCode,
      finished_at: new Date().toISOString(),
    });
    // Nothing was committed: the batch and cursor apply in one transaction.
    // Plaid or institution outages are warnings the job queue retries.
    const failure = classifyPlaidFailure(error);
    await reportEdgeFunctionError({
      functionName: "plaid-sync-transactions",
      error,
      severity: failure.severity,
      code: errorCode ?? "PLAID_SYNC_FAILED",
      phase: "sync_connection",
      retryable: failure.retryable,
      recovery: failure.retryable ? "retrying" : "failed",
      persistence: "not_persisted",
      userId: params.userId,
      context: {
        phase: "sync_connection",
        sync_database_phase: syncDatabasePhase,
        error_code: errorCode,
        connection_id: params.connection.id,
      },
    });
  } finally {
    const { error: releaseLockError } = await params.supabase.rpc(
      "release_bank_sync_lock_v2",
      {
        p_bank_connection_id: params.connection.id,
        p_lock_token: lockToken,
      },
    );
    if (releaseLockError) {
      // The lease expires on its own; until then syncs report SYNC_IN_PROGRESS.
      await reportEdgeFunctionError({
        functionName: "plaid-sync-transactions",
        error: releaseLockError,
        severity: "warning",
        code: "LOCK_RELEASE_FAILED",
        phase: "release_sync_lock",
        recovery: "degraded",
        userId: params.userId,
        context: { connection_id: params.connection.id },
      });
    }
  }

  return summary;
}

function createPlaidSyncLeaseLostError(message: string): Error & {
  code: "40001";
} {
  return Object.assign(new Error(message), { code: "40001" as const });
}

function isTransientSyncTransportError(error: unknown): boolean {
  if (error instanceof PlaidError) return false;
  const code =
    error && typeof error === "object" && "code" in error
      ? String((error as { code?: unknown }).code || "")
      : "";
  return code.length === 0 && isTransientBankNetworkError(error);
}

function isTransientDatabaseError(error: unknown): boolean {
  if (error instanceof PlaidError) return false;
  const code = String((error as { code?: unknown } | null)?.code ?? "");
  return code
    ? TRANSIENT_POSTGRES_CLASSES.includes(code.slice(0, 2))
    : isTransientBankNetworkError(error);
}

/**
 * Payments that could not be stored so far. Every sync tries them again, except
 * those in crypto coins and the like: only the bank can say something new there.
 */
async function loadWaitingTransactions(
  supabase: any,
  connectionId: string,
): Promise<PlaidTransaction[]> {
  const { data, error } = await supabase
    .from("bank_transaction_raw")
    .select("payload")
    .eq("bank_connection_id", connectionId)
    .eq("provider", PLAID_PROVIDER)
    .not("failed_at", "is", null)
    .neq("failure_code", "unsupported_currency")
    .order("failed_at")
    .limit(1000);
  if (error) throw error;
  return ((data || []) as Array<{ payload: PlaidTransaction | null }>)
    .map((row) => row.payload)
    .filter((payload): payload is PlaidTransaction =>
      Boolean(payload?.transaction_id)
    );
}

/** Kinds and numbers only: the event log of the sync has the details. */
async function reportSyncProblems(
  params: { userId: string; connection: BankConnectionRow },
  problems: SyncProblem[],
): Promise<void> {
  if (!problems.length) return;
  const counts: Record<string, number> = {};
  for (const { step, code } of problems) {
    counts[`${step}:${code}`] = (counts[`${step}:${code}`] ?? 0) + 1;
  }
  await reportEdgeFunctionError({
    functionName: "plaid-sync-transactions",
    error: new Error("A bank sync could not do everything"),
    severity: problems.some(({ step }) => step === "payment")
      ? "error"
      : "warning",
    code: "SYNC_PARTLY_DONE",
    phase: "apply_atomic_sync_batch",
    retryable: true,
    recovery: "retrying",
    persistence: "partial",
    userId: params.userId,
    context: { connection_id: params.connection.id, problems: counts },
  });
}

function formatUnknownErrorMessage(error: unknown): string {
  if (error instanceof PlaidError) {
    if (requiresPlaidRelinkForError(error.code)) {
      return "Bank re-authentication is required";
    }
    if (error.code === "INVALID_CURSOR") {
      return "Transaction history needs a safe replay";
    }
    return "Plaid transaction sync failed";
  }
  return "Bank transaction sync failed";
}

function shouldLogPlaidTransactionSample(): boolean {
  const explicitFlag =
    Deno.env.get("PLAID_DEBUG_LOG_TRANSACTIONS")?.toLowerCase() === "true";
  const plaidEnv =
    Deno.env.get("PLAID_ENV")?.trim()?.toLowerCase() || "sandbox";
  return explicitFlag || plaidEnv === "sandbox";
}

function logPlaidTransactionSample(params: {
  connectionId: string;
  cursor?: string;
  syncStatus?: SyncSummary["syncStatus"] | null;
  addedCount: number;
  modifiedCount: number;
  removedCount: number;
  sample: PlaidTransaction[];
}) {
  if (!shouldLogPlaidTransactionSample()) {
    return;
  }

  const summarizedSample = params.sample.map((transaction) => ({
    currency:
      transaction.iso_currency_code ??
      transaction.unofficial_currency_code ??
      null,
    pending: transaction.pending ?? false,
    hasPendingTransactionId: Boolean(transaction.pending_transaction_id),
  }));

  console.log(
    "[plaid-sync] Plaid transaction sample",
    JSON.stringify({
      hasCursor: Boolean(params.cursor),
      syncStatus: params.syncStatus ?? null,
      addedCount: params.addedCount,
      modifiedCount: params.modifiedCount,
      removedCount: params.removedCount,
      sampleCount: summarizedSample.length,
      sample: summarizedSample,
    }),
  );
}

function logPlaidAccountMappingDebug(params: {
  connectionId: string;
  grouped: Map<string, PlaidTransaction[]>;
  accountMap: Map<string, BankAccountRow>;
  accountFilterId: string | null;
}) {
  if (!shouldLogPlaidTransactionSample()) {
    return;
  }

  const unmatched = Array.from(params.grouped.entries())
    .filter(
      ([plaidAccountId]) =>
        !params.accountMap.has(`${params.connectionId}:${plaidAccountId}`),
    )
    .map(([, transactions]) => ({
      transactionCount: transactions.length,
    }))
    .slice(0, 5);

  console.log(
    "[plaid-sync] Plaid account mapping debug",
    JSON.stringify({
      groupedAccountCount: params.grouped.size,
      knownAccountCount: params.accountMap.size,
      isAccountTriggered: Boolean(params.accountFilterId),
      unmatchedAccountCount: unmatched.length,
      unmatchedAccounts: unmatched,
    }),
  );
}

async function rebindLinkedPlaidExpensesForConnection(params: {
  supabase: ReturnType<typeof createClient>;
  userId: string;
  linkedWalletsByBankAccountId: Map<string, LinkedWalletRecord>;
}) {
  for (const [
    bankAccountId,
    linkedWallet,
  ] of params.linkedWalletsByBankAccountId) {
    const result = await rebindBankAccountExpensesToWallet({
      supabase: params.supabase,
      userId: params.userId,
      bankAccountId,
      walletId: linkedWallet.id,
      householdId: linkedWallet.household_id ?? null,
      provider: PLAID_PROVIDER,
      walletCurrency: linkedWallet.currency,
    });
    if (result.updated > 0) {
      console.log(
        "[plaid-sync] Rebound Plaid expenses to linked wallet",
        JSON.stringify({
          scanned: result.scanned,
          updated: result.updated,
        }),
      );
    }
  }
}

function groupByAccount(
  transactions: PlaidTransaction[],
): Map<string, PlaidTransaction[]> {
  const grouped = new Map<string, PlaidTransaction[]>();
  transactions.forEach((txn) => {
    const accountId = txn.account_id || "";
    const collection = grouped.get(accountId) || [];
    collection.push(txn);
    grouped.set(accountId, collection);
  });
  return grouped;
}

function isActivePlaidAccount(account: BankAccountRow): boolean {
  return account.status == null || account.status === "active";
}

interface BankAccountRow {
  id: string;
  bank_connection_id: string;
  plaid_account_id: string;
  provider_account_id?: string | null;
  currency: string;
  type?: string | null;
  subtype?: string | null;
  status?: string | null;
  user_id?: string;
  /** Null while a sync has yet to read what the bank had to say about it. */
  last_synced_at?: string | null;
  previous_bank_account_ids?: string[] | null;
  history_imported_through?: string | null;
}

interface BankConnectionRow {
  id: string;
  user_id: string;
  household_id?: string | null;
  country_code?: string | null;
  metadata?: unknown;
  access_token_encrypted?: string | null;
  plaid_access_token_encrypted?: string | null;
  cursor?: string | null;
  plaid_cursor?: string | null;
  cursor_generation?: number | null;
  last_successful_sync_at?: string | null;
  status: string;
  item_status?: string | null;
  item_health_state?: string | null;
  relink_state?: string | null;
  removed_at?: string | null;
}
