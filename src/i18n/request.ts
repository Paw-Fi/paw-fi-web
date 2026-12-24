/**
 * Server-side choice of language for a first visit. Pure so it can be tested.
 */
import {
  DEFAULT_LOCALE,
  isLocale,
  isUnlocalizedPath,
  LOCALE_COOKIE,
  localizePath,
  splitLocalePath,
  type Locale,
} from "./locales";

// Crawlers must receive the URL they asked for so every language stays indexable.
const BOT_PATTERN =
  /bot|crawl|spider|slurp|facebookexternalhit|embedly|preview|lighthouse|headless/i;

export function matchAcceptLanguage(header: string | null): Locale | null {
  const preferences = (header ?? "")
    .split(",")
    .map((part, index) => {
      const [tag, ...params] = part.trim().split(";");
      const quality = params.find((param) => param.trim().startsWith("q="));
      return {
        tag: tag.toLowerCase(),
        quality: quality ? Number(quality.trim().slice(2)) : 1,
        index,
      };
    })
    .filter((entry) => entry.tag && entry.quality > 0)
    .sort((a, b) => b.quality - a.quality || a.index - b.index);

  for (const { tag } of preferences) {
    const [primary, ...subtags] = tag.split("-");
    if (primary === "zh") {
      return subtags.some((subtag) =>
        ["tw", "hk", "mo", "hant"].includes(subtag),
      )
        ? "zh_TW"
        : "zh";
    }
    if (isLocale(primary)) return primary;
  }
  return null;
}

export function readCookie(header: string | null, name: string): string | undefined {
  return header
    ?.split(";")
    .map((part) => part.trim().split("="))
    .find(([key]) => key === name)?.[1];
}

/** The visitor's language on pages that have no language URL. */
export function preferredLocale(
  request: Request,
  published: readonly Locale[],
): Locale {
  const chosen = readCookie(request.headers.get("cookie"), LOCALE_COOKIE);
  const wanted = isLocale(chosen)
    ? chosen
    : matchAcceptLanguage(request.headers.get("accept-language"));
  return wanted && published.includes(wanted) ? wanted : DEFAULT_LOCALE;
}

/**
 * Returns the site-relative URL to redirect to, or null to serve the request.
 * An explicit choice (cookie) always wins; otherwise the browser language is
 * used when that language is translated.
 */
export function resolveLocaleRedirect(
  request: Request,
  published: readonly Locale[],
): string | null {
  if (request.method !== "GET" && request.method !== "HEAD") return null;
  const url = new URL(request.url);
  // Echoed into Location, "//host/page" would send the browser to another site.
  if (url.pathname.startsWith("//")) return null;
  const { locale, pathname } = splitLocalePath(url.pathname);
  const rest = `${url.search}${url.hash}`;

  if (isUnlocalizedPath(pathname)) {
    return locale ? `${pathname}${rest}` : null;
  }
  if (locale) return null;

  const { headers } = request;
  if (!headers.get("accept")?.includes("text/html")) return null;

  const chosen = readCookie(headers.get("cookie"), LOCALE_COOKIE);
  let target: Locale | null;
  if (isLocale(chosen)) {
    target = chosen;
  } else {
    if (BOT_PATTERN.test(headers.get("user-agent") ?? "")) return null;
    const detected = matchAcceptLanguage(headers.get("accept-language"));
    target = detected && published.includes(detected) ? detected : null;
  }

  if (!target || target === DEFAULT_LOCALE) return null;
  return `${localizePath(pathname, target)}${rest}`;
}
