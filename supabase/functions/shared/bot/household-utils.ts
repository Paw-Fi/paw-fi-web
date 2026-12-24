import type { CustomSplits, MemberSplit } from "../expenses-helpers.ts";
import { type BotToolError, toolRefusal } from "./tool-errors.ts";

type SupabaseLike = {
  from: (table: string) => any;
};

export type HouseholdMemberLite = {
  user_id: string;
  users?: { full_name?: string | null; email?: string | null } | null;
};

export type BotSpaceMeta = {
  id: string;
  name: string;
  isPortfolio: boolean;
};

export function listBotSpaceIds(
  spaceMap: Map<string, BotSpaceMeta>,
  scope: "all" | "private" | "shared" = "all",
): string[] {
  return Array.from(
    new Set(
      Array.from(spaceMap.values())
        .filter((space) =>
          scope === "all" ||
          (scope === "private" ? space.isPortfolio : !space.isPortfolio)
        )
        .map((space) => space.id)
        .filter((id) => typeof id === "string" && id.length > 0),
    ),
  );
}

export function upsertBotSpaceMetaFromToolResult(
  toolResult: unknown,
  spaceMap: Map<string, BotSpaceMeta>,
): void {
  const result = toolResult as any;
  const space = result?.data;
  if (!result?.success || !space?.id || !space?.name) return;

  const record = {
    id: String(space.id),
    name: String(space.name),
    isPortfolio: space.is_portfolio === true,
  };
  spaceMap.set(record.id, record);
  spaceMap.set(record.name.toLowerCase(), record);
}

export function resolveBotSpaceScope(
  args: Record<string, unknown> | null | undefined,
  spaceMap: Map<string, BotSpaceMeta>,
): { householdId: string | null; spaceMeta?: BotSpaceMeta } {
  let householdId = (args?.space_id ||
    args?.spaceId ||
    args?.household_id ||
    null) as string | null;
  const householdName = (
    args?.space_name ||
    args?.spaceName ||
    args?.household_name ||
    args?.householdName ||
    ""
  )
    .toString()
    .trim()
    .toLowerCase();
  let spaceMeta = householdId ? spaceMap.get(householdId) : undefined;
  if (!spaceMeta && householdName && spaceMap.has(householdName)) {
    spaceMeta = spaceMap.get(householdName);
    householdId = spaceMeta?.id ?? null;
  }
  return { householdId, spaceMeta };
}

export function hasUnknownReadSpace(
  args: Record<string, unknown> | undefined | null,
  spaces: Map<string, BotSpaceMeta>,
): boolean {
  const id = String(
    args?.space_id || args?.spaceId || args?.household_id || "",
  );
  const name = String(
    args?.space_name || args?.spaceName || args?.household_name ||
      args?.householdName || "",
  ).trim().toLowerCase();
  return (!!id && !spaces.has(id)) ||
    (!!name && (!spaces.has(name) || (!!id && spaces.get(name)?.id !== id)));
}

const UNKNOWN_SPACE_MESSAGE =
  "Unknown space. Nothing was saved or changed. Ask the user which of their spaces they mean, or the personal account (space_scope \"personal\", without a space name).";

/**
 * The refusal of a call that names a Space the user does not have. A change
 * given only a kind of Space ("shared_space") does not say which one either.
 * Without this check both would act on the personal account.
 */
export function unknownSpaceRefusal(
  tool: string,
  args: Record<string, any> | undefined | null,
  spaces: Map<string, BotSpaceMeta>,
): BotToolError | null {
  // A new Space has no entry yet.
  if (tool === "create_space") return null;
  const target = tool === "update_transaction" ? args?.updates : args;
  if (hasUnknownReadSpace(target, spaces)) {
    return toolRefusal("SPACE_NOT_FOUND", UNKNOWN_SPACE_MESSAGE);
  }
  const setsDestination = tool === "manage_recurring"
    ? ["add", "update"].includes(
      String(args?.action || "").trim().toLowerCase(),
    )
    : SPACE_DESTINATION_TOOLS.has(tool);
  return setsDestination && (target?.space_scope || target?.scope) &&
      !isExplicitPersonalScope(target) &&
      !resolveBotSpaceScope(target, spaces).householdId
    ? toolRefusal("SPACE_NOT_FOUND", UNKNOWN_SPACE_MESSAGE)
    : null;
}

