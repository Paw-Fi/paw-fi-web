"use client";

import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";
import { seo } from "@/utils/seo";
import { getCanonicalUrl } from "@/utils/canonical";
import { resources } from "@/data/resources";
import { getT } from "@/i18n/store";

export const Route = createFileRoute("/resources/")({
  loader: ({ context }) =>
    context.i18n.localize(context.locale, { resources }),
  component: lazyRouteComponent(
    () => import("@/components/performance/resources-index-route-component"),
    "ResourcesIndexRouteComponent",
  ),
  head: ({ match }) => {
  const t = getT(match.context.locale, "resources");
    const title = t("financial_resources_tools_moneko");
    const description = t("explore_a_curated_collection_of_financial_tools");
    const pageUrl = getCanonicalUrl("/resources");

    const meta = seo({
      title,
      description,
      url: pageUrl,
    });

    return {
      meta,
      links: [{ rel: "canonical", href: pageUrl }],
    };
  },
});
