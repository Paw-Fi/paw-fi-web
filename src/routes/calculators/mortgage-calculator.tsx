import { MortgageCalculator } from "@/components/calculators/mortgage/mortgage";
import { MortgageCalculatorSEOContent } from "@/components/calculators/mortgage/mortgage-seo-contents";
import { createFileRoute } from "@tanstack/react-router";

import { seo } from "@/utils/seo";
import { getCanonicalUrl } from "@/utils/canonical";
import { useNavigate } from "@tanstack/react-router";
import { HomeHeader } from "@/components/index/header";
import BreadCrumbsHeader from "@/components/ui/breadcrumbs";
import { AmbientHaloLayout } from "@/layouts/ambient-halo-layout";
import { StructuredData } from "@/components/seo/structured-data";
import {
  KeyTakeaways,
  QuickFacts,
  AtAGlance,
  ComparisonBlock,
} from "@/components/seo/content-blocks";
import { getCalculatorScreenshotData } from "@/utils/responsive-screenshots";
import {
  CurrentMortgageRates,
  EconomicIndicatorsTable,
} from "@/components/seo/financial-data-tables";
import {
  RelatedResources,
  getRelatedResourcesForCalculator,
} from "@/components/seo/related-resources";
import { useT } from "@/i18n/react";
import { getT } from "@/i18n/store";