// Tools that store something in the Space their arguments name.
const SPACE_DESTINATION_TOOLS = new Set([
  "add_transaction",
  "add_transactions_batch",
  "update_transaction",
  "create_wallet",
  "update_wallet",
  "draft_budget",
  "confirm_budget",
  "set_budget",
  "set_pocket",
  "delete_pocket",
]);

function normalizeToolSpaceScope(value: unknown): string {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "_");
}

export function isExplicitPersonalScope(
  args: Record<string, unknown> | null | undefined,
): boolean {
  const scope = normalizeToolSpaceScope(args?.space_scope || args?.scope);
  return scope === "personal" || scope === "personal_account";
}

export function hasExplicitBotSpaceScope(
  args: Record<string, unknown> | null | undefined,
): boolean {
  if (!args) return false;
  return !!(
    args.space_id ||
    args.spaceId ||
    args.household_id ||
    args.space_name ||
    args.spaceName ||
    args.household_name ||
    args.householdName ||
    args.space_scope ||
    args.scope
  );
}

const SCHEMA_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Field names are schema, values are data. A compound field name carrying the
 * legacy database term (household_id, householdName) is shown to the model
 * under the product's term. A key that is not an identifier, or is the bare
 * word itself, may be the user's own label (a category called "Household")
 * and is left exactly as stored.
 */
function modelFieldName(key: string): string {
  const lower = key.toLowerCase();
  if (
    !SCHEMA_IDENTIFIER.test(key) ||
    lower === "household" ||
    lower === "households"
  ) {
    return key;
  }
  return key.replaceAll("household", "space").replaceAll("Household", "Space");
}

/**
 * Prepares a tool result for the model. Values, including every user-defined
 * name, label and description, pass through unchanged: they are data, and the
 * model's instructions (not text replacement) govern the wording of replies.
 */
export function sanitizeBotToolResultForModel(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sanitizeBotToolResultForModel);
  }
  if (value && typeof value === "object") {
    // A classified tool error's diagnostics are for the error report only.
    const isToolError = "error_kind" in (value as Record<string, unknown>);
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([key]) => key !== "_backend_failure_reported")
        .filter(([key]) => !(isToolError && key === "diagnostics"))
        .map(([key, item]) => [
          modelFieldName(key),
          sanitizeBotToolResultForModel(item),
        ]),
    );
  }
  return value;
}

export function shouldApplyPreferredSpaceDefault(
  toolName: string | null | undefined,
  args: Record<string, unknown> | null | undefined = null,
): boolean {
  // A default space is a write destination, not a hidden filter on a read.
  // In particular, applying it to recurring list/history calls makes the
  // saved selection list disagree with a previous cross-space list.
  const recurringAction = String(args?.action || "").trim().toLowerCase();
  if (toolName === "manage_recurring") {
    // Existing recurring records own their space. Injecting a preferred
    // destination into a confirmation/update can override the list context
    // that selected that existing record.
    return recurringAction === "add";
  }
  if (
    [
      "list_expenses",
      "generate_chart_url",
      "financial_insight",
      "get_budget",
      "list_wallets",
    ].includes(toolName || "")
  ) {
    return false;
  }
  return (
    !!toolName &&
    [
      "add_transaction",
      "add_transactions_batch",
      "draft_budget",
      "confirm_budget",
      "set_budget",
      "set_pocket",
      "delete_pocket",
      "list_wallets",
      "create_wallet",
      "update_wallet",
      "create_wallet_transfer",
    ].includes(toolName)
  );
}

export function applyPreferredSpaceDefaultToToolCall(
  call: { name?: string | null; args?: Record<string, unknown> | null },
  preferredSpaceId: string | null | undefined,
): void {
  const args = call.args && typeof call.args === "object" ? call.args : {};
  if (!preferredSpaceId || !shouldApplyPreferredSpaceDefault(call.name, args)) {
    call.args = args;
    return;
  }
  if (hasExplicitBotSpaceScope(args) || isExplicitPersonalScope(args)) {
    call.args = args;
    return;
  }
  call.args = {
    ...args,
    space_id: preferredSpaceId,
    preferred_space_applied: true,
  };
}

// Script-agnostic: keeps letters and digits of every writing system and folds
// case and diacritics, so "María", "maria", "Мария" and "山田" all stay matchable.
export function normalizeNameForMatch(value: string): string {
  return (value || "")
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/@.*/, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(/\s+/g, " ");
}

