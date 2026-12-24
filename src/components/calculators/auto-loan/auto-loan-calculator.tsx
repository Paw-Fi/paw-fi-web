import { useState } from 'react';
import { PieChart } from '../../../components/ui/pie-chart';
import { LineChart } from '../../../components/ui/line-chart';
import { useT } from "@/i18n/react";

export function AutoLoanCalculator() {
  const t = useT("calc-auto-loan");
  const [autoPrice, setAutoPrice] = useState<number | ''>(30000);
  const [loanTermMonths, setLoanTermMonths] = useState<number | ''>(60);
  const [interestRate, setInterestRate] = useState<number | ''>(5.0);
  const [cashIncentives, setCashIncentives] = useState<number | ''>(0);
  const [downPayment, setDownPayment] = useState<number | ''>(5000);
  const [tradeInValue, setTradeInValue] = useState<number | ''>(0);
  const [amountOwedOnTradeIn, setAmountOwedOnTradeIn] = useState<number | ''>(0);
  const [salesTax, setSalesTax] = useState<number | ''>(7.0);
  const [titleFees, setTitleFees] = useState<number | ''>(2000);
  const [includeFeesInLoan, setIncludeFeesInLoan] = useState(false);
  const [state, setState] = useState('');
  const [showAmortizationSchedule, setShowAmortizationSchedule] = useState(false);

  // Calculation logic
  // Sale Tax
  // Coerce '' to 0 for calculations
  const autoPriceNum = typeof autoPrice === 'number' ? autoPrice : 0;
  const loanTermMonthsNum = typeof loanTermMonths === 'number' ? loanTermMonths : 0;
  const interestRateNum = typeof interestRate === 'number' ? interestRate : 0;
  const cashIncentivesNum = typeof cashIncentives === 'number' ? cashIncentives : 0;
  const downPaymentNum = typeof downPayment === 'number' ? downPayment : 0;
  const tradeInValueNum = typeof tradeInValue === 'number' ? tradeInValue : 0;
  const amountOwedOnTradeInNum = typeof amountOwedOnTradeIn === 'number' ? amountOwedOnTradeIn : 0;
  const salesTaxNum = typeof salesTax === 'number' ? salesTax : 0;
  const titleFeesNum = typeof titleFees === 'number' ? titleFees : 0;

  // Sale Tax
  const saleTax = Math.max(0, (autoPriceNum - cashIncentivesNum - tradeInValueNum) * (salesTaxNum / 100));

  // Loan Amount
  const baseLoan = autoPriceNum - cashIncentivesNum - downPaymentNum - tradeInValueNum + amountOwedOnTradeInNum;
  const loanAmount = includeFeesInLoan ? baseLoan + saleTax + titleFeesNum : baseLoan;

  // Upfront Payment
  const upfrontPayment = includeFeesInLoan
    ? downPaymentNum + tradeInValueNum + cashIncentivesNum
    : downPaymentNum + tradeInValueNum + cashIncentivesNum + saleTax + titleFeesNum;

  // Monthly Payment (Standard Amortization Formula)
  const principal = loanAmount;
  const monthlyRate = interestRateNum / 100 / 12;
  const n = loanTermMonthsNum;
  const monthlyPayment = monthlyRate === 0
    ? (n === 0 ? 0 : principal / n)
    : (principal * monthlyRate * Math.pow(1 + monthlyRate, n)) / (Math.pow(1 + monthlyRate, n) - 1);

  // Total of All Payments
  const totalPayments = monthlyPayment * loanTermMonthsNum;

  // Total Interest
  const totalInterest = totalPayments - loanAmount;

  // Total Cost
  const totalCost = totalPayments + upfrontPayment;

  return (
    <div className="w-full max-w-full md:max-w-3xl lg:max-w-4xl mx-auto bg-card dark:bg-dark-card rounded-lg shadow-md p-6">
      <h2 className="text-2xl font-bold mb-6 text-center text-foreground dark:text-dark-foreground">{t("auto_loan_calculator")}</h2>
      <form className="grid grid-cols-1 md:grid-cols-2 gap-6">
        <div>
          <label className="block text-sm font-medium mb-2 text-foreground dark:text-dark-foreground" htmlFor="autoPrice">{t("auto_price")}</label>
          <input id="autoPrice" type="number" min={0} value={autoPrice === '' ? '' : autoPrice} onChange={e => setAutoPrice(e.target.value === '' ? '' : Number(e.target.value))} className="w-full rounded-lg border border-subtle-border dark:border-dark-subtle-border focus:ring-primary dark:focus:ring-dark-primary focus:border-primary dark:focus:border-dark-primary bg-input dark:bg-dark-input text-foreground dark:text-dark-foreground p-2" />
        </div>
        <div>
          <label className="block text-sm font-medium mb-2 text-foreground dark:text-dark-foreground" htmlFor="loanTermMonths">{t("loan_term")}</label>
          <input id="loanTermMonths" type="number" min={1} value={loanTermMonths === '' ? '' : loanTermMonths} onChange={e => setLoanTermMonths(e.target.value === '' ? '' as const : Number(e.target.value))} className="w-full rounded-lg border border-subtle-border dark:border-dark-subtle-border focus:ring-primary dark:focus:ring-dark-primary focus:border-primary dark:focus:border-dark-primary bg-input dark:bg-dark-input text-foreground dark:text-dark-foreground p-2" />
          <span className="text-xs text-muted-foreground dark:text-dark-muted-foreground">{t("months")}</span>
        </div>
        <div>
          <label className="block text-sm font-medium mb-2 text-foreground dark:text-dark-foreground" htmlFor="interestRate">{t("interest_rate")}</label>
          <input id="interestRate" type="number" min={0} step={0.01} value={interestRate === '' ? '' : interestRate} onChange={e => setInterestRate(e.target.value === '' ? '' as const : Number(e.target.value))} className="w-full rounded-lg border border-subtle-border dark:border-dark-subtle-border focus:ring-primary dark:focus:ring-dark-primary focus:border-primary dark:focus:border-dark-primary bg-input dark:bg-dark-input text-foreground dark:text-dark-foreground p-2" />
          <span className="text-xs text-muted-foreground dark:text-dark-muted-foreground">%</span>
        </div>
        <div>
          <label className="block text-sm font-medium mb-2 text-foreground dark:text-dark-foreground" htmlFor="cashIncentives">{t("cash_incentives")}</label>
          <input id="cashIncentives" type="number" min={0} value={cashIncentives === '' ? '' : cashIncentives} onChange={e => setCashIncentives(e.target.value === '' ? '' : Number(e.target.value))} className="w-full rounded-lg border border-subtle-border dark:border-dark-subtle-border focus:ring-primary dark:focus:ring-dark-primary focus:border-primary dark:focus:border-dark-primary bg-input dark:bg-dark-input text-foreground dark:text-dark-foreground p-2" />
        </div>
        <div>
          <label className="block text-sm font-medium mb-2 text-foreground dark:text-dark-foreground" htmlFor="downPayment">{t("down_payment")}</label>
          <input id="downPayment" type="number" min={0} value={downPayment === '' ? '' : downPayment} onChange={e => setDownPayment(e.target.value === '' ? '' : Number(e.target.value))} className="w-full rounded-lg border border-subtle-border dark:border-dark-subtle-border focus:ring-primary dark:focus:ring-dark-primary focus:border-primary dark:focus:border-dark-primary bg-input dark:bg-dark-input text-foreground dark:text-dark-foreground p-2" />
        </div>
        <div>
          <label className="block text-sm font-medium mb-2 text-foreground dark:text-dark-foreground" htmlFor="tradeInValue">{t("trade_in_value")}</label>
          <input id="tradeInValue" type="number" min={0} value={tradeInValue === '' ? '' : tradeInValue} onChange={e => setTradeInValue(e.target.value === '' ? '' : Number(e.target.value))} className="w-full rounded-lg border border-subtle-border dark:border-dark-subtle-border focus:ring-primary dark:focus:ring-dark-primary focus:border-primary dark:focus:border-dark-primary bg-input dark:bg-dark-input text-foreground dark:text-dark-foreground p-2" />
        </div>
        <div>
          <label className="block text-sm font-medium mb-2 text-foreground dark:text-dark-foreground" htmlFor="amountOwedOnTradeIn">{t("amount_owed_on_trade_in")}</label>
          <input id="amountOwedOnTradeIn" type="number" min={0} value={amountOwedOnTradeIn === '' ? '' : amountOwedOnTradeIn} onChange={e => setAmountOwedOnTradeIn(e.target.value === '' ? '' : Number(e.target.value))} className="w-full rounded-lg border border-subtle-border dark:border-dark-subtle-border focus:ring-primary dark:focus:ring-dark-primary focus:border-primary dark:focus:border-dark-primary bg-input dark:bg-dark-input text-foreground dark:text-dark-foreground p-2" />
        </div>
        <div>
          <label className="block text-sm font-medium mb-2 text-foreground dark:text-dark-foreground" htmlFor="salesTax">{t("sales_tax")}</label>
          <input id="salesTax" type="number" min={0} step={0.01} value={salesTax === '' ? '' : salesTax} onChange={e => setSalesTax(e.target.value === '' ? '' : Number(e.target.value))} className="w-full rounded-lg border border-subtle-border dark:border-dark-subtle-border focus:ring-primary dark:focus:ring-dark-primary focus:border-primary dark:focus:border-dark-primary bg-input dark:bg-dark-input text-foreground dark:text-dark-foreground p-2" />
          <span className="text-xs text-muted-foreground dark:text-dark-muted-foreground">%</span>
        </div>
        <div>
          <label className="block text-sm font-medium mb-2 text-foreground dark:text-dark-foreground" htmlFor="titleFees">{t("title_fees")}</label>
          <input id="titleFees" type="number" min={0} value={titleFees === '' ? '' : titleFees} onChange={e => setTitleFees(e.target.value === '' ? '' : Number(e.target.value))} className="w-full rounded-lg border border-subtle-border dark:border-dark-subtle-border focus:ring-primary dark:focus:ring-dark-primary focus:border-primary dark:focus:border-dark-primary bg-input dark:bg-dark-input text-foreground dark:text-dark-foreground p-2" />
        </div>
        <div className="flex items-center">
          <input id="includeFeesInLoan" type="checkbox" checked={includeFeesInLoan} onChange={e => setIncludeFeesInLoan(e.target.checked)} className="mr-2 h-4 w-4 text-primary dark:text-dark-primary focus:ring-primary dark:focus:ring-dark-primary border-subtle-border dark:border-dark-subtle-border rounded bg-card dark:bg-dark-card" />
          <label htmlFor="includeFeesInLoan" className="text-sm text-foreground dark:text-dark-foreground">{t("include_taxes_and_fees_in_loan")}</label>
        </div>
        <div>
          <label className="block text-sm font-medium mb-2 text-foreground dark:text-dark-foreground" htmlFor="state">{t("state")}</label>
          <input id="state" type="text" value={state} onChange={e => setState(e.target.value)} className="w-full rounded-lg border border-subtle-border dark:border-dark-subtle-border focus:ring-primary dark:focus:ring-dark-primary focus:border-primary dark:focus:border-dark-primary bg-input dark:bg-dark-input text-foreground dark:text-dark-foreground p-2" />
        </div>
      </form>
      {/* Results summary goes here */}
      <div className="mt-8">
        <h3 className="text-xl font-semibold mb-4 text-foreground dark:text-dark-foreground">{t("loan_summary")}</h3>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div>
            <div className="flex justify-between mb-2">
              <span className="font-medium text-foreground dark:text-dark-foreground">{t("monthly_payment")}</span>
              <span className="text-foreground dark:text-dark-foreground">${monthlyPayment.toLocaleString(undefined, {maximumFractionDigits: 2})}</span>
            </div>
            <div className="flex justify-between mb-2">
              <span className="text-foreground dark:text-dark-foreground">{t("total_loan_amount")}</span>
              <span className="text-foreground dark:text-dark-foreground">${loanAmount.toLocaleString(undefined, {maximumFractionDigits: 2})}</span>
            </div>
            <div className="flex justify-between mb-2">
              <span className="text-foreground dark:text-dark-foreground">{t("sale_tax")}</span>
              <span className="text-foreground dark:text-dark-foreground">${saleTax.toLocaleString(undefined, {maximumFractionDigits: 2})}</span>
            </div>
            <div className="flex justify-between mb-2">
              <span className="text-foreground dark:text-dark-foreground">{t("upfront_payment")}</span>
              <span className="text-foreground dark:text-dark-foreground">${upfrontPayment.toLocaleString(undefined, {maximumFractionDigits: 2})}</span>
            </div>
          </div>
          <div>
            <div className="flex justify-between mb-2">
              <span className="text-foreground dark:text-dark-foreground">{t.rich("total_of_payments", [], { loanTermMonths })}</span>
              <span className="text-foreground dark:text-dark-foreground">${totalPayments.toLocaleString(undefined, {maximumFractionDigits: 2})}</span>
            </div>
            <div className="flex justify-between mb-2">
              <span className="text-foreground dark:text-dark-foreground">{t("total_loan_interest")}</span>
              <span className="text-foreground dark:text-dark-foreground">${totalInterest.toLocaleString(undefined, {maximumFractionDigits: 2})}</span>
            </div>
            <div className="flex justify-between mb-2">
              <span className="text-foreground dark:text-dark-foreground">{t("total_cost_price_interest_tax_fees")}</span>
              <span className="text-foreground dark:text-dark-foreground">${totalCost.toLocaleString(undefined, {maximumFractionDigits: 2})}</span>
            </div>
          </div>
        </div>
      </div>
      {/* Loan breakdown chart goes here */}
      <div className="mt-10 flex flex-col items-center">
        <h3 className="text-lg font-semibold mb-2 text-foreground dark:text-dark-foreground">{t("loan_breakdown")}</h3>
        <LoanBreakdownPieChart principal={loanAmount} interest={totalInterest} />
      </div>
      {/* Amortization schedule goes here */}
      <div className="mt-12">
        <button className="bg-primary dark:bg-dark-primary hover:bg-secondary dark:hover:bg-dark-secondary text-white font-bold py-2 px-4 rounded-lg transition-colors duration-200" onClick={() => setShowAmortizationSchedule(!showAmortizationSchedule)}>{showAmortizationSchedule ? t("hide_amortization_schedule") : t("show_amortization_schedule")}</button>
        {showAmortizationSchedule && (
          <AmortizationSchedule
            principal={loanAmount}
            interestRate={typeof interestRate === 'number' ? interestRate : 0}
            months={typeof loanTermMonths === 'number' ? loanTermMonths : 0}
            monthlyPayment={monthlyPayment}
          />
        )}
      </div>
      <div className="mt-12">
        <AmortizationLineChart
          principal={loanAmount}
          interestRate={interestRateNum}
          months={loanTermMonthsNum}
          monthlyPayment={monthlyPayment}
        />
      </div>
    </div>
  );
}

