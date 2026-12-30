import { cleanName, cleanPersonName, type NotificationCopy } from "./notification-copy.ts";
import { PRICING_URL } from "./plus-entitlement.ts";

/** Pushes about the account, its connections and invitations. */
export function buildSpecialNotificationMessage(
  eventType:
    | "bank_sign_in_required"
    | "capture_plus_required"
    | "capture_ai_off"
    | "email_import_review_expiring"
    | "invite_reminder_inviter"
    | "invite_reminder_invitee",
  payload: Record<string, unknown>,
  { t }: NotificationCopy,
  space: string,
): { title: string; body: string; data: Record<string, string> } {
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
        title: t("A payment wasn’t added"),
        body: t`${feature} needs Moneko Plus. You can still add the payment yourself.`,
        data: {
          capture_source: captureSource,
          pricing_url: PRICING_URL,
          deep_link: PRICING_URL,
        },
      };
    }

    // What was sent may not have been a payment, so it does not say so.
    case "capture_ai_off":
      return {
        title: t("Notification capture is paused"),
        body: t(
          "Moneko reads notifications with AI, and AI is turned off. You can turn it on in Settings, or add your payments yourself.",
        ),
        data: {},
      };

    case "invite_reminder_inviter": {
      // Only what the inviter typed: never what the account behind it is called.
      const invitee = cleanName(payload.invited_email) ?? t("Your invitee");
      const householdId = String(payload.household_id || "");
      return {
        title: t("Your invitation is still open"),
        body: t`${invitee} hasn’t joined ${space} yet.`,
        data: {
          invite_id: String(payload.invite_id || ""),
          household_id: householdId,
          deep_link: `moneko://household/${householdId}/settings?tab=2`,
        },
      };
    }

    case "invite_reminder_invitee": {
      const inviter = cleanPersonName(payload.inviter_name) ?? t("Someone");
      const inviteToken = String(payload.invite_token || "");
      const tier = Number(payload.reminder_tier);
      const [title, body] =
        tier === 3
          ? [
              t("Your invitation expires soon"),
              t`${inviter} invited you to join ${space}.`,
            ]
          : tier === 2
            ? [
                t`Your invitation from ${inviter} is still open`,
                t`You can join ${space} whenever you’re ready.`,
              ]
            : [
                t`Invitation from ${inviter}`,
                t`Join ${space} on Moneko to track shared expenses together.`,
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
  }
}
