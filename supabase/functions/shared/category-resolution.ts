/**
 * Shared category resolution pipeline.
 *
 * Encapsulates the exact same category resolution order used by
 * `analyze-expense` (see shared/analyze-core.ts:4625-4707) so that
 * `save-wallet-transaction` produces identical category outcomes.
 *
 * Resolution order (from analyze-core.ts):
 *  1. Apply explicit remap on the initial guess → track if remap matched
 *  2. Apply confirmed preferences on the BASE guess (not remapped)
 *  3. Merge: use remap result if remap matched, else use preference result
 *  4. Coerce final category to the user's allowed category set
 */

import {
  type UserCategoryPreferenceRow,
  type UserCategoryRemapRow,
  fetchUserCustomCategories,
  fetchUserHiddenCategories,
  fetchUserCategoryPreferences,
  fetchConfirmedCategoryPreferences,
  matchConfirmedCategoryPreference,
  fetchUserCategoryRemaps,
  mergeAllowedCategories,
  applyCategoryRemap,
  applyPreferencesToItems,
  normalizeStoredUserCategory,
} from "./user-categories.ts";
import {
  coerceCategoryToAllowed,
  getSupportedExpenseCategories,
  getSupportedIncomeCategories,
  sanitizeCategoryName,
} from "./category-colors.ts";
import { isGenericAiCategory } from "./ai-category-policy.ts";
import {
  type CategoryResolution,
  isCategoryResolverEnabledFor,
  type ResolveTransactionCategoryParams,
  resolveTransactionCategory,
} from "./category-resolver.ts";

type SupabaseClient = {
  from: (table: string) => any;
};

export interface CategoryContext {
  allowedExpenseSet: Set<string>;
  allowedIncomeSet: Set<string>;
  supportedExpenseSet?: Set<string>;
  supportedIncomeSet?: Set<string>;
  automaticExpenseSet?: Set<string>;
  automaticIncomeSet?: Set<string>;
  preferences: UserCategoryPreferenceRow[];
  confirmedPreferences?: UserCategoryPreferenceRow[];
  remaps: UserCategoryRemapRow[];
}

export function isAutomaticCategoryInContext(
  ctx: CategoryContext,
  category: string,
  type: "expense" | "income",
): boolean {
  const automatic =
    type === "income" ? ctx.automaticIncomeSet : ctx.automaticExpenseSet;
  const allowed =
    type === "income" ? ctx.allowedIncomeSet : ctx.allowedExpenseSet;
  return (automatic ?? allowed).has(category);
}

/**
 * For legacy single-save producers that did not send a category catalog.
 * Any supported built-in of the type is stored as sent, including keys from
 * the previous catalog that users already have; the automatic-only list
 * limits what a model is offered, not what may be saved.
 */
export async function isAvailableModelCategory(
  supabase: SupabaseClient,
  userId: string,
  type: "expense" | "income",
  category: string,
): Promise<boolean> {
  const supported =
    type === "income"
      ? getSupportedIncomeCategories()
      : getSupportedExpenseCategories();
  if (supported.includes(category)) {
    return true;
  }
  const [custom, hidden] = await Promise.all([
    fetchUserCustomCategories({ supabase, userId }),
    fetchUserHiddenCategories({ supabase, userId }),
  ]);
  return (
    custom.some(
      (row) => row.transaction_type === type && row.name === category,
    ) &&
    !hidden.some(
      (row) => row.transaction_type === type && row.category_name === category,
    )
  );
}

