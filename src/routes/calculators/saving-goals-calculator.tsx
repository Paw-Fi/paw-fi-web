import { SavingGoalsCalculator } from "@/components/calculators/saving-goals/saving-goals-calculator";
import { SavingGoalsSEOContent } from "@/components/calculators/saving-goals/saving-goals-seo-contents";
import { createFileRoute } from "@tanstack/react-router";
import { HomeHeader } from "@/components/index/header";
import BreadCrumbsHeader from "@/components/ui/breadcrumbs";
import { AmbientHaloLayout } from "@/layouts/ambient-halo-layout";
import { seo } from "@/utils/seo";
import { getCanonicalUrl } from "@/utils/canonical";
import { StructuredData } from "@/components/seo/structured-data";
import {
  KeyTakeaways,
  QuickFacts,
  AtAGlance,
  FinancialTips,
} from "@/components/seo/content-blocks";
import { getCalculatorScreenshotData } from "@/utils/responsive-screenshots";
import {
  HighYieldSavingsRates,
  EconomicIndicatorsTable,
} from "@/components/seo/financial-data-tables";
import {
  RelatedResources,
  getRelatedResourcesForCalculator,
} from "@/components/seo/related-resources";
import { useT } from "@/i18n/react";
import { getT } from "@/i18n/store";

