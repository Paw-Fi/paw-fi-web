import { createNotificationTranslator } from "./notification-localization.ts";

/**
 * The reminder to log an expense, for log_expense_reminder_need_v1: "first" for
 * a new account without an entry, "lapsed" for somebody who stopped logging.
 *
 * One text per step, so nobody reads the same one twice. Moneko only knows that
 * nothing was added, so no text says that they spent or forgot something, and
 * the push carries nothing they once logged.
 */
export function buildLogExpenseReminderMessage(
  payload: Record<string, unknown>,
  language = "en",
) {
  const { t } = createNotificationTranslator(language);
  const step = Number(payload.step);
  const [title, body] =
    payload.kind === "first"
      ? step === 2
        ? [
            t("Want to give it a try?"),
            t(
              "Add one expense to see where your money goes. We won’t remind you again until you do.",
            ),
          ]
        : [
            t("Start with one expense"),
            t("Add something you bought recently. A few words are enough."),
          ]
      : step === 3
        ? [
            t("Pick up where you left off"),
            t(
              "Add your latest expense whenever you’re ready. We won’t remind you again until you do.",
            ),
          ]
        : step === 2
          ? [
              t("Ready for a quick update?"),
              t(
                "Start with your latest expense and update the rest whenever you’re ready.",
              ),
            ]
          : [
              t("Anything to add?"),
              t("Add any recent spending to keep your overview current."),
            ];

  return { title, body, data: { deep_link: "moneko://expenses/log" } };
}
