import { createNotificationCopy } from "./notification-copy.ts";

/** Two of the importer's reasons speak of a "job". People read these instead. */
const plainReasons: Record<string, string> = {
  "Processing stopped. Open Import Data and retry this job to resume safely. Previously saved transactions are protected.":
    "The import stopped partway. Open Import Data and try again to continue. Transactions already saved stay as they are.",
  "Processing was interrupted. Open Import Data and retry this job.":
    "The import was interrupted. Open Import Data to try again.",
};

export function fileImportMessage(
  payload: Record<string, unknown>,
  language = "en",
) {
  const { t, locale, sentences } = createNotificationCopy(language);
  if (payload.status === "processing") {
    return {
      title: t("Your file import has started"),
      body: t("You can close the app. Moneko will let you know when it’s done."),
    };
  }
  if (payload.status === "completed") {
    return {
      title: t("Your file import is done"),
      body: sentences(
        t`Transactions added: ${Number(payload.imported)}.`,
        Number(payload.skipped) > 0 &&
          t`Rows skipped: ${Number(payload.skipped)}.`,
      ),
    };
  }
  // The importer writes its reason in English. One without a translation would
  // mix two languages, so then the push only says where to look.
  const stored = typeof payload.message === "string" ? payload.message : "";
  const reason = plainReasons[stored] ?? stored;
  const localReason = t(reason);
  return {
    title: t("Your file import didn’t finish"),
    body:
      reason && (locale === "en" || localReason !== reason)
        ? localReason
        : t("Open Import Data to see what happened and how to continue."),
  };
}
