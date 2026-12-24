"use client";

import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";
import type { FAQItem } from "@/components/homepage/new/faq-section";
import {
  createMonekoFreeOffer,
  monekoAvailableLanguages,
} from "@/utils/app-schema";
import { getCanonicalUrl } from "@/utils/canonical";
import { seo } from "@/utils/seo";
import { getT, localizeSync } from "@/i18n/store";

const META_TITLE_MESSAGES = "t:download.download_moneko_ios_android";
const META_DESCRIPTION_MESSAGES =
  "t:download.download_moneko_for_iphone_or_android_to";
const META_KEYWORDS_MESSAGES =
  "t:download.download_moneko_moneko_app_budgeting_app_ios";

const downloadFaqItemsMessages: FAQItem[] = [
  {
    id: "download-platforms",
    question: "t:download.is_moneko_available_on_iphone_and_android",
    answer:
      "t:download.yes_you_can_download_moneko_for_ios",
  },
  {
    id: "download-what-next",
    question: "t:download.what_can_i_do_after_i_download",
    answer:
      "t:download.you_can_track_expenses_organize_budgets_with",
  },
  {
    id: "download-household",
    question: "t:download.does_moneko_support_shared_budgets_for_couples",
    answer:
      "t:download.yes_moneko_includes_household_mode_for_shared",
  },
];

export const Route = createFileRoute("/download")({
  component: lazyRouteComponent(
    () => import("@/components/performance/download-route-component"),
    "DownloadRouteComponent",
  ),
  head: ({ match }) => {
  const t = getT(match.context.locale, "download");
  const META_TITLE = localizeSync(match.context.locale, META_TITLE_MESSAGES);
  const META_DESCRIPTION = localizeSync(match.context.locale, META_DESCRIPTION_MESSAGES);
  const META_KEYWORDS = localizeSync(match.context.locale, META_KEYWORDS_MESSAGES);
    const pageUrl = getCanonicalUrl("/download");
    const meta = seo({
      title: META_TITLE,
      description: META_DESCRIPTION,
      keywords: META_KEYWORDS,
      image: "https://moneko.io/og-img.png",
      url: pageUrl,
    });

    const structuredData = {
      "@context": "https://schema.org",
      "@graph": [
        {
          "@type": "WebPage",
          "@id": pageUrl,
          url: pageUrl,
          name: META_TITLE,
          description: META_DESCRIPTION,
          breadcrumb: {
            "@type": "BreadcrumbList",
            itemListElement: [
              {
                "@type": "ListItem",
                position: 1,
                name: t("home"),
                item: "https://moneko.io",
              },
              { "@type": "ListItem", position: 2, name: t("download") },
            ],
          },
        },
        {
          "@type": "SoftwareApplication",
          name: "Moneko",
          applicationCategory: "FinanceApplication",
          operatingSystem: "iOS, Android",
          availableLanguage: monekoAvailableLanguages,
          offers: createMonekoFreeOffer(pageUrl),
        },
        {
          "@type": "FAQPage",
          "@id": `${pageUrl}#faq`,
          mainEntity: [
            {
              "@type": "Question",
              name: t("is_moneko_available_on_iphone_and_android"),
              acceptedAnswer: {
                "@type": "Answer",
                text: t("yes_you_can_download_moneko_for_ios"),
              },
            },
            {
              "@type": "Question",
              name: t("what_can_i_do_after_i_download"),
              acceptedAnswer: {
                "@type": "Answer",
                text: t("you_can_track_expenses_organize_budgets_with"),
              },
            },
            {
              "@type": "Question",
              name: t("does_moneko_support_shared_budgets_for_couples"),
              acceptedAnswer: {
                "@type": "Answer",
                text: t("yes_moneko_includes_household_mode_for_shared"),
              },
            },
          ],
        },
      ],
    };

    return {
      meta,
      links: [{ rel: "canonical", href: pageUrl }],
      scripts: [
        {
          type: "application/ld+json",
          children: JSON.stringify(
            localizeSync(match.context.locale, structuredData),
          ),
        },
      ],
    };
  },
});
