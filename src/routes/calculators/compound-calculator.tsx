import CompoundCalculator from "@/components/calculators/compound/compound-calculator";
import { CompoundCalculatorSEOContent } from "@/components/calculators/compound/compound-seo-contents";
import { createFileRoute } from "@tanstack/react-router";

import { seo } from "@/utils/seo";
import { useNavigate } from "@tanstack/react-router";
import { AmbientHaloLayout } from "@/layouts/ambient-halo-layout";
import { HomeHeader } from "@/components/index/header";
import BreadCrumbsHeader from "@/components/ui/breadcrumbs";
import { StructuredData } from "@/components/seo/structured-data";
import {
  KeyTakeaways,
  QuickFacts,
  AtAGlance,
  FinancialTips,
} from "@/components/seo/content-blocks";
import { getCalculatorScreenshotData } from "@/utils/responsive-screenshots";
import {
  InvestmentReturnsBenchmarks,
  EconomicIndicatorsTable,
} from "@/components/seo/financial-data-tables";
import {
  RelatedResources,
  getRelatedResourcesForCalculator,
} from "@/components/seo/related-resources";
import { useT } from "@/i18n/react";
import { getT } from "@/i18n/store";

export const Route = createFileRoute("/calculators/compound-calculator")({
  component: CompoundCalculatorPage,
  head: ({ match }) => {
  const t = getT(match.context.locale, "calculators_compound-calculator");
    const pageUrl = "https://moneko.io/calculators/compound-calculator";
    const meta = seo({
      title: t("compound_interest_calculator_investment_growth"),
      description:
        t("calculate_compound_interest_on_investments_with"),
      keywords:
        t("compound_interest_calculator_investment_growth_2"),
      image: "https://moneko.io/og-img.png",
      url: pageUrl,
    });

    return {
      meta,
      links: [
        {
          rel: "canonical",
          href: pageUrl,
        },
      ],
    };
  },
});