export const Route = createFileRoute("/calculators/saving-goals-calculator")({
  component: SavingGoalsCalculatorPage,
  head: ({ match }) => {
  const t = getT(match.context.locale, "calculators_saving-goals-calculator");
    // Use the canonical helper to ensure consistent URLs
    const routePath = "/calculators/saving-goals-calculator";
    const pageUrl = getCanonicalUrl(routePath);
    const meta = seo({
      title: t("savings_goal_calculator_monthly_planner_moneko"),
      description:
        t("calculate_monthly_savings_needed_for_financial"),
      keywords:
        t("savings_goal_calculator_savings_planner_monthly"),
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

function SavingGoalsCalculatorPage() {
  const t = useT("calculators_saving-goals-calculator");
  const screenshotData = getCalculatorScreenshotData("saving-goals-calculator");

  return (
    <AmbientHaloLayout>
      {/* HowTo Schema for Savings Goal Planning */}
      <StructuredData
        type="howto"
        data={{
          name: t("how_to_calculate_savings_goals_and_create"),
          description:
            t("step_by_step_guide_to_set_realistic"),
          totalTime: "PT6M",
          estimatedCost: {
            currency: "USD",
            value: "0",
          },
          image: screenshotData.screenshot,
          steps: [
            {
              name: t("define_your_specific_financial_goal"),
              text: t("clearly_identify_what_youre_saving_for_emergency"),
              url: "https://moneko.io/calculators/saving-goals-calculator#define-goal",
            },
            {
              name: t("set_a_realistic_target_amount"),
              text: t("research_the_actual_cost_of_your_goal"),
              url: "https://moneko.io/calculators/saving-goals-calculator#target-amount",
            },
            {
              name: t("choose_your_timeline"),
              text: t("decide_when_you_want_to_achieve_your"),
              url: "https://moneko.io/calculators/saving-goals-calculator#timeline",
            },
            {
              name: t("account_for_your_starting_balance"),
              text: t("enter_how_much_you_already_have_saved"),
              url: "https://moneko.io/calculators/saving-goals-calculator#starting-balance",
            },
            {
              name: t("factor_in_interest_earnings"),
              text: t("include_expected_interest_rate_from_your_savings"),
              url: "https://moneko.io/calculators/saving-goals-calculator#interest-rate",
            },
            {
              name: t("calculate_required_monthly_savings"),
              text: t("use_the_calculator_to_determine_exactly_how"),
              url: "https://moneko.io/calculators/saving-goals-calculator#calculate",
            },
            {
              name: t("set_up_automatic_savings"),
              text: t("arrange_automatic_transfers_from_checking_to"),
              url: "https://moneko.io/calculators/saving-goals-calculator#automate",
            },
            {
              name: t("monitor_and_adjust_your_progress"),
              text: t("review_your_progress_monthly_and_adjust_your"),
              url: "https://moneko.io/calculators/saving-goals-calculator#monitor",
            },
          ],
        }}
      />

      {/* Software Application Schema */}
      <StructuredData
        type="software"
        data={{
          name: t("savings_goal_calculator"),
          description:
            t("comprehensive_savings_planning_tool_to_calculate"),
          url: "https://moneko.io/calculators/saving-goals-calculator",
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
          {t("savings_goal_calculator")}
        </h1>
        <p className="mb-6 text-center text-lg text-gray-700 dark:text-gray-300">
          {t("calculate_how_much_to_save_monthly_to")}
        </p>
        <SavingGoalsCalculator />

        {/* AI-Optimized Content Blocks */}
        <div className="mt-12 space-y-8">
          <KeyTakeaways
            title={t("savings_goal_key_takeaways")}
            points={[
              t("automate_your_savings_to_ensure_consistency_and"),
              t("emergency_funds_should_cover_3_6_months"),
              t("high_yield_savings_accounts_can_significantly"),
              t("break_large_goals_into_smaller_milestones_to"),
              t("review_and_adjust_your_savings_rate_when"),
              t("consider_separate_savings_accounts_for_different"),
            ]}
          />

          <QuickFacts
            title={t("savings_planning_quick_facts")}
            facts={[
              {
                label: t("recommended_emergency_fund"),
                value: t("3_6_months_expenses"),
                description:
                  t("higher_end_for_irregular_income_or_single"),
              },
              {
                label: t("high_yield_savings_rate"),
                value: t("4_5_5_5_apy"),
                description: t("current_rates_at_top_online_banks_for"),
              },
              {
                label: t("recommended_savings_rate"),
                value: t("20_of_income"),
                description:
                  t("total_savings_rate_including_retirement"),
              },
              {
                label: t("compound_interest_impact"),
                value: t("10_30_boost"),
                description:
                  t("how_much_interest_earnings_can_reduce_required"),
              },
            ]}
          />

          <AtAGlance
            title={t("savings_goal_planning_at_a_glance")}
            items={[
              {
                category: t("priority_order"),
                details:
                  t("emergency_fund_first_then_employer_401_k"),
              },
              {
                category: t("account_types"),
                details:
                  t("high_yield_savings_for_short_term_goals"),
              },
              {
                category: t("timeline_guidelines"),
                details:
                  t("emergency_fund_6_12_months_vacation_6"),
              },
              {
                category: t("automation_strategy"),
                details:
                  t("set_up_automatic_transfers_on_payday_start"),
              },
              {
                category: t("progress_tracking"),
                details:
                  t("review_monthly_celebrate_milestones_adjust_for"),
              },
            ]}
          />

          <FinancialTips
            title={t("effective_savings_strategies")}
            level="beginner"
            tips={[
              t("pay_yourself_first_by_automating_savings"),
              t("use_the_1_rule_increase_savings_rate"),
              t("open_separate_savings_accounts_for_each_major"),
              t("take_advantage_of_high_yield_savings_accounts"),
              t("consider_the_50_30_20_budget_rule"),
              t("review_and_recalculate_your_goals_quarterly_to"),
            ]}
          />
        </div>

        {/* Current Market Data Tables */}
        <div className="mt-12 space-y-8">
          <h2 className="text-foreground dark:text-dark-foreground mb-6 text-center text-2xl font-bold">
            {t("current_savings_rates_september_2025")}
          </h2>

          <HighYieldSavingsRates />
          <EconomicIndicatorsTable />
        </div>

        {/* FAQ Schema for Savings Goal Calculator */}
        <StructuredData
          type="faq"
          data={[
            {
              question: t("how_much_should_i_save_in_my"),
              answer:
                t("financial_experts_recommend_saving_3_6_months"),
            },
            {
              question: t("whats_the_best_account_type_for_my"),
              answer:
                t("for_goals_within_2_years_use_high"),
            },
            {
              question: t("should_i_save_for_multiple_goals_simultaneously"),
              answer:
                t("focus_on_your_emergency_fund_first_then"),
            },
            {
              question: t("how_do_i_stay_motivated_to_save"),
              answer:
                t("break_large_goals_into_smaller_milestones"),
            },
            {
              question: t("what_if_i_cant_save_the_calculated"),
              answer:
                t("start_with_what_you_can_afford_even"),
            },
            {
              question:
                t("how_often_should_i_review_and_adjust"),
              answer:
                t("review_your_savings_goals_quarterly_or_when"),
            },
          ]}
        />

        <SavingGoalsSEOContent />

        <RelatedResources
          className="mt-12"
          title={t("related_guides_and_calculators")}
          resources={getRelatedResourcesForCalculator(
            "/calculators/saving-goals-calculator",
          )}
        />
      </div>
    </AmbientHaloLayout>
  );
}
