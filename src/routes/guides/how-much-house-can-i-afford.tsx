import { createFileRoute } from "@tanstack/react-router";
import { AmbientHaloLayout } from "@/layouts/ambient-halo-layout";
import { HomeHeader } from "@/components/index/header";
import BreadCrumbsHeader from "@/components/ui/breadcrumbs";
import { seo } from "@/utils/seo";
import { getCanonicalUrl } from "@/utils/canonical";
import { StructuredData } from "@/components/seo/structured-data";
import {
  KeyTakeaways,
  QuickFacts,
  AtAGlance,
  FinancialTips,
} from "@/components/seo/content-blocks";
import { CurrentMortgageRates } from "@/components/seo/financial-data-tables";
import { useState } from "react";
import {
  RelatedResources,
  getRelatedResourcesForGuide,
} from "@/components/seo/related-resources";
import { useT } from "@/i18n/react";
import { getT } from "@/i18n/store";
import { LocalizedAnchor } from "@/i18n/anchor";

export const Route = createFileRoute("/guides/how-much-house-can-i-afford")({
  component: HouseAffordabilityGuide,
  head: ({ match }) => {
  const t = getT(match.context.locale, "guides_how-much-house-can-i-afford");
    const pageUrl = getCanonicalUrl("/guides/how-much-house-can-i-afford");
    const title = t("how_much_house_can_i_afford_calculator");
    const description =
      t("calculate_exactly_how_much_house_you_can");
    const keywords =
      t("how_much_house_can_i_afford_home");

    const meta = seo({
      title,
      description,
      keywords,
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

function HouseAffordabilityGuide() {
  const t = useT("guides_how-much-house-can-i-afford");
  const [annualIncome, setAnnualIncome] = useState("");
  const [monthlyDebts, setMonthlyDebts] = useState("");
  const [downPaymentPercent, setDownPaymentPercent] = useState("20");
  const [interestRate, setInterestRate] = useState("6.75");
  const [monthlyExpenses, setMonthlyExpenses] = useState("");
  const [creditScore, setCreditScore] = useState("740+");

  const calculateAffordability = () => {
    const income = parseFloat(annualIncome);
    const debts = parseFloat(monthlyDebts) || 0;
    const expenses = parseFloat(monthlyExpenses) || 0;
    const downPercent = parseFloat(downPaymentPercent) / 100;
    const rate = parseFloat(interestRate) / 100 / 12;

    if (income > 0) {
      const monthlyIncome = income / 12;

      // 28/36 rule calculations
      const maxHousingPayment = monthlyIncome * 0.28;
      const maxTotalDebtPayment = monthlyIncome * 0.36;
      const availableForHousing = Math.min(
        maxHousingPayment,
        maxTotalDebtPayment - debts,
      );

      // Conservative calculation - assume 25% of payment goes to taxes/insurance
      const availableForPrincipalInterest = availableForHousing * 0.75;

      // Calculate maximum loan amount using mortgage formula
      const months = 30 * 12; // 30-year loan
      const maxLoanAmount =
        rate > 0
          ? (availableForPrincipalInterest * (Math.pow(1 + rate, months) - 1)) /
            (rate * Math.pow(1 + rate, months))
          : availableForPrincipalInterest * months;

      const maxHomePrice = maxLoanAmount / (1 - downPercent);
      const requiredDownPayment = maxHomePrice * downPercent;
      const estimatedClosingCosts = maxHomePrice * 0.03; // 3% of home price
      const totalUpfrontCosts = requiredDownPayment + estimatedClosingCosts;

      // Alternative calculation using 5x income rule
      const incomeMultiplierPrice = income * 5;

      // Use more conservative of the two calculations
      const recommendedHomePrice = Math.min(
        maxHomePrice,
        incomeMultiplierPrice,
      );
      const adjustedDownPayment = recommendedHomePrice * downPercent;
      const adjustedClosingCosts = recommendedHomePrice * 0.03;
      const adjustedTotalCosts = adjustedDownPayment + adjustedClosingCosts;

      return {
        monthlyIncome,
        maxHousingPayment,
        availableForHousing,
        maxHomePrice: recommendedHomePrice,
        downPaymentNeeded: adjustedDownPayment,
        closingCosts: adjustedClosingCosts,
        totalUpfrontCosts: adjustedTotalCosts,
        monthlyPaymentEstimate: availableForHousing,
        remainingMonthlyBudget:
          monthlyIncome - availableForHousing - debts - expenses,
      };
    }
    return null;
  };

  const calculation = calculateAffordability();

  const getAffordabilityCategory = (homePrice: number, income: number) => {
    const ratio = homePrice / income;
    if (ratio <= 3)
      return {
        category: t("conservative_range"),
        color: "text-green-600 dark:text-green-400",
        description: t("very_affordable_with_room_for_other_goals"),
      };
    if (ratio <= 4)
      return {
        category: t("moderate_range"),
        color: "text-blue-600 dark:text-blue-400",
        description: t("comfortable_affordability"),
      };
    if (ratio <= 5)
      return {
        category: t("aggressive_range"),
        color: "text-yellow-600 dark:text-yellow-400",
        description: t("at_upper_limit_of_affordability"),
      };
    return {
      category: t("overextended"),
      color: "text-red-600 dark:text-red-400",
      description: t("consider_a_lower_price_range"),
    };
  };

  return (
    <AmbientHaloLayout>
      {/* HowTo Schema for Home Affordability Calculation */}
      <StructuredData
        type="howto"
        data={{
          name: t("how_to_calculate_how_much_house_you"),
          description:
            t("complete_guide_to_determining_your_home_buying"),
          totalTime: "PT15M",
          estimatedCost: {
            currency: "USD",
            value: "0",
          },
          steps: [
            {
              name: t("calculate_your_gross_monthly_income"),
              text: t("add_up_all_sources_of_monthly_income"),
            },
            {
              name: t("apply_the_28_36_rule"),
              text: t("housing_costs_shouldnt_exceed_28_of_gross"),
            },
            {
              name: t("factor_in_existing_debts"),
              text: t("subtract_current_monthly_debt_payments_credit"),
            },
            {
              name: t("account_for_down_payment_and_closing_costs"),
              text: t("determine_how_much_you_can_put_down"),
            },
            {
              name: t("consider_your_complete_financial_picture"),
              text: t("include_property_taxes_insurance_maintenance"),
            },
          ],
        }}
      />

      {/* FAQ Schema for Home Affordability */}
      <StructuredData
        type="faq"
        data={[
          {
            question: t("how_much_house_can_i_afford_with"),
            answer:
              t("generally_you_can_afford_a_house_that"),
          },
          {
            question: t("what_is_the_28_36_rule_for"),
            answer:
              t("the_28_36_rule_says_housing_costs"),
          },
          {
            question: t("how_much_down_payment_do_i_need"),
            answer:
              t("down_payments_range_from_0_va_loans"),
          },
          {
            question:
              t("should_i_use_3x_or_5x_my"),
            answer:
              t("use_3x_income_for_conservative_affordability"),
          },
          {
            question: t("what_if_i_have_student_loans_or"),
            answer:
              t("existing_debt_reduces_how_much_house_you"),
          },
          {
            question: t("how_much_should_i_save_for_closing"),
            answer:
              t("budget_2_5_of_home_price_for"),
          },
          {
            question: t("can_i_afford_a_house_if_im"),
            answer:
              t("self_employed_buyers_can_qualify_but_need"),
          },
          {
            question: t("what_other_costs_should_i_consider_beyond"),
            answer:
              t("budget_for_property_taxes_1_2_annually"),
          },
        ]}
      />

      <div className="container mx-auto px-4 py-4 md:px-8 lg:px-12">
        <HomeHeader />
        <div className="mt-4 mb-8">
          <BreadCrumbsHeader />
        </div>

        <div className="mx-auto max-w-4xl">
          <h1 className="text-foreground dark:text-dark-foreground mb-8 text-center text-3xl font-bold">
            {t("how_much_house_can_i_afford")}
          </h1>
          <p className="mb-6 text-center text-lg text-gray-700 dark:text-gray-300">
            {t("calculate_your_true_home_buying_budget_using")}
          </p>

          {/* Content Attribution */}
          <div className="mb-8 border-t border-b border-gray-200 py-4 text-center text-sm text-gray-500 dark:border-gray-700 dark:text-gray-400">
            <p className="mb-1">
              {t.rich("last_updated_september_7_2025_reviewed_by", [<strong />, <strong />])}
            </p>
            <p>
              {t.rich("data_sources_federal_housing_administration", [<strong />])}
            </p>
          </div>

          {/* Interactive Home Affordability Calculator */}
          <div className="mb-12 rounded-xl border border-gray-200 bg-white/50 p-6 backdrop-blur-sm dark:border-gray-700 dark:bg-slate-900/50">
            <h2 className="text-foreground dark:text-dark-foreground mb-6 text-center text-2xl font-bold">
              {t("home_affordability_calculator")}
            </h2>

            <div className="grid gap-6 lg:grid-cols-2">
              <div className="space-y-4">
                <div>
                  <label className="text-foreground dark:text-dark-foreground mb-2 block text-sm font-medium">
                    {t("annual_gross_income")}
                  </label>
                  <input
                    type="number"
                    value={annualIncome}
                    onChange={(e) => setAnnualIncome(e.target.value)}
                    className="text-foreground dark:text-dark-foreground w-full rounded-lg border border-gray-300 bg-white p-3 dark:border-gray-600 dark:bg-gray-800"
                    placeholder="75000"
                  />
                  <p className="mt-1 text-xs text-gray-500">
                    {t("before_taxes_all_income_sources")}
                  </p>
                </div>

                <div>
                  <label className="text-foreground dark:text-dark-foreground mb-2 block text-sm font-medium">
                    {t("monthly_debt_payments")}
                  </label>
                  <input
                    type="number"
                    value={monthlyDebts}
                    onChange={(e) => setMonthlyDebts(e.target.value)}
                    className="text-foreground dark:text-dark-foreground w-full rounded-lg border border-gray-300 bg-white p-3 dark:border-gray-600 dark:bg-gray-800"
                    placeholder="500"
                  />
                  <p className="mt-1 text-xs text-gray-500">
                    {t("credit_cards_loans_minimum_payments_only")}
                  </p>
                </div>

                <div>
                  <label className="text-foreground dark:text-dark-foreground mb-2 block text-sm font-medium">
                    {t("other_monthly_expenses")}
                  </label>
                  <input
                    type="number"
                    value={monthlyExpenses}
                    onChange={(e) => setMonthlyExpenses(e.target.value)}
                    className="text-foreground dark:text-dark-foreground w-full rounded-lg border border-gray-300 bg-white p-3 dark:border-gray-600 dark:bg-gray-800"
                    placeholder="1200"
                  />
                  <p className="mt-1 text-xs text-gray-500">
                    {t("food_utilities_transportation_etc")}
                  </p>
                </div>
              </div>

              <div className="space-y-4">
                <div>
                  <label className="text-foreground dark:text-dark-foreground mb-2 block text-sm font-medium">
                    {t("down_payment")}
                  </label>
                  <select
                    value={downPaymentPercent}
                    onChange={(e) => setDownPaymentPercent(e.target.value)}
                    className="text-foreground dark:text-dark-foreground w-full rounded-lg border border-gray-300 bg-white p-3 dark:border-gray-600 dark:bg-gray-800"
                  >
                    <option value="3">{t("3_minimum_conventional")}</option>
                    <option value="3.5">{t("3_5_fha_loan")}</option>
                    <option value="5">{t("5_good_option")}</option>
                    <option value="10">{t("10_strong_position")}</option>
                    <option value="20">{t("20_no_pmi")}</option>
                  </select>
                </div>

                <div>
                  <label className="text-foreground dark:text-dark-foreground mb-2 block text-sm font-medium">
                    {t("interest_rate")}
                  </label>
                  <input
                    type="number"
                    step="0.25"
                    value={interestRate}
                    onChange={(e) => setInterestRate(e.target.value)}
                    className="text-foreground dark:text-dark-foreground w-full rounded-lg border border-gray-300 bg-white p-3 dark:border-gray-600 dark:bg-gray-800"
                    placeholder="6.75"
                  />
                  <p className="mt-1 text-xs text-gray-500">
                    {t("current_30_year_fixed_rates")}
                  </p>
                </div>

                <div>
                  <label className="text-foreground dark:text-dark-foreground mb-2 block text-sm font-medium">
                    {t("credit_score_range")}
                  </label>
                  <select
                    value={creditScore}
                    onChange={(e) => setCreditScore(e.target.value)}
                    className="text-foreground dark:text-dark-foreground w-full rounded-lg border border-gray-300 bg-white p-3 dark:border-gray-600 dark:bg-gray-800"
                  >
                    <option value="740+">{t("740_excellent")}</option>
                    <option value="680-739">{t("680_739_good")}</option>
                    <option value="620-679">{t("620_679_fair")}</option>
                    <option value="580-619">{t("580_619_poor")}</option>
                  </select>
                </div>
              </div>
            </div>

            {calculation && (
              <div className="mt-8 grid gap-6 lg:grid-cols-3">
                <div className="rounded-lg bg-blue-50 p-4 dark:bg-blue-900/20">
                  <h3 className="mb-3 font-semibold text-blue-800 dark:text-blue-300">
                    {t("affordability_analysis")}
                  </h3>
                  <div className="mb-3 text-center">
                    <div className="text-3xl font-bold text-blue-600 dark:text-blue-400">
                      ${calculation.maxHomePrice.toLocaleString()}
                    </div>
                    <p className="text-sm text-gray-600 dark:text-gray-400">
                      {t("maximum_home_price")}
                    </p>
                  </div>
                  <div className="space-y-1 text-sm">
                    <div className="flex justify-between">
                      <span>{t("monthly_housing_budget")}</span>
                      <span className="font-semibold">
                        ${calculation.maxHousingPayment.toLocaleString()}
                      </span>
                    </div>
                    <div className="flex justify-between">
                      <span>{t("home_price_to_income")}</span>
                      <span className="font-semibold">
                        {(
                          calculation.maxHomePrice / parseFloat(annualIncome)
                        ).toFixed(1)}
                        x
                      </span>
                    </div>
                  </div>
                </div>

                <div className="rounded-lg bg-green-50 p-4 dark:bg-green-900/20">
                  <h3 className="mb-3 font-semibold text-green-800 dark:text-green-300">
                    {t("upfront_costs")}
                  </h3>
                  <div className="space-y-2 text-sm">
                    <div className="flex justify-between">
                      <span>{t("down_payment_needed")}</span>
                      <span className="font-semibold">
                        ${calculation.downPaymentNeeded.toLocaleString()}
                      </span>
                    </div>
                    <div className="flex justify-between">
                      <span>{t("closing_costs_est")}</span>
                      <span className="font-semibold">
                        ${calculation.closingCosts.toLocaleString()}
                      </span>
                    </div>
                    <hr className="my-2 border-green-200 dark:border-green-700" />
                    <div className="flex justify-between text-base font-bold">
                      <span>{t("total_upfront_needed")}</span>
                      <span className="text-green-600 dark:text-green-400">
                        ${calculation.totalUpfrontCosts.toLocaleString()}
                      </span>
                    </div>
                  </div>
                </div>

                <div className="rounded-lg bg-purple-50 p-4 dark:bg-purple-900/20">
                  <h3 className="mb-3 font-semibold text-purple-800 dark:text-purple-300">
                    {t("budget_assessment")}
                  </h3>
                  <div className="space-y-3">
                    <div
                      className={`text-center ${getAffordabilityCategory(calculation.maxHomePrice, parseFloat(annualIncome)).color}`}
                    >
                      <div className="font-semibold">
                        {
                          getAffordabilityCategory(
                            calculation.maxHomePrice,
                            parseFloat(annualIncome),
                          ).category
                        }
                      </div>
                      <p className="mt-1 text-xs">
                        {
                          getAffordabilityCategory(
                            calculation.maxHomePrice,
                            parseFloat(annualIncome),
                          ).description
                        }
                      </p>
                    </div>

                    <div className="text-center">
                      <div className="text-sm text-gray-600 dark:text-gray-300">
                        {t("remaining_monthly_budget")}
                      </div>
                      <div className="font-semibold text-purple-600 dark:text-purple-400">
                        ${calculation.remainingMonthlyBudget.toLocaleString()}
                      </div>
                      <p className="text-xs text-gray-500">
                        {t("for_savings_emergencies_and_lifestyle")}
                      </p>
                    </div>
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* Current Mortgage Rates */}
          <div className="mb-12">
            <h2 className="text-foreground dark:text-dark-foreground mb-6 text-center text-2xl font-bold">
              {t("current_mortgage_rates_september_2025")}
            </h2>
            <CurrentMortgageRates />
          </div>

          {/* AI-Optimized Content Blocks */}
          <div className="mt-12 space-y-8">
            <KeyTakeaways
              title={t("home_affordability_key_takeaways")}
              points={[
                t("the_28_36_rule_housing_costs_28"),
                t("home_price_should_typically_be_3_5"),
                t("higher_down_payments_reduce_monthly_costs_but"),
                t("dont_forget_closing_costs_2_5_of"),
                t("pre_approval_gives_you_exact_buying_power"),
                t("consider_your_complete_financial_picture_not"),
              ]}
            />

            <QuickFacts
              title={t("home_affordability_quick_facts")}
              facts={[
                {
                  label: t("average_home_price_2025"),
                  value: "$420,000",
                  description: t("national_median_home_price"),
                },
                {
                  label: t("minimum_down_payment"),
                  value: "3-3.5%",
                  description: t("conventional_3_or_fha_3_5_loans"),
                },
                {
                  label: t("closing_cost_range"),
                  value: "2-5%",
                  description: t("of_home_purchase_price"),
                },
                {
                  label: t("good_debt_to_income"),
                  value: "≤36%",
                  description: t("total_monthly_debt_payments_to_gross_income"),
                },
              ]}
            />

            <AtAGlance
              title={t("home_affordability_at_a_glance")}
              items={[
                {
                  category: t("income_requirements"),
                  details:
                    t("generally_need_25_33_of_home_price"),
                },
                {
                  category: t("down_payment_options"),
                  details:
                    t("va_0_usda_0_fha_3_5"),
                },
                {
                  category: t("monthly_budget_breakdown"),
                  details:
                    t("principal_interest_75_property_taxes_15"),
                },
                {
                  category: t("additional_costs"),
                  details:
                    t("moving_expenses_immediate_repairs_furniture"),
                },
                {
                  category: t("timing_considerations"),
                  details:
                    t("buy_when_stable_job_5_year_timeline"),
                },
              ]}
            />

            <FinancialTips
              title={t("smart_home_affordability_strategies")}
              level="intermediate"
              tips={[
                t("get_pre_approved_early_to_know_your"),
                t("save_25_above_your_target_budget_for"),
                t("consider_total_commuting_costs_when_comparing"),
                t("factor_in_property_taxes_and_insurance_early"),
                t("dont_max_out_your_approval_amount_leave"),
                t("consider_the_1_rule_for_maintenance_budget"),
              ]}
            />
          </div>

          {/* Call to Action */}
          <div className="mt-12 rounded-xl bg-gradient-to-r from-blue-500 to-green-500 p-6 text-center text-white">
            <h2 className="mb-4 text-2xl font-bold">
              {t("ready_to_calculate_your_exact_mortgage_payment")}
            </h2>
            <p className="mb-6">
              {t("now_that_you_know_how_much_house")}
            </p>
            <div className="space-x-4">
              <LocalizedAnchor
                href="/calculators/mortgage-calculator"
                className="inline-block rounded-lg bg-white px-6 py-3 font-semibold text-blue-600 transition-colors hover:bg-gray-100"
              >
                {t("mortgage_calculator")}
              </LocalizedAnchor>
              <LocalizedAnchor
                href="/guides/how-to-calculate-debt-to-income-ratio"
                className="inline-block rounded-lg border border-white bg-blue-600 px-6 py-3 font-semibold text-white transition-colors hover:bg-blue-700"
              >
                {t("check_your_dti_ratio")}
              </LocalizedAnchor>
            </div>
          </div>

          <RelatedResources
            className="mt-12"
            title={t("related_guides_and_calculators")}
            resources={getRelatedResourcesForGuide(
              "/guides/how-much-house-can-i-afford",
            )}
          />
        </div>
      </div>
    </AmbientHaloLayout>
  );
}
