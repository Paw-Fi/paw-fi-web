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

export const Route = createFileRoute("/guides/how-to-calculate-take-home-pay")({
  component: TakeHomePayGuide,
  head: ({ match }) => {
  const t = getT(match.context.locale, "guides_how-to-calculate-take-home-pay");
    const pageUrl = getCanonicalUrl("/guides/how-to-calculate-take-home-pay");
    const title = t("how_to_calculate_take_home_pay_calculator");
    const description =
      t("calculate_your_exact_take_home_pay_after");
    const keywords =
      t("take_home_pay_calculator_net_pay_calculator");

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

function TakeHomePayGuide() {
  const t = useT("guides_how-to-calculate-take-home-pay");
  const [grossSalary, setGrossSalary] = useState("");
  const [payFrequency, setPayFrequency] = useState("monthly");
  const [filingStatus, setFilingStatus] = useState("single");
  const [state, setState] = useState("no-tax");
  const [healthInsurance, setHealthInsurance] = useState("");
  const [retirement401k, setRetirement401k] = useState("");
  const [otherDeductions, setOtherDeductions] = useState("");

  const calculateTakeHomePay = () => {
    let grossAnnual = parseFloat(grossSalary);
    if (!grossAnnual) return null;

    // Convert to annual if needed
    if (payFrequency === "monthly") grossAnnual *= 12;
    if (payFrequency === "biweekly") grossAnnual *= 26;
    if (payFrequency === "weekly") grossAnnual *= 52;

    // Pre-tax deductions
    const retirement = parseFloat(retirement401k) || 0;
    const healthIns = parseFloat(healthInsurance) || 0;
    const otherPretax = parseFloat(otherDeductions) || 0;

    const annualRetirement =
      payFrequency === "annual"
        ? retirement
        : payFrequency === "monthly"
          ? retirement * 12
          : payFrequency === "biweekly"
            ? retirement * 26
            : retirement * 52;

    const annualHealthIns =
      payFrequency === "annual"
        ? healthIns
        : payFrequency === "monthly"
          ? healthIns * 12
          : payFrequency === "biweekly"
            ? healthIns * 26
            : healthIns * 52;

    const annualOtherPretax =
      payFrequency === "annual"
        ? otherPretax
        : payFrequency === "monthly"
          ? otherPretax * 12
          : payFrequency === "biweekly"
            ? otherPretax * 26
            : otherPretax * 52;

    const totalPretaxDeductions =
      annualRetirement + annualHealthIns + annualOtherPretax;
    const taxableIncome = grossAnnual - totalPretaxDeductions;

    // FICA taxes (Social Security + Medicare)
    const socialSecurityTax = Math.min(taxableIncome * 0.062, 176400 * 0.062); // 2025 SS wage base
    const medicareTax = taxableIncome * 0.0145;
    const additionalMedicareTax = Math.max(
      0,
      (taxableIncome - (filingStatus === "married" ? 250000 : 200000)) * 0.009,
    );

    // Federal income tax (simplified brackets for 2025)
    let federalTax = 0;
    const brackets =
      filingStatus === "single"
        ? [
            [0, 0.1],
            [11600, 0.12],
            [47150, 0.22],
            [100525, 0.24],
            [191675, 0.32],
            [243725, 0.35],
            [609350, 0.37],
          ]
        : [
            [0, 0.1],
            [23200, 0.12],
            [94300, 0.22],
            [201050, 0.24],
            [383350, 0.32],
            [487450, 0.35],
            [731200, 0.37],
          ];

    let remainingIncome = taxableIncome;
    for (let i = 0; i < brackets.length; i++) {
      const [threshold, rate] = brackets[i];
      const nextThreshold =
        i < brackets.length - 1 ? brackets[i + 1][0] : Infinity;

      if (remainingIncome > 0 && taxableIncome > threshold) {
        const taxableAtThisBracket = Math.min(
          remainingIncome,
          nextThreshold - threshold,
        );
        federalTax += taxableAtThisBracket * rate;
        remainingIncome -= taxableAtThisBracket;
      }
    }

    // State tax (simplified - using average rates)
    const stateTaxRates = {
      "no-tax": 0,
      "low-tax": 0.03,
      "medium-tax": 0.06,
      "high-tax": 0.1,
    };
    const stateTax =
      taxableIncome * (stateTaxRates[state as keyof typeof stateTaxRates] || 0);

    // Total taxes
    const totalTaxes =
      federalTax +
      stateTax +
      socialSecurityTax +
      medicareTax +
      additionalMedicareTax;

    // Net pay
    const annualTakeHome = grossAnnual - totalPretaxDeductions - totalTaxes;

    // Convert back to pay frequency
    const takeHomeAmount =
      payFrequency === "annual"
        ? annualTakeHome
        : payFrequency === "monthly"
          ? annualTakeHome / 12
          : payFrequency === "biweekly"
            ? annualTakeHome / 26
            : annualTakeHome / 52;

    const grossAmount = parseFloat(grossSalary);

    return {
      grossPay: grossAmount,
      pretaxDeductions:
        payFrequency === "annual"
          ? totalPretaxDeductions
          : payFrequency === "monthly"
            ? totalPretaxDeductions / 12
            : payFrequency === "biweekly"
              ? totalPretaxDeductions / 26
              : totalPretaxDeductions / 52,
      federalTax:
        payFrequency === "annual"
          ? federalTax
          : payFrequency === "monthly"
            ? federalTax / 12
            : payFrequency === "biweekly"
              ? federalTax / 26
              : federalTax / 52,
      stateTax:
        payFrequency === "annual"
          ? stateTax
          : payFrequency === "monthly"
            ? stateTax / 12
            : payFrequency === "biweekly"
              ? stateTax / 26
              : stateTax / 52,
      socialSecurityTax:
        payFrequency === "annual"
          ? socialSecurityTax
          : payFrequency === "monthly"
            ? socialSecurityTax / 12
            : payFrequency === "biweekly"
              ? socialSecurityTax / 26
              : socialSecurityTax / 52,
      medicareTax:
        payFrequency === "annual"
          ? medicareTax + additionalMedicareTax
          : payFrequency === "monthly"
            ? (medicareTax + additionalMedicareTax) / 12
            : payFrequency === "biweekly"
              ? (medicareTax + additionalMedicareTax) / 26
              : (medicareTax + additionalMedicareTax) / 52,
      totalDeductions: grossAmount - takeHomeAmount,
      takeHomePay: takeHomeAmount,
      effectiveTaxRate: (totalTaxes / grossAnnual) * 100,
      annualTakeHome,
      annualGross: grossAnnual,
    };
  };

  const calculation = calculateTakeHomePay();

  const getEffectiveRateCategory = (rate: number) => {
    if (rate <= 15)
      return {
        category: t("low_tax_burden"),
        color: "text-green-600 dark:text-green-400",
        description: t("favorable_tax_situation"),
      };
    if (rate <= 22)
      return {
        category: t("moderate_tax_burden"),
        color: "text-yellow-600 dark:text-yellow-400",
        description: t("typical_tax_rate"),
      };
    if (rate <= 30)
      return {
        category: t("high_tax_burden"),
        color: "text-orange-600 dark:text-orange-400",
        description: t("consider_tax_optimization_strategies"),
      };
    return {
      category: t("very_high_tax_burden"),
      color: "text-red-600 dark:text-red-400",
      description: t("tax_planning_recommended"),
    };
  };

  return (
    <AmbientHaloLayout>
      {/* HowTo Schema for Take-Home Pay Calculation */}
      <StructuredData
        type="howto"
        data={{
          name: t("how_to_calculate_your_take_home_pay"),
          description:
            t("step_by_step_guide_to_calculating_net"),
          totalTime: "PT15M",
          estimatedCost: {
            currency: "USD",
            value: "0",
          },
          steps: [
            {
              name: t("start_with_gross_pay"),
              text: t("begin_with_your_gross_salary_before_any"),
            },
            {
              name: t("subtract_pre_tax_deductions"),
              text: t("deduct_401k_contributions_health_insurance"),
            },
            {
              name: t("calculate_federal_income_tax"),
              text: t("apply_federal_tax_brackets_based_on_your"),
            },
            {
              name: t("add_fica_and_state_taxes"),
              text: t("calculate_social_security_6_2_medicare_1"),
            },
            {
              name: t("calculate_net_pay"),
              text: t("subtract_all_taxes_and_deductions_from_gross"),
            },
          ],
        }}
      />

      {/* FAQ Schema */}
      <StructuredData
        type="faq"
        data={[
          {
            question: t("how_do_i_calculate_my_take_home"),
            answer:
              t("start_with_gross_salary_subtract_pre_tax"),
          },
          {
            question: t("what_percentage_of_my_salary_will_i"),
            answer:
              t("most_people_take_home_70_80_of"),
          },
          {
            question: t("what_deductions_reduce_my_taxable_income"),
            answer:
              t("pre_tax_deductions_include_401k_contributions"),
          },
          {
            question: t("how_much_social_security_and_medicare_tax"),
            answer:
              t("you_pay_6_2_for_social_security"),
          },
          {
            question: t("do_i_pay_the_same_tax_rate"),
            answer:
              t("no_the_us_uses_progressive_tax_brackets"),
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
            {t("how_to_calculate_take_home_pay")}
          </h1>
          <p className="mb-6 text-center text-lg text-gray-700 dark:text-gray-300">
            {t("understand_exactly_how_much_youll_actually")}
          </p>

          {/* Content Attribution */}
          <div className="mb-8 border-t border-b border-gray-200 py-4 text-center text-sm text-gray-500 dark:border-gray-700 dark:text-gray-400">
            <p className="mb-1">
              {t.rich("last_updated_september_7_2025_reviewed_by", [<strong />, <strong />])}
            </p>
            <p>
              {t.rich("data_sources_irs_tax_tables_2025_social", [<strong />])}
            </p>
          </div>

          {/* Interactive Take-Home Pay Calculator */}
          <div className="mb-12 rounded-xl border border-gray-200 bg-white/50 p-6 backdrop-blur-sm dark:border-gray-700 dark:bg-slate-900/50">
            <h2 className="text-foreground dark:text-dark-foreground mb-6 text-center text-2xl font-bold">
              {t("take_home_pay_calculator")}
            </h2>

            <div className="grid gap-6 lg:grid-cols-2">
              <div className="space-y-4">
                <div>
                  <label className="text-foreground dark:text-dark-foreground mb-2 block text-sm font-medium">
                    {t("gross_salary_wage")}
                  </label>
                  <input
                    type="number"
                    value={grossSalary}
                    onChange={(e) => setGrossSalary(e.target.value)}
                    className="text-foreground dark:text-dark-foreground w-full rounded-lg border border-gray-300 bg-white p-3 dark:border-gray-600 dark:bg-gray-800"
                    placeholder="75000"
                  />
                </div>

                <div>
                  <label className="text-foreground dark:text-dark-foreground mb-2 block text-sm font-medium">
                    {t("pay_frequency")}
                  </label>
                  <select
                    value={payFrequency}
                    onChange={(e) => setPayFrequency(e.target.value)}
                    className="text-foreground dark:text-dark-foreground w-full rounded-lg border border-gray-300 bg-white p-3 dark:border-gray-600 dark:bg-gray-800"
                  >
                    <option value="annual">{t("annual")}</option>
                    <option value="monthly">{t("monthly")}</option>
                    <option value="biweekly">{t("bi_weekly")}</option>
                    <option value="weekly">{t("weekly")}</option>
                  </select>
                </div>

                <div>
                  <label className="text-foreground dark:text-dark-foreground mb-2 block text-sm font-medium">
                    {t("filing_status")}
                  </label>
                  <select
                    value={filingStatus}
                    onChange={(e) => setFilingStatus(e.target.value)}
                    className="text-foreground dark:text-dark-foreground w-full rounded-lg border border-gray-300 bg-white p-3 dark:border-gray-600 dark:bg-gray-800"
                  >
                    <option value="single">{t("single")}</option>
                    <option value="married">{t("married_filing_jointly")}</option>
                    <option value="head">{t("head_of_household")}</option>
                  </select>
                </div>

                <div>
                  <label className="text-foreground dark:text-dark-foreground mb-2 block text-sm font-medium">
                    {t("state_tax_level")}
                  </label>
                  <select
                    value={state}
                    onChange={(e) => setState(e.target.value)}
                    className="text-foreground dark:text-dark-foreground w-full rounded-lg border border-gray-300 bg-white p-3 dark:border-gray-600 dark:bg-gray-800"
                  >
                    <option value="no-tax">{t("no_state_income_tax")}</option>
                    <option value="low-tax">{t("low_tax_state_3")}</option>
                    <option value="medium-tax">{t("medium_tax_state_6")}</option>
                    <option value="high-tax">{t("high_tax_state_10")}</option>
                  </select>
                </div>
              </div>

              <div className="space-y-4">
                <h3 className="text-foreground dark:text-dark-foreground text-lg font-semibold">
                  {t("pre_tax_deductions")}
                </h3>

                <div>
                  <label className="text-foreground dark:text-dark-foreground mb-2 block text-sm font-medium">
                    {t("401k_contribution")}
                  </label>
                  <input
                    type="number"
                    value={retirement401k}
                    onChange={(e) => setRetirement401k(e.target.value)}
                    className="text-foreground dark:text-dark-foreground w-full rounded-lg border border-gray-300 bg-white p-3 dark:border-gray-600 dark:bg-gray-800"
                    placeholder="500"
                  />
                  <p className="mt-1 text-xs text-gray-500">{t("per_pay_period")}</p>
                </div>

                <div>
                  <label className="text-foreground dark:text-dark-foreground mb-2 block text-sm font-medium">
                    {t("health_insurance_premium")}
                  </label>
                  <input
                    type="number"
                    value={healthInsurance}
                    onChange={(e) => setHealthInsurance(e.target.value)}
                    className="text-foreground dark:text-dark-foreground w-full rounded-lg border border-gray-300 bg-white p-3 dark:border-gray-600 dark:bg-gray-800"
                    placeholder="200"
                  />
                  <p className="mt-1 text-xs text-gray-500">{t("per_pay_period")}</p>
                </div>

                <div>
                  <label className="text-foreground dark:text-dark-foreground mb-2 block text-sm font-medium">
                    {t("other_pre_tax_deductions")}
                  </label>
                  <input
                    type="number"
                    value={otherDeductions}
                    onChange={(e) => setOtherDeductions(e.target.value)}
                    className="text-foreground dark:text-dark-foreground w-full rounded-lg border border-gray-300 bg-white p-3 dark:border-gray-600 dark:bg-gray-800"
                    placeholder="100"
                  />
                  <p className="mt-1 text-xs text-gray-500">
                    {t("dental_vision_fsa_etc_per_pay_period")}
                  </p>
                </div>
              </div>
            </div>

            {calculation && (
              <div className="mt-8 grid gap-6 lg:grid-cols-2">
                <div className="rounded-lg bg-red-50 p-4 dark:bg-red-900/20">
                  <h3 className="mb-3 font-semibold text-red-800 dark:text-red-300">
                    {t("deductions_breakdown")}
                  </h3>
                  <div className="space-y-2 text-sm">
                    <div className="flex justify-between">
                      <span>{t("gross_pay")}</span>
                      <span className="font-semibold">
                        ${calculation.grossPay.toLocaleString()}
                      </span>
                    </div>
                    <div className="flex justify-between">
                      <span>{t("pre_tax_deductions_2")}</span>
                      <span className="font-semibold">
                        -${calculation.pretaxDeductions.toLocaleString()}
                      </span>
                    </div>
                    <div className="flex justify-between">
                      <span>{t("federal_income_tax")}</span>
                      <span className="font-semibold">
                        -${calculation.federalTax.toLocaleString()}
                      </span>
                    </div>
                    <div className="flex justify-between">
                      <span>{t("state_tax")}</span>
                      <span className="font-semibold">
                        -${calculation.stateTax.toLocaleString()}
                      </span>
                    </div>
                    <div className="flex justify-between">
                      <span>{t("social_security_6_2")}</span>
                      <span className="font-semibold">
                        -${calculation.socialSecurityTax.toLocaleString()}
                      </span>
                    </div>
                    <div className="flex justify-between">
                      <span>{t("medicare_1_45")}</span>
                      <span className="font-semibold">
                        -${calculation.medicareTax.toLocaleString()}
                      </span>
                    </div>
                  </div>
                </div>

                <div className="rounded-lg bg-green-50 p-4 dark:bg-green-900/20">
                  <h3 className="mb-3 font-semibold text-green-800 dark:text-green-300">
                    {t("net_pay_results")}
                  </h3>
                  <div className="space-y-2 text-sm">
                    <div className="mb-4 text-center">
                      <div className="text-3xl font-bold text-green-600 dark:text-green-400">
                        ${calculation.takeHomePay.toLocaleString()}
                      </div>
                      <p className="text-xs text-gray-600 dark:text-gray-400">
                        {t("take_home_pay_per_frequency", { frequency: t(`per_${payFrequency}`) })}
                      </p>
                    </div>

                    <div className="flex justify-between">
                      <span>{t("annual_take_home")}</span>
                      <span className="font-semibold">
                        ${calculation.annualTakeHome.toLocaleString()}
                      </span>
                    </div>
                    <div className="flex justify-between">
                      <span>{t("total_deductions")}</span>
                      <span className="font-semibold">
                        ${calculation.totalDeductions.toLocaleString()}
                      </span>
                    </div>
                    <div className="flex justify-between">
                      <span>{t("net_pay_percentage")}</span>
                      <span className="font-semibold">
                        {(
                          (calculation.takeHomePay / calculation.grossPay) *
                          100
                        ).toFixed(1)}
                        %
                      </span>
                    </div>
                    <hr className="my-2 border-green-200 dark:border-green-700" />
                    <div
                      className={`text-center ${getEffectiveRateCategory(calculation.effectiveTaxRate).color}`}
                    >
                      <div className="font-semibold">
                        {t.rich("effective_tax_rate", [], { effectiveTaxRate: calculation.effectiveTaxRate.toFixed(1) })}
                      </div>
                      <p className="mt-1 text-xs">
                        {
                          getEffectiveRateCategory(calculation.effectiveTaxRate)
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
              title={t("take_home_pay_calculation_key_takeaways")}
              points={[
                t("take_home_pay_is_gross_income_minus"),
                t("pre_tax_deductions_like_401k_and_health"),
                t("fica_taxes_social_security_6_2_medicare"),
                t("federal_income_tax_uses_progressive_brackets"),
                t("most_people_keep_70_80_of_gross"),
                t("state_tax_rates_vary_significantly_some_states"),
              ]}
            />

            <QuickFacts
              title={t("take_home_pay_quick_facts")}
              facts={[
                {
                  label: t("average_take_home"),
                  value: "75-78%",
                  description: t("percentage_of_gross_salary_most_people_keep"),
                },
                {
                  label: t("fica_tax_rate"),
                  value: "7.65%",
                  description: t("social_security_6_2_medicare_1_45"),
                },
                {
                  label: t("top_federal_rate_2025"),
                  value: "37%",
                  description: t("highest_marginal_tax_bracket_for_high_earners"),
                },
                {
                  label: t("states_with_no_income_tax"),
                  value: t("9_states"),
                  description:
                    t("alaska_florida_nevada_new_hampshire_south_dakota"),
                },
              ]}
            />

            <AtAGlance
              title={t("payroll_deductions_at_a_glance")}
              items={[
                {
                  category: t("pre_tax_deductions"),
                  details:
                    t("401k_contributions_health_dental_vision"),
                },
                {
                  category: t("federal_taxes"),
                  details:
                    t("income_tax_progressive_brackets_10_37_social"),
                },
                {
                  category: t("state_local_taxes"),
                  details:
                    t("state_income_tax_0_13_3_varies"),
                },
                {
                  category: t("post_tax_deductions"),
                  details:
                    t("roth_401k_contributions_union_dues_garnishments"),
                },
                {
                  category: t("optimization_strategies"),
                  details:
                    t("maximize_pre_tax_deductions_understand_tax"),
                },
              ]}
            />

            <FinancialTips
              title={t("smart_strategies_to_optimize_take_home_pay")}
              level="intermediate"
              tips={[
                t("maximize_pre_tax_deductions_like_401k"),
                t("use_fsa_or_hsa_accounts_for_medical"),
                t("consider_roth_vs_traditional_401k_based_on"),
                t("if_youre_getting_large_tax_refunds_adjust"),
                t("understand_how_bonuses_are_taxed_theyre_often"),
                t("factor_in_take_home_pay_changes_when"),
              ]}
            />
          </div>

          {/* Call to Action */}
          <div className="mt-12 rounded-xl bg-gradient-to-r from-indigo-500 to-purple-500 p-6 text-center text-white">
            <h2 className="mb-4 text-2xl font-bold">
              {t("plan_your_budget_with_accurate_take_home")}
            </h2>
            <p className="mb-6">
              {t("now_that_you_know_your_take_home")}
            </p>
            <div className="space-x-4">
              <LocalizedAnchor
                href="/budgeting-app"
                className="inline-block rounded-lg bg-white px-6 py-3 font-semibold text-indigo-600 transition-colors hover:bg-gray-100"
              >
                {t("budget_planning_tool")}
              </LocalizedAnchor>
              <LocalizedAnchor
                href="/guides/how-to-calculate-debt-to-income-ratio"
                className="inline-block rounded-lg border border-white bg-indigo-600 px-6 py-3 font-semibold text-white transition-colors hover:bg-indigo-700"
              >
                {t("dti_calculator")}
              </LocalizedAnchor>
            </div>
          </div>

          <RelatedResources
            className="mt-12"
            title={t("related_guides_and_calculators")}
            resources={getRelatedResourcesForGuide(
              "/guides/how-to-calculate-take-home-pay",
            )}
          />
        </div>
      </div>
    </AmbientHaloLayout>
  );
}
