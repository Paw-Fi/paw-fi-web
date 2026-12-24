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
  ComparisonBlock,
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
  "/guides/should-i-pay-off-debt-or-save-first",
)({
  component: DebtVsSavingsGuide,
  head: ({ match }) => {
  const t = getT(match.context.locale, "guides_should-i-pay-off-debt-or-save-first");
    const pageUrl = getCanonicalUrl(
      "/guides/should-i-pay-off-debt-or-save-first",
    );
    const title = t("pay_off_debt_or_save_first_decision");
    const description =
      t("use_our_interactive_decision_tree_to_determine");
    const keywords =
      t("pay_off_debt_or_save_first_debt");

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

function DebtVsSavingsGuide() {
  const t = useT("guides_should-i-pay-off-debt-or-save-first");
  const [currentStep, setCurrentStep] = useState("start");
  const [userAnswers, setUserAnswers] = useState<Record<string, string>>({});

  const decisionTree = {
    start: {
      question: t("do_you_have_any_emergency_fund_saved"),
      options: [
        { answer: t("no_emergency_fund_at_all"), next: "no_emergency" },
        { answer: t("have_some_emergency_savings"), next: "has_some_emergency" },
        {
          answer: t("have_3_months_of_expenses_saved"),
          next: "has_full_emergency",
        },
      ],
    },
    no_emergency: {
      question: t("what_type_of_debt_do_you_have"),
      options: [
        {
          answer: t("high_interest_debt_credit_cards_20"),
          next: "high_interest_no_emergency",
        },
        {
          answer: t("medium_interest_debt_10_19"),
          next: "medium_interest_no_emergency",
        },
        {
          answer: t("low_interest_debt_under_10"),
          next: "low_interest_no_emergency",
        },
      ],
    },
    has_some_emergency: {
      question: t("how_much_emergency_savings_do_you_have"),
      options: [
        { answer: t("less_than_1_000"), next: "small_emergency" },
        { answer: t("1_000_1_month_expenses"), next: "one_month_emergency" },
        { answer: t("1_2_months_of_expenses"), next: "partial_emergency" },
      ],
    },
    has_full_emergency: {
      question: t("whats_your_highest_interest_debt_rate"),
      options: [
        { answer: t("20_credit_cards"), next: "high_interest_good_emergency" },
        {
          answer: t("10_19_personal_loans"),
          next: "medium_interest_good_emergency",
        },
        {
          answer: t("under_10_student_loans_mortgage"),
          next: "low_interest_good_emergency",
        },
      ],
    },
  };

  const recommendations = {
    high_interest_no_emergency: {
      priority: t("split_approach_emergency_first_then_debt"),
      explanation:
        t("with_no_emergency_fund_and_high_interest"),
      action_plan: [
        t("save_500_1000_for_mini_emergency_fund"),
        t("pay_minimums_on_all_debts_while_building"),
        t("once_mini_emergency_fund_is_complete_throw"),
        t("consider_debt_consolidation_if_it_lowers"),
      ],
      reasoning:
        t("high_interest_debt_costs_you_20_annually"),
    },
    medium_interest_no_emergency: {
      priority: t("emergency_fund_first"),
      explanation:
        t("build_your_emergency_fund_to_1_000"),
      action_plan: [
        t("build_1_000_emergency_fund_as_fast"),
        t("pay_minimum_payments_on_all_debts_during"),
        t("after_emergency_fund_focus_extra_money_on"),
        t("continue_building_emergency_fund_to_3_months"),
      ],
      reasoning:
        t("medium_interest_debt_10_19_is_costly"),
    },
    low_interest_no_emergency: {
      priority: t("emergency_fund_strongly_prioritized"),
      explanation:
        t("low_interest_debt_can_wait_with_no"),
      action_plan: [
        t("build_full_3_6_month_emergency_fund"),
        t("pay_minimum_payments_on_all_debts"),
        t("consider_if_low_interest_debt_payments_are"),
        t("after_full_emergency_fund_evaluate_investment_vs"),
      ],
      reasoning:
        t("low_interest_debt_under_10_costs_less"),
    },
    high_interest_good_emergency: {
      priority: t("attack_high_interest_debt_aggressively"),
      explanation:
        t("with_a_solid_emergency_fund_and_high"),
      action_plan: [
        t("pay_minimums_on_everything_except_highest"),
        t("throw_all_extra_money_at_highest_interest"),
        t("use_debt_avalanche_method_highest_interest_first"),
        t("dont_add_to_emergency_fund_until_high"),
      ],
      reasoning:
        t("you_have_financial_security_with_your_emergency"),
    },
    medium_interest_good_emergency: {
      priority: t("focus_on_debt_payoff"),
      explanation:
        t("with_good_emergency_savings_focus_on_eliminating"),
      action_plan: [
        t("pay_extra_toward_highest_interest_debt_first"),
        t("consider_debt_consolidation_to_lower_rates"),
        t("dont_add_to_emergency_fund_until_debt"),
        t("evaluate_investment_vs_debt_payoff_for_rates"),
      ],
      reasoning:
        t("medium_interest_debt_guaranteed_return_often"),
    },
    low_interest_good_emergency: {
      priority: t("consider_investing_instead"),
      explanation:
        t("with_low_interest_debt_and_solid_emergency"),
      action_plan: [
        t("compare_debt_interest_rate_to_expected"),
        t("if_debt_rate_under_7_consider_investing"),
        t("max_out_employer_401_k_match_first"),
        t("consider_tax_implications_mortgage_interest"),
      ],
      reasoning:
        t("low_interest_debt_under_10_combined_with"),
    },
  };

  const currentRecommendation = recommendations[currentStep];
  const currentQuestion = decisionTree[currentStep];

  const handleAnswer = (option) => {
    setUserAnswers({ ...userAnswers, [currentStep]: option.answer });
    setCurrentStep(option.next);
  };

  const resetDecisionTree = () => {
    setCurrentStep("start");
    setUserAnswers({});
  };

  return (
    <AmbientHaloLayout>
      {/* HowTo Schema for Debt vs Savings Decision */}
      <StructuredData
        type="howto"
        data={{
          name: t("how_to_decide_whether_to_pay_off"),
          description:
            t("step_by_step_decision_tree_to_determine"),
          totalTime: "PT15M",
          estimatedCost: {
            currency: "USD",
            value: "0",
          },
          steps: [
            {
              name: t("assess_your_emergency_fund_status"),
              text: t("determine_if_you_have_0_partial_or"),
            },
            {
              name: t("identify_your_debt_interest_rates"),
              text: t("list_all_debts_by_interest_rate_high"),
            },
            {
              name: t("apply_the_decision_framework"),
              text: t("use_emergency_fund_status_and_debt_rates"),
            },
            {
              name: t("create_your_action_plan"),
              text: t("implement_specific_steps_based_on_your_situation"),
            },
            {
              name: t("monitor_and_adjust_strategy"),
              text: t("review_your_strategy_as_circumstances_change"),
            },
          ],
        }}
      />

      {/* FAQ Schema */}
      <StructuredData
        type="faq"
        data={[
          {
            question: t("should_i_pay_off_debt_or_save"),
            answer:
              t("it_depends_on_your_emergency_fund_status"),
          },
          {
            question: t("what_if_i_have_credit_card_debt"),
            answer:
              t("build_a_small_emergency_fund_500_1000"),
          },
          {
            question: t("should_i_invest_or_pay_off_student"),
            answer:
              t("if_student_loan_rates_are_under_7"),
          },
          {
            question: t("how_much_should_i_save_in_my"),
            answer:
              t("aim_for_3_6_months_of_essential"),
          },
          {
            question: t("what_counts_as_high_interest_debt"),
            answer:
              t("debt_with_interest_rates_above_15_20"),
          },
          {
            question: t("should_i_stop_401k_contributions_to_pay"),
            answer:
              t("never_stop_contributing_enough_to_get_your"),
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
            {t("should_i_pay_off_debt_or_save_2")}
          </h1>
          <p className="mb-6 text-center text-lg text-gray-700 dark:text-gray-300">
            {t("use_our_interactive_decision_tree_to_find")}
          </p>

          {/* Content Attribution */}
          <div className="mb-8 border-t border-b border-gray-200 py-4 text-center text-sm text-gray-500 dark:border-gray-700 dark:text-gray-400">
            <p className="mb-1">
              {t.rich("last_updated_september_7_2025_reviewed_by", [<strong />, <strong />])}
            </p>
            <p>
              <strong>{t("expert_sources")}</strong>{" "}
              <a
                href="https://www.consumerfinance.gov/about-us/blog/building-emergency-savings/"
                target="_blank"
                rel="noopener noreferrer"
                className="text-blue-600 hover:underline dark:text-blue-400"
              >
                {t("cfpb_emergency_savings_guidelines")}
              </a>
              ,{" "}
              <a
                href="https://www.ramseysolutions.com/debt/debt-snowball-vs-debt-avalanche"
                target="_blank"
                rel="noopener noreferrer"
                className="text-blue-600 hover:underline dark:text-blue-400"
              >
                {t("ramsey_solutions_debt_strategies")}
              </a>
              ,{" "}
              <a
                href="https://www.investopedia.com/articles/personal-finance/040715/when-pay-debt-vs-invest.asp"
                target="_blank"
                rel="noopener noreferrer"
                className="text-blue-600 hover:underline dark:text-blue-400"
              >
                {t("investopedia_debt_vs_investment_analysis")}
              </a>
            </p>
          </div>

          {/* Interactive Decision Tree */}
          <div className="mb-12 rounded-xl border border-gray-200 bg-white/50 p-6 backdrop-blur-sm dark:border-gray-700 dark:bg-slate-900/50">
            <h2 className="text-foreground dark:text-dark-foreground mb-6 text-center text-2xl font-bold">
              {t("interactive_financial_decision_tree")}
            </h2>

            {currentQuestion ? (
              <div className="space-y-6">
                <div className="rounded-lg bg-blue-50 p-4 dark:bg-blue-900/20">
                  <h3 className="mb-4 text-lg font-semibold text-blue-800 dark:text-blue-300">
                    {currentQuestion.question}
                  </h3>
                  <div className="space-y-3">
                    {currentQuestion.options.map((option, index) => (
                      <button
                        key={index}
                        onClick={() => handleAnswer(option)}
                        className="w-full rounded-lg border border-gray-300 bg-white p-3 text-left transition-colors hover:bg-gray-50 dark:border-gray-600 dark:bg-gray-800 dark:hover:bg-gray-700"
                      >
                        {option.answer}
                      </button>
                    ))}
                  </div>
                </div>

                {/* Show path taken */}
                {Object.keys(userAnswers).length > 0 && (
                  <div className="rounded-lg bg-gray-50 p-4 dark:bg-gray-800">
                    <h4 className="mb-2 font-semibold text-gray-700 dark:text-gray-300">
                      {t("your_path")}
                    </h4>
                    <ul className="space-y-1 text-sm text-gray-600 dark:text-gray-400">
                      {Object.entries(userAnswers).map(
                        ([step, answer], index) => (
                          <li key={step}>
                            {index + 1}. {answer}
                          </li>
                        ),
                      )}
                    </ul>
                  </div>
                )}
              </div>
            ) : currentRecommendation ? (
              <div className="space-y-6">
                <div className="rounded-lg bg-green-50 p-6 dark:bg-green-900/20">
                  <h3 className="mb-3 text-2xl font-bold text-green-800 dark:text-green-300">
                    {t.rich("recommendation", [], { priority: currentRecommendation.priority })}
                  </h3>
                  <p className="mb-4 text-gray-700 dark:text-gray-300">
                    {currentRecommendation.explanation}
                  </p>
                  <div className="rounded-lg bg-white p-4 dark:bg-gray-800">
                    <h4 className="mb-3 font-semibold text-gray-800 dark:text-gray-200">
                      {t("your_action_plan")}
                    </h4>
                    <ol className="list-inside list-decimal space-y-2 text-gray-700 dark:text-gray-300">
                      {currentRecommendation.action_plan.map((step, index) => (
                        <li key={index}>{step}</li>
                      ))}
                    </ol>
                  </div>
                  <div className="mt-4 rounded-lg bg-blue-50 p-3 dark:bg-blue-900/20">
                    <p className="text-sm text-blue-800 dark:text-blue-300">
                      <strong>{t("why_this_strategy")}</strong>{" "}
                      {currentRecommendation.reasoning}
                    </p>
                  </div>
                </div>

                <button
                  onClick={resetDecisionTree}
                  className="w-full rounded-lg bg-gray-600 p-3 text-white transition-colors hover:bg-gray-700"
                >
                  {t("start_over_with_different_scenario")}
                </button>
              </div>
            ) : null}
          </div>

          {/* Expert Framework */}
          <div className="mb-12 rounded-xl border border-gray-200 bg-white/50 p-6 backdrop-blur-sm dark:border-gray-700 dark:bg-slate-900/50">
            <h2 className="text-foreground dark:text-dark-foreground mb-6 text-center text-2xl font-bold">
              {t("the_financial_expert_framework")}
            </h2>

            <div className="grid gap-6 md:grid-cols-2">
              <div className="rounded-lg bg-yellow-50 p-4 dark:bg-yellow-900/20">
                <h3 className="mb-3 text-lg font-bold text-yellow-800 dark:text-yellow-300">
                  {t("emergency_fund_priority")}
                </h3>
                <p className="mb-3 text-sm text-gray-700 dark:text-gray-300">
                  {t("financial_experts_agree_some_emergency_savings")}
                </p>
                <ul className="space-y-1 text-sm text-gray-600 dark:text-gray-400">
                  <li>{t("prevents_new_debt_during_emergencies")}</li>
                  <li>{t("provides_psychological_financial_security")}</li>
                  <li>{t("start_with_500_1000_minimum")}</li>
                  <li>{t("build_to_3_6_months_expenses_gradually")}</li>
                </ul>
              </div>

              <div className="rounded-lg bg-red-50 p-4 dark:bg-red-900/20">
                <h3 className="mb-3 text-lg font-bold text-red-800 dark:text-red-300">
                  {t("high_interest_debt_priority")}
                </h3>
                <p className="mb-3 text-sm text-gray-700 dark:text-gray-300">
                  {t("credit_card_debt_averaging_22_apr_in")}
                </p>
                <ul className="space-y-1 text-sm text-gray-600 dark:text-gray-400">
                  <li>{t("guaranteed_return_of_20_by_paying_off")}</li>
                  <li>{t("compounds_monthly_not_annually")}</li>
                  <li>{t("limits_borrowing_capacity_for_opportunities")}</li>
                  <li>{t("creates_stress_affecting_other_decisions")}</li>
                </ul>
              </div>
            </div>
          </div>

          {/* Current 2025 Market Context */}
          <div className="mb-12 rounded-xl border border-purple-200 bg-purple-50/50 p-6 backdrop-blur-sm dark:border-purple-700 dark:bg-purple-900/20">
            <h2 className="mb-6 text-center text-2xl font-bold text-purple-800 dark:text-purple-300">
              {t("2025_financial_context_for_your_decision")}
            </h2>

            <div className="grid gap-4 md:grid-cols-3">
              <div className="rounded-lg bg-white p-4 dark:bg-gray-800">
                <h3 className="mb-2 text-sm font-bold text-gray-800 dark:text-gray-200">
                  {t("high_yield_savings")}
                </h3>
                <div className="mb-1 text-2xl font-bold text-green-600 dark:text-green-400">
                  4.8%
                </div>
                <p className="text-xs text-gray-500">
                  {t("current_top_online_bank_rates")}
                </p>
              </div>

              <div className="rounded-lg bg-white p-4 dark:bg-gray-800">
                <h3 className="mb-2 text-sm font-bold text-gray-800 dark:text-gray-200">
                  {t("credit_card_average")}
                </h3>
                <div className="mb-1 text-2xl font-bold text-red-600 dark:text-red-400">
                  22.1%
                </div>
                <p className="text-xs text-gray-500">
                  {t("national_average_credit_card_apr")}
                </p>
              </div>

              <div className="rounded-lg bg-white p-4 dark:bg-gray-800">
                <h3 className="mb-2 text-sm font-bold text-gray-800 dark:text-gray-200">
                  {t("student_loans")}
                </h3>
                <div className="mb-1 text-2xl font-bold text-yellow-600 dark:text-yellow-400">
                  6.8%
                </div>
                <p className="text-xs text-gray-500">
                  {t("federal_undergrad_rate_2024_25")}
                </p>
              </div>
            </div>

            <p className="mt-4 text-center text-xs text-gray-500 dark:text-gray-400">
              {t.rich("source_federal_reserve_g_19_consumer_credit", [<a
                href="https://www.federalreserve.gov/releases/g19/current/"
                target="_blank"
                rel="noopener noreferrer"
                className="text-blue-600 hover:underline dark:text-blue-400" />, <a
                href="https://studentaid.gov/understand-aid/types/loans/interest-rates"
                target="_blank"
                rel="noopener noreferrer"
                className="text-blue-600 hover:underline dark:text-blue-400" />])}
            </p>
          </div>

          {/* Comparison Blocks */}
          <div className="mt-12 space-y-8">
            <ComparisonBlock
              title={t("debt_payoff_vs_emergency_fund_priority")}
              leftTitle={t("debt_payoff_first")}
              rightTitle={t("emergency_fund_first")}
              comparisons={[
                {
                  category: t("best_for"),
                  left: t("high_interest_debt_20_with_existing_emergency"),
                  right: t("no_emergency_fund_or_unstable_income_situation"),
                },
                {
                  category: t("financial_return"),
                  left: t("guaranteed_return_equal_to_debt_interest_rate"),
                  right: t("low_return_but_prevents_high_interest_debt"),
                },
                {
                  category: t("risk_level"),
                  left: t("higher_risk_vulnerable_to_emergencies_creating"),
                  right: t("lower_risk_protected_from_unexpected_expenses"),
                },
                {
                  category: t("psychological_impact"),
                  left: t("motivating_to_see_debt_balances_decrease_monthly"),
                  right: t("peace_of_mind_from_financial_security_buffer"),
                },
                {
                  category: t("time_horizon"),
                  left: t("faster_wealth_building_once_debt_eliminated"),
                  right: t("slower_initial_progress_but_steadier_foundation"),
                },
              ]}
            />

            <KeyTakeaways
              title={t("debt_vs_savings_decision_key_takeaways")}
              points={[
                t("build_500_1000_emergency_fund_before_attacking"),
                t("after_mini_emergency_fund_aggressively_pay_off"),
                t("low_interest_debt_under_7_can_be"),
                t("never_stop_employer_401_k_match_contributions"),
                t("your_strategy_should_evolve_reassess_as"),
                t("consider_your_income_stability_irregular_income"),
              ]}
            />

            <QuickFacts
              title={t("debt_vs_savings_quick_facts")}
              facts={[
                {
                  label: t("emergency_fund_priority"),
                  value: "$500-1000",
                  description:
                    t("minimum_emergency_fund_before_aggressive_debt"),
                },
                {
                  label: t("high_interest_threshold"),
                  value: "15-20%",
                  description:
                    t("interest_rates_above_this_prioritize_debt_payoff"),
                },
                {
                  label: t("full_emergency_fund"),
                  value: t("3_6_months"),
                  description:
                    t("complete_emergency_fund_covers_3_6_months"),
                },
                {
                  label: t("investment_vs_debt_payoff"),
                  value: t("7_break_even"),
                  description:
                    t("debt_rates_under_7_may_favor_investing"),
                },
              ]}
            />

            <AtAGlance
              title={t("debt_vs_savings_strategy_at_a_glance")}
              items={[
                {
                  category: t("step_1_emergency_mini_fund"),
                  details:
                    t("build_500_1000_emergency_fund_regardless_of"),
                },
                {
                  category: t("step_2_high_interest_debt_attack"),
                  details:
                    t("pay_minimum_on_everything_attack_highest"),
                },
                {
                  category: t("step_3_build_full_emergency_fund"),
                  details:
                    t("once_high_interest_debt_eliminated_build_3"),
                },
                {
                  category: t("step_4_medium_interest_debt_vs_investing"),
                  details:
                    t("evaluate_7_15_debt_payoff_vs_investing"),
                },
                {
                  category: t("step_5_low_interest_debt_strategy"),
                  details:
                    t("pay_minimums_on_sub_7_debt_while"),
                },
              ]}
            />

            <FinancialTips
              title={t("advanced_debt_vs_savings_strategies")}
              level="advanced"
              tips={[
                t("use_the_debt_avalanche_method_highest_interest"),
                t("consider_debt_consolidation_or_balance_transfer"),
                t("automate_your_strategy_set_up_automatic"),
                t("account_for_tax_implications_mortgage_interest"),
                t("build_your_emergency_fund_in_high_yield"),
                t("review_and_adjust_quarterly_as_your_emergency"),
              ]}
            />
          </div>

          {/* Call to Action */}
          <div className="mt-12 rounded-xl bg-gradient-to-r from-blue-500 to-green-500 p-6 text-center text-white">
            <h2 className="mb-4 text-2xl font-bold">
              {t("ready_to_implement_your_strategy")}
            </h2>
            <p className="mb-6">
              {t("use_our_financial_calculators_to_create_specific")}
            </p>
            <div className="space-x-4">
              <LocalizedAnchor
                href="/calculators/compound-calculator"
                className="inline-block rounded-lg bg-white px-6 py-3 font-semibold text-blue-600 transition-colors hover:bg-gray-100"
              >
                {t("emergency_fund_calculator")}
              </LocalizedAnchor>
              <LocalizedAnchor
                href="/calculators/compound-calculator"
                className="inline-block rounded-lg border border-white bg-blue-600 px-6 py-3 font-semibold text-white transition-colors hover:bg-blue-700"
              >
                {t("debt_payoff_calculator")}
              </LocalizedAnchor>
            </div>
          </div>

          <RelatedResources
            className="mt-12"
            title={t("related_guides_and_calculators")}
            resources={getRelatedResourcesForGuide(
              "/guides/should-i-pay-off-debt-or-save-first",
            )}
          />
        </div>
      </div>
    </AmbientHaloLayout>
  );
}
