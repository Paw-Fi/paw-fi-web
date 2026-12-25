"use client";

import { createFileRoute, useNavigate } from "@tanstack/react-router";
import {
  ArrowLeft,
  Bell,
  Check,
  Rocket,
  Palette,
  TestTube,
} from "lucide-react";
import { motion } from "framer-motion";
import {
  createMonekoFreeOffer,
  monekoAvailableLanguages,
} from "@/utils/app-schema";
import { seo } from "@/utils/seo";
import { getCanonicalUrl } from "@/utils/canonical";
import { DotPattern } from "@/components/ui/dot-pattern";
import { BackgroundBeamsWithCollision } from "@/components/ui/background-beams-with-collision";
import {
  ArcTimeline,
  type ArcTimelineItem,
} from "@/components/ui/arc-timeline";
import { FaqSection } from "@/components/ui/faq-section";
import { MobileAppPreviewCarousel } from "@/components/shared/mobile-app-preview-carousel";
import { cn } from "@/lib/utils";

import { MonekoIcon } from "@/components/shared/moneko-icon";
import { AppleDownloadButton } from "@/components/ui/apple-download-button";
import { AndroidDownloadButton } from "@/components/ui/android-download-button";
import { Entrance } from "@/components/ui/entrance";
import { useLocalized, useT } from "@/i18n/react";
import { getT, localizeSync } from "@/i18n/store";

export const Route = createFileRoute("/couple-budgeting")({
  component: CoupleBudgetingPage,
  head: ({ match }) => {
  const t = getT(match.context.locale, "couple-budgeting");
    const pageUrl = getCanonicalUrl("/couple-budgeting");
    const title = t("budgeting_app_for_couples_moneko_manage_money");
    const description =
      t("stop_arguing_about_money_and_start_achieving");
    const keywords =
      t("couple_budgeting_app_budgeting_app_for_couples");

    const meta = seo({
      title: title,
      description: description,
      keywords: keywords,
      image: "https://moneko.io/og-img-couple-budgeting.png", // A dedicated OG image is recommended
      url: pageUrl,
    });
    const structuredData = {
      "@context": "https://schema.org",
      "@graph": [
        {
          "@type": "Organization",
          "@id": "https://moneko.io/#organization",
          name: "Moneko",
          url: "https://moneko.io",
          logo: "https://moneko.io/icon.svg",
        },
        {
          "@type": "WebSite",
          "@id": "https://moneko.io/#website",
          name: "Moneko",
          url: "https://moneko.io",
          publisher: { "@id": "https://moneko.io/#organization" },
        },
        {
          "@type": "WebPage",
          "@id": pageUrl,
          url: pageUrl,
          name: title,
          description: description,
          isPartOf: { "@id": "https://moneko.io/#website" },
          breadcrumb: {
            "@type": "BreadcrumbList",
            itemListElement: [
              {
                "@type": "ListItem",
                position: 1,
                name: t("home"),
                item: "https://moneko.io",
              },
              {
                "@type": "ListItem",
                position: 2,
                name: t("couple_budgeting_app"),
                item: pageUrl,
              },
            ],
          },
          inLanguage: "en-US",
          primaryImageOfPage: "https://moneko.io/og-img-couple-budgeting.png",
        },
        {
          "@type": "SoftwareApplication",
          name: t("moneko_budgeting_for_couples"),
          applicationCategory: "FinanceApplication",
          operatingSystem: "iOS, Android",
          availableLanguage: monekoAvailableLanguages,
          offers: createMonekoFreeOffer(pageUrl),
          description:
            t("the_ai_powered_mobile_app_that_helps"),
        },
        {
          "@type": "FAQPage",
          "@id": pageUrl + "#faq",
          mainEntity: [
            {
              "@type": "Question",
              name: t("how_does_a_shared_budgeting_app_help"),
              acceptedAnswer: {
                "@type": "Answer",
                text: t("a_shared_budgeting_app_like_moneko_provides"),
              },
            },
            {
              "@type": "Question",
              name: t("can_we_keep_some_expenses_private"),
              acceptedAnswer: {
                "@type": "Answer",
                text: t("absolutely_moneko_is_designed_for_real"),
              },
            },
            {
              "@type": "Question",
              name: t("is_this_app_suitable_for_unmarried_couples"),
              acceptedAnswer: {
                "@type": "Answer",
                text: t("yes_moneko_is_perfect_for_any_couple"),
              },
            },
          ],
        },
      ],
    };

    return {
      meta,
      links: [
        {
          rel: "canonical",
          href: pageUrl,
        },
      ],
      scripts: [
        {
          type: "application/ld+json",
          children: JSON.stringify(
            localizeSync(match.context.locale, structuredData),
          ),
        },
      ],
    };
  },
});

