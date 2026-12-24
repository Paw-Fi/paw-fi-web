import React from "react";

import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { useLocalized, useLocalizedPath, useT } from "@/i18n/react";

export interface RelatedResource {
  href: string;
  title: string;
  description?: string;
  kind?: "Guide" | "Calculator" | "Question";
}

interface RelatedResourcesProps {
  title?: string;
  resources: RelatedResource[];
  className?: string;
}

export function RelatedResources({
  title: titleProp,
  resources,
  className = "",
}: RelatedResourcesProps) {
  const t = useT("seo");
  const localizedPath = useLocalizedPath();
  const items = useLocalized(resources);
  const title = titleProp ?? t("related_resources");
  if (!items.length) return null;

  return (
    <section className={className} aria-labelledby="related-resources-title">
      <div className="mb-4">
        <h2
          id="related-resources-title"
          className="text-foreground text-xl font-bold"
        >
          {title}
        </h2>
        <p className="text-muted-foreground mt-1 text-sm">
          {t("helpful_next_steps_guides_calculators_and")}
        </p>
      </div>

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {items.map((resource) => (
          <a
            key={resource.href}
            href={localizedPath(resource.href)}
            className="group block"
          >
            <Card className="group-hover:border-primary/50 h-full transition-colors">
              <CardHeader className="gap-2">
                <div className="flex items-center justify-between gap-3">
                  <CardTitle className="text-base">{resource.title}</CardTitle>
                  {resource.kind ? (
                    <span className="text-muted-foreground border-subtle-border rounded-full border px-2 py-0.5 text-xs">
                      {t(`kind_${resource.kind.toLowerCase()}`)}
                    </span>
                  ) : null}
                </div>
                {resource.description ? (
                  <CardDescription>{resource.description}</CardDescription>
                ) : null}
              </CardHeader>
              <CardContent className="pt-0">
                <span className="text-primary text-sm font-medium">{t("open")}</span>
              </CardContent>
            </Card>
          </a>
        ))}
      </div>
    </section>
  );
}

interface RelatedForQuestionInput {
  questionSlug: string;
  keywords?: string;
  category?: string;
}

function hasAny(haystack: string, needles: string[]) {
  const value = haystack.toLowerCase();
  return needles.some((needle) => value.includes(needle));
}

function uniqueByHref(resources: RelatedResource[]) {
  const seen = new Set<string>();
  const result: RelatedResource[] = [];

  for (const resource of resources) {
    if (seen.has(resource.href)) continue;
    seen.add(resource.href);
    result.push(resource);
  }

  return result;
}

