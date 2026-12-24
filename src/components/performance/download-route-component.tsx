"use client";

import { Link } from "@tanstack/react-router";
import { Helmet } from "@dr.pogodin/react-helmet";
import { getCanonicalUrl } from "@/utils/canonical";
import { seo } from "@/utils/seo";
import { HomeHeader } from "@/components/index/header";
import { Footer } from "@/components/homepage/footer";
import { BudgetingComparisonLinks } from "@/components/geo/budgeting-comparison-links";
import AmbientHalo from "@/components/ui/ambient-halo";
import { AppleDownloadButton } from "@/components/ui/apple-download-button";
import { AndroidDownloadButton } from "@/components/ui/android-download-button";
import { RetroBeeperSection } from "@/components/download/retro-beeper-section";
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
    answer:
      "t:download.yes_you_can_download_moneko_for_ios",
  },
  {
    id: "download-what-next",
    question: "t:download.what_can_i_do_after_i_download",
    answer:
      "t:download.you_can_track_expenses_organize_budgets_with",
  },
  {
    id: "download-household",
    question: "t:download.does_moneko_support_shared_budgets_for_couples",
    answer:
      "t:download.yes_moneko_includes_household_mode_for_shared",
  },
];

export function DownloadRouteComponent() {
  const t = useT("download");
  const META_TITLE = useLocalized(META_TITLE_MESSAGES);
  const META_DESCRIPTION = useLocalized(META_DESCRIPTION_MESSAGES);
  const META_KEYWORDS = useLocalized(META_KEYWORDS_MESSAGES);
  const downloadFaqItems = useLocalized(downloadFaqItemsMessages);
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

      <main className="relative z-10 mx-auto max-w-[1200px] px-4 pt-32 pb-24 md:px-6">
        {/* Retro Beeper Section (Hero) */}
        <RetroBeeperSection />

        <section className="px-6 py-20">
          <div className="mx-auto max-w-4xl space-y-12 text-center">
            <div className="space-y-4">
              <h2 className="mb-4 text-3xl font-bold text-slate-900 dark:text-white">
                {t("download_the_moneko_budgeting_app")}
              </h2>
              <p className="mx-auto max-w-2xl text-lg leading-relaxed text-slate-600 dark:text-slate-400">
                {t("moneko_is_a_modern_expense_tracker_and")}
              </p>
            </div>

            <div className="grid grid-cols-1 gap-6 md:grid-cols-3">
              <div className="flex flex-col rounded-3xl border border-gray-200 bg-gray-50 p-8 text-left dark:border-gray-800 dark:bg-gray-900">
                <div className="mb-6 flex h-10 w-10 items-center justify-center rounded-xl border border-slate-200 bg-white text-slate-900 shadow-sm dark:border-slate-800 dark:bg-black dark:text-white">
                  <svg
                    xmlns="http://www.w3.org/2000/svg"
                    width="20"
                    height="20"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <path d="M21 12V7H5a2 2 0 0 1 0-4h14v4" />
                    <path d="M3 5v14a2 2 0 0 0 2 2h16v-5" />
                    <path d="M18 12a2 2 0 0 0 0 4h4v-4Z" />
                  </svg>
                </div>
                <h3 className="mb-2 text-xl font-semibold text-slate-900 dark:text-white">
                  {t("pockets_system")}
                </h3>
                <p className="mb-6 flex-1 text-slate-500 dark:text-slate-400">
                  {t("plan_and_allocate_money_using_a_digital")}
                </p>
                <Link
                  to="/features/pockets-system"
                  className="hover:text-primary group inline-flex cursor-pointer items-center text-sm font-medium text-slate-900 transition-colors dark:text-white"
                >
                  {t("learn_more")}{" "}
                  <svg
                    className="ml-1 h-4 w-4 transition-transform group-hover:translate-x-1"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                  >
                    <path d="M5 12h14m-7-7 7 7-7 7" />
                  </svg>
                </Link>
              </div>

              <div className="flex flex-col rounded-3xl border border-gray-200 bg-gray-50 p-8 text-left dark:border-gray-800 dark:bg-gray-900">
                <div className="mb-6 flex h-10 w-10 items-center justify-center rounded-xl border border-slate-200 bg-white text-slate-900 shadow-sm dark:border-slate-800 dark:bg-black dark:text-white">
                  <svg
                    xmlns="http://www.w3.org/2000/svg"
                    width="20"
                    height="20"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
                    <circle cx="9" cy="7" r="4" />
                    <path d="M22 21v-2a4 4 0 0 0-3-3.87" />
                    <path d="M16 3.13a4 4 0 0 1 0 7.75" />
                  </svg>
                </div>
                <h3 className="mb-2 text-xl font-semibold text-slate-900 dark:text-white">
                  {t("household_mode")}
                </h3>
                <p className="mb-6 flex-1 text-slate-500 dark:text-slate-400">
                  {t("a_joint_expense_tracker_for_couples_and")}
                </p>
                <Link
                  to="/features/household-mode"
                  className="hover:text-primary group inline-flex cursor-pointer items-center text-sm font-medium text-slate-900 transition-colors dark:text-white"
                >
                  {t("how_it_works")}{" "}
                  <svg
                    className="ml-1 h-4 w-4 transition-transform group-hover:translate-x-1"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                  >
                    <path d="M5 12h14m-7-7 7 7-7 7" />
                  </svg>
                </Link>
              </div>

              <div className="flex flex-col rounded-3xl border border-gray-200 bg-gray-50 p-8 text-left dark:border-gray-800 dark:bg-gray-900">
                <div className="mb-6 flex h-10 w-10 items-center justify-center rounded-xl border border-slate-200 bg-white text-slate-900 shadow-sm dark:border-slate-800 dark:bg-black dark:text-white">
                  <svg
                    xmlns="http://www.w3.org/2000/svg"
                    width="20"
                    height="20"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <polyline points="22 7 13.5 15.5 8.5 10.5 2 17" />
                    <polyline points="16 7 22 7 22 13" />
                  </svg>
                </div>
                <h3 className="mb-2 text-xl font-semibold text-slate-900 dark:text-white">
                  {t("ai_insights")}
                </h3>
                <p className="mb-6 flex-1 text-slate-500 dark:text-slate-400">
                  {t("ask_questions_about_your_money_spot_trends")}
                </p>
                <Link
                  to="/features/ai-insights"
                  className="hover:text-primary group inline-flex cursor-pointer items-center text-sm font-medium text-slate-900 transition-colors dark:text-white"
                >
                  {t("explore_insights")}{" "}
                  <svg
                    className="ml-1 h-4 w-4 transition-transform group-hover:translate-x-1"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                  >
                    <path d="M5 12h14m-7-7 7 7-7 7" />
                  </svg>
                </Link>
              </div>
            </div>

            <div className="mt-14 border-t border-slate-100 pt-10 dark:border-slate-800">
              <FAQSection
                items={downloadFaqItems}
                eyebrowText={t("download_faq")}
                title={t("common_questions_before_you_install")}
                subtitle={t("quick_answers_about_downloading_moneko_for_ios")}
                sectionClassName="min-h-0 px-0 py-0"
              />
            </div>
          </div>
        </section>

        {/* Final CTA (Centered bottom section) */}
        <section className="container mx-auto mb-12 px-4 py-24 text-center">
          <h2 className="mb-6 text-4xl font-bold tracking-tight text-slate-900 dark:text-white">
            {t("ready_to_budget_from_your_phone")}
          </h2>
          <p className="mx-auto mb-10 max-w-xl text-lg text-slate-600 dark:text-slate-400">
            {t("download_moneko_to_track_expenses_review_ai")}
          </p>
          <div className="flex flex-col items-center justify-center gap-4 sm:flex-row">
            <AppleDownloadButton className="h-[52px]" />
            <AndroidDownloadButton className="h-[52px]" />
          </div>
          <div className="mt-12 flex items-center justify-center gap-8 text-sm font-medium text-slate-500 dark:text-slate-400">
            <span className="flex items-center gap-2">
              <svg
                xmlns="http://www.w3.org/2000/svg"
                width="16"
                height="16"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <rect width="18" height="11" x="3" y="11" rx="2" ry="2" />
                <path d="M7 11V7a5 5 0 0 1 10 0v4" />
              </svg>
              {t("private_by_default")}
            </span>
            <span className="flex items-center gap-2">
              <svg
                xmlns="http://www.w3.org/2000/svg"
                width="16"
                height="16"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10" />
                <path d="m9 12 2 2 4-4" />
              </svg>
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
