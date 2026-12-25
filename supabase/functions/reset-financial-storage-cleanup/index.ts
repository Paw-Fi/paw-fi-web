import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.7";
import { authenticateInternalSecret } from "../shared/auth.ts";
import { corsHeaders } from "../shared/cors.ts";
import {
  reportEdgeFunctionError,
  withEdgeErrorReporting,
} from "../shared/edge-error-alert.ts";
import { supabaseSecretKey } from "../shared/supabase-keys.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL");
const SUPABASE_SERVICE_ROLE_KEY = supabaseSecretKey();
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

interface CleanupTarget {
  bucket: string;
  prefix: string;
}

interface KeptObjects {
  /** "bucket/path" of everything still shown somewhere. */
  inUse: Set<string>;
  /** Uploads after this time (ms) may belong to an entry not saved yet. */
  until: number;
}

Deno.serve(withEdgeErrorReporting("reset-financial-storage-cleanup", async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }
  if (req.method !== "POST") {
    return jsonResponse({ error: "Method not allowed" }, 405);
  }

  const internalAuth = await authenticateInternalSecret(req);
  if (!internalAuth.success) {
    return jsonResponse({ error: "Unauthorized" }, 401);
  }
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
    return jsonResponse({ error: "Server configuration error" }, 500);
  }

  const body = await req.json().catch(() => ({}));
  const userId = typeof body?.userId === "string" ? body.userId.trim() : "";
  if (!UUID_PATTERN.test(userId)) {
    return jsonResponse({ error: "Invalid userId" }, 400);
  }

  const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
      detectSessionInUrl: false,
    },
  });

  // When the reset or deletion asked for the cleanup; claiming changes it.
  const { data: job, error: jobError } = await supabase
    .from("financial_storage_cleanup_jobs")
    .select("updated_at")
    .eq("user_id", userId)
    .maybeSingle();
  const { data: claimed, error: claimError } = jobError
    ? { data: null, error: jobError }
    : await supabase.rpc("claim_financial_storage_cleanup_job", {
        p_user_id: userId,
      });
  if (claimError) {
    await reportEdgeFunctionError({
      functionName: "reset-financial-storage-cleanup",
      error: claimError,
      code: "STORAGE_CLEANUP_CLAIM_FAILED",
      phase: "claim_job",
      persistence: "not_persisted",
      userId,
    });
    return jsonResponse({ error: "Failed to claim cleanup job" }, 500);
  }
  if (claimed !== true) {
    // No pending or failed job: a duplicate dispatch while it is processing
    // or after it completed. Nothing to do and nothing failed.
    return jsonResponse(
      { error: "Cleanup job is not claimable", code: "CLEANUP_JOB_NOT_CLAIMABLE" },
      409,
    );
  }

  const targets: CleanupTarget[] = [
    { bucket: "expense-receipts", prefix: `receipts/${userId}` },
    { bucket: "public", prefix: `${userId}/wallet-logos` },
    { bucket: "public", prefix: `${userId}/pocket-logos` },
  ];

  let removed = 0;
  let cleanupPhase = "load_account";
  try {
    // Read after the claim: a deletion from here on queues the job again.
    const { data: account, error: accountError } = await supabase
      .from("users")
      .select("financial_data_reset_at")
      .eq("id", userId)
      .maybeSingle();
    if (accountError) throw accountError;
    if (!account) {
      // The account is deleted, and its support requests with it. A reset
      // keeps both.
      targets.push({ bucket: "support-attachments", prefix: `tickets/${userId}` });
    }

    cleanupPhase = "remove_objects";
    // Entries, wallets and Pockets of shared Spaces outlive a reset, and a
    // deleted member's Pockets and wallets pass to the Space's owner.
    const { data: inUse, error: inUseError } = await supabase.rpc(
      "storage_objects_in_use_v1",
      { p_user_id: userId },
    );
    if (inUseError) throw inUseError;
    if (!Array.isArray(inUse)) throw new Error("No list of objects in use");
    // A retry finds the time of the last attempt in the job, so the reset's own
    // time counts too: the earlier one that can be read.
    const askedAt = [job?.updated_at, account?.financial_data_reset_at]
      .map((time) => Date.parse(time ?? ""))
      .filter(Number.isFinite);
    const kept: KeptObjects = {
      inUse: new Set<string>(inUse),
      // Nothing is saved any more for a deleted account. Without a readable
      // time every upload may still be saved, so none is removed.
      until: !account
        ? Infinity
        : askedAt.length > 0
          ? Math.min(...askedAt)
          : -Infinity,
    };
    for (const target of targets) {
      removed += await removePrefix(
        supabase,
        target.bucket,
        target.prefix,
        kept,
      );
    }

    cleanupPhase = "mark_completed";
    const { error: completeError } = await supabase
      .from("financial_storage_cleanup_jobs")
      .update({
        status: "completed",
        removed_object_count: removed,
        completed_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      })
      .eq("user_id", userId)
      // Asked for again meanwhile: that request is still to be done.
      .eq("status", "processing");
    if (completeError) throw completeError;

    return jsonResponse({ success: true, removed });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const { error: failedStatusError } = await supabase
      .from("financial_storage_cleanup_jobs")
      .update({
        status: "failed",
        last_error: message.slice(0, 1000),
        updated_at: new Date().toISOString(),
      })
      .eq("user_id", userId);
    // retry_financial_storage_cleanup_jobs_v1 sends the job again every day
    // until it completes, also when the failed status was not recorded.
    await reportEdgeFunctionError({
      functionName: "reset-financial-storage-cleanup",
      error,
      code: "FINANCIAL_STORAGE_CLEANUP_FAILED",
      phase: cleanupPhase,
      recovery: "retrying",
      userId,
      context: {
        removedBeforeFailure: removed,
        failedStatusRecorded: !failedStatusError,
      },
    });
    return jsonResponse({ error: "Storage cleanup failed" }, 500);
  }
}));

async function removePrefix(
  supabase: any,
  bucket: string,
  prefix: string,
  kept: KeptObjects,
): Promise<number> {
  // Listed completely before anything is removed: kept objects would
  // otherwise shift the pages.
  const objects: { name: string; metadata: unknown; created_at?: string }[] = [];
  while (true) {
    const { data, error } = await supabase.storage.from(bucket).list(prefix, {
      limit: 1000,
      offset: objects.length,
      sortBy: { column: "name", order: "asc" },
    });
    if (error) throw error;
    if (!data?.length) break;
    objects.push(...data);
  }

  let removed = 0;
  const removable: string[] = [];
  for (const object of objects) {
    const path = `${prefix}/${object.name}`;
    if (!object.metadata) {
      removed += await removePrefix(supabase, bucket, path, kept);
    } else if (
      !kept.inUse.has(`${bucket}/${path}`) &&
      (kept.until === Infinity ||
        Date.parse(object.created_at ?? "") <= kept.until)
    ) {
      removable.push(path);
    }
  }
  for (let start = 0; start < removable.length; start += 1000) {
    const paths = removable.slice(start, start + 1000);
    const { error: removeError } = await supabase.storage
      .from(bucket)
      .remove(paths);
    if (removeError) throw removeError;
    removed += paths.length;
  }
  return removed;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}
