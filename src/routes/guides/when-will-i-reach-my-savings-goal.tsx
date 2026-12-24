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
  "/guides/when-will-i-reach-my-savings-goal",
)({
  component: SavingsGoalTimelineGuide,
  head: ({ match }) => {
  const t = getT(match.context.locale, "guides_when-will-i-reach-my-savings-goal");
    const pageUrl = getCanonicalUrl(
      "/guides/when-will-i-reach-my-savings-goal",
    );
    const title =
      t("when_will_i_reach_my_savings_goal");
    const description =
      t("calculate_exactly_when_youll_reach_your_savings");
    const keywords =
      t("savings_goal_calculator_when_will_i_save");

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

function SavingsGoalTimelineGuide() {
  const t = useT("guides_when-will-i-reach-my-savings-goal");
  const [savingsGoal, setSavingsGoal] = useState("");
  const [currentSavings, setCurrentSavings] = useState("");
  const [monthlyContribution, setMonthlyContribution] = useState("");
  const [interestRate, setInterestRate] = useState("5");
  const [goalType, setGoalType] = useState("general");

  const calculateTimeToGoal = () => {
    const goal = parseFloat(savingsGoal);
    const current = parseFloat(currentSavings) || 0;
    const monthly = parseFloat(monthlyContribution);
    const rate = parseFloat(interestRate) / 100 / 12; // Monthly interest rate

    if (goal > 0 && monthly > 0) {
      const remainingAmount = Math.max(0, goal - current);

      if (remainingAmount === 0) {
        return {
          monthsToGoal: 0,
          yearsToGoal: 0,
          targetDate: new Date(),
          totalContributions: current,
          totalInterest: 0,
          finalAmount: current,
        };
      }

      if (rate > 0) {
        // With compound interest formula: FV = PMT * [((1 + r)^n - 1) / r] + PV * (1 + r)^n
        // Solving for n (number of periods)
        const futureValueCurrent = current; // Current amount grows with compound interest
        let months = 0;

        // Use iterative approach for accuracy with compound interest
        let balance = current;
        while (balance < goal && months < 600) {
          // Cap at 50 years
          balance = balance * (1 + rate) + monthly;
          months++;
        }

        const years = months / 12;
        const targetDate = new Date();
        targetDate.setMonth(targetDate.getMonth() + months);

        const totalContributions = current + monthly * months;
        const totalInterest = goal - totalContributions;

        return {
          monthsToGoal: months,
          yearsToGoal: years,
          targetDate,
          totalContributions,
          totalInterest: Math.max(0, totalInterest),
          finalAmount: goal,
        };
      } else {
        // Without interest (simple savings)
        const months = Math.ceil(remainingAmount / monthly);
        const years = months / 12;
        const targetDate = new Date();
        targetDate.setMonth(targetDate.getMonth() + months);

        return {
          monthsToGoal: months,
          yearsToGoal: years,
          targetDate,
          totalContributions: current + monthly * months,
          totalInterest: 0,
          finalAmount: current + monthly * months,
        };
      }
    }
    return null;
  };

  const calculation = calculateTimeToGoal();

  const formatDate = (date: Date) => {
    return date.toLocaleDateString("en-US", {
      year: "numeric",
      month: "long",
      day: "numeric",
    });
  };

  const getTimelineCategory = (years: number) => {
    if (years <= 1)
      return {
        category: t("very_soon"),
        color: "text-green-600 dark:text-green-400",
        description: t("goal_within_reach_this_year"),
      };
    if (years <= 3)
      return {
        category: t("short_term"),
        color: "text-blue-600 dark:text-blue-400",
        description: t("achievable_in_the_near_future"),
      };
    if (years <= 7)
      return {
        category: t("medium_term"),
        color: "text-yellow-600 dark:text-yellow-400",
        description: t("solid_timeline_for_your_goal"),
      };
    if (years <= 15)
      return {
        category: t("long_term"),
        color: "text-orange-600 dark:text-orange-400",
        description: t("requires_patience_and_consistency"),
      };
    return {
      category: t("very_long_term"),
      color: "text-red-600 dark:text-red-400",
      description: t("consider_increasing_contributions"),
    };
  };

  return (
    <AmbientHaloLayout>
      {/* HowTo Schema for Savings Goal Timeline Calculation */}
      <StructuredData
        type="howto"
        data={{
          name: t("how_to_calculate_when_youll_reach_your"),
          description:
            t("step_by_step_guide_to_calculating_your"),
          totalTime: "PT10M",
          estimatedCost: {
            currency: "USD",
            value: "0",
          },
          steps: [
            {
              name: t("define_your_savings_goal"),
              text: t("set_a_specific_dollar_amount_for_your"),
            },
            {
              name: t("calculate_starting_position"),
              text: t("determine_your_current_savings_balance_toward"),
            },
            {
              name: t("factor_in_interest_or_returns"),
              text: t("include_the_interest_rate_or_investment_return"),
            },
            {
              name: t("apply_compound_interest_formula"),
              text: t("use_compound_interest_calculations_to_determine"),
            },
          ],
        }}
      />

      {/* FAQ Schema */}
      <StructuredData
        type="faq"
        data={[
          {
            question: t("how_do_i_calculate_when_ill_reach"),
            answer:
              t("divide_your_remaining_savings_goal_by_your"),
          },
          {
            question: t("what_interest_rate_should_i_use_for"),
            answer:
              t("use_conservative_estimates_4_5_for_high"),
          },
          {
            question: t("how_can_i_reach_my_savings_goal"),
            answer:
              t("increase_monthly_contributions_reduce_expenses"),
          },
          {
            question: t("should_i_adjust_my_timeline_for_inflation"),
            answer:
              t("for_long_term_goals_5_years_consider"),
          },
          {
            question: t("what_if_i_cant_maintain_consistent_monthly"),
            answer:
              t("focus_on_what_you_can_consistently_afford"),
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
            {t("when_will_i_reach_my_savings_goal_2")}
          </h1>
          <p className="mb-6 text-center text-lg text-gray-700 dark:text-gray-300">
            {t("calculate_your_exact_timeline_to_reach_any")}
          </p>

          {/* Content Attribution */}
          <div className="mb-8 border-t border-b border-gray-200 py-4 text-center text-sm text-gray-500 dark:border-gray-700 dark:text-gray-400">
            <p className="mb-1">
              {t.rich("last_updated_september_7_2025_reviewed_by", [<strong />, <strong />])}
            </p>
            <p>
              {t.rich("data_sources_federal_reserve_interest_rate_data", [<strong />])}
            </p>
          </div>

          {/* Interactive Savings Goal Calculator */}
          <div className="mb-12 rounded-xl border border-gray-200 bg-white/50 p-6 backdrop-blur-sm dark:border-gray-700 dark:bg-slate-900/50">
            <h2 className="text-foreground dark:text-dark-foreground mb-6 text-center text-2xl font-bold">
              {t("savings_goal_timeline_calculator")}
            </h2>

            <div className="grid gap-6 lg:grid-cols-2">
              <div className="space-y-4">
                <div>
                  <label className="text-foreground dark:text-dark-foreground mb-2 block text-sm font-medium">
                    {t("goal_type")}
                  </label>
                  <select
                    value={goalType}
                    onChange={(e) => setGoalType(e.target.value)}
                    className="text-foreground dark:text-dark-foreground w-full rounded-lg border border-gray-300 bg-white p-3 dark:border-gray-600 dark:bg-gray-800"
                  >
                    <option value="general">{t("general_savings")}</option>
                    <option value="emergency">{t("emergency_fund")}</option>
                    <option value="vacation">{t("vacation_fund")}</option>
                    <option value="house">{t("house_down_payment")}</option>
                    <option value="car">{t("car_purchase")}</option>
                    <option value="education">{t("education_fund")}</option>
                  </select>
                </div>

                <div>
                  <label className="text-foreground dark:text-dark-foreground mb-2 block text-sm font-medium">
                    {t("savings_goal_amount")}
                  </label>
                  <input
                    type="number"
                    value={savingsGoal}
                    onChange={(e) => setSavingsGoal(e.target.value)}
                    className="text-foreground dark:text-dark-foreground w-full rounded-lg border border-gray-300 bg-white p-3 dark:border-gray-600 dark:bg-gray-800"
                    placeholder="25000"
                  />
                </div>

                <div>
                  <label className="text-foreground dark:text-dark-foreground mb-2 block text-sm font-medium">
                    {t("current_savings")}
                  </label>
                  <input
                    type="number"
                    value={currentSavings}
                    onChange={(e) => setCurrentSavings(e.target.value)}
                    className="text-foreground dark:text-dark-foreground w-full rounded-lg border border-gray-300 bg-white p-3 dark:border-gray-600 dark:bg-gray-800"
                    placeholder="5000"
                  />
                  <p className="mt-1 text-xs text-gray-500">
                    {t("amount_already_saved_toward_this_goal")}
                  </p>
                </div>
              </div>

              <div className="space-y-4">
                <div>
                  <label className="text-foreground dark:text-dark-foreground mb-2 block text-sm font-medium">
                    {t("monthly_contribution")}
                  </label>
                  <input
                    type="number"
                    value={monthlyContribution}
                    onChange={(e) => setMonthlyContribution(e.target.value)}
                    className="text-foreground dark:text-dark-foreground w-full rounded-lg border border-gray-300 bg-white p-3 dark:border-gray-600 dark:bg-gray-800"
                    placeholder="500"
                  />
                  <p className="mt-1 text-xs text-gray-500">
                    {t("amount_you_can_consistently_save_monthly")}
                  </p>
                </div>

                <div>
                  <label className="text-foreground dark:text-dark-foreground mb-2 block text-sm font-medium">
                    {t("expected_annual_return")}
                  </label>
                  <select
                    value={interestRate}
                    onChange={(e) => setInterestRate(e.target.value)}
                    className="text-foreground dark:text-dark-foreground w-full rounded-lg border border-gray-300 bg-white p-3 dark:border-gray-600 dark:bg-gray-800"
                  >
                    <option value="0">{t("0_no_interest")}</option>
                    <option value="4">{t("4_high_yield_savings")}</option>
                    <option value="5">{t("5_cd_conservative")}</option>
                    <option value="7">{t("7_balanced_investments")}</option>
                    <option value="9">{t("9_stock_market_average")}</option>
                  </select>
                </div>
              </div>
            </div>

            {calculation && (
              <div className="mt-8 grid gap-6 lg:grid-cols-3">
                <div className="rounded-lg bg-blue-50 p-4 dark:bg-blue-900/20">
                  <h3 className="mb-3 font-semibold text-blue-800 dark:text-blue-300">
                    {t("timeline")}
                  </h3>
                  <div className="space-y-2 text-sm">
                    <div className="text-center">
                      <div className="text-2xl font-bold text-blue-600 dark:text-blue-400">
                        {calculation.yearsToGoal < 1
                          ? t("months", { monthsToGoal: calculation.monthsToGoal })
                          : t("years", { yearsToGoal: calculation.yearsToGoal.toFixed(1) })}
                      </div>
                      <p className="mt-1 text-xs text-gray-600 dark:text-gray-400">
                        {t("time_to_reach_goal")}
                      </p>
                    </div>
                    <hr className="my-2 border-blue-200 dark:border-blue-700" />
                    <div className="text-center">
                      <div className="font-semibold">{t("target_date")}</div>
                      <div className="text-blue-600 dark:text-blue-400">
                        {formatDate(calculation.targetDate)}
                      </div>
                    </div>
                  </div>
                </div>

                <div className="rounded-lg bg-green-50 p-4 dark:bg-green-900/20">
                  <h3 className="mb-3 font-semibold text-green-800 dark:text-green-300">
                    {t("contributions")}
                  </h3>
                  <div className="space-y-2 text-sm">
                    <div className="flex justify-between">
                      <span>{t("monthly_amount")}</span>
                      <span className="font-semibold">
                        ${parseFloat(monthlyContribution).toLocaleString()}
                      </span>
                    </div>
                    <div className="flex justify-between">
                      <span>{t("total_contributions")}</span>
                      <span className="font-semibold">
                        ${calculation.totalContributions.toLocaleString()}
                      </span>
                    </div>
                    <div className="flex justify-between">
                      <span>{t("interest_earned")}</span>
                      <span className="font-semibold">
                        ${calculation.totalInterest.toLocaleString()}
                      </span>
                    </div>
                    <hr className="my-2 border-green-200 dark:border-green-700" />
                    <div className="flex justify-between text-base font-bold">
                      <span>{t("final_amount")}</span>
                      <span className="text-green-600 dark:text-green-400">
                        ${calculation.finalAmount.toLocaleString()}
                      </span>
                    </div>
                  </div>
                </div>

                <div className="rounded-lg bg-purple-50 p-4 dark:bg-purple-900/20">
                  <h3 className="mb-3 font-semibold text-purple-800 dark:text-purple-300">
                    {t("assessment")}
                  </h3>
                  <div className="space-y-3">
                    <div
                      className={`text-center ${getTimelineCategory(calculation.yearsToGoal).color}`}
                    >
                      <div className="font-semibold">
                        {getTimelineCategory(calculation.yearsToGoal).category}
                      </div>
                      <p className="mt-1 text-xs">
                        {
                          getTimelineCategory(calculation.yearsToGoal)
                            .description
                        }
                      </p>
                    </div>

                    {calculation.totalInterest > 0 && (
                      <div className="text-center">
                        <div className="text-sm text-gray-600 dark:text-gray-300">
                          {t("interest_power")}
                        </div>
                        <div className="font-semibold text-purple-600 dark:text-purple-400">
                          {(
                            (calculation.totalInterest /
                              calculation.totalContributions) *
                            100
                          ).toFixed(1)}
                          %
                        </div>
                        <p className="text-xs text-gray-500">
                          {t("of_final_amount_from_compound_interest")}
                        </p>
                      </div>
                    )}
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* AI-Optimized Content Blocks */}
          <div className="mt-12 space-y-8">
            <KeyTakeaways
              title={t("savings_goal_timeline_key_takeaways")}
              points={[
                t("compound_interest_significantly_accelerates_your"),
                t("consistent_monthly_contributions_are_more"),
                t("higher_returns_help_but_dont_chase_risky"),
                t("starting_with_any_amount_is_better_than"),
                t("review_and_adjust_your_timeline_quarterly_as"),
                t("consider_inflation_for_long_term_goals_prices"),
              ]}
            />

            <QuickFacts
              title={t("savings_goal_planning_quick_facts")}
              facts={[
                {
                  label: t("rule_of_72"),
                  value: t("72_interest_rate"),
                  description:
                    t("years_to_double_your_money_e_g"),
                },
                {
                  label: t("average_savings_rate_2025"),
                  value: "4.5-5.0%",
                  description:
                    t("high_yield_savings_accounts_currently_available"),
                },
                {
                  label: t("stock_market_average"),
                  value: t("7_8_annually"),
                  description: t("historical_long_term_average_before_inflation"),
                },
                {
                  label: t("recommended_timeline"),
                  value: t("under_5_years"),
                  description:
                    t("for_major_financial_goals_to_maintain_motivation"),
                },
              ]}
            />

            <AtAGlance
              title={t("savings_goal_strategy_at_a_glance")}
              items={[
                {
                  category: t("short_term_goals_1_2_years"),
                  details:
                    t("use_high_yield_savings_or_cds_earning"),
                },
                {
                  category: t("medium_term_goals_3_7_years"),
                  details:
                    t("consider_balanced_investments_or_target_date"),
                },
                {
                  category: t("long_term_goals_8_years"),
                  details:
                    t("focus_on_growth_investments_like_stock_index"),
                },
                {
                  category: t("acceleration_strategies"),
                  details:
                    t("increase_contributions_with_raises_use_bonuses"),
                },
                {
                  category: t("common_mistakes"),
                  details:
                    t("unrealistic_contribution_amounts_chasing_high"),
                },
              ]}
            />

            <FinancialTips
              title={t("smart_ways_to_reach_your_goals_faster")}
              level="beginner"
              tips={[
                t("automate_your_savings_so_contributions_happen"),
                t("use_the_52_week_challenge_approach_start"),
                t("round_up_purchases_and_save_the_difference"),
                t("redirect_windfalls_like_tax_refunds_bonuses_or"),
                t("track_progress_monthly_and_celebrate_milestones"),
                t("consider_the_pay_yourself_first_approach_save"),
              ]}
            />
          </div>

          {/* Call to Action */}
          <div className="mt-12 rounded-xl bg-gradient-to-r from-teal-500 to-cyan-500 p-6 text-center text-white">
            <h2 className="mb-4 text-2xl font-bold">
              {t("ready_to_start_saving_systematically")}
            </h2>
            <p className="mb-6">
              {t("use_our_detailed_savings_goal_calculator_to")}
            </p>
            <div className="space-x-4">
              <LocalizedAnchor
                href="/calculators/saving-goals-calculator"
                className="inline-block rounded-lg bg-white px-6 py-3 font-semibold text-teal-600 transition-colors hover:bg-gray-100"
              >
                {t("detailed_savings_calculator")}
              </LocalizedAnchor>
              <LocalizedAnchor
                href="/calculators/compound-calculator"
                className="inline-block rounded-lg border border-white bg-teal-600 px-6 py-3 font-semibold text-white transition-colors hover:bg-teal-700"
              >
                {t("compound_interest_calculator")}
              </LocalizedAnchor>
            </div>
          </div>

          <RelatedResources
            className="mt-12"
            title={t("related_guides_and_calculators")}
            resources={getRelatedResourcesForGuide(
              "/guides/when-will-i-reach-my-savings-goal",
            )}
          />
        </div>
      </div>
    </AmbientHaloLayout>
  );
}
