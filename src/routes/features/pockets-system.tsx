"use client";

import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";
import { getCanonicalUrl } from "@/utils/canonical";
import { seo } from "@/utils/seo";
import { localizeSync } from "@/i18n/store";

// SEO & Meta Imports

const META_TITLE_MESSAGES = "t:features_pockets-system.digital_envelope_budgeting_app_the_moneko";
const META_DESCRIPTION_MESSAGES =
  "t:features_pockets-system.use_moneko_pockets_for_digital_envelope";
const META_KEYWORDS_MESSAGES =
  "t:features_pockets-system.envelope_budgeting_app_zero_based_budgeting";

export const Route = createFileRoute("/features/pockets-system")({
  component: lazyRouteComponent(
    () => import("@/components/performance/pockets-system-route-component"),
    "PocketsSystemRouteComponent",
  ),
  head: ({ match }) => {
  const META_TITLE = localizeSync(match.context.locale, META_TITLE_MESSAGES);
  const META_DESCRIPTION = localizeSync(match.context.locale, META_DESCRIPTION_MESSAGES);
  const META_KEYWORDS = localizeSync(match.context.locale, META_KEYWORDS_MESSAGES);
    const pageUrl = getCanonicalUrl("/features/pockets-system");
    const meta = seo({
      title: META_TITLE,
      description: META_DESCRIPTION,
      keywords: META_KEYWORDS,
      image: "https://moneko.io/og-img.png",
      url: pageUrl,
    });

    return {
      meta,
      links: [{ rel: "canonical", href: pageUrl }],
    };
  },
});
