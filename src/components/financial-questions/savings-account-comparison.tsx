import { Footer } from "@/components/homepage/footer";
import { HomeHeader } from "@/components/index/header";

const comparison = [
  [
    "Access",
    "Withdraw when you need the money, subject to the bank’s terms.",
    "The term has a maturity date. Early withdrawal may carry a penalty.",
  ],
  [
    "Interest rate",
    "Usually variable. The bank can change it after you deposit.",
    "Usually fixed for the term on a traditional CD.",
  ],
  [
    "Example use",
    "Emergency savings or money you may need on short notice.",
    "Money set aside for a known date after the CD matures.",
  ],
];

export function SavingsAccountComparison({ title }: { title: string }) {
  return (
    <div className="bg-background text-foreground min-h-screen">
      <HomeHeader />
      <main className="mx-auto max-w-4xl space-y-9 px-5 pt-28 pb-16 sm:px-8 sm:pt-36">
        <header>
          <a className="text-primary underline" href="/questions">
            Financial questions
          </a>
          <h1 className="mt-4 text-4xl font-extrabold tracking-tight sm:text-5xl">
            {title}
          </h1>
          <p className="text-muted-foreground mt-5 text-lg leading-relaxed">
            A high-yield savings account is useful when you need access to your
            money on short notice. A traditional certificate of deposit (CD) can
            make sense when you can leave the money untouched until a fixed date
            and want a rate that stays the same during that term.
          </p>
        </header>
        <section>
          <h2 className="text-2xl font-semibold">
            Access, interest, and when each fits
          </h2>
          <div className="border-border mt-4 overflow-x-auto rounded-xl border">
            <table className="w-full min-w-[36rem] border-collapse text-left text-sm leading-relaxed">
              <thead className="bg-muted">
                <tr>
                  <th scope="col" className="p-4">
                    Feature
                  </th>
                  <th scope="col" className="p-4">
                    High-yield savings account
                  </th>
                  <th scope="col" className="p-4">
                    Traditional CD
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
            What to check before you open an account
          </h2>
          <p>
            Compare the annual percentage yield (APY), minimum balance, fees,
            and withdrawal rules. For a CD, confirm the maturity date,
            early-withdrawal penalty, and whether it renews automatically.
          </p>
          <p>
            In the US, eligible savings deposits and CDs at an FDIC-insured bank
            count toward coverage of $250,000 per depositor, per insured bank,
            per ownership category.{" "}
            <a
              className="text-primary underline"
              href="https://www.fdic.gov/resources/deposit-insurance/faq"
            >
              Check FDIC coverage
            </a>
            .
          </p>
        </section>
        <section className="space-y-3 leading-relaxed">
          <h2 className="text-2xl font-semibold">
            In Canada, compare a HISA and a GIC
          </h2>
          <p>
            A high-interest savings account (HISA) is the flexible option. A
            guaranteed investment certificate (GIC) can have a fixed term, with
            access depending on whether it is redeemable. CDIC covers eligible
            deposits at member institutions up to CAD $100,000 per insured
            category, including principal and interest.{" "}
            <a
              className="text-primary underline"
              href="https://www.cdic.ca/depositors/whats-covered/"
            >
              Check CDIC coverage
            </a>
            .
          </p>
        </section>
        <p>
          <a
            className="text-primary underline"
            href="/calculators/saving-goals-calculator"
          >
            Estimate how long it may take to reach a savings target
          </a>
          .
        </p>
      </main>
      <Footer />
    </div>
  );
}
