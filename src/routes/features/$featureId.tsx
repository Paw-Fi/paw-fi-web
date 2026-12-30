import {
  createFileRoute,
  lazyRouteComponent,
  notFound,
} from "@tanstack/react-router";

import type { FeatureSlug } from "@/data/features/links";
import { seo } from "@/utils/seo";
import { getCanonicalUrl } from "@/utils/canonical";
import { jsonLdScript, topicSchema } from "@/utils/topic-schema";

export const Route = createFileRoute("/features/$featureId")({
  loader: async ({ params, context }) => {
    const { featurePages, pageLink } = await import("@/data/features/links");
    if (!Object.hasOwn(featurePages.pages, params.featureId)) {
      throw notFound();
    }
    const page = featurePages.pages[params.featureId as FeatureSlug];
    const { shared } = featurePages;

    return context.i18n.localize(context.locale, {
      page,
      home: shared.home,
      features: shared.features,
      related: page.related.map(pageLink),
    });
  },
  component: lazyRouteComponent(
    () => import("@/components/marketing/feature-route-component"),
    "FeatureRouteComponent",
  ),
  head: ({ match, params, loaderData }) => {
    if (!loaderData) return {};
    const { page, home, features } = loaderData;
    const path = `/features/${params.featureId}`;
    const url = getCanonicalUrl(path);

    return {
      meta: seo({
        title: page.meta_title,
        description: page.meta_description,
        url,
        image: "https://moneko.io/og-img.png",
      }),
      links: [{ rel: "canonical", href: url }],
      scripts: [
        jsonLdScript(
          topicSchema({
            locale: match.context.locale,
            path,
            name: page.title,
            description: page.meta_description,
            faq: page.faq,
            breadcrumbs: [
              { name: home, path: "/" },
              { name: features, path: "/features" },
              { name: page.name, path },
            ],
          }),
        ),
      ],
    };
  },
});
