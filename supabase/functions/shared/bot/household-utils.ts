import type { CustomSplits } from "../expenses-helpers.ts";
import { type BotToolError, toolFailure, toolRefusal } from "./tool-errors.ts";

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

  const exact: string[] = [];
  const matches: string[] = [];
  for (const member of members) {
    const name = normalizeNameForMatch(member.users?.full_name || "");
    const email = normalizeNameForMatch(member.users?.email || "");
    if (!member.user_id) continue;
    if (name === q || email === q) exact.push(member.user_id);
    else if (name.includes(q) || email.includes(q)) {
      matches.push(member.user_id);
    }
  }
  // "Ana" is Ana, also when there is a Mariana.
  const unique = Array.from(new Set(exact.length ? exact : matches));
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

/** The user themselves, where a tool names a member (tool-definitions.ts). */
const USER_THEMSELVES = "me";

/** Whether the call carries a split the user asked for. */
export function hasSplitRequest(
  args: Record<string, unknown> | null | undefined,
): boolean {
  return (Array.isArray(args?.member_splits) &&
    args.member_splits.length > 0) ||
    String(args?.split_type || "").trim().toLowerCase() === "equal";
}

/**
 * Who paid and how the amount is split, by member id, as the save functions
 * take it. What the user said is kept or refused, never replaced: the payer
 * is who the others owe, and a member left out of a split would owe nothing.
 */
export async function resolveHouseholdSplitConfig(
  supabase: SupabaseLike,
  householdId: string,
  actorUserId: string,
  totalAmount: number,
  args: any,
): Promise<
  | {
    // Set only when the user named a payer: otherwise a new entry is paid by
    // the actor, and an edit keeps its stored payer.
    payerUserId?: string;
    customSplits?: CustomSplits;
  }
  | BotToolError
> {
  const payerName = (args.payer_name || args.paid_by || "").toString().trim();
  const splitTypeHint = (args.split_type || "").toString().trim().toLowerCase();
  const memberSplitsRaw = Array.isArray(args.member_splits)
    ? args.member_splits
    : [];
  if (!payerName && !hasSplitRequest(args)) return {};

  const members = await loadHouseholdMembersWithNames(supabase, householdId);
  if (!members?.length) {
    return toolFailure(
      "SPACE_MEMBERS_UNAVAILABLE",
      "Could not load the space members, so nothing was saved.",
    );
  }
  const memberIds = members.map((member) => member.user_id);
  const memberNames = members
    .map((member) => member.users?.full_name || member.users?.email || "")
    .filter(Boolean)
    .join(", ");
  const memberIdOf = (name: string) =>
    normalizeNameForMatch(name) === USER_THEMSELVES
      ? actorUserId
      : resolveMemberIdByName(members, name);
  const unknownMember = (name: string) =>
    toolRefusal(
      "MEMBER_NOT_FOUND",
      `"${name}" is not the name of exactly one member of this space, so nothing was saved. Members: ${memberNames}. Call again only if one of them is the same name in another spelling or script, or with "me" if the user means themselves. Otherwise ask the user whom they mean.`,
    );
  const splitRefusal = (reason: string) =>
    toolRefusal("SPLIT_RULE", `${reason} Nothing was saved.`);

  let payer: { payerUserId?: string } = {};
  if (payerName) {
    const payerUserId = memberIdOf(payerName);
    if (!payerUserId) return unknownMember(payerName);
    payer = { payerUserId };
  }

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
    const memberId = memberIdOf(memberName);
    if (!memberId) return unknownMember(memberName);
    if (byId.has(memberId)) {
      return splitRefusal(`"${memberName}" is listed more than once.`);
    }
    byId.set(memberId, split);
  }

  const valueKey = ((): "amount" | "percentage" | "shares" => {
    if (["amount", "percentage", "shares"].includes(splitTypeHint)) {
      return splitTypeHint as "amount" | "percentage" | "shares";
    }
    const has = (key: string) =>
      memberSplitsRaw.some((split: any) => typeof split?.[key] === "number");
    return has("percentage")
      ? "percentage"
      : has("shares")
      ? "shares"
      : "amount";
  })();
  const values = new Map<string, number>();
  for (const [memberId, split] of byId) {
    const value = split?.[valueKey];
    if (typeof value !== "number") continue;
    if (!Number.isFinite(value) || value < 0) {
      return splitRefusal(`A member's ${valueKey} must be 0 or more.`);
    }
    values.set(memberId, value);
  }

  // The "equal" type tells the save functions that the user chose an equal
  // split. Without any split the Space's default applies. Both cover every
  // member, and between two people a split is always between both.
  const equalSplits: CustomSplits = {
    splitType: "equal",
    memberSplits: memberIds.map((userId) => ({ userId })),
  };
  if (splitTypeHint === "equal" || values.size === 0) {
    if (
      byId.size > 0 && byId.size < memberIds.length && memberIds.length > 2
    ) {
      return splitRefusal(
        `This split would cover every member of this space: ${memberNames}. If only some of them take part, give the shares of every member instead: 1 for who takes part, 0 for who does not.`,
      );
    }
    return splitTypeHint === "equal"
      ? { ...payer, customSplits: equalSplits }
      : payer;
  }

  const others = memberIds.filter((memberId) => !values.has(memberId));
  const stated = [...values.values()];
  if (valueKey === "shares") {
    if (
      others.length > 0 || !stated.every(Number.isInteger) ||
      !stated.some((value) => value > 0)
    ) {
      return splitRefusal(
        `Give the shares of every member of this space (${memberNames}) in whole numbers, 0 for who does not take part.`,
      );
    }
  } else {
    // Counted in cents, or in hundredths of a percent, as the apps do. The
    // members without a value share what is left.
    const whole = Math.round((valueKey === "amount" ? totalAmount : 100) * 100);
    const left = whole -
      stated.reduce((sum, value) => sum + Math.round(value * 100), 0);
    if (others.length > 0 ? left < 0 : Math.abs(left) > 1) {
      return splitRefusal(
        `The members' values add up to ${(whole - left) / 100} instead of ${
          whole / 100
        }. Ask the user how to split it.`,
      );
    }
    others.forEach((memberId, index) =>
      values.set(
        memberId,
        (Math.floor(left / others.length) +
          (index < left % others.length ? 1 : 0)) / 100,
      )
    );
  }

  const first = values.get(memberIds[0]) ?? 0;
  if (
    memberIds.length > 1 && first > 0 &&
    memberIds.every((memberId) => values.get(memberId) === first)
  ) {
    return { ...payer, customSplits: equalSplits };
  }
  return {
    ...payer,
    customSplits: {
      splitType: valueKey,
      memberSplits: memberIds.map((userId) => ({
        userId,
        [valueKey]: values.get(userId),
      })),
    },
  };
}
