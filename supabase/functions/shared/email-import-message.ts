import { createNotificationTranslator } from "./notification-localization.ts";

/**
 * The push after an emailed file was read. Numbers stand after a colon: that
 * reads right for one and for many in every language. `isIncomplete`: a file or
 * a row was not imported. That is no alarm, it may be the logo in a signature.
 */
export function emailImportMessage(
  {
    savedCount,
    reviewCount = 0,
    isIncomplete = false,
  }: {
    savedCount: number;
    reviewCount?: number;
    isIncomplete?: boolean;
  },
  language: unknown = "en",
) {
  const { t, locale } = createNotificationTranslator(language);
  const [saved, waiting] = [savedCount, reviewCount].map((count) =>
    count.toLocaleString(locale)
  );
  if (reviewCount > 0) {
    return {
      title: t("Action needed: review your import"),
      body:
        savedCount > 0
          ? t`Transactions added: ${saved}. Waiting for your review: ${waiting}.`
          : t`Transactions waiting for your review: ${waiting}.`,
    };
  }
  let body = t`Transactions added: ${saved}.`;
  if (isIncomplete) {
    body = t`Transactions added: ${saved}. The email from Moneko lists what was not imported.`;
  } else if (savedCount === 0) {
    body = t("Everything was already in Moneko, so nothing was added twice.");
  }
  return { title: t("Email import completed"), body };
}
