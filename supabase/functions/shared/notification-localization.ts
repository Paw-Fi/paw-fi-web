import messages from "./notification-translations.json" with { type: "json" };
import defaultCategoryTranslations from "./default-category-translations.generated.json" with { type: "json" };
import { DEFAULT_CATEGORY_ARTWORK } from "./default-categories.ts";
import { resolveEmailLanguage as resolveNotificationLanguage } from "./email-language.ts";
import { languageCatalogs } from "./language-catalogs.ts";
import { notificationCategoryKeys } from "./notification-category-keys.ts";

export { resolveNotificationLanguage };

const categoryMessages: Readonly<
  Record<string, Readonly<Record<string, string>>>
> = messages;

function placeholders(value: string): string {
  return (value.match(/\{\d+\}/g) ?? []).sort().join("|");
}

// Only app-authored copy is translated. Interpolated names, notes, financial
// values and routing data remain opaque, even if they resemble a catalog key.
export const notificationCatalogs = languageCatalogs(
  [...new Set(Object.values(messages).flatMap(Object.keys))].filter(
    (language) => language !== "en",
  ),
  resolveNotificationLanguage,
  (language) => {
    const catalog: Record<string, string> = {};
    for (const [key, message] of Object.entries(categoryMessages)) {
      // Category labels have their own identity: e.g. category "Other" must not
      // replace an existing authored message with the same English spelling.
      if (key.startsWith("notificationCategory")) continue;
      const value = message[language];
      if (!value?.trim()) continue;
      if (placeholders(value) !== placeholders(message.en)) continue;
      catalog[message.en] = value;
    }
    return catalog;
  },
);

// Display-only lookup of known category identifiers; never rewrites stored
// category keys or interprets user text. Null preserves each caller's existing
// English/custom-category formatting and missing-translation fallback.
export function localizeNotificationCategory(
  category: string,
  language: unknown,
): string | null {
  const locale = resolveNotificationLanguage(language);
  const canonical = category
    .trim()
    .toLowerCase()
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ");
  const labelLocale = locale === "zh-TW" ? "zh_TW" : locale;
  const catalog = defaultCategoryTranslations as Record<
    string,
    Record<string, string>
  >;
  if (Object.hasOwn(DEFAULT_CATEGORY_ARTWORK, canonical)) {
    return (catalog[labelLocale] ?? catalog.en)[canonical];
  }
  if (locale === "en") return null;
  if (!Object.hasOwn(notificationCategoryKeys, canonical)) return null;
  const key =
    notificationCategoryKeys[
      canonical as keyof typeof notificationCategoryKeys
    ];
  if (!key) return null;
  const message = categoryMessages[key];
  if (!message?.en) return null;
  const translated = message[labelLocale];
  return typeof translated === "string" &&
    translated.trim() &&
    placeholders(translated) === placeholders(message.en)
    ? translated
    : null;
}

export function createNotificationTranslator(language: unknown) {
  const locale = resolveNotificationLanguage(language);
  const t = (source: string | TemplateStringsArray, ...values: unknown[]) => {
    const english =
      typeof source === "string"
        ? source
        : source.reduce(
            (copy, part, index) =>
              copy + (index ? `{${index - 1}}` : "") + part,
            "",
          );
    const trimmed = english.trim();
    const translated =
      notificationCatalogs[locale]?.[trimmed.replace(/\s+/g, " ")];
    const valid =
      translated?.trim() && placeholders(translated) === placeholders(english);
    const start = english.indexOf(trimmed);
    const copy = valid
      ? english.slice(0, start) +
        translated +
        english.slice(start + trimmed.length)
      : english;
    return copy.replace(/\{(\d+)\}/g, (match, index: string) =>
      Number(index) < values.length ? String(values[Number(index)]) : match,
    );
  };
  return { t, locale };
}
