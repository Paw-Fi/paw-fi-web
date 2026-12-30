// The yearly announcement: Moneko holds the receipt of the year. It shows one
// figure and what it is made of, then lines that are still open, and one button
// that leads to them. Nothing private is in the subject or in the preview, which
// a locked phone shows.
import { createEmailTranslator, type EmailContent } from "../automated-email-localization.ts";
import { escapeHtml } from "../email-utils.ts";
import { shareOut, sum } from "./maths.ts";
import { type Figure, receiptOf } from "./receipt.ts";
import type { YearReport } from "./report.ts";

const FONT =
  "ui-rounded,'SF Pro Rounded',Nunito,-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";
// The colours of the story. None is part of a gradient, so a mail app that makes
// an email dark changes text and background together.
const VIOLET = "#5B3DF0";
const YELLOW = "#FFD93A";
const INK = "#1D1733";
const SOFT = "#6A628A";
const PAPER = "#FFFFFF";
const PALE = "#DCD5F7";
/** For the parts of a figure, the largest first. */
const PARTS = [VIOLET, "#FF7F3F", "#2FB58A"];

const TABLE = 'role="presentation" cellpadding="0" cellspacing="0" border="0"';
/** Something drawn. Without this a line of text would make it higher. */
const DRAWN = "font-size:0;line-height:0;";

/** Outlook on Windows knows no max-width, so it gets a table of that width. */
const forOutlook = (html: string) => `<!--[if mso]>${html}<![endif]-->`;
/** What it cannot draw. */
const notForOutlook = (html: string) => `<!--[if !mso]><!-->${html}<!--<![endif]-->`;

/** The edge of one more slide below the first. */
const slideBehind = (color: string, width: number) => `
<tr><td align="center">
<table ${TABLE} width="${width}%"><tr><td height="11" bgcolor="${color}" style="background-color:${color};height:11px;border-radius:0 0 22px 22px;${DRAWN}">&nbsp;</td></tr></table>
</td></tr>`;

/**
 * The wavy edge of the receipt. As many as fit into one row, the rest is hidden.
 * They are backgrounds, so that a mail app darkens them like the paper itself.
 */
const PAPER_EDGE = `<div style="height:7px;overflow:hidden;text-align:justify;${DRAWN}">${
  `<span style="display:inline-block;width:14px;height:7px;border-radius:0 0 7px 7px;background-color:${PAPER};"></span> `
    .repeat(28)
}</div>`;

/**
 * Moneko and the confetti, a GIF that ends exactly on the edge of the receipt.
 * Outlook on Windows shows only its first moment. Emails that were sent need the
 * file too: a new version gets a new name, and this one stays where it is.
 */
export const YEAR_REVIEW_PICTURE =
  "https://firebasestorage.googleapis.com/v0/b/paw-fi-3c4f7.firebasestorage.app/o/email_template_photos%2Fyearly-report-moneko.gif?alt=media&token=9b4ed39a-d843-411c-9a3d-59080295d07e";
/**
 * Kept free until the picture is loaded, and for its link where pictures are
 * blocked. A height on the picture would be exact, but Yahoo distorts it then.
 */
const PICTURE_ROOM = "100px";

interface YearReviewEmailInput {
  report: YearReport;
  /** As stored for the account, for example "de" or "zh_TW". */
  language: string | null;
  link: string;
  unsubscribeLink: string;
}

