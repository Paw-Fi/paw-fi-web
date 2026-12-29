export type BudgetNudgeType = "warn" | "alert";

interface BudgetNudgeDataInput {
  nudgeType: BudgetNudgeType;
  householdId: string;
  budgetId: string;
  currency: string;
  spentCents: number;
  budgetCents: number;
  percentageUsed: number;
}

const noPushEventTypes = new Set(["invite_sent", "invite_revoked"]);

function constantTimeEqual(left: string, right: string) {
  const length = Math.max(left.length, right.length);
  let mismatch = left.length ^ right.length;

  for (let index = 0; index < length; index++) {
    mismatch |= (left.charCodeAt(index) || 0) ^ (right.charCodeAt(index) || 0);
  }

  return mismatch === 0;
}

function parseSecretKeys(secretKeysJson?: string | null) {
  if (!secretKeysJson) return [];

  try {
    const parsed = JSON.parse(secretKeysJson);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return [];
    }

    return Object.values(parsed).filter(
      (value): value is string =>
        typeof value === "string" && value.startsWith("sb_secret_"),
    );
  } catch {
    return [];
  }
}

export function isServiceRoleRequest(
  req: Request,
  serviceRoleKey?: string | null,
  secretKeysJson?: string | null,
) {
  const authorization = req.headers.get("Authorization");
  if (
    serviceRoleKey &&
    authorization &&
    constantTimeEqual(authorization, `Bearer ${serviceRoleKey}`)
  ) {
    return true;
  }

  const apiKey = req.headers.get("apikey");
  if (!apiKey) return false;

  return parseSecretKeys(secretKeysJson).some((secretKey) =>
    constantTimeEqual(apiKey, secretKey)
  );
}

export function shouldSkipPushEvent(eventType: string) {
  return noPushEventTypes.has(eventType);
}

/**
 * How long a push may wait for a phone that is off or offline. Firebase and
 * Apple keep it for weeks unless told otherwise, and these are true only for a
 * while: somebody who logged offline would be reminded when they reconnect.
 */
export function buildPushLifetime(
  data: Record<string, string>,
  now = Date.now(),
) {
  const hour = 60 * 60 * 1000;
  const endsAt = (
    {
      log_expense_reminder: now + hour,
      recurring_reminder: now + 12 * hour,
      bank_sign_in_required: now + 8 * hour,
      email_import_review_expiring: Date.parse(data.expires_at),
    } as Record<string, number>
  )[data.event_type];
  if (!(endsAt > now)) return null;
  const seconds = String(Math.floor((endsAt - now) / 1000));
  return {
    android: { ttl: `${seconds}s` },
    apnsHeaders: { "apns-expiration": String(Math.floor(endsAt / 1000)) },
    webpushHeaders: { TTL: seconds },
  };
}

export function buildFcmDeliveryContent(
  title: string,
  body: string,
  data: Record<string, string>,
  isWeb: boolean,
  imageUrl?: string,
) {
  if (!isWeb) {
    return {
      notification: {
        title,
        body,
        ...(imageUrl ? { image: imageUrl } : {}),
      },
      data,
    };
  }
  const webData: Record<string, string> = { ...data, title, body };
  const lifetime = buildPushLifetime(data);
  return {
    data: webData,
    webpush: {
      data: webData,
      ...(lifetime ? { headers: lifetime.webpushHeaders } : {}),
    },
  };
}

export function buildNotificationDeepLink(
  eventType: string,
  data: Record<string, string>,
): string {
  const appScheme = "moneko://";

  switch (eventType) {
    case "expense_added":
    case "expense_edited":
    case "income_added":
    case "income_edited":
    case "income_acknowledged":
      if (data.expense_id) return `${appScheme}expense/${data.expense_id}`;
      if (data.household_id) {
        return `${appScheme}household/${data.household_id}`;
      }
      break;
    case "expense_deleted":
    case "member_joined":
    case "member_left":
    case "member_removed":
    case "invite_accepted":
    case "member_reminded":
    case "settlement_completed":
    case "split_settled":
    case "transactions_logged":
      if (data.household_id) {
        return `${appScheme}household/${data.household_id}`;
      }
      break;
    case "budget_warn":
    case "budget_alert":
      return data.budget_id
        ? `${appScheme}budget/${data.budget_id}`
        : `${appScheme}pockets`;
    case "split_created":
      if (data.split_group_id || data.split_id) {
        return `${appScheme}split/${data.split_group_id || data.split_id}`;
      }
      if (data.household_id) {
        return `${appScheme}household/${data.household_id}/splits`;
      }
      break;
    case "invite_reminder_inviter":
      if (data.household_id) {
        return `${appScheme}household/${data.household_id}/settings?tab=2`;
      }
      break;
    case "invite_reminder_invitee":
      if (data.invite_token) {
        return `${appScheme}households/join?token=${
          encodeURIComponent(
            data.invite_token,
          )
        }`;
      }
      break;
    case "pockets_month_review":
      return `${appScheme}pockets`;
  }

  return `${appScheme}home`;
}

export function buildBudgetNudgeData(
  input: BudgetNudgeDataInput,
): Record<string, string> {
  const eventType = input.nudgeType === "warn" ? "budget_warn" : "budget_alert";
  return {
    event_type: eventType,
    type: "budget_nudge",
    nudge_type: input.nudgeType,
    household_id: input.householdId,
    budget_id: input.budgetId,
    currency: input.currency,
    spent_cents: String(input.spentCents),
    budget_cents: String(input.budgetCents),
    percentage_used: String(input.percentageUsed),
    deep_link: `moneko://budget/${input.budgetId}`,
    click_action: "FLUTTER_NOTIFICATION_CLICK",
  };
}