/** Keep only usable upstream labels; user remaps still run exactly once. */
export function resolveCategoryHint(params: {
  hint: unknown;
  transactionType: "expense" | "income";
  ctx: CategoryContext;
  explicitRemapOnly?: boolean;
}): string | null {
  if (typeof params.hint !== "string" || !params.hint.trim()) return null;
  const source = normalizeStoredUserCategory(params.hint);
  const allowed =
    params.transactionType === "income"
      ? params.ctx.allowedIncomeSet
      : params.ctx.allowedExpenseSet;
  const remapped = applyCategoryRemap({
    categoryName: source,
    transactionType: params.transactionType,
    remaps: params.ctx.remaps,
    allowedExpenseCategories:
      params.ctx.supportedExpenseSet ?? params.ctx.allowedExpenseSet,
    allowedIncomeCategories:
      params.ctx.supportedIncomeSet ?? params.ctx.allowedIncomeSet,
  });
  if (remapped !== source) return source;
  if (params.explicitRemapOnly) return null;
  return allowed.has(source) &&
    isAutomaticCategoryInContext(params.ctx, source, params.transactionType) &&
    !isGenericAiCategory(source)
    ? source
    : null;
}

/**
 * Load all user-specific category data needed for resolution.
 */
export async function loadCategoryContext(params: {
  supabase: SupabaseClient;
  userId: string;
  includeLegacyCategories?: boolean;
}): Promise<CategoryContext> {
  const [
    customCategories,
    hiddenCategories,
    preferences,
    confirmedPreferences,
    remaps,
  ] = await Promise.all([
    fetchUserCustomCategories({
      supabase: params.supabase,
      userId: params.userId,
    }),
    fetchUserHiddenCategories({
      supabase: params.supabase,
      userId: params.userId,
    }),
    fetchUserCategoryPreferences({
      supabase: params.supabase,
      userId: params.userId,
      limit: 100,
    }),
    fetchConfirmedCategoryPreferences({
      supabase: params.supabase,
      userId: params.userId,
    }),
    fetchUserCategoryRemaps({
      supabase: params.supabase,
      userId: params.userId,
      limit: 120,
    }),
  ]);

  const {
    allowedExpenseSet,
    allowedIncomeSet,
    supportedExpenseSet,
    supportedIncomeSet,
    automaticExpenseSet,
    automaticIncomeSet,
  } = mergeAllowedCategories({
    customCategories,
    hiddenCategories,
    remaps,
    includeLegacyCategories: params.includeLegacyCategories,
  });

  return {
    allowedExpenseSet,
    allowedIncomeSet,
    supportedExpenseSet,
    supportedIncomeSet,
    automaticExpenseSet,
    automaticIncomeSet,
    preferences,
    confirmedPreferences,
    remaps,
  };
}

/**
 * Resolve the final category for a single transaction item.
 *
 * Replicates the exact logic from analyze-core.ts lines 4625-4707
 * but operates on a single item instead of an array.
 *
 * @param initialGuess     - The raw category guess (e.g., from merchant map).
 * @param description      - The merchant/description text for preference matching.
 * @param transactionType  - "expense" or "income"
 * @param ctx              - Pre-loaded category context
 * @returns The resolved category name ready for storage.
 */
export function resolveCategory(params: {
  initialGuess: string;
  description: string | null;
  transactionType: "expense" | "income";
  ctx: CategoryContext;
}): string {
  const { initialGuess, description, transactionType, ctx } = params;
  const { allowedExpenseSet, allowedIncomeSet, preferences, remaps } = ctx;

  const allowed =
    transactionType === "income" ? allowedIncomeSet : allowedExpenseSet;
  const supportedExpense = ctx.supportedExpenseSet ?? allowedExpenseSet;
  const supportedIncome = ctx.supportedIncomeSet ?? allowedIncomeSet;
  const supported =
    transactionType === "income" ? supportedIncome : supportedExpense;
  const confirmed = matchConfirmedCategoryPreference({
    description,
    transactionType,
    preferences: ctx.confirmedPreferences ?? [],
    allowed: supported,
  });
  if (confirmed) return confirmed;

  // ── Step 1: Apply explicit remap on the initial guess ─────────────────
  const normalizedSource = normalizeStoredUserCategory(initialGuess);
  const afterRemap = applyCategoryRemap({
    categoryName: initialGuess,
    transactionType,
    remaps,
    allowedExpenseCategories: supportedExpense,
    allowedIncomeCategories: supportedIncome,
  });
  const remapMatched = afterRemap !== normalizedSource;

  // ── Step 2: Apply confirmed preferences on the BASE guess ────────────
  const baseItem = {
    type: transactionType,
    description: description ?? undefined,
    category: initialGuess,
  };
  const [preferredItem] = applyPreferencesToItems({
    items: [baseItem],
    preferences,
    allowedExpenseCategories: supportedExpense,
    allowedIncomeCategories: supportedIncome,
  });

  // ── Step 3: Merge — remap wins if it matched, otherwise preference ────
  if (remapMatched) return afterRemap;
  if (preferredItem.category !== initialGuess) return preferredItem.category;

  // Never remap the result: reverse mappings are independent substitutions.
  const finalCategory = coerceCategoryToAllowed(initialGuess, allowed);

  return isAutomaticCategoryInContext(ctx, finalCategory, transactionType)
    ? finalCategory
    : "other";
}

