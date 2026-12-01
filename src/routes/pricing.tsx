/**
 * Sample checkout URLs:
 * - Monthly + MONEKO-3:    /checkout?plan=plus&billing=monthly&promo=MONEKO-3
 * - Yearly paid upfront + MONEKO100: /checkout?plan=plus&billing=yearly&promo=MONEKO100
 * - Lifetime: /checkout?plan=lifetime
 */

import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";
import { createMonekoFreeOffer } from "@/utils/app-schema";
import { seo } from "@/utils/seo";

// Added new pro-max components

const DISCORD_URL = "https://discord.gg/M2Dgujvtze";

export const Route = createFileRoute("/pricing")({
  component: lazyRouteComponent(
    () => import("@/components/performance/pricing-route-component"),
    "PricingRouteComponent",
  ),
  head: () => {
    const pageUrl = "https://moneko.io/pricing";
    const meta = seo({
      title:
        "Moneko Plus Pricing | AI Budgeting App for Individuals & Households",
      description:
        "Moneko Plus includes flexible monthly billing, a discounted yearly plan paid upfront, and lifetime access options for AI expense capture, reports, scenarios, wallets, Spaces, bank sync, and multi-currency tools.",
      keywords:
        "moneko pricing, moneko plus, AI budgeting app pricing, budgeting app subscription, envelope budgeting app, household budgeting app, WhatsApp expense tracker, personal finance app subscription",
      image: "https://moneko.io/og-img.png",
      url: pageUrl,
    });

    const structuredData = {
      "@context": "https://schema.org",
      "@type": "SoftwareApplication",
      "@id": "https://moneko.io/#software",
      name: "Moneko",
      description:
        "Moneko is an AI-assisted budgeting app that helps you capture spending, organize pockets (envelopes), manage recurring items, and plan scenarios across personal and household finances.",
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
          children: JSON.stringify(structuredData),
        },
      ],
    };
  },
});
