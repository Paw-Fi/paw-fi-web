"use client";

import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";
import { getCanonicalUrl } from "@/utils/canonical";
import { seo } from "@/utils/seo";
import { localizeSync } from "@/i18n/store";

// SEO & Meta Imports

const META_TITLE_MESSAGES =
  "t:features_household-mode.joint_expense_tracker_budgeting_for_couples";
const META_DESCRIPTION_MESSAGES =
  "t:features_household-mode.use_moneko_household_mode_to_track_shared";
const META_KEYWORDS_MESSAGES =
  "t:features_household-mode.joint_expense_tracker_couples_budgeting_app";

export const Route = createFileRoute("/features/household-mode")({
  component: lazyRouteComponent(
    () => import("@/components/performance/household-mode-route-component"),
    "HouseholdModeRouteComponent",
  ),
  head: ({ match }) => {
  const META_TITLE = localizeSync(match.context.locale, META_TITLE_MESSAGES);
  const META_DESCRIPTION = localizeSync(match.context.locale, META_DESCRIPTION_MESSAGES);
  const META_KEYWORDS = localizeSync(match.context.locale, META_KEYWORDS_MESSAGES);
    const pageUrl = getCanonicalUrl("/features/household-mode");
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
