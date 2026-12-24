import {
  createFileRoute,
  lazyRouteComponent,
  notFound,
  redirect,
} from "@tanstack/react-router";
import { seo } from "@/utils/seo";
import { getCanonicalUrl } from "@/utils/canonical";
import { getPassiveIncomePage } from "@/lib/passive-income-pages";
import { getT } from "@/i18n/store";

export const Route = createFileRoute("/budgeting-app/$slug")({
  // Use Streaming SSR for dynamic personalized content
  ssr: true,
  loader: async ({ params, context }) => {
    if (params.slug === "best-budgeting-app-2026") {
      throw redirect({
        to: "/$slug",
        params: { slug: "budgeting-app-2026" },
        statusCode: 301,
      });
    }

    const pageData = await getPassiveIncomePage(params.slug);

    if (!pageData) {
      throw notFound();
    }

    return {
      ...(await context.i18n.localize(context.locale, pageData)),
      slug: params.slug,
    } as any;
  },
  component: lazyRouteComponent(
    () => import("@/components/performance/budgeting-app-slug-route-component"),
    "BudgetingAppSlugRouteComponent",
  ),

  head: ({ match, params, loaderData }) => {
  const t = getT(match.context.locale, "budgeting-app_slug");
    const pageUrl = getCanonicalUrl(`/budgeting-app/${params.slug}`);
    const pageTitle =
      loaderData?.meta?.title ??
      t("moneko_ai_powered_budgeting_app_for_smart");
    const pageDescription =
      loaderData?.meta?.description ??
      t("discover_how_monekos_ai_powered_budgeting_app");
    const pageKeywords =
      loaderData?.meta?.keywords ??
      t("ai_budgeting_app_financial_learning_personalized");

    // Create SEO metadata
    const meta = seo({
      title: pageTitle,
      description: pageDescription,
      keywords: pageKeywords,
      url: pageUrl,
      image: "https://moneko.io/og-img.png",
    });

    return {
      title: pageTitle,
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
