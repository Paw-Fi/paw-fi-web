/// <reference lib="deno.ns" />

import { rememberAnalyzedMerchants } from "./analyzed-merchant-memo.ts";
import { runEnrichedTransactionAnalysis } from "../analyzed-merchant-enrichment.ts";
import { openCategoryResolverSession } from "../category-resolution.ts";
import { reportEdgeFunctionError } from "../edge-error-alert.ts";
import { fetchConfirmedCategoryPreferences } from "../user-categories.ts";
import { botMessage } from "./bot-messages.ts";
import { ensureHouseholdMember } from "./household-utils.ts";
import { toolFailure, toolTransientFailure } from "./tool-errors.ts";

export function buildGeminiHighDemandMessage(language?: string | null): string {
  return botMessage("highDemand", language);
}

export function buildProcessingFailureMessage(
  language?: string | null,
): string {
  return botMessage("temporaryIssue", language);
}

export function runBackgroundTask(task: Promise<unknown>): void {
  const edgeRuntime = (globalThis as any)?.EdgeRuntime;
  if (edgeRuntime?.waitUntil) {
    edgeRuntime.waitUntil(task);
    return;
  }
  void task;
}

export function decodeBase64(data: string): Uint8Array {
  const cleaned = data.replace(/^data:.*;base64,/, "");
  const bin = atob(cleaned);
  const arr = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
  return arr;
}

export function uint8ToBase64(buf: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < buf.length; i += chunkSize) {
    const subarray = buf.subarray(i, Math.min(i + chunkSize, buf.length));
    binary += String.fromCharCode.apply(null, Array.from(subarray));
  }
  return btoa(binary);
}

export function truncateTextByCodePoints(input: string, max: number): string {
  const arr = Array.from((input || "").trim());
  if (arr.length <= max) return arr.join("");
  return arr.slice(0, Math.max(0, max - 1)).join("") + "…";
}

export function extractQuickChartUrl(text: string): {
  url: string | null;
  cleanedText: string;
} {
  const input = (text || "").trim();
  if (!input) return { url: null, cleanedText: "" };

  const regex = /(https?:\/\/quickchart\.io\/chart[^\s<>"]+)/gi;
  const matches = input.match(regex) || [];
  const raw = matches[0] || "";
  const url = raw ? raw.replace(/[)\].,!?;:]+$/g, "") : null;
  if (!url) return { url: null, cleanedText: input };

  const withoutUrl = input.replace(raw, "");
  const cleanedText = withoutUrl
    .replace(/\s+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/\s{2,}/g, " ")
    .trim();

  return { url, cleanedText };
}

export function parseQuickChartConfigFromUrl(url: string): unknown | null {
  try {
    const u = new URL(url);
    if (
      u.hostname !== "quickchart.io" ||
      (u.protocol !== "https:" && u.protocol !== "http:") ||
      (u.pathname !== "/chart" && u.pathname !== "/chart/")
    )
      return null;
    const c = u.searchParams.get("c");
    return c ? JSON.parse(c) : null;
  } catch {
    return null;
  }
}

export async function createQuickChartShortUrl(
  chartConfig: unknown,
  version?: string,
): Promise<string | null> {
  try {
    const res = await fetch("https://quickchart.io/chart/create", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chart: chartConfig,
        ...(version ? { version } : {}),
        format: "png",
        width: 720,
        height: 480,
        devicePixelRatio: 2,
        backgroundColor: "white",
      }),
    });
    if (!res.ok) return null;
    const json = (await res.json().catch(() => null)) as any;
    if (!json?.success || typeof json?.url !== "string") return null;
    return json.url;
  } catch {
    return null;
  }
}

export async function normalizeQuickChartMediaUrl(
  url: string,
): Promise<string> {
  const input = (url || "").trim();
  const cfg = parseQuickChartConfigFromUrl(input);
  if (!cfg) return input;
  const query = new URL(input).searchParams;
  const version = query.get("version") || query.get("v") || undefined;
  return (await createQuickChartShortUrl(cfg, version)) || input;
}

export function extractChartMediaUrlFromToolResult(
  toolResult: unknown,
): string | null {
  if (!toolResult || typeof toolResult !== "object") return null;

  const candidateValues = [
    (toolResult as Record<string, unknown>).url,
    (toolResult as Record<string, unknown>).chart_url,
    (toolResult as Record<string, any>).snapshot?.chart_url,
    (toolResult as Record<string, any>).data?.chart_url,
  ];

  for (const value of candidateValues) {
    if (typeof value !== "string") continue;
    const cleaned = value.trim();
    if (!cleaned) continue;
    if (!/^https?:\/\/quickchart\.io\/chart/i.test(cleaned)) continue;
    return cleaned;
  }

  return null;
}

/**
 * What a bot's analysis needs to use the category resolver exactly as the
 * app's analysis does, or null when the resolver is off for this user (then
 * nothing is read and the analysis runs as before).
 *
 * `spaceId` is the space the bot saves to by default: the user's preferred
 * space, or null for personal. A space is used only once this call has proved
 * the user is a member; otherwise, and when no space was given at all, the
 * space is unknown and neither learned preferences nor evidence are read.
 */
