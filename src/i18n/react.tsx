import { useRouter, useRouterState } from "@tanstack/react-router";
import { use, useEffect, useMemo, useRef } from "react";

import { reloadLocale } from "./client";
import { collectNamespaces } from "./format";
import {
  DEFAULT_LOCALE,
  isUnlocalizedPath,
  localizePath,
  type Locale,
} from "./locales";
import {
  getT,
  hasNamespace,
  loadNamespace,
  loadNamespaces,
  localizeSync,
  type Translator,
} from "./store";

/** Active language; always English inside the unlocalized areas. */
export function useLocale(): Locale {
  const router = useRouter();
  const unlocalized = useRouterState({
    select: (state) =>
      isUnlocalizedPath(
        (state.resolvedLocation ?? state.location).pathname ?? "/",
      ),
  });
  return unlocalized
    ? DEFAULT_LOCALE
    : (router.options.context?.i18n?.locale ?? DEFAULT_LOCALE);
}

/**
 * A page load has one language, so moving inside the app from an English-only
 * area would stay in English. Reload the public page in the visitor's language.
 */
export function useLanguageAfterEnglishOnlyArea() {
  const router = useRouter();
  const pathname = useRouterState({
    select: (state) => (state.resolvedLocation ?? state.location).pathname,
  });
  const previous = useRef(pathname);

  useEffect(() => {
    const from = previous.current;
    previous.current = pathname;
    if (!isUnlocalizedPath(from) || isUnlocalizedPath(pathname)) return;
    const locale = reloadLocale(
      router.options.context?.i18n?.locale ?? DEFAULT_LOCALE,
    );
    if (!locale) return;
    const { search, hash } = window.location;
    window.location.replace(
      localizePath(`${pathname}${search}${hash}`, locale),
    );
  }, [pathname, router]);
}

export function useT(namespace: string): Translator {
  const locale = useLocale();
  if (!hasNamespace(locale, namespace)) use(loadNamespace(locale, namespace));
  return useMemo(() => getT(locale, namespace), [locale, namespace]);
}

/** Resolves the message references held by static data. */
export function useLocalized<T>(data: T): T {
  const locale = useLocale();
  const namespaces = useMemo(() => collectNamespaces(data), [data]);
  if (namespaces.some((namespace) => !hasNamespace(locale, namespace))) {
    use(sharedLoad(locale, namespaces));
  }
  return useMemo(() => localizeSync(locale, data), [locale, data]);
}

// `use` needs the same promise across retries of a suspended render.
const combined = new Map<string, Promise<void>>();
function sharedLoad(locale: Locale, namespaces: string[]) {
  const id = `${locale}/${namespaces.join(",")}`;
  let promise = combined.get(id);
  if (!promise) {
    promise = loadNamespaces(locale, namespaces).finally(() =>
      combined.delete(id),
    );
    combined.set(id, promise);
  }
  return promise;
}

/** For plain anchors and hard navigations; router links localize themselves. */
export function useLocalizedPath(): (path: string) => string {
  const locale = useLocale();
  return useMemo(() => (path: string) => localizePath(path, locale), [locale]);
}
