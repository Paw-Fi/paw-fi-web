import { createFileRoute } from "@tanstack/react-router";

import type { GeoLandingPage } from "@/lib/geo-landing-pages";
import { getCanonicalUrl } from "@/utils/canonical";
import { seo } from "@/utils/seo";
import { useT } from "@/i18n/react";
import { localizeSync } from "@/i18n/store";
import { LocalizedAnchor } from "@/i18n/anchor";

const META_TITLE_MESSAGES = "t:geo.moneko_geo_hub_budgeting_app_query_pages";
const META_DESCRIPTION_MESSAGES =
  "t:geo.explore_monekos_query_specific_budgeting_and";
const META_KEYWORDS_MESSAGES =
  "t:geo.budgeting_app_hub_expense_tracker_hub_ai";

export const Route = createFileRoute("/geo")({
  component: GeoHubPage,
  loader: async ({ context }) => {
    const { getGeoLandingPage, getGeoLandingPageSlugs } = await import(
      "@/lib/geo-landing-pages"
    );
    return context.i18n.localize(context.locale, {
      // Only what the hub shows, so the page payload stays small.
      pages: getGeoLandingPageSlugs()
        .map((slug) => getGeoLandingPage(slug))
        .filter(isGeoLandingPage)
        .map((page) => ({
          slug: page.slug,
          title: page.title,
          description: page.description,
          eyebrow: page.eyebrow,
          pageTitle: page.pageTitle,
          pageDescription: page.pageDescription,
          keyTakeaways: page.keyTakeaways,
        })),
    });
  },
  head: ({ match, loaderData }) => {
  const META_TITLE = localizeSync(match.context.locale, META_TITLE_MESSAGES);
  const META_DESCRIPTION = localizeSync(match.context.locale, META_DESCRIPTION_MESSAGES);
  const META_KEYWORDS = localizeSync(match.context.locale, META_KEYWORDS_MESSAGES);
    const pageUrl = getCanonicalUrl("/geo");
    const pages = loaderData?.pages ?? [];
    const structuredData = {
      "@context": "https://schema.org",
      "@type": "CollectionPage",
      "@id": pageUrl,
      url: pageUrl,
      name: META_TITLE,
      description: META_DESCRIPTION,
      about: {
        "@type": "SoftwareApplication",
        name: "Moneko",
        applicationCategory: "FinanceApplication",
      },
      mainEntity: {
        "@type": "ItemList",
        itemListElement: pages.map((page, index) => ({
          "@type": "ListItem",
          position: index + 1,
          name: page.title,
          description: page.description,
          url: getCanonicalUrl(`/${page.slug}`),
        })),
      },
    };

    return {
      meta: seo({
        title: META_TITLE,
        description: META_DESCRIPTION,
        keywords: META_KEYWORDS,
        image: "https://moneko.io/og-img.png",
        url: pageUrl,
      }),
      links: [{ rel: "canonical", href: pageUrl }],
      scripts: [
        {
          type: "application/ld+json",
          children: JSON.stringify(structuredData),
        },
      ],
    };
  },
});

function GeoHubPage() {
  const t = useT("geo");
  const pages = [...Route.useLoaderData().pages].sort((left, right) =>
    left.title.localeCompare(right.title),
  );

  return (
    <main className="bg-background min-h-screen py-20 md:py-24">
      <div className="container mx-auto max-w-6xl px-4 md:px-6">
        <div className="mx-auto max-w-4xl text-center">
          <p className="text-primary text-sm font-semibold tracking-[0.18em] uppercase">
            {t("geo_hub")}
          </p>
          <h1 className="text-foreground mt-4 text-4xl font-extrabold tracking-tight sm:text-5xl md:text-6xl">
            {t("query_aligned_landing_pages_for_budgeting_and")}
          </h1>
          <p className="text-muted-foreground mx-auto mt-6 max-w-3xl text-lg leading-8 md:text-xl">
            {t("this_hub_clusters_monekos_high_intent_geo")}
          </p>
        </div>

        <div className="mt-14 grid gap-5 md:grid-cols-2 xl:grid-cols-3">
          {pages.map((page) => (
            <LocalizedAnchor
              key={page.slug}
              href={`/${page.slug}`}
              className="bg-card border-border/60 hover:border-primary/30 rounded-[28px] border p-6 shadow-sm transition hover:-translate-y-0.5 hover:shadow-md"
            >
              <p className="text-primary text-xs font-semibold tracking-[0.18em] uppercase">
                {page.eyebrow ?? "Moneko"}
              </p>
              <h2 className="text-foreground mt-3 text-xl font-bold tracking-tight">
                {page.pageTitle ?? page.title}
              </h2>
              <p className="text-muted-foreground mt-3 text-sm leading-7">
                {page.pageDescription ?? page.description}
              </p>
              <div className="mt-5 flex flex-wrap gap-2">
                {(page.keyTakeaways ?? []).slice(0, 2).map((item) => (
                  <span
                    key={item}
                    className="bg-background border-border/50 text-foreground rounded-full border px-3 py-1 text-xs"
                  >
                    {item}
                  </span>
                ))}
              </div>
            </LocalizedAnchor>
          ))}
        </div>
      </div>
    </main>
  );
}

function isGeoLandingPage(
  page: GeoLandingPage | null,
): page is GeoLandingPage {
  return page !== null;
}
