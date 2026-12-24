import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";
import { loadVariantPage, variantHead } from "@/lib/variant-pages";

// Older addresses of the same variants: they stay reachable and name the
// canonical page.
export const Route = createFileRoute("/passive-income/$slugId")({
  loader: async ({ params, context }) =>
    loadVariantPage(params.slugId, context),
  component: lazyRouteComponent(
    () => import("@/components/performance/passive-income-route-component"),
    "PassiveIncomeRouteComponent",
  ),
  head: ({ match, loaderData }) =>
    variantHead(loaderData, match.context.locale),
});
