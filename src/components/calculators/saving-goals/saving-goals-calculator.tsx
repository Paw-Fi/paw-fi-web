import { useState } from 'react';
import { LineChart } from '@/components/ui/line-chart';
import { useT } from "@/i18n/react";
import { LocalizedAnchor } from "@/i18n/anchor";

interface SavingGoalsInputs {
  targetAmount: number | '';
  currentSavings: number | '';
  years: number | '';
  returnRate: number | '';
  compound: 'annually' | 'quarterly' | 'monthly' | 'daily';
  contributionFrequency: 'month' | 'year';
}

interface SavingGoalsResult {
  requiredContribution: number;
  schedule: number[];
}

function calculateRequiredContribution(inputs: SavingGoalsInputs): SavingGoalsResult {
  // Convert inputs to numbers
  const targetAmount = typeof inputs.targetAmount === 'number' ? inputs.targetAmount : 0;
  const currentSavings = typeof inputs.currentSavings === 'number' ? inputs.currentSavings : 0;
  const years = typeof inputs.years === 'number' ? inputs.years : 0;
  const returnRate = typeof inputs.returnRate === 'number' ? inputs.returnRate : 0;

  const compoundMap = { annually: 1, quarterly: 4, monthly: 12, daily: 365 };
  const n = compoundMap[inputs.compound];
  const contribPeriods = inputs.contributionFrequency === 'month' ? 12 : 1;
  // One contribution per chosen month or year, and the return over that time
  const periods = years * contribPeriods;
  const rate = Math.pow(1 + returnRate / 100 / n, n / contribPeriods) - 1;
  // Future Value of a series formula rearranged for payment (PMT)
  // FV = PV*(1+r)^n + PMT*(((1+r)^n-1)/r)
  // Solve for PMT (required contribution)
  const fv = targetAmount;
  const pv = currentSavings;
  let requiredContribution = 0;
  if (rate === 0) {
    requiredContribution = (fv - pv) / periods;
  } else {
    requiredContribution = (fv - pv * Math.pow(1 + rate, periods)) * rate / (Math.pow(1 + rate, periods) - 1);
  }
  // Generate schedule for chart
  let balance = pv;
  const schedule: number[] = [];
  for (let i = 1; i <= periods; i++) {
    balance = balance * (1 + rate) + requiredContribution;
    schedule.push(balance);
  }
  return { requiredContribution, schedule };
}