// Apple-like easing curves following design system

const featuresMessages = [
  {
    title: "t:couple-budgeting.shared_expense_tracking",
    description:
      "t:couple-budgeting.see_who_paid_for_what_settle_up",
    icon: Bell,
    premium: true,
  },
  {
    title: "t:couple-budgeting.joint_savings_goals",
    description:
      "t:couple-budgeting.saving_for_a_house_vacation_or_wedding",
    icon: Rocket,
    premium: true,
  },
  {
    title: "t:couple-budgeting.customizable_budgets",
    description:
      "t:couple-budgeting.create_shared_budgets_for_categories_like",
    icon: Palette,
    premium: true,
  },
  {
    title: "t:couple-budgeting.ai_powered_insights",
    description:
      "t:couple-budgeting.our_smart_ai_analyzes_your_spending_patterns",
    icon: TestTube,
    premium: true,
  },
];

// FAQ content (kept factual, non-promissory)
const coupleBudgetingFaqMessages = [
  {
    question: "t:couple-budgeting.how_does_a_shared_budgeting_app_help",
    answer:
      "t:couple-budgeting.a_shared_budgeting_app_like_moneko_provides",
  },
  {
    question: "t:couple-budgeting.can_we_keep_some_expenses_private",
    answer:
      "t:couple-budgeting.absolutely_moneko_is_designed_for_real",
  },
  {
    question: "t:couple-budgeting.is_this_app_suitable_for_unmarried_couples",
    answer:
      "t:couple-budgeting.yes_moneko_is_perfect_for_any_couple",
  },
];

const containerVariants = {
  hidden: { opacity: 0 },
  visible: {
    opacity: 1,
    transition: {
      duration: 0.6,
      staggerChildren: 0.1,
      delayChildren: 0.2,
    },
  },
};

const itemVariants = {
  hidden: { opacity: 0, y: 20 },
  visible: {
    opacity: 1,
    y: 0,
    transition: {
      duration: 0.6,
      ease: "easeOut" as any,
    },
  },
};

