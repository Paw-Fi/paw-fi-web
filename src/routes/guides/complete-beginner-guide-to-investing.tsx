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
  "/guides/complete-beginner-guide-to-investing",
)({
  // Enable Static Site Generation for this content-heavy guide page
  ssr: "static",
  component: CompleteInvestingGuide,
  head: ({ match }) => {
  const t = getT(match.context.locale, "guides_complete-beginner-guide-to-investing");
    const pageUrl = getCanonicalUrl(
      "/guides/complete-beginner-guide-to-investing",
    );
    const title = t("beginners_guide_to_investing_2025_step_by");
    const description =
      t("learn_to_start_investing_from_scratch_complete");
    const keywords =
      t("beginner_investing_guide_how_to_start_investing");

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

function CompleteInvestingGuide() {
  const t = useT("guides_complete-beginner-guide-to-investing");
  const [selectedRiskLevel, setSelectedRiskLevel] = useState("moderate");

  const portfolioAllocations: Record<string, PortfolioAllocation> = {
    conservative: {
      title: t("conservative_low_risk"),
      description: t("prioritizes_capital_preservation_over_growth"),
      allocation: {
        [t("bonds_slash_fixed_income")]: 70,
        [t("large_cap_stocks")]: 20,
        [t("cash_money_market")]: 10,
      },
      expectedReturn: t("4_6_annually"),
      bestFor:
        t("pre_retirees_risk_averse_investors_short_term"),
      riskLevel: t("low_volatility_lower_potential_returns"),
    },
    moderate: {
      title: t("moderate_balanced_risk"),
      description: t("balances_growth_potential_with_stability"),
      allocation: {
        [t("large_cap_stocks")]: 40,
        [t("bonds_slash_fixed_income")]: 35,
        [t("international_stocks")]: 15,
        [t("small_cap_stocks")]: 10,
      },
      expectedReturn: t("6_8_annually"),
      bestFor:
        t("mid_career_investors_balanced_approach_medium"),
      riskLevel: t("moderate_volatility_balanced_risk_return"),
    },
    aggressive: {
      title: t("aggressive_high_growth"),
      description: t("maximizes_growth_potential_accepts_higher"),
      allocation: {
        [t("large_cap_stocks")]: 50,
        [t("international_stocks")]: 25,
        [t("small_cap_stocks")]: 15,
        [t("bonds_slash_fixed_income")]: 10,
      },
      expectedReturn: t("8_10_annually"),
      bestFor:
        t("young_investors_long_term_goals_15_years"),
      riskLevel: t("high_volatility_higher_potential_returns"),
    },
  };

  return (
    <AmbientHaloLayout>
      {/* HowTo Schema for Investment Process */}
      <StructuredData
        type="howto"
        data={{
          name: t("how_to_start_investing_as_a_complete"),
          description:
            t("step_by_step_guide_to_start_investing"),
          totalTime: "PT30M",
          estimatedCost: {
            currency: "USD",
            value: "0",
          },
          steps: [
            {
              name: t("set_clear_financial_goals"),
              text: t("define_your_investment_timeline_risk_tolerance"),
            },
            {
              name: t("build_emergency_fund_first"),
              text: t("save_3_6_months_of_expenses_in"),
            },
            {
              name: t("choose_investment_account_type"),
              text: t("select_between_taxable_brokerage_ira_or_401"),
            },
            {
              name: t("determine_asset_allocation"),
              text: t("decide_on_mix_of_stocks_bonds_and"),
            },
            {
              name: t("select_low_cost_investments"),
              text: t("choose_diversified_index_funds_or_etfs_with"),
            },
            {
              name: t("start_investing_and_automate"),
              text: t("begin_with_affordable_amounts_set_up_automatic"),
            },
            {
              name: t("monitor_and_rebalance"),
              text: t("review_portfolio_quarterly_rebalance_annually"),
            },
          ],
        }}
      />

      {/* Comprehensive Article Schema */}
      <StructuredData
        type="article"
        data={{
          headline: t("complete_beginners_guide_to_investing_in_2025"),
          description:
            t("comprehensive_step_by_step_guide_covering"),
          author: {
            "@type": "Person",
            name: t("sabina_shao"),
            jobTitle: t("ceo_financial_education_expert"),
            url: "https://moneko.io/about#team",
          },
          publisher: {
            "@type": "Organization",
            name: "Moneko",
            logo: "https://moneko.io/icon.svg",
          },
          mainEntityOfPage: getCanonicalUrl(
            "/guides/complete-beginner-guide-to-investing",
          ),
          wordCount: 3200,
          timeRequired: "PT15M",
          educationalLevel: t("beginner"),
          isAccessibleForFree: true,
          speakable: {
            "@type": "SpeakableSpecification",
            cssSelector: [
              ".investment-basics",
              ".portfolio-allocation",
              ".getting-started-steps",
            ],
          },
        }}
      />

      {/* FAQ Schema */}
      <StructuredData
        type="faq"
        data={[
          {
            question: t("how_much_money_do_i_need_to"),
            answer:
              t("you_can_start_investing_with_as_little"),
          },
          {
            question: t("what_should_a_beginner_invest_in_first"),
            answer:
              t("beginners_should_start_with_low_cost_diversified"),
          },
          {
            question: t("should_i_invest_if_i_have_debt"),
            answer:
              t("pay_off_high_interest_debt_credit_cards"),
          },
          {
            question: t("whats_the_difference_between_stocks_and_bonds"),
            answer:
              t("stocks_represent_ownership_in_companies_and"),
          },
          {
            question: t("how_often_should_i_check_my_investments"),
            answer:
              t("review_your_portfolio_quarterly_for_major"),
          },
          {
            question: t("whats_the_best_investment_app_for_beginners"),
            answer:
              t("popular_beginner_friendly_platforms_include"),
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
            {t("complete_beginners_guide_to_investing_in_2025")}
          </h1>
          <p className="mb-6 text-center text-lg text-gray-700 dark:text-gray-300">
            {t("learn_to_invest_from_scratch_with_this")}
          </p>

          {/* Content Attribution */}
          <div className="mb-8 border-t border-b border-gray-200 py-4 text-center text-sm text-gray-500 dark:border-gray-700 dark:text-gray-400">
            <p className="mb-1">
              {t.rich("last_updated_january_7_2025_reviewed_by", [<strong />, <strong />])}
            </p>
            <p>
              <strong>{t("data_sources")}</strong>{" "}
              <a
                href="https://www.sec.gov/investor/pubs/ininvest.htm"
                target="_blank"
                rel="noopener noreferrer"
                className="text-blue-600 hover:underline dark:text-blue-400"
              >
                {t("sec_investor_publications")}
              </a>
              ,{" "}
              <a
                href="https://www.bogleheads.org/wiki/Getting_started"
                target="_blank"
                rel="noopener noreferrer"
                className="text-blue-600 hover:underline dark:text-blue-400"
              >
                {t("bogleheads_investment_guide")}
              </a>
              ,{" "}
              <a
                href="https://www.morningstar.com/articles/1018261/the-beginners-guide-to-investing"
                target="_blank"
                rel="noopener noreferrer"
                className="text-blue-600 hover:underline dark:text-blue-400"
              >
                {t("morningstar_investment_research")}
              </a>
            </p>
          </div>

          {/* Investment Basics Section */}
          <div className="investment-basics mb-12 rounded-xl border border-blue-200 bg-blue-50/50 p-6 backdrop-blur-sm dark:border-blue-700 dark:bg-blue-900/20">
            <h2 className="mb-6 text-center text-2xl font-bold text-blue-800 dark:text-blue-300">
              {t("investment_fundamentals_what_you_need_to_know")}
            </h2>

            <div className="grid gap-6 md:grid-cols-2">
              <div className="rounded-lg bg-white p-4 dark:bg-gray-800">
                <h3 className="mb-3 text-lg font-bold text-gray-800 dark:text-gray-200">
                  {t("core_investment_types")}
                </h3>
                <div className="space-y-3 text-sm">
                  <div>
                    <div className="flex justify-between font-medium">
                      <span>{t("stocks_equities")}</span>
                      <span className="text-green-600 dark:text-green-400">
                        {t("10_year")}
                      </span>
                    </div>
                    <p className="text-xs text-gray-600 dark:text-gray-400">
                      {t("ownership_in_companies_higher_growth_potential")}
                    </p>
                  </div>
                  <div>
                    <div className="flex justify-between font-medium">
                      <span>{t("bonds_fixed_income")}</span>
                      <span className="text-blue-600 dark:text-blue-400">
                        {t("4_year")}
                      </span>
                    </div>
                    <p className="text-xs text-gray-600 dark:text-gray-400">
                      {t("loans_to_companies_governments_steady_income")}
                    </p>
                  </div>
                  <div>
                    <div className="flex justify-between font-medium">
                      <span>{t("real_estate_reits")}</span>
                      <span className="text-purple-600 dark:text-purple-400">
                        {t("8_year")}
                      </span>
                    </div>
                    <p className="text-xs text-gray-600 dark:text-gray-400">
                      {t("property_investments_through_public_funds")}
                    </p>
                  </div>
                  <div>
                    <div className="flex justify-between font-medium">
                      <span>{t("cash_money_market")}</span>
                      <span className="text-yellow-600 dark:text-yellow-400">
                        {t("5_year")}
                      </span>
                    </div>
                    <p className="text-xs text-gray-600 dark:text-gray-400">
                      {t("low_risk_liquid_savings_with_modest_returns")}
                    </p>
                  </div>
                </div>
              </div>

              <div className="rounded-lg bg-white p-4 dark:bg-gray-800">
                <h3 className="mb-3 text-lg font-bold text-gray-800 dark:text-gray-200">
                  {t("key_investment_principles")}
                </h3>
                <ul className="space-y-2 text-sm text-gray-700 dark:text-gray-300">
                  <li className="flex items-start">
                    <span className="mr-2 text-green-500">✓</span>
                    <span>
                      {t.rich("diversification_spread_risk_across_asset_types", [<strong />])}
                    </span>
                  </li>
                  <li className="flex items-start">
                    <span className="mr-2 text-green-500">✓</span>
                    <span>
                      {t.rich("time_in_market_long_term_investing_beats", [<strong />])}
                    </span>
                  </li>
                  <li className="flex items-start">
                    <span className="mr-2 text-green-500">✓</span>
                    <span>
                      {t.rich("low_costs_minimize_fees_to_maximize_returns", [<strong />])}
                    </span>
                  </li>
                  <li className="flex items-start">
                    <span className="mr-2 text-green-500">✓</span>
                    <span>
                      {t.rich("compound_growth_reinvest_returns_for_exponential", [<strong />])}
                    </span>
                  </li>
                  <li className="flex items-start">
                    <span className="mr-2 text-green-500">✓</span>
                    <span>
                      {t.rich("risk_management_match_risk_level_to_timeline", [<strong />])}
                    </span>
                  </li>
                </ul>
              </div>
            </div>

            <p className="mt-4 text-center text-xs text-gray-500 dark:text-gray-400">
              {t.rich("historical_returns_based_on_data_from_nyu", [<a
                href="https://www.stern.nyu.edu/~adamodar/pc/datasets/histretSP.xls"
                target="_blank"
                rel="noopener noreferrer"
                className="text-blue-600 hover:underline dark:text-blue-400" />])}
            </p>
          </div>

          {/* Portfolio Allocation Interactive Section */}
          <div className="portfolio-allocation mb-12 rounded-xl border border-gray-200 bg-white/50 p-6 backdrop-blur-sm dark:border-gray-700 dark:bg-slate-900/50">
            <h2 className="text-foreground dark:text-dark-foreground mb-6 text-center text-2xl font-bold">
              {t("portfolio_allocation_by_risk_level")}
            </h2>

            <div className="mb-6 flex flex-wrap justify-center gap-2">
              {Object.entries(portfolioAllocations).map(([key, allocation]) => (
                <button
                  key={key}
                  onClick={() => setSelectedRiskLevel(key)}
                  className={`rounded-lg px-4 py-2 transition-colors ${
                    selectedRiskLevel === key
                      ? "bg-primary text-primary-foreground"
                      : "bg-gray-200 text-gray-700 hover:bg-gray-300 dark:bg-gray-700 dark:text-gray-300 dark:hover:bg-gray-600"
                  }`}
                >
                  {allocation.title}
                </button>
              ))}
            </div>

            <div className="rounded-lg bg-gradient-to-r from-purple-50 to-blue-50 p-6 dark:from-purple-900/20 dark:to-blue-900/20">
              <h3 className="mb-3 text-xl font-bold text-gray-800 dark:text-gray-200">
                {portfolioAllocations[selectedRiskLevel].title}
              </h3>
              <p className="mb-4 text-gray-700 dark:text-gray-300">
                {portfolioAllocations[selectedRiskLevel].description}
              </p>

              <div className="grid gap-6 md:grid-cols-2">
                <div>
                  <h4 className="mb-3 font-semibold text-gray-700 dark:text-gray-300">
                    {t("asset_allocation")}
                  </h4>
                  <div className="space-y-2">
                    {Object.entries(
                      portfolioAllocations[selectedRiskLevel].allocation,
                    ).map(([asset, percentage]) => (
                      <div
                        key={asset}
                        className="flex items-center justify-between"
                      >
                        <span className="text-sm text-gray-600 dark:text-gray-400">
                          {asset}
                        </span>
                        <div className="flex items-center">
                          <div className="mr-2 h-2 w-20 rounded-full bg-gray-200 dark:bg-gray-700">
                            <div
                              className="bg-primary h-2 rounded-full"
                              style={{ width: `${percentage}%` }}
                            ></div>
                          </div>
                          <span className="w-8 text-sm font-semibold">
                            {percentage}%
                          </span>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>

                <div className="space-y-3">
                  <div className="rounded-lg bg-white p-3 dark:bg-gray-800">
                    <div className="text-sm font-medium text-gray-700 dark:text-gray-300">
                      {t("expected_return")}
                    </div>
                    <div className="text-lg font-bold text-green-600 dark:text-green-400">
                      {portfolioAllocations[selectedRiskLevel].expectedReturn}
                    </div>
                  </div>
                  <div className="rounded-lg bg-white p-3 dark:bg-gray-800">
                    <div className="text-sm font-medium text-gray-700 dark:text-gray-300">
                      {t("best_for")}
                    </div>
                    <div className="text-sm text-gray-600 dark:text-gray-400">
                      {portfolioAllocations[selectedRiskLevel].bestFor}
                    </div>
                  </div>
                  <div className="rounded-lg bg-white p-3 dark:bg-gray-800">
                    <div className="text-sm font-medium text-gray-700 dark:text-gray-300">
                      {t("risk_level")}
                    </div>
                    <div className="text-sm text-gray-600 dark:text-gray-400">
                      {portfolioAllocations[selectedRiskLevel].riskLevel}
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>

          {/* Step-by-Step Getting Started Guide */}
          <div className="getting-started-steps mb-12">
            <h2 className="text-foreground dark:text-dark-foreground mb-6 text-2xl font-bold">
              {t("7_step_investment_action_plan_for_beginners")}
            </h2>

            <div className="space-y-6">
              <div className="rounded-xl border border-gray-200 p-6 dark:border-gray-700">
                <h3 className="text-foreground dark:text-dark-foreground mb-3 flex items-center text-xl font-semibold">
                  <span className="bg-primary mr-3 flex h-8 w-8 items-center justify-center rounded-full text-sm text-white">
                    1
                  </span>
                  {t("establish_financial_foundation")}
                </h3>
                <p className="mb-3 text-gray-700 dark:text-gray-300">
                  {t("before_investing_ensure_you_have_basic_financial")}
                </p>
                <ul className="list-disc space-y-1 pl-6 text-gray-700 dark:text-gray-300">
                  <li>
                    {t("emergency_fund_of_3_6_months_expenses")}
                  </li>
                  <li>
                    {t("pay_off_high_interest_debt_credit_cards_2")}
                  </li>
                  <li>{t("stable_income_and_manageable_monthly_expenses")}</li>
                  <li>
                    {t("employer_401_k_contribution_to_get_full")}
                  </li>
                </ul>
              </div>

              <div className="rounded-xl border border-gray-200 p-6 dark:border-gray-700">
                <h3 className="text-foreground dark:text-dark-foreground mb-3 flex items-center text-xl font-semibold">
                  <span className="bg-primary mr-3 flex h-8 w-8 items-center justify-center rounded-full text-sm text-white">
                    2
                  </span>
                  {t("define_investment_goals_and_timeline")}
                </h3>
                <p className="mb-3 text-gray-700 dark:text-gray-300">
                  {t("determine_your_investment_objectives_and_time")}
                </p>
                <div className="grid gap-4 text-sm md:grid-cols-3">
                  <div className="rounded-lg bg-green-50 p-3 dark:bg-green-900/20">
                    <div className="font-semibold text-green-800 dark:text-green-300">
                      {t("long_term_15_years")}
                    </div>
                    <div className="text-green-600 dark:text-green-400">
                      {t("retirement_childrens_education")}
                    </div>
                  </div>
                  <div className="rounded-lg bg-yellow-50 p-3 dark:bg-yellow-900/20">
                    <div className="font-semibold text-yellow-800 dark:text-yellow-300">
                      {t("medium_term_5_15_years")}
                    </div>
                    <div className="text-yellow-600 dark:text-yellow-400">
                      {t("home_down_payment_major_purchase")}
                    </div>
                  </div>
                  <div className="rounded-lg bg-red-50 p-3 dark:bg-red-900/20">
                    <div className="font-semibold text-red-800 dark:text-red-300">
                      {t("short_term_1_5_years")}
                    </div>
                    <div className="text-red-600 dark:text-red-400">
                      {t("emergency_fund_near_term_goals")}
                    </div>
                  </div>
                </div>
              </div>

              <div className="rounded-xl border border-gray-200 p-6 dark:border-gray-700">
                <h3 className="text-foreground dark:text-dark-foreground mb-3 flex items-center text-xl font-semibold">
                  <span className="bg-primary mr-3 flex h-8 w-8 items-center justify-center rounded-full text-sm text-white">
                    3
                  </span>
                  {t("choose_your_investment_account")}
                </h3>
                <div className="grid gap-4 md:grid-cols-2">
                  <div className="rounded-lg bg-blue-50 p-4 dark:bg-blue-900/20">
                    <h4 className="mb-2 font-semibold text-blue-800 dark:text-blue-300">
                      {t("tax_advantaged_accounts")}
                    </h4>
                    <ul className="space-y-1 text-sm text-blue-700 dark:text-blue-400">
                      <li>
                        {t.rich("401_k_employer_match_high_limits_23", [<strong />])}
                      </li>
                      <li>
                        {t.rich("ira_individual_account_better_investment_options", [<strong />])}
                      </li>
                      <li>
                        {t.rich("roth_ira_tax_free_withdrawals_in_retirement", [<strong />])}
                      </li>
                    </ul>
                  </div>
                  <div className="rounded-lg bg-purple-50 p-4 dark:bg-purple-900/20">
                    <h4 className="mb-2 font-semibold text-purple-800 dark:text-purple-300">
                      {t("taxable_brokerage")}
                    </h4>
                    <ul className="space-y-1 text-sm text-purple-700 dark:text-purple-400">
                      <li>{t("no_contribution_limits")}</li>
                      <li>{t("flexible_access_to_funds")}</li>
                      <li>{t("tax_efficient_investing_strategies")}</li>
                      <li>{t("best_for_goals_beyond_retirement")}</li>
                    </ul>
                  </div>
                </div>
              </div>

              <div className="rounded-xl border border-gray-200 p-6 dark:border-gray-700">
                <h3 className="text-foreground dark:text-dark-foreground mb-3 flex items-center text-xl font-semibold">
                  <span className="bg-primary mr-3 flex h-8 w-8 items-center justify-center rounded-full text-sm text-white">
                    4
                  </span>
                  {t("select_a_reputable_brokerage")}
                </h3>
                <p className="mb-3 text-gray-700 dark:text-gray-300">
                  {t("choose_based_on_fees_investment_options_and")}
                </p>
                <div className="grid gap-4 text-sm md:grid-cols-3">
                  <div className="rounded-lg bg-gray-50 p-3 dark:bg-gray-800">
                    <div className="mb-1 font-semibold">{t("low_cost_leaders")}</div>
                    <div className="text-gray-600 dark:text-gray-400">
                      {t("fidelity_vanguard_charles_schwab")}
                    </div>
                  </div>
                  <div className="rounded-lg bg-gray-50 p-3 dark:bg-gray-800">
                    <div className="mb-1 font-semibold">{t("key_features")}</div>
                    <div className="text-gray-600 dark:text-gray-400">
                      {t("0_commissions_fractional_shares_research_tools")}
                    </div>
                  </div>
                  <div className="rounded-lg bg-gray-50 p-3 dark:bg-gray-800">
                    <div className="mb-1 font-semibold">{t("avoid")}</div>
                    <div className="text-gray-600 dark:text-gray-400">
                      {t("high_fees_complex_products_day_trading_focus")}
                    </div>
                  </div>
                </div>
              </div>

              <div className="rounded-xl border border-gray-200 p-6 dark:border-gray-700">
                <h3 className="text-foreground dark:text-dark-foreground mb-3 flex items-center text-xl font-semibold">
                  <span className="bg-primary mr-3 flex h-8 w-8 items-center justify-center rounded-full text-sm text-white">
                    5
                  </span>
                  {t("start_with_simple_diversified_investments")}
                </h3>
                <p className="mb-3 text-gray-700 dark:text-gray-300">
                  {t("begin_with_broad_market_index_funds_for")}
                </p>
                <div className="space-y-3">
                  <div className="rounded-lg bg-green-50 p-3 dark:bg-green-900/20">
                    <div className="mb-1 font-semibold text-green-800 dark:text-green-300">
                      {t("recommended_first_investment")}
                    </div>
                    <div className="text-sm text-green-600 dark:text-green-400">
                      {t.rich("s_p_500_index_fund_vti_fxaix", [<strong />])}
                    </div>
                  </div>
                  <div className="rounded-lg bg-blue-50 p-3 dark:bg-blue-900/20">
                    <div className="mb-1 font-semibold text-blue-800 dark:text-blue-300">
                      {t("as_you_grow")}
                    </div>
                    <div className="text-sm text-blue-600 dark:text-blue-400">
                      {t("add_international_stocks_vtiax_bonds_vbtlx_and")}
                    </div>
                  </div>
                </div>
              </div>

              <div className="rounded-xl border border-gray-200 p-6 dark:border-gray-700">
                <h3 className="text-foreground dark:text-dark-foreground mb-3 flex items-center text-xl font-semibold">
                  <span className="bg-primary mr-3 flex h-8 w-8 items-center justify-center rounded-full text-sm text-white">
                    6
                  </span>
                  {t("automate_and_stay_consistent")}
                </h3>
                <ul className="list-disc space-y-1 pl-6 text-gray-700 dark:text-gray-300">
                  <li>
                    {t("set_up_automatic_monthly_transfers_from_your")}
                  </li>
                  <li>{t("enable_dividend_reinvestment_for_compound_growth")}</li>
                  <li>{t("start_small_50_100_month_and_increase")}</li>
                  <li>
                    {t("resist_the_urge_to_time_the_market")}
                  </li>
                  <li>
                    {t("take_advantage_of_employer_401_k_auto")}
                  </li>
                </ul>
              </div>

              <div className="rounded-xl border border-gray-200 p-6 dark:border-gray-700">
                <h3 className="text-foreground dark:text-dark-foreground mb-3 flex items-center text-xl font-semibold">
                  <span className="bg-primary mr-3 flex h-8 w-8 items-center justify-center rounded-full text-sm text-white">
                    7
                  </span>
                  {t("monitor_and_adjust_over_time")}
                </h3>
                <div className="grid gap-4 md:grid-cols-2">
                  <div>
                    <h4 className="mb-2 font-semibold text-gray-800 dark:text-gray-200">
                      {t("quarterly_reviews")}
                    </h4>
                    <ul className="space-y-1 text-sm text-gray-700 dark:text-gray-300">
                      <li>
                        {t("check_account_balances_and_progress_toward_goals")}
                      </li>
                      <li>
                        {t("rebalance_if_allocations_drift_5_from_targets")}
                      </li>
                      <li>{t("increase_contributions_with_salary_raises")}</li>
                    </ul>
                  </div>
                  <div>
                    <h4 className="mb-2 font-semibold text-gray-800 dark:text-gray-200">
                      {t("annual_planning")}
                    </h4>
                    <ul className="space-y-1 text-sm text-gray-700 dark:text-gray-300">
                      <li>{t("review_and_adjust_risk_tolerance")}</li>
                      <li>{t("optimize_for_tax_efficiency")}</li>
                      <li>
                        {t("consider_professional_advice_for_complex")}
                      </li>
                    </ul>
                  </div>
                </div>
              </div>
            </div>
          </div>

          {/* Common Beginner Mistakes */}
          <div className="mb-12 rounded-xl border border-red-200 bg-red-50/50 p-6 dark:border-red-700 dark:bg-red-900/20">
            <h2 className="mb-6 text-center text-2xl font-bold text-red-800 dark:text-red-300">
              {t("common_beginner_mistakes_to_avoid")}
            </h2>

            <div className="grid gap-6 md:grid-cols-2">
              <div className="space-y-4">
                <div className="rounded-lg bg-white p-3 dark:bg-gray-800">
                  <h3 className="mb-1 font-semibold text-red-700 dark:text-red-400">
                    {t("trying_to_time_the_market")}
                  </h3>
                  <p className="text-sm text-gray-600 dark:text-gray-400">
                    {t("missing_the_best_days_costs_significant_returns")}
                  </p>
                </div>

                <div className="rounded-lg bg-white p-3 dark:bg-gray-800">
                  <h3 className="mb-1 font-semibold text-red-700 dark:text-red-400">
                    {t("picking_individual_stocks")}
                  </h3>
                  <p className="text-sm text-gray-600 dark:text-gray-400">
                    {t("lack_of_diversification_increases_risk")}
                  </p>
                </div>

                <div className="rounded-lg bg-white p-3 dark:bg-gray-800">
                  <h3 className="mb-1 font-semibold text-red-700 dark:text-red-400">
                    {t("emotional_decision_making")}
                  </h3>
                  <p className="text-sm text-gray-600 dark:text-gray-400">
                    {t("panic_selling_during_downturns_locks_in_losses")}
                  </p>
                </div>
              </div>

              <div className="space-y-4">
                <div className="rounded-lg bg-white p-3 dark:bg-gray-800">
                  <h3 className="mb-1 font-semibold text-red-700 dark:text-red-400">
                    {t("ignoring_fees_and_expenses")}
                  </h3>
                  <p className="text-sm text-gray-600 dark:text-gray-400">
                    {t("high_fees_compound_negatively_over_decades")}
                  </p>
                </div>

                <div className="rounded-lg bg-white p-3 dark:bg-gray-800">
                  <h3 className="mb-1 font-semibold text-red-700 dark:text-red-400">
                    {t("not_investing_at_all")}
                  </h3>
                  <p className="text-sm text-gray-600 dark:text-gray-400">
                    {t("analysis_paralysis_leads_to_missed_compound")}
                  </p>
                </div>

                <div className="rounded-lg bg-white p-3 dark:bg-gray-800">
                  <h3 className="mb-1 font-semibold text-red-700 dark:text-red-400">
                    {t("chasing_performance")}
                  </h3>
                  <p className="text-sm text-gray-600 dark:text-gray-400">
                    {t("last_years_winners_often_become_this_years")}
                  </p>
                </div>
              </div>
            </div>
          </div>

          {/* AI-Optimized Content Blocks */}
          <div className="mt-12 space-y-8">
            <KeyTakeaways
              title={t("beginner_investing_key_takeaways")}
              points={[
                t("start_with_emergency_fund_and_employer_401"),
                t("diversified_index_funds_provide_instant"),
                t("time_in_market_beats_timing_the_market"),
                t("asset_allocation_should_match_your_timeline_more"),
                t("automate_investments_to_remove_emotions_and"),
                t("you_can_start_with_as_little_as"),
              ]}
            />

            <QuickFacts
              title={t("investment_statistics_for_beginners")}
              facts={[
                {
                  label: t("historical_s_p_500_return"),
                  value: "10.5%",
                  description:
                    t("average_annual_return_since_1928_including"),
                },
                {
                  label: t("minimum_to_start"),
                  value: "$1",
                  description:
                    t("many_brokerages_offer_fractional_shares_with_no"),
                },
                {
                  label: t("recommended_expense_ratio"),
                  value: "<0.20%",
                  description:
                    t("target_expense_ratio_for_core_index_fund"),
                },
                {
                  label: t("time_to_double_money"),
                  value: t("7_10_years"),
                  description: t("at_7_10_average_returns_using_the"),
                },
              ]}
            />

            <AtAGlance
              title={t("beginner_investment_strategy_at_a_glance")}
              items={[
                {
                  category: t("foundation_first"),
                  details:
                    t("emergency_fund_high_interest_debt_payoff"),
                },
                {
                  category: t("start_simple"),
                  details:
                    t("s_p_500_or_total_market_index"),
                },
                {
                  category: t("automate_everything"),
                  details:
                    t("set_up_automatic_transfers_and_dividend"),
                },
                {
                  category: t("long_term_focus"),
                  details:
                    t("think_decades_not_months_time_and_compound"),
                },
                {
                  category: t("regular_review"),
                  details:
                    t("quarterly_check_ins_annual_rebalancing_adjust_as"),
                },
              ]}
            />

            <FinancialTips
              title={t("advanced_tips_for_beginning_investors")}
              level="beginner"
              tips={[
                t("use_the_pay_yourself_first_principle_automate"),
                t("take_advantage_of_tax_loss_harvesting_in"),
                t("consider_target_date_funds_in_401_k"),
                t("increase_401_k_contributions_by_1_annually"),
                t("use_roth_ira_for_flexibility_contributions_can"),
                t("review_and_compare_expense_ratios_regularly_even"),
              ]}
            />
          </div>

          {/* Call to Action */}
          <div className="mt-12 rounded-xl bg-gradient-to-r from-purple-500 to-pink-500 p-6 text-center text-white">
            <h2 className="mb-4 text-2xl font-bold">
              {t("ready_to_start_your_investment_journey")}
            </h2>
            <p className="mb-6">
              {t("use_our_investment_calculator_to_see_how")}
            </p>
            <div className="space-x-4">
              <LocalizedAnchor
                href="/calculators/investment-calculator"
                className="inline-block rounded-lg bg-white px-6 py-3 font-semibold text-purple-600 transition-colors hover:bg-gray-100"
              >
                {t("investment_calculator")}
              </LocalizedAnchor>
              <LocalizedAnchor
                href="/calculators/compound-calculator"
                className="inline-block rounded-lg border border-white bg-purple-600 px-6 py-3 font-semibold text-white transition-colors hover:bg-purple-700"
              >
                {t("compound_interest_calculator")}
              </LocalizedAnchor>
            </div>
          </div>

          <RelatedResources
            className="mt-12"
            title={t("related_guides_and_calculators")}
            resources={getRelatedResourcesForGuide(
              "/guides/complete-beginner-guide-to-investing",
            )}
          />
        </div>
      </div>
    </AmbientHaloLayout>
  );
}

interface PortfolioAllocation {
  title: string;
  description: string;
  allocation: Record<string, number>;
  expectedReturn: string;
  bestFor: string;
  riskLevel: string;
}