// The members of a Space with their names, for matching a name the user gave.
// household_members.user_id references auth.users, so public.users cannot be
// embedded from it; the profiles are read separately. Null when either read
// fails.
export async function loadHouseholdMembersWithNames(
  supabase: SupabaseLike,
  householdId: string,
): Promise<HouseholdMemberLite[] | null> {
  const { data: rows, error } = await supabase
    .from("household_members")
    .select("user_id")
    .eq("household_id", householdId);
  if (error) {
    console.error("[bot-household] Failed to load space members", error);
    return null;
  }
  const userIds: string[] = [
    ...new Set<string>(
      (rows || [])
        .map((row: any) => row?.user_id)
        .filter((id: unknown): id is string => typeof id === "string" && !!id),
    ),
  ];
  if (userIds.length === 0) return [];
  const { data: profiles, error: profilesError } = await supabase
    .from("users")
    .select("id, full_name, email")
    .in("id", userIds);
  if (profilesError) {
    console.error("[bot-household] Failed to load member names", profilesError);
    return null;
  }
  const byId = new Map<string, { full_name?: string | null; email?: string | null }>(
    (profiles || []).map((profile: any) => [profile?.id, profile]),
  );
  return userIds.map((user_id) => ({
    user_id,
    users: {
      full_name: byId.get(user_id)?.full_name ?? null,
      email: byId.get(user_id)?.email ?? null,
    },
  }));
}

export function resolveMemberIdByName(
  members: HouseholdMemberLite[],
  query: string,
): string | null {
  const q = normalizeNameForMatch(query);
  if (!q) return null;

  const matches: string[] = [];
  for (const member of members) {
    const name = normalizeNameForMatch(member.users?.full_name || "");
    const email = normalizeNameForMatch(member.users?.email || "");
    if (!member.user_id) continue;
    if (name === q || email === q) matches.push(member.user_id);
    else if (name.includes(q) || email.includes(q)) {
      matches.push(member.user_id);
    }
  }
  const unique = Array.from(new Set(matches));
  if (unique.length !== 1) return null;
  return unique[0];
}

export async function ensureHouseholdMember(
  supabase: SupabaseLike,
  householdId: string,
  userId: string,
): Promise<boolean> {
  const { data, error } = await supabase
    .from("household_members")
    .select("id")
    .eq("household_id", householdId)
    .eq("user_id", userId)
    .maybeSingle();
  if (error) return false;
  return !!data;
}

export const UNKNOWN_PAYER_MESSAGE =
  "No member of this space matches the payer's name. Nothing was changed. Ask the user which member paid.";

/** Whether the call carries a split the user asked for. */
export function hasSplitRequest(
  args: Record<string, unknown> | null | undefined,
): boolean {
  return (Array.isArray(args?.member_splits) &&
    args.member_splits.length > 0) ||
    String(args?.split_type || "").trim().toLowerCase() === "equal";
}

