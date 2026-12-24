import { createFileRoute, Link } from "@tanstack/react-router";
import { seo } from "@/utils/seo";
import { getCanonicalUrl } from "@/utils/canonical";
import type { FileRoutesByTo } from "@/routeTree.gen";
import { useLocalized, useT } from "@/i18n/react";
import { getT, localizeSync } from "@/i18n/store";

interface GuideListItem {
  slug: GuideSlug;
  title: string;
  description: string;
}

export const Route = createFileRoute("/guides/")({
  component: GuidesIndexRoute,
  head: ({ match }) => {
  const t = getT(match.context.locale, "guides");
  const GUIDES = localizeSync(match.context.locale, GUIDES_MESSAGES);
    const pageUrl = getCanonicalUrl("/guides");
    const title =
      t("personal_finance_guides_step_by_step_money");
    const description =
      t("browse_step_by_step_personal_finance_guides");

    const meta = seo({
      title,
      description,
      keywords:
        t("personal_finance_guides_money_guides_budgeting"),
      image: "https://moneko.io/og-img.png",
      url: pageUrl,
    });

    const structuredData = {
      "@context": "https://schema.org",
      "@type": "CollectionPage",
      name: t("personal_finance_guides"),
      description,
      url: pageUrl,
      mainEntity: {
        "@type": "ItemList",
        name: t("finance_guides"),
        itemListElement: GUIDES.map((guide, index) => ({
          "@type": "ListItem",
          position: index + 1,
          url: getCanonicalUrl(`/guides/${guide.slug}`),
          name: guide.title,
        })),
      },
    };

    return {
      meta,
      links: [{ rel: "canonical", href: pageUrl }],
      scripts: [
        {
          type: "application/ld+json",
          children: JSON.stringify(structuredData).replace(/</g, "\\u003c"),
        },
      ],
    };
  },
});

function GuidesIndexRoute() {
  const t = useT("guides");
  const GUIDES = useLocalized(GUIDES_MESSAGES);
  return (
    <main className="mx-auto max-w-6xl px-4 py-12 sm:px-6 lg:px-8">
      <header className="mb-10">
        <h1 className="text-foreground text-4xl font-bold">
          {t("personal_finance_guides_2")}
        </h1>
        <p className="text-muted-foreground mt-3 max-w-3xl text-lg">
          {t("step_by_step_explanations_examples_and")}
        </p>
      </header>

      <section aria-label={t("guides")} className="grid gap-6 md:grid-cols-2">
        {GUIDES.map((guide) => (
          <Link
            key={guide.slug}
            to={`/guides/${guide.slug}`}
            className="border-border/50 bg-moneko-background/90 hover:border-primary/40 block rounded-2xl border p-6 shadow-sm transition-colors"
          >
            <h2 className="text-foreground text-xl font-semibold">
              {guide.title}
            </h2>
            <p className="text-muted-foreground mt-2 text-sm leading-relaxed">
              {guide.description}
            </p>
            <span className="text-primary mt-4 inline-block text-sm font-medium">
              {t("read_guide")}
            </span>
          </Link>
        ))}
      </section>
    </main>
  );
}

const GUIDES_MESSAGES: GuideListItem[] = [
  {
    slug: "how-to-calculate-net-worth",
    title: "t:guides.how_to_calculate_net_worth",
    description:
      "t:guides.a_step_by_step_breakdown_of_assets",
  },
  {
    slug: "how-to-calculate-emergency-fund",
    title: "t:guides.how_to_calculate_an_emergency_fund",
    description:
      "t:guides.pick_a_target_amount_and_timeline_based",
  },
  {
    slug: "how-to-calculate-debt-to-income-ratio",
    title: "t:guides.how_to_calculate_debt_to_income_dti",
    description:
      "t:guides.compute_your_dti_and_understand_the_thresholds",
  },
  {
    slug: "how-to-calculate-take-home-pay",
    title: "t:guides.how_to_calculate_take_home_pay",
    description:
      "t:guides.estimate_your_paycheck_after_taxes_and",
  },
  {
    slug: "when-will-i-reach-my-savings-goal",
    title: "t:guides.when_will_i_reach_my_savings_goal",
    description:
      "t:guides.translate_a_savings_goal_into_a_monthly",
  },
  {
    slug: "how-much-house-can-i-afford",
    title: "t:guides.how_much_house_can_i_afford",
    description:
      "t:guides.work_from_income_debts_down_payment_and",
  },
  {
    slug: "what-will-my-house-payment-be",
    title: "t:guides.what_will_my_house_payment_be",
    description:
      "t:guides.estimate_mortgage_payment_taxes_insurance_and",
  },
  {
    slug: "how-much-do-i-need-to-retire",
    title: "t:guides.how_much_do_i_need_to_retire",
    description:
      "t:guides.a_practical_framework_to_estimate_a_retirement",
  },
  {
    slug: "should-i-pay-off-debt-or-save-first",
    title: "t:guides.should_i_pay_off_debt_or_save",
    description:
      "t:guides.a_decision_checklist_balancing_interest_rates",
  },
  {
    slug: "401k-vs-ira-complete-comparison",
    title: "t:guides.401_k_vs_ira_complete_comparison",
    description:
      "t:guides.compare_contribution_limits_tax_treatment_and",
  },
  {
    slug: "complete-beginner-guide-to-investing",
    title: "t:guides.beginner_guide_to_investing",
    description:
      "t:guides.understand_accounts_diversification_and_a_simple",
  },
  {
    slug: "financial-terms-glossary",
    title: "t:guides.financial_terms_glossary",
    description:
      "t:guides.50_definitions_with_examples_across_investing",
  },
];

type GuideSlug = ToGuideSlug<keyof FileRoutesByTo>;

type ToGuideSlug<TPath> = TPath extends `/guides/${infer Slug}` ? Slug : never;
