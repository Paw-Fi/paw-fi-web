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
import { useState } from "react";
import {
  RelatedResources,
  getRelatedResourcesForGuide,
} from "@/components/seo/related-resources";
import { useT } from "@/i18n/react";
import { getT } from "@/i18n/store";
import { LocalizedAnchor } from "@/i18n/anchor";

export const Route = createFileRoute(
  "/guides/how-to-calculate-debt-to-income-ratio",
)({
  component: DebtToIncomeGuide,
  head: ({ match }) => {
  const t = getT(match.context.locale, "guides_how-to-calculate-debt-to-income-ratio");
    const pageUrl = getCanonicalUrl(
      "/guides/how-to-calculate-debt-to-income-ratio",
    );
    const title =
      t("how_to_calculate_debt_to_income_ratio");
    const description =
      t("learn_how_to_calculate_your_debt_to");
    const keywords =
      t("debt_to_income_ratio_dti_calculator_how");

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

function DebtToIncomeGuide() {
  const t = useT("guides_how-to-calculate-debt-to-income-ratio");
  const [monthlyIncome, setMonthlyIncome] = useState("");
  const [totalMonthlyDebts, setTotalMonthlyDebts] = useState("");

  const calculateDTI = () => {
    const income = parseFloat(monthlyIncome);
    const debts = parseFloat(totalMonthlyDebts);
    if (income > 0 && debts >= 0) {
      return ((debts / income) * 100).toFixed(1);
    }
    return null;
  };

  const dtiRatio = calculateDTI();

  const getDTICategory = (ratio: number) => {
    if (ratio <= 36)
      return {
        category: t("excellent"),
        color: "text-green-600 dark:text-green-400",
        description: t("most_lenders_prefer_this_range"),
      };
    if (ratio <= 43)
      return {
        category: t("good"),
        color: "text-yellow-600 dark:text-yellow-400",
        description: t("generally_acceptable_for_most_loans"),
      };
    if (ratio <= 50)
      return {
        category: t("fair"),
        color: "text-orange-600 dark:text-orange-400",
        description: t("may_limit_loan_options"),
      };
    return {
      category: t("high_risk"),
      color: "text-red-600 dark:text-red-400",
      description: t("difficult_to_qualify_for_new_credit"),
    };
  };

  return (
    <AmbientHaloLayout>
      {/* HowTo Schema for DTI Calculation */}
      <StructuredData
        type="howto"
        data={{
          name: t("how_to_calculate_your_debt_to_income"),
          description:
            t("step_by_step_guide_to_calculating_your"),
          totalTime: "PT10M",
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
              name: t("list_all_monthly_debt_payments"),
              text: t("include_minimum_payments_for_credit_cards_loans"),
            },
            {
              name: t("apply_the_dti_formula"),
              text: t("divide_total_monthly_debt_payments_by_gross"),
            },
            {
              name: t("interpret_your_results"),
              text: t("compare_your_dti_ratio_to_lender_requirements"),
            },
          ],
        }}
      />

      {/* FAQ Schema */}
      <StructuredData
        type="faq"
        data={[
          {
            question: t("what_is_a_good_debt_to_income"),
            answer:
              t("most_lenders_prefer_a_debt_to_income"),
          },
          {
            question: t("what_counts_as_debt_in_dti_calculation"),
            answer:
              t("include_all_minimum_monthly_debt_payments_credit"),
          },
          {
            question: t("should_i_use_gross_or_net_income"),
            answer:
              t("always_use_gross_monthly_income_before_taxes"),
          },
          {
            question: t("how_can_i_improve_my_debt_to"),
            answer:
              t("you_can_improve_dti_by_increasing_income"),
          },
          {
            question: t("what_dti_ratio_do_i_need_for"),
            answer:
              t("for_conventional_mortgages_most_lenders_prefer"),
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
            {t("how_to_calculate_your_debt_to_income_2")}
          </h1>
          <p className="mb-6 text-center text-lg text-gray-700 dark:text-gray-300">
            {t("learn_the_step_by_step_process_to")}
          </p>

          {/* Content Attribution */}
          <div className="mb-8 border-t border-b border-gray-200 py-4 text-center text-sm text-gray-500 dark:border-gray-700 dark:text-gray-400">
            <p className="mb-1">
              {t.rich("last_updated_september_7_2025_reviewed_by", [<strong />, <strong />])}
            </p>
            <p>
              {t.rich("data_sources_consumer_financial_protection", [<strong />])}
            </p>
          </div>

          {/* Interactive DTI Calculator */}
          <div className="mb-12 rounded-xl border border-gray-200 bg-white/50 p-6 backdrop-blur-sm dark:border-gray-700 dark:bg-slate-900/50">
            <h2 className="text-foreground dark:text-dark-foreground mb-6 text-center text-2xl font-bold">
              {t("quick_dti_calculator")}
            </h2>

            <div className="grid gap-6 md:grid-cols-2">
              <div>
                <label className="text-foreground dark:text-dark-foreground mb-2 block text-sm font-medium">
                  {t("gross_monthly_income")}
                </label>
                <input
                  type="number"
                  value={monthlyIncome}
                  onChange={(e) => setMonthlyIncome(e.target.value)}
                  className="text-foreground dark:text-dark-foreground w-full rounded-lg border border-gray-300 bg-white p-3 dark:border-gray-600 dark:bg-gray-800"
                  placeholder={t("e_g_5000")}
                />
              </div>

              <div>
                <label className="text-foreground dark:text-dark-foreground mb-2 block text-sm font-medium">
                  {t("total_monthly_debt_payments")}
                </label>
                <input
                  type="number"
                  value={totalMonthlyDebts}
                  onChange={(e) => setTotalMonthlyDebts(e.target.value)}
                  className="text-foreground dark:text-dark-foreground w-full rounded-lg border border-gray-300 bg-white p-3 dark:border-gray-600 dark:bg-gray-800"
                  placeholder={t("e_g_1500")}
                />
              </div>
            </div>

            {dtiRatio && (
              <div className="mt-6 rounded-lg border bg-gray-50 p-4 dark:bg-gray-800">
                <div className="text-center">
                  <div className="text-primary dark:text-dark-primary mb-2 text-3xl font-bold">
                    {dtiRatio}%
                  </div>
                  <div
                    className={`mb-2 text-lg font-semibold ${getDTICategory(parseFloat(dtiRatio)).color}`}
                  >
                    {getDTICategory(parseFloat(dtiRatio)).category}
                  </div>
                  <p className="text-sm text-gray-600 dark:text-gray-300">
                    {getDTICategory(parseFloat(dtiRatio)).description}
                  </p>
                </div>
              </div>
            )}
          </div>

          {/* Step-by-step Guide */}
          <div className="mb-12">
            <h2 className="text-foreground dark:text-dark-foreground mb-6 text-2xl font-bold">
              {t("step_by_step_dti_calculation")}
            </h2>

            <div className="space-y-6">
              <div className="rounded-xl border border-gray-200 p-6 dark:border-gray-700">
                <h3 className="text-foreground dark:text-dark-foreground mb-3 flex items-center text-xl font-semibold">
                  <span className="bg-primary mr-3 flex h-8 w-8 items-center justify-center rounded-full text-sm text-white">
                    1
                  </span>
                  {t("calculate_your_gross_monthly_income")}
                </h3>
                <p className="mb-3 text-gray-700 dark:text-gray-300">
                  {t("add_up_all_your_monthly_income_sources")}
                </p>
                <ul className="list-disc space-y-1 pl-6 text-gray-700 dark:text-gray-300">
                  <li>{t("base_salary_or_wages")}</li>
                  <li>{t("bonuses_and_commissions")}</li>
                  <li>{t("rental_income")}</li>
                  <li>{t("investment_income")}</li>
                  <li>{t("alimony_or_child_support")}</li>
                  <li>{t("other_regular_income_sources")}</li>
                </ul>
              </div>

              <div className="rounded-xl border border-gray-200 p-6 dark:border-gray-700">
                <h3 className="text-foreground dark:text-dark-foreground mb-3 flex items-center text-xl font-semibold">
                  <span className="bg-primary mr-3 flex h-8 w-8 items-center justify-center rounded-full text-sm text-white">
                    2
                  </span>
                  {t("list_all_monthly_debt_payments")}
                </h3>
                <p className="mb-3 text-gray-700 dark:text-gray-300">
                  {t("include_minimum_monthly_payments_for")}
                </p>
                <ul className="list-disc space-y-1 pl-6 text-gray-700 dark:text-gray-300">
                  <li>{t("credit_card_minimum_payments")}</li>
                  <li>{t("student_loan_payments")}</li>
                  <li>{t("auto_loan_payments")}</li>
                  <li>{t("mortgage_or_rent_payments")}</li>
                  <li>{t("personal_loan_payments")}</li>
                  <li>{t("home_equity_loan_payments")}</li>
                </ul>
                <p className="mt-3 text-sm text-yellow-600 dark:text-yellow-400">
                  {t.rich("note_dont_include_utilities_insurance_groceries", [<strong />])}
                </p>
              </div>

              <div className="rounded-xl border border-gray-200 p-6 dark:border-gray-700">
                <h3 className="text-foreground dark:text-dark-foreground mb-3 flex items-center text-xl font-semibold">
                  <span className="bg-primary mr-3 flex h-8 w-8 items-center justify-center rounded-full text-sm text-white">
                    3
                  </span>
                  {t("apply_the_dti_formula")}
                </h3>
                <div className="mb-3 rounded-lg bg-gray-50 p-4 dark:bg-gray-800">
                  <p className="text-center font-mono text-lg">
                    {t("dti_total_monthly_debt_payments_gross_monthly")}
                  </p>
                </div>
                <p className="text-gray-700 dark:text-gray-300">
                  {t.rich("example_if_you_earn_5_000_month", [<br />])}
                </p>
              </div>
            </div>
          </div>

          {/* AI-Optimized Content Blocks */}
          <div className="mt-12 space-y-8">
            <KeyTakeaways
              title={t("debt_to_income_ratio_key_takeaways")}
              points={[
                t("dti_ratio_is_calculated_as_total_monthly"),
                t("lenders_prefer_dti_ratios_of_36_or"),
                t("include_all_minimum_debt_payments_but_exclude"),
                t("you_can_improve_dti_by_increasing_income_2"),
                t("different_loan_types_have_different_dti"),
                t("a_lower_dti_ratio_indicates_better_financial"),
              ]}
            />

            <QuickFacts
              title={t("dti_ratio_quick_facts")}
              facts={[
                {
                  label: t("excellent_dti_range"),
                  value: "0-36%",
                  description:
                    t("preferred_range_for_most_lenders_and_best"),
                },
                {
                  label: t("good_dti_range"),
                  value: "37-43%",
                  description: t("generally_acceptable_for_most_loan_types"),
                },
                {
                  label: t("maximum_for_mortgages"),
                  value: "43-45%",
                  description:
                    t("conventional_mortgage_limit_fha_may_allow_higher"),
                },
                {
                  label: t("high_risk_threshold"),
                  value: "50%+",
                  description:
                    t("indicates_potential_financial_stress_and_limited"),
                },
              ]}
            />

            <AtAGlance
              title={t("dti_ratio_at_a_glance")}
              items={[
                {
                  category: t("what_it_measures"),
                  details:
                    t("your_monthly_debt_burden_relative_to_income"),
                },
                {
                  category: t("income_to_use"),
                  details:
                    t("gross_monthly_income_before_taxes_including_all"),
                },
                {
                  category: t("debts_to_include"),
                  details:
                    t("all_minimum_monthly_debt_payments_credit_cards"),
                },
                {
                  category: t("improvement_strategy"),
                  details:
                    t("increase_income_pay_down_high_interest_debt"),
                },
                {
                  category: t("lender_preferences"),
                  details:
                    t("36_or_lower_preferred_up_to_43"),
                },
              ]}
            />

            <FinancialTips
              title={t("tips_to_improve_your_dti_ratio")}
              level="intermediate"
              tips={[
                t("focus_on_paying_down_high_interest_debt"),
                t("consider_a_debt_consolidation_loan_to"),
                t("avoid_taking_on_new_debt_while_working"),
                t("increase_your_income_through_side_hustles"),
                t("make_bi_weekly_payments_on_loans_to"),
                t("consider_the_debt_avalanche_or_debt_snowball"),
              ]}
            />
          </div>

          {/* Call to Action */}
          <div className="mt-12 rounded-xl bg-gradient-to-r from-purple-500 to-pink-500 p-6 text-center text-white">
            <h2 className="mb-4 text-2xl font-bold">
              {t("ready_to_improve_your_financial_health")}
            </h2>
            <p className="mb-6">
              {t("use_our_comprehensive_calculators_to_create_a")}
            </p>
            <div className="space-x-4">
              <LocalizedAnchor
                href="/calculators/compound-calculator"
                className="inline-block rounded-lg bg-white px-6 py-3 font-semibold text-purple-600 transition-colors hover:bg-gray-100"
              >
                {t("compound_calculator")}
              </LocalizedAnchor>
              <LocalizedAnchor
                href="/calculators/mortgage-calculator"
                className="inline-block rounded-lg border border-white bg-purple-600 px-6 py-3 font-semibold text-white transition-colors hover:bg-purple-700"
              >
                {t("mortgage_calculator")}
              </LocalizedAnchor>
            </div>
          </div>

          <RelatedResources
            className="mt-12"
            title={t("related_guides_and_calculators")}
            resources={getRelatedResourcesForGuide(
              "/guides/how-to-calculate-debt-to-income-ratio",
            )}
          />
        </div>
      </div>
    </AmbientHaloLayout>
  );
}
