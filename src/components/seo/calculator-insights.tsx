import React from 'react'
import { CalculatorResults, ComparisonInsight, ActionItems } from './results-enhancement'
import { useT } from "@/i18n/react";

// Example integration for Compound Interest Calculator
export function CompoundInterestInsights({ 
  principal, 
  rate, 
  years, 
  futureValue, 
  totalInterest 
}: {
  principal: number
  rate: number
  years: number
  futureValue: number
  totalInterest: number
}) {
  const t = useT("seo");
  // Calculate some contextual insights
  const monthlyContribution = 0 // This would come from the calculator
  const realRate = rate - 3 // Assuming 3% inflation
  const doubleTime = Math.log(2) / Math.log(1 + rate/100)
  
  // Determine status based on performance
  const getInterestStatus = (interest: number, principal: number) => {
    const multiple = interest / principal
    if (multiple >= 3) return 'excellent'
    if (multiple >= 1.5) return 'good'
    if (multiple >= 0.5) return 'warning'
    return 'poor'
  }

  return (
    <div className="space-y-6">
      <CalculatorResults
        title={t("your_compound_interest_analysis")}
        results={[
          {
            label: t("future_value"),
            value: `$${futureValue.toLocaleString()}`,
            explanation: t("your_investment_will_grow_to_this_amount", { principal: principal.toLocaleString(), years }),
            comparison: t("this_represents_a_total_return", { value: ((futureValue/principal - 1) * 100).toFixed(1) }),
            status: futureValue > principal * 2 ? 'excellent' : 'good'
          },
          {
            label: t("total_interest_earned"),
            value: `$${totalInterest.toLocaleString()}`,
            explanation: t("this_is_the_compound_interest_earned_on"),
            comparison: t("x_your_initial_investment", { value: (totalInterest/principal).toFixed(1) }),
            status: getInterestStatus(totalInterest, principal)
          },
          {
            label: t("real_return_inflation_adjusted"),
            value: `${realRate.toFixed(1)}%`,
            explanation: t("your_return_after_accounting_for_typical_3"),
            status: realRate > 4 ? 'excellent' : realRate > 2 ? 'good' : 'warning'
          }
        ]}
        insights={[
          t("your_money_will_double_approximately_every_years", { doubleTime: doubleTime.toFixed(1) }),
          t("the_power_of_compounding_means_80_of", { value: Math.round(years * 0.4) }),
          t("starting_10_years_earlier_with_the_same", { value: (Math.pow(1 + rate/100, 10) * 100 - 100).toFixed(0) })
        ]}
        recommendations={[
          {
            title: t("increase_contribution_frequency"),
            description: t("consider_monthly_contributions_instead_of_annual"),
            priority: 'high'
          },
          {
            title: t("tax_advantaged_accounts"),
            description: t("use_401_k_ira_or_roth_ira"),
            priority: 'high'
          },
          {
            title: t("diversify_investment_types"),
            description: t("consider_a_mix_of_stocks_bonds_and"),
            priority: 'medium'
          }
        ]}
        nextSteps={[
          t("set_up_automatic_monthly_transfers_to_your"),
          t("research_low_cost_index_funds_or_etfs"),
          t("consider_increasing_contributions_by_1_annually"),
          t("review_and_rebalance_your_portfolio_annually"),
          t("stay_invested_during_market_downturns_to_benefit")
        ]}
      />
      
      <ComparisonInsight
        title={t("time_vs_money_trade_off")}
        userValue={t("years_investing", { years })}
        comparison={years >= 20 ? t("excellent_timeline_for_compounding") : years >= 10 ? t("good_investment_horizon") : t("consider_longer_timeline")}
        interpretation={t("with_your_current_timeline_compound_interest", { value: ((totalInterest/futureValue) * 100).toFixed(0) })}
        status={years >= 20 ? 'excellent' : years >= 10 ? 'good' : 'warning'}
      />
    </div>
  )
}

