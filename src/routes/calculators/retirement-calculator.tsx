import { RetirementCalculator } from "@/components/calculators/retirement/retirement-calculator";
import { RetirementCalculatorSEOContent } from "@/components/calculators/retirement/retirement-seo-contents";
import { createFileRoute } from "@tanstack/react-router";
import { seo } from "@/utils/seo";
import { getCanonicalUrl } from "@/utils/canonical";
import { useNavigate } from "@tanstack/react-router";
import { HomeHeader } from "@/components/index/header";
import BreadCrumbsHeader from "@/components/ui/breadcrumbs";
import { AmbientHaloLayout } from "@/layouts/ambient-halo-layout";
import { StructuredData } from "@/components/seo/structured-data";
import { getCalculatorScreenshotData } from "@/utils/responsive-screenshots";
import {
  RelatedResources,
  getRelatedResourcesForCalculator,
} from "@/components/seo/related-resources";
import {
  KeyTakeaways,
  QuickFacts,
  AtAGlance,
  FinancialTips,
  ComparisonBlock,
} from "@/components/seo/content-blocks";
import { useState } from "react";
import { useT } from "@/i18n/react";
import { getT } from "@/i18n/store";

// Age-based retirement scenarios component
function AgeBasedScenarios() {
  const t = useT("calculators_retirement-calculator");
  const [selectedAge, setSelectedAge] = useState("30s");

  const ageScenarios = {
    "20s": {
      title: t("starting_in_your_20s"),
      advantages: [
        t("maximum_time_for_compound_growth_40_years"),
        t("can_take_higher_investment_risks_for_higher"),
        t("lower_savings_rate_needed_due_to_long"),
        t("time_to_recover_from_market_downturns"),
      ],
      challenges: [
        t("lower_starting_salaries_and_competing_priorities"),
        t("student_loans_and_debt_management"),
        t("building_emergency_fund_simultaneously"),
      ],
      actionItems: [
        t("start_with_employer_401_k_match_if"),
        t("open_and_max_out_roth_ira_7"),
        t("aim_for_10_15_savings_rate_including"),
        t("choose_low_cost_index_funds_for_growth"),
      ],
      catchUpInfo: t("no_catch_up_contributions_needed_regular_limits"),
    },
    "30s": {
      title: t("building_in_your_30s"),
      advantages: [
        t("higher_income_to_increase_savings_rate"),
        t("30_years_of_growth_potential_remaining"),
        t("career_stabilization_and_earning_growth"),
        t("still_time_to_recover_from_setbacks"),
      ],
      challenges: [
        t("home_buying_and_family_expenses"),
        t("childcare_costs_and_education_planning"),
        t("balancing_multiple_financial_goals"),
      ],
      actionItems: [
        t("increase_savings_rate_to_15_20_of"),
        t("maximize_both_401_k_and_ira_contributions"),
        t("consider_increasing_risk_tolerance_for_growth"),
        t("review_and_optimize_investment_allocations"),
      ],
      catchUpInfo: t("no_catch_up_contributions_needed_regular_limits"),
    },
    "40s": {
      title: t("accelerating_in_your_40s"),
      advantages: [
        t("peak_earning_years_beginning"),
        t("children_becoming_more_financially_independent"),
        t("clearer_picture_of_retirement_needs"),
        t("20_years_of_growth_time_remaining"),
      ],
      challenges: [
        t("college_expenses_for_children"),
        t("caring_for_aging_parents"),
        t("higher_lifestyle_inflation"),
      ],
      actionItems: [
        t("aim_for_20_25_savings_rate_if"),
        t("focus_on_debt_elimination_before_retirement"),
        t("consider_roth_ira_conversions_during_lower"),
        t("reassess_risk_tolerance_and_time_horizon"),
      ],
      catchUpInfo: t("no_catch_up_contributions_needed_until_age"),
    },
    "50s": {
      title: t("catch_up_phase_50s_and_beyond"),
      advantages: [
        t("catch_up_contribution_eligibility_at_age_50"),
        t("potentially_highest_earning_years"),
        t("children_likely_financially_independent"),
        t("clear_retirement_timeline_emerging"),
      ],
      challenges: [
        t("limited_time_for_market_recovery"),
        t("health_care_planning_becomes_critical"),
        t("potential_for_job_market_discrimination"),
      ],
      actionItems: [
        t("maximize_all_catch_up_contributions_immediately"),
        t("shift_to_more_conservative_investment_allocation"),
        t("create_detailed_retirement_income_plan"),
        t("consider_social_security_timing_strategies"),
      ],
      catchUpInfo:
        t("2025_catch_up_contribution_limits_age_50"),
    },
  };

  return (
    <div className="mb-12">
      <h2 className="text-foreground dark:text-dark-foreground mb-6 text-center text-2xl font-bold">
        {t("age_based_retirement_planning_strategies")}
      </h2>

      <div className="mb-6 flex flex-wrap justify-center gap-2">
        {Object.keys(ageScenarios).map((age) => (
          <button
            key={age}
            onClick={() => setSelectedAge(age)}
            className={`rounded-lg px-4 py-2 font-medium transition-colors ${
              selectedAge === age
                ? "bg-blue-600 text-white"
                : "bg-gray-200 text-gray-700 hover:bg-gray-300 dark:bg-gray-700 dark:text-gray-300 dark:hover:bg-gray-600"
            }`}
          >
            {age === "20s"
              ? t("in_your_20s")
              : age === "30s"
                ? t("in_your_30s")
                : age === "40s"
                  ? t("in_your_40s")
                  : t("50_catch_up")}
          </button>
        ))}
      </div>

      <div className="rounded-xl border border-gray-200 bg-white/50 p-6 backdrop-blur-sm dark:border-gray-700 dark:bg-slate-900/50">
        <h3 className="mb-4 text-xl font-bold text-blue-600 dark:text-blue-400">
          {ageScenarios[selectedAge].title}
        </h3>

        <div className="grid gap-6 lg:grid-cols-2">
          <div>
            <h4 className="mb-3 font-semibold text-green-700 dark:text-green-400">
              {t("advantages")}
            </h4>
            <ul className="mb-4 space-y-2">
              {ageScenarios[selectedAge].advantages.map((advantage, index) => (
                <li
                  key={index}
                  className="text-sm text-gray-700 dark:text-gray-300"
                >
                  • {advantage}
                </li>
              ))}
            </ul>

            <h4 className="mb-3 font-semibold text-red-700 dark:text-red-400">
              {t("challenges")}
            </h4>
            <ul className="space-y-2">
              {ageScenarios[selectedAge].challenges.map((challenge, index) => (
                <li
                  key={index}
                  className="text-sm text-gray-700 dark:text-gray-300"
                >
                  • {challenge}
                </li>
              ))}
            </ul>
          </div>

          <div>
            <h4 className="mb-3 font-semibold text-blue-700 dark:text-blue-400">
              {t("action_items")}
            </h4>
            <ul className="mb-4 space-y-2">
              {ageScenarios[selectedAge].actionItems.map((action, index) => (
                <li
                  key={index}
                  className="text-sm text-gray-700 dark:text-gray-300"
                >
                  • {action}
                </li>
              ))}
            </ul>

            <h4 className="mb-3 font-semibold text-purple-700 dark:text-purple-400">
              {t("catch_up_contributions")}
            </h4>
            <p className="rounded-lg bg-purple-50 p-3 text-sm text-gray-700 dark:bg-purple-900/20 dark:text-gray-300">
              {ageScenarios[selectedAge].catchUpInfo}
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}

function RetirementCalculatorPage() {
  const t = useT("calculators_retirement-calculator");
  const navigate = useNavigate();
  const screenshotData = getCalculatorScreenshotData("retirement-calculator");

  return (
    <AmbientHaloLayout>
      {/* HowTo Schema for Retirement Planning */}
      <StructuredData
        type="howto"
        data={{
          name: t("how_to_plan_for_retirement_and_calculate"),
          description:
            t("comprehensive_guide_to_retirement_planning"),
          totalTime: "PT15M",
          estimatedCost: {
            currency: "USD",
            value: "0",
          },
          image: screenshotData.screenshot,
          steps: [
            {
              name: t("determine_your_current_age_and_retirement_age"),
              text: t("enter_your_current_age_and_target_retirement"),
              url: "https://moneko.io/calculators/retirement-calculator#age-inputs",
            },
            {
              name: t("estimate_your_annual_retirement_income_needs"),
              text: t("calculate_how_much_annual_income_youll_need"),
              url: "https://moneko.io/calculators/retirement-calculator#income-needs",
            },
            {
              name: t("input_your_current_retirement_savings"),
              text: t("enter_your_existing_retirement_savings_from_401k"),
              url: "https://moneko.io/calculators/retirement-calculator#current-savings",
            },
            {
              name: t("set_your_monthly_retirement_contributions"),
              text: t("plan_your_ongoing_monthly_contributions_to"),
              url: "https://moneko.io/calculators/retirement-calculator#monthly-contributions",
            },
            {
              name: t("choose_your_expected_investment_return_rate"),
              text: t("set_a_realistic_annual_return_rate_typically"),
              url: "https://moneko.io/calculators/retirement-calculator#return-rate",
            },
            {
              name: t("factor_in_social_security_benefits"),
              text: t("include_estimated_social_security_benefits_in"),
              url: "https://moneko.io/calculators/retirement-calculator#social-security",
            },
            {
              name: t("plan_your_retirement_withdrawal_strategy"),
              text: t("determine_your_annual_withdrawal_rate_in"),
              url: "https://moneko.io/calculators/retirement-calculator#withdrawal-strategy",
            },
            {
              name: t("review_and_adjust_your_retirement_plan"),
              text: t("analyze_the_results_and_adjust_contributions"),
              url: "https://moneko.io/calculators/retirement-calculator#plan-review",
            },
          ],
        }}
      />

      {/* Software Application Schema */}
      <StructuredData
        type="software"
        data={{
          name: t("retirement_planning_calculator"),
          description:
            t("comprehensive_retirement_calculator_to_plan"),
          url: "https://moneko.io/calculators/retirement-calculator",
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
          {t("retirement_calculator")}
        </h1>
        <p className="mb-6 text-center text-lg text-gray-700 dark:text-gray-300">
          {t("calculate_your_retirement_savings_needs_with_age")}
        </p>

        {/* Content Attribution & Credibility */}
        <div className="mb-8 border-t border-b border-gray-200 py-4 text-center text-sm text-gray-500 dark:border-gray-700 dark:text-gray-400">
          <p className="mb-1">
            {t.rich("last_updated_september_7_2025_reviewed_by", [<strong />, <strong />])}
          </p>
          <p>
            <strong>{t("data_sources")}</strong>{" "}
            <a
              href="https://www.irs.gov/retirement-plans/plan-participant-employee/retirement-topics-contributions"
              target="_blank"
              rel="noopener noreferrer"
              className="text-blue-600 hover:underline dark:text-blue-400"
            >
              {t("irs_retirement_plan_limits")}
            </a>
            ,{" "}
            <a
              href="https://www.ssa.gov/benefits/retirement/planner/"
              target="_blank"
              rel="noopener noreferrer"
              className="text-blue-600 hover:underline dark:text-blue-400"
            >
              {t("social_security_administration")}
            </a>
            ,{" "}
            <a
              href="https://www.dol.gov/agencies/ebsa"
              target="_blank"
              rel="noopener noreferrer"
              className="text-blue-600 hover:underline dark:text-blue-400"
            >
              {t("department_of_labor")}
            </a>
          </p>
        </div>

        <RetirementCalculator />

        <AgeBasedScenarios />

        {/* 2025 IRS Retirement Contribution Limits */}
        <div className="mb-12 rounded-xl border border-blue-200 bg-blue-50/50 p-6 backdrop-blur-sm dark:border-blue-700 dark:bg-blue-900/20">
          <h2 className="mb-6 text-center text-2xl font-bold text-blue-800 dark:text-blue-300">
            {t("2025_irs_retirement_contribution_limits")}
          </h2>
          <div className="grid gap-6 md:grid-cols-2">
            <div className="rounded-lg bg-white p-4 dark:bg-gray-800">
              <h3 className="mb-3 text-lg font-bold text-blue-700 dark:text-blue-400">
                {t("standard_contributions")}
              </h3>
              <div className="space-y-2 text-sm">
                <div className="flex justify-between">
                  <span>{t("401_k_403_b_457_b")}</span>
                  <span className="font-semibold">$23,500</span>
                </div>
                <div className="flex justify-between">
                  <span>{t("traditional_roth_ira")}</span>
                  <span className="font-semibold">$7,000</span>
                </div>
                <div className="flex justify-between">
                  <span>{t("simple_ira")}</span>
                  <span className="font-semibold">$16,000</span>
                </div>
              </div>
            </div>
            <div className="rounded-lg bg-white p-4 dark:bg-gray-800">
              <h3 className="mb-3 text-lg font-bold text-purple-700 dark:text-purple-400">
                {t("catch_up_age_50")}
              </h3>
              <div className="space-y-2 text-sm">
                <div className="flex justify-between">
                  <span>{t("401_k_additional")}</span>
                  <span className="font-semibold">+$7,500</span>
                </div>
                <div className="flex justify-between">
                  <span>{t("ira_additional")}</span>
                  <span className="font-semibold">+$1,000</span>
                </div>
                <div className="flex justify-between">
                  <span>{t("simple_ira_additional")}</span>
                  <span className="font-semibold">+$3,500</span>
                </div>
              </div>
            </div>
          </div>
          <p className="mt-4 text-center text-xs text-gray-600 dark:text-gray-400">
            {t.rich("source_irs_publication_560_retirement_plans_for", [<a
              href="https://www.irs.gov/retirement-plans/plan-participant-employee/retirement-topics-contributions"
              target="_blank"
              rel="noopener noreferrer"
              className="text-blue-600 hover:underline dark:text-blue-400" />])}
          </p>
        </div>

        {/* AI-Optimized Content Blocks */}
        <div className="mt-12 space-y-8">
          <KeyTakeaways
            title={t("retirement_planning_key_takeaways")}
            points={[
              t("start_saving_as_early_as_possible_a"),
              t("maximize_employer_401_k_matching_first_its"),
              t("use_catch_up_contributions_at_age_50"),
              t("the_4_withdrawal_rule_requires_25x_your"),
              t("diversify_across_traditional_and_roth_accounts"),
              t("plan_for_healthcare_costs_averaging_300_000"),
            ]}
          />

          <ComparisonBlock
            title={t("traditional_vs_roth_retirement_accounts")}
            leftTitle={t("traditional_401_k_ira")}
            rightTitle={t("roth_401_k_ira")}
            comparisons={[
              {
                category: t("tax_treatment"),
                left: t("tax_deduction_now_taxed_in_retirement"),
                right: t("no_deduction_now_tax_free_in_retirement"),
              },
              {
                category: t("best_for"),
                left: t("higher_tax_bracket_now_than_in_retirement"),
                right: t("lower_tax_bracket_now_or_young_savers"),
              },
              {
                category: t("required_distributions"),
                left: t("must_start_at_age_73"),
                right: t("no_rmds_for_roth_ira_401k_has"),
              },
              {
                category: t("income_limits"),
                left: t("401_k_none_ira_phases_out_at"),
                right: t("401_k_none_ira_phases_out_138k"),
              },
              {
                category: t("strategy"),
                left: t("reduce_current_tax_bill_defer_taxes"),
                right:
                  t("lock_in_current_tax_rate_hedge_against"),
              },
            ]}
          />

          <QuickFacts
            title={t("retirement_planning_quick_facts_2025")}
            facts={[
              {
                label: t("full_retirement_age"),
                value: t("67_born_1960"),
                description:
                  t("age_for_full_social_security_benefits_check"),
              },
              {
                label: t("social_security_max_benefit"),
                value: t("3_822_month"),
                description:
                  t("maximum_monthly_benefit_at_full_retirement_age"),
              },
              {
                label: t("medicare_eligibility"),
                value: t("age_65"),
                description:
                  t("sign_up_during_initial_enrollment_period_to"),
              },
              {
                label: t("life_expectancy_planning"),
                value: t("85_90_years"),
                description:
                  t("plan_for_20_25_years_in_retirement"),
              },
            ]}
          />

          <AtAGlance
            title={t("retirement_planning_at_a_glance")}
            items={[
              {
                category: t("savings_priority_order"),
                details:
                  t("emergency_fund_employer_match_high_interest_debt"),
              },
              {
                category: t("asset_allocation_by_age"),
                details:
                  t("stock_allocation_by_decade"),
              },
              {
                category: t("social_security_strategy"),
                details:
                  t("can_claim_at_62_reduced_full_benefits"),
              },
              {
                category: t("healthcare_costs"),
                details:
                  t("plan_300k_per_couple_lifetime_consider_hsa"),
              },
              {
                category: t("withdrawal_strategy"),
                details:
                  t("4_rule_as_starting_point_adjust_for"),
              },
            ]}
          />

          <FinancialTips
            title={t("advanced_retirement_strategies")}
            level="advanced"
            tips={[
              t("use_the_mega_backdoor_roth_if_your"),
              t("consider_roth_ira_conversions_during_market"),
              t("implement_tax_location_strategies_hold_tax"),
              t("plan_social_security_claiming_strategy_with"),
              t("use_hsa_as_stealth_retirement_account_triple"),
              t("create_a_retirement_income_bucket_strategy_short"),
            ]}
          />
        </div>

        {/* Real-Time Market Data Sources */}
        <div className="mt-12 rounded-xl border border-gray-200 bg-gray-50/50 p-6 backdrop-blur-sm dark:border-gray-700 dark:bg-gray-800/50">
          <h2 className="text-foreground dark:text-dark-foreground mb-6 text-center text-2xl font-bold">
            {t("current_market_data_research_sources")}
          </h2>
          <p className="mb-6 text-center text-gray-600 dark:text-gray-400">
            {t("access_current_market_data_and_retirement")}
          </p>

          <div className="grid gap-6 md:grid-cols-2">
            <div className="space-y-4">
              <h3 className="text-lg font-bold text-blue-700 dark:text-blue-400">
                {t("government_sources")}
              </h3>
              <ul className="space-y-2 text-sm">
                <li>
                  <a
                    href="https://www.ssa.gov/OACT/TR/TRassum.html"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-blue-600 hover:underline dark:text-blue-400"
                  >
                    {t("social_security_trustees_report_economic")}
                  </a>
                </li>
                <li>
                  <a
                    href="https://www.bls.gov/cpi/"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-blue-600 hover:underline dark:text-blue-400"
                  >
                    {t("bureau_of_labor_statistics_current_inflation")}
                  </a>
                </li>
                <li>
                  <a
                    href="https://home.treasury.gov/resource-center/data-chart-center/interest-rates/TextView?type=daily_treasury_yield_curve"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-blue-600 hover:underline dark:text-blue-400"
                  >
                    {t("u_s_treasury_daily_yield_curve_rates")}
                  </a>
                </li>
                <li>
                  <a
                    href="https://www.federalreserve.gov/monetarypolicy/fomc.htm"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-blue-600 hover:underline dark:text-blue-400"
                  >
                    {t("federal_reserve_current_interest_rates")}
                  </a>
                </li>
              </ul>
            </div>

            <div className="space-y-4">
              <h3 className="text-lg font-bold text-blue-700 dark:text-blue-400">
                {t("investment_research")}
              </h3>
              <ul className="space-y-2 text-sm">
                <li>
                  <a
                    href="https://www.morningstar.com/markets"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-blue-600 hover:underline dark:text-blue-400"
                  >
                    {t("morningstar_market_data_fund_analysis")}
                  </a>
                </li>
                <li>
                  <a
                    href="https://finance.yahoo.com/quote/%5EGSPC/history/"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-blue-600 hover:underline dark:text-blue-400"
                  >
                    {t("s_p_500_historical_performance_data")}
                  </a>
                </li>
                <li>
                  <a
                    href="https://personal.vanguard.com/us/insights/saving-investing/model-portfolio-allocations"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-blue-600 hover:underline dark:text-blue-400"
                  >
                    {t("vanguard_model_portfolio_allocations")}
                  </a>
                </li>
                <li>
                  <a
                    href="https://www.fidelity.com/about-fidelity/individual-investing/fidelity-retirement-score-plus"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-blue-600 hover:underline dark:text-blue-400"
                  >
                    {t("fidelity_retirement_planning_research")}
                  </a>
                </li>
              </ul>
            </div>
          </div>

          <p className="mt-6 text-center text-xs text-gray-500 dark:text-gray-400">
            {t("these_sources_provide_current_authoritative_data")}
          </p>
        </div>

        {/* Comprehensive Voice Search Optimized FAQ Schema */}
        <StructuredData
          type="faq"
          data={[
            // Age-Based Retirement Questions
            {
              question: t("how_much_should_i_save_for_retirement"),
              answer:
                t("in_your_20s_aim_to_save_10"),
            },
            {
              question:
                t("is_it_too_late_to_start_saving"),
              answer:
                t("its_never_too_late_to_start_saving"),
            },
            {
              question:
                t("what_are_catch_up_contributions_and_when"),
              answer:
                t("catch_up_contributions_allow_people_age_50"),
            },

            // 4% Rule and Withdrawal Strategy
            {
              question: t("whats_the_4_rule_and_is_it"),
              answer:
                t("the_4_rule_suggests_withdrawing_4_of"),
            },
            {
              question: t("how_much_money_do_i_need_to"),
              answer:
                t("a_common_rule_is_25_times_your"),
            },

            // Traditional vs Roth Questions
            {
              question: t("should_i_choose_traditional_or_roth_401"),
              answer:
                t("choose_traditional_if_youre_in_a_higher"),
            },
            {
              question: t("can_i_contribute_to_both_traditional_and"),
              answer:
                t("yes_but_your_total_contributions_across_all"),
            },

            // Social Security Questions
            {
              question:
                t("when_should_i_start_claiming_social_security"),
              answer:
                t("full_retirement_age_is_67_for_people"),
            },
            {
              question: t("how_much_will_social_security_replace_of"),
              answer:
                t("social_security_replaces_about_40_of_pre"),
            },

            // Healthcare and Advanced Planning
            {
              question:
                t("how_much_should_i_budget_for_healthcare"),
              answer:
                t("fidelity_estimates_the_average_couple_will_spend"),
            },
            {
              question: t("what_happens_to_my_401_k_when"),
              answer:
                t("you_have_several_options_leave_money_in"),
            },

            // Investment Strategy Questions
            {
              question: t("how_should_i_invest_my_retirement_savings"),
              answer:
                t("a_common_rule_is_100_minus_your"),
            },
            {
              question: t("should_i_pay_off_my_mortgage_before"),
              answer:
                t("this_depends_on_your_mortgage_rate_other"),
            },
          ]}
        />

        {/* Speakable Schema for Voice Assistants */}
        <StructuredData
          type="speakable"
          data={{
            "@type": "SpeakableSpecification",
            cssSelector: [
              ".key-takeaways",
              ".quick-facts",
              ".comparison-block",
              ".age-scenarios",
            ],
            xpath: [
              "//div[contains(@class, 'key-takeaways')]",
              "//div[contains(@class, 'quick-facts')]",
              "//div[contains(@class, 'comparison-block')]",
              "//div[contains(@class, 'age-scenarios')]",
            ],
          }}
        />

        <RetirementCalculatorSEOContent />

        <RelatedResources
          className="mt-12"
          title={t("related_guides_and_calculators")}
          resources={getRelatedResourcesForCalculator(
            "/calculators/retirement-calculator",
          )}
        />
      </div>
    </AmbientHaloLayout>
  );
}

export const Route = createFileRoute("/calculators/retirement-calculator")({
  component: RetirementCalculatorPage,
  head: ({ match }) => {
  const t = getT(match.context.locale, "calculators_retirement-calculator");
    // Use the canonical helper to ensure consistent URLs
    const routePath = "/calculators/retirement-calculator";
    const pageUrl = getCanonicalUrl(routePath);
    const meta = seo({
      title: t("retirement_calculator_401k_ira_planner_moneko"),
      description:
        t("calculate_retirement_savings_needs_401k"),
      keywords:
        t("retirement_calculator_401k_calculator_ira"),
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
