import { buildInternalInvokeHeaders } from "../auth.ts";
import { updatePreferredCurrency } from "../currency-helpers.ts";
import { formatInvokeError } from "../formatting-helpers.ts";
import {
  type BotSpaceMeta,
  ensureHouseholdMember,
  isExplicitPersonalScope,
  resolveBotSpaceScope,
} from "./household-utils.ts";
import { toolFailure, toolRefusal } from "./tool-errors.ts";

type SupabasePreferenceClient = {
  from: (table: string) => any;
  functions: {
    invoke: (
      functionName: string,
      options?: any,
    ) => Promise<{
      data?: any;
      error?: any;
    }>;
  };
};

function readString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export type BotPreferenceToolFailure = {
  formatted: string;
  error: unknown;
  targetFunction?: string;
  context: Record<string, unknown>;
};

export type BotPreferenceToolResult = {
  result: Record<string, unknown>;
  failure?: BotPreferenceToolFailure;
};

export async function setBotPreferredCurrency(params: {
  supabase: SupabasePreferenceClient;
  contactId: string;
  currency: string;
}): Promise<BotPreferenceToolResult> {
  const { data, error } = await updatePreferredCurrency(
    params.supabase as any,
    params.contactId,
    params.currency,
  );

  if (!error) {
    return {
      result: {
        success: true,
        currency: data?.preferred_currency || params.currency,
      },
    };
  }

  const formatted = formatInvokeError(error);
  return {
    result: { error },
    failure: {
      formatted,
      error,
      context: { currency: params.currency },
    },
  };
}

export async function setBotPreferredLanguage(params: {
  supabase: SupabasePreferenceClient;
  internalFunctionKey: string;
  userId: string;
  language: string;
}): Promise<BotPreferenceToolResult> {
  const { data, error } = await params.supabase.functions.invoke(
    "update-preferred-language",
    {
      body: {
        userId: params.userId,
        language: params.language,
      },
      headers: buildInternalInvokeHeaders(params.internalFunctionKey),
    },
  );
  const resolvedLanguage = data?.results?.preferredLanguage || params.language;
  const success = !error && (data?.ok === true || data?.success === true);

  if (success) {
    return {
      result: {
        success: true,
        language: resolvedLanguage,
        reply_language: resolvedLanguage,
        message: `Preferred language updated to ${resolvedLanguage}. Reply in this language for this confirmation and use it as the default language for future replies.`,
      },
    };
  }

  const formatted =
    formatInvokeError(error ?? data?.error) ||
    "Failed to update preferred language";
  return {
    result: { error: formatted },
    failure: {
      formatted,
      error: error ?? data?.error,
      targetFunction: "update-preferred-language",
      context: { language: params.language },
    },
  };
}

export async function loadBotPreferredSpaceId(params: {
  supabase: SupabasePreferenceClient;
  userId: string;
  contactId: string;
  spaceMap: Map<string, BotSpaceMeta>;
}): Promise<string | null> {
  // A failed read is not "no preference": answering Personal would save
  // into the wrong Space. Callers treat the error as a retryable failure.
  const { data, error: contactError } = await params.supabase
    .from("user_contacts")
    .select("preferred_space_id")
    .eq("id", params.contactId)
    .eq("user_id", params.userId)
    .maybeSingle();
  if (contactError) throw contactError;
  const preferredSpaceId = readString((data as any)?.preferred_space_id);
  if (!preferredSpaceId) return null;

  if (params.spaceMap.has(preferredSpaceId)) return preferredSpaceId;

  const { data: space, error } = await params.supabase
    .from("households")
    .select("id, name, is_portfolio, owner_id")
    .eq("id", preferredSpaceId)
    .maybeSingle();
  if (error) throw error;
  if (!space) return null;

  const isOwner = (space as any).owner_id === params.userId;
  if (!isOwner) {
    const { data: membership, error: membershipError } = await params.supabase
      .from("household_members")
      .select("id")
      .eq("household_id", preferredSpaceId)
      .eq("user_id", params.userId)
      .maybeSingle();
    if (membershipError) throw membershipError;
    if (!membership) return null;
  }

  const name = readString((space as any).name);
  if (name) {
    const record = {
      id: preferredSpaceId,
      name,
      isPortfolio: (space as any).is_portfolio === true,
    };
    params.spaceMap.set(record.id, record);
    params.spaceMap.set(record.name.toLowerCase(), record);
  }

  return preferredSpaceId;
}

