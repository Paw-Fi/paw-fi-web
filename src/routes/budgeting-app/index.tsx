import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";
import { seo } from "@/utils/seo";
import { getCanonicalUrl } from "@/utils/canonical";
import { getPassiveIncomePageOrFallback } from "@/lib/passive-income-pages";
import { getT } from "@/i18n/store";

export const Route = createFileRoute("/budgeting-app/")({
  // Use Streaming SSR for dynamic personalized content
  ssr: true,
  loader: async ({ context }) =>
    context.i18n.localize(
      context.locale,
      await getPassiveIncomePageOrFallback("main"),
    ),
  component: lazyRouteComponent(
    () => import("@/components/performance/budgeting-app-route-component"),
    "BudgetingAppRouteComponent",
  ),

  head: ({ match }) => {
  const t = getT(match.context.locale, "budgeting-app");
    const pageUrl = getCanonicalUrl("/budgeting-app");

    // Create SEO metadata
    const meta = seo({
      title: t("moneko_ai_powered_budgeting_app_for_smart"),
      description:
        t("discover_how_monekos_ai_powered_budgeting_app"),
      keywords:
        t("ai_budgeting_app_financial_learning_personalized"),
      url: pageUrl,
      image: "https://moneko.io/og-img.png",
    });

    return {
      title: t("moneko_ai_powered_budgeting_app_for_smart"),
      meta,
      links: [
        {
          rel: "canonical",
          href: pageUrl,
        },
      ],
    };
  },
});
