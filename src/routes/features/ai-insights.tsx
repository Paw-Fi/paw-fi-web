"use client";

import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";
import { getCanonicalUrl } from "@/utils/canonical";
import { seo } from "@/utils/seo";
import { localizeSync } from "@/i18n/store";

// SEO & Meta Imports

const META_TITLE_MESSAGES =
  "t:features_ai-insights.ai_financial_assistant_expense_forecasting";
const META_DESCRIPTION_MESSAGES =
  "t:features_ai-insights.ask_moneko_budget_questions_in_plain_language";
const META_KEYWORDS_MESSAGES =
  "t:features_ai-insights.ai_financial_assistant_personal_finance_ai";

export const Route = createFileRoute("/features/ai-insights")({
  component: lazyRouteComponent(
    () => import("@/components/performance/ai-insights-route-component"),
    "AIInsightsRouteComponent",
  ),
  head: ({ match }) => {
  const META_TITLE = localizeSync(match.context.locale, META_TITLE_MESSAGES);
  const META_DESCRIPTION = localizeSync(match.context.locale, META_DESCRIPTION_MESSAGES);
  const META_KEYWORDS = localizeSync(match.context.locale, META_KEYWORDS_MESSAGES);
    const pageUrl = getCanonicalUrl("/features/ai-insights");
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
