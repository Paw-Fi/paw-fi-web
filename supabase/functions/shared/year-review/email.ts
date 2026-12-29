// The yearly announcement: the first slide of the story, with one button. No
// name, no amount and nothing from the review: all of that would sit in an
// inbox, a preview or a notification.
import { createEmailTranslator, type EmailContent } from "../automated-email-localization.ts";
import { resolveEmailLanguage } from "../email-language.ts";
import { escapeHtml } from "../email-utils.ts";
import { EMAIL_PICTURE } from "./email-picture.ts";

const FONT =
  "ui-rounded,'SF Pro Rounded',Nunito,-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";
/** The same slide in light and dark mode, in the colours of the story. */
const NIGHT = "#1A1340";
const VIOLET = "#5B3DF0";

/** Outlook on Windows knows no max-width, so it gets a table of that width. */
const forOutlook = (html: string) => `<!--[if mso]>${html}<![endif]-->`;

/** Some mail apps recolour a background in dark mode, but never a gradient. */
const paint = (color: string) =>
  `background-color:${color};background-image:linear-gradient(${color},${color});`;

/** The edge of one more slide below the first. */
const slideBehind = (color: string, width: number) => `
<tr><td align="center">
<table role="presentation" width="${width}%" cellpadding="0" cellspacing="0" border="0">
<tr><td height="11" bgcolor="${color}" style="${paint(color)}height:11px;border-radius:0 0 22px 22px;font-size:0;line-height:0;">&nbsp;</td></tr>
</table>
</td></tr>`;

interface YearReviewEmailInput {
  year: number;
  /** As stored for the account, for example "de" or "zh_TW". */
  language: string | null;
  link: string;
  unsubscribeLink: string;
}

/**
 * The picture travels with the email. Many mail apps do not load pictures from
 * the web until they are asked to, and this email is mostly picture.
 */
export const YEAR_REVIEW_PICTURE = {
  filename: "moneko.png",
  content: EMAIL_PICTURE,
  content_type: "image/png",
  content_id: "moneko-year",
};

export function yearReviewEmail(
  { year, language: stored, link, unsubscribeLink }: YearReviewEmailInput,
): EmailContent {
  const language = resolveEmailLanguage(stored);
  const { t } = createEmailTranslator(language);
  const isUrdu = language === "ur";

  const subject = t`Your ${year} in review is ready`;
  const title = t`Your ${year} in review`;
  // The longest word fits on a phone of 320 pixels; in German it has 15 letters.
  const longestWord = Math.max(...title.split(" ").map((word) => word.length));
  const titleSize = Math.min(40, Math.floor(460 / longestWord));
  // Apple writes Urdu in Nastaliq: its letters join, and its lines are high.
  const titleLines = isUrdu
    ? "font-size:32px;line-height:1.75;"
    : `font-size:${titleSize}px;line-height:1.06;letter-spacing:-0.5px;`;
  const summary = t(
    "Where your money went, what changed and what you can do next.",
  );
  const button = t("View my year");
  const unsubscribe = t("Unsubscribe");
  const picture = t("Moneko, the black kitten, presents the slides of your year");
  const href = escapeHtml(link);
  const yellowYear = `<span style="color:#FCE24A;">${year}</span>`;

  return {
    subject,
    text: [
      title,
      summary,
      `${button}:\n${link}`,
      `${unsubscribe}:\n${unsubscribeLink}`,
    ].join("\n\n"),
    html: `<!DOCTYPE html>
<html lang="${language}"${isUrdu ? ' dir="rtl"' : ""}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta name="supported-color-schemes" content="light dark">
<title>${escapeHtml(subject)}</title>
<style>
.page { background-color: #F3F0FF; }
.small a { color: #6A628A; }
@media (prefers-color-scheme: dark) {
  .page { background-color: #0D0A1A !important; }
  .small a { color: #A39CC0 !important; }
}
</style>
</head>
<body class="page" style="margin:0;padding:0;-webkit-text-size-adjust:100%;">
<div style="display:none;max-height:0;overflow:hidden;mso-hide:all;">${escapeHtml(summary)}${"&#8199;&#65279;&#847; ".repeat(60)}</div>
<table role="presentation" class="page" width="100%" cellpadding="0" cellspacing="0" border="0">
<tr><td align="center" style="padding:16px 12px 32px;">
${forOutlook('<table role="presentation" width="440" cellpadding="0" cellspacing="0" border="0"><tr><td>')}
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:440px;">
<tr><td bgcolor="${NIGHT}" style="${paint(NIGHT)}border-radius:32px 32px 0 0;font-size:0;line-height:0;">
<a href="${href}"><img src="cid:${YEAR_REVIEW_PICTURE.content_id}" width="440" alt="${escapeHtml(picture)}" style="display:block;width:100%;height:auto;border:0;border-radius:32px 32px 0 0;font-family:${FONT};font-size:15px;line-height:1.4;color:#FFFFFF;"></a>
</td></tr>
<tr><td bgcolor="${VIOLET}" style="${paint(VIOLET)}border-radius:0 0 32px 32px;padding:26px 24px 24px;">
<h1 style="margin:0;word-break:keep-all;font-family:${FONT};${titleLines}font-weight:800;color:#FFFFFF;">${escapeHtml(title).replace(String(year), yellowYear)}</h1>
<p style="margin:12px 0 0;word-break:keep-all;font-family:${FONT};font-size:17px;line-height:${isUrdu ? 1.9 : 1.4};color:#E6E0FF;">${escapeHtml(summary)}</p>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-top:22px;">
<tr><td align="center" bgcolor="#FFFFFF" style="${paint("#FFFFFF")}border-radius:999px;mso-padding-alt:17px 24px;">
<a href="${href}" style="display:block;padding:17px 24px;font-family:${FONT};font-size:19px;line-height:24px;font-weight:800;color:#3A20B8;text-decoration:none;border-radius:999px;">${escapeHtml(button)}</a>
</td></tr>
</table>
</td></tr>${slideBehind("#FCD824", 84)}${slideBehind("#8FD8BC", 70)}
<tr><td align="center" class="small" style="padding:24px 12px 0;font-family:${FONT};font-size:13px;line-height:1.6;">
<a href="${escapeHtml(unsubscribeLink)}" style="text-decoration:underline;">${escapeHtml(unsubscribe)}</a>
</td></tr>
</table>
${forOutlook("</td></tr></table>")}
</td></tr>
</table>
</body>
</html>`,
  };
}
