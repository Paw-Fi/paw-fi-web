// The mail itself, apart from the token and address checks: it brings the mail
// layout and the mail texts of every language, which only sending one needs.
import {
  type LocalizedEmailContent,
  withEmailLocalization,
} from "./automated-email-localization.ts";
import { createEmailTranslator } from "./automated-email-localization.ts";
import { baseTemplate, renderButton, renderFooter } from "./email-layout.ts";
import { escapeHtml } from "./email-utils.ts";

export function buildSenderVerificationEmail(
  params: {
    accountEmail: string;
    token: string;
  },
  language = "en",
): LocalizedEmailContent {
  const { t, h } = createEmailTranslator(language);
  const appUrl = `moneko://verify-email-sender#${params.token}`;
  const browserUrl = `https://moneko.io/verify-email-sender#${params.token}`;
  const safeBrowserUrl = escapeHtml(browserUrl);
  const browserHelp = t(
    "Not working? Copy and paste this link into your browser.",
  );

  const text =
    t`Confirm this email as a receipt sender for your Moneko account (${params.accountEmail}).\n\n` +
    t`Open this link to verify automatically in Moneko:\n${appUrl}\n\n` +
    `${browserHelp}\n${browserUrl}\n\n` +
    t(
      "Open this email on a device with Moneko installed. If your email app blocks the button, open the link in your browser and allow it to launch Moneko.\n\n",
    ) +
    t(
      "This link expires in 24 hours. Forwarded receipts will be imported into every enabled account you authorize that has active Plus access.\n\n",
    ) +
    t(
      "If you didn't request this, ignore this email. No new sender authorization is active until you verify.",
    );
  return withEmailLocalization(
    {
      subject: t("Verify your receipt sender for Moneko"),
      text,
      html: baseTemplate(
        h`<h1 class="title">Verify your receipt sender</h1>
      <p>Authorize this mailbox for your Moneko account <strong>${escapeHtml(
        params.accountEmail,
      )}</strong>.</p>
      ${renderButton(t("Verify in Moneko"), appUrl)}
      <p>${escapeHtml(browserHelp)}<br>
      <a href="${safeBrowserUrl}" style="overflow-wrap:anywhere;word-break:break-word;"><bdi>${safeBrowserUrl}</bdi></a></p>
      <p>Open this email on a device with Moneko installed. If your email app blocks the button, open the link in your browser and allow it to launch Moneko.</p>
      <p>This link expires in 24 hours. Forwarded receipts will be imported into every enabled account you authorize that has active Plus access.</p>
      <p>If you didn't request this, ignore this email. No new authorization is active until you verify.</p>`,
        renderFooter(
          {
            customReason: t(
              "You're receiving this email because a request was made to authorize this mailbox as a Moneko receipt sender.",
            ),
          },
          language,
        ),
        language,
      ),
    },
    (locale) => buildSenderVerificationEmail(params, locale),
  );
}
