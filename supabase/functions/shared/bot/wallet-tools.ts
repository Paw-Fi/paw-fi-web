import { buildInternalInvokeHeaders } from "../auth.ts";
import { formatInvokeError } from "../formatting-helpers.ts";
import {
  normalizeAiToolAmount,
  normalizeAiToolMoneyCents,
  normalizeRequiredAiToolString,
} from "./ai-tool-validation.ts";
import {
  type BotSpaceMeta,
  hasUnknownReadSpace,
  isExplicitPersonalScope,
  resolveBotSpaceScope,
} from "./household-utils.ts";
import { toolErrorOf, toolFailure, toolRefusal } from "./tool-errors.ts";
import {
  describeWalletScopes,
  findWalletScopesNamed,
  type ResolvedWalletInScope,
  resolveWalletIdInScope,
  resolveWalletTransferCurrency,
} from "./wallet-scope.ts";

type SupabaseFunctionInvoker = {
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

type SupabaseWalletClient = SupabaseFunctionInvoker & {
  from: (table: string) => any;
};

export type BotWalletToolFailure = {
  formatted: string;
  error: unknown;
  targetFunction: string;
  context: Record<string, unknown>;
};

export type BotWalletToolResult = {
  result: Record<string, unknown>;
  failure?: BotWalletToolFailure;
};

// A wallet that did not resolve, keeping its classification. A missing
// wallet without an error is a missing name: [notFound] is the message.
function unresolvedWallet(
  wallet: ResolvedWalletInScope,
  notFound: string,
): Record<string, unknown> {
  return wallet.error
    ? toolErrorOf({ ...wallet, error: wallet.error })
    : refusal("NOT_FOUND", notFound);
}

function refusal(code: string, message: string): Record<string, unknown> {
  return { ...toolRefusal(code, message) };
}

function hundredthsToMainUnits(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const hundredths = Number(value);
  return Number.isFinite(hundredths) ? hundredths / 100 : null;
}

export async function listBotWallets(params: {
  supabase: SupabaseFunctionInvoker;
  internalFunctionKey: string;
  userId: string;
  householdId: string | null;
  includeArchived: boolean;
}): Promise<BotWalletToolResult> {
  const { data, error } = await params.supabase.functions.invoke(
    "list-wallets",
    {
      body: {
        userId: params.userId,
        householdId: params.householdId,
        includeArchived: params.includeArchived,
      },
      headers: buildInternalInvokeHeaders(params.internalFunctionKey),
    },
  );

  if (!error && data?.success === true && Array.isArray(data.data)) {
    // The ledger stores hundredths for every currency, including currencies
    // without decimals (VND, JPY). The model gets main units so it never shows
    // hundredths as the amount.
    const wallets = data.data.map((row: Record<string, unknown>) => ({
      name: row.name,
      currency: row.currency,
      current_balance: hundredthsToMainUnits(row.current_balance_cents),
      has_provider_balance: row.has_provider_balance,
      is_default: row.is_default,
      is_archived: row.is_archived,
      goal_amount: hundredthsToMainUnits(row.goal_amount_cents),
    }));
    return { result: { success: true, data: wallets } };
  }

  const formatted =
    formatInvokeError(error ?? data?.error) || "Failed to list wallets";
  return {
    result: { error: formatted },
    failure: {
      formatted,
      error: error ?? data?.error,
      targetFunction: "list-wallets",
      context: { householdId: params.householdId },
    },
  };
}

export async function createBotWallet(params: {
  supabase: SupabaseFunctionInvoker;
  internalFunctionKey: string;
  userId: string;
  householdId: string | null;
  name: unknown;
  icon: unknown;
  color: unknown;
  currency: unknown;
  openingBalanceCents: number | undefined;
  goalAmountCents: number | undefined;
  isDefault: boolean;
}): Promise<BotWalletToolResult> {
  const hasCurrency =
    typeof params.currency === "string" && params.currency.trim().length > 0;
  const currency = normalizeOptionalBotCurrency(params.currency);
  if (hasCurrency && !currency) {
    return {
      result: refusal("INVALID_ARGUMENT", "Valid currency is required."),
    };
  }

  const { data, error } = await params.supabase.functions.invoke(
    "save-wallet",
    {
      body: {
        userId: params.userId,
        householdId: params.householdId,
        name: params.name,
        icon: params.icon,
        color: params.color,
        currency,
        openingBalanceCents: params.openingBalanceCents,
        goalAmountCents: params.goalAmountCents,
        isDefault: params.isDefault,
      },
      headers: buildInternalInvokeHeaders(params.internalFunctionKey),
    },
  );

  if (!error && data?.success === true) {
    return { result: { success: true, data: data?.data ?? data } };
  }

  const formatted =
    formatInvokeError(error ?? data?.error) || "Failed to create wallet";
  return {
    result: { error: formatted },
    failure: {
      formatted,
      error: error ?? data?.error,
      targetFunction: "save-wallet",
      context: { householdId: params.householdId },
    },
  };
}

export async function createBotWalletFromToolCall(params: {
  supabase: SupabaseWalletClient;
  internalFunctionKey: string;
  userId: string;
  householdId: string | null;
  args?: Record<string, unknown> | null;
  logPrefix?: string;
}): Promise<BotWalletToolResult> {
  const args = params.args ?? {};
  const walletNameResult = normalizeRequiredAiToolString(
    args.name,
    "wallet name",
  );
  const openingBalanceResult = normalizeAiToolMoneyCents(
    args.opening_balance,
    "opening_balance",
  );
  const goalAmountResult = normalizeAiToolMoneyCents(
    args.goal_amount,
    "goal_amount",
    { allowNegative: false },
  );

  if (!walletNameResult.ok) {
    return { result: toolErrorOf(walletNameResult) };
  }
  if (!openingBalanceResult.ok) {
    return { result: toolErrorOf(openingBalanceResult) };
  }
  if (!goalAmountResult.ok) {
    return { result: toolErrorOf(goalAmountResult) };
  }

  // The bot never creates a second wallet with a name the user already
  // uses. In the selected scope it would be the same wallet. In another
  // scope the user may mean that wallet: they are asked first, and only
  // their explicit request for a separate wallet creates one.
  const sameName = await findWalletScopesNamed(
    params.supabase,
    params.userId,
    walletNameResult.value,
    params.logPrefix,
  );
  if (sameName === null) {
    return {
      result: {
        ...toolFailure(
          "WALLET_LOOKUP_FAILED",
          "Unable to check the user's existing wallets right now. Nothing was created.",
        ),
      },
    };
  }
  if (sameName.some((scope) => scope.householdId === params.householdId)) {
    return {
      result: refusal(
        "WALLET_NAME_EXISTS",
        "A wallet with this name already exists in the selected scope. Nothing was created. Use that wallet, or ask the user for a different name.",
      ),
    };
  }
  if (sameName.length > 0 && args.same_name_confirmed !== true) {
    return {
      result: refusal(
        "WALLET_NAME_EXISTS",
        `The user already has a wallet with this name in ${
          describeWalletScopes(sameName)
        }. Nothing was created. Ask the user whether they mean that wallet. Create a separate wallet with this name only if the user explicitly asks for one, and then set same_name_confirmed.`,
      ),
    };
  }

  return createBotWallet({
    supabase: params.supabase,
    internalFunctionKey: params.internalFunctionKey,
    userId: params.userId,
    householdId: params.householdId,
    name: walletNameResult.value,
    icon: args.icon,
    color: args.color,
    currency: args.currency,
    openingBalanceCents: openingBalanceResult.cents,
    goalAmountCents: goalAmountResult.cents,
    isDefault: args.is_default === true,
  });
}

export async function updateBotWallet(params: {
  supabase: SupabaseFunctionInvoker;
  internalFunctionKey: string;
  userId: string;
  householdId: string | null;
  accountId: string;
  walletName: unknown;
  name: unknown;
  icon: unknown;
  color: unknown;
  openingBalanceCents: number | undefined;
  goalAmountCents: number | undefined;
  isDefault: boolean | undefined;
}): Promise<BotWalletToolResult> {
  const { data, error } = await params.supabase.functions.invoke(
    "update-wallet",
    {
      body: {
        userId: params.userId,
        accountId: params.accountId,
        name: params.name,
        icon: params.icon,
        color: params.color,
        openingBalanceCents: params.openingBalanceCents,
        goalAmountCents: params.goalAmountCents,
        isDefault: params.isDefault,
      },
      headers: buildInternalInvokeHeaders(params.internalFunctionKey),
    },
  );

  if (!error && data?.success === true) {
    return { result: { success: true, data: data?.data ?? data } };
  }

  const formatted =
    formatInvokeError(error ?? data?.error) || "Failed to update wallet";
  return {
    result: { error: formatted },
    failure: {
      formatted,
      error: error ?? data?.error,
      targetFunction: "update-wallet",
      context: { householdId: params.householdId },
    },
  };
}

export async function updateBotWalletFromToolCall(params: {
  supabase: SupabaseWalletClient;
  internalFunctionKey: string;
  userId: string;
  householdId: string | null;
  args?: Record<string, unknown> | null;
  logPrefix?: string;
}): Promise<BotWalletToolResult> {
  const args = params.args ?? {};
  const requestedWallet = await resolveWalletIdInScope(
    params.supabase,
    params.userId,
    params.householdId,
    args.wallet_name,
    params.logPrefix,
  );
  if (requestedWallet.error || !requestedWallet.accountId) {
    return {
      result: unresolvedWallet(
        requestedWallet,
        "Wallet was not found in the selected scope.",
      ),
    };
  }

  const newNameResult =
    args.new_name != null
      ? normalizeRequiredAiToolString(args.new_name, "new_name")
      : { ok: true as const, value: undefined };
  const goalAmountResult = normalizeAiToolMoneyCents(
    args.goal_amount,
    "goal_amount",
    { allowNegative: false },
  );
  const openingBalanceResult = normalizeAiToolMoneyCents(
    args.opening_balance,
    "opening_balance",
    { allowNegative: true },
  );

  if (!newNameResult.ok) {
    return { result: toolErrorOf(newNameResult) };
  }
  if (!goalAmountResult.ok) {
    return { result: toolErrorOf(goalAmountResult) };
  }
  if (!openingBalanceResult.ok) {
    return { result: toolErrorOf(openingBalanceResult) };
  }

  const hasUpdate =
    newNameResult.value !== undefined ||
    typeof args.icon === "string" ||
    typeof args.color === "string" ||
    openingBalanceResult.cents !== undefined ||
    goalAmountResult.cents !== undefined ||
    typeof args.is_default === "boolean";
  if (!hasUpdate) {
    return {
      result: refusal(
        "NO_CHANGES",
        "At least one wallet update is required.",
      ),
    };
  }

  return updateBotWallet({
    supabase: params.supabase,
    internalFunctionKey: params.internalFunctionKey,
    userId: params.userId,
    householdId: params.householdId,
    accountId: requestedWallet.accountId,
    walletName: args.wallet_name,
    name: newNameResult.value,
    icon: args.icon,
    color: args.color,
    openingBalanceCents: openingBalanceResult.cents,
    goalAmountCents: goalAmountResult.cents,
    isDefault:
      typeof args.is_default === "boolean" ? args.is_default : undefined,
  });
}

function normalizeOptionalBotCurrency(value: unknown): string | undefined {
  const normalized =
    typeof value === "string" ? value.trim().toUpperCase() : "";
  return /^[A-Z]{3}$/.test(normalized) ? normalized : undefined;
}

export async function createBotWalletTransfer(params: {
  supabase: SupabaseFunctionInvoker;
  internalFunctionKey: string;
  userId: string;
  householdId: string | null;
  fromAccountId: string;
  toAccountId: string;
  fromWalletName: unknown;
  toWalletName: unknown;
  amount: unknown;
  amountCents: number;
  currency: unknown;
  date: unknown;
  note: unknown;
  // The operation's key. The transfer function stores it as the transfer's
  // client record id and returns the existing transfer when it sees the key
  // again, so an unanswered request can be sent once more without moving
  // the money twice.
  operationKey?: string;
}): Promise<BotWalletToolResult> {
  const send = () =>
    params.supabase.functions.invoke("create-wallet-transfer", {
      body: {
        userId: params.userId,
        fromAccountId: params.fromAccountId,
        toAccountId: params.toAccountId,
        amountCents: params.amountCents,
        currency: params.currency,
        date: params.date,
        note: params.note,
        ...(params.operationKey ? { clientRecordId: params.operationKey } : {}),
      },
      headers: buildInternalInvokeHeaders(params.internalFunctionKey),
    });
  const status = (error: unknown): number =>
    Number((error as { context?: { status?: unknown } })?.context?.status) || 0;
  const unanswered = (error: unknown) =>
    Boolean(error) && typeof error !== "string" &&
    !(status(error) >= 400 && status(error) < 500);

  let { data, error } = await send();
  // No definite answer: ask again under the same key. If the first request
  // did store the transfer, this returns that transfer.
  if (params.operationKey && unanswered(error)) ({ data, error } = await send());

  if (!error && data?.success === true) {
    return { result: { success: true, data: data?.data ?? data } };
  }

  const formatted =
    formatInvokeError(error ?? data?.error) ||
    "Failed to create wallet transfer";
  return {
    result: {
      error: formatted,
      // Still no definite answer, or the key already belongs to a different
      // transfer: the outcome of this request is not known.
      ...(unanswered(error) || status(error) === 409
        ? { outcome_unknown: true }
        : {}),
    },
    failure: {
      formatted,
      error: error ?? data?.error,
      targetFunction: "create-wallet-transfer",
      context: {
        householdId: params.householdId,
        currency: params.currency,
      },
    },
  };
}

export async function createBotWalletTransferFromToolCall(params: {
  supabase: SupabaseWalletClient;
  internalFunctionKey: string;
  userId: string;
  spaceMap: Map<string, BotSpaceMeta>;
  args?: Record<string, unknown> | null;
  // The user's own today.
  defaultDate: string;
  logPrefix?: string;
  // The claimed identity of this change (operation-guard.ts).
  operationKey?: string;
}): Promise<BotWalletToolResult> {
  const args = params.args ?? {};
  const { householdId } = resolveBotSpaceScope(args, params.spaceMap);
  const personal = isExplicitPersonalScope(args);
  if (
    hasUnknownReadSpace(args, params.spaceMap) ||
    (personal && householdId) ||
    ((args.space_scope != null || args.scope != null) && !personal)
  ) {
    return {
      result: refusal(
        "SPACE_REQUIRED",
        "Choose one known Space for both wallets.",
      ),
    };
  }
  const rawDate = args.date ?? params.defaultDate;
  const date = typeof rawDate === "string" ? rawDate.trim() : "";
  // The tool supplies a machine date after interpreting the user's locale.
  // Round-trip to reject overflow (e.g. February 30) and noncanonical dates.
  const utcMidnight = `${date}T00:00:00.000Z`;
  const parsedDate = new Date(utcMidnight);
  if (
    date.length !== 10 ||
    !Number.isFinite(parsedDate.getTime()) ||
    parsedDate.getUTCFullYear() < 100 ||
    parsedDate.toISOString() !== utcMidnight
  ) {
    return {
      result: refusal(
        "INVALID_ARGUMENT",
        "Specify a valid calendar date for the transfer.",
      ),
    };
  }
  if (date > params.defaultDate) {
    return {
      result: refusal(
        "TRANSFER_DATE_IN_FUTURE",
        "A transfer can't be dated in the future, so nothing was saved. Tell the user, and offer to record it today or once the money has moved.",
      ),
    };
  }
  const amountResult = normalizeAiToolAmount(args.amount);
  if (!amountResult.ok) {
    return { result: toolErrorOf(amountResult) };
  }

  const fromWallet = await resolveWalletIdInScope(
    params.supabase,
    params.userId,
    householdId,
    args.from_wallet_name,
    params.logPrefix,
  );
  if (fromWallet.error || !fromWallet.accountId) {
    return {
      result: unresolvedWallet(
        fromWallet,
        "Source wallet was not found in the selected scope.",
      ),
    };
  }

  const toWallet = await resolveWalletIdInScope(
    params.supabase,
    params.userId,
    householdId,
    args.to_wallet_name,
    params.logPrefix,
  );
  if (toWallet.error || !toWallet.accountId) {
    return {
      result: unresolvedWallet(
        toWallet,
        "Destination wallet was not found in the selected scope.",
      ),
    };
  }
  if (fromWallet.accountId === toWallet.accountId) {
    return {
      result: refusal(
        "INVALID_ARGUMENT",
        "Choose two distinct wallets for the transfer.",
      ),
    };
  }

  const currencyResult = resolveWalletTransferCurrency({
    fromWallet,
    toWallet,
    fromWalletName: args.from_wallet_name,
    toWalletName: args.to_wallet_name,
    requestedCurrency: args.currency,
  });
  if (currencyResult.error || !currencyResult.currency) {
    return {
      result: currencyResult.error
        ? toolErrorOf({ ...currencyResult, error: currencyResult.error })
        : { error: currencyResult.error },
    };
  }

  const transfer = {
    fromAccountId: fromWallet.accountId,
    toAccountId: toWallet.accountId,
    amountCents: Math.round(amountResult.amount * 100),
    currency: currencyResult.currency,
    date,
  };
  const value = await createBotWalletTransfer({
    supabase: params.supabase,
    internalFunctionKey: params.internalFunctionKey,
    userId: params.userId,
    householdId,
    ...transfer,
    fromWalletName: args.from_wallet_name,
    toWalletName: args.to_wallet_name,
    amount: args.amount,
    note: args.note,
    operationKey: params.operationKey,
  });
  // What was moved, for the confirmation: the validated amount, the date,
  // and the two wallets as they were resolved.
  return value.result.success === true
    ? {
      ...value,
      result: {
        ...value.result,
        transfer: {
          amount_cents: transfer.amountCents,
          currency: transfer.currency,
          date: transfer.date,
          from_name: args.from_wallet_name,
          to_name: args.to_wallet_name,
        },
      },
    }
    : value;
}

