import {
  Asset,
  useHydrated,
  useRouter,
  useRouterState,
  useTags,
} from "@tanstack/react-router";

import { localizeHeadTags, type HeadTag } from "./seo-tags";
import { useLocale } from "./react";
import { isTranslated, namespacesForRoutes, publishedLocales } from "./store";

const DEV_STYLES_ATTR = "data-tanstack-router-dev-styles";

/** Namespaces that decide whether the current page is translated. */
function usePageNamespaces(): string[] {
  const router = useRouter();
  const routeIds = useRouterState({
    select: (state) => state.matches.map((match) => match.routeId).join("|"),
  });
  const items = [...(router.options.context?.i18n?.used ?? [])].filter(
    (namespace: string) => namespace.includes("/"),
  );
  return [...namespacesForRoutes(routeIds.split("|")), ...items];
}

/** `<HeadContent />` with language-aware canonical, hreflang and og tags. */
export function LocalizedHeadContent() {
  const tags = useTags() as HeadTag[];
  const nonce = useRouter().options.ssr?.nonce;
  const hydrated = useHydrated();
  const locale = useLocale();
  const pathname = useRouterState({
    select: (state) => (state.resolvedLocation ?? state.location).pathname,
  });
  const namespaces = usePageNamespaces();
  const localized = localizeHeadTags({
    tags,
    locale,
    pathname,
    published: publishedLocales(namespaces),
  });
  const visible = hydrated
    ? localized.filter((tag) => !tag.attrs?.[DEV_STYLES_ATTR])
    : localized;

  return (
    <>
      {visible.map((tag) => (
        <Asset
          {...(tag as Parameters<typeof Asset>[0])}
          key={`tsr-meta-${JSON.stringify(tag)}`}
          nonce={nonce}
        />
      ))}
    </>
  );
}

/** Language and direction of the content actually shown, for `<html>`. */
export function useDocumentLanguage() {
  const locale = useLocale();
  return isTranslated(locale, ["common"]) ? locale : "en";
}
