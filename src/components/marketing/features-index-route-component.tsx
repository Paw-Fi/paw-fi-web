"use client";

import { TopicCards, TopicPage } from "@/components/marketing/topic-page";
import { Route } from "@/routes/features/index";

export function FeaturesIndexRouteComponent() {
  const { hub, home, features, groups } = Route.useLoaderData();

  return (
    <TopicPage
      breadcrumbs={[
        { name: home, path: "/" },
        { name: features, path: "/features" },
      ]}
      title={hub.title}
      intro={hub.intro}
    >
      {groups.map((group) => (
        <section key={group.heading}>
          <h2 className="text-foreground text-2xl font-bold sm:text-3xl">
            {group.heading}
          </h2>
          <TopicCards links={group.links} />
        </section>
      ))}
    </TopicPage>
  );
}