function CoupleBudgetingPage() {
  const t = useT("couple-budgeting");
  const features = useLocalized(featuresMessages);
  const coupleBudgetingFaq = useLocalized(coupleBudgetingFaqMessages);
  const navigate = useNavigate();

  return (
    <div className="relative min-h-screen overflow-hidden bg-white dark:bg-gray-900">
      {/* Background Beams with Collision - Rotated for meteor effect */}
      <BackgroundBeamsWithCollision className="fixed inset-0 z-0 h-screen"></BackgroundBeamsWithCollision>

      {/* Dotted grid pattern overlay - exactly like Uninbox */}
      <DotPattern
        className={cn(
          "pointer-events-none fixed inset-0 z-[1] opacity-30 dark:opacity-15",
          "[mask-image:radial-gradient(1200px_circle_at_center,white,transparent)]",
        )}
        cr={1}
        cx={20}
        cy={20}
      />

      {/* Header - Exact Uninbox style */}
      <header className="fixed top-0 right-0 left-0 z-50 border-b border-slate-200/50 bg-white/70 backdrop-blur-xl dark:border-slate-700/50 dark:bg-gray-900/70">
        <div className="mx-auto max-w-6xl px-6 py-4">
          <div className="flex items-center justify-between">
            <MonekoIcon />
            <motion.button
              onClick={() => navigate({ to: "/" })}
              className="flex items-center gap-2 rounded-md px-3 py-2 text-sm text-slate-600 transition-all duration-200 hover:bg-slate-100/50 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800/50 dark:hover:text-slate-200"
              initial={{ opacity: 0, x: 20 }}
              animate={{ opacity: 1, x: 0 }}
              transition={{ duration: 0.6, delay: 0.1 }}
              whileHover={{ x: -2 }}
            >
              <ArrowLeft className="h-4 w-4" />
              {t("back_to_home")}
            </motion.button>
          </div>
        </div>
      </header>

      {/* Main Content */}
      <main className="relative z-10">
        {/* Hero Section - Exact Uninbox style */}
        <section className="px-6 py-24 pt-30">
          <Entrance duration={0.6} className="mx-auto max-w-4xl">
            <div className="text-center">
              <Entrance y={20} duration={0.6} delay={0.2} className="mb-8">
                <h1 className="text-5xl leading-tight font-bold tracking-tight text-slate-800 sm:text-6xl lg:text-7xl dark:text-slate-200">
                  {t.rich("shared_finances_simplified_by_ai", [<br />])}{" "}
                </h1>
              </Entrance>

              <Entrance
                as="p"
                y={20}
                duration={0.6}
                delay={0.3}
                className="mx-auto mb-10 max-w-2xl text-lg leading-relaxed text-slate-600 sm:text-xl dark:text-slate-400"
              >
                {t("your_ai_powered_couple_budgeting_assistant")}
              </Entrance>

              <Entrance
                y={20}
                duration={0.6}
                delay={0.4}
                className="mx-auto flex max-w-xl flex-col items-center gap-3"
              >
                <div className="flex flex-col justify-center gap-3 sm:flex-row">
                  <AppleDownloadButton />
                  <AndroidDownloadButton />
                </div>
                <p className="text-center text-sm text-slate-500 dark:text-slate-400">
                  {t("prefer_to_learn_more_first_see_how")}
                </p>
              </Entrance>
            </div>
          </Entrance>
        </section>

        <MobileAppPreviewCarousel
          className="px-6"
          title={t("smarter_couple_budgeting_with_ai")}
          description={t("moneko_gives_you_and_your_partner_a")}
        />

        {/* Features Section - Exact Uninbox style */}
        <section className="px-6 py-20">
          <motion.div
            className="mx-auto max-w-5xl"
            variants={containerVariants}
            initial="hidden"
            whileInView="visible"
            viewport={{ once: true, margin: "-50px" }}
          >
            <motion.h2
              className="mb-16 text-center text-4xl font-bold tracking-tight text-slate-800 sm:text-5xl dark:text-slate-200"
              variants={itemVariants}
            >
              {t("built_for_financial_teamwork")}
            </motion.h2>

            <div className="grid gap-6 md:grid-cols-2">
              {features.map((feature, index) => {
                const Icon = feature.icon;
                return (
                  <motion.div
                    key={index}
                    className="rounded-2xl border border-slate-200/50 bg-white p-6 shadow-sm transition-all duration-200 hover:border-slate-300 hover:shadow-md sm:p-8 dark:border-slate-700/50 dark:bg-slate-800 dark:hover:border-slate-600"
                    variants={itemVariants}
                    whileHover={{ y: -2 }}
                  >
                    <div className="mb-6 flex items-start justify-between">
                      <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-slate-100 dark:bg-slate-700">
                        <Icon className="h-5 w-5 text-slate-600 dark:text-slate-300" />
                      </div>
                      <div className="rounded-full bg-slate-800 px-3 py-1 text-xs font-semibold tracking-wide text-white uppercase dark:bg-slate-200 dark:text-slate-800">
                        {t("premium")}
                      </div>
                    </div>
                    <h3 className="mb-3 text-xl font-semibold text-slate-800 dark:text-slate-200">
                      {feature.title}
                    </h3>
                    <p className="leading-relaxed text-slate-600 dark:text-slate-400">
                      {feature.description}
                    </p>
                  </motion.div>
                );
              })}
            </div>
          </motion.div>
        </section>

        {/* FAQ */}
        <div id="faq">
          <FaqSection
            faqData={coupleBudgetingFaq}
            title={t("your_questions_answered")}
          />
        </div>
      </main>
    </div>
  );
}
