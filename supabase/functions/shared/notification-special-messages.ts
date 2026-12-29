import { createNotificationTranslator } from "./notification-localization.ts";
import { formatMoneyNumber, getCurrencySymbol } from "./currency-symbols.ts";
import { PRICING_URL } from "./plus-entitlement.ts";

export function getSettlementNote(
  payload: Record<string, unknown>,
): string | null {
  const candidates = [
    payload.settlement_note,
    payload.message,
    payload.note,
    payload.settlement_message,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim().length > 0) {
      return candidate.trim();
    }
  }
  return null;
}

export function buildSpecialNotificationMessage(
  eventType:
    | "bank_sign_in_required"
    | "capture_plus_required"
    | "email_import_review_expiring"
    | "invite_reminder_inviter"
    | "invite_reminder_invitee"
    | "settlement_completed"
    | "split_settled",
  payload: Record<string, unknown>,
  language = "en",
): { title: string; body: string; data: Record<string, string> } {
  const { t } = createNotificationTranslator(language);
  const householdName =
    (payload.household_name || t("your household")) as string;
  switch (eventType) {
    // Without the bank's name, and without asking to sign in: this shows on a
    // locked phone, and a push that asks for a bank login reads like fraud.
    case "bank_sign_in_required":
      return {
        title: t("Reconnect your bank"),
        body: t(
          "The connection needs to be renewed so your transactions stay up to date.",
        ),
        data: {
          deep_link: `moneko://bank-connections?connection_id=${
            String(payload.connection_id || "")
          }`,
        },
      };

    case "email_import_review_expiring":
      return {
        title: t("Transactions waiting for your review"),
        body: t(
          "Some transactions from your email aren’t in Moneko yet. This review expires within a day.",
        ),
        data: {
          expires_at: String(payload.expires_at || ""),
          deep_link: `moneko://import-review/${String(payload.review_id || "")}`,
        },
      };

    case "capture_plus_required": {
      const captureSource = String(payload.capture_source || "");
      const feature = captureSource === "ios_wallet_shortcut"
        ? t("Apple Pay capture")
        : t("Notification capture");
      return {
        title: t("Moneko Plus required"),
        body:
          t`${feature} is available with an active Moneko Plus plan. Start a trial or subscribe to continue.`,
        data: {
          capture_source: captureSource,
          pricing_url: PRICING_URL,
          deep_link: PRICING_URL,
        },
      };
    }

    case "invite_reminder_inviter": {
      // Only what the inviter typed: never what the account behind it is called.
      const invitee = (payload.invited_email || t("Your invitee")) as string;
      const householdId = String(payload.household_id || "");
      return {
        title: t("Pending Invitation"),
        body: t`${invitee} hasn't joined ${householdName} yet`,
        data: {
          invite_id: String(payload.invite_id || ""),
          household_id: householdId,
          deep_link: `moneko://household/${householdId}/settings?tab=2`,
        },
      };
    }

    case "invite_reminder_invitee": {
      const inviterName = (payload.inviter_name || t("Someone")) as string;
      const inviteToken = String(payload.invite_token || "");
      const tier = Number(payload.reminder_tier);
      const [title, body] = tier === 3
        ? [
          t("Invitation Expiring Soon"),
          t`${inviterName} invited you to join "${householdName}"`,
        ]
        : tier === 2
        ? [
          t`${inviterName} is waiting`,
          t`Accept your invitation to ${householdName} on Moneko`,
        ]
        : [
          t`Invitation from ${inviterName}`,
          t`Join ${householdName} on Moneko to track finances together`,
        ];
      return {
        title,
        body,
        data: {
          invite_id: String(payload.invite_id || ""),
          invite_token: inviteToken,
          household_id: String(payload.household_id || ""),
          deep_link: `moneko://households/join?token=${
            encodeURIComponent(inviteToken)
          }`,
        },
      };
    }

    case "settlement_completed":
    case "split_settled": {
      const actorName = (payload.actor_name || t("Someone")) as string;
      const code = payload.currency as string | undefined;
      const symbol = getCurrencySymbol(code);
      const amountsBefore = payload.amounts_before &&
          typeof payload.amounts_before === "object" &&
          !Array.isArray(payload.amounts_before)
        ? payload.amounts_before as Record<string, unknown>
        : {};
      const youOweCents = Number(
        amountsBefore.you_owe_cents ?? payload.amount_cents ?? 0,
      );
      const youAreOwedCents = Number(
        amountsBefore.you_are_owed_cents ?? 0,
      );
      const netPayCents = Number(
        amountsBefore.net_pay_cents ??
          Math.max(youOweCents - youAreOwedCents, 0),
      );

      // First-person toward the recipient: actor settled with you
      const note = getSettlementNote(payload);
      const title = actorName;
      const baseBody = netPayCents > 0
        ? t`settled ${symbol}${
          formatMoneyNumber(netPayCents, code)
        } with you in ${householdName}`
        : t`settled up with you in ${householdName}`;
      const body = note ? `${baseBody}: ${note}` : baseBody;

      return {
        title,
        body,
        data: {
          household_id: String(payload.household_id || ""),
        },
      };
    }
  }
}
