import { createRouter } from "@tanstack/react-router";
import { routeTree } from "./routeTree.gen";
import type { Locale } from "./i18n/locales";
import { RouteErrorScreen } from "./i18n/route-error";
import { createRouterI18n } from "./i18n/router";
import { loadNamespaces } from "./i18n/store";

export function getRouter() {
  const i18n = createRouterI18n();
  const router = createRouter({
    routeTree,
    defaultErrorComponent: RouteErrorScreen,
    // Enable built-in scroll restoration for proper navigation behavior
    scrollRestoration: true,
    context: { i18n: i18n.context },
    // Serves /de/pricing from the /pricing route and keeps links in-language.
    rewrite: i18n.rewrite,
    dehydrate: () => ({
      locale: i18n.context.locale,
      namespaces: [...i18n.context.used],
    }),
    // Load the messages the server rendered with before React hydrates.
    hydrate: async (data: { locale: Locale; namespaces: string[] }) => {
      data.namespaces.forEach((namespace) =>
        (i18n.context.used as Set<string>).add(namespace),
      );
      await loadNamespaces(data.locale, data.namespaces);
    },
  });

  return router;
}

// Register the router instance for type safety
declare module "@tanstack/react-router" {
  interface Register {
    router: ReturnType<typeof getRouter>;
  }
}