// ── Category resolver adoption (CATEGORY_RESOLVER_MODE) ────────────────────
//
// Analysis and batch saves resolve many transactions per request. Precedence
// stays in ./category-resolver.ts; a session only answers that module's
// lookups from rows read once per request, so the number of database round
// trips does not grow with the number of transactions.

type LookupClient = {
  // deno-lint-ignore no-explicit-any
  from: (table: string) => any;
  // deno-lint-ignore no-explicit-any
  rpc: (...args: any[]) => any;
};
type LookupRow = Record<string, unknown>;
type LookupResult = { data: unknown; error: unknown };
type LookupOp = [method: string, args: unknown[]];

/** Rows read once, and the filters that read already applied. */
interface LookupSource {
  rows: LookupRow[];
  scope: Record<string, unknown>;
}

export interface CategoryResolverSession {
  resolve(params: {
    ctx: CategoryContext;
    /**
     * The space the server verified for this transaction: null is personal.
     * Undefined means it was not verified, so neither learned preferences nor
     * evidence are read for it.
     */
    householdId: string | null | undefined;
    transactionType: "expense" | "income";
    transaction: ResolveTransactionCategoryParams["transaction"];
    hint?: ResolveTransactionCategoryParams["hint"];
    classify?: ResolveTransactionCategoryParams["classify"];
  }): Promise<CategoryResolution>;
  /** Database round trips made for resolver lookups. Counts only. */
  readonly lookups: { rules: number; preferences: number; evidence: number };
  /**
   * Starts loading learned preferences for a Space before any transaction is
   * resolved. Reads only; they are used only once a resolve call verifies
   * that Space for a transaction.
   */
  prefetch?(householdId: string | null): void;
}

const LOOKUP_PAGE_SIZE = 1000;
const LOOKUP_TIMEOUT_MS = 2000;
const EVIDENCE_CONCURRENCY = 6;

/**
 * A session when the resolver is switched on for this user, otherwise null
 * and the caller keeps today's path. Throws when the user's rules cannot be
 * read, as loading the category context does today.
 */