export function getRelatedResourcesForQuestion({
  questionSlug,
  keywords,
  category,
}: RelatedForQuestionInput): RelatedResource[] {
  const haystack = `${questionSlug} ${keywords ?? ""} ${category ?? ""}`;

  const base: RelatedResource[] = [
    {
      href: "/questions",
      title: "t:seo.browse_more_financial_questions",
      description: "t:seo.explore_related_topics_by_category",
      kind: "Question",
    },
    {
      href: "/calculators",
      title: "t:seo.try_a_financial_calculator",
      description: "t:seo.run_quick_numbers_for_your_situation",
      kind: "Calculator",
    },
  ];

  const related: RelatedResource[] = [];

  if (
    hasAny(haystack, ["emergency", "emergency-fund", "rainy", "safety net"])
  ) {
    related.push(
      {
        href: "/guides/how-to-calculate-emergency-fund",
        title: "t:seo.how_to_calculate_your_emergency_fund",
        description: "t:seo.pick_a_target_amount_and_timeline",
        kind: "Guide",
      },
      {
        href: "/calculators/saving-goals-calculator",
        title: "t:seo.savings_goal_calculator",
        description: "t:seo.turn_your_goal_into_a_monthly_plan",
        kind: "Calculator",
      },
    );
  }

  if (hasAny(haystack, ["mortgage", "house", "home", "rent", "buy"])) {
    related.push(
      {
        href: "/guides/how-much-house-can-i-afford",
        title: "t:seo.how_much_house_can_i_afford",
        description: "t:seo.work_from_income_debts_and_down_payment",
        kind: "Guide",
      },
      {
        href: "/calculators/mortgage-calculator",
        title: "t:seo.mortgage_calculator",
        description: "t:seo.estimate_monthly_payment_and_total_cost",
        kind: "Calculator",
      },
    );
  }

  if (hasAny(haystack, ["dti", "debt-to-income", "debt to income"])) {
    related.push(
      {
        href: "/guides/how-to-calculate-debt-to-income-ratio",
        title: "t:seo.how_to_calculate_debt_to_income_dti",
        description: "t:seo.understand_what_lenders_look_at",
        kind: "Guide",
      },
      {
        href: "/calculators/mortgage-calculator",
        title: "t:seo.mortgage_calculator",
        description: "t:seo.see_how_loan_terms_affect_affordability",
        kind: "Calculator",
      },
    );
  }

  if (hasAny(haystack, ["net-worth", "net worth"])) {
    related.push({
      href: "/guides/how-to-calculate-net-worth",
      title: "t:seo.how_to_calculate_your_net_worth",
      description: "t:seo.assets_minus_liabilities_step_by_step",
      kind: "Guide",
    });
  }

  if (hasAny(haystack, ["retire", "retirement", "401k", "ira", "roth"])) {
    related.push(
      {
        href: "/guides/how-much-do-i-need-to-retire",
        title: "t:seo.how_much_do_i_need_to_retire",
        description: "t:seo.estimate_a_target_and_savings_rate",
        kind: "Guide",
      },
      {
        href: "/calculators/retirement-calculator",
        title: "t:seo.retirement_calculator",
        description: "t:seo.project_contributions_and_balances_over_time",
        kind: "Calculator",
      },
      {
        href: "/guides/401k-vs-ira-complete-comparison",
        title: "t:seo.401_k_vs_ira",
        description: "t:seo.compare_account_types_and_tradeoffs",
        kind: "Guide",
      },
    );
  }

  if (
    hasAny(haystack, ["invest", "portfolio", "compound", "etf", "index fund"])
  ) {
    related.push(
      {
        href: "/guides/complete-beginner-guide-to-investing",
        title: "t:seo.beginner_guide_to_investing",
        description: "t:seo.core_concepts_and_common_starting_points",
        kind: "Guide",
      },
      {
        href: "/calculators/investment-calculator",
        title: "t:seo.investment_calculator",
        description: "t:seo.model_contributions_time_horizon_and_return_rate",
        kind: "Calculator",
      },
      {
        href: "/calculators/compound-calculator",
        title: "t:seo.compound_interest_calculator",
        description: "t:seo.see_growth_from_compounding_over_time",
        kind: "Calculator",
      },
    );
  }

  if (hasAny(haystack, ["take-home", "take home", "paycheck", "salary"])) {
    related.push({
      href: "/guides/how-to-calculate-take-home-pay",
      title: "t:seo.how_to_calculate_take_home_pay",
      description: "t:seo.estimate_net_pay_after_taxes_and_deductions",
      kind: "Guide",
    });
  }

  if (hasAny(haystack, ["savings", "saving", "goal", "down payment"])) {
    related.push(
      {
        href: "/guides/when-will-i-reach-my-savings-goal",
        title: "t:seo.when_will_i_reach_my_savings_goal",
        description: "t:seo.timeline_planning_for_big_purchases",
        kind: "Guide",
      },
      {
        href: "/calculators/saving-goals-calculator",
        title: "t:seo.savings_goal_calculator",
        description: "t:seo.build_a_plan_from_your_target_amount",
        kind: "Calculator",
      },
    );
  }

  return uniqueByHref([...related, ...base]);
}

