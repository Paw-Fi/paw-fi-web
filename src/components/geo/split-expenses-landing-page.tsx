import settlementScreenshot from "@assets/copies/videos-mockups-3.webp";
import { Footer } from "@/components/homepage/footer";
import { HomeHeader } from "@/components/index/header";
import { AndroidDownloadButton } from "@/components/ui/android-download-button";
import { AppleDownloadButton } from "@/components/ui/apple-download-button";
import { useT } from "@/i18n/react";
import { LocalizedAnchor } from "@/i18n/anchor";

export function SplitExpensesLandingPage() {
  const t = useT("geo");
  return (
    <div className="bg-background text-foreground min-h-screen">
      <HomeHeader />
      <main className="mx-auto max-w-6xl px-5 pt-28 sm:px-8 sm:pt-36">
        <section className="grid items-center gap-8 pb-16 md:grid-cols-[1fr_auto] md:gap-16">
          <div className="max-w-2xl">
            <h1 className="text-4xl font-extrabold tracking-tight sm:text-6xl">
              {t("split_bills_and_see_who_owes_what")}
            </h1>
            <p className="text-muted-foreground mt-5 text-lg leading-relaxed">
              {t("use_a_shared_space_in_moneko_to")}
            </p>
            <div className="mt-8 flex flex-wrap gap-3">
              <AppleDownloadButton className="w-auto" />
              <AndroidDownloadButton className="w-auto" />
            </div>
          </div>
          <img
            src={settlementScreenshot}
            alt={t("monekos_settlement_screen_with_balances_and")}
            width={1206}
            height={2622}
            className="border-border mx-auto h-auto w-48 rounded-2xl border shadow-sm sm:w-56"
          />
        </section>

        <section className="border-border border-t py-12">
          <h2 className="text-3xl font-semibold tracking-tight">
            {t("how_a_shared_grocery_bill_works")}
          </h2>
          <ol className="text-muted-foreground mt-5 ml-5 max-w-3xl list-decimal space-y-3 leading-relaxed">
            <li>
              {t("alex_pays_72_for_groceries_and_records")}
            </li>
            <li>
              {t("alex_and_sam_split_it_equally_each")}
            </li>
            <li>
              {t("after_sam_pays_alex_separately_record_a")}
            </li>
          </ol>
          <p className="text-muted-foreground mt-5 max-w-3xl leading-relaxed">
            {t("use_equal_splits_for_routine_expenses_or")}
          </p>
          <ul className="mt-6 flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:gap-6">
            <li>
              <LocalizedAnchor
                className="text-primary underline underline-offset-4"
                href="/help/how-to-split-expenses-moneko"
              >
                {t("how_to_split_an_expense")}
              </LocalizedAnchor>
            </li>
            <li>
              <LocalizedAnchor
                className="text-primary underline underline-offset-4"
                href="/help/how-settlements-work-in-moneko"
              >
                {t("how_to_record_a_settlement")}
              </LocalizedAnchor>
            </li>
            <li>
              <LocalizedAnchor
                className="text-primary underline underline-offset-4"
                href="/shared-expense-tracker"
              >
                {t("track_household_spending_over_time")}
              </LocalizedAnchor>
            </li>
          </ul>
        </section>
      </main>
      <Footer />
    </div>
  );
}
