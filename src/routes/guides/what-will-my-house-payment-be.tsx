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
import { CurrentMortgageRates } from "@/components/seo/financial-data-tables";
import { useState } from "react";
import {
  RelatedResources,
  getRelatedResourcesForGuide,
} from "@/components/seo/related-resources";
import { useT } from "@/i18n/react";
import { getT } from "@/i18n/store";
import { LocalizedAnchor } from "@/i18n/anchor";

export const Route = createFileRoute("/guides/what-will-my-house-payment-be")({
  component: HousePaymentGuide,
  head: ({ match }) => {
  const t = getT(match.context.locale, "guides_what-will-my-house-payment-be");
    const pageUrl = getCanonicalUrl("/guides/what-will-my-house-payment-be");
    const title = t("what_will_my_house_payment_be_piti");
    const description =
      t("find_out_what_your_house_payment_will");
    const keywords =
      t("what_will_my_house_payment_be_monthly");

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

function HousePaymentGuide() {
  const t = useT("guides_what-will-my-house-payment-be");
  const [homePrice, setHomePrice] = useState("");
  const [downPayment, setDownPayment] = useState("");
  const [interestRate, setInterestRate] = useState("6.5");
  const [loanTerm, setLoanTerm] = useState("30");
  const [propertyTax, setPropertyTax] = useState("");
  const [homeInsurance, setHomeInsurance] = useState("");
  const [pmi, setPmi] = useState("");

  const calculateMonthlyPayment = () => {
    const price = parseFloat(homePrice);
    const down = parseFloat(downPayment) || 0;
    const rate = parseFloat(interestRate) / 100 / 12;
    const months = parseFloat(loanTerm) * 12;
    const loanAmount = price - down;

    if (price > 0 && rate > 0 && months > 0) {
      // Monthly P&I calculation
      const monthlyPI =
        (loanAmount * rate * Math.pow(1 + rate, months)) /
        (Math.pow(1 + rate, months) - 1);

      // Additional costs
      const monthlyPropertyTax = parseFloat(propertyTax) || 0;
      const monthlyInsurance = parseFloat(homeInsurance) || 0;
      const monthlyPMI = parseFloat(pmi) || 0;

      const totalMonthlyPayment =
        monthlyPI + monthlyPropertyTax + monthlyInsurance + monthlyPMI;

      return {
        principalInterest: monthlyPI,
        propertyTax: monthlyPropertyTax,
        insurance: monthlyInsurance,
        pmi: monthlyPMI,
        total: totalMonthlyPayment,
        loanAmount,
      };
    }
    return null;
  };

  const payment = calculateMonthlyPayment();

  return (
    <AmbientHaloLayout>
      {/* HowTo Schema for House Payment Calculation */}
      <StructuredData
        type="howto"
        data={{
          name: t("how_to_calculate_what_your_house_payment"),
          description:
            t("step_by_step_guide_to_calculating_your"),
          totalTime: "PT10M",
          estimatedCost: {
            currency: "USD",
            value: "0",
          },
          steps: [
            {
              name: t("determine_your_loan_amount"),
              text: t("subtract_your_down_payment_from_the_home"),
            },
            {
              name: t("calculate_principal_and_interest"),
              text: t("use_the_mortgage_payment_formula_with_your"),
            },
            {
              name: t("add_property_taxes"),
              text: t("divide_annual_property_taxes_by_12_to"),
            },
            {
              name: t("include_insurance_and_pmi"),
              text: t("add_monthly_homeowners_insurance_and_private"),
            },
          ],
        }}
      />

      {/* FAQ Schema */}
      <StructuredData
        type="faq"
        data={[
          {
            question:
              t("what_will_my_house_payment_be_with"),
            answer:
              t("your_house_payment_depends_on_the_home"),
          },
          {
            question: t("what_is_included_in_my_total_house"),
            answer:
              t("your_total_house_payment_piti_includes_principal"),
          },
          {
            question: t("how_much_down_payment_do_i_need"),
            answer:
              t("down_payments_typically_range_from_3_to"),
          },
          {
            question: t("what_interest_rate_will_i_qualify_for"),
            answer:
              t("interest_rates_depend_on_your_credit_score"),
          },
          {
            question: t("how_can_i_lower_my_monthly_house"),
            answer:
              t("you_can_lower_payments_by_increasing_your"),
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
            {t("what_will_my_house_payment_be")}
          </h1>
          <p className="mb-6 text-center text-lg text-gray-700 dark:text-gray-300">
            {t("calculate_your_complete_monthly_house_payment")}
          </p>

          {/* Content Attribution */}
          <div className="mb-8 border-t border-b border-gray-200 py-4 text-center text-sm text-gray-500 dark:border-gray-700 dark:text-gray-400">
            <p className="mb-1">
              {t.rich("last_updated_september_7_2025_reviewed_by", [<strong />, <strong />])}
            </p>
            <p>
              {t.rich("data_sources_freddie_mac_primary_mortgage_market", [<strong />])}
            </p>
          </div>

          {/* Interactive House Payment Calculator */}
          <div className="mb-12 rounded-xl border border-gray-200 bg-white/50 p-6 backdrop-blur-sm dark:border-gray-700 dark:bg-slate-900/50">
            <h2 className="text-foreground dark:text-dark-foreground mb-6 text-center text-2xl font-bold">
              {t("house_payment_calculator")}
            </h2>

            <div className="grid gap-6 md:grid-cols-2">
              <div className="space-y-4">
                <div>
                  <label className="text-foreground dark:text-dark-foreground mb-2 block text-sm font-medium">
                    {t("home_price")}
                  </label>
                  <input
                    type="number"
                    value={homePrice}
                    onChange={(e) => setHomePrice(e.target.value)}
                    className="text-foreground dark:text-dark-foreground w-full rounded-lg border border-gray-300 bg-white p-3 dark:border-gray-600 dark:bg-gray-800"
                    placeholder="400,000"
                  />
                </div>

                <div>
                  <label className="text-foreground dark:text-dark-foreground mb-2 block text-sm font-medium">
                    {t("down_payment")}
                  </label>
                  <input
                    type="number"
                    value={downPayment}
                    onChange={(e) => setDownPayment(e.target.value)}
                    className="text-foreground dark:text-dark-foreground w-full rounded-lg border border-gray-300 bg-white p-3 dark:border-gray-600 dark:bg-gray-800"
                    placeholder="80,000"
                  />
                </div>

                <div>
                  <label className="text-foreground dark:text-dark-foreground mb-2 block text-sm font-medium">
                    {t("interest_rate")}
                  </label>
                  <input
                    type="number"
                    step="0.01"
                    value={interestRate}
                    onChange={(e) => setInterestRate(e.target.value)}
                    className="text-foreground dark:text-dark-foreground w-full rounded-lg border border-gray-300 bg-white p-3 dark:border-gray-600 dark:bg-gray-800"
                    placeholder="6.50"
                  />
                </div>

                <div>
                  <label className="text-foreground dark:text-dark-foreground mb-2 block text-sm font-medium">
                    {t("loan_term_years")}
                  </label>
                  <select
                    value={loanTerm}
                    onChange={(e) => setLoanTerm(e.target.value)}
                    className="text-foreground dark:text-dark-foreground w-full rounded-lg border border-gray-300 bg-white p-3 dark:border-gray-600 dark:bg-gray-800"
                  >
                    <option value="15">{t("15_years")}</option>
                    <option value="20">{t("20_years")}</option>
                    <option value="25">{t("25_years")}</option>
                    <option value="30">{t("30_years")}</option>
                  </select>
                </div>
              </div>

              <div className="space-y-4">
                <div>
                  <label className="text-foreground dark:text-dark-foreground mb-2 block text-sm font-medium">
                    {t("monthly_property_tax")}
                  </label>
                  <input
                    type="number"
                    value={propertyTax}
                    onChange={(e) => setPropertyTax(e.target.value)}
                    className="text-foreground dark:text-dark-foreground w-full rounded-lg border border-gray-300 bg-white p-3 dark:border-gray-600 dark:bg-gray-800"
                    placeholder="500"
                  />
                </div>

                <div>
                  <label className="text-foreground dark:text-dark-foreground mb-2 block text-sm font-medium">
                    {t("monthly_home_insurance")}
                  </label>
                  <input
                    type="number"
                    value={homeInsurance}
                    onChange={(e) => setHomeInsurance(e.target.value)}
                    className="text-foreground dark:text-dark-foreground w-full rounded-lg border border-gray-300 bg-white p-3 dark:border-gray-600 dark:bg-gray-800"
                    placeholder="150"
                  />
                </div>

                <div>
                  <label className="text-foreground dark:text-dark-foreground mb-2 block text-sm font-medium">
                    {t("monthly_pmi")}
                  </label>
                  <input
                    type="number"
                    value={pmi}
                    onChange={(e) => setPmi(e.target.value)}
                    className="text-foreground dark:text-dark-foreground w-full rounded-lg border border-gray-300 bg-white p-3 dark:border-gray-600 dark:bg-gray-800"
                    placeholder="200"
                  />
                  <p className="mt-1 text-xs text-gray-500">
                    {t("required_if_down_payment_is_less_than")}
                  </p>
                </div>
              </div>
            </div>

            {payment && (
              <div className="mt-8 grid gap-6 md:grid-cols-2">
                <div className="rounded-lg bg-blue-50 p-4 dark:bg-blue-900/20">
                  <h3 className="mb-3 font-semibold text-blue-800 dark:text-blue-300">
                    {t("payment_breakdown")}
                  </h3>
                  <div className="space-y-2 text-sm">
                    <div className="flex justify-between">
                      <span>{t("principal_interest")}</span>
                      <span className="font-semibold">
                        ${payment.principalInterest.toFixed(0)}
                      </span>
                    </div>
                    <div className="flex justify-between">
                      <span>{t("property_tax")}</span>
                      <span className="font-semibold">
                        ${payment.propertyTax.toFixed(0)}
                      </span>
                    </div>
                    <div className="flex justify-between">
                      <span>{t("insurance")}</span>
                      <span className="font-semibold">
                        ${payment.insurance.toFixed(0)}
                      </span>
                    </div>
                    <div className="flex justify-between">
                      <span>{t("pmi")}</span>
                      <span className="font-semibold">
                        ${payment.pmi.toFixed(0)}
                      </span>
                    </div>
                    <hr className="my-2 border-blue-200 dark:border-blue-700" />
                    <div className="flex justify-between text-base font-bold">
                      <span>{t("total_monthly_payment")}</span>
                      <span className="text-blue-600 dark:text-blue-400">
                        ${payment.total.toFixed(0)}
                      </span>
                    </div>
                  </div>
                </div>

                <div className="rounded-lg bg-green-50 p-4 dark:bg-green-900/20">
                  <h3 className="mb-3 font-semibold text-green-800 dark:text-green-300">
                    {t("loan_details")}
                  </h3>
                  <div className="space-y-2 text-sm">
                    <div className="flex justify-between">
                      <span>{t("home_price_2")}</span>
                      <span className="font-semibold">
                        ${parseFloat(homePrice).toLocaleString()}
                      </span>
                    </div>
                    <div className="flex justify-between">
                      <span>{t("down_payment_2")}</span>
                      <span className="font-semibold">
                        ${parseFloat(downPayment || "0").toLocaleString()}
                      </span>
                    </div>
                    <div className="flex justify-between">
                      <span>{t("loan_amount")}</span>
                      <span className="font-semibold">
                        ${payment.loanAmount.toLocaleString()}
                      </span>
                    </div>
                    <div className="flex justify-between">
                      <span>{t("interest_rate_2")}</span>
                      <span className="font-semibold">{interestRate}%</span>
                    </div>
                    <div className="flex justify-between">
                      <span>{t("loan_term")}</span>
                      <span className="font-semibold">{t.rich("years", [], { loanTerm })}</span>
                    </div>
                    <hr className="my-2 border-green-200 dark:border-green-700" />
                    <div className="flex justify-between text-base">
                      <span>{t("down_payment_3")}</span>
                      <span className="font-bold text-green-600 dark:text-green-400">
                        {(
                          (parseFloat(downPayment || "0") /
                            parseFloat(homePrice)) *
                          100
                        ).toFixed(1)}
                        %
                      </span>
                    </div>
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* Current Mortgage Rates */}
          <div className="mb-12">
            <h2 className="text-foreground dark:text-dark-foreground mb-6 text-center text-2xl font-bold">
              {t("current_mortgage_rates_september_2025")}
            </h2>
            <CurrentMortgageRates />
          </div>

          {/* AI-Optimized Content Blocks */}
          <div className="mt-12 space-y-8">
            <KeyTakeaways
              title={t("house_payment_calculation_key_takeaways")}
              points={[
                t("your_total_house_payment_piti_includes_principal_2"),
                t("principal_and_interest_make_up_the_largest"),
                t("property_taxes_and_insurance_vary_significantly"),
                t("pmi_is_required_if_you_put_less"),
                t("a_larger_down_payment_reduces_your_monthly"),
                t("current_mortgage_rates_in_september_2025_are"),
              ]}
            />

            <QuickFacts
              title={t("house_payment_quick_facts")}
              facts={[
                {
                  label: t("rule_of_thumb"),
                  value: t("28_of_gross_income"),
                  description: t("maximum_housing_payment_most_lenders_recommend"),
                },
                {
                  label: t("average_us_home_price"),
                  value: "$420,000",
                  description: t("national_median_as_of_september_2025"),
                },
                {
                  label: t("pmi_cost"),
                  value: t("0_3_1_5_annually"),
                  description:
                    t("of_loan_amount_paid_monthly_until_20"),
                },
                {
                  label: t("property_tax_average"),
                  value: t("1_1_annually"),
                  description:
                    t("national_average_varies_significantly_by_state"),
                },
              ]}
            />

            <AtAGlance
              title={t("house_payment_components_at_a_glance")}
              items={[
                {
                  category: t("principal_interest_p_i"),
                  details:
                    t("loan_payment_that_builds_equity_calculated_using"),
                },
                {
                  category: t("property_tax_t"),
                  details:
                    t("local_government_tax_based_on_assessed_home"),
                },
                {
                  category: t("insurance_i"),
                  details:
                    t("homeowners_insurance_protecting_against_damage"),
                },
                {
                  category: t("pmi_if_applicable"),
                  details:
                    t("private_mortgage_insurance_required_with_less"),
                },
                {
                  category: t("additional_costs"),
                  details:
                    t("hoa_fees_utilities_maintenance_not_included_in"),
                },
              ]}
            />

            <FinancialTips
              title={t("smart_strategies_to_lower_your_house_payment")}
              level="beginner"
              tips={[
                t("save_for_a_larger_down_payment_to"),
                t("shop_around_with_multiple_lenders_to_find"),
                t("consider_a_15_year_loan_if_you"),
                t("buy_in_areas_with_lower_property_taxes"),
                t("improve_your_credit_score_before_applying_to"),
                t("consider_buying_points_to_reduce_your_interest"),
              ]}
            />
          </div>

          {/* Call to Action */}
          <div className="mt-12 rounded-xl bg-gradient-to-r from-green-500 to-blue-500 p-6 text-center text-white">
            <h2 className="mb-4 text-2xl font-bold">
              {t("ready_to_calculate_your_mortgage")}
            </h2>
            <p className="mb-6">
              {t("get_a_detailed_breakdown_of_your_potential")}
            </p>
            <div className="space-x-4">
              <LocalizedAnchor
                href="/calculators/mortgage-calculator"
                className="inline-block rounded-lg bg-white px-6 py-3 font-semibold text-green-600 transition-colors hover:bg-gray-100"
              >
                {t("detailed_mortgage_calculator")}
              </LocalizedAnchor>
              <LocalizedAnchor
                href="/guides/how-to-calculate-debt-to-income-ratio"
                className="inline-block rounded-lg border border-white bg-green-600 px-6 py-3 font-semibold text-white transition-colors hover:bg-green-700"
              >
                {t("check_dti_ratio")}
              </LocalizedAnchor>
            </div>
          </div>

          <RelatedResources
            className="mt-12"
            title={t("related_guides_and_calculators")}
            resources={getRelatedResourcesForGuide(
              "/guides/what-will-my-house-payment-be",
            )}
          />
        </div>
      </div>
    </AmbientHaloLayout>
  );
}
