import React, { useState } from 'react';
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faQuestionCircle, faInfoCircle } from '@fortawesome/free-solid-svg-icons';
import { useLocalized, useT } from "@/i18n/react";

interface FinancialTooltipProps {
  term: string;
  children: React.ReactNode;
  position?: 'top' | 'bottom' | 'left' | 'right';
  variant?: 'question' | 'info';
  className?: string;
}

// Comprehensive financial terms glossary with real definitions
export const FINANCIAL_GLOSSARY = {
  // Investment Terms
  'initial investment': {
    definition: "t:common.the_starting_amount_of_money_you_invest",
    example: "t:common.starting_with_1_000_initial_investment_at",
    sources: ["t:common.sec_investor_gov", "t:common.investopedia"]
  },
  'annual contribution': {
    definition: "t:common.additional_money_added_to_your_investment",
    example: "t:common.adding_1_200_annually_100_monthly_to",
    sources: ["t:common.bogleheads_investment_guide", "t:common.vanguard_research"]
  },
  'annual return': {
    definition: "t:common.the_percentage_gain_or_loss_on_an",
    example: "t:common.the_s_p_500_has_averaged_about",
    sources: ["t:common.morningstar_direct", "t:common.s_p_dow_jones_indices"]
  },
  'compounding frequency': {
    definition: "t:common.how_often_interest_is_calculated_and_added",
    example: "t:common.daily_compounding_at_7_annually_yields_7",
    sources: ["t:common.federal_reserve_education", "t:common.mathematics_of_finance_textbooks"]
  },
  'compound interest': {
    definition: "t:common.interest_calculated_on_the_initial_principal_and",
    example: "t:common.if_you_invest_1_000_at_7",
    sources: ["t:common.federal_reserve_education", "t:common.sec_investor_gov"]
  },
  'asset allocation': {
    definition: "t:common.the_strategic_distribution_of_investments_across",
    example: "t:common.a_30_year_old_might_use_80",
    sources: ["t:common.morningstar", "t:common.vanguard_research"]
  },
  'expense ratio': {
    definition: "t:common.the_annual_fee_charged_by_mutual_funds",
    example: "t:common.a_0_05_expense_ratio_means_you",
    sources: ["t:common.sec_investment_company_fact_sheet", "t:common.morningstar_direct"]
  },
  'diversification': {
    definition: "t:common.spreading_investments_across_different_assets",
    example: "t:common.instead_of_buying_one_stock_buy_an",
    sources: ["t:common.sec_investor_publications", "t:common.cfa_institute"]
  },
  'dollar cost averaging': {
    definition: "t:common.investing_a_fixed_amount_regularly_regardless_of",
    example: "t:common.investing_500_monthly_buys_more_shares_when",
    sources: ["t:common.bogleheads_investment_guide", "t:common.vanguard_research"]
  },

  // Retirement Terms
  '401k': {
    definition: "t:common.employer_sponsored_retirement_plan_allowing_pre",
    example: "t:common.if_employer_matches_50_up_to_6",
    sources: ["t:common.irs_publication_560", "t:common.department_of_labor"]
  },
  'roth ira': {
    definition: "t:common.individual_retirement_account_funded_with_after",
    example: "t:common.contribute_7_000_after_tax_in_2025",
    sources: ["t:common.irs_publication_590_a", "t:common.social_security_administration"]
  },
  'vesting': {
    definition: "t:common.the_process_by_which_employees_earn_the",
    example: "t:common.25_vested_per_year_for_4_years",
    sources: ["t:common.department_of_labor_erisa", "t:common.irs_regulations"]
  },
  'required minimum distribution': {
    definition: "t:common.irs_mandated_withdrawals_from_traditional",
    example: "t:common.at_age_73_with_500_000_in",
    sources: ["t:common.irs_publication_590_b", "t:common.social_security_administration"]
  },

  // Mortgage Terms
  'amortization': {
    definition: "t:common.the_process_of_paying_off_debt_through",
    example: "t:common.on_a_300_000_30_year_mortgage",
    sources: ["t:common.cfpb_mortgage_guide", "t:common.federal_housing_finance_agency"]
  },
  'apr': {
    definition: "t:common.annual_percentage_rate_includes_not_just",
    example: "t:common.a_6_5_interest_rate_might_have",
    sources: ["t:common.truth_in_lending_act", "t:common.cfpb_regulations"]
  },
  'loan to value': {
    definition: "t:common.the_ratio_of_loan_amount_to_property",
    example: "t:common.borrowing_240_000_on_a_300_000",
    sources: ["t:common.fannie_mae_guidelines", "t:common.freddie_mac_standards"]
  },
  'points': {
    definition: "t:common.prepaid_interest_paid_at_closing_to_reduce",
    example: "t:common.paying_3_000_1_point_on_300",
    sources: ["t:common.cfpb_points_and_credits", "t:common.mortgage_bankers_association"]
  },
  'pmi': {
    definition: "t:common.private_mortgage_insurance_required_on",
    example: "t:common.pmi_costs_0_5_1_of_loan",
    sources: ["t:common.homeowners_protection_act", "t:common.cfpb_pmi_guide"]
  },

  // Debt Terms
  'debt to income ratio': {
    definition: "t:common.monthly_debt_payments_divided_by_gross_monthly",
    example: "t:common.with_5_000_monthly_income_and_1",
    sources: ["t:common.cfpb_debt_to_income_guidelines", "t:common.qualified_mortgage_standards"]
  },
  'credit utilization': {
    definition: "t:common.the_percentage_of_available_credit_youre_using",
    example: "t:common.with_10_000_credit_limit_keeping_balances",
    sources: ["t:common.fair_credit_reporting_act", "t:common.myfico_educational_materials"]
  },
  'debt avalanche': {
    definition: "t:common.debt_repayment_strategy_prioritizing_highest",
    example: "t:common.pay_minimums_on_all_debts_then_extra",
    sources: ["t:common.harvard_business_school_research", "t:common.national_endowment_for_financial_education"]
  },
  'debt snowball': {
    definition: "t:common.debt_repayment_method_focusing_on_smallest",
    example: "t:common.pay_off_500_store_card_before_5",
    sources: ["t:common.ramsey_solutions_research", "t:common.behavioral_economics_studies"]
  },

  // Insurance Terms
  'deductible': {
    definition: "t:common.the_amount_you_pay_out_of_pocket",
    example: "t:common.with_1_000_deductible_you_pay_first",
    sources: ["t:common.national_association_of_insurance_commissioners", "t:common.department_of_health_and_human_services"]
  },
  'term life insurance': {
    definition: "t:common.temporary_life_insurance_providing_death_benefit",
    example: "t:common.35_year_old_non_smoker_might_pay",
    sources: ["t:common.society_of_actuaries", "t:common.insurance_information_institute"]
  },

  // Tax Terms
  'tax bracket': {
    definition: "t:common.the_percentage_rate_at_which_your_last",
    example: "t:common.in_22_bracket_only_income_above_44",
    sources: ["t:common.irs_publication_15", "t:common.tax_foundation_analysis"]
  },
  'standard deduction': {
    definition: "t:common.fixed_dollar_amount_that_reduces_taxable_income",
    example: "t:common.for_2025_single_filers_get_15_000",
    sources: ["t:common.irs_revenue_procedures", "t:common.treasury_department"]
  },

  // Emergency Fund Terms
  'emergency fund': {
    definition: "t:common.liquid_savings_covering_3_6_months_of",
    example: "t:common.with_4_000_monthly_expenses_aim_for",
    sources: ["t:common.federal_reserve_survey_of_consumer_finances", "t:common.cfpb_emergency_savings_guidelines"]
  },
  'high yield savings': {
    definition: "t:common.savings_accounts_offering_significantly_higher",
    example: "t:common.online_banks_offer_4_5_5_vs",
    sources: ["t:common.fdic_interest_rate_statistics", "t:common.bankrate_market_analysis"]
  }
};

