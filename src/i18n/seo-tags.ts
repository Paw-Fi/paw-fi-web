/**
 * Rewrites the head tags a route produced so they match the active language.
 * Routes keep declaring English canonical URLs; this is the only place that
 * knows about language variants. Pure so it can be tested.
 */
import {
  DEFAULT_LOCALE,
  getLocaleInfo,
  isUnlocalizedPath,
  localizePath,
  type Locale,
} from "./locales";

export const SITE_ORIGIN = "https://moneko.io";

export interface HeadTag {
  tag: string;
  attrs?: Record<string, unknown>;
  children?: string;
}

interface LocalizeHeadOptions {
  tags: HeadTag[];
  locale: Locale;
  /** Router-internal path, without a language prefix. */
  pathname: string;
  /** Languages in which this page is translated, including English. */
  published: readonly Locale[];
}

// Account and payment screens. robots.txt blocks the unprefixed paths, so the
// language URLs are kept out of search results here.
const PRIVATE_PATH =
  /^\/(dashboard|auth|login|register|reset-password|forgot-password|checkout|payment-status|unsubscribe|referral\/.|invites|import-review|verify-telegram|verify-whatsapp|health)(?![a-z-])/;

function localizeUrl(url: string, locale: Locale): string {
  if (!url.startsWith(SITE_ORIGIN)) return url;
  const path = url.slice(SITE_ORIGIN.length) || "/";
  const localized = localizePath(path, locale);
  return `${SITE_ORIGIN}${localized === "/" && url === SITE_ORIGIN ? "" : localized}`;
}

export function localizeHeadTags({
  tags,
  locale,
  pathname,
  published,
}: LocalizeHeadOptions): HeadTag[] {
  if (isUnlocalizedPath(pathname)) return tags;
  if (locale !== DEFAULT_LOCALE && PRIVATE_PATH.test(pathname)) {
    return [
      ...tags.filter(
        (tag) => !(tag.tag === "meta" && tag.attrs?.name === "robots"),
      ),
      { tag: "meta", attrs: { name: "robots", content: "noindex, nofollow" } },
    ];
  }

  // Blog posts are not translated: only their surrounding interface is.
  if (/^\/blogs\/./.test(pathname)) published = [DEFAULT_LOCALE];
  // An untranslated language shows English, so it points at the English page.
  const indexed = published.includes(locale) ? locale : DEFAULT_LOCALE;
  const info = getLocaleInfo(indexed);
  const declared = tags.find(
    (tag) => tag.tag === "link" && tag.attrs?.rel === "canonical",
  )?.attrs?.href as string | undefined;
  const canonical =
    declared ??
    (locale === DEFAULT_LOCALE
      ? undefined
      : `${SITE_ORIGIN}${pathname === "/" ? "/" : pathname}`);

  const localized = tags
    .filter(
      (tag) =>
        !(
          // With only English published there is nothing to replace them with.
          published.length > 1 &&
          tag.tag === "link" &&
          tag.attrs?.rel === "alternate" &&
          tag.attrs.hrefLang
        ),
    )
    .map((tag) => {
      if (tag.tag === "link" && tag.attrs?.rel === "canonical") {
        return {
          ...tag,
          attrs: { ...tag.attrs, href: localizeUrl(declared!, indexed) },
        };
      }
      if (tag.tag === "meta" && tag.attrs?.property === "og:url") {
        const content = tag.attrs.content;
        return typeof content === "string"
          ? {
              ...tag,
              attrs: { ...tag.attrs, content: localizeUrl(content, indexed) },
            }
          : tag;
      }
      if (
        indexed !== DEFAULT_LOCALE &&
        tag.tag === "script" &&
        tag.attrs?.type === "application/ld+json" &&
        tag.children
      ) {
        let children = tag.children.replace(
          /"inLanguage":"en(-US)?"/g,
          `"inLanguage":"${info.htmlLang}"`,
        );
        if (canonical) {
          children = children.replaceAll(
            `"${canonical}`,
            `"${localizeUrl(canonical, indexed)}`,
          );
        }
        return { ...tag, children };
      }
      return tag;
    });

  if (!canonical) return localized;

  if (!declared) {
    localized.push({
      tag: "link",
      attrs: { rel: "canonical", href: localizeUrl(canonical, indexed) },
    });
  }
  localized.push({
    tag: "meta",
    attrs: { property: "og:locale", content: info.og },
  });
  if (published.length > 1) {
    for (const code of published) {
      localized.push({
        tag: "link",
        attrs: {
          rel: "alternate",
          hrefLang: getLocaleInfo(code).hreflang,
          href: localizeUrl(canonical, code),
        },
      });
    }
    localized.push({
      tag: "link",
      attrs: { rel: "alternate", hrefLang: "x-default", href: canonical },
    });
  }
  return localized;
}