export const Route = createFileRoute("/calculators/mortgage-calculator")({
  component: MortgageCalculatorPage,
  head: ({ match }) => {
  const t = getT(match.context.locale, "calculators_mortgage-calculator");
    // Use the canonical helper to ensure consistent URLs
    const routePath = "/calculators/mortgage-calculator";
    const pageUrl = getCanonicalUrl(routePath);
    const meta = seo({
      title: t("mortgage_calculator_home_loan_payment_estimator"),
      description:
        t("calculate_monthly_mortgage_payments_with_free"),
      keywords:
        t("mortgage_calculator_home_loan_calculator"),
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
function MortgageCalculatorPage() {
  const t = useT("calculators_mortgage-calculator");
  const navigate = useNavigate();
  const screenshotData = getCalculatorScreenshotData("mortgage-calculator");

  return (
    <AmbientHaloLayout>
      {/* HowTo Schema for Mortgage Calculation */}
      <StructuredData
        type="howto"
        data={{
          name: t("how_to_calculate_monthly_mortgage_payments_and"),
          description:
            t("step_by_step_guide_to_calculate_your"),
          totalTime: "PT10M",
          estimatedCost: {
            currency: "USD",
            value: "0",
          },
          image: screenshotData.screenshot,
          steps: [
            {
              name: t("enter_your_home_purchase_price"),
              text: t("input_the_total_purchase_price_of_the"),
              url: "https://moneko.io/calculators/mortgage-calculator#purchase-price",
            },
            {
              name: t("calculate_your_down_payment"),
              text: t("enter_your_down_payment_amount_or_percentage"),
              url: "https://moneko.io/calculators/mortgage-calculator#down-payment",
            },
            {
              name: t("set_your_mortgage_interest_rate"),
              text: t("input_the_annual_interest_rate_offered_by"),
              url: "https://moneko.io/calculators/mortgage-calculator#interest-rate",
            },
            {
              name: t("choose_your_loan_term"),
              text: t("select_your_mortgage_term_length_15_20"),
              url: "https://moneko.io/calculators/mortgage-calculator#loan-term",
            },
            {
              name: t("add_property_taxes_and_insurance"),
              text: t("include_annual_property_taxes_and_homeowners"),
              url: "https://moneko.io/calculators/mortgage-calculator#taxes-insurance",
            },
            {
              name: t("include_pmi_if_applicable"),
              text: t("add_private_mortgage_insurance_if_your_down"),
              url: "https://moneko.io/calculators/mortgage-calculator#pmi",
            },
            {
              name: t("review_your_complete_piti_payment"),
              text: t("analyze_your_total_monthly_payment_breakdown_and"),
              url: "https://moneko.io/calculators/mortgage-calculator#results",
            },
            {
              name: t("plan_your_home_buying_budget"),
              text: t("use_the_results_to_determine_affordability_and"),
              url: "https://moneko.io/calculators/mortgage-calculator#budget-planning",
            },
          ],
        }}
      />

      {/* Software Application Schema */}
      <StructuredData
        type="software"
        data={{
          name: t("mortgage_payment_calculator"),
          description:
            t("comprehensive_mortgage_calculator_with_piti"),
          url: "https://moneko.io/calculators/mortgage-calculator",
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
          {t("mortgage_calculator")}
        </h1>
        <p className="mb-6 text-center text-lg text-gray-700 dark:text-gray-300">
          {t("calculate_your_monthly_mortgage_payments_piti")}
        </p>

        {/* Content Attribution & Credibility */}
        <div className="mb-8 border-t border-b border-gray-200 py-4 text-center text-sm text-gray-500 dark:border-gray-700 dark:text-gray-400">
          <p className="mb-1">
            {t.rich("last_updated_september_7_2025_reviewed_by", [<strong />, <strong />])}
          </p>
          <p>
            {t.rich("data_sources_freddie_mac_primary_mortgage_market", [<strong />])}
          </p>
        </div>

        <MortgageCalculator />

        {/* AI-Optimized Content Blocks */}
        <div className="mt-12 space-y-8">
          <KeyTakeaways
            title={t("mortgage_payment_key_takeaways")}
            points={[
              t("piti_principal_interest_taxes_insurance_is_your"),
              t("putting_20_down_eliminates_pmi_private_mortgage"),
              t("15_year_mortgages_have_higher_payments_but"),
              t("keep_your_debt_to_income_ratio_dti"),
              t("interest_rates_significantly_impact"),
            ]}
          />

          <QuickFacts
            title={t("mortgage_planning_guidelines")}
            facts={[
              {
                label: t("down_payment_options"),
                value: "3% - 20%",
                description:
                  t("fha_loans_start_at_3_5_conventional"),
              },
              {
                label: t("pmi_requirement"),
                value: t("less_than_20_down"),
                description:
                  t("private_mortgage_insurance_required_with_smaller"),
              },
              {
                label: t("28_36_rule"),
                value: t("housing_28_total_debt_36"),
                description: t("recommended_debt_to_income_ratio_guidelines"),
              },
              {
                label: t("credit_score_impact"),
                value: t("620_minimum"),
                description: t("higher_scores_qualify_for_better_interest_rates"),
              },
            ]}
          />

          <ComparisonBlock
            title={t("15_year_vs_30_year_mortgage_comparison")}
            leftTitle={t("15_year_mortgage")}
            rightTitle={t("30_year_mortgage")}
            comparisons={[
              {
                category: t("monthly_payment"),
                left: t("higher_payment"),
                right: t("lower_payment"),
              },
              {
                category: t("total_interest_paid"),
                left: t("much_less_interest"),
                right: t("more_interest_overall"),
              },
              {
                category: t("interest_rate"),
                left: t("typically_0_25_0_5_lower"),
                right: t("slightly_higher_rate"),
              },
              {
                category: t("equity_building"),
                left: t("builds_equity_faster"),
                right: t("slower_equity_building"),
              },
              {
                category: t("best_for"),
                left: t("high_income_want_to_save_on_interest"),
                right: t("need_lower_monthly_payment_first_time_buyers"),
              },
            ]}
          />

          <AtAGlance
            title={t("mortgage_planning_at_a_glance")}
            items={[
              {
                category: t("ideal_credit_score"),
                details:
                  t("740_for_best_rates_620_minimum_for"),
              },
              {
                category: t("down_payment_options"),
                details: t("conventional_3_20_fha_3_5_va"),
              },
              {
                category: t("closing_costs"),
                details:
                  t("2_5_of_home_price_lender_fees"),
              },
              {
                category: t("pre_approval_benefits"),
                details:
                  t("know_your_budget_faster_offers_stronger"),
              },
              {
                category: t("rate_lock_period"),
                details:
                  t("30_60_days_typical_protects_against_rate"),
              },
            ]}
          />
        </div>

        {/* Current Market Data Tables */}
        <div className="mt-12 space-y-8">
          <h2 className="text-foreground dark:text-dark-foreground mb-6 text-center text-2xl font-bold">
            {t("current_mortgage_rates_september_2025")}
          </h2>

          <CurrentMortgageRates />
          <EconomicIndicatorsTable />
        </div>

        {/* Comprehensive Voice Search Optimized FAQ Schema */}
        <StructuredData
          type="faq"
          data={[
            // Core Mortgage Questions
            {
              question: t("how_much_house_can_i_afford_with"),
              answer:
                t("generally_you_can_afford_a_house_that"),
            },
            {
              question: t("what_will_my_monthly_mortgage_payment_be"),
              answer:
                t("your_monthly_mortgage_payment_called_piti"),
            },
            {
              question: t("should_i_get_a_15_year_or"),
              answer:
                t("30_year_mortgages_have_lower_monthly_payments"),
            },
            {
              question: t("how_much_should_i_put_down_when"),
              answer:
                t("while_20_down_eliminates_pmi_private_mortgage"),
            },

            // Affordability and Budget Questions
            {
              question: t("can_i_afford_a_400_000_house"),
              answer:
                t("to_afford_a_400_000_house_you"),
            },
            {
              question: t("what_if_i_cant_afford_20_down"),
              answer:
                t("you_can_still_buy_a_home_with"),
            },
            {
              question: t("how_do_i_calculate_how_much_house"),
              answer:
                t("use_the_28_36_rule_housing_costs"),
            },

            // What-If Scenarios
            {
              question: t("what_happens_if_mortgage_rates_go_up"),
              answer:
                t("get_a_rate_lock_from_your_lender"),
            },
            {
              question: t("what_if_i_lose_my_job_after"),
              answer:
                t("contact_your_lender_immediately_to_discuss"),
            },
            {
              question: t("should_i_buy_now_or_wait_for"),
              answer:
                t("timing_the_market_is_difficult_if_youre"),
            },

            // Technical Mortgage Terms
            {
              question: t("what_is_piti_and_why_does_it"),
              answer:
                t("piti_stands_for_principal_interest_taxes_and"),
            },
            {
              question: t("what_is_pmi_and_when_can_i"),
              answer:
                t("private_mortgage_insurance_pmi_protects_lenders"),
            },
            {
              question: t("whats_the_difference_between_apr_and_interest"),
              answer:
                t("interest_rate_is_the_yearly_cost_of"),
            },

            // Comparison Questions
            {
              question: t("is_it_better_to_rent_or_buy"),
              answer:
                t("buy_if_youll_stay_5_years_have"),
            },
            {
              question: t("should_i_pay_off_my_mortgage_early"),
              answer:
                t("if_your_mortgage_rate_is_below_6"),
            },

            // Process and Timeline Questions
            {
              question: t("how_long_does_it_take_to_get"),
              answer:
                t("pre_approval_takes_1_3_days_with"),
            },
            {
              question: t("what_credit_score_do_i_need_to"),
              answer:
                t("minimum_credit_scores_fha_loans_580_conventional"),
            },
            {
              question: t("how_much_are_closing_costs_and_who"),
              answer:
                t("closing_costs_typically_run_2_5_of"),
            },
          ]}
        />

        <MortgageCalculatorSEOContent />

        <RelatedResources
          className="mt-12"
          title={t("related_guides_and_calculators")}
          resources={getRelatedResourcesForCalculator(
            "/calculators/mortgage-calculator",
          )}
        />
      </div>
    </AmbientHaloLayout>
  );
}
