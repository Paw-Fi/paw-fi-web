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

export const Route = createFileRoute("/guides/401k-vs-ira-complete-comparison")(
  {
    // Enable Static Site Generation for this content-heavy guide page
    ssr: "static",
    component: Comparison401kVsIRA,
    head: ({ match }) => {
  const t = getT(match.context.locale, "guides_401k-vs-ira-complete-comparison");
      const pageUrl = getCanonicalUrl(
        "/guides/401k-vs-ira-complete-comparison",
      );
      const title = t("401_k_vs_ira_complete_2025_comparison");
      const description =
        t("comprehensive_comparison_of_401_k_vs_ira");
      const keywords =
        t("401k_vs_ira_retirement_account_comparison_401k");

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

function Comparison401kVsIRA() {
  const t = useT("guides_401k-vs-ira-complete-comparison");
  const [selectedScenario, setSelectedScenario] =
    useState("young-professional");

  const scenarios = {
    "young-professional": {
      title: t("young_professional_22_35"),
      recommendation: t("prioritize_401_k_for_employer_match_then"),
      strategy: [
        t("contribute_enough_to_401_k_to_get"),
        t("max_out_roth_ira_7_000_annually"),
        t("return_to_401_k_with_additional_contributions"),
        t("consider_roth_401_k_if_available_and"),
      ],
      reasoning:
        t("long_time_horizon_favors_tax_free_growth"),
    },
    "mid-career": {
      title: t("mid_career_professional_36_49"),
      recommendation:
        t("balance_traditional_401_k_with_roth_ira"),
      strategy: [
        t("maximize_employer_401_k_match_first"),
        t("if_in_22_tax_bracket_prioritize_traditional"),
        t("contribute_to_roth_ira_if_income_allows"),
        t("consider_backdoor_roth_ira_if_income_exceeds"),
        t("aim_to_max_both_accounts_if_financially"),
      ],
      reasoning:
        t("peak_earning_years_benefit_from_traditional_401"),
    },
    "pre-retirement": {
      title: t("pre_retirement_50"),
      recommendation:
        t("maximize_catch_up_contributions_and_focus_on"),
      strategy: [
        t("max_401_k_including_catch_up_31"),
        t("max_ira_including_catch_up_8_000"),
        t("prioritize_traditional_accounts_if_expecting"),
        t("consider_roth_conversions_during_lower_income"),
        t("focus_on_portfolio_allocation_and_withdrawal"),
      ],
      reasoning:
        t("catch_up_contributions_provide_maximum_tax"),
    },
  };

  return (
    <AmbientHaloLayout>
      {/* Comprehensive Schema Markup */}
      <StructuredData
        type="article"
        data={{
          headline: t("401_k_vs_ira_complete_2025_comparison_2"),
          description:
            t("comprehensive_analysis_comparing_401_k_and_ira"),
          author: {
            "@type": "Person",
            name: t("yifan_lim"),
            jobTitle: t("cto_financial_systems_expert"),
            url: "https://moneko.io/about#team",
          },
          publisher: {
            "@type": "Organization",
            name: "Moneko",
            logo: "https://moneko.io/icon.svg",
          },
          mainEntityOfPage: getCanonicalUrl(
            "/guides/401k-vs-ira-complete-comparison",
          ),
          wordCount: 2800,
          timeRequired: "PT12M",
          educationalLevel: t("intermediate"),
          isAccessibleForFree: true,
          speakable: {
            "@type": "SpeakableSpecification",
            cssSelector: [
              ".key-takeaways",
              ".comparison-summary",
              ".recommendation-section",
            ],
          },
        }}
      />

      {/* FAQ Schema */}
      <StructuredData
        type="faq"
        data={[
          {
            question: t("whats_the_main_difference_between_a_401"),
            answer:
              t("a_401_k_is_an_employer_sponsored"),
          },
          {
            question: t("should_i_contribute_to_401_k_or"),
            answer:
              t("always_contribute_enough_to_your_401_k"),
          },
          {
            question: t("can_i_have_both_a_401_k"),
            answer:
              t("yes_you_can_contribute_to_both_a"),
          },
          {
            question:
              t("what_are_the_2025_contribution_limits_for"),
            answer:
              t("for_2025_401_k_limit_is_23"),
          },
          {
            question:
              t("should_i_choose_traditional_or_roth_for"),
            answer:
              t("choose_traditional_if_youre_in_a_high"),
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
            {t("401_k_vs_ira_complete_2025_comparison_2")}
          </h1>
          <p className="mb-6 text-center text-lg text-gray-700 dark:text-gray-300">
            {t("understand_the_key_differences_contribution")}
          </p>

          {/* Content Attribution */}
          <div className="mb-8 border-t border-b border-gray-200 py-4 text-center text-sm text-gray-500 dark:border-gray-700 dark:text-gray-400">
            <p className="mb-1">
              {t.rich("last_updated_january_7_2025_reviewed_by", [<strong />, <strong />])}
            </p>
            <p>
              <strong>{t("data_sources")}</strong>{" "}
              <a
                href="https://www.irs.gov/retirement-plans/plan-participant-employee/retirement-topics-contributions"
                target="_blank"
                rel="noopener noreferrer"
                className="text-blue-600 hover:underline dark:text-blue-400"
              >
                {t("irs_publication_560")}
              </a>
              ,{" "}
              <a
                href="https://www.investopedia.com/retirement/401k-vs-ira/"
                target="_blank"
                rel="noopener noreferrer"
                className="text-blue-600 hover:underline dark:text-blue-400"
              >
                {t("investopedia_retirement_analysis")}
              </a>
              ,{" "}
              <a
                href="https://www.fidelity.com/retirement-planning/learn-about-iras/ira-vs-401k"
                target="_blank"
                rel="noopener noreferrer"
                className="text-blue-600 hover:underline dark:text-blue-400"
              >
                {t("fidelity_retirement_research")}
              </a>
            </p>
          </div>

          {/* 2025 Contribution Limits Quick Reference */}
          <div className="mb-12 rounded-xl border border-blue-200 bg-blue-50/50 p-6 backdrop-blur-sm dark:border-blue-700 dark:bg-blue-900/20">
            <h2 className="mb-6 text-center text-2xl font-bold text-blue-800 dark:text-blue-300">
              {t("2025_retirement_account_limits")}
            </h2>

            <div className="grid gap-6 md:grid-cols-2">
              <div className="rounded-lg bg-white p-4 dark:bg-gray-800">
                <h3 className="mb-3 text-lg font-bold text-gray-800 dark:text-gray-200">
                  {t("401_k_contributions")}
                </h3>
                <div className="space-y-2 text-sm">
                  <div className="flex justify-between">
                    <span>{t("standard_limit")}</span>
                    <span className="font-semibold text-green-600 dark:text-green-400">
                      $23,500
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span>{t("age_50_catch_up")}</span>
                    <span className="font-semibold text-green-600 dark:text-green-400">
                      +$7,500
                    </span>
                  </div>
                  <div className="flex justify-between border-t pt-2">
                    <span>
                      <strong>{t("total_50")}</strong>
                    </span>
                    <span className="font-bold text-green-600 dark:text-green-400">
                      $31,000
                    </span>
                  </div>
                </div>
              </div>

              <div className="rounded-lg bg-white p-4 dark:bg-gray-800">
                <h3 className="mb-3 text-lg font-bold text-gray-800 dark:text-gray-200">
                  {t("ira_contributions")}
                </h3>
                <div className="space-y-2 text-sm">
                  <div className="flex justify-between">
                    <span>{t("standard_limit")}</span>
                    <span className="font-semibold text-purple-600 dark:text-purple-400">
                      $7,000
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span>{t("age_50_catch_up")}</span>
                    <span className="font-semibold text-purple-600 dark:text-purple-400">
                      +$1,000
                    </span>
                  </div>
                  <div className="flex justify-between border-t pt-2">
                    <span>
                      <strong>{t("total_50")}</strong>
                    </span>
                    <span className="font-bold text-purple-600 dark:text-purple-400">
                      $8,000
                    </span>
                  </div>
                </div>
              </div>
            </div>

            <p className="mt-4 text-center text-xs text-gray-500 dark:text-gray-400">
              {t.rich("source_irs_2025_contribution_limit_updates", [<a
                href="https://www.irs.gov/newsroom/401k-limit-increases-to-23500-for-2024-ira-limit-remains-7000"
                target="_blank"
                rel="noopener noreferrer"
                className="text-blue-600 hover:underline dark:text-blue-400" />])}
            </p>
          </div>

          {/* Interactive Scenario Selector */}
          <div className="mb-12 rounded-xl border border-gray-200 bg-white/50 p-6 backdrop-blur-sm dark:border-gray-700 dark:bg-slate-900/50">
            <h2 className="text-foreground dark:text-dark-foreground mb-6 text-center text-2xl font-bold">
              {t("strategic_recommendations_by_life_stage")}
            </h2>

            <div className="mb-6 flex flex-wrap justify-center gap-2">
              {Object.entries(scenarios).map(([key, scenario]) => (
                <button
                  key={key}
                  onClick={() => setSelectedScenario(key)}
                  className={`rounded-lg px-4 py-2 transition-colors ${
                    selectedScenario === key
                      ? "bg-primary text-primary-foreground"
                      : "bg-gray-200 text-gray-700 hover:bg-gray-300 dark:bg-gray-700 dark:text-gray-300 dark:hover:bg-gray-600"
                  }`}
                >
                  {scenario.title}
                </button>
              ))}
            </div>

            <div className="rounded-lg bg-gradient-to-r from-blue-50 to-purple-50 p-6 dark:from-blue-900/20 dark:to-purple-900/20">
              <h3 className="mb-3 text-xl font-bold text-gray-800 dark:text-gray-200">
                {scenarios[selectedScenario].title}:{" "}
                {scenarios[selectedScenario].recommendation}
              </h3>

              <div className="mb-4">
                <h4 className="mb-2 font-semibold text-gray-700 dark:text-gray-300">
                  {t("strategic_action_plan")}
                </h4>
                <ol className="list-inside list-decimal space-y-2 text-gray-700 dark:text-gray-300">
                  {scenarios[selectedScenario].strategy.map((step, index) => (
                    <li key={index} className="leading-relaxed">
                      {step}
                    </li>
                  ))}
                </ol>
              </div>

              <div className="rounded-lg bg-white p-3 dark:bg-gray-800">
                <p className="text-sm text-blue-800 dark:text-blue-300">
                  <strong>{t("why_this_strategy")}</strong>{" "}
                  {scenarios[selectedScenario].reasoning}
                </p>
              </div>
            </div>
          </div>

          {/* Comprehensive Comparison Tables */}
          <div className="mb-12 space-y-8">
            <ComparisonBlock
              title={t("401_k_vs_ira_complete_feature_comparison")}
              leftTitle="401(k)"
              rightTitle={t("ira_traditional_roth")}
              comparisons={[
                {
                  category: t("2025_contribution_limits"),
                  left: t("23_500_annually_31_000_if_50"),
                  right: t("7_000_annually_8_000_if_50"),
                },
                {
                  category: t("employer_benefits"),
                  left: t("employer_matching_typically_3_6_of_salary"),
                  right: t("no_employer_contributions_available"),
                },
                {
                  category: t("investment_options"),
                  left: t("limited_to_employer_selected_funds_typically_10"),
                  right: t("unlimited_stocks_bonds_etfs_mutual_funds_reits"),
                },
                {
                  category: t("fees_expenses"),
                  left: t("administrative_fees_fund_expense_ratios_often_0"),
                  right: t("account_fees_fund_expenses_can_be_0"),
                },
                {
                  category: t("income_restrictions"),
                  left: t("no_income_limits_for_participation"),
                  right:
                    t("traditional_none_roth_phases_out_138k_153k"),
                },
                {
                  category: t("early_withdrawal"),
                  left: t("10_penalty_taxes_before_59½_some_hardship"),
                  right:
                    t("traditional_10_penalty_taxes_roth_contributions"),
                },
                {
                  category: t("required_distributions"),
                  left: t("rmds_start_at_age_73"),
                  right:
                    t("traditional_rmds_at_73_roth_no_rmds"),
                },
                {
                  category: t("job_changes"),
                  left: t("can_roll_over_to_new_employer_or"),
                  right: t("remains_with_you_regardless_of_job_changes"),
                },
              ]}
            />

            <ComparisonBlock
              title={t("traditional_vs_roth_tax_treatment_comparison")}
              leftTitle={t("traditional_401k_ira")}
              rightTitle={t("roth_401k_ira")}
              comparisons={[
                {
                  category: t("tax_deduction"),
                  left: t("immediate_tax_deduction_on_contributions"),
                  right: t("no_immediate_tax_deduction"),
                },
                {
                  category: t("tax_on_growth"),
                  left: t("tax_deferred_growth_until_withdrawal"),
                  right: t("tax_free_growth_forever"),
                },
                {
                  category: t("withdrawal_taxation"),
                  left: t("all_withdrawals_taxed_as_ordinary_income"),
                  right: t("qualified_withdrawals_completely_tax_free"),
                },
                {
                  category: t("required_distributions"),
                  left: t("must_take_rmds_starting_at_age_73"),
                  right: t("no_rmds_during_your_lifetime"),
                },
                {
                  category: t("best_for"),
                  left: t("high_earners_expecting_lower_retirement_tax"),
                  right:
                    t("younger_savers_or_those_expecting_higher_future"),
                },
                {
                  category: t("estate_planning"),
                  left: t("heirs_pay_income_tax_on_inherited_funds"),
                  right: t("heirs_receive_tax_free_inheritance"),
                },
              ]}
            />
          </div>

          {/* Decision Framework */}
          <div className="mb-12 rounded-xl border border-green-200 bg-green-50/50 p-6 backdrop-blur-sm dark:border-green-700 dark:bg-green-900/20">
            <h2 className="mb-6 text-center text-2xl font-bold text-green-800 dark:text-green-300">
              {t("the_ultimate_decision_framework")}
            </h2>

            <div className="grid gap-6 md:grid-cols-2">
              <div className="space-y-4">
                <h3 className="text-lg font-bold text-gray-800 dark:text-gray-200">
                  {t("step_1_secure_the_match")}
                </h3>
                <div className="rounded-lg bg-white p-4 dark:bg-gray-800">
                  <p className="mb-2 text-sm text-gray-700 dark:text-gray-300">
                    {t.rich("priority_1_always_contribute_enough_to_your", [<strong />])}
                  </p>
                  <div className="rounded bg-green-100 p-2 text-xs text-green-700 dark:bg-green-900/30 dark:text-green-400">
                    {t.rich("example_if_employer_matches_50_of_contributions", [<strong />])}
                  </div>
                </div>
              </div>

              <div className="space-y-4">
                <h3 className="text-lg font-bold text-gray-800 dark:text-gray-200">
                  {t("step_2_max_the_ira")}
                </h3>
                <div className="rounded-lg bg-white p-4 dark:bg-gray-800">
                  <p className="mb-2 text-sm text-gray-700 dark:text-gray-300">
                    {t.rich("priority_2_max_out_your_ira_7", [<strong />])}
                  </p>
                  <div className="rounded bg-blue-100 p-2 text-xs text-blue-700 dark:bg-blue-900/30 dark:text-blue-400">
                    {t.rich("choose_roth_if_youre_young_in_lower", [<strong />])}
                  </div>
                </div>
              </div>

              <div className="space-y-4">
                <h3 className="text-lg font-bold text-gray-800 dark:text-gray-200">
                  {t("step_3_return_to_401_k")}
                </h3>
                <div className="rounded-lg bg-white p-4 dark:bg-gray-800">
                  <p className="mb-2 text-sm text-gray-700 dark:text-gray-300">
                    {t.rich("priority_3_additional_401_k_contributions_up", [<strong />])}
                  </p>
                  <div className="rounded bg-purple-100 p-2 text-xs text-purple-700 dark:bg-purple-900/30 dark:text-purple-400">
                    {t.rich("optimization_consider_roth_401_k_if_available", [<strong />])}
                  </div>
                </div>
              </div>

              <div className="space-y-4">
                <h3 className="text-lg font-bold text-gray-800 dark:text-gray-200">
                  {t("step_4_advanced_strategies")}
                </h3>
                <div className="rounded-lg bg-white p-4 dark:bg-gray-800">
                  <p className="mb-2 text-sm text-gray-700 dark:text-gray-300">
                    {t.rich("high_earners_backdoor_roth_ira_mega_backdoor", [<strong />])}
                  </p>
                  <div className="rounded bg-orange-100 p-2 text-xs text-orange-700 dark:bg-orange-900/30 dark:text-orange-400">
                    {t.rich("note_consult_a_financial_advisor_for_complex", [<strong />])}
                  </div>
                </div>
              </div>
            </div>
          </div>

          {/* AI-Optimized Content Blocks */}
          <div className="mt-12 space-y-8">
            <KeyTakeaways
              title={t("401_k_vs_ira_essential_takeaways")}
              points={[
                t("always_get_full_employer_401_k_match"),
                t("401_k_has_higher_limits_23_500"),
                t("ira_contributions_can_be_made_until_tax"),
                t("you_can_have_both_accounts_contribution_limits"),
                t("roth_options_provide_tax_free_withdrawals_in"),
                t("traditional_options_give_immediate_tax"),
              ]}
            />

            <QuickFacts
              title={t("401_k_vs_ira_quick_facts")}
              facts={[
                {
                  label: t("maximum_annual_savings_2025"),
                  value: "$30,500",
                  description:
                    t("combined_401_k_and_ira_limits_23"),
                },
                {
                  label: t("age_50_catch_up_total"),
                  value: "$39,000",
                  description:
                    t("total_with_catch_up_contributions_31_000"),
                },
                {
                  label: t("employer_match_average"),
                  value: "4.7%",
                  description:
                    t("average_employer_401_k_match_as_percentage"),
                },
                {
                  label: t("early_withdrawal_penalty"),
                  value: "10%",
                  description:
                    t("irs_penalty_for_withdrawals_before_age_59½"),
                },
              ]}
            />

            <AtAGlance
              title={t("401_k_vs_ira_decision_matrix")}
              items={[
                {
                  category: t("best_for_high_savers"),
                  details:
                    t("401_k_higher_contribution_limits_allow_tax"),
                },
                {
                  category: t("best_for_investment_control"),
                  details:
                    t("ira_choose_any_investments_individual_stocks"),
                },
                {
                  category: t("best_for_employer_benefits"),
                  details:
                    t("401_k_employer_matching_provides_immediate"),
                },
                {
                  category: t("best_for_tax_flexibility"),
                  details:
                    t("ira_both_traditional_and_roth_options_with"),
                },
                {
                  category: t("best_for_job_mobility"),
                  details:
                    t("ira_account_stays_with_you_regardless_of"),
                },
              ]}
            />

            <FinancialTips
              title={t("advanced_401_k_vs_ira_optimization_strategies")}
              level="advanced"
              tips={[
                t("use_the_bucket_strategy_traditional_accounts_for"),
                t("consider_roth_conversions_during_low_income"),
                t("if_income_exceeds_roth_ira_limits_use"),
                t("optimize_asset_location_hold_tax_inefficient"),
                t("plan_withdrawal_strategies_use_traditional"),
                t("track_cost_basis_carefully_for_non_deductible"),
              ]}
            />
          </div>

          {/* Call to Action */}
          <div className="mt-12 rounded-xl bg-gradient-to-r from-green-500 to-blue-500 p-6 text-center text-white">
            <h2 className="mb-4 text-2xl font-bold">
              {t("ready_to_optimize_your_retirement_strategy")}
            </h2>
            <p className="mb-6">
              {t("use_our_retirement_calculator_to_model_different")}
            </p>
            <div className="space-x-4">
              <LocalizedAnchor
                href="/calculators/retirement-calculator"
                className="inline-block rounded-lg bg-white px-6 py-3 font-semibold text-blue-600 transition-colors hover:bg-gray-100"
              >
                {t("retirement_calculator")}
              </LocalizedAnchor>
              <LocalizedAnchor
                href="/calculators/compound-calculator"
                className="inline-block rounded-lg border border-white bg-blue-600 px-6 py-3 font-semibold text-white transition-colors hover:bg-blue-700"
              >
                {t("compound_interest_calculator")}
              </LocalizedAnchor>
            </div>
          </div>

          <RelatedResources
            className="mt-12"
            title={t("related_guides_and_calculators")}
            resources={getRelatedResourcesForGuide(
              "/guides/401k-vs-ira-complete-comparison",
            )}
          />
        </div>
      </div>
    </AmbientHaloLayout>
  );
}
