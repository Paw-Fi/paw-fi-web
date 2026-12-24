"use client";

import { Link } from "@tanstack/react-router";
import { Helmet } from "@dr.pogodin/react-helmet";
import { getCanonicalUrl } from "@/utils/canonical";
import { Lock, ShieldCheck, TrendingUp, Users, Wallet } from "lucide-react";
import { HomeHeader } from "@/components/index/header";
import { Footer } from "@/components/homepage/footer";
import { BudgetingComparisonLinks } from "@/components/geo/budgeting-comparison-links";
import { AppleDownloadButton } from "@/components/ui/apple-download-button";
import { AndroidDownloadButton } from "@/components/ui/android-download-button";
import { PlatformCards } from "@/components/shared/platform-cards";
import { Card } from "@/components/ui/card";
import FAQSection, { FAQItem } from "@/components/homepage/new/faq-section";
import { useLocalized, useT } from "@/i18n/react";

const META_TITLE_MESSAGES = "t:download.download_moneko_ios_android";
const META_DESCRIPTION_MESSAGES =
  "t:download.download_moneko_for_iphone_or_android_to";
const META_KEYWORDS_MESSAGES =
  "t:download.download_moneko_moneko_app_budgeting_app_ios";

const downloadFaqItemsMessages: FAQItem[] = [
  {
    id: "download-platforms",
    question: "t:download.is_moneko_available_on_iphone_and_android",
    answer: "t:download.yes_you_can_download_moneko_for_ios",
  },
  {
    id: "download-what-next",
    question: "t:download.what_can_i_do_after_i_download",
    answer: "t:download.you_can_track_expenses_organize_budgets_with",
  },
  {
    id: "download-household",
    question: "t:download.does_moneko_support_shared_budgets_for_couples",
    answer: "t:download.yes_moneko_includes_household_mode_for_shared",
  },
];

export function DownloadRouteComponent() {
  const t = useT("download");
  const META_TITLE = useLocalized(META_TITLE_MESSAGES);
  const META_DESCRIPTION = useLocalized(META_DESCRIPTION_MESSAGES);
  const META_KEYWORDS = useLocalized(META_KEYWORDS_MESSAGES);
  const downloadFaqItems = useLocalized(downloadFaqItemsMessages);
  const features = useLocalized(featureMessages);

  return (
    <div className="relative min-h-screen overflow-hidden bg-white font-sans selection:bg-gray-100 dark:bg-[#050505] dark:selection:bg-gray-800">
      <Helmet>
        <title>{META_TITLE}</title>
        <meta name="description" content={META_DESCRIPTION} />
        <meta name="keywords" content={META_KEYWORDS} />
        <link rel="canonical" href={getCanonicalUrl("/download")} />
      </Helmet>

      {/* Background Decor - Subtle Technical Grid (Consistent with How It Works) */}
      <div className="pointer-events-none fixed inset-0 z-0">
        <div className="absolute inset-0 bg-[linear-gradient(to_right,#80808012_1px,transparent_1px),linear-gradient(to_bottom,#80808012_1px,transparent_1px)] [mask-image:radial-gradient(ellipse_60%_50%_at_50%_0%,#000_70%,transparent_100%)] bg-[size:40px_40px]" />
      </div>

      <HomeHeader />

      <main className="relative z-10 mx-auto max-w-6xl space-y-24 px-4 pt-28 pb-24 sm:px-6">
        <section className="motion-safe:animate-in motion-safe:fade-in motion-safe:slide-in-from-bottom-3 motion-safe:duration-500">
          <header className="mx-auto max-w-3xl text-center">
            <h1 className="text-foreground text-4xl font-bold tracking-tight text-balance sm:text-5xl">
              {t.rich("moneko_download_for_ios_android", [
                <span className="text-primary" />,
              ])}
            </h1>
            <p className="text-muted-foreground mt-4 text-lg leading-relaxed text-pretty">
              {t("choose_your_platform_to_get_the_latest")}
            </p>
          </header>
          <PlatformCards phoneFirst className="mt-10" />
        </section>

        <section>
          <div className="mx-auto max-w-2xl text-center">
            <h2 className={sectionHeading}>
              {t("download_the_moneko_budgeting_app")}
            </h2>
            <p className="text-muted-foreground mt-4 leading-relaxed">
              {t("moneko_is_a_modern_expense_tracker_and")}
            </p>
          </div>
          <div className="mt-10 grid gap-4 md:grid-cols-3">
            {features.map(({ to, icon: Icon, title, text, action }) => (
              <Link key={to} to={to} className="group rounded-2xl">
                <Card className="h-full gap-0 rounded-2xl p-6 transition-transform duration-200 group-hover:-translate-y-0.5">
                  <Icon aria-hidden className="text-primary h-6 w-6" />
                  <h3 className="mt-4 text-lg font-semibold">{title}</h3>
                  <p className="text-muted-foreground mt-2 flex-1 text-sm leading-relaxed">
                    {text}
                  </p>
                  <span className="text-primary mt-4 text-sm font-medium underline-offset-4 group-hover:underline">
                    {action}
                  </span>
                </Card>
              </Link>
            ))}
          </div>
        </section>

        <FAQSection
          items={downloadFaqItems}
          eyebrowText={t("download_faq")}
          title={t("common_questions_before_you_install")}
          subtitle={t("quick_answers_about_downloading_moneko_for_ios")}
          sectionClassName="!min-h-0 !px-0 !py-0"
        />

        <section className="bg-primary/10 rounded-3xl px-6 py-12 text-center">
          <h2 className={sectionHeading}>
            {t("ready_to_budget_from_your_phone")}
          </h2>
          <p className="text-muted-foreground mx-auto mt-4 max-w-xl leading-relaxed">
            {t("download_moneko_to_track_expenses_review_ai")}
          </p>
          <div className="mt-8 flex flex-col items-center justify-center gap-4 sm:flex-row">
            <AppleDownloadButton className="h-[52px]" />
            <AndroidDownloadButton className="h-[52px]" />
          </div>
          <div className="text-muted-foreground mt-8 flex flex-wrap items-center justify-center gap-x-8 gap-y-2 text-sm font-medium">
            <span className="flex items-center gap-2">
              <Lock aria-hidden className="h-4 w-4" />
              {t("private_by_default")}
            </span>
            <span className="flex items-center gap-2">
              <ShieldCheck aria-hidden className="h-4 w-4" />
              {t("secure_account_access")}
            </span>
          </div>
        </section>
      </main>
      <BudgetingComparisonLinks />
      <Footer />
    </div>
  );
}

const sectionHeading =
  "text-foreground text-2xl font-bold tracking-tight text-balance sm:text-3xl";

const featureMessages = [
  {
    to: "/features/pockets-system",
    icon: Wallet,
    title: "t:download.pockets_system",
    text: "t:download.plan_and_allocate_money_using_a_digital",
    action: "t:download.learn_more",
  },
  {
    to: "/features/household-mode",
    icon: Users,
    title: "t:download.household_mode",
    text: "t:download.a_joint_expense_tracker_for_couples_and",
    action: "t:download.how_it_works",
  },
  {
    to: "/features/ai-insights",
    icon: TrendingUp,
    title: "t:download.ai_insights",
    text: "t:download.ask_questions_about_your_money_spot_trends",
    action: "t:download.explore_insights",
  },
] as const;
