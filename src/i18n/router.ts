import { collectNamespaces } from "./format";
import {
  DEFAULT_LOCALE,
  isUnlocalizedPath,
  localizePath,
  splitLocalePath,
  type Locale,
} from "./locales";
import { loadNamespaces, localize } from "./store";

export interface RouterI18n {
  /** Language of the URL this router instance was created for. */
  readonly locale: Locale;
  /** Namespaces used so far; sent to the client so it can load before hydrating. */
  readonly used: ReadonlySet<string>;
  load: (locale: Locale, namespaces: readonly string[]) => Promise<void>;
  /** Loads and applies translations to loader data. */
  localize: <T>(locale: Locale, data: T) => Promise<T>;
}

export function createRouterI18n() {
  // One router exists per server request and per browser page load, and
  // changing language is a full navigation, so the first URL decides.
  let locale: Locale | undefined;
  const used = new Set<string>();

  const context: RouterI18n = {
    get locale() {
      return locale ?? DEFAULT_LOCALE;
    },
    used,
    async load(target, namespaces) {
      namespaces.forEach((namespace) => used.add(namespace));
      await loadNamespaces(target, namespaces);
    },
    async localize(target, data) {
      collectNamespaces(data).forEach((namespace) => used.add(namespace));
      return localize(target, data);
    },
  };

  const rewrite = {
    input: ({ url }: { url: URL }) => {
      const split = splitLocalePath(url.pathname);
      locale ??=
        split.locale && !isUnlocalizedPath(split.pathname)
          ? split.locale
          : DEFAULT_LOCALE;
      url.pathname = split.pathname;
      return url;
    },
    output: ({ url }: { url: URL }) => {
      url.pathname = localizePath(url.pathname, context.locale);
      return url;
    },
  };

  return { context, rewrite };
}
