import {
  createNotificationTranslator,
  localizeNotificationCategory,
} from "./notification-localization.ts";
import { formatLocalizedMoney } from "./currency-symbols.ts";
import { getLocalDate } from "./timezone.ts";

export interface RecurringReminderNotification {
  title: string;
  body: string;
  data: Record<string, string>;
}

/** What the apps call a series: its description, else its category. */
function nameOf(description: unknown, category: unknown, language: string) {
  const text = typeof description === "string" ? description.trim() : "";
  const key = typeof category === "string" ? category.trim() : "";
  return text || localizeNotificationCategory(key, language) ||
    key.charAt(0).toUpperCase() + key.slice(1);
}

/** Cut between letters as people see them: no lost vowel sign, no half emoji. */
function shorten(text: string, length: number, locale: string) {
  const letters = [...new Intl.Segmenter(locale).segment(text)];
  return letters.length > length
    ? `${text.slice(0, letters[length - 1].index).trimEnd()}…`
    : text;
}

export function buildRecurringReminderNotification(
  payload: Record<string, unknown>,
  now = new Date(),
  language = "en",
  timezone?: string | null,
): RecurringReminderNotification {
  const { t, locale } = createNotificationTranslator(language);
  // What it is still about, with names: from recurring_reminder_payments_v1.
  const payments: Record<string, unknown>[] = Array.isArray(payload.payments)
    ? payload.payments
    : [payload];
  const [first] = payments;
  const expenseId = String(first.expense_id || "");
  const occurrenceDate = String(first.occurrence_date || "");
  const deepLink = `moneko://recurring/${expenseId}?occurrence_date=${
    encodeURIComponent(occurrenceDate)
  }`;

  if (payload.phase === "overdue") {
    // Everything that is late, once a day. A lock screen has room for about four
    // names, and "1 more" would take as much of it as the name itself.
    const names = [
      ...new Set(
        payments.map(({ name, category }) => nameOf(name, category, language)),
      ),
    ].filter(Boolean);
    const listed = names
      .slice(0, names.length > 4 ? 3 : 4)
      .map((name) => shorten(name, 40, locale));
    if (names.length > listed.length) {
      listed.push(t`${names.length - listed.length} more`);
    }
    return {
      title: t("Still to confirm"),
      body: new Intl.ListFormat(locale).format(listed) ||
        t("Recurring reminder"),
      data: payments.length > 1
        ? { phase: "overdue", deep_link: "moneko://recurring" }
        : {
          expense_id: expenseId,
          occurrence_date: occurrenceDate,
          phase: "overdue",
          deep_link: deepLink,
        },
    };
  }

  // "tomorrow": calendar days from the recipient's today.
  const day = (date: string) => Date.parse(`${date}T00:00:00Z`) / 86_400_000;
  const days = day(occurrenceDate) - day(getLocalDate(timezone, now));
  const when = Number.isNaN(days)
    ? t("soon")
    : new Intl.RelativeTimeFormat(locale, { numeric: "auto" })
      .format(days, "day");

  if (payload.is_reminder === true) {
    // A nonfinancial reminder: its own description is the clearest title.
    return {
      title: shorten(nameOf(first.name, "", language), 120, locale) ||
        t("Recurring reminder"),
      body: t`Due ${when}`,
      data: {
        expense_id: expenseId,
        occurrence_date: occurrenceDate,
        deep_link: deepLink,
      },
    };
  }

  const isIncome = payload.type === "income";
  const category = String(payload.category || "");
  const cents = Number(payload.amount_cents ?? 0);
  const currency = typeof payload.currency === "string" ? payload.currency : "";
  const amount = formatLocalizedMoney(cents, currency, locale);

  return {
    title: shorten(nameOf(first.name, category, language), 120, locale) ||
      (isIncome ? t("Income") : t("Expense")),
    body: isIncome
      ? t`Expected ${when} · ${amount}`
      : t`Due ${when} · ${amount}`,
    data: {
      expense_id: expenseId,
      occurrence_date: occurrenceDate,
      type: isIncome ? "income" : "expense",
      category,
      amount: String(cents),
      currency,
      deep_link: deepLink,
    },
  };
}