// Placeholder for SEO/Educational Section


// --- Amortization Schedule ---
interface AmortizationScheduleProps {
  principal: number;
  interestRate: number;
  months: number;
  monthlyPayment: number;
}

interface AmortizationRow {
  period: number;
  interestPaid: number;
  principalPaid: number;
  endingBalance: number;
}

function generateAmortizationSchedule(
  principal: number,
  interestRate: number,
  months: number,
  monthlyPayment: number
): AmortizationRow[] {
  const schedule: AmortizationRow[] = [];
  let endingBalance = principal;

  for (let i = 1; i <= months; i++) {
    const interestPaid = endingBalance * (interestRate / 100 / 12);
    const principalPaid = monthlyPayment - interestPaid;
    endingBalance = endingBalance - principalPaid;

    schedule.push({
      period: i,
      interestPaid,
      principalPaid,
      endingBalance,
    });

    if (endingBalance < 0) {
      endingBalance = 0;
    }
  }

  return schedule;
}

function AmortizationSchedule({ principal, interestRate, months, monthlyPayment }: AmortizationScheduleProps) {
  const t = useT("calc-auto-loan");
  const schedule = generateAmortizationSchedule(principal, interestRate, months, monthlyPayment);

  return (
    <div>
      <h3 className="text-lg font-semibold mb-2 text-foreground dark:text-dark-foreground">{t("amortization_schedule")}</h3>
      <div className="overflow-x-auto">
        <table className="min-w-full border border-subtle-border dark:border-dark-subtle-border rounded-lg overflow-hidden">
          <thead>
            <tr className="bg-table-header dark:bg-dark-table-header">
              <th className="px-4 py-2 text-left text-foreground dark:text-dark-foreground">{t("period")}</th>
              <th className="px-4 py-2 text-left text-foreground dark:text-dark-foreground">{t("payment")}</th>
              <th className="px-4 py-2 text-left text-foreground dark:text-dark-foreground">{t("principal")}</th>
              <th className="px-4 py-2 text-left text-foreground dark:text-dark-foreground">{t("interest")}</th>
              <th className="px-4 py-2 text-left text-foreground dark:text-dark-foreground">{t("balance")}</th>
            </tr>
          </thead>
          <tbody>
            {schedule.map((row, index) => (
              <tr key={index} className={index % 2 === 0 ? 'bg-table-row-even dark:bg-dark-table-row-even' : 'bg-table-row-odd dark:bg-dark-table-row-odd'}>
                <td className="px-4 py-2 text-foreground dark:text-dark-foreground">{row.period}</td>
                <td className="px-4 py-2 text-foreground dark:text-dark-foreground">{row.interestPaid + row.principalPaid}</td>
                <td className="px-4 py-2 text-foreground dark:text-dark-foreground">{row.principalPaid}</td>
                <td className="px-4 py-2 text-foreground dark:text-dark-foreground">{row.interestPaid}</td>
                <td className="px-4 py-2 text-foreground dark:text-dark-foreground">{row.endingBalance}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

// --- Loan Breakdown Pie Chart ---
interface LoanBreakdownPieChartProps {
  principal: number;
  interest: number;
}

function LoanBreakdownPieChart({ principal, interest }: LoanBreakdownPieChartProps) {
  const t = useT("calc-auto-loan");
  const total = principal + interest;
  const principalPct = total === 0 ? 0 : principal;
  const interestPct = total === 0 ? 0 : interest;

  return (
    <div>
      <h3 className="text-lg font-semibold mb-2 text-foreground dark:text-dark-foreground">{t("loan_breakdown")}</h3>
      <PieChart 
        labels={[t("principal"), t("interest")]}
        data={[principalPct, interestPct]}
        title={t("loan_breakdown")}
      />
    </div>
  );
}

// --- Amortization Line Chart ---
interface AmortizationLineChartProps {
  principal: number;
  interestRate: number;
  months: number;
  monthlyPayment: number;
}

function AmortizationLineChart({ principal, interestRate, months, monthlyPayment }: AmortizationLineChartProps) {
  const t = useT("calc-auto-loan");
  const schedule = generateAmortizationSchedule(principal, interestRate, months, monthlyPayment);

  const labels = schedule.map(row => t("month", { period: row.period }));
  const interestPaid = schedule.map(row => row.interestPaid);
  const principalPaid = schedule.map(row => row.principalPaid);
  const endingBalance = schedule.map(row => row.endingBalance);

  const isDark = typeof document !== 'undefined' && document.documentElement.classList.contains('dark');
  
  const datasets = [
    {
      label: t("interest_paid"),
      data: interestPaid,
      backgroundColor: isDark ? 'var(--dark-chart-danger-transparent)' : 'var(--chart-danger-transparent)',
      borderColor: isDark ? 'var(--dark-chart-danger)' : 'var(--chart-danger)',
      fill: false
    },
    {
      label: t("principal_paid"),
      data: principalPaid,
      backgroundColor: isDark ? 'var(--dark-chart-success-transparent)' : 'var(--chart-success-transparent)',
      borderColor: isDark ? 'var(--dark-chart-success)' : 'var(--chart-success)',
      fill: false
    },
    {
      label: t("ending_balance"),
      data: endingBalance,
      backgroundColor: isDark ? 'var(--dark-chart-primary-transparent)' : 'var(--chart-primary-transparent)',
      borderColor: isDark ? 'var(--dark-chart-primary)' : 'var(--chart-primary)',
      fill: false
    }
  ];

  return (
    <div>
      <h3 className="text-lg font-semibold mb-2 text-foreground dark:text-dark-foreground">{t("loan_progress_over_time")}</h3>
      <LineChart 
        labels={labels}
        datasets={datasets}
        title={t("amortization_schedule")}
      />
    </div>
  );
}