export async function openCategoryResolverSession(params: {
  supabase: LookupClient;
  userId: string | null | undefined;
}): Promise<CategoryResolverSession | null> {
  const { supabase, userId } = params;
  if (!userId || !(await isCategoryResolverEnabledFor({ supabase, userId })))
    return null;
  const lookups = { rules: 1, preferences: 0, evidence: 0 };
  // All columns, so a database without the `held` column still answers.
  const {
    data: ruleRows,
    error: rulesError,
    count: ruleCount,
  } = await supabase
    .from("user_category_remaps")
    .select("*", { count: "exact" })
    .eq("user_id", userId)
    .range(0, LOOKUP_PAGE_SIZE - 1);
  if (rulesError) throw rulesError;
  if (!Array.isArray(ruleRows))
    throw new Error("Failed to load category rules");
  const rules = completeSource(ruleRows, ruleCount, { user_id: userId });
  const replays = new Map<string, Promise<LookupResult>>();
  const preferencesBySpace = new Map<string, Promise<LookupSource | null>>();
  const evidence = new Map<string, Promise<LookupResult>>();
  let evidenceRunning = 0;
  const evidenceWaiting: Array<() => void> = [];

  const countedReplay = (table: string, ops: LookupOp[]) => {
    const key = JSON.stringify([table, ops]);
    let result = replays.get(key);
    if (!result) {
      if (table === "user_category_remaps") lookups.rules += 1;
      if (table === "user_classification_preferences") lookups.preferences += 1;
      result = replay(supabase, table, ops);
      replays.set(key, result);
    }
    return result;
  };

  const loadPreferences = (householdId: string | null) => {
    const key = householdId ?? "";
    let source = preferencesBySpace.get(key);
    if (!source) {
      lookups.preferences += 1;
      source = (async () => {
        try {
          const query = supabase
            .from("user_classification_preferences")
            .select("*", { count: "exact" })
            .eq("user_id", userId);
          const { data, error, count } = await withinBudget(
            (householdId
              ? query.eq("household_id", householdId)
              : query.is("household_id", null)
            ).range(0, LOOKUP_PAGE_SIZE - 1),
            AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
          );
          if (error || !Array.isArray(data)) throw error;
          return completeSource(data, count, {
            user_id: userId,
            household_id: householdId,
          });
        } catch (error) {
          warnLookupDegraded("preferences", error);
          return {
            rows: [],
            scope: { user_id: userId, household_id: householdId },
          };
        }
      })();
      preferencesBySpace.set(key, source);
    }
    return source;
  };

  const matchEvidence = (
    args: unknown,
    signal = AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
  ) => {
    const key = JSON.stringify(args);
    let result = evidence.get(key);
    if (!result) {
      result = (async (): Promise<LookupResult> => {
        // A finished lookup hands its slot to the next one waiting.
        if (evidenceRunning < EVIDENCE_CONCURRENCY) evidenceRunning += 1;
        else await new Promise<void>((start) => evidenceWaiting.push(start));
        try {
          // A lookup still queued when its time is up is not started.
          if (signal.aborted) return LOOKUP_BUDGET_EXCEEDED;
          lookups.evidence += 1;
          return await withinBudget(
            supabase.rpc("match_user_category_choices", args),
            signal,
          );
        } catch (error) {
          return { data: null, error: error ?? { code: "unknown" } };
        } finally {
          const next = evidenceWaiting.shift();
          if (next) next();
          else evidenceRunning -= 1;
        }
      })();
      evidence.set(key, result);
    }
    return result;
  };

  return {
    lookups,
    prefetch: (householdId) => {
      void loadPreferences(householdId || null);
    },
    resolve: ({ ctx, householdId, transactionType, ...rest }) => {
      const verified = householdId !== undefined;
      const space = householdId || null;
      const remembered: LookupSource = {
        rows: (ctx.confirmedPreferences ?? []).filter(
          (row) => row.is_user_confirmed === true,
        ) as unknown as LookupRow[],
        scope: { user_id: userId, is_user_confirmed: true },
      };
      const client: LookupClient = {
        from: (table) => {
          if (table === "user_classification_preferences")
            return lookupBuilder(
              verified ? loadPreferences(space) : "nothing",
              (ops) => countedReplay(table, ops),
            );
          if (table === "user_category_preferences")
            return lookupBuilder(remembered, (ops) =>
              countedReplay(table, ops),
            );
          if (table === "user_category_remaps")
            return lookupBuilder(rules, (ops) => countedReplay(table, ops));
          return supabase.from(table);
        },
        rpc: (name: string, args: unknown, ...more: unknown[]) => {
          if (name !== "match_user_category_choices")
            return supabase.rpc(name, args, ...more);
          let signal: AbortSignal | undefined;
          const call = {
            abortSignal: (value: AbortSignal) => {
              signal = value;
              return call;
            },
            then: (
              resolve: (value: LookupResult) => unknown,
              reject: (reason: unknown) => unknown,
            ) =>
              (verified
                ? matchEvidence(args, signal)
                : Promise.resolve({ data: [], error: null })
              ).then(resolve, reject),
          };
          return call;
        },
      };
      return resolveTransactionCategory({
        ...rest,
        supabase: client,
        userId,
        householdId: space,
        transactionType,
        supported:
          transactionType === "income"
            ? ctx.supportedIncomeSet
            : ctx.supportedExpenseSet,
        automatic:
          transactionType === "income"
            ? ctx.automaticIncomeSet
            : ctx.automaticExpenseSet,
        allowed:
          transactionType === "income"
            ? ctx.allowedIncomeSet
            : ctx.allowedExpenseSet,
      });
    },
  };
}

