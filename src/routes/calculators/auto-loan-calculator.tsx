import { AutoLoanCalculator } from "@/components/calculators/auto-loan/auto-loan-calculator";
import { AutoLoanCalculatorSEOContent } from "@/components/calculators/auto-loan/auto-loan-seo-contents";
import { createFileRoute } from "@tanstack/react-router";
import { seo } from "@/utils/seo";
import { getCanonicalUrl } from "@/utils/canonical";
import BreadCrumbsHeader from "@/components/ui/breadcrumbs";
import { HomeHeader } from "@/components/index/header";
import { AmbientHaloLayout } from "@/layouts/ambient-halo-layout";
import { StructuredData } from "@/components/seo/structured-data";
import {
  KeyTakeaways,
  QuickFacts,
  AtAGlance,
  FinancialTips,
} from "@/components/seo/content-blocks";
import { getCalculatorScreenshotData } from "@/utils/responsive-screenshots";
import {
  AutoLoanRatesTable,
  EconomicIndicatorsTable,
} from "@/components/seo/financial-data-tables";
import {
  RelatedResources,
  getRelatedResourcesForCalculator,
} from "@/components/seo/related-resources";
import { useT } from "@/i18n/react";
import { getT } from "@/i18n/store";

interface AutoLoanInputs {
  price: number | "";
  down: number | "";
  rate: number | "";
  years: number | "";
}

