"use client";

import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";
import { seo } from "@/utils/seo";
import { getCanonicalUrl } from "@/utils/canonical";
import { resources } from "@/data/resources";
import { getT } from "@/i18n/store";

export const Route = createFileRoute("/resources/$resourceId")({
  loader: async ({ params, context }) => {
    const resource = resources.find((r) => r.id === params.resourceId);
    if (!resource) {
      throw new Error(
        getT(context.locale, "resources_resourceId")("resource_not_found"),
      );
    }
    return context.i18n.localize(context.locale, { resource });
  },
  component: lazyRouteComponent(
    () => import("@/components/performance/resource-detail-route-component"),
    "ResourceDetailRouteComponent",
  ),
  head: ({ match, loaderData }) => {
  const t = getT(match.context.locale, "resources_resourceId");
    const resource = loaderData?.resource;
    if (!resource) return {};

    const title = t("financial_resources_moneko", { name: resource.name });
    const description = resource.description;
    const pageUrl = getCanonicalUrl(`/resources/${resource.id}`);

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
