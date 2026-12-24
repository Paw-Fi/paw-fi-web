/**
 * Sample checkout URLs:
 * - Monthly + MONEKO-3:    /checkout?plan=plus&billing=monthly&promo=MONEKO-3
 * - Yearly paid upfront + MONEKO100: /checkout?plan=plus&billing=yearly&promo=MONEKO100
 * - Lifetime: /checkout?plan=lifetime
 */

import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";
import { createMonekoFreeOffer } from "@/utils/app-schema";
import { seo } from "@/utils/seo";
import { getT, localizeSync } from "@/i18n/store";

// Added new pro-max components

const DISCORD_URL = "https://discord.gg/M2Dgujvtze";

export const Route = createFileRoute("/pricing")({
  component: lazyRouteComponent(
    () => import("@/components/performance/pricing-route-component"),
    "PricingRouteComponent",
  ),
  head: ({ match }) => {
  const t = getT(match.context.locale, "pricing");
    const pageUrl = "https://moneko.io/pricing";
    const meta = seo({
      title:
        t("moneko_plus_pricing_ai_budgeting_app_for"),
      description:
        t("moneko_plus_includes_flexible_monthly_billing_a"),
      keywords:
        t("moneko_pricing_moneko_plus_ai_budgeting_app"),
      image: "https://moneko.io/og-img.png",
      url: pageUrl,
    });

    const structuredData = {
      "@context": "https://schema.org",
      "@type": "SoftwareApplication",
      "@id": "https://moneko.io/#software",
      name: "Moneko",
      description:
        t("moneko_is_an_ai_assisted_budgeting_app"),
      image: "https://moneko.io/og-img.png",
      applicationCategory: "FinanceApplication",
      operatingSystem: "iOS, Android, Web",
      // The public URL personalizes paid prices after hydration. The free offer is market-independent.
      offers: createMonekoFreeOffer(pageUrl),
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
          children: JSON.stringify(
            localizeSync(match.context.locale, structuredData),
          ),
        },
      ],
    };
  },
});
