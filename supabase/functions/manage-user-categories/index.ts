import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.7";
import { corsHeaders, withCors } from "../shared/cors.ts";
import { authenticateUser } from "../shared/auth.ts";
import {
  isPlaceholderDescription,
  normalizeCategoryMatchKey,
  sanitizeCategoryName,
} from "../shared/category-colors.ts";
import {
  fetchConfirmedCategoryPreferences,
  fetchUserCustomCategories,
  fetchUserHiddenCategories,
  mergeAllowedCategories,
} from "../shared/user-categories.ts";
import { reportEdgeFunctionError } from "../shared/edge-error-alert.ts";

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function normalizeCategoryName(value: unknown): string {
  return String(value ?? "")
    .trim()
    .toLowerCase();
}

function isValidCategoryName(name: string): boolean {
  if (!name || name.length > 96) return false;
  if (name.includes("`")) return false;
  if (/[\x00-\x1F\x7F]/.test(name)) return false;
  return true;
}

function isValidTransactionType(type: string): boolean {
  return type === "expense" || type === "income";
}

const PREFERENCE_COLUMNS =
  "id,household_id,transaction_type,anchor_kind,anchor_key,label,category_name,updated_at";

function isUuid(value: unknown): value is string {
  if (typeof value !== "string" || value.length !== 36) return false;
  return Array.from(value).every((char, index) =>
    [8, 13, 18, 23].includes(index)
      ? char === "-"
      : "0123456789abcdefABCDEF".includes(char),
  );
}

/** A category name exactly as stored, or null when it is not a usable name. */
function categoryInput(value: unknown): string | null {
  return typeof value === "string" ? sanitizeCategoryName(value) : null;
}

/** An error that names the step and the database code, never row content. */
function stepFailure(step: string, error: { code?: string } | null): Error {
  return new Error(`${step} failed (${error?.code ?? "unknown"})`);
}

/**
 * True when the learning functions are not installed yet, because this
 * function was deployed before migration 20261209130000 or that migration was
 * rolled back. There is then no learning data to rename or delete, so the
 * user's category change must still complete rather than half-apply.
 */
function isMissingLearningFunction(error: { code?: string } | null): boolean {
  return error?.code === "PGRST202" || error?.code === "42883";
}

function preferenceResponse(row: any) {
  return {
    id: row.id,
    householdId: row.household_id ?? null,
    transactionType: row.transaction_type,
    anchorKind: row.anchor_kind,
    anchorKey: row.anchor_key,
    label: row.label,
    category: row.category_name,
    updatedAt: row.updated_at,
  };
}

async function isHouseholdMember(
  supabase: any,
  userId: string,
  householdId: unknown,
): Promise<boolean> {
  if (!isUuid(householdId)) return false;
  const { data, error } = await supabase
    .from("household_members")
    .select("user_id")
    .eq("household_id", householdId)
    .eq("user_id", userId)
    .maybeSingle();
  if (error) throw stepFailure("membership check", error);
  return Boolean(data);
}

/** The categories the user can currently pick for a transaction type. */
async function fetchAllowedCategories(
  supabase: any,
  userId: string,
  transactionType: string,
): Promise<Set<string>> {
  const [customCategories, hiddenCategories] = await Promise.all([
    fetchUserCustomCategories({ supabase, userId }),
    fetchUserHiddenCategories({ supabase, userId }),
  ]);
  const allowed = mergeAllowedCategories({
    customCategories,
    hiddenCategories,
    includeLegacyCategories: true,
  });
  return transactionType === "income"
    ? allowed.allowedIncomeSet
    : allowed.allowedExpenseSet;
}

/**
 * Why a rule may not be active, or null when it may. The same checks as the
 * category remap mode of update-expense.
 */
