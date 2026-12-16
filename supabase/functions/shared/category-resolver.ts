/**
 * One category precedence for every entry point.
 *
 *  1. The category the user explicitly set on this transaction.
 *  2. A learned preference with an exact anchor match in this space, then the
 *     legacy remembered description.
 *  3. The AI's answer, from the model call the entry point ALREADY makes,
 *     given this space's matching evidence. No callback means no model call.
 *  4. One category rule (not held), applied once, to a reviewed AI answer only.
 *  5. Fallback: a usable hint, otherwise `other`. Never triggers a rule.
 *
 * The AI answer uses `allowed`; explicit categories, verified hints, rules
 * and preferences can also select supported legacy keys. Labels are compared
 * exactly.
 *
 * Failure policy. The lookups that exist today (remembered description, rule)
 * still throw, so each entry point keeps its own failure handling. The new
 * lookups (preferences, evidence, feature flag) never throw: they are bounded
 * in time and degrade to "nothing found", logged by code only.
 *
 * Logs and the returned `log` block carry ids, counts and codes, never
 * transaction content.
 */

import {
  isGenericAiCategory,
  type PastCategoryChoice,
  PAST_CHOICE_LIMIT,
} from "./ai-category-policy.ts";
import {
  isPlaceholderDescription,
  normalizeCategoryMatchKey,
  sanitizeCategoryName,
} from "./category-colors.ts";
import {
  type CategoryTransactionType,
  fetchConfirmedCategoryForDescription,
} from "./user-categories.ts";

// deno-lint-ignore no-explicit-any
type ResolverClient = {
  from: (table: string) => any;
  rpc: (...args: any[]) => any;
};

export type CategoryOrigin =
  | "explicit"
  | "preference"
  | "remembered_description"
  | "ai"
  | "rule"
  | "fallback";

/** Wraps the model call an entry point already makes. */
export type CategoryClassifyCallback = (
  /** Matching past choices for this transaction; undefined when there are none. */
  pastChoices: PastCategoryChoice[] | undefined,
) => Promise<{ category: string | null; reviewed: boolean }>;

export interface ResolveTransactionCategoryParams {
  supabase: ResolverClient;
  userId: string;
  /** The server-verified space; null is the personal space. */
  householdId: string | null;
  transactionType: CategoryTransactionType;
  /** The user's current categories for `transactionType`. */
  allowed: Set<string>;
  supported?: Set<string>;
  automatic?: Set<string>;
  transaction: {
    merchant?: string | null;
    merchantId?: string | null;
    /** The text stored as the transaction's description (`raw_text`). */
    description?: string | null;
    amount?: number | null;
    currency?: string | null;
    date?: string | null;
  };
  /** Tier 1: set only when the user picked this category themselves. */
  explicitCategory?: string | null;
  /**
   * An upstream suggestion. `verified` means an upstream review already
   * confirmed it, so it may stand in for the model answer.
   */
  hint?: { category?: string | null; verified?: boolean } | null;
  /** Omit on a path that has no model call today: none is added. */
  classify?: CategoryClassifyCallback;
}

export interface CategoryResolution {
  category: string;
  origin: CategoryOrigin;
  /** Safe to log: ids, counts and codes only. */
  log: {
    preferenceId: string | null;
    /** Past choices handed to the model. */
    evidenceCount: number;
    classifyCalled: boolean;
    /** An explicit category was supplied but is not in the allowed set. */
    explicitIgnored: boolean;
    /** New lookups that failed and were treated as "nothing found". */
    degraded: string[];
  };
}

/**
 * Rows read for evidence. More than are sent, so that choices whose category
 * is no longer allowed do not use up the PAST_CHOICE_LIMIT places. Must not
 * exceed the ceiling of `match_user_category_choices`.
 */
const EVIDENCE_READ_LIMIT = PAST_CHOICE_LIMIT * 4;
/** Upper bound for each new lookup, so it can never hold a save open. */
const NEW_LOOKUP_TIMEOUT_MS = 2000;
const FEATURE_FLAG_KEY = "category_resolver";

/**
 * Whether CATEGORY_RESOLVER_MODE is set to `on` or `flag` at all, whatever the
 * answer for a given user. Unset or `off` keeps every path exactly as before.
 */