// Example integration for Mortgage Calculator
export function MortgageInsights({ 
  homePrice, 
  downPayment, 
  loanAmount, 
  monthlyPayment, 
  totalInterest, 
  interestRate 
}: {
  homePrice: number
  downPayment: number
  loanAmount: number
  monthlyPayment: number
  totalInterest: number
  interestRate: number
}) {
  const t = useT("seo");
  const downPaymentPercent = (downPayment / homePrice) * 100
  const debtToIncomeNeeded = monthlyPayment * 12 / 0.28 // Assuming 28% DTI rule

  return (
    <div className="space-y-6">
      <CalculatorResults
        title={t("your_mortgage_analysis")}
        results={[
          {
            label: t("monthly_payment_p_i"),
            value: `$${monthlyPayment.toLocaleString()}`,
            explanation: t("principal_and_interest_only_add_taxes_and"),
            comparison: t("this_requires_k_annual_income_using_28", { value: Math.round(debtToIncomeNeeded/1000) }),
            status: monthlyPayment < 2000 ? 'excellent' : monthlyPayment < 3000 ? 'good' : 'warning'
          },
          {
            label: t("down_payment"),
            value: `${downPaymentPercent.toFixed(1)}% ($${downPayment.toLocaleString()})`,
            explanation: downPaymentPercent >= 20 ? t("excellent_no_pmi_required") : t("consider_pmi_costs_in_your_budget"),
            status: downPaymentPercent >= 20 ? 'excellent' : downPaymentPercent >= 10 ? 'good' : 'warning'
          },
          {
            label: t("total_interest_over_life_of_loan"),
            value: `$${totalInterest.toLocaleString()}`,
            explanation: t("total_interest_youll_pay_if_you_keep"),
            comparison: t("of_your_loan_amount", { value: (totalInterest/loanAmount * 100).toFixed(0) }),
            status: totalInterest < loanAmount * 0.5 ? 'excellent' : totalInterest < loanAmount ? 'good' : 'warning'
          }
        ]}
        insights={[
          t("your_loan_to_value_ratio_is", { value: ((loanAmount/homePrice) * 100).toFixed(0) }),
          t("making_one_extra_payment_per_year_could", { value: Math.round(totalInterest * 0.3).toLocaleString() }),
          t("a_15_year_mortgage_would_cost_month", { value: Math.round(monthlyPayment * 1.3).toLocaleString(), value2: Math.round(totalInterest * 0.6).toLocaleString() })
        ]}
        recommendations={[
          {
            title: t("shop_multiple_lenders"),
            description: t("compare_rates_from_at_least_3_lenders"),
            priority: 'high'
          },
          {
            title: t("consider_15_year_mortgage"),
            description: t("higher_monthly_payment_but_dramatically_less"),
            priority: downPaymentPercent >= 20 ? 'medium' : 'low'
          },
          {
            title: t("build_emergency_fund"),
            description: t("maintain_3_6_months_of_expenses_before"),
            priority: 'high'
          }
        ]}
        nextSteps={[
          t("get_pre_approved_with_2_3_different"),
          t("factor_in_property_taxes_insurance_hoa_and"),
          t("consider_making_bi_weekly_payments_to_pay"),
          t("set_aside_funds_for_closing_costs_2"),
          t("research_first_time_homebuyer_programs_for")
        ]}
      />

      <ActionItems
        title={t("home_buying_action_plan")}
        actions={[
          {
            action: t("improve_credit_score"),
            priority: 'high',
            timeframe: t("timeframe_3_6_months"),
            description: t("pay_down_debts_and_avoid_new_credit")
          },
          {
            action: t("save_for_closing_costs"),
            priority: 'high', 
            timeframe: t("timeframe_6_12_months"),
            description: t("budget_2_5_of_home_price_for")
          },
          {
            action: t("get_pre_approved"),
            priority: 'medium',
            timeframe: t("timeframe_1_2_weeks"),
            description: t("obtain_pre_approval_letters_from_multiple")
          },
          {
            action: t("research_neighborhoods"),
            priority: 'medium',
            timeframe: t("timeframe_2_3_months"), 
            description: t("consider_commute_schools_property_taxes_and_long")
          }
        ]}
      />
    </div>
  )
}

