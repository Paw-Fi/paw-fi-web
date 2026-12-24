import {
  type BotSpaceMeta,
  ensureHouseholdMember,
  hasExplicitBotSpaceScope,
  loadHouseholdMembersWithNames,
  resolveBotSpaceScope,
  resolveMemberIdByName,
} from "./household-utils.ts";
import { percentagesTotalHundred } from "../household-auto-split.ts";
import { createHouseholdInvite } from "../household-invites.ts";
import { resolveUserDisplayName } from "../user-display-name.ts";
import {
  type BotToolError,
  toolErrorOf,
  toolFailure,
  toolRefusal,
} from "./tool-errors.ts";

type SupabaseLike = {
  from: (table: string) => any;
  rpc?: (name: string, args?: Record<string, unknown>) => any;
};

function readString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function readBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function readRelatedUser(value: unknown): Record<string, unknown> {
  if (Array.isArray(value)) {
    return value[0] && typeof value[0] === "object" ? value[0] : {};
  }
  return value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : {};
}

function normalizeSpaceType(args: Record<string, unknown>): boolean {
  if (typeof args.is_portfolio === "boolean") return args.is_portfolio;
  const rawType = String(args.space_type || args.type || "").toLowerCase();
  return ["private", "private_space", "portfolio"].includes(rawType);
}

type DefaultSplitResult =
  | { value: Record<string, unknown> | null }
  | BotToolError;

// A refusal as a plain record, for results typed Record<string, unknown>.
function refusal(code: string, error: string): Record<string, unknown> {
  return { ...toolRefusal(code, error) };
}

const readSplitNumber = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : null;

// A Space's default split, stored the way the app stores it: split type and
// one entry per member, keyed by user id. The model names members; every
// member must be named once, because a template the save functions cannot
// apply would make every later save to the Space fail. Equal is stored as no
// template. Fixed amounts are refused: each expense has its own total.
async function resolveDefaultSplitConfig(params: {
  supabase: SupabaseLike;
  householdId: string | null;
  raw: unknown;
}): Promise<DefaultSplitResult> {
  if (params.raw === null) return { value: null };
  if (!params.raw || typeof params.raw !== "object" || Array.isArray(params.raw)) {
    return toolRefusal(
      "INVALID_ARGUMENT",
      "ai_default_split_config must be an object.",
    );
  }
  const raw = params.raw as Record<string, unknown>;
  const splitType = String(raw.split_type ?? raw.splitType ?? "")
    .trim()
    .toLowerCase();
  if (splitType === "equal") return { value: null };
  if (splitType === "amount") {
    return toolRefusal(
      "SPLIT_RULE",
      "A default split cannot use fixed amounts, because each expense has a different total. Ask for percentages or shares.",
    );
  }
  if (splitType !== "percentage" && splitType !== "shares") {
    return toolRefusal(
      "INVALID_ARGUMENT",
      "split_type must be equal, percentage or shares.",
    );
  }
  if (!params.householdId) {
    return toolRefusal(
      "SPLIT_RULE",
      "A new space has only its creator as member. Create it with an equal default, and set a custom default split after the members have joined.",
    );
  }
  const members = await loadHouseholdMembersWithNames(
    params.supabase,
    params.householdId,
  );
  if (!members) {
    return toolFailure(
      "SPACE_MEMBERS_UNAVAILABLE",
      "Could not load the space members.",
    );
  }
  const memberNames = members
    .map((member) => member.users?.full_name || member.users?.email || "")
    .filter(Boolean)
    .join(", ");
  const entries = Array.isArray(raw.member_splits ?? raw.memberSplits)
    ? (raw.member_splits ?? raw.memberSplits) as Array<Record<string, unknown>>
    : [];
  const valueKey = splitType;
  const memberSplits: Array<Record<string, unknown>> = [];
  for (const entry of entries) {
    const name = String(
      entry?.member_name ?? entry?.member ?? entry?.name ?? "",
    ).trim();
    const userId = name ? resolveMemberIdByName(members, name) : null;
    if (!userId) {
      return toolRefusal(
        "AMBIGUOUS_REFERENCE",
        `"${name}" does not match exactly one member of this space. Members: ${memberNames}.`,
      );
    }
    if (memberSplits.some((split) => split.userId === userId)) {
      return toolRefusal("SPLIT_RULE", `"${name}" is listed more than once.`);
    }
    const value = readSplitNumber(entry?.[valueKey]);
    if (value === null) {
      return toolRefusal(
        "SPLIT_RULE",
        `Give a ${valueKey} value of 0 or more for "${name}".`,
      );
    }
    memberSplits.push({ userId, [valueKey]: value });
  }
  if (memberSplits.length !== members.length) {
    return toolRefusal(
      "SPLIT_RULE",
      `A default split must give a ${valueKey} value for every member of this space: ${memberNames}.`,
    );
  }
  const values = memberSplits.map((split) => Number(split[valueKey]));
  if (splitType === "percentage" && !percentagesTotalHundred(values)) {
    return toolRefusal(
      "SPLIT_RULE",
      "The percentages of a default split must total 100.",
    );
  }
  if (splitType === "shares" && !values.some((value) => value > 0)) {
    return toolRefusal("SPLIT_RULE", "At least one member must have a share.");
  }
  return { value: { splitType, memberSplits } };
}

