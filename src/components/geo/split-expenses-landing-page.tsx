import settlementScreenshot from "@assets/videos/mockups/3.png";
import { Footer } from "@/components/homepage/footer";
import { HomeHeader } from "@/components/index/header";
import { AndroidDownloadButton } from "@/components/ui/android-download-button";
import { AppleDownloadButton } from "@/components/ui/apple-download-button";

export function SplitExpensesLandingPage() {
  return (
    <div className="bg-background text-foreground min-h-screen">
      <HomeHeader />
      <main className="mx-auto max-w-6xl px-5 pt-28 sm:px-8 sm:pt-36">
        <section className="grid items-center gap-8 pb-16 md:grid-cols-[1fr_auto] md:gap-16">
          <div className="max-w-2xl">
            <h1 className="text-4xl font-extrabold tracking-tight sm:text-6xl">
              Split bills and see who owes what
            </h1>
            <p className="text-muted-foreground mt-5 text-lg leading-relaxed">
              Use a shared Space in Moneko to split rent, groceries, or a trip
              with your partner, roommates, or friends. Record who paid, choose
              how to divide the cost, and see what each person needs to repay.
            </p>
            <div className="mt-8 flex flex-wrap gap-3">
              <AppleDownloadButton className="w-auto" />
              <AndroidDownloadButton className="w-auto" />
            </div>
          </div>
          <img
            src={settlementScreenshot}
            alt="Moneko’s Settlement screen with balances and suggested repayments in a shared Space"
            width={1206}
            height={2622}
            className="border-border mx-auto h-auto w-48 rounded-2xl border shadow-sm sm:w-56"
          />
        </section>

        <section className="border-border border-t py-12">
          <h2 className="text-3xl font-semibold tracking-tight">
            How a shared grocery bill works
          </h2>
          <ol className="text-muted-foreground mt-5 ml-5 max-w-3xl list-decimal space-y-3 leading-relaxed">
            <li>
              Alex pays $72 for groceries and records the expense in a shared
              Space.
            </li>
            <li>
              Alex and Sam split it equally. Each share is $36, so Sam owes Alex
              $36.
            </li>
            <li>
              After Sam pays Alex separately, record a $36 settlement in Moneko
              to clear that balance.
            </li>
          </ol>
          <p className="text-muted-foreground mt-5 max-w-3xl leading-relaxed">
            Use equal splits for routine expenses or enter custom amounts when
            people owe different shares. The Space keeps track of balances as
            you add more bills and record repayments.
          </p>
          <ul className="mt-6 flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:gap-6">
            <li>
              <a
                className="text-primary underline underline-offset-4"
                href="/help/how-to-split-expenses-moneko"
              >
                How to split an expense
              </a>
            </li>
            <li>
              <a
                className="text-primary underline underline-offset-4"
                href="/help/how-settlements-work-in-moneko"
              >
                How to record a settlement
              </a>
            </li>
            <li>
              <a
                className="text-primary underline underline-offset-4"
                href="/shared-expense-tracker"
              >
                Track household spending over time
              </a>
            </li>
          </ul>
        </section>
      </main>
      <Footer />
    </div>
  );
}