export function yearReviewEmail(
  { report, language, link, unsubscribeLink }: YearReviewEmailInput,
): EmailContent {
  const { year } = report;
  const { t, locale } = createEmailTranslator(language);
  const { figure, open } = receiptOf(report, language);
  const style = styleFor(locale);

  const subject = t`Your ${year} in review is ready`;
  const title = t`Your ${year} in review`;
  const summary = t("Where your money went, what changed and what you can do next.");
  const button = t("View full report");
  const unsubscribe = t("Unsubscribe");
  const href = escapeHtml(link);

  const yellowYear = `<span style="color:${YELLOW};">${year}</span>`;
  // On the content as well, because Gmail drops the html element.
  const inLanguage = `lang="${locale}"${style.isUrdu ? ' dir="rtl"' : ""}`;

  return {
    subject,
    // The figures come last: test mode writes the beginning into the log.
    text: [
      title,
      summary,
      `${button}:\n${link}`,
      [
        ...(figure ? [[figure.label, figure.value]] : []),
        ...(figure?.parts ?? []).map(({ name, value }) => [name, value]),
        ...open.map((line) => [line, style.unknown]),
      ].map((line) => line.join(": ")).join("\n"),
      `${unsubscribe}:\n${unsubscribeLink}`,
    ].join("\n\n"),
    html: `<!DOCTYPE html>
<html ${inLanguage}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta name="supported-color-schemes" content="light dark">
<title>${escapeHtml(subject)}</title>
<style>
.page { background-color: #F3F0FF; }
.small a { color: ${SOFT}; }
@media (prefers-color-scheme: dark) {
  .page { background-color: #0D0A1A !important; }
  .small a { color: #A39CC0 !important; }
}
@media (max-width: 374px) {
  .slide { padding: 24px 14px 16px !important; }
  .paper { padding: 18px 12px 10px !important; }
}
@media (max-width: 340px) {
  .part { font-size: 14px !important; }
}
</style>
</head>
<body class="page" style="margin:0;padding:0;-webkit-text-size-adjust:100%;">
<div style="display:none;max-height:0;overflow:hidden;mso-hide:all;">${escapeHtml(summary)}${
      "&#8199;&#65279;&#847; ".repeat(60)
    }</div>
<table ${TABLE} class="page" width="100%">
<tr><td align="center" style="padding:16px 12px 32px;">
${forOutlook(`<table ${TABLE} width="440"><tr><td>`)}
<table ${TABLE} ${inLanguage} width="100%" style="max-width:440px;">
<tr><td class="slide" bgcolor="${VIOLET}" style="background-color:${VIOLET};border-radius:32px;padding:26px 24px 24px;">
<h1 style="margin:0;text-align:center;word-break:keep-all;${
      style.text(30, 1.12)
    }font-weight:800;color:#FFFFFF;">${escapeHtml(title).replace(String(year), yellowYear)}</h1>
<a href="${href}" style="display:block;min-height:${PICTURE_ROOM};color:#FFFFFF;"><img src="${
      escapeHtml(YEAR_REVIEW_PICTURE)
    }" width="392" alt="${
      escapeHtml(button)
    }" style="display:block;width:100%;height:auto;border:0;text-align:center;font-family:${FONT};font-size:15px;line-height:${PICTURE_ROOM};"></a>
<table ${TABLE} width="100%"><tr><td class="paper" bgcolor="${PAPER}" style="background-color:${PAPER};padding:20px 16px 12px;">${
      [figure && figureHtml(figure, style), openLinesHtml(open, href, style)]
        .filter(Boolean)
        .join(
          `<table ${TABLE} width="100%"><tr><td style="padding-bottom:10px;border-top:2px dashed ${PALE};${DRAWN}">&nbsp;</td></tr></table>`,
        )
    }</td></tr></table>
${notForOutlook(PAPER_EDGE)}
<table ${TABLE} width="100%" style="margin-top:20px;">
<tr><td align="center" bgcolor="${YELLOW}" style="background-color:${YELLOW};border-radius:999px;mso-padding-alt:17px 12px;">
<a href="${href}" style="display:block;padding:17px 12px;font-family:${FONT};font-size:19px;line-height:26px;font-weight:800;color:${INK};text-decoration:none;border-radius:999px;">${
      escapeHtml(button)
    }</a>
</td></tr>
</table>
</td></tr>${slideBehind("#FCD824", 84)}${slideBehind("#8FD8BC", 70)}
<tr><td align="center" class="small" style="padding:24px 12px 0;font-family:${FONT};font-size:13px;line-height:1.6;">
<a href="${escapeHtml(unsubscribeLink)}" style="text-decoration:underline;">${
      escapeHtml(unsubscribe)
    }</a>
</td></tr>
</table>
${forOutlook("</td></tr></table>")}
</td></tr>
</table>
</body>
</html>`,
  };
}

type Style = ReturnType<typeof styleFor>;