/**
 * The stored category of a single save whose category a model chose (a bot
 * through the internal service, or an assistant), with the category resolver
 * on. The same tiers and the same validation as a batch row, and no model
 * call: a learned preference in the verified space, a remembered description,
 * one rule for the supplied label, then the label itself when it is a
 * supported built-in of the type (current or previous catalog) or one of the
 * user's own categories, otherwise `other`. An already resolved label skips
 * the tiers only while it is one of those.
 *
 * Throws when the user's categories, remembered descriptions or rules cannot
 * be read, as these saves do today.
 */
export async function resolveModelChosenCategory(params: {
  supabase: LookupClient;
  userId: string;
  /** The space the save was verified for; null is personal. */
  householdId: string | null;
  transactionType: "expense" | "income";
  /** The model's label; null when it could not be sanitised. */
  category: string | null;
  categoryAlreadyResolved?: boolean;
  transaction: ResolveTransactionCategoryParams["transaction"];
}): Promise<{ category: string; origin: string }> {
  const { supabase, userId, transactionType } = params;
  const [customCategories, hiddenCategories] = await Promise.all([
    fetchUserCustomCategories({ supabase, userId }),
    fetchUserHiddenCategories({ supabase, userId }),
  ]);
  const merged = mergeAllowedCategories({
    customCategories,
    hiddenCategories,
  });
  const allowed =
    transactionType === "income"
      ? merged.allowedIncomeSet
      : merged.allowedExpenseSet;
  const automatic =
    transactionType === "income"
      ? merged.automaticIncomeSet
      : merged.automaticExpenseSet;
  // Previous-catalog built-ins and the user's own categories are stored as
  // sent; only an unknown label is resolved like any other.
  const supported =
    transactionType === "income"
      ? merged.supportedIncomeSet
      : merged.supportedExpenseSet;
  const supplied = sanitizeCategoryName(params.category);
  if (params.categoryAlreadyResolved && supplied && supported.has(supplied)) {
    return { category: supplied, origin: "already_resolved" };
  }
  const resolution = await resolveTransactionCategory({
    supabase,
    userId,
    householdId: params.householdId,
    transactionType,
    allowed,
    automatic,
    supported,
    transaction: params.transaction,
    hint: { category: supplied, verified: true },
  });
  return { category: resolution.category, origin: resolution.origin };
}

/**
 * Rows can answer a lookup only when the database confirms they are every
 * matching row, whatever row limit the API applies; otherwise null, and each
 * lookup asks the database itself.
 */
function completeSource(
  rows: LookupRow[],
  count: unknown,
  scope: Record<string, unknown>,
): LookupSource | null {
  return count === rows.length ? { rows, scope } : null;
}

/**
 * A read-only stand-in for one table query. It records the filters and, when
 * every one of them can be answered exactly from `source`, answers from
 * memory; anything else is sent to the database unchanged through `fallback`.
 */
