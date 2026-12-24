import { ArrowUpRight, Lock } from "lucide-react";
import webScreenshotDark from "@/assets/images/app/web-app-dark.webp";
import webScreenshotLight from "@/assets/images/app/web-app-light.webp";
import { Button } from "@/components/ui/button";
import { ThemedScreenshot } from "@/components/ui/themed-screenshot";
import { useT } from "@/i18n/react";
import { WEB_APP_URL } from "@/lib/external-links";

export function DashboardShowcase() {
  const t = useT("home");

  return (
    <section className="relative z-10 px-4 py-24 sm:px-6 sm:py-32 lg:px-8">
      <div className="mx-auto max-w-6xl">
        <div className="mb-12 text-center">
          <h2 className="text-foreground font-lato mb-6 text-4xl leading-tight font-bold sm:text-5xl md:text-6xl">
            {t("your_ai_budgeting_dashboard")}
          </h2>
          <p className="text-muted-foreground font-lato mx-auto max-w-3xl text-xl leading-relaxed">
            {t("your_budgets_wallets_recurring_payments")}
          </p>
        </div>

        <div className="border-border overflow-hidden rounded-2xl border shadow-2xl">
          <p className="border-border text-muted-foreground flex items-center justify-center gap-2 border-b px-6 py-3 text-sm">
            <Lock aria-hidden className="size-3.5" />
            {new URL(WEB_APP_URL).host}
          </p>
          <ThemedScreenshot
            light={webScreenshotLight}
            dark={webScreenshotDark}
            alt={t("your_ai_budgeting_dashboard")}
            width={1440}
            height={900}
            className="h-auto w-full"
          />
        </div>

        <div className="mt-8 text-center">
          <Button
            asChild
            size="lg"
            className="px-8 py-3 text-lg font-semibold dark:text-white"
          >
            <a href={WEB_APP_URL}>
              {t("open_the_web_app")}
              <ArrowUpRight aria-hidden />
            </a>
          </Button>
        </div>
      </div>
    </section>
  );
}