function AutoLoanCalculatorPage() {
  const t = useT("calculators_auto-loan-calculator");
  const screenshotData = getCalculatorScreenshotData("auto-loan-calculator");

  return (
    <AmbientHaloLayout>
      {/* HowTo Schema for Auto Loan Calculation */}
      <StructuredData
        type="howto"
        data={{
          name: t("how_to_calculate_auto_loan_payments_and"),
          description:
            t("step_by_step_guide_to_calculate_auto"),
          totalTime: "PT7M",
          estimatedCost: {
            currency: "USD",
            value: "0",
          },
          image: screenshotData.screenshot,
          steps: [
            {
              name: t("determine_your_car_budget"),
              text: t("set_a_realistic_budget_for_your_car"),
              url: "https://moneko.io/calculators/auto-loan-calculator#budget",
            },
            {
              name: t("research_car_prices_and_trade_in_value"),
              text: t("use_resources_like_kbb_edmunds_or_autotrader"),
              url: "https://moneko.io/calculators/auto-loan-calculator#research",
            },
            {
              name: t("check_your_credit_score"),
              text: t("review_your_credit_report_and_score_to"),
              url: "https://moneko.io/calculators/auto-loan-calculator#credit-score",
            },
            {
              name: t("shop_for_the_best_auto_loan_rate"),
              text: t("compare_rates_from_banks_credit_unions_and"),
              url: "https://moneko.io/calculators/auto-loan-calculator#loan-shopping",
            },
            {
              name: t("calculate_your_monthly_payment"),
              text: t("use_the_auto_loan_calculator_to_determine"),
              url: "https://moneko.io/calculators/auto-loan-calculator#calculate",
            },
            {
              name: t("consider_different_loan_terms"),
              text: t("compare_shorter_terms_lower_total_interest_vs"),
              url: "https://moneko.io/calculators/auto-loan-calculator#loan-terms",
            },
            {
              name: t("factor_in_additional_costs"),
              text: t("include_insurance_registration_taxes_and"),
              url: "https://moneko.io/calculators/auto-loan-calculator#total-costs",
            },
          ],
        }}
      />

      {/* Software Application Schema */}
      <StructuredData
        type="software"
        data={{
          name: t("auto_loan_payment_calculator"),
          description:
            t("comprehensive_car_loan_calculator_with"),
          url: "https://moneko.io/calculators/auto-loan-calculator",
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
          {t("auto_loan_calculator")}
        </h1>
        <p className="mb-6 text-center text-lg text-gray-700 dark:text-gray-300">
          {t("calculate_your_monthly_car_loan_payments_and")}
        </p>
        <AutoLoanCalculator />

        {/* AI-Optimized Content Blocks */}
        <div className="mt-12 space-y-8">
          <KeyTakeaways
            title={t("auto_loan_key_takeaways")}
            points={[
              t("shop_for_auto_loans_before_visiting_the"),
              t("credit_scores_above_720_typically_qualify_for"),
              t("shorter_loan_terms_mean_higher_monthly_payments"),
              t("consider_certified_pre_owned_vehicles_for_better_2"),
              t("factor_in_insurance_maintenance_and_registration"),
              t("avoid_negative_equity_by_making_a_reasonable"),
            ]}
          />

          <QuickFacts
            title={t("auto_loan_quick_facts")}
            facts={[
              {
                label: t("average_auto_loan_rate"),
                value: "6-12%",
                description:
                  t("interest_rates_for_new_cars_in_2024"),
              },
              {
                label: t("recommended_down_payment"),
                value: "10-20%",
                description:
                  t("ideal_down_payment_to_avoid_negative_equity"),
              },
              {
                label: t("total_car_ownership_cost"),
                value: t("0_56_per_mile"),
                description:
                  t("aaas_estimate_including_depreciation_insurance"),
              },
              {
                label: t("credit_score_impact"),
                value: t("2_4_rate_difference"),
                description:
                  t("interest_rate_difference_between_excellent_740"),
              },
            ]}
          />

          <AtAGlance
            title={t("auto_loan_planning_at_a_glance")}
            items={[
              {
                category: t("best_loan_terms"),
                details:
                  t("36_60_months_for_new_cars_24"),
              },
              {
                category: t("down_payment_strategy"),
                details:
                  t("20_for_new_cars_10_minimum_for"),
              },
              {
                category: t("shopping_timeline"),
                details:
                  t("get_pre_approved_within_14_days_to"),
              },
              {
                category: t("total_budget_rule"),
                details:
                  t("keep_total_vehicle_expenses_payment_insurance"),
              },
              {
                category: t("best_financing_sources"),
                details:
                  t("credit_unions_often_offer_lowest_rates_followed"),
              },
            ]}
          />

          <FinancialTips
            title={t("smart_auto_loan_strategies")}
            level="beginner"
            tips={[
              t("get_pre_approved_before_car_shopping_to"),
              t("research_car_values_using_kbb_or_edmunds"),
              t("consider_certified_pre_owned_vehicles_for_better"),
              t("negotiate_the_car_price_separately_from"),
              t("read_the_fine_print_for_additional_fees"),
              t("make_extra_payments_toward_principal_to_pay"),
            ]}
          />
        </div>

        {/* Current Market Data Tables */}
        <div className="mt-12 space-y-8">
          <h2 className="text-foreground dark:text-dark-foreground mb-6 text-center text-2xl font-bold">
            {t("current_auto_loan_rates_september_2025")}
          </h2>

          <AutoLoanRatesTable />
          <EconomicIndicatorsTable />
        </div>

        {/* FAQ Schema for Auto Loan Calculator */}
        <StructuredData
          type="faq"
          data={[
            {
              question: t("what_factors_affect_my_auto_loan_interest"),
              answer:
                t("your_credit_score_is_the_biggest_factor"),
            },
            {
              question: t("should_i_get_pre_approved_for_an"),
              answer:
                t("yes_getting_pre_approved_gives_you_negotiating"),
            },
            {
              question: t("whats_the_ideal_auto_loan_term_length"),
              answer:
                t("for_new_cars_36_60_months_strikes"),
            },
            {
              question: t("how_much_should_i_put_down_on"),
              answer:
                t("aim_for_20_down_on_new_cars"),
            },
            {
              question: t("is_it_better_to_finance_through_a"),
              answer:
                t("credit_unions_typically_offer_the_lowest_rates"),
            },
            {
              question: t("can_i_pay_off_my_auto_loan"),
              answer:
                t("most_auto_loans_dont_have_prepayment_penalties"),
            },
          ]}
        />

        <AutoLoanCalculatorSEOContent />

        <RelatedResources
          className="mt-12"
          title={t("related_guides_and_calculators")}
          resources={getRelatedResourcesForCalculator(
            "/calculators/auto-loan-calculator",
          )}
        />
      </div>
    </AmbientHaloLayout>
  );
}

export const Route = createFileRoute("/calculators/auto-loan-calculator")({
  component: AutoLoanCalculatorPage,
  head: ({ match }) => {
  const t = getT(match.context.locale, "calculators_auto-loan-calculator");
    // Use the canonical helper to ensure consistent URLs
    const routePath = "/calculators/auto-loan-calculator";
    const pageUrl = getCanonicalUrl(routePath);
    const meta = seo({
      title: t("auto_loan_calculator_car_payment_estimator"),
      description:
        t("calculate_monthly_car_payments_total_interest"),
      keywords:
        t("auto_loan_calculator_car_loan_calculator_car"),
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