export function isCategoryResolverConfigured(): boolean {
  const mode = (
    globalThis as {
      Deno?: { env?: { get: (key: string) => string | undefined } };
    }
  ).Deno?.env?.get("CATEGORY_RESOLVER_MODE");
  return mode === "on" || mode === "flag";
}

/**
 * Whether the resolver is switched on for this user. Off unless
 * CATEGORY_RESOLVER_MODE is exactly `on`, or `flag` with the
 * `category_resolver` feature flag enabled for the user. Never throws; any
 * error or unknown value means off.
 */
export async function isCategoryResolverEnabledFor(params: {
  supabase: ResolverClient;
  userId: string | null | undefined;
}): Promise<boolean> {
  try {
    const mode = (
      globalThis as {
        Deno?: { env?: { get: (key: string) => string | undefined } };
      }
    ).Deno?.env?.get("CATEGORY_RESOLVER_MODE");
    if (mode === "on") return true;
    if (mode !== "flag" || !params.userId) return false;
    const { data, error } = await bounded(
      params.supabase.rpc("is_feature_enabled", {
        feature_key: FEATURE_FLAG_KEY,
        user_id: params.userId,
        check_environment: "production",
      }),
    );
    if (error) {
      warnDegraded("feature_flag", error);
      return false;
    }
    return data === true;
  } catch (error) {
    warnDegraded("feature_flag", error);
    return false;
  }
}

export async function resolveTransactionCategory(
  params: ResolveTransactionCategoryParams,
): Promise<CategoryResolution> {
  const { supabase, userId, transactionType, allowed, transaction } = params;
  const householdId = params.householdId || null;
  const supported = params.supported ?? allowed;
  const log: CategoryResolution["log"] = {
    preferenceId: null,
    evidenceCount: 0,
    classifyCalled: false,
    explicitIgnored: false,
    degraded: [],
  };
  const done = (category: string, origin: CategoryOrigin) => ({
    category,
    origin,
    log,
  });
  const usable = (raw: unknown, categories = allowed): string | null => {
    const category = typeof raw === "string" ? sanitizeCategoryName(raw) : null;
    return category && categories.has(category) ? category : null;
  };
  const isAutomatic = (category: string) =>
    allowed.has(category) && (params.automatic ?? allowed).has(category);

  // ── 1. The user's explicit category ──────────────────────────────────
  if (
    typeof params.explicitCategory === "string" &&
    params.explicitCategory.trim()
  ) {
    const explicit = usable(params.explicitCategory, supported);
    if (explicit) return done(explicit, "explicit");
    log.explicitIgnored = true;
  }

  const anchor: Anchor = {
    supabase,
    userId,
    householdId,
    transactionType,
    merchantId:
      typeof transaction.merchantId === "string" && transaction.merchantId
        ? transaction.merchantId
        : null,
    merchantKey: normalizeCategoryMatchKey(transaction.merchant),
    // A system placeholder is shared by unrelated transactions: no anchor.
    descriptionKey: isPlaceholderDescription(transaction.description)
      ? null
      : normalizeCategoryMatchKey(transaction.description),
    allowed: supported,
    degraded: log.degraded,
  };
  const hinted =
    typeof params.hint?.category === "string"
      ? sanitizeCategoryName(params.hint.category)
      : null;
  // Usable on its own: allowed and specific.
  const usableHint =
    hinted && isAutomatic(hinted) && !isGenericAiCategory(hinted)
      ? hinted
      : null;
  // May since have been hidden: its rule is still looked up, because only a
  // rule's target has to be in the current catalog.
  const verifiedHint = params.hint?.verified === true ? hinted : null;
  const rule = (category: string) =>
    fetchActiveRuleTarget({
      supabase,
      userId,
      transactionType,
      category,
      allowed: supported,
    });

  // A verified label is stored when it is supported, including previous-
  // catalog keys users already have; automatic-only limits model answers.
  const verifiedSpecific =
    verifiedHint !== null &&
    supported.has(verifiedHint) &&
    !isGenericAiCategory(verifiedHint);

  // One parallel round trip before any model call. Evidence is skipped when
  // no model will be asked: without a callback, or when a verified specific
  // hint already stands in for the answer.
  const [preference, remembered, evidence, hintRule] = await Promise.all([
    findPreference(anchor),
    anchor.descriptionKey
      ? fetchConfirmedCategoryForDescription({
          supabase,
          userId,
          transactionType,
          description: transaction.description ?? "",
          allowed: supported,
        })
      : null,
    params.classify && !verifiedSpecific ? findEvidence(anchor) : [],
    verifiedHint ? rule(verifiedHint) : null,
  ]);

  // ── 2. Learned preference, then the legacy remembered description ────
  if (preference) {
    log.preferenceId = preference.id;
    return done(preference.category, "preference");
  }
  if (remembered) return done(remembered, "remembered_description");

  // ── 3 + 4. A verified hint stands in for the model answer ────────────
  if (verifiedHint !== null) {
    if (hintRule !== null) return done(hintRule, "rule");
    // Without a model to ask, a verified allowed label is the answer even
    // when it is generic; with one, a generic label is reconsidered below.
    if (verifiedSpecific || (!params.classify && supported.has(verifiedHint)))
      return done(verifiedHint, "ai");
  }

  let unreviewed: string | null = null;
  if (params.classify) {
    log.classifyCalled = true;
    log.evidenceCount = evidence.length;
    const answer = await params.classify(
      evidence.length ? evidence : undefined,
    );
    const category = usable(answer?.category);
    if (category && answer.reviewed === true) {
      // ── 4. One rule, on the reviewed answer only. A verified hint that
      // reached this point has no rule, so the same label is not re-read.
      const target = category === verifiedHint ? null : await rule(category);
      if (target !== null) return done(target, "rule");
      if (isAutomatic(category)) return done(category, "ai");
    }
    if (category && isAutomatic(category) && !isGenericAiCategory(category)) {
      unreviewed = category;
    }
  }

  // ── 5. Fallback: never triggers a rule ───────────────────────────────
  return done(unreviewed ?? usableHint ?? "other", "fallback");
}

