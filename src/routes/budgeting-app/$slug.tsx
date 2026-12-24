import {
  createFileRoute,
  lazyRouteComponent,
  redirect,
} from "@tanstack/react-router";
import { loadVariantPage, variantHead } from "@/lib/variant-pages";

export const Route = createFileRoute("/budgeting-app/$slug")({
  ssr: true,
  loader: async ({ params, context }) => {
    if (params.slug === "best-budgeting-app-2026") {
      throw redirect({
        to: "/$slug",
        params: { slug: "budgeting-app-2026" },
        statusCode: 301,
      });
    }

    return loadVariantPage(params.slug, context);
  },
  component: lazyRouteComponent(
    () => import("@/components/performance/budgeting-app-slug-route-component"),
    "BudgetingAppSlugRouteComponent",
  ),
  head: ({ match, loaderData }) =>
    variantHead(loaderData, match.context.locale),
});
