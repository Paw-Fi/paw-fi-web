/**
 * Supported website languages. `code` is the field name in translations.json,
 * `prefix` the URL segment (English is served unprefixed).
 */
export const LOCALES = [
  {
    code: "en",
    prefix: "",
    hreflang: "en",
    htmlLang: "en",
    intl: "en-US",
    og: "en_US",
    name: "English",
    dir: "ltr",
  },
  {
    code: "de",
    prefix: "de",
    hreflang: "de",
    htmlLang: "de",
    intl: "de-DE",
    og: "de_DE",
    name: "Deutsch",
    dir: "ltr",
  },
  {
    code: "es",
    prefix: "es",
    hreflang: "es",
    htmlLang: "es",
    intl: "es-ES",
    og: "es_ES",
    name: "Español",
    dir: "ltr",
  },
  {
    code: "fr",
    prefix: "fr",
    hreflang: "fr",
    htmlLang: "fr",
    intl: "fr-FR",
    og: "fr_FR",
    name: "Français",
    dir: "ltr",
  },
  {
    code: "it",
    prefix: "it",
    hreflang: "it",
    htmlLang: "it",
    intl: "it-IT",
    og: "it_IT",
    name: "Italiano",
    dir: "ltr",
  },
  {
    code: "ja",
    prefix: "ja",
    hreflang: "ja",
    htmlLang: "ja",
    intl: "ja-JP",
    og: "ja_JP",
    name: "日本語",
    dir: "ltr",
  },
  {
    code: "ko",
    prefix: "ko",
    hreflang: "ko",
    htmlLang: "ko",
    intl: "ko-KR",
    og: "ko_KR",
    name: "한국어",
    dir: "ltr",
  },
  {
    code: "nl",
    prefix: "nl",
    hreflang: "nl",
    htmlLang: "nl",
    intl: "nl-NL",
    og: "nl_NL",
    name: "Nederlands",
    dir: "ltr",
  },
  {
    code: "ur",
    prefix: "ur",
    hreflang: "ur",
    htmlLang: "ur",
    intl: "ur-PK",
    og: "ur_PK",
    name: "اردو",
    dir: "rtl",
  },
  {
    code: "ru",
    prefix: "ru",
    hreflang: "ru",
    htmlLang: "ru",
    intl: "ru-RU",
    og: "ru_RU",
    name: "Русский",
    dir: "ltr",
  },
  {
    code: "th",
    prefix: "th",
    hreflang: "th",
    htmlLang: "th",
    intl: "th-TH",
    og: "th_TH",
    name: "ไทย",
    dir: "ltr",
  },
  {
    code: "uk",
    prefix: "uk",
    hreflang: "uk",
    htmlLang: "uk",
    intl: "uk-UA",
    og: "uk_UA",
    name: "Українська",
    dir: "ltr",
  },
  {
    code: "zh",
    prefix: "zh",
    hreflang: "zh-Hans",
    htmlLang: "zh-CN",
    intl: "zh-CN",
    og: "zh_CN",
    name: "简体中文",
    dir: "ltr",
  },
  {
    code: "zh_TW",
    prefix: "zh-tw",
    hreflang: "zh-Hant",
    htmlLang: "zh-TW",
    intl: "zh-TW",
    og: "zh_TW",
    name: "繁體中文",
    dir: "ltr",
  },
  {
    code: "vi",
    prefix: "vi",
    hreflang: "vi",
    htmlLang: "vi",
    intl: "vi-VN",
    og: "vi_VN",
    name: "Tiếng Việt",
    dir: "ltr",
  },
] as const;

export type Locale = (typeof LOCALES)[number]["code"];
export type LocaleInfo = (typeof LOCALES)[number];

export const DEFAULT_LOCALE: Locale = "en";
export const LOCALE_COOKIE = "moneko_lang";

/** Areas that stay English and never get a language prefix. */
const UNLOCALIZED_PATH_PREFIXES = [
  "/dashboard",
  "/creator",
  // App screens kept in English (owner decision).
  "/onboarding",
  "/ai-intro",
  "/test",
  "/avatar-customizer",
  // Server page from an emailed link; it picks the language itself.
  "/verify-email-sender",
  // Plaid compares the OAuth return URL with the registered redirect URI.
  "/plaid",
  "/api",
  "/_serverFn",
  "/_build",
  "/assets",
  "/.well-known",
];

export function isLocale(value: unknown): value is Locale {
  return LOCALES.some((locale) => locale.code === value);
}

export function getLocaleInfo(code: Locale): LocaleInfo {
  return LOCALES.find((locale) => locale.code === code) ?? LOCALES[0];
}

export function isUnlocalizedPath(pathname: string): boolean {
  if (/\.[a-z0-9]{2,5}$/i.test(pathname)) return true;
  return UNLOCALIZED_PATH_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
  );
}

/**
 * For a phrase reused inside a sentence. Only English is lowercased: German,
 * for example, keeps its capitals.
 */
export function lowerInSentence(text: string, locale: Locale): string {
  return locale === DEFAULT_LOCALE ? text.toLowerCase() : text;
}

/** Splits `/de/pricing` into `{ locale: "de", pathname: "/pricing" }`. */
export function splitLocalePath(path: string): {
  locale: Locale | null;
  pathname: string;
} {
  const [, first = "", ...rest] = path.split("/");
  const match = LOCALES.find(
    (locale) => locale.prefix !== "" && locale.prefix === first.toLowerCase(),
  );
  if (!match) return { locale: null, pathname: path || "/" };
  // "/de//host" must not turn into the protocol-relative "//host".
  const start = rest.findIndex((segment) => segment !== "");
  const segments = start === -1 ? [] : rest.slice(start);
  return { locale: match.code, pathname: `/${segments.join("/")}` };
}

export function stripLocale(path: string): string {
  return splitLocalePath(path).pathname;
}

/**
 * Adds the language prefix to a site-relative path. Query strings, fragments,
 * external URLs and unlocalized areas are preserved.
 */
export function localizePath(path: string, locale: Locale): string {
  if (!path.startsWith("/") || path.startsWith("//")) return path;
  const suffixStart = path.search(/[?#]/);
  const rawPathname = suffixStart === -1 ? path : path.slice(0, suffixStart);
  const suffix = suffixStart === -1 ? "" : path.slice(suffixStart);
  const pathname = stripLocale(rawPathname);
  const { prefix } = getLocaleInfo(locale);
  if (!prefix || isUnlocalizedPath(pathname)) return `${pathname}${suffix}`;
  return `/${prefix}${pathname === "/" ? "" : pathname}${suffix}`;
}
