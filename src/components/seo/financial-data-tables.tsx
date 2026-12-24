// Financial Data Tables Component
// Provides current 2025 market rates and benchmarks for SEO and user context

import React from 'react'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { useLocalized, useT } from "@/i18n/react";

// Current market data as of September 2025
export const FINANCIAL_DATA_2025 = {
  mortgageRates: {
    lastUpdated: '2025-09-05',
    rates: [
      { term: "t:seo.table_30_year_fixed", rate: 6.50, change: '-0.54%', period: "t:seo.from_jan_2025" },
      { term: "t:seo.table_15_year_fixed", rate: 5.60, change: '-0.67%', period: "t:seo.from_jan_2025" },
      { term: "t:seo.table_30_year_jumbo", rate: 6.75, change: '-0.45%', period: "t:seo.from_jan_2025" },
      { term: "t:seo.fha_30_year", rate: 6.25, change: '-0.62%', period: "t:seo.from_jan_2025" }
    ]
  },
  savingsRates: {
    lastUpdated: '2025-09-05',
    accounts: [
      { type: "t:seo.table_high_yield_savings", rate: 4.46, institution: "t:seo.top_online_banks", min: '$0' },
      { type: "t:seo.table_money_market", rate: 4.35, institution: "t:seo.top_rates", min: '$1,000' },
      { type: "t:seo.table_traditional_savings", rate: 0.45, institution: "t:seo.national_average", min: '$0' },
      { type: "t:seo.table_6_month_cd", rate: 4.60, institution: "t:seo.top_rates", min: '$1,000' },
      { type: "t:seo.table_1_year_cd", rate: 4.45, institution: "t:seo.top_rates", min: '$1,000' },
      { type: "t:seo.table_5_year_cd", rate: 4.20, institution: "t:seo.top_rates", min: '$1,000' }
    ]
  },
  autoLoanRates: {
    lastUpdated: '2025-09-05',
    rates: [
      { category: "t:seo.new_cars_excellent_credit", rate: 5.25, creditRange: '781-850' },
      { category: "t:seo.new_cars_good_credit", rate: 6.73, creditRange: '661-780' },
      { category: "t:seo.new_cars_fair_credit", rate: 9.89, creditRange: '601-660' },
      { category: "t:seo.used_cars_excellent_credit", rate: 7.89, creditRange: '781-850' },
      { category: "t:seo.used_cars_average", rate: 11.87, creditRange: "t:seo.all_credit_types" },
      { category: "t:seo.used_cars_poor_credit", rate: 21.32, creditRange: '300-500' }
    ]
  },
  investmentReturns: {
    lastUpdated: '2025-09-05',
    returns: [
      { asset: "t:seo.s_p_500_2025_forecast", return: 10.0, period: "t:seo.annual_total_return" },
      { asset: "t:seo.s_p_500_historical_avg", return: 10.0, period: "t:seo.table_1957_2024_average" },
      { asset: "t:seo.s_p_500_2024_actual", return: 23.0, period: "t:seo.2024_total_return" },
      { asset: "t:seo.total_stock_market", return: 9.8, period: "t:seo.historical_average" },
      { asset: "t:seo.corporate_bonds", return: 5.2, period: "t:seo.current_yield" },
      { asset: "t:seo.treasury_10_year", return: 4.1, period: "t:seo.current_yield" }
    ]
  },
  economicIndicators: {
    lastUpdated: '2025-09-05',
    indicators: [
      { metric: "t:seo.federal_funds_rate", value: '4.25-4.50%', trend: "t:seo.expected_cut_sept_2025" },
      { metric: "t:seo.inflation_cpi", value: '2.7%', period: "t:seo.june_2025_year_over_year" },
      { metric: "t:seo.unemployment_rate", value: '4.3%', period: "t:seo.august_2025" },
      { metric: "t:seo.gdp_growth", value: '2.8%', period: "t:seo.q2_2025_annualized" }
    ]
  }
}

interface FinancialTableProps {
  title: string
  description?: string
  dataType: keyof typeof FINANCIAL_DATA_2025
  className?: string
  compact?: boolean
}

