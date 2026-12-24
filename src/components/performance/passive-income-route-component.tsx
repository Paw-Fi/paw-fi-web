"use client";

import { VariantPage } from "@/components/performance/budgeting-app-slug-route-component";
import { Route } from "@/routes/passive-income/$slugId";

export function PassiveIncomeRouteComponent() {
  const pageData = Route.useLoaderData();

  return (
    <VariantPage
      data={pageData}
      path={`/passive-income/${pageData.slug}`}
    />
  );
}