async function openBotAnalysisCategoryResolver(params: {
  supabase: any;
  userId: string;
  spaceId: string | null | undefined;
}) {
  const { supabase, userId, spaceId } = params;
  const session = await openCategoryResolverSession({ supabase, userId });
  if (!session) return null;
  const [isMember, confirmedCategoryPreferences] = await Promise.all([
    typeof spaceId === "string" && spaceId
      ? ensureHouseholdMember(supabase, spaceId, userId)
      : false,
    // The remembered descriptions the app's analysis is given.
    fetchConfirmedCategoryPreferences({ supabase, userId }),
  ]);
  const householdId: string | null | undefined =
    spaceId === null ? null : isMember ? spaceId : undefined;
  return { session, householdId, confirmedCategoryPreferences };
}

export async function runAnalyzeExpenseWithTimeout(
  payload: any,
  apiKey: string | undefined,
  timeoutMs: number,
  timeoutError: string,
  options: {
    logPrefix?: string;
    preferredTimezone?: string;
    merchantEnrichment?: { supabase: any };
    /**
     * The space the bot saves to by default (null is personal), for the
     * category resolver only. Omitted means unknown.
     */
    categorySpaceId?: string | null;
    /** Replaced in tests only. */
    analyze?: typeof runEnrichedTransactionAnalysis;
  } = {},
): Promise<any> {
  const logPrefix = options.logPrefix ?? "ai-bot";
  try {
    const enrichment = options.merchantEnrichment;
    const analysisPromise =
      enrichment?.supabase && typeof payload?.userId === "string"
        ? (async () => {
            const resolver = await openBotAnalysisCategoryResolver({
              supabase: enrichment.supabase,
              userId: payload.userId,
              spaceId: options.categorySpaceId,
            });
            return await (options.analyze ?? runEnrichedTransactionAnalysis)({
              body: resolver
                ? {
                    ...payload,
                    confirmedCategoryPreferences:
                      resolver.confirmedCategoryPreferences,
                  }
                : payload,
              apiKey: apiKey || "",
              merchantDeadlineAt: Date.now() + Math.max(0, timeoutMs - 1000),
              merchantContext: {
                supabase: enrichment.supabase,
                userId: payload.userId,
                logoDevSecretKey: Deno.env.get("LOGO_DEV_SECRET_KEY") ?? "",
                preferredTimezone: options.preferredTimezone,
              },
              // The same model calls as before; only the resolver's lookups
              // are added, and only when it is on for this user.
              ...(resolver
                ? {
                    execution: {
                      categoryResolver: {
                        session: resolver.session,
                        householdId: resolver.householdId,
                      },
                    },
                  }
                : {}),
            });
          })()
        : Promise.resolve({
            success: false,
            // A caller defect: every caller passes the context.
            ...toolFailure(
              "MERCHANT_CONTEXT_MISSING",
              "Merchant enrichment context is required.",
            ),
            language: "en",
          });
    const timeoutPromise = new Promise((_, reject) => {
      setTimeout(() => reject(new Error("timeout")), timeoutMs);
    });

    const result = await Promise.race([analysisPromise, timeoutPromise]);
    // Saving these transactions in this conversation reuses the merchant
    // decisions made here instead of verifying each merchant again.
    if (
      result?.success === true && Array.isArray(result.items) &&
      typeof payload?.userId === "string"
    ) {
      rememberAnalyzedMerchants(payload.userId, result.items);
    }
    return result;
  } catch (error) {
    console.error(`[${logPrefix}] analyze-expense timeout/error:`, error);
    const isTimeout = error instanceof Error && error.message === "timeout";
    // A slow provider is a warning; the user is asked to try again.
    const backendFailureReported = await reportEdgeFunctionError({
      functionName: logPrefix,
      error,
      ...(isTimeout
        ? {
            severity: "warning" as const,
            code: "BOT_ANALYSIS_TIMEOUT",
            retryable: true,
          }
        : { code: "BOT_ANALYSIS_FAILED" }),
      phase: "analyze_expense",
      persistence: "not_persisted",
      ...(typeof payload?.userId === "string"
        ? { userId: payload.userId }
        : {}),
      context: {
        phase: "analyze_expense",
        timeoutMs,
        hasText:
          typeof payload?.text === "string" && payload.text.length > 0,
        hasImage: payload?.image != null,
        hasAudio: payload?.audio != null,
        hasAttachments:
          Array.isArray(payload?.attachments) &&
          payload.attachments.length > 0,
      },
    });
    return {
      success: false,
      ...(isTimeout
        ? toolTransientFailure("BOT_ANALYSIS_TIMEOUT", timeoutError)
        : toolFailure("BOT_ANALYSIS_FAILED", timeoutError)),
      language: "en",
      ...(backendFailureReported ? { _backend_failure_reported: true } : {}),
    };
  }
}