export function FinancialDataTable({ 
  title, 
  description, 
  dataType, 
  className = '',
  compact = false 
}: FinancialTableProps) {
  const t = useT("seo");
  const marketData = useLocalized(FINANCIAL_DATA_2025)
  const data = marketData[dataType]
  
  if (!data) return null

  const renderMortgageRates = () => (
    <div className={`overflow-x-auto ${compact ? 'text-sm' : ''}`}>
      <table className="w-full border-collapse border border-gray-300 dark:border-gray-600">
        <thead>
          <tr className="bg-gray-50 dark:bg-gray-800">
            <th className="border border-gray-300 dark:border-gray-600 p-3 text-left font-semibold">{t("loan_type")}</th>
            <th className="border border-gray-300 dark:border-gray-600 p-3 text-center font-semibold">{t("rate")}</th>
            <th className="border border-gray-300 dark:border-gray-600 p-3 text-center font-semibold">{t("change")}</th>
          </tr>
        </thead>
        <tbody>
          {marketData.mortgageRates.rates.map((rate: any, index: number) => (
            <tr key={index} className="even:bg-gray-50 dark:even:bg-gray-800/50">
              <td className="border border-gray-300 dark:border-gray-600 p-3">{rate.term}</td>
              <td className="border border-gray-300 dark:border-gray-600 p-3 text-center font-mono">
                {rate.rate}%
              </td>
              <td className="border border-gray-300 dark:border-gray-600 p-3 text-center">
                <span className="text-green-600 dark:text-green-400 text-sm">
                  {rate.change} {rate.period}
                </span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="text-xs text-gray-500 dark:text-gray-400 mt-2">
        {t.rich("last_updated_source_freddie_mac_federal_reserve", [], { lastUpdated: data.lastUpdated })}
      </p>
    </div>
  )

  const renderSavingsRates = () => (
    <div className={`overflow-x-auto ${compact ? 'text-sm' : ''}`}>
      <table className="w-full border-collapse border border-gray-300 dark:border-gray-600">
        <thead>
          <tr className="bg-gray-50 dark:bg-gray-800">
            <th className="border border-gray-300 dark:border-gray-600 p-3 text-left font-semibold">{t("account_type")}</th>
            <th className="border border-gray-300 dark:border-gray-600 p-3 text-center font-semibold">{t("apy")}</th>
            <th className="border border-gray-300 dark:border-gray-600 p-3 text-center font-semibold">{t("min_balance")}</th>
          </tr>
        </thead>
        <tbody>
          {marketData.savingsRates.accounts.map((account: any, index: number) => (
            <tr key={index} className="even:bg-gray-50 dark:even:bg-gray-800/50">
              <td className="border border-gray-300 dark:border-gray-600 p-3">{account.type}</td>
              <td className="border border-gray-300 dark:border-gray-600 p-3 text-center font-mono font-semibold text-green-600 dark:text-green-400">
                {account.rate}%
              </td>
              <td className="border border-gray-300 dark:border-gray-600 p-3 text-center text-sm">
                {account.min}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="text-xs text-gray-500 dark:text-gray-400 mt-2">
        {t.rich("last_updated_source_bankrate_nerdwallet_fdic", [], { lastUpdated: data.lastUpdated })}
      </p>
    </div>
  )

  const renderAutoLoanRates = () => (
    <div className={`overflow-x-auto ${compact ? 'text-sm' : ''}`}>
      <table className="w-full border-collapse border border-gray-300 dark:border-gray-600">
        <thead>
          <tr className="bg-gray-50 dark:bg-gray-800">
            <th className="border border-gray-300 dark:border-gray-600 p-3 text-left font-semibold">{t("loan_category")}</th>
            <th className="border border-gray-300 dark:border-gray-600 p-3 text-center font-semibold">{t("avg_rate")}</th>
            <th className="border border-gray-300 dark:border-gray-600 p-3 text-center font-semibold">{t("credit_range")}</th>
          </tr>
        </thead>
        <tbody>
          {marketData.autoLoanRates.rates.map((rate: any, index: number) => (
            <tr key={index} className="even:bg-gray-50 dark:even:bg-gray-800/50">
              <td className="border border-gray-300 dark:border-gray-600 p-3">{rate.category}</td>
              <td className="border border-gray-300 dark:border-gray-600 p-3 text-center font-mono">
                {rate.rate}%
              </td>
              <td className="border border-gray-300 dark:border-gray-600 p-3 text-center text-sm">
                {rate.creditRange}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="text-xs text-gray-500 dark:text-gray-400 mt-2">
        {t.rich("last_updated_source_experian_u_s_news", [], { lastUpdated: data.lastUpdated })}
      </p>
    </div>
  )

  const renderInvestmentReturns = () => (
    <div className={`overflow-x-auto ${compact ? 'text-sm' : ''}`}>
      <table className="w-full border-collapse border border-gray-300 dark:border-gray-600">
        <thead>
          <tr className="bg-gray-50 dark:bg-gray-800">
            <th className="border border-gray-300 dark:border-gray-600 p-3 text-left font-semibold">{t("investment_type")}</th>
            <th className="border border-gray-300 dark:border-gray-600 p-3 text-center font-semibold">{t("return")}</th>
            <th className="border border-gray-300 dark:border-gray-600 p-3 text-center font-semibold">{t("period")}</th>
          </tr>
        </thead>
        <tbody>
          {marketData.investmentReturns.returns.map((investment: any, index: number) => (
            <tr key={index} className="even:bg-gray-50 dark:even:bg-gray-800/50">
              <td className="border border-gray-300 dark:border-gray-600 p-3">{investment.asset}</td>
              <td className="border border-gray-300 dark:border-gray-600 p-3 text-center font-mono font-semibold text-blue-600 dark:text-blue-400">
                {investment.return}%
              </td>
              <td className="border border-gray-300 dark:border-gray-600 p-3 text-center text-sm">
                {investment.period}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="text-xs text-gray-500 dark:text-gray-400 mt-2">
        {t.rich("last_updated_source_goldman_sachs_s_p", [], { lastUpdated: data.lastUpdated })}
      </p>
    </div>
  )

  const renderEconomicIndicators = () => (
    <div className={`overflow-x-auto ${compact ? 'text-sm' : ''}`}>
      <table className="w-full border-collapse border border-gray-300 dark:border-gray-600">
        <thead>
          <tr className="bg-gray-50 dark:bg-gray-800">
            <th className="border border-gray-300 dark:border-gray-600 p-3 text-left font-semibold">{t("economic_metric")}</th>
            <th className="border border-gray-300 dark:border-gray-600 p-3 text-center font-semibold">{t("current")}</th>
            <th className="border border-gray-300 dark:border-gray-600 p-3 text-center font-semibold">{t("context")}</th>
          </tr>
        </thead>
        <tbody>
          {marketData.economicIndicators.indicators.map((indicator: any, index: number) => (
            <tr key={index} className="even:bg-gray-50 dark:even:bg-gray-800/50">
              <td className="border border-gray-300 dark:border-gray-600 p-3">{indicator.metric}</td>
              <td className="border border-gray-300 dark:border-gray-600 p-3 text-center font-mono font-semibold">
                {indicator.value}
              </td>
              <td className="border border-gray-300 dark:border-gray-600 p-3 text-center text-sm">
                {indicator.trend || indicator.period}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="text-xs text-gray-500 dark:text-gray-400 mt-2">
        {t.rich("last_updated_source_federal_reserve_bureau_of", [], { lastUpdated: data.lastUpdated })}
      </p>
    </div>
  )

  const renderTable = () => {
    switch (dataType) {
      case 'mortgageRates': return renderMortgageRates()
      case 'savingsRates': return renderSavingsRates()
      case 'autoLoanRates': return renderAutoLoanRates()
      case 'investmentReturns': return renderInvestmentReturns()
      case 'economicIndicators': return renderEconomicIndicators()
      default: return null
    }
  }

  return (
    <Card className={`w-full ${className}`}>
      <CardHeader className={compact ? 'pb-3' : ''}>
        <CardTitle className={compact ? 'text-lg' : 'text-xl'}>{title}</CardTitle>
        {description && (
          <CardDescription className={compact ? 'text-sm' : ''}>
            {description}
          </CardDescription>
        )}
      </CardHeader>
      <CardContent>
        {renderTable()}
      </CardContent>
    </Card>
  )
}

// Pre-configured table components for common use cases
export function CurrentMortgageRates({ compact = false }: { compact?: boolean }) {
  const t = useT("seo");
  return (
    <FinancialDataTable
      title={t("current_mortgage_rates_september_2025")}
      description={t("latest_mortgage_rates_showing_significant_drops")}
      dataType="mortgageRates"
      compact={compact}
    />
  )
}

export function HighYieldSavingsRates({ compact = false }: { compact?: boolean }) {
  const t = useT("seo");
  return (
    <FinancialDataTable
      title={t("high_yield_savings_cd_rates_september_2025")}
      description={t("current_rates_offering_positive_real_returns")}
      dataType="savingsRates"
      compact={compact}
    />
  )
}

export function AutoLoanRatesTable({ compact = false }: { compact?: boolean }) {
  const t = useT("seo");
  return (
    <FinancialDataTable
      title={t("auto_loan_rates_by_credit_score_september")}
      description={t("average_auto_loan_rates_varying_significantly_by")}
      dataType="autoLoanRates"
      compact={compact}
    />
  )
}

export function InvestmentReturnsBenchmarks({ compact = false }: { compact?: boolean }) {
  const t = useT("seo");
  return (
    <FinancialDataTable
      title={t("investment_returns_benchmarks_2025")}
      description={t("historical_and_projected_returns_for_major_asset")}
      dataType="investmentReturns"
      compact={compact}
    />
  )
}

export function EconomicIndicatorsTable({ compact = false }: { compact?: boolean }) {
  const t = useT("seo");
  return (
    <FinancialDataTable
      title={t("key_economic_indicators_september_2025")}
      description={t("current_economic_data_providing_context_for")}
      dataType="economicIndicators"
      compact={compact}
    />
  )
}