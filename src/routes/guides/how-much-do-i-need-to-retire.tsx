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

export const Route = createFileRoute("/guides/how-much-do-i-need-to-retire")({
  component: RetirementNeedsGuide,
  head: ({ match }) => {
  const t = getT(match.context.locale, "guides_how-much-do-i-need-to-retire");
    const pageUrl = getCanonicalUrl("/guides/how-much-do-i-need-to-retire");
    const title = t("how_much_do_i_need_to_retire");
    const description =
      t("calculate_how_much_money_you_need_to");
    const keywords =
      t("how_much_to_retire_retirement_calculator");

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

function RetirementNeedsGuide() {
  const t = useT("guides_how-much-do-i-need-to-retire");
  const [currentAge, setCurrentAge] = useState("");
  const [retirementAge, setRetirementAge] = useState("65");
  const [currentIncome, setCurrentIncome] = useState("");
  const [replacementRatio, setReplacementRatio] = useState("80");
  const [currentSavings, setCurrentSavings] = useState("");
  const [socialSecurity, setSocialSecurity] = useState("");
  const [pensionBenefit, setPensionBenefit] = useState("");

  const calculateRetirementNeeds = () => {
    const income = parseFloat(currentIncome);
    const replacement = parseFloat(replacementRatio) / 100;
    const current = parseFloat(currentSavings) || 0;
    const ss = parseFloat(socialSecurity) || 0;
    const pension = parseFloat(pensionBenefit) || 0;
    const age = parseFloat(currentAge);
    const retAge = parseFloat(retirementAge);

    if (income > 0 && age > 0 && retAge > age) {
      // Calculate needed annual retirement income
      const annualNeed = income * replacement;

      // Subtract guaranteed income sources
      const incomeGap = Math.max(0, annualNeed - ss * 12 - pension * 12);

      // Use 4% rule to calculate needed savings
      const neededSavings = incomeGap / 0.04;

      // Calculate additional savings needed
      const additionalNeeded = Math.max(0, neededSavings - current);

      // Calculate years to retirement
      const yearsToRetirement = retAge - age;

      // Calculate monthly savings needed (assuming 7% annual return)
      const monthlyRate = 0.07 / 12;
      const months = yearsToRetirement * 12;
      let monthlySavingsNeeded = 0;

      if (months > 0 && additionalNeeded > 0) {
        // Future value of current savings
        const futureValueCurrent = current * Math.pow(1.07, yearsToRetirement);
        const adjustedAdditional = Math.max(
          0,
          neededSavings - futureValueCurrent,
        );

        if (adjustedAdditional > 0) {
          monthlySavingsNeeded =
            (adjustedAdditional * monthlyRate) /
            (Math.pow(1 + monthlyRate, months) - 1);
        }
      }

      return {
        annualIncomeNeed: annualNeed,
        incomeGap,
        totalSavingsNeeded: neededSavings,
        currentSavings: current,
        additionalNeeded,
        yearsToRetirement,
        monthlySavingsNeeded,
        socialSecurityAnnual: ss * 12,
        pensionAnnual: pension * 12,
      };
    }
    return null;
  };

  const calculation = calculateRetirementNeeds();

  const getReadinessCategory = (current: number, needed: number) => {
    const percentage = needed > 0 ? (current / needed) * 100 : 100;
    if (percentage >= 100)
      return {
        category: t("on_track"),
        color: "text-green-600 dark:text-green-400",
        description: t("youre_ready_for_retirement"),
      };
    if (percentage >= 75)
      return {
        category: t("nearly_ready"),
        color: "text-blue-600 dark:text-blue-400",
        description: t("close_to_your_retirement_goal"),
      };
    if (percentage >= 50)
      return {
        category: t("making_progress"),
        color: "text-yellow-600 dark:text-yellow-400",
        description: t("halfway_to_your_retirement_goal"),
      };
    if (percentage >= 25)
      return {
        category: t("getting_started"),
        color: "text-orange-600 dark:text-orange-400",
        description: t("good_start_on_retirement_savings"),
      };
    return {
      category: t("just_beginning"),
      color: "text-red-600 dark:text-red-400",
      description: t("time_to_accelerate_retirement_savings"),
    };
  };

  return (
    <AmbientHaloLayout>
      {/* HowTo Schema for Retirement Needs Calculation */}
      <StructuredData
        type="howto"
        data={{
          name: t("how_to_calculate_how_much_you_need"),
          description:
            t("complete_guide_to_calculating_retirement_savings"),
          totalTime: "PT20M",
          estimatedCost: {
            currency: "USD",
            value: "0",
          },
          steps: [
            {
              name: t("determine_income_replacement_ratio"),
              text: t("calculate_what_percentage_of_current_income"),
            },
            {
              name: t("account_for_guaranteed_income_sources"),
              text: t("estimate_annual_social_security_benefits_and_any"),
            },
            {
              name: t("calculate_income_gap"),
              text: t("subtract_guaranteed_income_from_total_retirement"),
            },
            {
              name: t("apply_the_4_rule"),
              text: t("divide_your_annual_income_gap_by_4"),
            },
          ],
        }}
      />

      {/* FAQ Schema */}
      <StructuredData
        type="faq"
        data={[
          {
            question: t("how_much_money_do_i_need_to"),
            answer:
              t("most_financial_experts_recommend_having_10_12"),
          },
          {
            question: t("what_is_the_4_rule_for_retirement"),
            answer:
              t("the_4_rule_suggests_you_can_safely"),
          },
          {
            question: t("how_much_of_my_income_should_i"),
            answer:
              t("financial_planners_typically_recommend_replacing"),
          },
          {
            question: t("when_should_i_start_saving_for_retirement"),
            answer:
              t("start_as_early_as_possible_to_benefit"),
          },
          {
            question: t("will_social_security_be_enough_for_retirement"),
            answer:
              t("social_security_typically_replaces_only_30_40"),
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
            {t("how_much_do_i_need_to_retire_2")}
          </h1>
          <p className="mb-6 text-center text-lg text-gray-700 dark:text-gray-300">
            {t("calculate_your_personalized_retirement_savings")}
          </p>

          {/* Content Attribution */}
          <div className="mb-8 border-t border-b border-gray-200 py-4 text-center text-sm text-gray-500 dark:border-gray-700 dark:text-gray-400">
            <p className="mb-1">
              {t.rich("last_updated_september_7_2025_reviewed_by", [<strong />, <strong />])}
            </p>
            <p>
              {t.rich("data_sources_social_security_administration", [<strong />])}
            </p>
          </div>

          {/* Interactive Retirement Needs Calculator */}
          <div className="mb-12 rounded-xl border border-gray-200 bg-white/50 p-6 backdrop-blur-sm dark:border-gray-700 dark:bg-slate-900/50">
            <h2 className="text-foreground dark:text-dark-foreground mb-6 text-center text-2xl font-bold">
              {t("retirement_needs_calculator")}
            </h2>

            <div className="grid gap-6 lg:grid-cols-2">
              <div className="space-y-4">
                <div>
                  <label className="text-foreground dark:text-dark-foreground mb-2 block text-sm font-medium">
                    {t("current_age")}
                  </label>
                  <input
                    type="number"
                    value={currentAge}
                    onChange={(e) => setCurrentAge(e.target.value)}
                    className="text-foreground dark:text-dark-foreground w-full rounded-lg border border-gray-300 bg-white p-3 dark:border-gray-600 dark:bg-gray-800"
                    placeholder="35"
                  />
                </div>

                <div>
                  <label className="text-foreground dark:text-dark-foreground mb-2 block text-sm font-medium">
                    {t("planned_retirement_age")}
                  </label>
                  <select
                    value={retirementAge}
                    onChange={(e) => setRetirementAge(e.target.value)}
                    className="text-foreground dark:text-dark-foreground w-full rounded-lg border border-gray-300 bg-white p-3 dark:border-gray-600 dark:bg-gray-800"
                  >
                    <option value="62">{t("62_early_retirement")}</option>
                    <option value="65">{t("65_traditional")}</option>
                    <option value="67">{t("67_full_social_security")}</option>
                    <option value="70">{t("70_delayed_retirement")}</option>
                  </select>
                </div>

                <div>
                  <label className="text-foreground dark:text-dark-foreground mb-2 block text-sm font-medium">
                    {t("current_annual_income")}
                  </label>
                  <input
                    type="number"
                    value={currentIncome}
                    onChange={(e) => setCurrentIncome(e.target.value)}
                    className="text-foreground dark:text-dark-foreground w-full rounded-lg border border-gray-300 bg-white p-3 dark:border-gray-600 dark:bg-gray-800"
                    placeholder="75000"
                  />
                </div>

                <div>
                  <label className="text-foreground dark:text-dark-foreground mb-2 block text-sm font-medium">
                    {t("income_replacement_ratio")}
                  </label>
                  <select
                    value={replacementRatio}
                    onChange={(e) => setReplacementRatio(e.target.value)}
                    className="text-foreground dark:text-dark-foreground w-full rounded-lg border border-gray-300 bg-white p-3 dark:border-gray-600 dark:bg-gray-800"
                  >
                    <option value="70">{t("70_modest_lifestyle")}</option>
                    <option value="80">{t("80_comfortable")}</option>
                    <option value="90">{t("90_maintain_lifestyle")}</option>
                    <option value="100">{t("100_no_reduction")}</option>
                  </select>
                </div>
              </div>

              <div className="space-y-4">
                <div>
                  <label className="text-foreground dark:text-dark-foreground mb-2 block text-sm font-medium">
                    {t("current_retirement_savings")}
                  </label>
                  <input
                    type="number"
                    value={currentSavings}
                    onChange={(e) => setCurrentSavings(e.target.value)}
                    className="text-foreground dark:text-dark-foreground w-full rounded-lg border border-gray-300 bg-white p-3 dark:border-gray-600 dark:bg-gray-800"
                    placeholder="150000"
                  />
                  <p className="mt-1 text-xs text-gray-500">
                    {t("401k_ira_other_retirement_accounts")}
                  </p>
                </div>

                <div>
                  <label className="text-foreground dark:text-dark-foreground mb-2 block text-sm font-medium">
                    {t("expected_monthly_social_security")}
                  </label>
                  <input
                    type="number"
                    value={socialSecurity}
                    onChange={(e) => setSocialSecurity(e.target.value)}
                    className="text-foreground dark:text-dark-foreground w-full rounded-lg border border-gray-300 bg-white p-3 dark:border-gray-600 dark:bg-gray-800"
                    placeholder="2000"
                  />
                  <p className="mt-1 text-xs text-gray-500">
                    {t("check_your_social_security_statement")}
                  </p>
                </div>

                <div>
                  <label className="text-foreground dark:text-dark-foreground mb-2 block text-sm font-medium">
                    {t("expected_monthly_pension")}
                  </label>
                  <input
                    type="number"
                    value={pensionBenefit}
                    onChange={(e) => setPensionBenefit(e.target.value)}
                    className="text-foreground dark:text-dark-foreground w-full rounded-lg border border-gray-300 bg-white p-3 dark:border-gray-600 dark:bg-gray-800"
                    placeholder="0"
                  />
                  <p className="mt-1 text-xs text-gray-500">
                    {t("leave_blank_if_no_pension")}
                  </p>
                </div>
              </div>
            </div>

            {calculation && (
              <div className="mt-8 grid gap-6 lg:grid-cols-3">
                <div className="rounded-lg bg-blue-50 p-4 dark:bg-blue-900/20">
                  <h3 className="mb-3 font-semibold text-blue-800 dark:text-blue-300">
                    {t("retirement_income_plan")}
                  </h3>
                  <div className="space-y-2 text-sm">
                    <div className="flex justify-between">
                      <span>{t("annual_income_need")}</span>
                      <span className="font-semibold">
                        ${calculation.annualIncomeNeed.toLocaleString()}
                      </span>
                    </div>
                    <div className="flex justify-between">
                      <span>{t("social_security")}</span>
                      <span className="font-semibold">
                        ${calculation.socialSecurityAnnual.toLocaleString()}
                      </span>
                    </div>
                    <div className="flex justify-between">
                      <span>{t("pension_benefits")}</span>
                      <span className="font-semibold">
                        ${calculation.pensionAnnual.toLocaleString()}
                      </span>
                    </div>
                    <hr className="my-2 border-blue-200 dark:border-blue-700" />
                    <div className="flex justify-between text-base font-bold">
                      <span>{t("income_gap")}</span>
                      <span className="text-blue-600 dark:text-blue-400">
                        ${calculation.incomeGap.toLocaleString()}
                      </span>
                    </div>
                  </div>
                </div>

                <div className="rounded-lg bg-green-50 p-4 dark:bg-green-900/20">
                  <h3 className="mb-3 font-semibold text-green-800 dark:text-green-300">
                    {t("savings_needed")}
                  </h3>
                  <div className="space-y-2 text-sm">
                    <div className="flex justify-between">
                      <span>{t("total_needed_4_rule")}</span>
                      <span className="font-semibold">
                        ${calculation.totalSavingsNeeded.toLocaleString()}
                      </span>
                    </div>
                    <div className="flex justify-between">
                      <span>{t("current_savings")}</span>
                      <span className="font-semibold">
                        ${calculation.currentSavings.toLocaleString()}
                      </span>
                    </div>
                    <hr className="my-2 border-green-200 dark:border-green-700" />
                    <div className="flex justify-between text-base font-bold">
                      <span>{t("additional_needed")}</span>
                      <span className="text-green-600 dark:text-green-400">
                        ${calculation.additionalNeeded.toLocaleString()}
                      </span>
                    </div>
                  </div>
                </div>

                <div className="rounded-lg bg-purple-50 p-4 dark:bg-purple-900/20">
                  <h3 className="mb-3 font-semibold text-purple-800 dark:text-purple-300">
                    {t("action_plan")}
                  </h3>
                  <div className="space-y-2 text-sm">
                    <div className="flex justify-between">
                      <span>{t("years_to_retirement")}</span>
                      <span className="font-semibold">
                        {calculation.yearsToRetirement}
                      </span>
                    </div>
                    <div className="flex justify-between">
                      <span>{t("monthly_savings_needed")}</span>
                      <span className="font-semibold">
                        ${calculation.monthlySavingsNeeded.toLocaleString()}
                      </span>
                    </div>
                    <hr className="my-2 border-purple-200 dark:border-purple-700" />
                    <div
                      className={`text-center ${getReadinessCategory(calculation.currentSavings, calculation.totalSavingsNeeded).color}`}
                    >
                      <div className="font-semibold">
                        {
                          getReadinessCategory(
                            calculation.currentSavings,
                            calculation.totalSavingsNeeded,
                          ).category
                        }
                      </div>
                      <p className="mt-1 text-xs">
                        {
                          getReadinessCategory(
                            calculation.currentSavings,
                            calculation.totalSavingsNeeded,
                          ).description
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
              title={t("retirement_planning_key_takeaways")}
              points={[
                t("the_4_rule_suggests_you_can_safely_2"),
                t("most_people_need_70_90_of_pre"),
                t("social_security_typically_replaces_only_30_40_2"),
                t("starting_early_allows_compound_growth_to_work"),
                t("having_10_12_times_your_final_salary"),
                t("healthcare_costs_often_increase_significantly_in"),
              ]}
            />

            <QuickFacts
              title={t("retirement_savings_quick_facts")}
              facts={[
                {
                  label: t("average_retirement_length"),
                  value: t("18_20_years"),
                  description:
                    t("life_expectancy_after_age_65_continues_to"),
                },
                {
                  label: t("social_security_replacement"),
                  value: "30-40%",
                  description: t("of_pre_retirement_income_for_median_earners"),
                },
                {
                  label: t("recommended_savings_rate"),
                  value: "10-15%",
                  description:
                    t("of_income_including_employer_match_throughout"),
                },
                {
                  label: t("maximum_401k_contribution_2025"),
                  value: "$23,500",
                  description: t("plus_7_500_catch_up_if_age"),
                },
              ]}
            />

            <AtAGlance
              title={t("retirement_planning_at_a_glance")}
              items={[
                {
                  category: t("income_sources"),
                  details:
                    t("social_security_employer_retirement_plans_401k"),
                },
                {
                  category: t("key_rules_of_thumb"),
                  details:
                    t("4_withdrawal_rule_10_12x_final_salary"),
                },
                {
                  category: t("starting_timeline"),
                  details:
                    t("20s_start_with_any_amount_30s_increase"),
                },
                {
                  category: t("investment_strategy"),
                  details:
                    t("age_appropriate_asset_allocation_stocks_for"),
                },
                {
                  category: t("common_mistakes"),
                  details:
                    t("starting_too_late_underestimating_healthcare"),
                },
              ]}
            />

            <FinancialTips
              title={t("smart_retirement_saving_strategies")}
              level="intermediate"
              tips={[
                t("take_full_advantage_of_employer_401k_matching"),
                t("increase_retirement_contributions_by_1_annually"),
                t("use_tax_advantaged_accounts_strategically"),
                t("diversify_retirement_savings_across_different"),
                t("consider_working_a_few_extra_years_if"),
                t("plan_for_healthcare_costs_with_hsas_and"),
              ]}
            />
          </div>

          {/* Call to Action */}
          <div className="mt-12 rounded-xl bg-gradient-to-r from-purple-500 to-indigo-500 p-6 text-center text-white">
            <h2 className="mb-4 text-2xl font-bold">
              {t("start_planning_your_retirement_today")}
            </h2>
            <p className="mb-6">
              {t("use_our_detailed_retirement_calculator_to_create")}
            </p>
            <div className="space-x-4">
              <LocalizedAnchor
                href="/calculators/retirement-calculator"
                className="inline-block rounded-lg bg-white px-6 py-3 font-semibold text-purple-600 transition-colors hover:bg-gray-100"
              >
                {t("detailed_retirement_calculator")}
              </LocalizedAnchor>
              <LocalizedAnchor
                href="/calculators/compound-calculator"
                className="inline-block rounded-lg border border-white bg-purple-600 px-6 py-3 font-semibold text-white transition-colors hover:bg-purple-700"
              >
                {t("compound_growth_calculator")}
              </LocalizedAnchor>
            </div>
          </div>

          <RelatedResources
            className="mt-12"
            title={t("related_guides_and_calculators")}
            resources={getRelatedResourcesForGuide(
              "/guides/how-much-do-i-need-to-retire",
            )}
          />
        </div>
      </div>
    </AmbientHaloLayout>
  );
}