function CompoundCalculatorPage() {
  const t = useT("calculators_compound-calculator");
  const navigate = useNavigate();
  const screenshotData = getCalculatorScreenshotData("compound-calculator");

  return (
    <AmbientHaloLayout>
      {/* HowTo Schema for Compound Interest Calculation */}
      <StructuredData
        type="howto"
        data={{
          name: t("how_to_calculate_compound_interest_for"),
          description:
            t("learn_how_to_calculate_compound_interest_to"),
          totalTime: "PT5M",
          estimatedCost: {
            currency: "USD",
            value: "0",
          },
          image: screenshotData.screenshot,
          steps: [
            {
              name: t("enter_your_initial_investment_amount"),
              text: t("input_the_principal_amount_you_plan_to"),
              url: "https://moneko.io/calculators/compound-calculator#principal",
            },
            {
              name: t("set_your_expected_annual_interest_rate"),
              text: t("enter_the_annual_interest_rate_you_expect"),
              url: "https://moneko.io/calculators/compound-calculator#rate",
            },
            {
              name: t("choose_your_investment_timeline"),
              text: t("select_how_many_years_you_plan_to"),
              url: "https://moneko.io/calculators/compound-calculator#time",
            },
            {
              name: t("select_compounding_frequency"),
              text: t("choose_how_often_interest_is_compounded_annually"),
              url: "https://moneko.io/calculators/compound-calculator#frequency",
            },
            {
              name: t("add_regular_contributions_optional"),
              text: t("enter_any_additional_monthly_or_annual"),
              url: "https://moneko.io/calculators/compound-calculator#contributions",
            },
            {
              name: t("review_your_growth_projection"),
              text: t("analyze_the_results_showing_your_future_value"),
              url: "https://moneko.io/calculators/compound-calculator#results",
            },
          ],
        }}
      />

      {/* Software Application Schema */}
      <StructuredData
        type="software"
        data={{
          name: t("compound_interest_calculator"),
          description:
            t("free_online_calculator_to_visualize_how"),
          url: "https://moneko.io/calculators/compound-calculator",
          applicationCategory: "FinanceApplication",
          operatingSystem: "Any",
          requirements: t("web_browser_javascript_enabled"),
          softwareVersion: "2.1",
          screenshot: [screenshotData.screenshot],
          publisher: {
            name: "Moneko",
            url: "https://moneko.io",
            logo: "https://moneko.io/logo192.png",
          },
        }}
      />

      <div className="container mx-auto px-4 py-4 md:px-8 lg:px-12">
        <HomeHeader />
        <div className="mt-4 mb-8">
          <BreadCrumbsHeader />
        </div>
        <h1 className="text-foreground dark:text-dark-foreground mb-8 text-center text-3xl font-bold">
          {t("compound_interest_calculator")}
        </h1>
        <p className="mb-6 text-center text-lg text-gray-700 dark:text-gray-300">
          {t("discover_the_power_of_compound_interest_and")}
        </p>

        {/* Content Attribution & Credibility */}
        <div className="mb-8 border-t border-b border-gray-200 py-4 text-center text-sm text-gray-500 dark:border-gray-700 dark:text-gray-400">
          <p className="mb-1">
            {t.rich("last_updated_september_7_2025_reviewed_by", [<strong />, <strong />])}
          </p>
          <p>
            {t.rich("data_sources_federal_reserve_economic_data_fred", [<strong />])}
          </p>
        </div>

        <CompoundCalculator />

        {/* AI-Optimized Content Blocks */}
        <div className="mt-12 space-y-8">
          <KeyTakeaways
            title={t("compound_interest_key_takeaways")}
            points={[
              t("compound_interest_earns_returns_on_both_your"),
              t("starting_early_is_crucial_even_small_amounts"),
              t("higher_contribution_frequency_and_compounding"),
              t("the_rule_of_72_helps_estimate_doubling"),
              t("tax_advantaged_accounts_like_401_k_s"),
            ]}
          />

          <QuickFacts
            title={t("compound_interest_quick_facts")}
            facts={[
              {
                label: t("historical_stock_market_return"),
                value: t("7_10_annually"),
                description:
                  t("s_p_500_average_over_the_past"),
              },
              {
                label: t("doubling_time_at_7"),
                value: t("10_3_years"),
                description:
                  t("your_money_doubles_approximately_every_10_years"),
              },
              {
                label: t("impact_of_starting_early"),
                value: t("2_3x_more_wealth"),
                description:
                  t("starting_at_25_vs_35_can_result"),
              },
              {
                label: t("power_of_monthly_contributions"),
                value: t("500_month_1_37m"),
                description:
                  t("at_7_annual_return_over_30_years"),
              },
            ]}
          />

          <AtAGlance
            title={t("compound_interest_at_a_glance")}
            items={[
              {
                category: t("best_for"),
                details:
                  t("long_term_investing_retirement_planning_building"),
              },
              {
                category: t("time_horizon"),
                details: t("minimum_5_10_years_ideal_for_20"),
              },
              {
                category: t("risk_level"),
                details:
                  t("varies_by_investment_type_savings_accounts_low"),
              },
              {
                category: t("tax_considerations"),
                details:
                  t("use_tax_advantaged_accounts_401k_ira_to"),
              },
              {
                category: t("key_factors"),
                details:
                  t("principal_amount_interest_rate_time_period"),
              },
            ]}
          />

          <FinancialTips
            title={t("compound_interest_pro_tips")}
            level="beginner"
            tips={[
              t("start_with_any_amount_even_25_month"),
              t("automate_your_investments_to_ensure_consistent"),
              t("reinvest_all_dividends_and_interest_to_maximize"),
              t("use_the_pay_yourself_first_strategy_invest"),
              t("dont_panic_during_market_downturns_stay_invested"),
              t("consider_increasing_contributions_by_1_annually"),
            ]}
          />
        </div>

        {/* Current Market Data Tables */}
        <div className="mt-12 space-y-8">
          <h2 className="text-foreground dark:text-dark-foreground mb-6 text-center text-2xl font-bold">
            {t("current_market_data_september_2025")}
          </h2>

          <InvestmentReturnsBenchmarks />
          <EconomicIndicatorsTable />
        </div>

        {/* FAQ Schema for Compound Interest Calculator */}
        <StructuredData
          type="faq"
          data={[
            {
              question: t("what_is_compound_interest_and_how_does"),
              answer:
                t("compound_interest_is_interest_calculated_on_both"),
            },
            {
              question:
                t("how_often_should_interest_compound_for_maximum"),
              answer:
                t("the_more_frequently_interest_compounds_the_more"),
            },
            {
              question:
                t("whats_the_difference_between_compound_interest"),
              answer:
                t("simple_interest_is_calculated_only_on_the"),
            },
            {
              question:
                t("how_can_i_use_compound_interest_for"),
              answer:
                t("start_investing_early_and_consistently_to"),
            },
            {
              question:
                t("what_interest_rate_should_i_expect_for"),
              answer:
                t("interest_rates_vary_by_investment_type_savings"),
            },
          ]}
        />

        <CompoundCalculatorSEOContent />

        <RelatedResources
          className="mt-12"
          title={t("related_guides_and_calculators")}
          resources={getRelatedResourcesForCalculator(
            "/calculators/compound-calculator",
          )}
        />
      </div>
    </AmbientHaloLayout>
  );
}