function styleFor(locale: string) {
  const isUrdu = locale === "ur";
  return {
    isUrdu,
    start: isUrdu ? "right" : "left",
    end: isUrdu ? "left" : "right",
    unknown: isUrdu ? "\u061F" : "?",
    // Apple writes Urdu in Nastaliq: its letters join, and its lines are high.
    text: (size: number, height: number) =>
      `font-family:${FONT};font-size:${size}px;line-height:${isUrdu ? 1.8 : height};`,
  };
}

/** The figure, a bar of its parts and one line for each of them. */
function figureHtml({ label, value, parts, rest }: Figure, style: Style): string {
  // As large as it fits on a phone of 320 pixels. Words may take two lines.
  const fit = (text: string) => Math.floor(212 / widthOf(text));
  const size = Math.min(46, Math.max(28, fit(value)), ...value.split(" ").map(fit));
  const heading = `<p style="margin:0;text-align:center;${
    style.text(15, 1.35)
  }font-weight:600;color:${SOFT};">${inlineHtml(label)}</p>
<p style="margin:2px 0 14px;text-align:center;${
    style.text(size, 1.15)
  }font-weight:800;color:${VIOLET};">${inlineHtml(value)}</p>`;
  if (!parts.length) return heading;

  const block = (color: string, more: string) =>
    `<td bgcolor="${color}" height="12" style="background-color:${color};height:12px;${more}${DRAWN}">&nbsp;</td>`;
  // Where more was refunded than spent, there is nothing to draw.
  const shares = shareOut(
    [...parts.map((part) => part.cents), rest].map((c) => Math.max(0, c)),
    100,
  );
  const bar = shares.map((share, i) =>
    share > 0 ? block(i < parts.length ? PARTS[i]! : PALE, `width:${share}%;`) : ""
  );
  // A long amount leaves the name beside it enough room for whole words.
  const amountSize = Math.min(16, ...parts.map((part) => Math.floor(134 / widthOf(part.value))));
  const lines = parts.map((part, i) =>
    `<tr>
<td width="20" style="min-width:20px;${DRAWN}"><table ${TABLE}><tr>${
      block(PARTS[i]!, "width:12px;min-width:12px;border-radius:4px;")
    }</tr></table></td>
<td class="part" style="padding:6px 0;word-break:break-word;-webkit-hyphens:auto;hyphens:auto;${
      style.text(16, 1.4)
    }font-weight:600;color:${INK};">${inlineHtml(part.name)}</td>
<td class="part" align="${style.end}" style="padding:6px 0;padding-${style.start}:10px;white-space:nowrap;${
      style.text(amountSize, 1.4)
    }font-weight:700;color:${INK};">${inlineHtml(part.value)}</td>
</tr>`
  );
  return `${heading}
<div style="border-radius:6px;overflow:hidden;"><table ${TABLE} width="100%"><tr>${
    bar.join("")
  }</tr></table></div>
<table ${TABLE} width="100%" style="margin:8px 0 14px;">${lines.join("\n")}</table>`;
}

/** What is still open. A tap on the question mark leads to the answer. */
const openLinesHtml = (lines: string[], href: string, style: Style): string =>
  lines.length
    ? `<table ${TABLE} width="100%">${
      lines.map((line) =>
        `<tr><td><a href="${href}" style="display:block;padding:6px 0;${
          style.text(16, 1.625)
        }font-weight:600;color:${INK};text-decoration:none;">${
          escapeHtml(line)
        } <span style="float:${style.end};width:26px;height:26px;border-radius:13px;background-color:#EBE6FF;text-align:center;font-size:16px;line-height:26px;font-weight:800;color:${VIOLET};">${style.unknown}</span></a></td></tr>`
      ).join("\n")
    }</table>`
    : "";

/** Not every mail app knows the characters that keep a name in order. */
const inlineHtml = (text: string): string =>
  escapeHtml(text)
    .replaceAll("\u2068", '<span dir="auto">')
    .replaceAll("\u2066", '<span dir="ltr">')
    .replaceAll("\u2069", "</span>");

/** How wide it is in bold, roughly: East Asian letters are square. */
const widthOf = (text: string): number =>
  sum(
    [...text].map((letter) =>
      letter >= "\u2060" && letter <= "\u2069" ? 0 : letter > "\u2e7f" ? 1 : 0.6
    ),
  );