export async function createBotSpace(params: {
  supabase: SupabaseLike;
  userId: string;
  args: Record<string, unknown>;
  defaultCurrency: string;
}): Promise<Record<string, unknown>> {
  const name = readString(params.args.name);
  if (!name) return refusal("INVALID_ARGUMENT", "Space name is required.");

  const isPortfolio = normalizeSpaceType(params.args);
  const currency = readString(params.args.currency) || params.defaultCurrency;
  const payload: Record<string, unknown> = {
    name,
    currency,
    owner_id: params.userId,
    is_portfolio: isPortfolio,
  };

  const coverImageUrl = readString(params.args.cover_image_url);
  if (coverImageUrl) payload.cover_image_url = coverImageUrl;
  const autoSplit = readBoolean(params.args.ai_use_default_split);
  if (autoSplit !== undefined) payload.ai_use_default_split = autoSplit;
  if (params.args.ai_default_split_config !== undefined) {
    const splitConfig = await resolveDefaultSplitConfig({
      supabase: params.supabase,
      householdId: null,
      raw: params.args.ai_default_split_config,
    });
    if ("error" in splitConfig) return toolErrorOf(splitConfig);
    payload.ai_default_split_config = splitConfig.value;
  }

  const { data, error } = await params.supabase
    .from("households")
    .insert(payload)
    .select(
      "id, name, currency, is_portfolio, ai_use_default_split, ai_default_split_config",
    )
    .single();

  if (error) return { error };
  return { success: true, data };
}

async function listBotSpaces(supabase: SupabaseLike, userId: string) {
  // Match the membership boundary used by the chat context RPC.
  const spaces: Array<{ name: string; type: "private" | "shared" }> = [];
  let lastId: string | undefined;
  while (true) {
    let query = supabase
      .from("household_members")
      .select("household_id, space:households!inner(name, is_portfolio)", {
        count: "exact",
      })
      .eq("user_id", userId)
      .order("household_id");
    if (lastId) query = query.gt("household_id", lastId);
    const { data, count, error } = await query;
    if (error) return { error };
    if (!Array.isArray(data) || typeof count !== "number") {
      return toolFailure("SPACE_LIST_UNAVAILABLE", "Space list unavailable.");
    }
    for (const { space } of data) {
      spaces.push({
        name: space.name,
        type: space.is_portfolio ? "private" : "shared",
      });
    }
    if (data.length === count) {
      return { success: true, spaces, total_count: spaces.length };
    }
    // PostgREST can cap a page below the exact count of remaining memberships.
    const nextId = data.at(-1)?.household_id;
    if (typeof nextId !== "string" || (lastId && nextId <= lastId)) {
      return toolFailure("SPACE_LIST_UNAVAILABLE", "Space list incomplete.");
    }
    lastId = nextId;
  }
}

