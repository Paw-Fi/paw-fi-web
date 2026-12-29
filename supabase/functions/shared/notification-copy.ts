import { formatLocalizedMoney } from "./currency-symbols.ts";
import {
  createNotificationTranslator,
  localizeNotificationCategory,
} from "./notification-localization.ts";
import { getLocalDate } from "./timezone.ts";

/** What producers write when they do not know a name. Never shown as is. */
const unknownNames = ["someone", "a member", "your household"];

/**
 * A stored name on one line, or null when there is none to show. A long one is
 * cut between letters as people see them: no lost vowel sign, no half emoji.
 */
export function cleanName(value: unknown, maxLength = 60): string | null {
  if (typeof value !== "string") return null;
  const name = value
    .split("\n")
    .map((line) => line.trim())
    .join(" ")
    .trim();
  if (!name || unknownNames.includes(name.toLowerCase())) return null;
  const letters = [...new Intl.Segmenter().segment(name)];
  return letters.length <= maxLength
    ? name
    : name.slice(0, letters[maxLength - 1].index).trimEnd() + "…";
}

/** A member's name. An address is not one: only what stands before the "@". */
export function cleanPersonName(value: unknown): string | null {
  const name = cleanName(value);
  return name?.includes("@") ? cleanName(name.split("@")[0]) : name;
}

function readsRightToLeft(value: string): boolean {
  return [...value].some((letter) => {
    const code = letter.codePointAt(0)!;
    return (
      (code >= 0x0590 && code <= 0x08ff) ||
      (code >= 0xfb1d && code <= 0xfdff) ||
      (code >= 0xfe70 && code <= 0xfeff)
    );
  });
}

/**
 * Everything a push needs to say something in the recipient's language: the
 * translator, amounts and days as it writes them, and one wording out of several
 * that mean the same.
 */
export function createNotificationCopy(
  language: unknown,
  {
    eventId,
    now = new Date(),
    timezone,
  }: {
    /** Picks the wording: a retry says exactly what the first attempt said. */
    eventId?: string | null;
    now?: Date;
    timezone?: string | null;
  } = {},
) {
  const { t: translate, locale } = createNotificationTranslator(language);
  const isChinese = locale.startsWith("zh");

  // Names and amounts keep their own reading direction inside the sentence. A
  // list already did that for each name; its order is that of the sentence.
  const isolate = (value: unknown) => {
    const text = String(value);
    return !text.includes("\u2068") &&
      (locale === "ur" || readsRightToLeft(text))
      ? `\u2068${text}\u2069`
      : text;
  };
  const t = (source: string | TemplateStringsArray, ...values: unknown[]) =>
    translate(source, ...values.map(isolate));

  const date = (value: unknown) => {
    const parsed = new Date(`${String(value ?? "")}T00:00:00Z`);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  };
  const today = getLocalDate(timezone, now);

  // Thai puts only a space in between, where names of two words would merge.
  const separator = new Intl.ListFormat(locale).formatToParts([
    "a",
    "b",
    "c",
  ])[1].value;
  const listSeparator = separator.trim() ? separator : ", ";

  return {
    t,
    locale,

    pick<T>(wordings: readonly T[]): T {
      if (!eventId) return wordings[0];
      let hash = 0x811c9dc5;
      for (const letter of eventId) {
        hash = Math.imul(hash ^ letter.codePointAt(0)!, 0x01000193);
      }
      return wordings[(hash >>> 0) % wordings.length];
    },

    /** The label the apps show; a category somebody made keeps its own words. */
    category(value: unknown): string | null {
      const name = cleanName(value);
      return (
        name &&
        (localizeNotificationCategory(name, locale) ??
          name
            .replaceAll("_", " ")
            .split(" ")
            .map(
              (word) =>
                word.charAt(0).toLocaleUpperCase(locale) + word.slice(1),
            )
            .join(" "))
      );
    },

    /** "€12.99", "12,99 €". Null without an amount or currency. */
    amount(cents: unknown, currency: unknown): string | null {
      const value = Number(cents ?? Number.NaN);
      const code = String(currency ?? "").trim();
      return Number.isFinite(value) && code
        ? formatLocalizedMoney(value, code, locale)
        : null;
    },

    percent: (value: unknown): string | null =>
      typeof value === "number"
        ? new Intl.NumberFormat(locale, { style: "percent" }).format(
            value / 100,
          )
        : null,

    /** Calendar days from the recipient's today; null without a valid date. */
    daysUntil(value: unknown): number | null {
      const day = date(value);
      return (
        day && Math.round((day.getTime() - Date.parse(today)) / 86_400_000)
      );
    },

    /** "today", "tomorrow", "3 days ago": always inside a sentence. */
    relativeDay(days: number): string {
      const text = new Intl.RelativeTimeFormat(locale, {
        numeric: "auto",
      }).format(days, "day");
      if (isChinese || locale === "ja") return text.replaceAll(" ", "");
      // The runtime's own words do not fit a sentence: in Urdu "the coming day
      // after tomorrow" and a wrong plural, in Thai "the past 3 days".
      if (locale === "ur") {
        // One word is yesterday and tomorrow: the verb beside it says which.
        return (
          ["آج", "کل", "پرسوں"][Math.abs(days)] ??
          text.replace("دنوں پہلے", "دن پہلے")
        );
      }
      if (locale === "th" && days < -2) return `เมื่อ ${-days} วันก่อน`;
      return locale === "vi" ? text.toLocaleLowerCase(locale) : text;
    },

    /** "December 30", with the year when it is another one. */
    day(value: unknown): string | null {
      const day = date(value);
      return (
        day &&
        new Intl.DateTimeFormat(locale, {
          day: "numeric",
          month: "long",
          ...(day.getUTCFullYear() === Number(today.slice(0, 4))
            ? {}
            : { year: "numeric" }),
          timeZone: "UTC",
        }).format(day)
      );
    },

    /** "Netflix, Rent"; ends in "…" when there are more than these. */
    list: (names: string[], hasMore = false) =>
      names.map(isolate).join(listSeparator) + (hasMore ? "…" : ""),

    /** Whole sentences, without those that have nothing to say. */
    sentences: (...parts: Array<string | null | undefined | false>) =>
      parts.filter(Boolean).join(isChinese || locale === "ja" ? "" : " "),
  };
}

export type NotificationCopy = ReturnType<typeof createNotificationCopy>;

/** What to call transactions: one without a name goes by its category. */
export function itemLabels(
  items: Iterable<{ name: string | null; category: string | null }>,
  copy: NotificationCopy,
): string[] {
  return [...items].flatMap(
    (item) => item.name ?? copy.category(item.category) ?? [],
  );
}