// Example integration for Retirement Calculator  
export function RetirementInsights({
  currentAge,
  retirementAge,
  currentSavings,
  monthlyContribution,
  expectedReturn,
  projectedSavings,
  monthlyIncomeNeeded
}: {
  currentAge: number
  retirementAge: number
  currentSavings: number
  monthlyContribution: number
  expectedReturn: number
  projectedSavings: number
  monthlyIncomeNeeded: number
}) {
  const t = useT("seo");
  const yearsToRetirement = retirementAge - currentAge
  const totalContributions = monthlyContribution * 12 * yearsToRetirement
  const interestEarned = projectedSavings - currentSavings - totalContributions
  const safeWithdrawalAmount = projectedSavings * 0.04 / 12 // 4% rule monthly
  
  return (
    <div className="space-y-6">
      <CalculatorResults
        title={t("your_retirement_readiness_analysis")}
        results={[
          {
            label: t("projected_retirement_savings"),
            value: `$${projectedSavings.toLocaleString()}`,
            explanation: t("based_on_years_of_growth_at_annual", { yearsToRetirement, expectedReturn }),
            comparison: t("this_includes_in_compound_growth", { interestEarned: interestEarned.toLocaleString() }),
            status: projectedSavings >= 1000000 ? 'excellent' : projectedSavings >= 500000 ? 'good' : 'warning'
          },
          {
            label: t("safe_monthly_income_4_rule"),
            value: `$${safeWithdrawalAmount.toLocaleString()}`,
            explanation: t("monthly_income_using_the_4_safe_withdrawal"),
            comparison: t(safeWithdrawalAmount >= monthlyIncomeNeeded ? "meets_your_target" : "falls_short_of_your_target", { monthlyIncomeNeeded: monthlyIncomeNeeded.toLocaleString() }),
            status: safeWithdrawalAmount >= monthlyIncomeNeeded ? 'excellent' : safeWithdrawalAmount >= monthlyIncomeNeeded * 0.8 ? 'good' : 'warning'
          },
          {
            label: t("savings_rate_impact"),
            value: t("amount_per_month", { amount: `$${monthlyContribution}` }),
            explanation: t("your_contributions_will_total_over_years", { totalContributions: totalContributions.toLocaleString(), yearsToRetirement }),
            comparison: t("compound_interest_will_contribute_of_your_final", { value: ((interestEarned/projectedSavings) * 100).toFixed(0) }),
            status: monthlyContribution >= 500 ? 'excellent' : monthlyContribution >= 200 ? 'good' : 'warning'
          }
        ]}
        insights={[
          t("starting_5_years_earlier_could_increase_your", { value: (Math.pow(1 + expectedReturn/100, 5) * 100 - 100).toFixed(0) }),
          t("increasing_contributions_by_just_100_month_could", { value: Math.round(100 * 12 * Math.pow(1 + expectedReturn/100, yearsToRetirement) / 1000) }),
          t("social_security_may_provide_additional_income")
        ]}
        recommendations={[
          {
            title: t("maximize_employer_match"),
            description: t("contribute_at_least_enough_to_get_full"),
            priority: 'high'
          },
          {
            title: t("increase_savings_rate"),
            description: t("aim_to_save_10_15_of_income"),
            priority: 'high'
          },
          {
            title: t("diversify_investments"),
            description: t("use_age_appropriate_asset_allocation_e_g"),
            priority: 'medium'
          }
        ]}
        nextSteps={[
          t("set_up_automatic_contributions_to_maximize"),
          t("review_and_increase_contributions_annually_or"), 
          t("consider_roth_ira_for_tax_free_retirement"),
          t("rebalance_portfolio_annually_to_maintain_target"),
          t("plan_for_healthcare_costs_in_retirement_medicare")
        ]}
      />
      
      <ComparisonInsight
        title={t("retirement_timeline_assessment")}
        userValue={t("retire_at_years_away", { retirementAge, yearsToRetirement })}
        comparison={yearsToRetirement >= 30 ? t("excellent_timeline_for_compound_growth") : yearsToRetirement >= 20 ? t("good_investment_horizon") : t("consider_accelerated_savings")}
        interpretation={t("your_timeline_allows_compound_interest_to", { value: ((interestEarned/projectedSavings) * 100).toFixed(0) })}
        status={yearsToRetirement >= 30 ? 'excellent' : yearsToRetirement >= 20 ? 'good' : yearsToRetirement >= 10 ? 'warning' : 'poor'}
      />
    </div>
  )
}