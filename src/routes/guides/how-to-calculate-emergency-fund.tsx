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

export const Route = createFileRoute("/guides/how-to-calculate-emergency-fund")(
  {
    // Enable Static Site Generation for this content-heavy guide page
    ssr: "static",
    component: EmergencyFundGuide,
    head: ({ match }) => {
  const t = getT(match.context.locale, "guides_how-to-calculate-emergency-fund");
      const pageUrl = getCanonicalUrl(
        "/guides/how-to-calculate-emergency-fund",
      );
      const title =
        t("how_to_calculate_emergency_fund_amount_complete");
      const description =
        t("learn_how_to_calculate_the_right_emergency");
      const keywords =
        t("emergency_fund_calculator_how_much_emergency");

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
  },
);

function EmergencyFundGuide() {
  const t = useT("guides_how-to-calculate-emergency-fund");
  const [monthlyExpenses, setMonthlyExpenses] = useState("");
  const [emergencyMonths, setEmergencyMonths] = useState("3");
  const [incomeStability, setIncomeStability] = useState("stable");
  const [dependents, setDependents] = useState("0");
  const [currentSavings, setCurrentSavings] = useState("");

  const calculateEmergencyFund = () => {
    const expenses = parseFloat(monthlyExpenses);
    let months = parseFloat(emergencyMonths);

    if (expenses > 0) {
      // Adjust months based on factors
      if (incomeStability === "unstable") months += 1;
      if (incomeStability === "self-employed") months += 2;
      if (parseInt(dependents) > 0) months += 0.5 * parseInt(dependents);

      const targetAmount = expenses * months;
      const current = parseFloat(currentSavings) || 0;
      const remaining = Math.max(0, targetAmount - current);

      return {
        targetAmount,
        currentSavings: current,
        remaining,
        monthsNeeded: months,
        percentComplete: current > 0 ? (current / targetAmount) * 100 : 0,
      };
    }
    return null;
  };

  const calculation = calculateEmergencyFund();

  const getProgressCategory = (percent: number) => {
    if (percent >= 100)
      return {
        category: t("fully_funded"),
        color: "text-green-600 dark:text-green-400",
        description: t("excellent_your_emergency_fund_is_complete"),
      };
    if (percent >= 75)
      return {
        category: t("nearly_complete"),
        color: "text-blue-600 dark:text-blue-400",
        description: t("great_progress_almost_there"),
      };
    if (percent >= 50)
      return {
        category: t("halfway_there"),
        color: "text-yellow-600 dark:text-yellow-400",
        description: t("good_progress_keep_going"),
      };
    if (percent >= 25)
      return {
        category: t("getting_started"),
        color: "text-orange-600 dark:text-orange-400",
        description: t("good_start_stay_consistent"),
      };
    return {
      category: t("just_beginning"),
      color: "text-red-600 dark:text-red-400",
      description: t("time_to_start_building_your_safety_net"),
    };
  };

  return (
    <AmbientHaloLayout>
      {/* HowTo Schema for Emergency Fund Calculation */}
      <StructuredData
        type="howto"
        data={{
          name: t("how_to_calculate_your_emergency_fund_amount"),
          description:
            t("complete_guide_to_calculating_the_right"),
          totalTime: "PT15M",
          estimatedCost: {
            currency: "USD",
            value: "0",
          },
          steps: [
            {
              name: t("calculate_monthly_essential_expenses"),
              text: t("add_up_all_necessary_monthly_expenses_including"),
            },
            {
              name: t("determine_your_target_months"),
              text: t("choose_3_6_months_based_on_job"),
            },
            {
              name: t("apply_personal_risk_factors"),
              text: t("increase_target_months_if_you_have_dependents"),
            },
            {
              name: t("calculate_target_amount_and_track_progress"),
              text: t("multiply_monthly_expenses_by_target_months_to"),
            },
          ],
        }}
      />

      {/* FAQ Schema */}
      <StructuredData
        type="faq"
        data={[
          {
            question: t("how_much_should_i_have_in_my"),
            answer:
              t("most_financial_experts_recommend_3_6_months"),
          },
          {
            question: t("should_i_include_all_expenses_or_just"),
            answer:
              t("base_your_emergency_fund_on_essential_expenses"),
          },
          {
            question: t("where_should_i_keep_my_emergency_fund"),
            answer:
              t("keep_emergency_funds_in_easily_accessible"),
          },
          {
            question: t("what_if_i_cant_save_3_6"),
            answer:
              t("start_with_a_mini_emergency_fund_of"),
          },
          {
            question: t("when_should_i_use_my_emergency_fund"),
            answer:
              t("use_emergency_funds_only_for_true_emergencies"),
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
            {t("how_to_calculate_your_emergency_fund_amount")}
          </h1>
          <p className="mb-6 text-center text-lg text-gray-700 dark:text-gray-300">
            {t("build_financial_security_with_the_right")}
          </p>

          {/* Content Attribution */}
          <div className="mb-8 border-t border-b border-gray-200 py-4 text-center text-sm text-gray-500 dark:border-gray-700 dark:text-gray-400">
            <p className="mb-1">
              {t.rich("last_updated_september_7_2025_reviewed_by", [<strong />, <strong />])}
            </p>
            <p>
              {t.rich("data_sources_federal_reserve_emergency_savings", [<strong />])}
            </p>
          </div>

          {/* Interactive Emergency Fund Calculator */}
          <div className="mb-12 rounded-xl border border-gray-200 bg-white/50 p-6 backdrop-blur-sm dark:border-gray-700 dark:bg-slate-900/50">
            <h2 className="text-foreground dark:text-dark-foreground mb-6 text-center text-2xl font-bold">
              {t("emergency_fund_calculator")}
            </h2>

            <div className="grid gap-6 lg:grid-cols-2">
              <div className="space-y-4">
                <div>
                  <label className="text-foreground dark:text-dark-foreground mb-2 block text-sm font-medium">
                    {t("monthly_essential_expenses")}
                  </label>
                  <input
                    type="number"
                    value={monthlyExpenses}
                    onChange={(e) => setMonthlyExpenses(e.target.value)}
                    className="text-foreground dark:text-dark-foreground w-full rounded-lg border border-gray-300 bg-white p-3 dark:border-gray-600 dark:bg-gray-800"
                    placeholder="3,500"
                  />
                  <p className="mt-1 text-xs text-gray-500">
                    {t("housing_food_utilities_minimum_debt_payments")}
                  </p>
                </div>

                <div>
                  <label className="text-foreground dark:text-dark-foreground mb-2 block text-sm font-medium">
                    {t("base_target_months")}
                  </label>
                  <select
                    value={emergencyMonths}
                    onChange={(e) => setEmergencyMonths(e.target.value)}
                    className="text-foreground dark:text-dark-foreground w-full rounded-lg border border-gray-300 bg-white p-3 dark:border-gray-600 dark:bg-gray-800"
                  >
                    <option value="3">{t("3_months")}</option>
                    <option value="4">{t("4_months")}</option>
                    <option value="5">{t("5_months")}</option>
                    <option value="6">{t("6_months")}</option>
                  </select>
                </div>

                <div>
                  <label className="text-foreground dark:text-dark-foreground mb-2 block text-sm font-medium">
                    {t("income_stability")}
                  </label>
                  <select
                    value={incomeStability}
                    onChange={(e) => setIncomeStability(e.target.value)}
                    className="text-foreground dark:text-dark-foreground w-full rounded-lg border border-gray-300 bg-white p-3 dark:border-gray-600 dark:bg-gray-800"
                  >
                    <option value="stable">{t("stable_employment")}</option>
                    <option value="unstable">{t("unstable_seasonal_work")}</option>
                    <option value="self-employed">
                      {t("self_employed_freelance")}
                    </option>
                  </select>
                </div>
              </div>

              <div className="space-y-4">
                <div>
                  <label className="text-foreground dark:text-dark-foreground mb-2 block text-sm font-medium">
                    {t("number_of_dependents")}
                  </label>
                  <select
                    value={dependents}
                    onChange={(e) => setDependents(e.target.value)}
                    className="text-foreground dark:text-dark-foreground w-full rounded-lg border border-gray-300 bg-white p-3 dark:border-gray-600 dark:bg-gray-800"
                  >
                    <option value="0">{t("no_dependents")}</option>
                    <option value="1">{t("1_dependent")}</option>
                    <option value="2">{t("2_dependents")}</option>
                    <option value="3">{t("3_dependents")}</option>
                  </select>
                </div>

                <div>
                  <label className="text-foreground dark:text-dark-foreground mb-2 block text-sm font-medium">
                    {t("current_emergency_savings")}
                  </label>
                  <input
                    type="number"
                    value={currentSavings}
                    onChange={(e) => setCurrentSavings(e.target.value)}
                    className="text-foreground dark:text-dark-foreground w-full rounded-lg border border-gray-300 bg-white p-3 dark:border-gray-600 dark:bg-gray-800"
                    placeholder="5,000"
                  />
                </div>
              </div>
            </div>

            {calculation && (
              <div className="mt-8 grid gap-6 md:grid-cols-2">
                <div className="rounded-lg bg-blue-50 p-4 dark:bg-blue-900/20">
                  <h3 className="mb-3 font-semibold text-blue-800 dark:text-blue-300">
                    {t("your_emergency_fund_target")}
                  </h3>
                  <div className="space-y-2 text-sm">
                    <div className="flex justify-between">
                      <span>{t("adjusted_target_months")}</span>
                      <span className="font-semibold">
                        {calculation.monthsNeeded.toFixed(1)}
                      </span>
                    </div>
                    <div className="flex justify-between">
                      <span>{t("target_amount")}</span>
                      <span className="font-semibold">
                        ${calculation.targetAmount.toLocaleString()}
                      </span>
                    </div>
                    <div className="flex justify-between">
                      <span>{t("current_savings")}</span>
                      <span className="font-semibold">
                        ${calculation.currentSavings.toLocaleString()}
                      </span>
                    </div>
                    <hr className="my-2 border-blue-200 dark:border-blue-700" />
                    <div className="flex justify-between text-base font-bold">
                      <span>{t("remaining_needed")}</span>
                      <span className="text-blue-600 dark:text-blue-400">
                        ${calculation.remaining.toLocaleString()}
                      </span>
                    </div>
                  </div>
                </div>

                <div className="rounded-lg bg-green-50 p-4 dark:bg-green-900/20">
                  <h3 className="mb-3 font-semibold text-green-800 dark:text-green-300">
                    {t("progress_status")}
                  </h3>
                  <div className="space-y-3">
                    <div>
                      <div className="mb-1 flex justify-between">
                        <span className="text-sm">{t("progress")}</span>
                        <span className="text-sm font-semibold">
                          {calculation.percentComplete.toFixed(1)}%
                        </span>
                      </div>
                      <div className="h-2 w-full rounded-full bg-gray-200 dark:bg-gray-700">
                        <div
                          className="h-2 rounded-full bg-green-500 transition-all duration-300"
                          style={{
                            width: `${Math.min(100, calculation.percentComplete)}%`,
                          }}
                        ></div>
                      </div>
                    </div>
                    <div
                      className={`text-center ${getProgressCategory(calculation.percentComplete).color}`}
                    >
                      <div className="font-semibold">
                        {
                          getProgressCategory(calculation.percentComplete)
                            .category
                        }
                      </div>
                      <p className="mt-1 text-xs">
                        {
                          getProgressCategory(calculation.percentComplete)
                            .description
                        }
                      </p>
                    </div>
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* AI-Optimized Content Blocks */}
          <div className="mt-12 space-y-8">
            <KeyTakeaways
              title={t("emergency_fund_calculation_key_takeaways")}
              points={[
                t("base_emergency_fund_on_essential_monthly"),
                t("target_3_6_months_for_stable_employment"),
                t("add_extra_months_if_you_have_dependents"),
                t("start_with_500_1_000_mini_emergency"),
                t("keep_emergency_funds_in_easily_accessible_low"),
                t("review_and_adjust_target_amount_annually_as"),
              ]}
            />

            <QuickFacts
              title={t("emergency_fund_quick_facts")}
              facts={[
                {
                  label: t("recommended_amount"),
                  value: t("3_6_months_expenses"),
                  description: t("based_on_job_stability_and_dependents"),
                },
                {
                  label: t("essential_expenses_only"),
                  value: t("2_500_4_500_month"),
                  description:
                    t("average_for_housing_food_utilities_minimum"),
                },
                {
                  label: t("time_to_build"),
                  value: t("12_24_months"),
                  description: t("saving_200_500_monthly_toward_emergency_fund"),
                },
                {
                  label: t("best_account_type"),
                  value: t("high_yield_savings"),
                  description: t("4_0_5_0_apy_with_easy"),
                },
              ]}
            />

            <AtAGlance
              title={t("emergency_fund_building_at_a_glance")}
              items={[
                {
                  category: t("what_to_include"),
                  details:
                    t("housing_food_utilities_minimum_debt_payments_2"),
                },
                {
                  category: t("what_to_exclude"),
                  details:
                    t("dining_out_entertainment_subscriptions_hobbies"),
                },
                {
                  category: t("target_timeline"),
                  details:
                    t("build_1_000_starter_fund_first_then"),
                },
                {
                  category: t("storage_location"),
                  details:
                    t("high_yield_savings_account_money_market_account"),
                },
                {
                  category: t("when_to_use"),
                  details:
                    t("job_loss_medical_emergencies_major_home_car"),
                },
              ]}
            />

            <FinancialTips
              title={t("smart_emergency_fund_building_strategies")}
              level="beginner"
              tips={[
                t("automate_savings_to_build_your_emergency_fund"),
                t("start_with_any_amount_you_can_afford"),
                t("use_windfalls_like_tax_refunds_bonuses_or"),
                t("keep_emergency_funds_separate_from_checking"),
                t("reassess_your_target_amount_annually_life"),
                t("consider_a_high_yield_savings_account_earning"),
              ]}
            />
          </div>

          {/* Call to Action */}
          <div className="mt-12 rounded-xl bg-gradient-to-r from-orange-500 to-red-500 p-6 text-center text-white">
            <h2 className="mb-4 text-2xl font-bold">
              {t("start_building_your_emergency_fund_today")}
            </h2>
            <p className="mb-6">
              {t("use_our_savings_goal_calculator_to_create")}
            </p>
            <div className="space-x-4">
              <LocalizedAnchor
                href="/calculators/saving-goals-calculator"
                className="inline-block rounded-lg bg-white px-6 py-3 font-semibold text-orange-600 transition-colors hover:bg-gray-100"
              >
                {t("savings_goal_calculator")}
              </LocalizedAnchor>
              <LocalizedAnchor
                href="/calculators/compound-calculator"
                className="inline-block rounded-lg border border-white bg-orange-600 px-6 py-3 font-semibold text-white transition-colors hover:bg-orange-700"
              >
                {t("growth_calculator")}
              </LocalizedAnchor>
            </div>
          </div>

          <RelatedResources
            className="mt-12"
            title={t("related_guides_and_calculators")}
            resources={getRelatedResourcesForGuide(
              "/guides/how-to-calculate-emergency-fund",
            )}
          />
        </div>
      </div>
    </AmbientHaloLayout>
  );
}