interface Anchor {
  supabase: ResolverClient;
  userId: string;
  householdId: string | null;
  transactionType: CategoryTransactionType;
  merchantId: string | null;
  merchantKey: string | null;
  descriptionKey: string | null;
  allowed: Set<string>;
  degraded: string[];
}

/**
 * The user's preference for this exact anchor in this space: the merchant
 * anchor (canonical merchant id first, then merchant key), then the
 * description anchor. A preference whose category is not currently allowed is
 * skipped, not deleted.
 */
async function findPreference(
  anchor: Anchor,
): Promise<{ id: string | null; category: string } | null> {
  const { merchantId, merchantKey, descriptionKey } = anchor;
  const keys = [...new Set([merchantKey, descriptionKey])].filter(
    (key): key is string => Boolean(key),
  );
  if (!keys.length && !merchantId) return null;
  const scoped = () => {
    const query = anchor.supabase
      .from("user_classification_preferences")
      .select(
        "id, anchor_kind, anchor_key, merchant_id, category_name, updated_at",
      )
      .eq("user_id", anchor.userId)
      .eq("transaction_type", anchor.transactionType);
    return anchor.householdId
      ? query.eq("household_id", anchor.householdId)
      : query.is("household_id", null);
  };
  const [byKey, byMerchantId] = await Promise.all([
    keys.length
      ? readRows("preferences", anchor.degraded, () =>
          scoped().in("anchor_key", keys),
        )
      : [],
    merchantId
      ? readRows("preferences", anchor.degraded, () =>
          scoped()
            .eq("anchor_kind", "merchant")
            .eq("merchant_id", merchantId)
            .order("updated_at", { ascending: false })
            .limit(5),
        )
      : [],
  ]);
  const sameMerchant = byMerchantId.filter(
    (row) => row?.anchor_kind === "merchant" && row?.merchant_id === merchantId,
  );
  const candidates = [
    ...sameMerchant.filter((row) => row.anchor_key === merchantKey),
    ...sameMerchant,
    ...byKey.filter(
      (row) =>
        merchantKey !== null &&
        row?.anchor_kind === "merchant" &&
        row?.anchor_key === merchantKey,
    ),
    ...byKey.filter(
      (row) =>
        descriptionKey !== null &&
        row?.anchor_kind === "description" &&
        row?.anchor_key === descriptionKey,
    ),
  ];
  for (const row of candidates) {
    const category =
      typeof row.category_name === "string"
        ? sanitizeCategoryName(row.category_name)
        : null;
    if (category && anchor.allowed.has(category))
      return { id: typeof row.id === "string" ? row.id : null, category };
  }
  return null;
}

