"use client";

import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";
import { loadStaticBlogs, summarizeBlog } from "@/lib/static-blogs";
import { seo } from "@/utils/seo";
import { getCanonicalUrl } from "@/utils/canonical";
import { getT } from "@/i18n/store";

export const Route = createFileRoute("/blogs/")({
  loader: async () => {
    return { blogs: (await loadStaticBlogs()).map(summarizeBlog) };
  },
  component: lazyRouteComponent(
    () => import("@/components/performance/blogs-index-route-component"),
    "BlogsIndexRouteComponent",
  ),
  head: ({ match, loaderData }) => {
  const t = getT(match.context.locale, "blogs");
    const listingBlogs = loaderData?.blogs || [];
    const title =
      t("moneko_financial_education_blog_expert_personal");
    const description =
      t("explore_expert_insights_on_personal_finance");
    const keywords =
      t("moneko_blog_financial_education_blog_money");
    const imageUrl = "https://moneko.io/og-img.png";
    const pageUrl = getCanonicalUrl("/blogs");

    const meta = seo({
      title,
      description,
      keywords,
      image: imageUrl,
      url: pageUrl,
    });

    const structuredData = {
      "@context": "https://schema.org",
      "@type": "CollectionPage",
      headline:
        t("moneko_financial_education_blog_expert_personal_2"),
      description,
      url: pageUrl,
      publisher: {
        "@type": "Organization",
        name: "Moneko",
        alternateName: t("moneko_app"),
        logo: {
          "@type": "ImageObject",
          url: "https://moneko.io/og-img.png",
        },
        sameAs: [
          "https://www.facebook.com/monekoapp",
          "https://twitter.com/monekoapp",
          "https://www.linkedin.com/company/moneko",
          "https://www.instagram.com/monekoapp",
        ],
      },
      mainEntity: {
        "@type": "ItemList",
        itemListElement: listingBlogs.slice(0, 10).map((blog, index) => ({
          "@type": "ListItem",
          position: index + 1,
          url: `https://moneko.io/blogs/${blog.slug}`,
          name: blog.title,
        })),
      },
      about: {
        "@type": "Thing",
        name: t("personal_finance_education"),
        description:
          t("financial_literacy_budgeting_investing_and_money"),
      },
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
          children: JSON.stringify(structuredData).replace(/</g, "\\u003c"),
        },
      ],
    };
  },
});
