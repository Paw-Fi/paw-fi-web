/**
 * Translation for modules that run outside React, such as services and hooks
 * that raise user-facing errors. Messages are preloaded with the route, because
 * the Vite plugin follows its imports.
 */
import type { MessageVars } from "./format";
import {
  DEFAULT_LOCALE,
  isLocale,
  isUnlocalizedPath,
  LOCALE_COOKIE,
  localizePath,
  splitLocalePath,
  type Locale,
} from "./locales";
import { matchAcceptLanguage, readCookie } from "./request";
import { localizeSync, publishedLocales, translate } from "./store";

/** The language the visitor chose, or else the browser's. Browser only. */
export function visitorLocale(): Locale | null {
  const chosen = readCookie(document.cookie, LOCALE_COOKIE);
  return isLocale(chosen)
    ? chosen
    : matchAcceptLanguage(navigator.languages.join(","));
}

/**
 * The language a page reached from an English-only area should reload in, or
 * null. A browser language counts only once it is translated, as on the server.
 */
export function reloadLocale(current: Locale): Locale | null {
  const wanted = visitorLocale();
  if (!wanted || wanted === current) return null;
  const chosen = readCookie(document.cookie, LOCALE_COOKIE) === wanted;
  return chosen || publishedLocales().includes(wanted) ? wanted : null;
}

/** Language of the page in the browser; English on the server. */
function clientLocale(): Locale {
  if (typeof window === "undefined") return DEFAULT_LOCALE;
  const { locale, pathname } = splitLocalePath(window.location.pathname);
  return locale && !isUnlocalizedPath(pathname) ? locale : DEFAULT_LOCALE;
}

export function translateClient(key: string, vars?: MessageVars): string {
  return translate(clientLocale(), key, vars);
}

/** Resolves the message references held by static data. */
export function localizeClient<T>(data: T): T {
  return localizeSync(clientLocale(), data);
}

/** For hard navigations (`window.location`) that bypass the router. */
export function localizeClientPath(path: string): string {
  return localizePath(path, clientLocale());
}