/**
 * This space's past choices that share a mechanical signal with the
 * transaction, strongest first, as the database ranks them. Nothing matching
 * means no history at all: there is no filler.
 */
async function findEvidence(anchor: Anchor): Promise<PastCategoryChoice[]> {
  if (!anchor.merchantId && !anchor.merchantKey && !anchor.descriptionKey)
    return [];
  const rows = await readRows("evidence", anchor.degraded, () =>
    anchor.supabase.rpc("match_user_category_choices", {
      p_user_id: anchor.userId,
      p_household_id: anchor.householdId,
      p_transaction_type: anchor.transactionType,
      p_merchant_id: anchor.merchantId,
      p_merchant_key: anchor.merchantKey,
      p_description_key: anchor.descriptionKey,
      p_limit: EVIDENCE_READ_LIMIT,
    }),
  );
  const text = (value: unknown) =>
    typeof value === "string" && value.trim() ? value : null;
  const choices: PastCategoryChoice[] = [];
  for (const row of rows) {
    if (choices.length >= PAST_CHOICE_LIMIT) break;
    const category =
      typeof row?.category_name === "string"
        ? sanitizeCategoryName(row.category_name)
        : null;
    if (!category || !anchor.allowed.has(category)) continue;
    choices.push({
      category,
      merchant: text(row.merchant),
      description: text(row.raw_text),
      amount:
        typeof row.amount_cents === "number" &&
        Number.isFinite(row.amount_cents)
          ? row.amount_cents / 100
          : null,
      currency: text(row.currency),
      date: text(row.date),
    });
  }
  return choices;
}

/**
 * The target of the user's rule for `category`, unless the rule is held.
 * Throws on a failed read, as the rule lookup does today. All columns are
 * read so a database that has no `held` column yet treats every rule as
 * active instead of failing.
 */
async function fetchActiveRuleTarget(params: {
  supabase: ResolverClient;
  userId: string;
  transactionType: CategoryTransactionType;
  category: string;
  allowed: Set<string>;
}): Promise<string | null> {
  const { data, error } = await params.supabase
    .from("user_category_remaps")
    .select("*")
    .eq("user_id", params.userId)
    .eq("transaction_type", params.transactionType)
    .eq("from_category_name", params.category)
    .maybeSingle();
  if (error) throw error;
  if (typeof data?.to_category_name !== "string" || data.held === true)
    return null;
  const target = sanitizeCategoryName(data.to_category_name);
  return target && target !== params.category && params.allowed.has(target)
    ? target
    : null;
}

/** Run a new lookup; on any failure record it and return no rows. */
async function readRows(
  lookup: string,
  degraded: string[],
  // deno-lint-ignore no-explicit-any
  build: () => any,
  // deno-lint-ignore no-explicit-any
): Promise<any[]> {
  const fail = (error: unknown) => {
    if (!degraded.includes(lookup)) degraded.push(lookup);
    warnDegraded(lookup, error);
    return [];
  };
  try {
    const { data, error } = await bounded(build());
    if (error) return fail(error);
    return Array.isArray(data) ? data : fail(null);
  } catch (error) {
    return fail(error);
  }
}

// deno-lint-ignore no-explicit-any
function bounded(call: any) {
  return typeof call?.abortSignal === "function"
    ? call.abortSignal(AbortSignal.timeout(NEW_LOOKUP_TIMEOUT_MS))
    : call;
}

function warnDegraded(lookup: string, error: unknown): void {
  const code = (error as { code?: unknown } | null)?.code;
  console.warn("[category-resolver] lookup degraded", {
    lookup,
    code: typeof code === "string" ? code : "unknown",
  });
}
