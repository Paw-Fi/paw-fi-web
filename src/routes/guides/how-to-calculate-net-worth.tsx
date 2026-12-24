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

export const Route = createFileRoute("/guides/how-to-calculate-net-worth")({
  component: NetWorthGuide,
  head: ({ match }) => {
  const t = getT(match.context.locale, "guides_how-to-calculate-net-worth");
    const pageUrl = getCanonicalUrl("/guides/how-to-calculate-net-worth");
    const title =
      t("how_to_calculate_net_worth_complete_guide");
    const description =
      t("learn_how_to_calculate_your_net_worth");
    const keywords =
      t("net_worth_calculator_how_to_calculate_net");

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

function NetWorthGuide() {
  const t = useT("guides_how-to-calculate-net-worth");
  const [assets, setAssets] = useState({
    cashSavings: "",
    checkingAccount: "",
    investments: "",
    retirement: "",
    realEstate: "",
    vehicle: "",
    other: "",
  });

  const [liabilities, setLiabilities] = useState({
    mortgage: "",
    creditCards: "",
    studentLoans: "",
    autoLoans: "",
    personalLoans: "",
    other: "",
  });

  const calculateNetWorth = () => {
    const totalAssets = Object.values(assets).reduce(
      (sum, value) => sum + (parseFloat(value) || 0),
      0,
    );
    const totalLiabilities = Object.values(liabilities).reduce(
      (sum, value) => sum + (parseFloat(value) || 0),
      0,
    );
    return {
      totalAssets,
      totalLiabilities,
      netWorth: totalAssets - totalLiabilities,
    };
  };

  const { totalAssets, totalLiabilities, netWorth } = calculateNetWorth();

  const getNetWorthCategory = (netWorth: number) => {
    if (netWorth >= 1000000)
      return {
        category: t("high_net_worth"),
        color: "text-green-600 dark:text-green-400",
        description: t("1m_excellent_financial_position"),
      };
    if (netWorth >= 100000)
      return {
        category: t("strong_position"),
        color: "text-blue-600 dark:text-blue-400",
        description: t("building_substantial_wealth"),
      };
    if (netWorth >= 0)
      return {
        category: t("positive_net_worth"),
        color: "text-purple-600 dark:text-purple-400",
        description: t("assets_exceed_debts_good_foundation"),
      };
    return {
      category: t("negative_net_worth"),
      color: "text-red-600 dark:text-red-400",
      description: t("focus_on_debt_reduction_and_asset_building"),
    };
  };

  return (
    <AmbientHaloLayout>
      {/* HowTo Schema for Net Worth Calculation */}
      <StructuredData
        type="howto"
        data={{
          name: t("how_to_calculate_your_personal_net_worth"),
          description:
            t("complete_guide_to_calculating_net_worth_by"),
          totalTime: "PT15M",
          estimatedCost: {
            currency: "USD",
            value: "0",
          },
          steps: [
            {
              name: t("list_all_your_assets"),
              text: t("calculate_the_current_value_of_everything_you"),
            },
            {
              name: t("list_all_your_liabilities"),
              text: t("add_up_all_your_debts_including_mortgages"),
            },
            {
              name: t("apply_the_net_worth_formula"),
              text: t("subtract_total_liabilities_from_total_assets_to"),
            },
            {
              name: t("track_changes_over_time"),
              text: t("calculate_your_net_worth_regularly_monthly_or"),
            },
          ],
        }}
      />

      {/* FAQ Schema */}
      <StructuredData
        type="faq"
        data={[
          {
            question: t("what_is_net_worth_and_why_does"),
            answer:
              t("net_worth_is_the_difference_between_what"),
          },
          {
            question: t("what_counts_as_assets_in_net_worth"),
            answer:
              t("assets_include_cash_savings_accounts_investments"),
          },
          {
            question: t("should_i_include_my_home_in_net"),
            answer:
              t("yes_include_your_homes_current_market_value"),
          },
          {
            question: t("what_is_a_good_net_worth_for"),
            answer:
              t("a_common_rule_of_thumb_is_that"),
          },
          {
            question: t("how_often_should_i_calculate_my_net"),
            answer:
              t("calculate_your_net_worth_monthly_or_quarterly"),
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
            {t("how_to_calculate_your_net_worth")}
          </h1>
          <p className="mb-6 text-center text-lg text-gray-700 dark:text-gray-300">
            {t("master_the_fundamental_calculation_that_shows")}
          </p>

          {/* Content Attribution */}
          <div className="mb-8 border-t border-b border-gray-200 py-4 text-center text-sm text-gray-500 dark:border-gray-700 dark:text-gray-400">
            <p className="mb-1">
              {t.rich("last_updated_september_7_2025_reviewed_by", [<strong />, <strong />])}
            </p>
            <p>
              {t.rich("data_sources_federal_reserve_survey_of_consumer", [<strong />])}
            </p>
          </div>

          {/* Interactive Net Worth Calculator */}
          <div className="mb-12 rounded-xl border border-gray-200 bg-white/50 p-6 backdrop-blur-sm dark:border-gray-700 dark:bg-slate-900/50">
            <h2 className="text-foreground dark:text-dark-foreground mb-6 text-center text-2xl font-bold">
              {t("net_worth_calculator")}
            </h2>

            <div className="grid gap-8 lg:grid-cols-2">
              {/* Assets Section */}
              <div>
                <h3 className="mb-4 text-xl font-semibold text-green-600 dark:text-green-400">
                  {t("assets_what_you_own")}
                </h3>
                <div className="space-y-3">
                  <div>
                    <label className="text-foreground dark:text-dark-foreground mb-1 block text-sm font-medium">
                      {t("cash_savings")}
                    </label>
                    <input
                      type="number"
                      value={assets.cashSavings}
                      onChange={(e) =>
                        setAssets({ ...assets, cashSavings: e.target.value })
                      }
                      className="text-foreground dark:text-dark-foreground w-full rounded border border-gray-300 bg-white p-2 text-sm dark:border-gray-600 dark:bg-gray-800"
                      placeholder="25,000"
                    />
                  </div>

                  <div>
                    <label className="text-foreground dark:text-dark-foreground mb-1 block text-sm font-medium">
                      {t("checking_account")}
                    </label>
                    <input
                      type="number"
                      value={assets.checkingAccount}
                      onChange={(e) =>
                        setAssets({
                          ...assets,
                          checkingAccount: e.target.value,
                        })
                      }
                      className="text-foreground dark:text-dark-foreground w-full rounded border border-gray-300 bg-white p-2 text-sm dark:border-gray-600 dark:bg-gray-800"
                      placeholder="5,000"
                    />
                  </div>

                  <div>
                    <label className="text-foreground dark:text-dark-foreground mb-1 block text-sm font-medium">
                      {t("investments")}
                    </label>
                    <input
                      type="number"
                      value={assets.investments}
                      onChange={(e) =>
                        setAssets({ ...assets, investments: e.target.value })
                      }
                      className="text-foreground dark:text-dark-foreground w-full rounded border border-gray-300 bg-white p-2 text-sm dark:border-gray-600 dark:bg-gray-800"
                      placeholder="50,000"
                    />
                  </div>

                  <div>
                    <label className="text-foreground dark:text-dark-foreground mb-1 block text-sm font-medium">
                      {t("retirement_accounts")}
                    </label>
                    <input
                      type="number"
                      value={assets.retirement}
                      onChange={(e) =>
                        setAssets({ ...assets, retirement: e.target.value })
                      }
                      className="text-foreground dark:text-dark-foreground w-full rounded border border-gray-300 bg-white p-2 text-sm dark:border-gray-600 dark:bg-gray-800"
                      placeholder="75,000"
                    />
                  </div>

                  <div>
                    <label className="text-foreground dark:text-dark-foreground mb-1 block text-sm font-medium">
                      {t("real_estate_value")}
                    </label>
                    <input
                      type="number"
                      value={assets.realEstate}
                      onChange={(e) =>
                        setAssets({ ...assets, realEstate: e.target.value })
                      }
                      className="text-foreground dark:text-dark-foreground w-full rounded border border-gray-300 bg-white p-2 text-sm dark:border-gray-600 dark:bg-gray-800"
                      placeholder="300,000"
                    />
                  </div>

                  <div>
                    <label className="text-foreground dark:text-dark-foreground mb-1 block text-sm font-medium">
                      {t("vehicle_value")}
                    </label>
                    <input
                      type="number"
                      value={assets.vehicle}
                      onChange={(e) =>
                        setAssets({ ...assets, vehicle: e.target.value })
                      }
                      className="text-foreground dark:text-dark-foreground w-full rounded border border-gray-300 bg-white p-2 text-sm dark:border-gray-600 dark:bg-gray-800"
                      placeholder="15,000"
                    />
                  </div>

                  <div>
                    <label className="text-foreground dark:text-dark-foreground mb-1 block text-sm font-medium">
                      {t("other_assets")}
                    </label>
                    <input
                      type="number"
                      value={assets.other}
                      onChange={(e) =>
                        setAssets({ ...assets, other: e.target.value })
                      }
                      className="text-foreground dark:text-dark-foreground w-full rounded border border-gray-300 bg-white p-2 text-sm dark:border-gray-600 dark:bg-gray-800"
                      placeholder="10,000"
                    />
                  </div>
                </div>

                <div className="mt-4 rounded-lg bg-green-50 p-3 dark:bg-green-900/20">
                  <div className="text-lg font-semibold text-green-700 dark:text-green-400">
                    {t.rich("total_assets", [], { totalAssets: totalAssets.toLocaleString() })}
                  </div>
                </div>
              </div>

              {/* Liabilities Section */}
              <div>
                <h3 className="mb-4 text-xl font-semibold text-red-600 dark:text-red-400">
                  {t("liabilities_what_you_owe")}
                </h3>
                <div className="space-y-3">
                  <div>
                    <label className="text-foreground dark:text-dark-foreground mb-1 block text-sm font-medium">
                      {t("mortgage_balance")}
                    </label>
                    <input
                      type="number"
                      value={liabilities.mortgage}
                      onChange={(e) =>
                        setLiabilities({
                          ...liabilities,
                          mortgage: e.target.value,
                        })
                      }
                      className="text-foreground dark:text-dark-foreground w-full rounded border border-gray-300 bg-white p-2 text-sm dark:border-gray-600 dark:bg-gray-800"
                      placeholder="250,000"
                    />
                  </div>

                  <div>
                    <label className="text-foreground dark:text-dark-foreground mb-1 block text-sm font-medium">
                      {t("credit_card_debt")}
                    </label>
                    <input
                      type="number"
                      value={liabilities.creditCards}
                      onChange={(e) =>
                        setLiabilities({
                          ...liabilities,
                          creditCards: e.target.value,
                        })
                      }
                      className="text-foreground dark:text-dark-foreground w-full rounded border border-gray-300 bg-white p-2 text-sm dark:border-gray-600 dark:bg-gray-800"
                      placeholder="8,000"
                    />
                  </div>

                  <div>
                    <label className="text-foreground dark:text-dark-foreground mb-1 block text-sm font-medium">
                      {t("student_loans")}
                    </label>
                    <input
                      type="number"
                      value={liabilities.studentLoans}
                      onChange={(e) =>
                        setLiabilities({
                          ...liabilities,
                          studentLoans: e.target.value,
                        })
                      }
                      className="text-foreground dark:text-dark-foreground w-full rounded border border-gray-300 bg-white p-2 text-sm dark:border-gray-600 dark:bg-gray-800"
                      placeholder="35,000"
                    />
                  </div>

                  <div>
                    <label className="text-foreground dark:text-dark-foreground mb-1 block text-sm font-medium">
                      {t("auto_loans")}
                    </label>
                    <input
                      type="number"
                      value={liabilities.autoLoans}
                      onChange={(e) =>
                        setLiabilities({
                          ...liabilities,
                          autoLoans: e.target.value,
                        })
                      }
                      className="text-foreground dark:text-dark-foreground w-full rounded border border-gray-300 bg-white p-2 text-sm dark:border-gray-600 dark:bg-gray-800"
                      placeholder="12,000"
                    />
                  </div>

                  <div>
                    <label className="text-foreground dark:text-dark-foreground mb-1 block text-sm font-medium">
                      {t("personal_loans")}
                    </label>
                    <input
                      type="number"
                      value={liabilities.personalLoans}
                      onChange={(e) =>
                        setLiabilities({
                          ...liabilities,
                          personalLoans: e.target.value,
                        })
                      }
                      className="text-foreground dark:text-dark-foreground w-full rounded border border-gray-300 bg-white p-2 text-sm dark:border-gray-600 dark:bg-gray-800"
                      placeholder="5,000"
                    />
                  </div>

                  <div>
                    <label className="text-foreground dark:text-dark-foreground mb-1 block text-sm font-medium">
                      {t("other_debts")}
                    </label>
                    <input
                      type="number"
                      value={liabilities.other}
                      onChange={(e) =>
                        setLiabilities({
                          ...liabilities,
                          other: e.target.value,
                        })
                      }
                      className="text-foreground dark:text-dark-foreground w-full rounded border border-gray-300 bg-white p-2 text-sm dark:border-gray-600 dark:bg-gray-800"
                      placeholder="3,000"
                    />
                  </div>
                </div>

                <div className="mt-4 rounded-lg bg-red-50 p-3 dark:bg-red-900/20">
                  <div className="text-lg font-semibold text-red-700 dark:text-red-400">
                    {t.rich("total_liabilities", [], { totalLiabilities: totalLiabilities.toLocaleString() })}
                  </div>
                </div>
              </div>
            </div>

            {/* Net Worth Result */}
            <div className="mt-8 rounded-xl border bg-gray-50 p-6 dark:bg-gray-800">
              <div className="text-center">
                <div className="text-primary dark:text-dark-primary mb-2 text-4xl font-bold">
                  ${netWorth.toLocaleString()}
                </div>
                <div className="text-foreground dark:text-dark-foreground mb-2 text-xl font-semibold">
                  {t("your_net_worth")}
                </div>
                {netWorth !== 0 && (
                  <div>
                    <div
                      className={`mb-2 text-lg font-semibold ${getNetWorthCategory(netWorth).color}`}
                    >
                      {getNetWorthCategory(netWorth).category}
                    </div>
                    <p className="text-sm text-gray-600 dark:text-gray-300">
                      {getNetWorthCategory(netWorth).description}
                    </p>
                  </div>
                )}
              </div>
            </div>
          </div>

          {/* AI-Optimized Content Blocks */}
          <div className="mt-12 space-y-8">
            <KeyTakeaways
              title={t("net_worth_calculation_key_takeaways")}
              points={[
                t("net_worth_equals_total_assets_minus_total"),
                t("include_all_assets_at_current_market_value"),
                t("count_all_debts_as_liabilities_mortgages_credit"),
                t("a_positive_net_worth_means_your_assets"),
                t("track_net_worth_monthly_or_quarterly_to"),
                t("focus_on_increasing_assets_and_decreasing"),
              ]}
            />

            <QuickFacts
              title={t("net_worth_benchmarks_by_age")}
              facts={[
                {
                  label: t("age_25_34"),
                  value: t("median_8_000"),
                  description: t("starting_career_building_foundation"),
                },
                {
                  label: t("age_35_44"),
                  value: t("median_91_000"),
                  description: t("peak_earning_years_family_building"),
                },
                {
                  label: t("age_45_54"),
                  value: t("median_168_000"),
                  description: t("pre_retirement_wealth_accumulation"),
                },
                {
                  label: t("age_55_64"),
                  value: t("median_212_000"),
                  description: t("final_retirement_preparation_phase"),
                },
              ]}
            />

            <AtAGlance
              title={t("net_worth_building_at_a_glance")}
              items={[
                {
                  category: t("what_it_measures"),
                  details:
                    t("your_total_wealth_the_difference_between_what"),
                },
                {
                  category: t("key_assets_to_include"),
                  details:
                    t("cash_savings_investments_retirement_accounts"),
                },
                {
                  category: t("key_liabilities_to_include"),
                  details:
                    t("all_debts_mortgages_credit_cards_student_loans"),
                },
                {
                  category: t("improvement_strategy"),
                  details:
                    t("increase_savings_and_investments_pay_down_high"),
                },
                {
                  category: t("tracking_frequency"),
                  details:
                    t("monthly_or_quarterly_monitoring_to_see_progress"),
                },
              ]}
            />

            <FinancialTips
              title={t("smart_ways_to_increase_your_net_worth")}
              level="intermediate"
              tips={[
                t("automate_savings_and_investments_to_consistently"),
                t("pay_down_high_interest_debt_first_it"),
                t("maximize_employer_401_k_matching_its_free"),
                t("invest_in_appreciating_assets_like_stocks_real"),
                t("track_your_net_worth_monthly_to_stay"),
                t("avoid_lifestyle_inflation_as_income_grows_save"),
              ]}
            />
          </div>

          {/* Call to Action */}
          <div className="mt-12 rounded-xl bg-gradient-to-r from-blue-500 to-purple-500 p-6 text-center text-white">
            <h2 className="mb-4 text-2xl font-bold">
              {t("ready_to_build_your_wealth")}
            </h2>
            <p className="mb-6">
              {t("use_our_financial_calculators_to_create_a")}
            </p>
            <div className="space-x-4">
              <LocalizedAnchor
                href="/calculators/compound-calculator"
                className="inline-block rounded-lg bg-white px-6 py-3 font-semibold text-blue-600 transition-colors hover:bg-gray-100"
              >
                {t("compound_calculator")}
              </LocalizedAnchor>
              <LocalizedAnchor
                href="/calculators/retirement-calculator"
                className="inline-block rounded-lg border border-white bg-blue-600 px-6 py-3 font-semibold text-white transition-colors hover:bg-blue-700"
              >
                {t("retirement_calculator")}
              </LocalizedAnchor>
            </div>
          </div>

          <RelatedResources
            className="mt-12"
            title={t("related_guides_and_calculators")}
            resources={getRelatedResourcesForGuide(
              "/guides/how-to-calculate-net-worth",
            )}
          />
        </div>
      </div>
    </AmbientHaloLayout>
  );
}
