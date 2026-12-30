import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.7";
import { authenticateUser } from "../shared/auth.ts";
import {
  assertScopeAccess,
  getAccountOrNull,
  isWalletUnavailableError,
  WALLET_UNAVAILABLE_MESSAGE,
  WALLET_UNAVAILABLE_REASON,
} from "../shared/accounts.ts";
import { settleEditedPayments } from "../shared/bank-expense-projection.ts";
import { corsHeaders, withCors } from "../shared/cors.ts";
import { sanitizeCategoryName } from "../shared/category-colors.ts";
import { sameStoredValue } from "../shared/transaction-edit-baseline.ts";
import {
  reportEdgeFunctionErrorInBackground,
  withEdgeErrorReporting,
} from "../shared/edge-error-alert.ts";
import { recurringSeriesGuardFailure } from "../shared/recurring-occurrence-errors.ts";
import {
  CREATOR_NOT_IN_TARGET_SPACE_MESSAGE,
  CREATOR_NOT_IN_TARGET_SPACE_REASON,
  isSpaceManagerRole,
  SPACE_EXPENSE_EDIT_FORBIDDEN_MESSAGE,
  SPACE_ROLE_REQUIRED_CODE,
} from "../shared/space-expense-permissions.ts";
import { supabaseSecretKey } from "../shared/supabase-keys.ts";

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// A list of ids is part of the request's address, and the database API
// refuses an address longer than about 16 KB: a long list is read in parts.
const ID_LIST_PART = 100;
function idListParts(ids: string[]): string[][] {
  const parts: string[][] = [];
  for (let start = 0; start < ids.length; start += ID_LIST_PART) {
    parts.push(ids.slice(start, start + ID_LIST_PART));
  }
  return parts;
}