async function findRuleProblem(
  supabase: any,
  userId: string,
  transactionType: string,
  fromCategory: string,
  toCategory: string,
): Promise<string | null> {
  if (toCategory === "other") return "Cannot remap to 'other'";
  if (fromCategory === toCategory) return "Rule categories must be different";
  const { data, error } = await supabase
    .from("user_hidden_transaction_categories")
    .select("id")
    .eq("user_id", userId)
    .eq("category_name", toCategory)
    .eq("transaction_type", transactionType)
    .limit(1)
    .maybeSingle();
  if (error) throw stepFailure("hidden category check", error);
  return data ? "Cannot remap to a hidden category" : null;
}

// A rename or delete relabels history, so recurring templates and the terms
// their already-due slots keep follow the new name (no new term boundary).
// Without migration 20261217141000 the guard records no category boundary, so
// the bulk relabel below is already complete.
async function relabelRecurringCategory(
  supabase: any,
  userId: string,
  oldName: string,
  newName: string,
  transactionType: string,
) {
  if (oldName === newName) return;
  const { error } = await supabase.rpc("relabel_recurring_category_v1", {
    p_user_id: userId,
    p_old_category: oldName,
    p_new_category: newName,
    p_transaction_type: transactionType,
  });
  if (error && !isMissingLearningFunction(error)) {
    throw stepFailure("recurring relabel", error);
  }
}

// One database statement pair re-points the user's links in every saved
// Pocket month; listing envelope ids in a request URL fails for long histories.
async function remapEnvelopeCategoryLinks(
  supabase: any,
  userId: string,
  oldCategory: string,
  newCategory: string,
): Promise<void> {
  const { error } = await supabase.rpc("remap_envelope_category_links_v1", {
    p_user_id: userId,
    p_old_category: oldCategory,
    p_new_category: newCategory,
  });
  if (error) throw stepFailure("pocket category relink", error);
}