export async function setBotPreferredSpace(params: {
  supabase: SupabasePreferenceClient;
  userId: string;
  contactId: string;
  args: Record<string, unknown>;
  spaceMap: Map<string, BotSpaceMeta>;
}): Promise<BotPreferenceToolResult> {
  if (isExplicitPersonalScope(params.args)) {
    const { data, error } = await params.supabase
      .from("user_contacts")
      .update({ preferred_space_id: null, updated_at: new Date().toISOString() })
      .eq("id", params.contactId)
      .eq("user_id", params.userId)
      .select("id, preferred_space_id")
      .maybeSingle();
    if (!error && data) {
      return {
        result: {
          success: true,
          preferred_space_id: null,
          default_space: "personal",
        },
      };
    }
    const formatted = error
      ? formatInvokeError(error)
      : "Contact not found for this bot channel.";
    return {
      result: {
        ...toolFailure(
          error ? "PREFERENCE_SAVE_FAILED" : "CONTACT_NOT_FOUND",
          formatted,
        ),
      },
      failure: {
        formatted,
        error,
        context: { contact_id: params.contactId, preferred_space_id: null },
      },
    };
  }

  const { householdId, spaceMeta } = resolveBotSpaceScope(
    params.args,
    params.spaceMap,
  );
  if (!householdId) {
    return {
      result: {
        ...toolRefusal(
          "SPACE_REQUIRED",
          "Select a space first, or set space_scope to personal to clear the default.",
        ),
      },
    };
  }

  const { data: space, error: spaceError } = await params.supabase
    .from("households")
    .select("id, name, is_portfolio, owner_id")
    .eq("id", householdId)
    .maybeSingle();
  // Only a missing Space is the user's to correct; a failed read is a
  // failure.
  if (spaceError) {
    return {
      result: {
        ...toolFailure(
          "SPACE_LOOKUP_FAILED",
          "Unable to load that space right now. Nothing was changed.",
        ),
      },
    };
  }
  if (!space) {
    return { result: { ...toolRefusal("NOT_FOUND", "Space not found.") } };
  }

  const isOwner = (space as any).owner_id === params.userId;
  const isMember = isOwner ||
    (await ensureHouseholdMember(params.supabase, householdId, params.userId));
  if (!isMember) {
    return {
      result: {
        ...toolRefusal(
          "SPACE_ACCESS_DENIED",
          "You do not have access to that space.",
        ),
      },
    };
  }

  const { data, error } = await params.supabase
    .from("user_contacts")
    .update({
      preferred_space_id: householdId,
      updated_at: new Date().toISOString(),
    })
    .eq("id", params.contactId)
    .eq("user_id", params.userId)
    .select("id, preferred_space_id")
    .maybeSingle();

  if (!error && data) {
    return {
      result: {
        success: true,
        preferred_space_id: householdId,
        space: {
          id: householdId,
          name:
            readString((space as any).name) || spaceMeta?.name || "Space",
          type: (space as any).is_portfolio === true
            ? "private_space"
            : "shared_space",
        },
      },
    };
  }

  const formatted = error
    ? formatInvokeError(error)
    : "Contact not found for this bot channel.";
  return {
    result: {
      ...toolFailure(
        error ? "PREFERENCE_SAVE_FAILED" : "CONTACT_NOT_FOUND",
        formatted,
      ),
    },
    failure: {
      formatted,
      error,
      context: { contact_id: params.contactId, preferred_space_id: householdId },
    },
  };
}
