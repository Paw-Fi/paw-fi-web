import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";
import { seo } from "@/utils/seo";
import { getT } from "@/i18n/store";

// @ts-ignore

export const Route = createFileRoute("/changelog")({
  validateSearch: (search: Record<string, unknown>) => ({
    version: typeof search.version === "string" ? search.version : undefined,
  }),
  component: lazyRouteComponent(
    () => import("@/components/performance/changelog-route-component"),
    "ChangelogRouteComponent",
  ),
  head: ({ match }) => {
  const t = getT(match.context.locale, "changelog");
    return {
      meta: seo({
        title: t("changelog_moneko"),
        description:
          t("track_all_the_latest_updates_features_and"),
        image: "https://moneko.io/og-img.png",
        url: "https://moneko.io/changelog",
      }),
      links: [{ rel: "canonical", href: "https://moneko.io/changelog" }],
    };
  },
});
