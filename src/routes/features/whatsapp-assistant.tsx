"use client";

import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";
import { getCanonicalUrl } from "@/utils/canonical";
import { seo } from "@/utils/seo";
import { localizeSync } from "@/i18n/store";

// SEO Imports

// SEO Constants
const META_TITLE_MESSAGES =
  "t:features_whatsapp-assistant.whatsapp_expense_tracker_ai_receipt_scanner";
const META_DESCRIPTION_MESSAGES =
  "t:features_whatsapp-assistant.log_expenses_from_whatsapp_with_monekos_ai";
const META_KEYWORDS_MESSAGES =
  "t:features_whatsapp-assistant.whatsapp_expense_tracker_whatsapp_budget_bot_ai";

export const Route = createFileRoute("/features/whatsapp-assistant")({
  component: lazyRouteComponent(
    () => import("@/components/performance/whatsapp-assistant-route-component"),
    "WhatsAppAssistantRouteComponent",
  ),
  head: ({ match }) => {
  const META_TITLE = localizeSync(match.context.locale, META_TITLE_MESSAGES);
  const META_DESCRIPTION = localizeSync(match.context.locale, META_DESCRIPTION_MESSAGES);
  const META_KEYWORDS = localizeSync(match.context.locale, META_KEYWORDS_MESSAGES);
    const pageUrl = getCanonicalUrl("/features/whatsapp-assistant");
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