export function getRelatedResourcesForGuide(
  guidePath: string,
): RelatedResource[] {
  const key = guidePath.startsWith("/guides/")
    ? guidePath
    : `/guides/${guidePath}`;

  const related: Record<string, RelatedResource[]> = {
    "/guides/how-to-calculate-emergency-fund": [
      {
        href: "/calculators/saving-goals-calculator",
        title: "t:seo.savings_goal_calculator",
        description: "t:seo.create_a_monthly_savings_plan",
        kind: "Calculator",
      },
      {
        href: "/calculators/compound-calculator",
        title: "t:seo.compound_interest_calculator",
        description: "t:seo.estimate_growth_while_you_save",
        kind: "Calculator",
      },
      {
        href: "/questions/emergency-fund-amount",
        title: "t:seo.how_much_should_i_have_in_my",
        description: "t:seo.a_related_question_with_a_quick_explanation",
        kind: "Question",
      },
    ],
    "/guides/how-much-house-can-i-afford": [
      {
        href: "/calculators/mortgage-calculator",
        title: "t:seo.mortgage_calculator",
        description: "t:seo.estimate_monthly_payments",
        kind: "Calculator",
      },
      {
        href: "/guides/what-will-my-house-payment-be",
        title: "t:seo.what_will_my_house_payment_be",
        description: "t:seo.a_deeper_walkthrough_of_payment_components",
        kind: "Guide",
      },
      {
        href: "/questions/housing-market-rent-vs-buy",
        title: "t:seo.rent_vs_buy",
        description: "t:seo.a_related_question_about_tradeoffs",
        kind: "Question",
      },
    ],
    "/guides/how-to-calculate-debt-to-income-ratio": [
      {
        href: "/calculators/mortgage-calculator",
        title: "t:seo.mortgage_calculator",
        description: "t:seo.see_how_payments_affect_dti",
        kind: "Calculator",
      },
      {
        href: "/questions/how-to-get-out-of-credit-card-debt-fast",
        title: "t:seo.how_to_get_out_of_credit_card",
        description: "t:seo.a_related_question_with_practical_steps",
        kind: "Question",
      },
    ],
    "/guides/how-to-calculate-net-worth": [
      {
        href: "/questions/how-to-calculate-my-net-worth",
        title: "t:seo.how_to_calculate_my_net_worth",
        description: "t:seo.a_related_question_with_quick_guidance",
        kind: "Question",
      },
      {
        href: "/calculators/retirement-calculator",
        title: "t:seo.retirement_calculator",
        description: "t:seo.connect_your_net_worth_to_long_term",
        kind: "Calculator",
      },
    ],
    "/guides/how-to-calculate-take-home-pay": [
      {
        href: "/questions/remote-work-financial-planning",
        title: "t:seo.remote_work_taxes_and_deductions",
        description: "t:seo.a_related_question_about_taxes",
        kind: "Question",
      },
      {
        href: "/calculators/saving-goals-calculator",
        title: "t:seo.savings_goal_calculator",
        description: "t:seo.plan_savings_from_your_net_pay",
        kind: "Calculator",
      },
    ],
    "/guides/when-will-i-reach-my-savings-goal": [
      {
        href: "/calculators/saving-goals-calculator",
        title: "t:seo.savings_goal_calculator",
        description: "t:seo.find_the_monthly_amount_to_hit_your",
        kind: "Calculator",
      },
      {
        href: "/calculators/compound-calculator",
        title: "t:seo.compound_interest_calculator",
        description: "t:seo.model_growth_with_compounding",
        kind: "Calculator",
      },
      {
        href: "/questions/house-down-payment-savings",
        title: "t:seo.how_to_save_for_a_down_payment",
        description: "t:seo.a_related_question_for_homebuyers",
        kind: "Question",
      },
    ],
    "/guides/how-much-do-i-need-to-retire": [
      {
        href: "/calculators/retirement-calculator",
        title: "t:seo.retirement_calculator",
        description: "t:seo.project_savings_over_time",
        kind: "Calculator",
      },
      {
        href: "/guides/401k-vs-ira-complete-comparison",
        title: "t:seo.401_k_vs_ira",
        description: "t:seo.choose_account_types_for_your_plan",
        kind: "Guide",
      },
      {
        href: "/questions/how-to-retire-early-fire",
        title: "t:seo.how_to_retire_early_fire",
        description: "t:seo.a_related_question_on_early_retirement",
        kind: "Question",
      },
    ],
    "/guides/complete-beginner-guide-to-investing": [
      {
        href: "/calculators/investment-calculator",
        title: "t:seo.investment_calculator",
        description: "t:seo.model_contributions_and_return_assumptions",
        kind: "Calculator",
      },
      {
        href: "/calculators/compound-calculator",
        title: "t:seo.compound_interest_calculator",
        description: "t:seo.see_compounding_in_action",
        kind: "Calculator",
      },
      {
        href: "/questions/how-to-start-investing-100-dollars",
        title: "t:seo.how_to_start_investing_with_100",
        description: "t:seo.a_related_beginner_question",
        kind: "Question",
      },
    ],
    "/guides/401k-vs-ira-complete-comparison": [
      {
        href: "/calculators/retirement-calculator",
        title: "t:seo.retirement_calculator",
        description: "t:seo.compare_savings_scenarios",
        kind: "Calculator",
      },
      {
        href: "/questions/roth-ira-vs-traditional-ira",
        title: "t:seo.roth_ira_vs_traditional_ira",
        description: "t:seo.a_related_question_on_account_selection",
        kind: "Question",
      },
    ],
    "/guides/what-will-my-house-payment-be": [
      {
        href: "/calculators/mortgage-calculator",
        title: "t:seo.mortgage_calculator",
        description: "t:seo.estimate_a_payment_breakdown",
        kind: "Calculator",
      },
      {
        href: "/guides/how-much-house-can-i-afford",
        title: "t:seo.how_much_house_can_i_afford",
        description: "t:seo.connect_payment_to_affordability",
        kind: "Guide",
      },
    ],
    "/guides/should-i-pay-off-debt-or-save-first": [
      {
        href: "/calculators/compound-calculator",
        title: "t:seo.compound_interest_calculator",
        description: "t:seo.compare_growth_vs_payoff_scenarios",
        kind: "Calculator",
      },
      {
        href: "/questions/how-to-get-out-of-credit-card-debt-fast",
        title: "t:seo.how_to_get_out_of_credit_card",
        description: "t:seo.a_related_question_on_debt_payoff_strategy",
        kind: "Question",
      },
    ],
    "/guides/financial-terms-glossary": [
      {
        href: "/calculators/compound-calculator",
        title: "t:seo.compound_interest_calculator",
        description: "t:seo.try_a_concept_from_the_glossary",
        kind: "Calculator",
      },
      {
        href: "/questions/how-to-calculate-my-net-worth",
        title: "t:seo.how_to_calculate_my_net_worth",
        description: "t:seo.put_terms_into_practice",
        kind: "Question",
      },
    ],
  };

  return (
    related[key] ?? [
      {
        href: "/questions",
        title: "t:seo.browse_financial_questions",
        description: "t:seo.explore_related_topics_by_category",
        kind: "Question",
      },
      {
        href: "/calculators",
        title: "t:seo.try_a_financial_calculator",
        description: "t:seo.run_quick_numbers_for_your_situation",
        kind: "Calculator",
      },
    ]
  );
}