export async function getBotSpaceInfo(params: {
  supabase: SupabaseLike;
  userId: string;
  args: Record<string, unknown>;
  spaceMap: Map<string, BotSpaceMeta>;
}) {
  if (!hasExplicitBotSpaceScope(params.args)) {
    return await listBotSpaces(params.supabase, params.userId);
  }

  const { householdId } = resolveBotSpaceScope(params.args, params.spaceMap);
  if (!householdId) {
    return toolRefusal("SPACE_REQUIRED", "Select a space first.");
  }

  const { data: space, error: spaceError } = await params.supabase
    .from("households")
    .select(
      "id, name, currency, cover_image_url, is_portfolio, ai_use_default_split, ai_default_split_config, owner_id",
    )
    .eq("id", householdId)
    .maybeSingle();
  if (spaceError) {
    return toolFailure(
      "SPACE_LOOKUP_FAILED",
      "Unable to load that space right now. Nothing was changed.",
    );
  }
  if (!space) return toolRefusal("NOT_FOUND", "Space not found.");

  const isOwner = (space as any).owner_id === params.userId;
  const isMember =
    isOwner ||
    (await ensureHouseholdMember(params.supabase, householdId, params.userId));
  if (!isMember) {
    return toolRefusal(
      "SPACE_ACCESS_DENIED",
      "You do not have access to that space.",
    );
  }

  const { data: members, error: membersError } = await params.supabase
    .from("household_members")
    .select("user_id, role")
    .eq("household_id", householdId);
  if (membersError) return { error: membersError };

  const memberUserIds = [
    ...new Set(
      (members || [])
        .map((member: any) => readString(member?.user_id))
        .filter((userId: string | undefined): userId is string => !!userId),
    ),
  ];
  const { data: profiles, error: profilesError } = memberUserIds.length
    ? await params.supabase
      .from("users")
      .select("id, full_name")
      .in("id", memberUserIds)
    : { data: [], error: null };
  if (profilesError) return { error: profilesError };

  const profilesById = new Map(
    (profiles || []).map((profile: any) => [
      readString(profile?.id),
      profile as Record<string, unknown>,
    ]),
  );
  const normalizedMembers = (members || []).map((member: any) => {
    const user = readRelatedUser(profilesById.get(readString(member?.user_id)));
    const name = readString(user.full_name);
    return {
      name: name || "Space member",
      role: readString(member?.role) || "member",
    };
  });

  return {
    success: true,
    space: {
      name: readString((space as any).name) || "Space",
      currency: readString((space as any).currency),
      type: (space as any).is_portfolio === true ? "private" : "shared",
      cover_image_url: readString((space as any).cover_image_url),
      ai_use_default_split: (space as any).ai_use_default_split === true,
      ai_default_split_config: (space as any).ai_default_split_config || null,
    },
    member_count: normalizedMembers.length,
    members: normalizedMembers,
  };
}

export async function createBotSpaceInvite(params: {
  supabase: SupabaseLike;
  userId: string;
  args: Record<string, unknown>;
  spaceMap: Map<string, BotSpaceMeta>;
}): Promise<Record<string, unknown>> {
  const { householdId, spaceMeta } = resolveBotSpaceScope(
    params.args,
    params.spaceMap,
  );
  if (!householdId) {
    return refusal("SPACE_REQUIRED", "Select a shared space first.");
  }

  const invitedEmail = readString(params.args.invited_email);
  if (!invitedEmail) {
    return refusal("INVALID_ARGUMENT", "Email address is required.");
  }

  const { data: space, error: spaceError } = await params.supabase
    .from("households")
    .select("id, name, is_portfolio, owner_id")
    .eq("id", householdId)
    .maybeSingle();
  if (spaceError) {
    return {
      ...toolFailure(
        "SPACE_LOOKUP_FAILED",
        "Unable to load that space right now. Nothing was changed.",
      ),
    };
  }
  if (!space) return refusal("NOT_FOUND", "Space not found.");
  if ((space as any).is_portfolio === true) {
    return refusal(
      "NOT_SUPPORTED",
      "Private spaces cannot have invite links.",
    );
  }

  const isOwner = (space as any).owner_id === params.userId;
  const isMember =
    isOwner ||
    (await ensureHouseholdMember(params.supabase, householdId, params.userId));
  if (!isMember) {
    return refusal(
      "SPACE_ACCESS_DENIED",
      "You do not have access to that space.",
    );
  }

  const rawExpiry = Number(params.args.expires_in_days);
  const expiresInDays = Number.isFinite(rawExpiry) ? rawExpiry : 7;
  const { data: inviterProfile } = await params.supabase
    .from("users")
    .select("full_name, email")
    .eq("id", params.userId)
    .maybeSingle();
  const result = await createHouseholdInvite({
    supabase: params.supabase,
    appUrl: Deno.env.get("APP_URL") || "https://moneko.io",
    resendApiKey: Deno.env.get("RESEND_API_KEY"),
    resendFrom: Deno.env.get("RESEND_FROM") || "Moneko <no-reply@moneko.io>",
    householdId,
    actorUserId: params.userId,
    invitedEmail,
    personalMessage: readString(params.args.personal_message),
    inviterName: resolveUserDisplayName(
      inviterProfile?.full_name,
      inviterProfile?.email,
      "Someone",
    ),
    householdName:
      readString(params.args.household_name) ||
      readString((space as any).name) ||
      spaceMeta?.name,
    expiresInDays,
    failOnEmailError: false,
  });

  if (result.success) {
    return {
      success: true,
      invite_url: result.invite_url,
      token: result.token,
      invited_email: invitedEmail,
      expires_at: result.expires_at,
      email_sent: result.email_sent,
      email_error: result.email_error,
      space: {
        id: householdId,
        name: readString((space as any).name) || spaceMeta?.name || "Space",
      },
    };
  }

  // The invite helper reports an HTTP status: a server error is a failure,
  // anything else a refusal the user can act on.
  return result.status >= 500
    ? { ...toolFailure("INVITE_CREATE_FAILED", result.error) }
    : refusal("INVITE_REFUSED", result.error);
}

