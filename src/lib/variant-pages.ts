/**
 * Loader and head shared by the two URL families that render a variant.
 * `/budgeting-app/<slug>` is the canonical one.
 */
import { notFound } from "@tanstack/react-router";

import featurePages from "@/data/features/feature-pages.json";
import { pageLink } from "@/data/features/links";
import type { Locale } from "@/i18n/locales";
import type { RouterI18n } from "@/i18n/router";
import { getPassiveIncomePage } from "@/lib/passive-income-pages";
import { getCanonicalUrl } from "@/utils/canonical";
import { seo } from "@/utils/seo";
import { jsonLdScript, topicSchema } from "@/utils/topic-schema";

const RELATED = [
  "/features/pockets-system",
  "/features/receipt-scanner",
  "/features/wallets",
  "/features/household-mode",
];

export async function loadVariantPage(
  slug: string,
  context: { locale: Locale; i18n: RouterI18n },
) {
  const page = await getPassiveIncomePage(slug);
  if (!page) throw notFound();

  const data = await context.i18n.localize(context.locale, {
    ...page,
    related: RELATED.map(pageLink),
    crumbs: {
      home: featurePages.shared.home,
      features: featurePages.shared.features,
    },
  });
  return { ...data, slug } as any;
}

export function variantHead(data: any, locale: Locale) {
  if (!data) return {};
  const path: string = data.canonical ?? `/budgeting-app/${data.slug}`;
  const url = getCanonicalUrl(path);

  return {
    meta: seo({
      title: data.meta.title,
      description: data.meta.description,
      keywords: data.meta.keywords,
      url,
      image: "https://moneko.io/og-img.png",
    }),
    links: [{ rel: "canonical", href: url }],
    scripts: [
      jsonLdScript(
        topicSchema({
          locale,
          path,
          name: data.hero.title,
          description: data.meta.description,
          breadcrumbs: [
            { name: data.crumbs.home, path: "/" },
            { name: data.crumbs.features, path: "/features" },
            { name: data.hero.title, path },
          ],
        }),
      ),
    ],
  };
}