/** Message key of a glossary term's display name (namespace `common`). */
export function glossaryTermKey(term: string): string {
  return `term_${term.replace(/[^a-z0-9]+/g, "_")}`;
}

export function FinancialTooltip({ 
  term, 
  children, 
  position = 'top',
  variant = 'question',
  className = '' 
}: FinancialTooltipProps) {
  const t = useT("common");
  const [isVisible, setIsVisible] = useState(false);
  const termLower = term.toLowerCase();
  const glossaryEntry = useLocalized(FINANCIAL_GLOSSARY[termLower]);

  if (!glossaryEntry) {
    // If term not found in glossary, return children without tooltip
    return <>{children}</>;
  }

  const positionClasses = {
    top: 'bottom-full left-1/2 transform -translate-x-1/2 mb-2',
    bottom: 'top-full left-1/2 transform -translate-x-1/2 mt-2',
    left: 'right-full top-1/2 transform -translate-y-1/2 mr-2',
    right: 'left-full top-1/2 transform -translate-y-1/2 ml-2'
  };

  const arrowClasses = {
    top: 'top-full left-1/2 transform -translate-x-1/2 border-l-transparent border-r-transparent border-b-transparent border-t-gray-800',
    bottom: 'bottom-full left-1/2 transform -translate-x-1/2 border-l-transparent border-r-transparent border-t-transparent border-b-gray-800',
    left: 'left-full top-1/2 transform -translate-y-1/2 border-t-transparent border-b-transparent border-r-transparent border-l-gray-800',
    right: 'right-full top-1/2 transform -translate-y-1/2 border-t-transparent border-b-transparent border-l-transparent border-r-gray-800'
  };

  const icon = variant === 'question' ? faQuestionCircle : faInfoCircle;

  return (
    <div className={`relative inline-block ${className}`}>
      <span 
        className="relative cursor-help inline-flex items-center group"
        onMouseEnter={() => setIsVisible(true)}
        onMouseLeave={() => setIsVisible(false)}
        onClick={() => setIsVisible(!isVisible)}
      >
        {children}
        <FontAwesomeIcon 
          icon={icon}
          className="ml-1 text-blue-500 hover:text-blue-600 dark:text-blue-400 dark:hover:text-blue-300 text-xs opacity-70 hover:opacity-100 transition-opacity"
          aria-label={t("definition_of", { term: t(glossaryTermKey(termLower)) })}
        />
      </span>

      {isVisible && (
        <div className={`absolute z-50 ${positionClasses[position]} w-80 max-w-sm`}>
          <div className="bg-gray-800 dark:bg-gray-200 text-white dark:text-gray-900 text-sm rounded-lg p-4 shadow-lg border border-gray-700 dark:border-gray-300">
            {/* Arrow */}
            <div className={`absolute w-0 h-0 border-4 ${arrowClasses[position]}`}></div>
            
            {/* Term Title */}
            <div className="font-semibold text-blue-300 dark:text-blue-600 mb-2 capitalize">
              {t(glossaryTermKey(termLower))}
            </div>

            {/* Definition */}
            <div className="mb-3 leading-relaxed">
              {glossaryEntry.definition}
            </div>

            {/* Example */}
            {glossaryEntry.example && (
              <div className="mb-3 text-gray-300 dark:text-gray-700">
                <span className="font-medium text-green-300 dark:text-green-600">{t("example")}{" "}</span>
                {glossaryEntry.example}
              </div>
            )}

            {/* Sources */}
            {glossaryEntry.sources && (
              <div className="text-xs text-gray-400 dark:text-gray-600 border-t border-gray-600 dark:border-gray-400 pt-2">
                <span className="font-medium">{t("sources")}{" "}</span>
                {glossaryEntry.sources.join(', ')}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

// Helper component for common financial terms with predefined styling
export function FinancialTerm({ 
  term, 
  className = "border-b border-dotted border-blue-400 hover:border-blue-600" 
}: { 
  term: keyof typeof FINANCIAL_GLOSSARY;
  className?: string;
}) {
  return (
    <FinancialTooltip term={term} className={className}>
      <span className="cursor-help">{term}</span>
    </FinancialTooltip>
  );
}

// Pre-configured tooltips for common calculator terms
export const CommonTooltips = {
  CompoundInterest: ({ children }: { children: React.ReactNode }) => (
    <FinancialTooltip term="compound interest">{children}</FinancialTooltip>
  ),
  
  APR: ({ children }: { children: React.ReactNode }) => (
    <FinancialTooltip term="apr">{children}</FinancialTooltip>
  ),
  
  DebtToIncome: ({ children }: { children: React.ReactNode }) => (
    <FinancialTooltip term="debt to income ratio">{children}</FinancialTooltip>
  ),
  
  EmergencyFund: ({ children }: { children: React.ReactNode }) => (
    <FinancialTooltip term="emergency fund">{children}</FinancialTooltip>
  ),
  
  AssetAllocation: ({ children }: { children: React.ReactNode }) => (
    <FinancialTooltip term="asset allocation">{children}</FinancialTooltip>
  ),
  
  ExpenseRatio: ({ children }: { children: React.ReactNode }) => (
    <FinancialTooltip term="expense ratio">{children}</FinancialTooltip>
  )
};

export default FinancialTooltip;