function json(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

/** Per row with a baseline, the requested fields it kept as stored. */
function keptNewerValues(
  rows: unknown,
  updates: Record<string, unknown>,
  baselines: Record<string, unknown>,
): Record<string, string[]> {
  const kept: Record<string, string[]> = {};
  for (const row of Array.isArray(rows) ? rows : []) {
    const record = row as Record<string, unknown>;
    const id = String(record?.id ?? "");
    if (!id || baselines[id] == null) continue;
    const fields = Object.keys(updates).filter(
      (field) => !sameStoredValue(field, updates[field], record[field]),
    );
    if (fields.length > 0) kept[id] = fields;
  }
  return kept;
}

async function enrichMerchantDomains(
  supabase: any,
  rows: unknown,
): Promise<unknown[]> {
  const transactions = Array.isArray(rows) ? rows : [];
  const merchantIds = [
    ...new Set(
      transactions
        .map((row) =>
          row && typeof row === "object" && "merchant_id" in row
            ? (row as Record<string, unknown>).merchant_id
            : null,
        )
        .filter((id): id is string => typeof id === "string" && UUID.test(id)),
    ),
  ];
  if (merchantIds.length === 0) return transactions;

  const answers = await Promise.all(
    idListParts(merchantIds).map((part) =>
      supabase
        .from("merchants")
        .select("id, domain, logo_identifier")
        .in("id", part)
    ),
  );
  const error = answers.find((answer) => answer.error)?.error;
  if (error) throw error;
  const data = answers.flatMap((answer) => answer.data ?? []);
  const merchantsById = new Map<
    string,
    { domain: string | null; logo_identifier: string | null }
  >(
    (data ?? []).map(
      (merchant: {
        id: string;
        domain?: string | null;
        logo_identifier?: string | null;
      }) => [
        merchant.id,
        {
          domain: merchant.domain ?? null,
          logo_identifier: merchant.logo_identifier ?? null,
        },
      ],
    ),
  );

  return transactions.map((row) => {
    if (!row || typeof row !== "object") return row;
    const transaction = row as Record<string, unknown>;
    const merchantId = transaction.merchant_id;
    const merchant =
      typeof merchantId === "string" ? merchantsById.get(merchantId) : null;
    return {
      ...transaction,
      merchant_domain: merchant?.domain ?? null,
      merchant_logo_url: merchant?.logo_identifier ?? null,
    };
  });
}

/** ensure_expense_account_id refuses the wallet this edit names. */
const isWalletRefusal = (error: { message?: string }) => {
  const message = String(error.message ?? "");
  return message.startsWith("Expense account is ") ||
    message.includes(" does not match wallet currency ");
};

/**
 * Final: the same edit is refused every time. The reason is only given for a
 * wallet the user may see; any other wallet is refused in the same words,
 * whatever state it is in.
 */
async function walletRefusal(
  supabase: Parameters<typeof getAccountOrNull>[0],
  error: { message?: string },
  accountId: unknown,
  userId: string,
) {
  const wallet = isWalletUnavailableError(error) &&
      typeof accountId === "string"
    ? await getAccountOrNull(supabase, accountId)
    : null;
  const visible = wallet && (wallet.household_id
    ? await assertScopeAccess(supabase, userId, wallet.household_id)
    : wallet.user_id === userId);
  return json(
    visible
      ? {
        error: WALLET_UNAVAILABLE_MESSAGE,
        code: "VALIDATION_ERROR",
        reason: WALLET_UNAVAILABLE_REASON,
      }
      : {
        error: "This wallet cannot be used for these transactions.",
        code: "VALIDATION_ERROR",
      },
    400,
  );
}

// Clients retry 5xx and give up on 4xx, so the status must say which this
// is. bulk_update_transactions refuses requests with its own messages
// (SQLSTATE P0001), written for users; any other database detail stays here.
function batchRpcError(
  error: { code?: string; message?: string },
  userId: string,
) {
  const code = String(error?.code ?? "");
  console.error(
    "[update-transactions-batch] bulk_update_transactions failed:",
    code,
    error?.message,
  );
  // A recurring series in the batch whose schedule the series guard locks:
  // final like every P0001 refusal, with the guard's own explanation.
  const guardFailure = recurringSeriesGuardFailure(error);
  if (guardFailure) {
    reportEdgeFunctionErrorInBackground({
      functionName: "update-transactions-batch",
      error: new Error(guardFailure.reason),
      severity: "expected",
      code: guardFailure.reason,
      phase: "bulk_update_transactions",
      retryable: false,
      persistence: "not_persisted",
      userId,
    });
    return json(
      {
        error: guardFailure.message,
        code: "REJECTED",
        reason: guardFailure.reason,
      },
      400,
    );
  }
  if (code === "P0001") {
    return json({ error: error.message, code: "REJECTED" }, 400);
  }
  if (code === "42501") {
    return json(
      {
        error: "You do not have permission to edit these transactions",
        code: "FORBIDDEN",
      },
      403,
    );
  }
  if (code.startsWith("22")) {
    return json(
      { error: "The edit contains an invalid value", code: "VALIDATION_ERROR" },
      400,
    );
  }
  if (code.startsWith("23")) {
    return json(
      { error: "The edit conflicts with stored data", code: "CONFLICT" },
      409,
    );
  }
  if (
    code === "40001" ||
    code === "40P01" ||
    code === "55P03" ||
    code === "57014" ||
    code.startsWith("08") ||
    code.startsWith("53") ||
    code.startsWith("PGRST") ||
    code === ""
  ) {
    return json(
      { error: "Temporarily unable to save the edit", code: "RETRYABLE" },
      503,
    );
  }
  reportEdgeFunctionErrorInBackground({
    functionName: "update-transactions-batch",
    error,
    code: "BULK_UPDATE_FAILED",
    phase: "bulk_update_transactions",
    persistence: "not_persisted",
    userId,
    context: { databaseCode: code },
  });
  return json({ error: "Unable to save the edit", code: "SERVER_ERROR" }, 500);
}

Deno.serve(
  withEdgeErrorReporting(
  "update-transactions-batch",
  withCors(async (req) => {
    if (req.method === "OPTIONS") {
      return new Response("ok", { headers: corsHeaders });
    }
    if (req.method !== "POST")
      return json({ error: "Method not allowed" }, 405);
    const url = Deno.env.get("SUPABASE_URL");
    const key = supabaseSecretKey();
    if (!url || !key) return json({ error: "Server configuration error" }, 500);
    const supabase = createClient(url, key, {
      auth: { autoRefreshToken: false, persistSession: false },
    });
    const auth = await authenticateUser(req, supabase);
    if (!auth.success || !auth.userId) {
      return json({ error: "Unauthorized" }, 401);
    }
    const body = (await req.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
    const rawIds = Array.isArray(body?.transactionIds)
      ? body.transactionIds
      : [];
    if (
      rawIds.length === 0 ||
      rawIds.length > 500 ||
      rawIds.some((id) => typeof id !== "string" || !UUID.test(id))
    ) {
      return json({ error: "transactionIds must contain 1 to 500 UUIDs" }, 400);
    }
    const ids = [...new Set(rawIds as string[])];
    if (ids.length !== rawIds.length) {
      return json({ error: "transactionIds must not contain duplicates" }, 400);
    }
    const householdId =
      typeof body?.householdId === "string" && UUID.test(body.householdId)
        ? body.householdId
        : null;
    const currencies = Array.isArray(body?.currencies)
      ? body!.currencies
          .filter(
            (currency): currency is string => typeof currency === "string",
          )
          .map((currency) => currency.trim().toUpperCase())
          .filter(Boolean)
      : [];
    if (
      !body?.updates ||
      typeof body.updates !== "object" ||
      Array.isArray(body.updates) ||
      Object.keys(body.updates).length === 0
    ) {
      return json({ error: "updates must contain at least one field" }, 400);
    }
    const updates = { ...body.updates } as Record<string, unknown>;
    if (
      updates.householdId !== undefined &&
      updates.household_id === undefined
    ) {
      updates.household_id = updates.householdId;
    }
    if (updates.accountId !== undefined && updates.account_id === undefined) {
      updates.account_id = updates.accountId;
    }
    delete updates.householdId;
    delete updates.accountId;
    if (updates.category !== undefined) {
      // Stored like every other path stores a category.
      const category =
        typeof updates.category === "string"
          ? sanitizeCategoryName(updates.category)
          : null;
      if (!category) return json({ error: "Invalid category" }, 400);
      updates.category = category;
    }
    // As in update-expense: a zero or negative amount would turn an expense
    // into a wallet credit while Pockets still count it as spending.
    if (
      updates.amount_cents !== undefined &&
      !(
        Number.isSafeInteger(updates.amount_cents) &&
        (updates.amount_cents as number) > 0
      )
    ) {
      return json(
        {
          error: "amount_cents must be a positive integer",
          code: "VALIDATION_ERROR",
        },
        400,
      );
    }
    const descriptors =
      body?.descriptorsById && typeof body.descriptorsById === "object"
        ? body.descriptorsById
        : {};
    // Per transaction, the stored values the client's edit was made from: a
    // row someone changed since keeps the newer values (see
    // shared/transaction-edit-baseline.ts and bulk_update_transactions).
    const baselines =
      body?.baselinesById &&
      typeof body.baselinesById === "object" &&
      !Array.isArray(body.baselinesById)
        ? (body.baselinesById as Record<string, unknown>)
        : null;
    // Only the creator, the Space owner or a Space admin edits another
    // member's shared expense; the whole batch is refused before any write.
    if (householdId) {
      const [{ data: membership, error: membershipError }, othersRows] =
        await Promise.all([
          supabase
            .from("household_members")
            .select("role")
            .eq("household_id", householdId)
            .eq("user_id", auth.userId)
            .maybeSingle(),
          Promise.all(
            idListParts(ids).map((part) =>
              supabase
                .from("expenses")
                .select("id")
                .in("id", part)
                .eq("household_id", householdId)
                .neq("user_id", auth.userId)
                // Another member's restricted row stays "out of scope" (RPC).
                .eq("privacy_scope", "full")
                .limit(1)
            ),
          ),
        ]);
      const readError = membershipError ??
        othersRows.find((rows) => rows.error)?.error;
      if (readError) return batchRpcError(readError, auth.userId);
      if (
        membership &&
        othersRows.some((rows) => (rows.data ?? []).length > 0) &&
        !isSpaceManagerRole(membership.role)
      ) {
        return json(
          {
            error: SPACE_EXPENSE_EDIT_FORBIDDEN_MESSAGE,
            code: SPACE_ROLE_REQUIRED_CODE,
          },
          403,
        );
      }
      // Another member's expense moves only into a Space that member is in,
      // as for a single edit (update-expense).
      const targetHouseholdId = updates.household_id;
      if (
        typeof targetHouseholdId === "string" &&
        UUID.test(targetHouseholdId) &&
        targetHouseholdId.toLowerCase() !== householdId.toLowerCase()
      ) {
        const othersExpenses = await Promise.all(
          idListParts(ids).map((part) =>
            supabase
              .from("expenses")
              .select("user_id")
              .in("id", part)
              .eq("household_id", householdId)
              .neq("user_id", auth.userId)
              // Another member's restricted row stays "out of scope" (RPC).
              .eq("privacy_scope", "full")
          ),
        );
        const othersError = othersExpenses.find((rows) => rows.error)?.error;
        if (othersError) return batchRpcError(othersError, auth.userId);
        const creators = [
          ...new Set(
            othersExpenses.flatMap((rows) =>
              (rows.data ?? []).map((row: { user_id: string }) => row.user_id)
            ),
          ),
        ];
        if (creators.length > 0) {
          const { data: creatorMembers, error: creatorMembersError } =
            await supabase
              .from("household_members")
              .select("user_id")
              .eq("household_id", targetHouseholdId)
              .in("user_id", creators);
          if (creatorMembersError) {
            return batchRpcError(creatorMembersError, auth.userId);
          }
          const inTarget = new Set(
            (creatorMembers ?? []).map((row: { user_id: string }) => row.user_id),
          );
          if (creators.some((creator) => !inTarget.has(creator))) {
            return json(
              {
                error: CREATOR_NOT_IN_TARGET_SPACE_MESSAGE,
                code: "REJECTED",
                reason: CREATOR_NOT_IN_TARGET_SPACE_REASON,
              },
              400,
            );
          }
        }
      }
    }
    const { data, error } = await supabase.rpc("bulk_update_transactions", {
      p_actor_user_id: auth.userId,
      p_transaction_ids: ids,
      p_household_id: householdId,
      p_currencies: currencies,
      p_updates: updates,
      p_descriptors_by_id: descriptors,
      ...(baselines ? { p_baselines_by_id: baselines } : {}),
    });
    if (error && isWalletRefusal(error)) {
      return await walletRefusal(supabase, error, updates.account_id, auth.userId);
    }
    if (error) return batchRpcError(error, auth.userId);
    if (
      updates.category !== undefined &&
      (data ?? []).some((row: { provider?: string | null }) => row.provider)
    ) {
      await settleEditedPayments({
        supabase,
        expenseIds: ids,
        functionName: "update-transactions-batch",
        userId: auth.userId,
      });
    }
    const conflictsById = baselines
      ? keptNewerValues(data, updates, baselines)
      : {};
    const conflicts =
      Object.keys(conflictsById).length > 0 ? { conflictsById } : {};
    try {
      return json({
        success: true,
        data: await enrichMerchantDomains(supabase, data),
        ...conflicts,
      });
    } catch (enrichmentError) {
      console.error(
        "[update-transactions-batch] Merchant enrichment failed",
        enrichmentError,
      );
      return json({ success: true, data: data ?? [], ...conflicts });
    }
  }),
  ),
);
