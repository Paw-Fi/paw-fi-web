// The mails about shared subscription access. They bring the mail layout and
// the mail texts of every language, which most joins never need.
import {
  createEmailTranslator,
  type LocalizedEmailContent,
  withEmailLocalization,
} from "../shared/automated-email-localization.ts";
import { htmlToText } from "../shared/email-html-to-text.ts";
import {
  baseTemplate,
  mobileDownloadCtasHtml,
  renderFooter,
} from "../shared/email-layout.ts";
import { escapeHtml, sanitizeSubject } from "../shared/email-utils.ts";
import { HOUSEHOLD_SUBSCRIPTION_GRANT_LIMIT } from "../shared/household-subscription-sharing.ts";

export function buildInviterSubscriptionBindingEmail(data: {
  inviterName: string;
  inviteeName: string;
  householdName: string;
  planName: string;
  grantedUserCount: number;
  remainingGrantCount: number;
  grantOwnerName: string;
  isInviterGrantOwner: boolean;
  isOwnerTrialing: boolean;
}, language = "en"): LocalizedEmailContent {
  const { t, h } = createEmailTranslator(language);

  const ownershipText = data.isInviterGrantOwner
    ? t("your subscription")
    : t`${escapeHtml(data.grantOwnerName)}'s subscription`;
  const remainingText = data.remainingGrantCount === 1
    ? t("1 more person")
    : t`${data.remainingGrantCount} more people`;
  const content = h`
    <h1 class="title">${escapeHtml(data.inviteeName)} joined ${
    escapeHtml(
      data.householdName,
    )
  }</h1>
    <p class="subtitle">${escapeHtml(data.inviteeName)} now has ${
    escapeHtml(
      data.planName,
    )
  } access through ${ownershipText}.</p>
    <p>Your household is using <strong>${data.grantedUserCount}/${HOUSEHOLD_SUBSCRIPTION_GRANT_LIMIT}</strong> shared subscription seats.</p>
    <p>You can still share subscription access with <strong>${
    escapeHtml(
      remainingText,
    )
  }</strong> on the current plan.</p>
    ${
    data.isOwnerTrialing
      ? h`
      <p>${
        escapeHtml(data.inviteeName)
      }'s subscription is linked to yours. When you upgrade to Moneko Plus, they'll automatically share your upgraded plan.</p>
    `
      : ""
  }
    <hr style="border: none; border-top: 1px solid #E5E7EB; margin: 28px 0;" />
    <p><strong>FAQ: What if I invite more than ${HOUSEHOLD_SUBSCRIPTION_GRANT_LIMIT} users?</strong></p>
    <p>You can invite unlimited people to your household, but only ${HOUSEHOLD_SUBSCRIPTION_GRANT_LIMIT} users can share subscription access with your current plan. Additional members can still join the household; they just keep their own subscription status.</p>
    <p>The Moneko Team</p>
  `;

  return withEmailLocalization({
    html: baseTemplate(
      content,
      renderFooter({
        customReason: t(
          "You're receiving this email because a household member joined and received shared subscription access.",
        ),
      }, language),
      language,
    ),
    text: htmlToText(content),
    subject: sanitizeSubject(
      t`${data.inviteeName} joined ${data.householdName} on Moneko`,
    ),
  }, (locale) => buildInviterSubscriptionBindingEmail(data, locale));
}

export function buildInviteeSubscriptionBindingEmail(data: {
  inviteeName: string;
  householdName: string;
  planName: string;
  grantOwnerName: string;
}, language = "en"): LocalizedEmailContent {
  const { t, h } = createEmailTranslator(language);

  const content = h`
    <h1 class="title">Your ${escapeHtml(data.planName)} access is ready</h1>
    <p class="subtitle">Hi ${
    escapeHtml(
      data.inviteeName,
    )
  }, your subscription access is now bound to ${
    escapeHtml(
      data.grantOwnerName,
    )
  }'s ${escapeHtml(data.planName)} plan through ${
    escapeHtml(
      data.householdName,
    )
  }.</p>
    <p>Enjoy your Plus benefits in the Moneko app, including WhatsApp and Telegram integrations, email receipt capture, Apple Pay and Android notification capture, and bank sync for US and Canada banks.</p>
    ${mobileDownloadCtasHtml(language)}
    <p>If you have any questions, just reply to this email and our support team will help.</p>
    <p>The Moneko Team</p>
  `;

  return withEmailLocalization({
    html: baseTemplate(
      content,
      renderFooter({
        customReason: t(
          "You're receiving this email because you joined a household with shared subscription access.",
        ),
      }, language),
      language,
    ),
    text: htmlToText(content),
    subject: sanitizeSubject(t`Your ${data.planName} access is ready`),
  }, (locale) => buildInviteeSubscriptionBindingEmail(data, locale));
}