export function SavingGoalsCalculator() {
  const t = useT("calc-saving-goals");
  const [inputs, setInputs] = useState<SavingGoalsInputs>({
    targetAmount: 10000,
    currentSavings: 1000,
    years: 5,
    returnRate: 5,
    compound: 'monthly',
    contributionFrequency: 'month',
  });
  const [result, setResult] = useState<SavingGoalsResult | null>(null);
  const [hasError, setHasError] = useState(false);

  function handleChange(e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) {
    const { name, value } = e.target;
    // The shown amount belongs to the values it was calculated from
    setResult(null);
    setInputs((prev) => ({
      ...prev,
      [name]: name === 'compound' || name === 'contributionFrequency'
        ? value
        : value === '' ? '' : Number(value)
    }));
  }

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setHasError(false);
    // Coerce '' to 0 for validation
    const targetAmount = typeof inputs.targetAmount === 'number' ? inputs.targetAmount : 0;
    const years = typeof inputs.years === 'number' ? inputs.years : 0;
    if (targetAmount <= 0 || years <= 0) {
      setHasError(true);
      setResult(null);
      return;
    }
    // Coerce '' to 0 for calculation
    const safeInputs = {
      ...inputs,
      targetAmount: typeof inputs.targetAmount === 'number' ? inputs.targetAmount : 0,
      currentSavings: typeof inputs.currentSavings === 'number' ? inputs.currentSavings : 0,
      years: typeof inputs.years === 'number' ? inputs.years : 0,
      returnRate: typeof inputs.returnRate === 'number' ? inputs.returnRate : 0,
    } as SavingGoalsInputs;
    setResult(calculateRequiredContribution(safeInputs));
  }

  return (
    <div className="py-8 px-4 md:px-0">
    <section className="w-full max-w-3xl mx-auto bg-card dark:bg-dark-card p-6 md:p-8 rounded-xl shadow-xl border border-subtle-border dark:border-dark-subtle-border">
      <form className="space-y-6" onSubmit={handleSubmit} aria-label={t("savings_goal_calculator_form")}>
        <h2 className="text-2xl md:text-3xl font-bold text-foreground dark:text-dark-foreground text-center mb-8">{t("savings_goal_calculator")}</h2>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <label className="block text-sm font-medium text-foreground dark:text-dark-foreground mb-1">
            {t("target_amount")}
            <input type="number" name="targetAmount" value={inputs.targetAmount === '' ? '' : inputs.targetAmount} min={0} step={100} onChange={handleChange} className="mt-1 block w-full px-4 py-3 bg-card dark:bg-dark-card border border-subtle-border dark:border-dark-subtle-border text-foreground dark:text-dark-foreground rounded-md shadow-sm focus:outline-none focus:ring-primary dark:focus:ring-dark-primary focus:border-primary dark:focus:border-dark-primary sm:text-sm" required />
          </label>
          <label className="block text-sm font-medium text-foreground dark:text-dark-foreground mb-1">
            {t("current_savings")}
            <input type="number" name="currentSavings" value={inputs.currentSavings === '' ? '' : inputs.currentSavings} min={0} step={100} onChange={handleChange} className="mt-1 block w-full px-4 py-3 bg-card dark:bg-dark-card border border-subtle-border dark:border-dark-subtle-border text-foreground dark:text-dark-foreground rounded-md shadow-sm focus:outline-none focus:ring-primary dark:focus:ring-dark-primary focus:border-primary dark:focus:border-dark-primary sm:text-sm" required />
          </label>
          <label className="block text-sm font-medium text-foreground dark:text-dark-foreground mb-1">
            {t("time_horizon_years")}
            <input type="number" name="years" value={inputs.years === '' ? '' : inputs.years} min={1} step={1} onChange={handleChange} className="mt-1 block w-full px-4 py-3 bg-card dark:bg-dark-card border border-subtle-border dark:border-dark-subtle-border text-foreground dark:text-dark-foreground rounded-md shadow-sm focus:outline-none focus:ring-primary dark:focus:ring-dark-primary focus:border-primary dark:focus:border-dark-primary sm:text-sm" required />
          </label>
          <label className="block text-sm font-medium text-foreground dark:text-dark-foreground mb-1">
            {t("expected_return_rate")}
            <input type="number" name="returnRate" value={inputs.returnRate === '' ? '' : inputs.returnRate} min={0} step={0.1} onChange={handleChange} className="mt-1 block w-full px-4 py-3 bg-card dark:bg-dark-card border border-subtle-border dark:border-dark-subtle-border text-foreground dark:text-dark-foreground rounded-md shadow-sm focus:outline-none focus:ring-primary dark:focus:ring-dark-primary focus:border-primary dark:focus:border-dark-primary sm:text-sm" required />
          </label>
          <label className="block text-sm font-medium text-foreground dark:text-dark-foreground mb-1">
            {t("compounding")}
            <select name="compound" value={inputs.compound} onChange={handleChange} className="mt-1 block w-full px-4 py-3 bg-card dark:bg-dark-card border border-subtle-border dark:border-dark-subtle-border text-foreground dark:text-dark-foreground rounded-md shadow-sm focus:outline-none focus:ring-primary dark:focus:ring-dark-primary focus:border-primary dark:focus:border-dark-primary sm:text-sm">
              <option value="annually">{t("annually")}</option>
              <option value="quarterly">{t("quarterly")}</option>
              <option value="monthly">{t("monthly")}</option>
              <option value="daily">{t("daily")}</option>
            </select>
          </label>
          <label className="block text-sm font-medium text-foreground dark:text-dark-foreground mb-1">
            {t("contribution_frequency")}
            <select name="contributionFrequency" value={inputs.contributionFrequency} onChange={handleChange} className="mt-1 block w-full px-4 py-3 bg-card dark:bg-dark-card border border-subtle-border dark:border-dark-subtle-border text-foreground dark:text-dark-foreground rounded-md shadow-sm focus:outline-none focus:ring-primary dark:focus:ring-dark-primary focus:border-primary dark:focus:border-dark-primary sm:text-sm">
              <option value="month">{t("monthly")}</option>
              <option value="year">{t("yearly")}</option>
            </select>
          </label>
        </div>
        <button type="submit" className="w-full flex justify-center py-3 px-4 border border-transparent rounded-md shadow-sm text-sm font-medium text-white dark:text-dark-background bg-primary dark:bg-dark-primary hover:bg-primary/80 dark:hover:bg-dark-primary/80 focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-primary dark:focus:ring-dark-primary transition-colors duration-150 ease-in-out mt-8">{t("calculate")}</button>
        {hasError && <p className="text-danger dark:text-dark-danger text-sm mt-2 text-center">{t("please_ensure_all_fields_have_valid_positive")}</p>}
      </form>

      {result && (
        <div className="mt-10 bg-primary/10 dark:bg-dark-primary/10 rounded-lg p-6 shadow-md border border-primary/20 dark:border-dark-primary/20">
          <h3 className="text-xl font-semibold text-foreground dark:text-dark-foreground mb-4 text-center">{t("your_savings_plan")}</h3>
          <p className="text-center text-foreground dark:text-dark-foreground mb-6">{t.rich("to_reach_your_goal_of_in_you", [<strong className="text-primary dark:text-dark-primary">${inputs.targetAmount.toLocaleString()}</strong>, <strong className="text-primary dark:text-dark-primary">{t("years_count", { count: inputs.years })}</strong>, <strong className="text-primary dark:text-dark-primary">${result.requiredContribution.toLocaleString(undefined, { style: 'currency', currency: 'USD' })}</strong>], { contributionFrequency: inputs.contributionFrequency === "year" ? t("frequency_year") : t("frequency_month") })}</p>
          <div className="w-full mt-4">
            <LineChart
              labels={[...Array(result.schedule.length).keys()].map(i => (i === 0 ? t("now") : i === result.schedule.length - 1 ? t("goal") : i.toString()))}
              datasets={[{
                label: t("projected_savings"),
                data: result.schedule,
                borderColor: typeof document !== 'undefined' && document.documentElement.classList.contains('dark') ? '#8B70FF' : '#7458FF',
                backgroundColor: typeof document !== 'undefined' && document.documentElement.classList.contains('dark') ? 'rgba(139,112,255,0.15)' : 'rgba(116,88,255,0.15)',
                fill: true,
              }]}
            />
          </div>
        </div>
      )}

      </section>
    <aside className="mt-12 w-full max-w-3xl mx-auto bg-subtle-background dark:bg-dark-subtle-background p-6 md:p-8 rounded-xl shadow-xl border border-subtle-border dark:border-dark-subtle-border">
        <h2 className="text-2xl font-bold text-foreground dark:text-dark-foreground mb-6 text-center">{t("understanding_your_savings_goal")}</h2>
        <p className="text-muted-foreground dark:text-dark-muted-foreground leading-relaxed mb-4">{t("setting_a_savings_goal_is_a_powerful")}</p>
        <ul>
          <li className="mb-1"><strong className="font-semibold text-foreground dark:text-dark-foreground">{t("target_amount_2")}</strong> <span className="text-muted-foreground dark:text-dark-muted-foreground">{t("the_total_amount_of_money_you_aim")}</span></li>
          <li className="mb-1"><strong className="font-semibold text-foreground dark:text-dark-foreground">{t("current_savings_2")}</strong> <span className="text-muted-foreground dark:text-dark-muted-foreground">{t("the_amount_you_have_already_saved_towards")}</span></li>
          <li className="mb-1"><strong className="font-semibold text-foreground dark:text-dark-foreground">{t("time_horizon")}</strong> <span className="text-muted-foreground dark:text-dark-muted-foreground">{t("the_number_of_years_you_plan_to")}</span></li>
          <li className="mb-1"><strong className="font-semibold text-foreground dark:text-dark-foreground">{t("return_rate")}</strong> <span className="text-muted-foreground dark:text-dark-muted-foreground">{t("the_anticipated_annual_percentage_growth_of_your")}</span></li>
        </ul>
        <p className="text-muted-foreground dark:text-dark-muted-foreground leading-relaxed mt-4 mb-4">{t("consistent_contributions_combined_with_the_power")}</p>
        <h3 className="text-xl font-semibold text-foreground dark:text-dark-foreground mt-6 mb-3">{t("frequently_asked_questions")}</h3>
        <ul>
          <li className="mb-1"><strong className="font-semibold text-foreground dark:text-dark-foreground">{t("what_if_my_return_rate_is_0")}</strong> <span className="text-muted-foreground dark:text-dark-muted-foreground">{t("the_calculator_will_still_determine_the")}</span></li>
          <li className="mb-1"><strong className="font-semibold text-foreground dark:text-dark-foreground">{t("how_often_should_i_contribute")}</strong> <span className="text-muted-foreground dark:text-dark-muted-foreground">{t("you_can_choose_to_make_contributions_monthly")}</span></li>
        </ul>
        <p className="text-muted-foreground dark:text-dark-muted-foreground leading-relaxed mt-6">{t.rich("explore_more_financial_planning_tools_in_our", [<LocalizedAnchor href="/calculators" className="text-primary dark:text-dark-primary hover:text-primary/80 dark:hover:text-dark-primary/80 font-semibold underline" />])}</p>
      </aside>
    </div>
  );
}

export default SavingGoalsCalculator;
