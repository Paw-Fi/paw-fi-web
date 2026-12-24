import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";

import featurePages from "@/data/features/feature-pages.json";
import { FEATURE_GROUPS, pageLink } from "@/data/features/links";
import { seo } from "@/utils/seo";
import { getCanonicalUrl } from "@/utils/canonical";
import { jsonLdScript, topicSchema } from "@/utils/topic-schema";

export const Route = createFileRoute("/features/")({
  loader: async ({ context }) =>
    context.i18n.localize(context.locale, {
      hub: featurePages.hub,
      home: featurePages.shared.home,
      features: featurePages.shared.features,
      groups: FEATURE_GROUPS.map((group) => ({
        heading: group.heading,
        links: group.paths.map(pageLink),
      })),
    }),
  component: lazyRouteComponent(
    () => import("@/components/marketing/features-index-route-component"),
    "FeaturesIndexRouteComponent",
  ),
  head: ({ match, loaderData }) => {
    if (!loaderData) return {};
    const { hub, home, features } = loaderData;
    const url = getCanonicalUrl("/features");

    return {
      meta: seo({
        title: hub.meta_title,
        description: hub.meta_description,
        url,
        image: "https://moneko.io/og-img.png",
      }),
      links: [{ rel: "canonical", href: url }],
      scripts: [
        jsonLdScript(
          topicSchema({
            locale: match.context.locale,
            path: "/features",
            type: "CollectionPage",
            name: hub.title,
            description: hub.meta_description,
            breadcrumbs: [
              { name: home, path: "/" },
              { name: features, path: "/features" },
            ],
          }),
        ),
      ],
    };
  },
});
