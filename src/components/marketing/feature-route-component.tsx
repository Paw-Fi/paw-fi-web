"use client";

import { FeaturePhone } from "@/components/marketing/feature-phone";
import { TopicPage } from "@/components/marketing/topic-page";
import type { FeatureSlug } from "@/data/features/links";
import { Route } from "@/routes/features/$featureId";

export function FeatureRouteComponent() {
  const { featureId } = Route.useParams();
  const { page, home, features, related } = Route.useLoaderData();

  return (
    <TopicPage
      breadcrumbs={[
        { name: home, path: "/" },
        { name: features, path: "/features" },
        { name: page.name, path: `/features/${featureId}` },
      ]}
      title={page.title}
      intro={page.intro}
      note={["plan" in page ? page.plan : undefined, page.platforms]
        .filter(Boolean)
        .join(" · ")}
      store={"store" in page ? (page.store as "ios" | "android") : undefined}
      visual={<FeaturePhone slug={featureId as FeatureSlug} name={page.name} />}
      steps={page.steps}
      items={page.items}
      faq={page.faq}
      related={related}
    />
  );
}
