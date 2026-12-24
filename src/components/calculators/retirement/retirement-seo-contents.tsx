import { FaqSection } from '@/components/ui/faq-section';
import { useLocalized, useT } from "@/i18n/react";
import { LocalizedAnchor } from "@/i18n/anchor";

const retirementFaqDataMessages = [
  {
    question: "t:calc-retirement.how_much_money_do_i_need_to",
    answer: "t:calc-retirement.a_common_rule_of_thumb_is_to"
  },
  {
    question: "t:calc-retirement.when_should_i_start_saving_for_retirement",
    answer: "t:calc-retirement.ideally_you_should_start_saving_for_retirement"
  },
  {
    question: "t:calc-retirement.what_retirement_accounts_should_i_use",
    answer: "t:calc-retirement.consider_a_mix_of_tax_advantaged_accounts"
  },
  {
    question: "t:calc-retirement.how_does_inflation_affect_my_retirement_savings",
    answer: "t:calc-retirement.inflation_reduces_the_purchasing_power_of_your"
  }
];

export const RetirementCalculatorSEOContent = () => {
  const t = useT("calc-retirement");
  const retirementFaqData = useLocalized(retirementFaqDataMessages);
  return (
    <section className="max-w-5xl mx-auto mt-16 mb-20 px-4 md:px-6 text-foreground dark:text-dark-foreground font-sans">
      <div className="mb-12 text-center">
        <h2 className="text-3xl md:text-4xl font-bold mb-4 text-foreground dark:text-dark-foreground">{t("planning_your_retirement")}</h2>
        <div className="w-20 h-1 bg-gradient-to-r from-blue-500 to-indigo-600 mx-auto mb-6 rounded-full"></div>
        <p className="text-lg md:text-xl max-w-3xl mx-auto text-muted-foreground dark:text-dark-muted-foreground">
          {t("understand_how_to_build_and_manage_your")}
        </p>
      </div>

      {/* Introduction Card */}
      <div className="bg-card dark:bg-dark-card rounded-2xl shadow-sm p-6 md:p-8 mb-10 border border-subtle-border dark:border-dark-subtle-border">
        <h3 className="text-2xl font-bold mb-4 text-foreground dark:text-dark-foreground">{t("how_does_retirement_planning_work")}</h3>
        <p className="text-muted-foreground dark:text-dark-muted-foreground leading-relaxed">
          {t("retirement_planning_is_the_process_of")}
        </p>
      </div>

      {/* Key Terms Section */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-8 mb-10">
        <div className="bg-gradient-to-br from-primary/5 to-primary/10 dark:from-dark-primary/5 dark:to-dark-primary/10 rounded-2xl shadow-sm p-6 md:p-8 border border-primary/20 dark:border-dark-primary/20">
          <div className="flex items-center mb-5">
            <span className="w-10 h-10 rounded-full bg-blue-600 text-white flex items-center justify-center mr-3">
              <svg xmlns="http://www.w3.org/2000/svg" className="h-5 w-5" viewBox="0 0 20 20" fill="currentColor">
                <path fillRule="evenodd" d="M18 10a8 8 0 11-16 0 8 8 0 0116 0zm-8-3a1 1 0 00-.867.5 1 1 0 11-1.731-1A3 3 0 0113 8a3.001 3.001 0 01-2 2.83V11a1 1 0 11-2 0v-1a1 1 0 011-1 1 1 0 100-2zm0 8a1 1 0 100-2 1 1 0 000 2z" clipRule="evenodd" />
              </svg>
            </span>
            <h3 className="text-xl font-bold text-foreground dark:text-dark-foreground">{t("key_retirement_terms")}</h3>
          </div>
          <ul className="space-y-4">
            {[
              { term: t("retirement_age"), def: t("the_age_at_which_you_plan_to") },
              { term: t("retirement_corpus"), def: t("the_total_amount_of_money_you_need") },
              { term: t("withdrawal_rate"), def: t("the_percentage_of_your_retirement_savings_you") },
              { term: t("life_expectancy"), def: t("the_estimated_number_of_years_you_are") },
              { term: t("inflation"), def: t("the_rate_at_which_the_general_level") }
            ].map((item, index) => (
              <li key={index} className="flex">
                <span className="font-semibold text-primary dark:text-dark-primary min-w-[120px] md:min-w-[140px]">{item.term}:</span>
                <span className="text-muted-foreground dark:text-dark-muted-foreground">{item.def}</span>
              </li>
            ))}
          </ul>
        </div>

        <div className="bg-gradient-to-br from-secondary/10 to-accent/10 dark:from-dark-secondary/10 dark:to-dark-accent/10 rounded-2xl shadow-sm p-6 md:p-8 border border-secondary/20 dark:border-dark-secondary/20">
          <div className="flex items-center mb-5">
            <span className="w-10 h-10 rounded-full bg-purple-600 text-white flex items-center justify-center mr-3">
              <svg xmlns="http://www.w3.org/2000/svg" className="h-5 w-5" viewBox="0 0 20 20" fill="currentColor">
                <path d="M2 10a8 8 0 018-8v8h8a8 8 0 11-16 0z" />
                <path d="M12 2.252A8.014 8.014 0 0117.748 8H12V2.252z" />
              </svg>
            </span>
            <h3 className="text-xl font-bold text-foreground dark:text-dark-foreground">{t("benefits_of_retirement_planning")}</h3>
          </div>
          <ul className="space-y-4">
            {[
              { benefit: t("financial_security"), desc: t("ensure_you_have_enough_money_to_maintain") },
              { benefit: t("peace_of_mind"), desc: t("reduce_anxiety_about_the_future_by_having") },
              { benefit: t("tax_advantages"), desc: t("take_advantage_of_tax_deferred_or_tax") },
              { benefit: t("legacy_planning"), desc: t("create_a_plan_for_transferring_wealth_to") },
              { benefit: t("healthcare_readiness"), desc: t("prepare_for_potential_medical_expenses_that") }
            ].map((item, index) => (
              <li key={index} className="flex">
                <span className="font-semibold text-secondary dark:text-dark-secondary min-w-[120px] md:min-w-[140px]">{item.benefit}:</span>
                <span className="text-muted-foreground dark:text-dark-muted-foreground">{item.desc}</span>
              </li>
            ))}
          </ul>
        </div>
      </div>

      {/* Retirement Strategies Section */}
      <div className="bg-gradient-to-br from-success/10 to-accent/10 dark:from-dark-success/10 dark:to-dark-accent/10 rounded-2xl shadow-sm p-6 md:p-8 mb-10 border border-success/20 dark:border-dark-success/20">
        <div className="flex items-center mb-6">
          <span className="w-10 h-10 rounded-full bg-green-600 text-white flex items-center justify-center mr-3">
            <svg xmlns="http://www.w3.org/2000/svg" className="h-5 w-5" viewBox="0 0 20 20" fill="currentColor">
              <path fillRule="evenodd" d="M6.267 3.455a3.066 3.066 0 001.745-.723 3.066 3.066 0 013.976 0 3.066 3.066 0 001.745.723 3.066 3.066 0 012.812 2.812c.051.643.304 1.254.723 1.745a3.066 3.066 0 010 3.976 3.066 3.066 0 00-.723 1.745 3.066 3.066 0 01-2.812 2.812 3.066 3.066 0 00-1.745.723 3.066 3.066 0 01-3.976 0 3.066 3.066 0 00-1.745-.723 3.066 3.066 0 01-2.812-2.812 3.066 3.066 0 00-.723-1.745 3.066 3.066 0 010-3.976 3.066 3.066 0 00.723-1.745 3.066 3.066 0 012.812-2.812zm7.44 5.252a1 1 0 00-1.414-1.414L9 10.586 7.707 9.293a1 1 0 00-1.414 1.414l2 2a1 1 0 001.414 0l4-4z" clipRule="evenodd" />
            </svg>
          </span>
          <h3 className="text-xl font-bold text-foreground dark:text-dark-foreground">{t("smart_retirement_strategies")}</h3>
        </div>
        
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {[
            {
              tip: t("start_early"),
              desc: t("the_power_of_compound_interest_means_that"),
              icon: (
                <svg xmlns="http://www.w3.org/2000/svg" className="h-5 w-5" viewBox="0 0 20 20" fill="currentColor">
                  <path fillRule="evenodd" d="M10 18a8 8 0 100-16 8 8 0 000 16zm1-12a1 1 0 10-2 0v4a1 1 0 00.293.707l2.828 2.829a1 1 0 101.415-1.415L11 9.586V6z" clipRule="evenodd" />
                </svg>
              )
            },
            {
              tip: t("maximize_employer_match"),
              desc: t("if_your_employer_offers_matching_contributions"),
              icon: (
                <svg xmlns="http://www.w3.org/2000/svg" className="h-5 w-5" viewBox="0 0 20 20" fill="currentColor">
                  <path d="M8.433 7.418c.155-.103.346-.196.567-.267v1.698a2.305 2.305 0 01-.567-.267C8.07 8.34 8 8.114 8 8c0-.114.07-.34.433-.582zM11 12.849v-1.698c.22.071.412.164.567.267.364.243.433.468.433.582 0 .114-.07.34-.433.582a2.305 2.305 0 01-.567.267z" />
                  <path fillRule="evenodd" d="M10 18a8 8 0 100-16 8 8 0 000 16zm1-13a1 1 0 10-2 0v.092a4.535 4.535 0 00-1.676.662C6.602 6.234 6 7.009 6 8c0 .99.602 1.765 1.324 2.246.48.32 1.054.545 1.676.662v1.941c-.391-.127-.68-.317-.843-.504a1 1 0 10-1.51 1.31c.562.649 1.413 1.076 2.353 1.253V15a1 1 0 102 0v-.092a4.535 4.535 0 001.676-.662C13.398 13.766 14 12.991 14 12c0-.99-.602-1.765-1.324-2.246A4.535 4.535 0 0011 9.092V7.151c.391.127.68.317.843.504a1 1 0 101.511-1.31c-.563-.649-1.413-1.076-2.354-1.253V5z" clipRule="evenodd" />
                </svg>
              )
            },
            {
              tip: t("diversify_retirement_accounts"),
              desc: t("consider_a_mix_of_traditional_tax_deferred"),
              icon: (
                <svg xmlns="http://www.w3.org/2000/svg" className="h-5 w-5" viewBox="0 0 20 20" fill="currentColor">
                  <path d="M5 3a2 2 0 00-2 2v2a2 2 0 002 2h2a2 2 0 002-2V5a2 2 0 00-2-2H5zM5 11a2 2 0 00-2 2v2a2 2 0 002 2h2a2 2 0 002-2v-2a2 2 0 00-2-2H5zM11 5a2 2 0 012-2h2a2 2 0 012 2v2a2 2 0 01-2 2h-2a2 2 0 01-2-2V5zM11 13a2 2 0 012-2h2a2 2 0 012 2v2a2 2 0 01-2 2h-2a2 2 0 01-2-2v-2z" />
                </svg>
              )
            },
            {
              tip: t("adjust_strategy_over_time"),
              desc: t("gradually_shift_from_growth_oriented_investments"),
              icon: (
                <svg xmlns="http://www.w3.org/2000/svg" className="h-5 w-5" viewBox="0 0 20 20" fill="currentColor">
                  <path fillRule="evenodd" d="M4 2a1 1 0 011 1v2.101a7.002 7.002 0 0111.601 2.566 1 1 0 11-1.885.666A5.002 5.002 0 005.999 7H9a1 1 0 010 2H4a1 1 0 01-1-1V3a1 1 0 011-1zm.008 9.057a1 1 0 011.276.61A5.002 5.002 0 0014.001 13H11a1 1 0 110-2h5a1 1 0 011 1v5a1 1 0 11-2 0v-2.101a7.002 7.002 0 01-11.601-2.566 1 1 0 01.61-1.276z" clipRule="evenodd" />
                </svg>
              )
            }
          ].map((item, index) => (
            <div key={index} className="flex p-4 bg-subtle-background dark:bg-dark-subtle-background rounded-xl">
              <div className="flex-shrink-0 w-10 h-10 rounded-full bg-green-100 dark:bg-green-900/30 text-green-600 dark:text-green-400 flex items-center justify-center mr-4">
                {item.icon}
              </div>
              <div>
                <h4 className="font-semibold text-foreground dark:text-dark-foreground mb-1">{item.tip}</h4>
                <p className="text-muted-foreground dark:text-dark-muted-foreground text-sm">{item.desc}</p>
              </div>
            </div>
          ))}
        </div>
      </div>

      {/* The 4% Rule Section */}
      <div className="bg-gradient-to-br from-warning/10 to-warning/20 dark:from-dark-warning/10 dark:to-dark-warning/20 rounded-2xl shadow-sm p-6 md:p-8 mb-10 border border-warning/20 dark:border-dark-warning/20">
        <div className="flex items-center mb-4">
          <span className="w-10 h-10 rounded-full bg-amber-600 text-white flex items-center justify-center mr-3">
            <svg xmlns="http://www.w3.org/2000/svg" className="h-5 w-5" viewBox="0 0 20 20" fill="currentColor">
              <path fillRule="evenodd" d="M11.3 1.046A1 1 0 0112 2v5h4a1 1 0 01.82 1.573l-7 10A1 1 0 018 18v-5H4a1 1 0 01-.82-1.573l7-10a1 1 0 011.12-.38z" clipRule="evenodd" />
            </svg>
          </span>
          <h3 className="text-xl font-bold text-foreground dark:text-dark-foreground">{t("the_4_rule")}</h3>
        </div>
        
        <p className="text-muted-foreground dark:text-dark-muted-foreground mb-6 leading-relaxed">
          {t("the_4_rule_is_a_guideline_used")}
        </p>
        
        <div className="bg-card dark:bg-dark-card rounded-xl p-5 shadow-sm border border-subtle-border dark:border-dark-subtle-border">
          <h4 className="font-semibold text-foreground dark:text-dark-foreground mb-3">{t("how_it_works")}</h4>
          <ul className="space-y-3">
            <li className="flex items-center">
              <span className="w-6 h-6 rounded-full bg-amber-100 dark:bg-amber-900/30 text-amber-600 dark:text-amber-400 flex items-center justify-center mr-3 text-xs font-bold">1</span>
              <span className="text-muted-foreground dark:text-dark-muted-foreground">{t("in_the_first_year_of_retirement_withdraw")}</span>
            </li>
            <li className="flex items-center">
              <span className="w-6 h-6 rounded-full bg-amber-100 dark:bg-amber-900/30 text-amber-600 dark:text-amber-400 flex items-center justify-center mr-3 text-xs font-bold">2</span>
              <span className="text-muted-foreground dark:text-dark-muted-foreground">{t("in_subsequent_years_adjust_the_dollar_amount")}</span>
            </li>
            <li className="flex items-center">
              <span className="w-6 h-6 rounded-full bg-amber-100 dark:bg-amber-900/30 text-amber-600 dark:text-amber-400 flex items-center justify-center mr-3 text-xs font-bold">3</span>
              <span className="text-muted-foreground dark:text-dark-muted-foreground">{t("example_with_1_million_saved_you_could")}</span>
            </li>
          </ul>
        </div>
      </div>

      {/* FAQ Section */}
      <FaqSection faqData={retirementFaqData} />

      {/* CTA Section */}
      <div className="mt-12 text-center">
        <p className="text-muted-foreground dark:text-dark-muted-foreground mb-6">{t("ready_to_explore_other_calculators")}</p>
        <LocalizedAnchor href="/calculators" className="inline-flex items-center justify-center px-6 py-3 bg-purple-600 text-white font-medium rounded-lg shadow-sm hover:bg-blue-700 focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-2 transition-colors duration-200">
          {t("try_our_calculators")}
          <svg xmlns="http://www.w3.org/2000/svg" className="h-5 w-5 ml-2" viewBox="0 0 20 20" fill="currentColor">
            <path fillRule="evenodd" d="M10.293 5.293a1 1 0 011.414 0l4 4a1 1 0 010 1.414l-4 4a1 1 0 01-1.414-1.414L12.586 11H5a1 1 0 110-2h7.586l-2.293-2.293a1 1 0 010-1.414z" clipRule="evenodd" />
          </svg>
        </LocalizedAnchor>
      </div>
    </section>
  );
}