export function getRelatedResourcesForCalculator(
  calculatorPath: string,
): RelatedResource[] {
  const key = calculatorPath.startsWith("/calculators/")
    ? calculatorPath
    : `/calculators/${calculatorPath}`;

  const related: Record<string, RelatedResource[]> = {
    "/calculators/mortgage-calculator": [
      {
        href: "/guides/how-much-house-can-i-afford",
        title: "t:seo.how_much_house_can_i_afford",
        description: "t:seo.affordability_rules_and_inputs_to_consider",
        kind: "Guide",
      },
      {
        href: "/guides/what-will-my-house-payment-be",
        title: "t:seo.what_will_my_house_payment_be",
        description: "t:seo.understand_principal_interest_taxes_and",
        kind: "Guide",
      },
      {
        href: "/questions/housing-market-rent-vs-buy",
        title: "t:seo.rent_vs_buy",
        description: "t:seo.a_related_question_on_tradeoffs",
        kind: "Question",
      },
    ],
    "/calculators/compound-calculator": [
      {
        href: "/guides/complete-beginner-guide-to-investing",
        title: "t:seo.beginner_guide_to_investing",
        description: "t:seo.core_investing_concepts",
        kind: "Guide",
      },
      {
        href: "/calculators/investment-calculator",
        title: "t:seo.investment_calculator",
        description: "t:seo.model_contributions_and_scenarios",
        kind: "Calculator",
      },
      {
        href: "/questions/how-to-start-investing-100-dollars",
        title: "t:seo.how_to_start_investing_with_100",
        description: "t:seo.a_related_beginner_question",
        kind: "Question",
      },
    ],
    "/calculators/investment-calculator": [
      {
        href: "/guides/complete-beginner-guide-to-investing",
        title: "t:seo.beginner_guide_to_investing",
        description: "t:seo.get_the_basics_before_choosing_inputs",
        kind: "Guide",
      },
      {
        href: "/calculators/compound-calculator",
        title: "t:seo.compound_interest_calculator",
        description: "t:seo.model_simple_compounding",
        kind: "Calculator",
      },
      {
        href: "/questions/how-to-start-investing-100-dollars",
        title: "t:seo.how_to_start_investing_with_100",
        description: "t:seo.a_related_beginner_question",
        kind: "Question",
      },
    ],
    "/calculators/retirement-calculator": [
      {
        href: "/guides/how-much-do-i-need-to-retire",
        title: "t:seo.how_much_do_i_need_to_retire",
        description: "t:seo.common_starting_points_and_assumptions",
        kind: "Guide",
      },
      {
        href: "/guides/401k-vs-ira-complete-comparison",
        title: "t:seo.401_k_vs_ira",
        description: "t:seo.how_account_types_differ",
        kind: "Guide",
      },
      {
        href: "/questions/how-to-retire-early-fire",
        title: "t:seo.how_to_retire_early_fire",
        description: "t:seo.a_related_question_on_early_retirement",
        kind: "Question",
      },
    ],
    "/calculators/saving-goals-calculator": [
      {
        href: "/guides/when-will-i-reach-my-savings-goal",
        title: "t:seo.when_will_i_reach_my_savings_goal",
        description: "t:seo.plan_your_timeline_and_monthly_amount",
        kind: "Guide",
      },
      {
        href: "/guides/how-to-calculate-emergency-fund",
        title: "t:seo.how_to_calculate_your_emergency_fund",
        description: "t:seo.pick_a_target_amount_and_timeline",
        kind: "Guide",
      },
      {
        href: "/questions/emergency-fund-amount",
        title: "t:seo.how_much_should_i_have_in_my",
        description: "t:seo.a_related_question_about_target_size",
        kind: "Question",
      },
    ],
    "/calculators/auto-loan-calculator": [
      {
        href: "/guides/how-to-calculate-debt-to-income-ratio",
        title: "t:seo.how_to_calculate_debt_to_income_dti",
        description: "t:seo.understand_what_lenders_look_at",
        kind: "Guide",
      },
      {
        href: "/calculators/compound-calculator",
        title: "t:seo.compound_interest_calculator",
        description: "t:seo.compare_financing_vs_saving",
        kind: "Calculator",
      },
      {
        href: "/questions/how-to-get-out-of-credit-card-debt-fast",
        title: "t:seo.how_to_get_out_of_credit_card",
        description: "t:seo.a_related_question_on_debt_strategy",
        kind: "Question",
      },
    ],
  };

  return (
    related[key] ?? [
      {
        href: "/calculators",
        title: "t:seo.explore_calculators",
        description: "t:seo.browse_all_tools",
        kind: "Calculator",
      },
      {
        href: "/questions",
        title: "t:seo.browse_financial_questions",
        description: "t:seo.explore_related_topics",
        kind: "Question",
      },
    ]
  );
}
