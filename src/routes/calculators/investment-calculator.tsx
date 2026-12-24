import {
  InvestmentCalculator,
  InvestmentCalculatorSEOContent,
} from "@/components/calculators/investment/investment-calculator";
import { createFileRoute } from "@tanstack/react-router";

import { seo } from "@/utils/seo";
import { getCanonicalUrl } from "@/utils/canonical";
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

export const Route = createFileRoute("/calculators/investment-calculator")({
  component: InvestmentCalculatorPage,
  head: ({ match }) => {
  const t = getT(match.context.locale, "calculators_investment-calculator");
    // Use the canonical helper to ensure consistent URLs
    const routePath = "/calculators/investment-calculator";
    const pageUrl = getCanonicalUrl(routePath);
    const meta = seo({
      title: t("investment_calculator_portfolio_growth"),
      description:
        t("calculate_investment_returns_and_portfolio"),
      keywords:
        t("investment_calculator_investment_return"),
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

function InvestmentCalculatorPage() {
  const t = useT("calculators_investment-calculator");
  const navigate = useNavigate();
  const screenshotData = getCalculatorScreenshotData("investment-calculator");

  return (
    <AmbientHaloLayout>
      {/* HowTo Schema for Investment Planning */}
      <StructuredData
        type="howto"
        data={{
          name: t("how_to_calculate_investment_growth_and_plan"),
          description:
            t("step_by_step_guide_to_calculate_investment"),
          totalTime: "PT8M",
          estimatedCost: {
            currency: "USD",
            value: "0",
          },
          image: screenshotData.screenshot,
          steps: [
            {
              name: t("set_your_initial_investment_amount"),
              text: t("enter_the_amount_you_plan_to_invest"),
              url: "https://moneko.io/calculators/investment-calculator#initial-amount",
            },
            {
              name: t("plan_your_regular_contributions"),
              text: t("decide_how_much_youll_add_monthly_or"),
              url: "https://moneko.io/calculators/investment-calculator#contributions",
            },
            {
              name: t("estimate_your_expected_return_rate"),
              text: t("input_a_realistic_annual_return_rate_based"),
              url: "https://moneko.io/calculators/investment-calculator#return-rate",
            },
            {
              name: t("choose_your_investment_timeline"),
              text: t("select_how_long_you_plan_to_invest"),
              url: "https://moneko.io/calculators/investment-calculator#timeline",
            },
            {
              name: t("consider_tax_implications"),
              text: t("factor_in_whether_investments_are_in_taxable"),
              url: "https://moneko.io/calculators/investment-calculator#taxes",
            },
            {
              name: t("analyze_your_growth_projection"),
              text: t("review_the_calculator_results_showing_future"),
              url: "https://moneko.io/calculators/investment-calculator#results",
            },
            {
              name: t("compare_different_scenarios"),
              text: t("test_various_contribution_amounts_timelines_and"),
              url: "https://moneko.io/calculators/investment-calculator#scenarios",
            },
            {
              name: t("create_your_investment_action_plan"),
              text: t("use_the_results_to_choose_investment_accounts"),
              url: "https://moneko.io/calculators/investment-calculator#action-plan",
            },
          ],
        }}
      />

      {/* Software Application Schema */}
      <StructuredData
        type="software"
        data={{
          name: t("investment_growth_calculator"),
          description:
            t("comprehensive_investment_calculator_for"),
          url: "https://moneko.io/calculators/investment-calculator",
          applicationCategory: "FinanceApplication",
          operatingSystem: "Any",
          requirements: t("web_browser_javascript_enabled"),
          softwareVersion: "2.1",
          screenshot: screenshotData.screenshot,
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
          {t("investment_growth_calculator")}
        </h1>
        <p className="mb-6 text-center text-lg text-gray-700 dark:text-gray-300">
          {t("project_your_investment_growth_over_time_and")}
        </p>
        <InvestmentCalculator />

        {/* AI-Optimized Content Blocks */}
        <div className="mt-12 space-y-8">
          <KeyTakeaways
            title={t("investment_growth_key_takeaways")}
            points={[
              t("time_in_the_market_beats_timing_the"),
              t("regular_contributions_through_dollar_cost"),
              t("compound_interest_is_most_powerful_when_you"),
              t("diversified_portfolios_typically_provide_better"),
              t("tax_advantaged_accounts_like_401_k_s"),
              t("higher_potential_returns_usually_come_with"),
            ]}
          />

          <QuickFacts
            title={t("investment_quick_facts")}
            facts={[
              {
                label: t("historical_stock_market_return"),
                value: t("10_annually"),
                description:
                  t("s_p_500_average_annual_return_since"),
              },
              {
                label: t("inflation_impact"),
                value: t("3_annually"),
                description:
                  t("long_term_inflation_rate_that_reduces_purchasing"),
              },
              {
                label: t("dollar_cost_averaging_benefit"),
                value: t("2_4_improvement"),
                description:
                  t("potential_return_improvement_from_consistent"),
              },
              {
                label: t("early_start_advantage"),
                value: t("2_3x_more_wealth"),
                description:
                  t("starting_at_25_vs_35_can_result"),
              },
            ]}
          />

          <AtAGlance
            title={t("investment_planning_at_a_glance")}
            items={[
              {
                category: t("best_investment_timeline"),
                details:
                  t("5_years_minimum_10_years_ideal_for"),
              },
              {
                category: t("recommended_asset_allocation"),
                details:
                  t("age_based_rule_100_minus_your_age"),
              },
              {
                category: t("tax_advantaged_options"),
                details:
                  t("401_k_ira_roth_ira_hsa_prioritize"),
              },
              {
                category: t("risk_vs_return"),
                details:
                  t("conservative_3_5_moderate_6_8_aggressive"),
              },
              {
                category: t("portfolio_rebalancing"),
                details:
                  t("review_annually_rebalance_when_allocations_drift"),
              },
            ]}
          />

          <FinancialTips
            title={t("smart_investment_strategies")}
            level="intermediate"
            tips={[
              t("start_with_index_funds_for_instant"),
              t("maximize_employer_401_k_match_before_investing"),
              t("use_target_date_funds_if_you_prefer"),
              t("keep_3_6_months_expenses_in_high"),
              t("dont_panic_during_market_downturns_historically"),
              t("consider_roth_accounts_when_young_and_in"),
            ]}
          />
        </div>

        {/* Current Market Data Tables */}
        <div className="mt-12 space-y-8">
          <h2 className="text-foreground dark:text-dark-foreground mb-6 text-center text-2xl font-bold">
            {t("current_investment_returns_market_data_september")}
          </h2>

          <InvestmentReturnsBenchmarks />
          <EconomicIndicatorsTable />
        </div>

        {/* FAQ Schema for Investment Calculator */}
        <StructuredData
          type="faq"
          data={[
            {
              question:
                t("whats_a_realistic_return_rate_to_use"),
              answer:
                t("for_long_term_planning_use_7_10"),
            },
            {
              question: t("how_much_should_i_invest_each_month"),
              answer:
                t("financial_experts_recommend_investing_10_20_of"),
            },
            {
              question: t("should_i_invest_in_a_401_k"),
              answer:
                t("first_contribute_enough_to_your_401_k"),
            },
            {
              question:
                t("whats_the_difference_between_roth_and"),
              answer:
                t("traditional_accounts_offer_tax_deductions_now"),
            },
            {
              question: t("how_do_i_start_investing_with_little"),
              answer:
                t("many_brokerages_now_offer_no_minimum_investments"),
            },
            {
              question: t("should_i_pay_off_debt_before_investing"),
              answer:
                t("pay_off_high_interest_debt_credit_cards"),
            },
          ]}
        />

        <InvestmentCalculatorSEOContent />

        <RelatedResources
          className="mt-12"
          title={t("related_guides_and_calculators")}
          resources={getRelatedResourcesForCalculator(
            "/calculators/investment-calculator",
          )}
        />
      </div>
    </AmbientHaloLayout>
  );
}
