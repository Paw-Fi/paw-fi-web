"use client";

import { createFileRoute } from "@tanstack/react-router";
import { HomePageRouteComponent } from "@/components/performance/home-page-route-component";

import {
  monekoComparisonRows,
  monekoContentByline,
  monekoContentDates,
  monekoProductAreas,
} from "@/data/home/moneko-product-summary";
import { getMainGeoLandingPage } from "@/lib/geo-landing-pages";
import {
  createMonekoFreeOffer,
  monekoAlternateNames,
  monekoAvailableLanguages,
  monekoKnowsAbout,
  monekoSameAs,
} from "@/utils/app-schema";
import { getCanonicalUrl } from "@/utils/canonical";
import { seo } from "@/utils/seo";
import { getT, localizeSync } from "@/i18n/store";

const DISCORD_URL = "https://discord.gg/M2Dgujvtze";

const mainLandingPage = getMainGeoLandingPage();

export const Route = createFileRoute("/")({
  component: HomePageRouteComponent,
  // Revalidate the document so it references chunks from the current deployment.
  headers: () => ({ "Cache-Control": "no-cache" }),
  staticData: () => ({}),
  head: ({ match }) => {
  const locale = match.context.locale;
  const landingPage = localizeSync(locale, mainLandingPage);
  const productAreas = localizeSync(locale, monekoProductAreas);
  const comparisonRows = localizeSync(locale, monekoComparisonRows);
  const byline = localizeSync(locale, monekoContentByline);
  const t = getT(match.context.locale, "home-page");
    const pageUrl = getCanonicalUrl("/");
    const structuredData = {
      "@context": "https://schema.org",
      "@graph": [
        {
          "@type": "Organization",
          "@id": "https://moneko.io/#organization",
          name: "Moneko",
          url: "https://moneko.io",
          logo: "https://moneko.io/logo192.png",
          description: landingPage.organizationDescription,
          alternateName: monekoAlternateNames,
          sameAs: monekoSameAs,
          knowsAbout: monekoKnowsAbout,
        },
        {
          "@type": "WebSite",
          "@id": "https://moneko.io/#website",
          name: "Moneko",
          url: "https://moneko.io",
          alternateName: monekoAlternateNames,
          description: landingPage.websiteDescription,
          publisher: { "@id": "https://moneko.io/#organization" },
          about: { "@id": "https://moneko.io/#software" },
        },
        {
          "@type": "WebPage",
          "@id": pageUrl,
          url: pageUrl,
          name: landingPage.title,
          description: landingPage.description,
          isPartOf: { "@id": "https://moneko.io/#website" },
          about: { "@id": "https://moneko.io/#software" },
          primaryImageOfPage: "https://moneko.io/og-img.png",
          datePublished: monekoContentDates.published,
          dateModified: monekoContentDates.updated,
          author: {
            "@type": "Organization",
            name: byline.name,
            description: byline.credential,
            url: "https://moneko.io",
          },
          inLanguage: "en-US",
        },
        {
          "@type": "SoftwareApplication",
          "@id": "https://moneko.io/#software",
          name: "Moneko",
          alternateName: [
            ...(landingPage.softwareAlternateNames ?? []),
            ...monekoAlternateNames,
          ],
          operatingSystem: "Android, iOS, Web",
          applicationCategory: "FinanceApplication",
          applicationSubCategory: "BudgetingApplication",
          description: landingPage.softwareDescription,
          url: "https://moneko.io",
          availableLanguage: monekoAvailableLanguages,
          featureList: landingPage.softwareFeatureList,
          keywords: landingPage.keywords,
          knowsAbout: monekoKnowsAbout,
          screenshot: ["https://moneko.io/og-img.png"],
          dateModified: monekoContentDates.updated,
          publisher: { "@id": "https://moneko.io/#organization" },
          offers: createMonekoFreeOffer(pageUrl),
        },
        {
          "@type": "ItemList",
          "@id": `${pageUrl}#product-areas`,
          name: t("moneko_product_areas"),
          itemListElement: productAreas.map((area, index) => ({
            "@type": "ListItem",
            position: index + 1,
            name: area.question,
            description: area.directAnswer,
          })),
        },
        {
          "@type": "Table",
          "@id": `${pageUrl}#budgeting-app-comparison`,
          about: t("moneko_compared_with_traditional_budgeting_apps"),
          name: t("moneko_budgeting_app_comparison"),
          description: comparisonRows
            .map(
              (row) =>
                t("moneko_traditional_apps", { label: row.label, moneko: row.moneko, traditionalApps: row.traditionalApps }),
            )
            .join(" "),
        },
        {
          "@type": "FAQPage",
          "@id": `${pageUrl}#faq`,
          mainEntity: landingPage.faqItems.map((item) => ({
            "@type": "Question",
            name: item.question,
            acceptedAnswer: {
              "@type": "Answer",
              text: item.answer,
            },
          })),
        },
      ],
    };

    const meta = seo({
      title: landingPage.title,
      description: landingPage.description,
      keywords: landingPage.keywords,
      image: "https://moneko.io/og-img.png",
      url: pageUrl,
    });

    return {
      meta,
      links: [
        { rel: "canonical", href: pageUrl },
        { rel: "preconnect", href: "https://moneko.io" },
        {
          rel: "preload",
          href: "/logo192.webp",
          as: "image",
          type: "image/webp",
          fetchPriority: "high",
        },
      ],
      scripts: [
        {
          type: "application/ld+json",
          children: JSON.stringify(localizeSync(locale, structuredData)),
        },
      ],
    };
  },
});