export async function updateBotSpaceSettings(params: {
  supabase: SupabaseLike;
  userId: string;
  args: Record<string, unknown>;
  spaceMap: Map<string, BotSpaceMeta>;
}) {
  const { householdId } = resolveBotSpaceScope(params.args, params.spaceMap);
  if (!householdId) {
    return toolRefusal("SPACE_REQUIRED", "Select a space first.");
  }

  const { data: space, error: spaceError } = await params.supabase
    .from("households")
    .select("owner_id")
    .eq("id", householdId)
    .maybeSingle();
  if (spaceError) {
    return toolFailure(
      "SPACE_LOOKUP_FAILED",
      "Unable to load that space right now. Nothing was changed.",
    );
  }
  if (!space) return toolRefusal("NOT_FOUND", "Space not found.");
  const isOwner = (space as any).owner_id === params.userId;

  const { data: membership, error: membershipError } = await params.supabase
    .from("household_members")
    .select("role")
    .eq("household_id", householdId)
    .eq("user_id", params.userId)
    .maybeSingle();
  if (!isOwner && (membershipError || !membership)) {
    return toolRefusal(
      "SPACE_ACCESS_DENIED",
      "You do not have access to that space.",
    );
  }

  const role = String((membership as any)?.role || "").toLowerCase();
  if (!isOwner && !["owner", "admin"].includes(role)) {
    return toolRefusal(
      "PERMISSION_DENIED",
      "Only space owners or admins can update settings.",
    );
  }

  const updates: Record<string, unknown> = {
    updated_at: new Date().toISOString(),
  };
  const name = readString(params.args.name);
  if (name) updates.name = name;
  if (params.args.cover_image_url !== undefined) {
    updates.cover_image_url = readString(params.args.cover_image_url) || null;
  }
  if (
    params.args.is_portfolio !== undefined ||
    params.args.space_type !== undefined
  ) {
    updates.is_portfolio = normalizeSpaceType(params.args);
  }
  const autoSplit = readBoolean(params.args.ai_use_default_split);
  if (autoSplit !== undefined) updates.ai_use_default_split = autoSplit;
  if (params.args.ai_default_split_config !== undefined) {
    const splitConfig = await resolveDefaultSplitConfig({
      supabase: params.supabase,
      householdId,
      raw: params.args.ai_default_split_config,
    });
    if ("error" in splitConfig) return toolErrorOf(splitConfig);
    updates.ai_default_split_config = splitConfig.value;
  }

  if (Object.keys(updates).length === 1) {
    return toolRefusal("NO_CHANGES", "At least one space setting is required.");
  }

  const { data, error } = await params.supabase
    .from("households")
    .update(updates)
    .eq("id", householdId)
    .select(
      "id, name, currency, cover_image_url, is_portfolio, ai_use_default_split, ai_default_split_config",
    )
    .single();

  if (error) return { error };
  return { success: true, data };
}
