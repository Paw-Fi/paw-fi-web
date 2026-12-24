import { useT } from "@/i18n/react";
import { LocalizedAnchor } from "@/i18n/anchor";
export function BudgetingComparisonLinks() {
  const t = useT("geo");
  return (
    <section
      aria-labelledby="budgeting-comparison-guides"
      className="border-border/50 bg-muted/20 border-y py-12"
    >
      <div className="container mx-auto max-w-6xl px-4 md:px-6">
        <h2
          id="budgeting-comparison-guides"
          className="text-foreground text-2xl font-bold tracking-tight"
        >
          {t("compare_budgeting_apps_before_you_choose")}
        </h2>
        <p className="text-muted-foreground mt-3 max-w-3xl leading-7">
          {t("review_current_prices_free_plan_limits_budgeting")}
        </p>
        <div className="mt-6 flex flex-wrap gap-3">
          <LocalizedAnchor
            href="/budgeting-app-2026"
            className="bg-primary text-primary-foreground rounded-full px-5 py-3 text-sm font-semibold"
          >
            {t("best_budgeting_apps_in_2026")}
          </LocalizedAnchor>
          <LocalizedAnchor
            href="/free-budgeting-app"
            className="border-border bg-background text-foreground rounded-full border px-5 py-3 text-sm font-semibold"
          >
            {t("best_free_budgeting_apps")}
          </LocalizedAnchor>
          <LocalizedAnchor
            href="/splitwise-alternative"
            className="border-border bg-background text-foreground rounded-full border px-5 py-3 text-sm font-semibold"
          >
            {t("moneko_vs_splitwise")}
          </LocalizedAnchor>
          <LocalizedAnchor
            href="/ai-budgeting-app"
            className="border-border bg-background text-foreground rounded-full border px-5 py-3 text-sm font-semibold"
          >
            {t("how_monekos_ai_budgeting_works")}
          </LocalizedAnchor>
        </div>
      </div>
    </section>
  );
}
