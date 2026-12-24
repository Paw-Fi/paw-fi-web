import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";
import { seo } from "@/utils/seo";
import { getCanonicalUrl } from "@/utils/canonical";
import { getT } from "@/i18n/store";

export const Route = createFileRoute("/calculators/")({
  component: lazyRouteComponent(
    () => import("@/components/performance/calculators-index-route-component"),
    "CalculatorsIndexRouteComponent",
  ),
  head: ({ match }) => {
  const t = getT(match.context.locale, "calculators");
    const pageUrl = getCanonicalUrl("/calculators");
    const meta = seo({
      title: t("financial_calculators_investment_planning_tools"),
      description:
        t("calculate_compound_interest_mortgage_payments"),
      keywords:
        t("financial_calculators_compound_interest"),
      image: "https://moneko.io/og-img.png",
      url: pageUrl,
    });

    const structuredData = {
      "@context": "https://schema.org",
      "@type": "ItemList",
      name: t("financial_calculators"),
      description:
        t("interactive_financial_calculators_to_help_with"),
      itemListElement: [
        {
          "@type": "ListItem",
          position: 1,
          name: t("compound_interest_calculator"),
          url: getCanonicalUrl("/calculators/compound-calculator"),
        },
        {
          "@type": "ListItem",
          position: 2,
          name: t("mortgage_calculator"),
          url: getCanonicalUrl("/calculators/mortgage-calculator"),
        },
        {
          "@type": "ListItem",
          position: 3,
          name: t("investment_calculator"),
          url: getCanonicalUrl("/calculators/investment-calculator"),
        },
        {
          "@type": "ListItem",
          position: 4,
          name: t("auto_loan_calculator"),
          url: getCanonicalUrl("/calculators/auto-loan-calculator"),
        },
        {
          "@type": "ListItem",
          position: 5,
          name: t("retirement_calculator"),
          url: getCanonicalUrl("/calculators/retirement-calculator"),
        },
        {
          "@type": "ListItem",
          position: 6,
          name: t("savings_goal_calculator"),
          url: getCanonicalUrl("/calculators/saving-goals-calculator"),
        },
      ],
    };

    return {
      meta,
      links: [
        {
          rel: "canonical",
          href: pageUrl,
        },
      ],
      scripts: [
        {
          type: "application/ld+json",
          children: JSON.stringify(structuredData),
        },
      ],
    };
  },
});
