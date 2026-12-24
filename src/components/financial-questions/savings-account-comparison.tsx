import { Footer } from "@/components/homepage/footer";
import { HomeHeader } from "@/components/index/header";
import { useLocalized, useT } from "@/i18n/react";
import { LocalizedAnchor } from "@/i18n/anchor";

const comparisonMessages = [
  [
    "t:financial-questions.access",
    "t:financial-questions.withdraw_when_you_need_the_money_subject",
    "t:financial-questions.the_term_has_a_maturity_date_early",
  ],
  [
    "t:financial-questions.interest_rate",
    "t:financial-questions.usually_variable_the_bank_can_change_it",
    "t:financial-questions.usually_fixed_for_the_term_on_a",
  ],
  [
    "t:financial-questions.example_use",
    "t:financial-questions.emergency_savings_or_money_you_may_need",
    "t:financial-questions.money_set_aside_for_a_known_date",
  ],
];

export function SavingsAccountComparison({ title }: { title: string }) {
  const t = useT("financial-questions");
  const comparison = useLocalized(comparisonMessages);
  return (
    <div className="bg-background text-foreground min-h-screen">
      <HomeHeader />
      <main className="mx-auto max-w-4xl space-y-9 px-5 pt-28 pb-16 sm:px-8 sm:pt-36">
        <header>
          <LocalizedAnchor className="text-primary underline" href="/questions">
            {t("financial_questions")}
          </LocalizedAnchor>
          <h1 className="mt-4 text-4xl font-extrabold tracking-tight sm:text-5xl">
            {title}
          </h1>
          <p className="text-muted-foreground mt-5 text-lg leading-relaxed">
            {t("a_high_yield_savings_account_is_useful")}
          </p>
        </header>
        <section>
          <h2 className="text-2xl font-semibold">
            {t("access_interest_and_when_each_fits")}
          </h2>
          <div className="border-border mt-4 overflow-x-auto rounded-xl border">
            <table className="w-full min-w-[36rem] border-collapse text-left text-sm leading-relaxed">
              <thead className="bg-muted">
                <tr>
                  <th scope="col" className="p-4">
                    {t("feature")}
                  </th>
                  <th scope="col" className="p-4">
                    {t("high_yield_savings_account")}
                  </th>
                  <th scope="col" className="p-4">
                    {t("traditional_cd")}
                  </th>
                </tr>
              </thead>
              <tbody>
                {comparison.map(([feature, savings, cd]) => (
                  <tr
                    key={feature}
                    className="border-border border-t align-top"
                  >
                    <th scope="row" className="p-4 font-medium">
                      {feature}
                    </th>
                    <td className="p-4">{savings}</td>
                    <td className="p-4">{cd}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
        <section className="space-y-3 leading-relaxed">
          <h2 className="text-2xl font-semibold">
            {t("what_to_check_before_you_open_an")}
          </h2>
          <p>
            {t("compare_the_annual_percentage_yield_apy_minimum")}
          </p>
          <p>
            {t.rich("in_the_us_eligible_savings_deposits_and", [<a
              className="text-primary underline"
              href="https://www.fdic.gov/resources/deposit-insurance/faq" />])}
          </p>
        </section>
        <section className="space-y-3 leading-relaxed">
          <h2 className="text-2xl font-semibold">
            {t("in_canada_compare_a_hisa_and_a")}
          </h2>
          <p>
            {t.rich("a_high_interest_savings_account_hisa_is", [<a
              className="text-primary underline"
              href="https://www.cdic.ca/depositors/whats-covered/" />])}
          </p>
        </section>
        <p>
          <LocalizedAnchor
            className="text-primary underline"
            href="/calculators/saving-goals-calculator"
          >
            {t("estimate_how_long_it_may_take_to")}
          </LocalizedAnchor>
          .
        </p>
      </main>
      <Footer />
    </div>
  );
}