Deno.serve(withCors(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }
  if (req.method !== "POST") {
    return json({ success: false, error: "Method not allowed" }, 405);
  }

  const SUPABASE_URL = Deno.env.get("SUPABASE_URL");
  const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
    return json({ success: false, error: "Server not configured" }, 500);
  }

  const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
      detectSessionInUrl: false,
    },
    // The trigger hold_legacy_category_rule recognises this exact name as a
    // server write. Rules written under any other name are stored held.
    global: { headers: { "X-Client-Info": "moneko-manage-user-categories" } },
  });

  const auth = await authenticateUser(req, supabase);
  if (!auth.success || !auth.userId) {
    return json(
      { success: false, error: auth.error ?? "Unauthorized" },
      auth.statusCode ?? 401,
    );
  }
  const userId = auth.userId;

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return json({ success: false, error: "Invalid JSON" }, 400);
  }

  const action = String(body.action ?? "")
    .trim()
    .toLowerCase();
  // Set once a rename or delete has changed rows: a later failure leaves the
  // change half-applied until the user retries it (every step is repeatable).
  let hasWrittenRows = false;

  try {
    if (action === "rename") {
      const oldName = normalizeCategoryName(body.oldName);
      const oldType = normalizeCategoryName(body.oldTransactionType);
      const newName = normalizeCategoryName(body.newName);
      const newType = normalizeCategoryName(body.newTransactionType);

      if (!isValidCategoryName(oldName) || !isValidCategoryName(newName)) {
        return json({ success: false, error: "Invalid category name" }, 400);
      }
      if (
        !isValidTransactionType(oldType) ||
        !isValidTransactionType(newType)
      ) {
        return json({ success: false, error: "Invalid transaction type" }, 400);
      }

      const { data: oldRow, error: oldRowError } = await supabase
        .from("user_transaction_categories")
        .select("color_argb,icon_key")
        .eq("user_id", userId)
        .eq("name", oldName)
        .eq("transaction_type", oldType)
        .maybeSingle();
      if (oldRowError) throw oldRowError;
      if (!oldRow) {
        return json(
          { success: false, error: "Source category not found" },
          404,
        );
      }

      const { error: upsertError } = await supabase
        .from("user_transaction_categories")
        .upsert(
          {
            user_id: userId,
            name: newName,
            transaction_type: newType,
            color_argb: oldRow.color_argb,
            icon_key: oldRow.icon_key ?? "tag",
          },
          { onConflict: "user_id,name,transaction_type" },
        );
      if (upsertError) throw upsertError;
      hasWrittenRows = true;

      await relabelRecurringCategory(supabase, userId, oldName, newName, oldType);
      if (oldType === "income") {
        const { error } = await supabase
          .from("expenses")
          .update({ category: newName })
          .eq("user_id", userId)
          .eq("category", oldName)
          .eq("type", "income")
          .is("deleted_at", null);
        if (error) throw error;
      } else {
        const { error: expenseError } = await supabase
          .from("expenses")
          .update({ category: newName })
          .eq("user_id", userId)
          .eq("category", oldName)
          .eq("type", "expense")
          .is("deleted_at", null);
        if (expenseError) throw expenseError;

        const { error: nullTypeError } = await supabase
          .from("expenses")
          .update({ category: newName })
          .eq("user_id", userId)
          .eq("category", oldName)
          .is("type", null)
          .is("deleted_at", null);
        if (nullTypeError) throw nullTypeError;
      }

      if (oldName !== newName) {
        const { error: learningError } = await supabase.rpc(
          "rename_user_category_learning",
          {
            p_user_id: userId,
            p_transaction_type: oldType,
            p_old: oldName,
            p_new: newName,
          },
        );
        if (learningError && !isMissingLearningFunction(learningError))
          throw stepFailure("learning rename", learningError);
      }

      // Every step below is checked: a rename that reports success must not
      // leave remembered descriptions, rules or the hidden flag on the old name.
      const { error: rememberedError } = await supabase
        .from("user_category_preferences")
        .update({ category_name: newName })
        .eq("user_id", userId)
        .eq("transaction_type", oldType)
        .eq("category_name", oldName);
      if (rememberedError) {
        throw stepFailure("remembered description rename", rememberedError);
      }

      const { error: ruleTargetError } = await supabase
        .from("user_category_remaps")
        .update({ to_category_name: newName })
        .eq("user_id", userId)
        .eq("transaction_type", oldType)
        .eq("to_category_name", oldName);
      if (ruleTargetError) throw stepFailure("rule rename", ruleTargetError);

      const { error: ruleSourceError } = await supabase
        .from("user_category_remaps")
        .update({ from_category_name: newName })
        .eq("user_id", userId)
        .eq("transaction_type", oldType)
        .eq("from_category_name", oldName);
      if (ruleSourceError) throw stepFailure("rule rename", ruleSourceError);

      const { error: hiddenError } = await supabase
        .from("user_hidden_transaction_categories")
        .update({ category_name: newName, transaction_type: newType })
        .eq("user_id", userId)
        .eq("category_name", oldName)
        .eq("transaction_type", oldType);
      if (hiddenError) throw stepFailure("hidden category rename", hiddenError);

      if (oldType === "expense" && oldName !== newName) {
        await remapEnvelopeCategoryLinks(supabase, userId, oldName, newName);
      }

      if (oldName !== newName || oldType !== newType) {
        const { error: oldRowDeleteError } = await supabase
          .from("user_transaction_categories")
          .delete()
          .eq("user_id", userId)
          .eq("name", oldName)
          .eq("transaction_type", oldType);
        if (oldRowDeleteError) {
          throw stepFailure("source category delete", oldRowDeleteError);
        }
      }

      return json({ success: true });
    }

    if (action === "style") {
      const name = normalizeCategoryName(body.name);
      const type = normalizeCategoryName(body.transactionType);
      const iconKey = String(body.iconKey ?? "").trim();
      const colorArgb = Number(body.colorArgb ?? Number.NaN);
      if (
        !isValidCategoryName(name) ||
        !isValidTransactionType(type) ||
        !iconKey
      ) {
        return json({ success: false, error: "Invalid input" }, 400);
      }
      const { error } = await supabase
        .from("user_transaction_categories")
        .update({
          color_argb: colorArgb,
          icon_key: iconKey,
          updated_at: new Date().toISOString(),
        })
        .eq("user_id", userId)
        .eq("name", name)
        .eq("transaction_type", type);
      if (error) throw error;
      return json({ success: true });
    }

    if (action === "hide") {
      const name = normalizeCategoryName(body.name);
      const type = normalizeCategoryName(body.transactionType);
      const hidden = body.hidden === true;
      if (
        !isValidCategoryName(name) ||
        !isValidTransactionType(type) ||
        name === "other" ||
        name === "uncategorized"
      ) {
        return json({ success: false, error: "Invalid input" }, 400);
      }
      if (hidden) {
        const { error } = await supabase
          .from("user_hidden_transaction_categories")
          .upsert(
            { user_id: userId, category_name: name, transaction_type: type },
            { onConflict: "user_id,category_name,transaction_type" },
          );
        if (error) throw error;
      } else {
        const { error } = await supabase
          .from("user_hidden_transaction_categories")
          .delete()
          .eq("user_id", userId)
          .eq("category_name", name)
          .eq("transaction_type", type);
        if (error) throw error;
      }
      return json({ success: true });
    }

    if (action === "delete") {
      const name = normalizeCategoryName(body.name);
      const type = normalizeCategoryName(body.transactionType);
      const fallback =
        normalizeCategoryName(body.fallbackCategory ?? "other") || "other";
      if (
        !isValidCategoryName(name) ||
        !isValidTransactionType(type) ||
        name === "other"
      ) {
        return json({ success: false, error: "Invalid input" }, 400);
      }

      await relabelRecurringCategory(supabase, userId, name, fallback, type);
      hasWrittenRows = true;
      // A failed relabel must fail the delete: the category row is removed
      // below, and transactions still holding the name would be left behind.
      if (type === "income") {
        const { error: incomeError } = await supabase
          .from("expenses")
          .update({ category: fallback })
          .eq("user_id", userId)
          .eq("category", name)
          .eq("type", "income")
          .is("deleted_at", null);
        if (incomeError) throw stepFailure("transaction relabel", incomeError);
      } else {
        const { error: expenseError } = await supabase
          .from("expenses")
          .update({ category: fallback })
          .eq("user_id", userId)
          .eq("category", name)
          .eq("type", "expense")
          .is("deleted_at", null);
        if (expenseError) throw stepFailure("transaction relabel", expenseError);
        const { error: nullTypeError } = await supabase
          .from("expenses")
          .update({ category: fallback })
          .eq("user_id", userId)
          .eq("category", name)
          .is("type", null)
          .is("deleted_at", null);
        if (nullTypeError) {
          throw stepFailure("transaction relabel", nullTypeError);
        }
      }

      // What the user taught for this category goes with it. It is never
      // pointed at the fallback, which the user did not choose for it.
      const { error: rememberedError } = await supabase
        .from("user_category_preferences")
        .delete()
        .eq("user_id", userId)
        .eq("transaction_type", type)
        .eq("category_name", name);
      if (rememberedError) {
        throw stepFailure("remembered description delete", rememberedError);
      }

      const { error: learningError } = await supabase.rpc(
        "delete_user_category_learning",
        { p_user_id: userId, p_transaction_type: type, p_name: name },
      );
      if (learningError && !isMissingLearningFunction(learningError))
        throw stepFailure("learning delete", learningError);

      // A rule that pointed at the deleted category is removed. Repointing it
      // to the fallback would silently send a whole category to "other".
      const { error: ruleTargetError } = await supabase
        .from("user_category_remaps")
        .delete()
        .eq("user_id", userId)
        .eq("transaction_type", type)
        .eq("to_category_name", name);
      if (ruleTargetError) throw stepFailure("rule delete", ruleTargetError);

      const { error: ruleSourceError } = await supabase
        .from("user_category_remaps")
        .delete()
        .eq("user_id", userId)
        .eq("transaction_type", type)
        .eq("from_category_name", name);
      if (ruleSourceError) throw stepFailure("rule delete", ruleSourceError);

      const { error: hiddenError } = await supabase
        .from("user_hidden_transaction_categories")
        .delete()
        .eq("user_id", userId)
        .eq("category_name", name)
        .eq("transaction_type", type);
      if (hiddenError) throw stepFailure("hidden category delete", hiddenError);

      const { error: categoryDeleteError } = await supabase
        .from("user_transaction_categories")
        .delete()
        .eq("user_id", userId)
        .eq("name", name)
        .eq("transaction_type", type);
      if (categoryDeleteError) {
        throw stepFailure("category delete", categoryDeleteError);
      }

      if (type === "expense") {
        await remapEnvelopeCategoryLinks(supabase, userId, name, fallback);
      }

      return json({ success: true });
    }

    if (action === "upsert") {
      const name = normalizeCategoryName(body.name);
      const type = normalizeCategoryName(body.transactionType);
      const iconKey = String(body.iconKey ?? "tag").trim() || "tag";
      const colorArgb = Number(body.colorArgb ?? Number.NaN);
      if (
        !isValidCategoryName(name) ||
        !isValidTransactionType(type) ||
        name === "other"
      ) {
        return json({ success: false, error: "Invalid input" }, 400);
      }

      const { error } = await supabase
        .from("user_transaction_categories")
        .upsert(
          {
            user_id: userId,
            name,
            transaction_type: type,
            color_argb: Number.isFinite(colorArgb) ? colorArgb : null,
            icon_key: iconKey,
          },
          { onConflict: "user_id,name,transaction_type" },
        );
      if (error) throw error;
      return json({ success: true });
    }

    if (action === "set_preference") {
      const expenseId = body.expenseId;
      const category = categoryInput(body.category);
      if (!isUuid(expenseId) || !category) {
        return json({ success: false, error: "Invalid input" }, 400);
      }

      const { data: expense, error: expenseError } = await supabase
        .from("expenses")
        .select("user_id,household_id,type,merchant,raw_text")
        .eq("id", expenseId)
        .is("deleted_at", null)
        .maybeSingle();
      if (expenseError) throw stepFailure("transaction read", expenseError);
      // A transaction the user may not act on is answered like a missing one.
      if (
        !expense ||
        (expense.user_id !== userId &&
          !(await isHouseholdMember(supabase, userId, expense.household_id)))
      ) {
        return json({ success: true, preference: null });
      }

      const type =
        String(expense.type ?? "expense").toLowerCase() === "income"
          ? "income"
          : "expense";
      const allowed = await fetchAllowedCategories(supabase, userId, type);
      if (!allowed.has(category)) {
        return json({ success: false, error: "Invalid category" }, 400);
      }

      // Space, type and anchor text are read again from the row by the
      // database, which also checks the row still holds this category.
      const { data, error } = await supabase.rpc(
        "set_user_classification_preference",
        {
          p_user_id: userId,
          p_expense_id: expenseId,
          p_category: category,
          p_merchant_key: normalizeCategoryMatchKey(expense.merchant),
          // A system placeholder cannot anchor a preference.
          p_description_key: isPlaceholderDescription(expense.raw_text)
            ? null
            : normalizeCategoryMatchKey(expense.raw_text),
        },
      );
      if (error) throw stepFailure("preference save", error);
      const saved = Array.isArray(data) ? data[0] : data;
      return json({
        success: true,
        preference: saved?.id ? preferenceResponse(saved) : null,
      });
    }

    if (action === "list_preferences") {
      const householdId = body.householdId ?? null;
      if (householdId !== null && !isUuid(householdId)) {
        return json({ success: false, error: "Invalid input" }, 400);
      }
      if (
        householdId !== null &&
        !(await isHouseholdMember(supabase, userId, householdId))
      ) {
        return json({ success: false, error: "Space is unavailable" }, 403);
      }

      const scoped = supabase
        .from("user_classification_preferences")
        .select(PREFERENCE_COLUMNS)
        .eq("user_id", userId);
      const { data, error } = await (
        householdId === null
          ? scoped.is("household_id", null)
          : scoped.eq("household_id", householdId)
      )
        .order("updated_at", { ascending: false })
        .order("id")
        .limit(1000);
      if (error) throw stepFailure("preference list", error);

      // The shared reader throws the raw database error, which can carry
      // database text; report its code only, like every other step here.
      const remembered = await fetchConfirmedCategoryPreferences({
        supabase,
        userId,
      }).catch((readError: { code?: string } | null) => {
        throw stepFailure("remembered description list", readError);
      });
      return json({
        success: true,
        preferences: (data ?? []).map(preferenceResponse),
        rememberedDescriptions: remembered.map((row) => ({
          transactionType: row.transaction_type,
          matchKey: row.match_key,
          category: row.category_name,
        })),
      });
    }

    if (action === "update_preference") {
      const preferenceId = body.preferenceId;
      const category = categoryInput(body.category);
      if (!isUuid(preferenceId) || !category) {
        return json({ success: false, error: "Invalid input" }, 400);
      }

      const { data: existing, error: existingError } = await supabase
        .from("user_classification_preferences")
        .select("transaction_type")
        .eq("id", preferenceId)
        .eq("user_id", userId)
        .maybeSingle();
      if (existingError) throw stepFailure("preference read", existingError);
      if (!existing) {
        return json({ success: false, error: "Preference not found" }, 404);
      }

      const allowed = await fetchAllowedCategories(
        supabase,
        userId,
        existing.transaction_type,
      );
      if (!allowed.has(category)) {
        return json({ success: false, error: "Invalid category" }, 400);
      }

      const { data: updated, error } = await supabase
        .from("user_classification_preferences")
        .update({
          category_name: category,
          updated_at: new Date().toISOString(),
        })
        .eq("id", preferenceId)
        .eq("user_id", userId)
        .select(PREFERENCE_COLUMNS)
        .maybeSingle();
      if (error) throw stepFailure("preference update", error);
      if (!updated) {
        return json({ success: false, error: "Preference not found" }, 404);
      }
      return json({ success: true, preference: preferenceResponse(updated) });
    }

    if (action === "delete_preference") {
      const preferenceId = body.preferenceId;
      if (!isUuid(preferenceId)) {
        return json({ success: false, error: "Invalid input" }, 400);
      }
      const { error } = await supabase
        .from("user_classification_preferences")
        .delete()
        .eq("id", preferenceId)
        .eq("user_id", userId);
      if (error) throw stepFailure("preference delete", error);
      return json({ success: true });
    }

    if (action === "delete_remembered_description") {
      const type = normalizeCategoryName(body.transactionType);
      const matchKey = body.matchKey;
      if (
        !isValidTransactionType(type) ||
        typeof matchKey !== "string" ||
        matchKey.length === 0 ||
        Array.from(matchKey).length > 80
      ) {
        return json({ success: false, error: "Invalid input" }, 400);
      }
      // The key is matched exactly as listed: older rows were written by
      // earlier versions of the key normaliser.
      const { error } = await supabase
        .from("user_category_preferences")
        .delete()
        .eq("user_id", userId)
        .eq("transaction_type", type)
        .eq("match_key", matchKey)
        .eq("is_user_confirmed", true);
      if (error) throw stepFailure("remembered description delete", error);
      return json({ success: true });
    }

    if (action === "save_rule") {
      const type = normalizeCategoryName(body.transactionType);
      const fromCategory = categoryInput(body.fromCategory);
      const toCategory = categoryInput(body.toCategory);
      if (!isValidTransactionType(type) || !fromCategory || !toCategory) {
        return json({ success: false, error: "Invalid input" }, 400);
      }
      const problem = await findRuleProblem(
        supabase,
        userId,
        type,
        fromCategory,
        toCategory,
      );
      if (problem) return json({ success: false, error: problem }, 400);

      const now = new Date().toISOString();
      const { error } = await supabase.from("user_category_remaps").upsert(
        {
          user_id: userId,
          transaction_type: type,
          from_category_name: fromCategory,
          to_category_name: toCategory,
          held: false,
          last_used_at: now,
          updated_at: now,
        },
        { onConflict: "user_id,transaction_type,from_category_name" },
      );
      if (error) throw stepFailure("rule save", error);
      return json({
        success: true,
        rule: { transactionType: type, fromCategory, toCategory, held: false },
      });
    }

    if (action === "delete_rule") {
      const type = normalizeCategoryName(body.transactionType);
      // Matched as stored, so a rule written by any app version can be removed.
      const fromCategory = normalizeCategoryName(body.fromCategory);
      if (!isValidTransactionType(type) || !isValidCategoryName(fromCategory)) {
        return json({ success: false, error: "Invalid input" }, 400);
      }
      const { error } = await supabase
        .from("user_category_remaps")
        .delete()
        .eq("user_id", userId)
        .eq("transaction_type", type)
        .eq("from_category_name", fromCategory);
      if (error) throw stepFailure("rule delete", error);
      return json({ success: true });
    }

    if (action === "activate_rule") {
      const type = normalizeCategoryName(body.transactionType);
      const fromCategory = normalizeCategoryName(body.fromCategory);
      if (!isValidTransactionType(type) || !isValidCategoryName(fromCategory)) {
        return json({ success: false, error: "Invalid input" }, 400);
      }

      const { data: rule, error: ruleError } = await supabase
        .from("user_category_remaps")
        .select("to_category_name")
        .eq("user_id", userId)
        .eq("transaction_type", type)
        .eq("from_category_name", fromCategory)
        .maybeSingle();
      if (ruleError) throw stepFailure("rule read", ruleError);
      if (!rule) return json({ success: false, error: "Rule not found" }, 404);

      // A held rule was never checked when it was written. Check it now.
      const toCategory = categoryInput(rule.to_category_name);
      if (!toCategory) {
        return json({ success: false, error: "Invalid rule" }, 400);
      }
      const problem = await findRuleProblem(
        supabase,
        userId,
        type,
        fromCategory,
        toCategory,
      );
      if (problem) return json({ success: false, error: problem }, 400);

      const { error } = await supabase
        .from("user_category_remaps")
        .update({ held: false, updated_at: new Date().toISOString() })
        .eq("user_id", userId)
        .eq("transaction_type", type)
        .eq("from_category_name", fromCategory);
      if (error) throw stepFailure("rule activate", error);
      return json({
        success: true,
        rule: { transactionType: type, fromCategory, toCategory, held: false },
      });
    }

    return json({ success: false, error: "Unsupported action" }, 400);
  } catch (error) {
    console.error("[manage-user-categories] error", error);
    await reportEdgeFunctionError({
      functionName: "manage-user-categories",
      // Database errors can carry category names; report the code only.
      error: error instanceof Error
        ? error
        : stepFailure(action || "request", error as { code?: string } | null),
      code: hasWrittenRows ? "CATEGORY_CHANGE_PARTIAL" : "CATEGORY_ACTION_FAILED",
      phase: action || "unknown",
      retryable: true,
      // Part of the change is stored and a retry completes it (the old row is
      // deleted last): an error to investigate, not a critical page.
      ...(hasWrittenRows
        ? {
          persistence: "unknown" as const,
          context: { partialChange: true, retryCompletes: true },
        }
        : {}),
      userId,
    });
    return json({ success: false, error: String(error) }, 500);
  }
}));
