import { localizePath, type Locale } from "@/i18n/locales";
import { SITE_ORIGIN } from "@/i18n/seo-tags";

interface TopicSchemaInput {
  locale: Locale;
  /** English path, without a language prefix. */
  path: string;
  name: string;
  description: string;
  breadcrumbs: { name: string; path: string }[];
  faq?: { question: string; answer: string }[];
  type?: "WebPage" | "CollectionPage";
}

/** JSON-LD for a feature or topic page, with URLs in the page's language. */
export function topicSchema({
  locale,
  path,
  name,
  description,
  breadcrumbs,
  faq,
  type = "WebPage",
}: TopicSchemaInput) {
  const absolute = (target: string) =>
    `${SITE_ORIGIN}${localizePath(target, locale)}`;
  const url = absolute(path);

  return {
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": type,
        "@id": `${url}#webpage`,
        url,
        name,
        description,
        isPartOf: { "@type": "WebSite", name: "Moneko", url: SITE_ORIGIN },
        about: {
          "@type": "SoftwareApplication",
          name: "Moneko",
          applicationCategory: "FinanceApplication",
          operatingSystem: "iOS, Android, Web",
          url: SITE_ORIGIN,
        },
        breadcrumb: { "@id": `${url}#breadcrumb` },
      },
      {
        "@type": "BreadcrumbList",
        "@id": `${url}#breadcrumb`,
        itemListElement: breadcrumbs.map((crumb, index) => ({
          "@type": "ListItem",
          position: index + 1,
          name: crumb.name,
          item: absolute(crumb.path),
        })),
      },
      ...(faq?.length
        ? [
            {
              "@type": "FAQPage",
              "@id": `${url}#faq`,
              mainEntity: faq.map((entry) => ({
                "@type": "Question",
                name: entry.question,
                acceptedAnswer: { "@type": "Answer", text: entry.answer },
              })),
            },
          ]
        : []),
    ],
  };
}

export function jsonLdScript(schema: object) {
  return {
    type: "application/ld+json",
    children: JSON.stringify(schema).replace(/</g, "\\u003c"),
  };
}