export async function resolveHouseholdSplitConfig(
  supabase: SupabaseLike,
  householdId: string,
  actorUserId: string,
  totalAmount: number,
  args: any,
): Promise<{
  // Set only when the user named a payer: otherwise a new entry is paid by
  // the actor, and an edit keeps its stored payer.
  payerUserId?: string;
  // The user named a payer who matches no member.
  unknownPayer?: boolean;
  customSplits?: CustomSplits;
}> {
  const payerName = (args.payer_name || args.paid_by || "").toString().trim();
  const splitTypeHint = (args.split_type || "").toString().trim().toLowerCase();
  const memberSplitsRaw = Array.isArray(args.member_splits)
    ? args.member_splits
    : [];

  const members = await loadHouseholdMembersWithNames(supabase, householdId);
  if (!members || members.length === 0) return {};

  const memberIds = members
    .map((member: any) => member.user_id as string)
    .filter(Boolean);
  if (memberIds.length === 0) return {};

  const namedPayerId = payerName
    ? resolveMemberIdByName(members as any, payerName)
    : null;
  const payer = !payerName
    ? {}
    : namedPayerId
    ? { payerUserId: namedPayerId }
    : { payerUserId: actorUserId, unknownPayer: true };

  // The "equal" type tells the save functions that the user chose an equal
  // split. Without any split the Space's default applies.
  const equalSplits: CustomSplits = {
    splitType: "equal",
    memberSplits: memberIds.map((userId) => ({ userId })),
  };
  if (splitTypeHint === "equal") {
    return { ...payer, customSplits: equalSplits };
  }
  if (!memberSplitsRaw.length) {
    return payer;
  }

  const inferredType = (() => {
    if (["amount", "percentage", "shares"].includes(splitTypeHint)) {
      return splitTypeHint;
    }
    const hasPct = memberSplitsRaw.some(
      (split: any) => typeof split?.percentage === "number",
    );
    const hasShares = memberSplitsRaw.some(
      (split: any) => typeof split?.shares === "number",
    );
    return hasPct ? "percentage" : hasShares ? "shares" : "amount";
  })();

  const byId = new Map<string, any>();
  for (const split of memberSplitsRaw) {
    const memberName = (
      split?.member_name ||
      split?.member ||
      split?.name ||
      ""
    )
      .toString()
      .trim();
    if (!memberName) continue;
    const memberId = resolveMemberIdByName(members as any, memberName);
    if (!memberId) continue;
    byId.set(memberId, split);
  }
  const valueKey = inferredType as "amount" | "percentage" | "shares";
  // No member was given a value: the values below would all be filled in, and
  // must not replace the Space's default.
  if (
    ![...byId.values()].some((split) => typeof split?.[valueKey] === "number")
  ) {
    return payer;
  }

  const total = Number.isFinite(totalAmount) ? Math.max(0, totalAmount) : 0;
  const fullSplits: MemberSplit[] = [];

  if (inferredType === "amount") {
    let specifiedSum = 0;
    const missing: string[] = [];
    for (const id of memberIds) {
      const split = byId.get(id);
      const amount = typeof split?.amount === "number"
        ? Math.max(0, split.amount)
        : null;
      if (amount == null) missing.push(id);
      else specifiedSum += amount;
    }
    const remaining = Math.max(0, total - specifiedSum);
    const perMissing = missing.length ? remaining / missing.length : 0;
    for (const id of memberIds) {
      const split = byId.get(id);
      const amount = typeof split?.amount === "number"
        ? Math.max(0, split.amount)
        : perMissing;
      fullSplits.push({ userId: id, amount });
    }
    const sum = fullSplits.reduce((acc, split) => acc + (split.amount || 0), 0);
    const diff = total - sum;
    if (fullSplits.length && Math.abs(diff) > 1e-6) {
      fullSplits[fullSplits.length - 1].amount = Math.max(
        0,
        (fullSplits[fullSplits.length - 1].amount || 0) + diff,
      );
    }
  } else if (inferredType === "percentage") {
    let specifiedSum = 0;
    const missing: string[] = [];
    for (const id of memberIds) {
      const split = byId.get(id);
      const percentage = typeof split?.percentage === "number"
        ? Math.max(0, Math.min(100, split.percentage))
        : null;
      if (percentage == null) missing.push(id);
      else specifiedSum += percentage;
    }
    const remaining = Math.max(0, 100 - specifiedSum);
    const perMissing = missing.length ? remaining / missing.length : 0;
    for (const id of memberIds) {
      const split = byId.get(id);
      const percentage = typeof split?.percentage === "number"
        ? Math.max(0, Math.min(100, split.percentage))
        : perMissing;
      fullSplits.push({ userId: id, percentage });
    }
    const sum = fullSplits.reduce(
      (acc, split) => acc + (split.percentage || 0),
      0,
    );
    const diff = 100 - sum;
    if (fullSplits.length && Math.abs(diff) > 1e-6) {
      fullSplits[fullSplits.length - 1].percentage = Math.max(
        0,
        (fullSplits[fullSplits.length - 1].percentage || 0) + diff,
      );
    }
  } else if (inferredType === "shares") {
    for (const id of memberIds) {
      const split = byId.get(id);
      const shares = typeof split?.shares === "number"
        ? Math.max(1, Math.trunc(split.shares))
        : 1;
      fullSplits.push({ userId: id, shares });
    }
  }

  const firstValue = fullSplits[0]?.[valueKey] ?? 0;
  if (
    fullSplits.length > 1 &&
    firstValue > 0 &&
    fullSplits.every((split) =>
      Math.abs((split[valueKey] ?? 0) - firstValue) < 1e-6
    )
  ) {
    return { ...payer, customSplits: equalSplits };
  }

  return {
    ...payer,
    customSplits: { splitType: valueKey, memberSplits: fullSplits },
  };
}