function lookupBuilder(
  /** "nothing" answers every lookup with no rows and never reads. */
  source: LookupSource | Promise<LookupSource | null> | null | "nothing",
  fallback: (ops: LookupOp[]) => Promise<LookupResult>,
) {
  const ops: LookupOp[] = [];
  const run = async (): Promise<LookupResult> => {
    if (source === "nothing") return { data: [], error: null };
    const loaded = await source;
    return (loaded && answerFromRows(ops, loaded)) || (await fallback(ops));
  };
  // deno-lint-ignore no-explicit-any
  const builder: any = new Proxy(
    {},
    {
      get: (_target, method) => {
        if (typeof method !== "string") return undefined;
        if (method === "then")
          return (
            resolve: (value: LookupResult) => unknown,
            reject: (reason: unknown) => unknown,
          ) => run().then(resolve, reject);
        return (...args: unknown[]) => {
          ops.push([method, args]);
          return builder;
        };
      },
    },
  );
  return builder;
}

function answerFromRows(
  ops: LookupOp[],
  source: LookupSource,
): LookupResult | null {
  let rows = source.rows;
  let single = false;
  const scoped = new Set<string>();
  const known = (column: string) => source.rows.every((row) => column in row);
  for (const [method, args] of ops) {
    const column = String(args[0]);
    if (method === "select" || method === "abortSignal") continue;
    if (method === "eq" || (method === "is" && args[1] === null)) {
      if (column in source.scope) {
        if (source.scope[column] !== args[1]) return null;
        scoped.add(column);
      } else {
        if (!known(column)) return null;
        rows = rows.filter((row) => row[column] === args[1]);
      }
    } else if (method === "in" && Array.isArray(args[1])) {
      const values = args[1] as unknown[];
      if (column in source.scope || !known(column)) return null;
      rows = rows.filter((row) => values.includes(row[column]));
    } else if (method === "order") {
      if (!known(column)) return null;
      const descending =
        (args[1] as { ascending?: boolean } | undefined)?.ascending === false;
      rows = [...rows].sort((left, right) => {
        const order =
          left[column] === right[column]
            ? 0
            : String(left[column]) < String(right[column])
              ? -1
              : 1;
        return descending ? -order : order;
      });
    } else if (method === "limit" && typeof args[0] === "number") {
      rows = rows.slice(0, args[0]);
    } else if (method === "maybeSingle") {
      single = true;
    } else {
      return null;
    }
  }
  // A lookup outside what was read (another user or space) is not answered.
  if (scoped.size !== Object.keys(source.scope).length) return null;
  return { data: single ? (rows[0] ?? null) : rows, error: null };
}

async function replay(
  supabase: LookupClient,
  table: string,
  ops: LookupOp[],
): Promise<LookupResult> {
  // deno-lint-ignore no-explicit-any
  let query: any = supabase.from(table);
  for (const [method, args] of ops) query = query[method](...args);
  return await query;
}

const LOOKUP_BUDGET_EXCEEDED: LookupResult = {
  data: null,
  error: { code: "lookup_budget_exceeded" },
};

/**
 * Await a new lookup for no longer than `signal` allows, whether or not the
 * client honors the signal, so a stalled read cannot hold a request open.
 */
// deno-lint-ignore no-explicit-any
async function withinBudget(call: any, signal: AbortSignal): Promise<any> {
  if (signal.aborted) return LOOKUP_BUDGET_EXCEEDED;
  let onAbort = () => {};
  const expired = new Promise<LookupResult>((resolve) => {
    onAbort = () => resolve(LOOKUP_BUDGET_EXCEEDED);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([
      typeof call?.abortSignal === "function" ? call.abortSignal(signal) : call,
      expired,
    ]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

function warnLookupDegraded(lookup: string, error: unknown): void {
  const code = (error as { code?: unknown } | null)?.code;
  console.warn("[category-resolver] lookup degraded", {
    lookup,
    code: typeof code === "string" ? code : "unknown",
  });
}
