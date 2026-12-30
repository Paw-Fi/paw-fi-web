"use client";

import { useEffect, useMemo, useState } from "react";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import {
  ArrowLeft,
  ArrowRight,
  Check,
  Flame,
  Globe2,
  Infinity,
  Lock,
  MessageSquare,
  ShieldCheck,
  Sparkles,
  TrendingUp,
  Users,
  Wallet,
  Zap,
} from "lucide-react";
import { motion, type Variants } from "framer-motion";
import { Entrance } from "@/components/ui/entrance";
import { seo } from "@/utils/seo";
import { getCanonicalUrl } from "@/utils/canonical";
import {
  monekoAvailableLanguages,
} from "@/utils/app-schema";
import { DotPattern } from "@/components/ui/dot-pattern";
import { BackgroundBeamsWithCollision } from "@/components/ui/background-beams-with-collision";
import { MobileAppPreviewCarousel } from "@/components/shared/mobile-app-preview-carousel";
import { UserCommunityShowcase } from "@/components/homepage/user-community-showcase";
import { CompareWithChatGptButton } from "@/components/homepage/compare-with-chatgpt-button";
import { FaqSection } from "@/components/ui/faq-section";
import { MonekoIcon } from "@/components/shared/moneko-icon";
import { useInView } from "react-intersection-observer";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
  DEFAULT_REGIONAL_PRICING_COUNTRY,
  detectRegionalPricingCountry,
  getRegionalCountryOptions,
  getRegionalPriceLabels,
  saveRegionalPricingCountry,
} from "@/lib/regional-pricing";
import { useAuth } from "@/contexts/auth-context";
import { cn } from "@/lib/utils";
import { useLocale, useLocalized, useT } from "@/i18n/react";
import { getLocaleInfo } from "@/i18n/locales";
import { getT, localizeSync } from "@/i18n/store";

export const Route = createFileRoute("/lifetime-deal")({
  component: LifetimeDealPage,
  head: ({ match }) => {
  const t = getT(match.context.locale, "lifetime-deal");
  const faqItems = localizeSync(match.context.locale, faqItemsMessages);
    const pageUrl = getCanonicalUrl("/lifetime-deal");
    const title =
      t("moneko_plus_lifetime_one_time_payment");
    const description =
      t("unlock_moneko_plus_for_a_single_one");
    const keywords =
      t("moneko_lifetime_deal_budgeting_app_lifetime");

    const meta = seo({
      title,
      description,
      keywords,
      image: "https://moneko.io/og-img.png",
      url: pageUrl,
    });

    const structuredData = {
      "@context": "https://schema.org",
      "@graph": [
        {
          "@type": "Product",
          "@id": `${pageUrl}#product`,
          name: t("moneko_plus_lifetime_access"),
          description,
          image: "https://moneko.io/og-img.png",
          brand: {
            "@type": "Brand",
            name: "Moneko",
          },
          category: "FinanceApplication",
          operatingSystem: "iOS, Android, Web",
          availableLanguage: monekoAvailableLanguages,
        },
        {
          "@type": "WebPage",
          "@id": pageUrl,
          url: pageUrl,
          name: title,
          description,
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
                name: t("lifetime_deal"),
                item: pageUrl,
              },
            ],
          },
        },
        {
          "@type": "FAQPage",
          "@id": `${pageUrl}#faq`,
          mainEntity: faqItems.map((item) => ({
            "@type": "Question",
            name: item.question,
            acceptedAnswer: {
              "@type": "Answer",
              text: item.answer,
            },
          })),
        },
      ],
    };

    return {
      meta,
      links: [{ rel: "canonical", href: pageUrl }],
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

const lifetimeFeaturesMessages = [
  {
    title: "t:lifetime-deal.whatsapp_telegram_capture",
    description:
      "t:lifetime-deal.log_expenses_directly_inside_whatsapp_or",
    icon: MessageSquare,
    badge: "t:lifetime-deal.lifetime",
  },
  {
    title: "t:lifetime-deal.zero_based_pocket_envelopes",
    description:
      "t:lifetime-deal.give_every_dollar_a_clear_job_before",
    icon: Wallet,
    badge: "t:lifetime-deal.unlimited",
  },
  {
    title: "t:lifetime-deal.shared_household_spaces",
    description:
      "t:lifetime-deal.manage_joint_expenses_and_split_bills_with",
    icon: Users,
    badge: "t:lifetime-deal.household",
  },
  {
    title: "t:lifetime-deal.ai_scenarios_forecasting",
    description:
      "t:lifetime-deal.simulate_what_if_financial_choices_before",
    icon: TrendingUp,
    badge: "t:lifetime-deal.ai_predictive",
  },
  {
    title: "t:lifetime-deal.multi_currency_live_forex",
    description:
      "t:lifetime-deal.earn_spend_and_save_across_40_native",
    icon: Globe2,
    badge: "t:lifetime-deal.global",
  },
  {
    title: "t:lifetime-deal.plaid_bank_sync_receipt_sync",
    description:
      "t:lifetime-deal.connect_12_000_us_canadian_financial",
    icon: Zap,
    badge: "t:lifetime-deal.automated",
  },
];

const includedChecklistMessages = [
  "t:lifetime-deal.unlimited_ai_expense_capture_text_receipt_photo",
  "t:lifetime-deal.whatsapp_telegram_instant_messaging_capture",
  "t:lifetime-deal.unlimited_pocket_creation_for_zero_based",
  "t:lifetime-deal.household_mode_multi_member_shared_budgeting",
  "t:lifetime-deal.one_license_shared_across_all_your_household",
  "t:lifetime-deal.automated_recurring_bills_salaries_and",
  "t:lifetime-deal.scenario_planning_engine_with_predictive_what_if",
  "t:lifetime-deal.live_exchange_rates_40_supported_global",
  "t:lifetime-deal.native_multi_currency_balances_with_aggregate",
  "t:lifetime-deal.plaid_bank_sync_for_us_canada_financial",
  "t:lifetime-deal.email_receipt_auto_forwarding_and_parsing",
  "t:lifetime-deal.financial_health_score_reports_with_personalized",
  "t:lifetime-deal.biometric_app_lock_for_complete_privacy_on",
  "t:lifetime-deal.priority_vip_support_from_the_core_engineering",
  "t:lifetime-deal.all_future_moneko_plus_features_major_upgrades",
];

const faqItemsMessages = [
  {
    question: "t:lifetime-deal.what_exactly_is_included_in_the_moneko",
    answer:
      "t:lifetime-deal.you_receive_permanent_full_access_to_all",
  },
  {
    question: "t:lifetime-deal.are_there_any_hidden_renewal_fees_or",
    answer:
      "t:lifetime-deal.none_this_is_a_true_single_one",
  },
  {
    question: "t:lifetime-deal.can_i_share_my_lifetime_plan_with",
    answer:
      "t:lifetime-deal.yes_moneko_includes_household_spaces_a_single",
  },
  {
    question: "t:lifetime-deal.how_does_the_30_day_money_back",
    answer:
      "t:lifetime-deal.if_moneko_does_not_save_you_time",
  },
  {
    question: "t:lifetime-deal.what_if_i_already_have_an_active",
    answer:
      "t:lifetime-deal.if_you_are_currently_on_a_monthly",
  },
];

const containerVariants: Variants = {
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

const itemVariants: Variants = {
  hidden: { opacity: 0, y: 20 },
  visible: {
    opacity: 1,
    y: 0,
    transition: {
      duration: 0.6,
      ease: "easeOut",
    },
  },
};

function LifetimeDealPage() {
  const t = useT("lifetime-deal");
  const lifetimeFeatures = useLocalized(lifetimeFeaturesMessages);
  const includedChecklist = useLocalized(includedChecklistMessages);
  const faqItems = useLocalized(faqItemsMessages);
  const navigate = useNavigate();
  const { user } = useAuth();
  const [pricingCountry, setPricingCountry] = useState(
    DEFAULT_REGIONAL_PRICING_COUNTRY,
  );

  const { ref: heroRef, inView: heroInView } = useInView({
    threshold: 0,
    rootMargin: "-100px 0px 0px 0px",
    initialInView: true,
  });

  useEffect(() => {
    setPricingCountry(detectRegionalPricingCountry());
  }, []);

  const regionalPrices = useMemo(
    () => getRegionalPriceLabels(pricingCountry),
    [pricingCountry],
  );

  const locale = useLocale();
  const countryOptions = useMemo(
    () =>
      getRegionalCountryOptions(
        // English keeps following the browser's regional wording.
        locale !== "en"
          ? getLocaleInfo(locale).intl
          : typeof navigator === "undefined"
            ? "en"
            : navigator.language,
      ),
    [locale],
  );

  const handleCheckout = () => {
    if (user) {
      navigate({
        to: "/checkout",
        search: { plan: "lifetime" },
      });
    } else {
      navigate({
        to: "/register",
        search: { redirect: "/checkout?plan=lifetime" },
      });
    }
  };

  return (
    <div className="relative min-h-screen overflow-hidden bg-white selection:bg-amber-500/20 selection:text-amber-600 dark:bg-gray-900">
      {/* Background Beams with Collision */}
      <BackgroundBeamsWithCollision className="fixed inset-0 z-0 h-screen" />

      {/* Dotted grid pattern overlay */}
      <DotPattern
        className={cn(
          "pointer-events-none fixed inset-0 z-[1] opacity-30 dark:opacity-15",
          "[mask-image:radial-gradient(1200px_circle_at_center,white,transparent)]",
        )}
        cr={1}
        cx={20}
        cy={20}
      />

      {/* Header */}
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
        {/* Hero Section */}
        <section ref={heroRef} className="px-6 py-24 pt-32 sm:pt-36">
          <Entrance duration={0.6} className="mx-auto max-w-4xl">
            <div className="text-center">
              {/* Purchase type and pricing region. The server doesn't know the
                  visitor's country: region and price stay hidden until the
                  browser has chosen them. */}
              <motion.div
                className="mb-6 flex flex-wrap items-center justify-center gap-3 text-xs font-semibold uppercase tracking-wide text-amber-600 dark:text-amber-400"
                initial={{ opacity: 0, y: 20 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: 0.6, delay: 0.2 }}
              >
                <div className="inline-flex items-center gap-2 rounded-full border border-amber-500/30 bg-amber-500/10 px-3.5 py-1 text-amber-700 dark:text-amber-300">
                  <Flame className="h-4 w-4 fill-amber-500 text-amber-500" />
                  <span>{t("one_time_purchase")}</span>
                </div>

                <div className="flex items-center gap-1.5 text-xs text-slate-600 dark:text-slate-400">
                  <Globe2 className="h-3.5 w-3.5 shrink-0" />
                  <label htmlFor="geo-select" className="sr-only">
                    {t("select_region")}
                  </label>
                  <select
                    id="geo-select"
                    value={pricingCountry}
                    onChange={(e) => {
                      const next = saveRegionalPricingCountry(e.target.value);
                      setPricingCountry(next);
                    }}
                    className="cursor-pointer bg-transparent font-medium text-slate-800 underline decoration-slate-300 underline-offset-4 outline-none hover:text-slate-950 dark:text-slate-200 dark:decoration-slate-600 dark:hover:text-white"
                  >
                    {countryOptions.map((country) => (
                      <option
                        key={country.code}
                        value={country.code}
                        className="bg-white text-slate-900 dark:bg-slate-900 dark:text-slate-100"
                      >
                        {country.name} ({regionalPrices.market.currencyCode})
                      </option>
                    ))}
                  </select>
                </div>
              </motion.div>

              <Entrance y={20} duration={0.6} delay={0.3} className="mb-6">
                <h1 className="text-5xl leading-tight font-bold tracking-tight text-slate-800 sm:text-6xl lg:text-7xl dark:text-slate-200">
                  {t.rich("own_your_financial_system_never_pay", [<br />, <span className="text-slate-500 font-normal dark:text-slate-400" />])}
                </h1>
              </Entrance>

              <Entrance
                as="p"
                y={20}
                duration={0.6}
                delay={0.4}
                className="mx-auto mb-10 max-w-2xl text-lg leading-relaxed text-slate-600 sm:text-xl dark:text-slate-400"
              >
                {t("get_moneko_plus_with_a_single_payment")}
              </Entrance>

              {/* Price Presentation Card */}
              <motion.div
                className="mx-auto max-w-xl rounded-3xl border border-slate-200/80 bg-white/80 p-6 shadow-xl backdrop-blur-md sm:p-8 dark:border-slate-700/80 dark:bg-slate-800/80"
                initial={{ opacity: 0, y: 20 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: 0.6, delay: 0.5 }}
              >
                <div className="flex flex-col gap-4 sm:flex-row sm:items-baseline sm:justify-between">
                  <div className="text-left">
                    <div className="flex items-baseline gap-3">
                      <span className="text-4xl sm:text-5xl font-extrabold text-slate-900 tracking-tight dark:text-white">
                        {regionalPrices.lifetime}
                      </span>
                    </div>
                    <p className="mt-1 text-xs font-semibold uppercase tracking-wider text-amber-600 dark:text-amber-400">
                      {t("one_payment_lifetime_ownership")}
                    </p>
                  </div>

                </div>

                <div className="mt-6 pt-6 border-t border-slate-200/80 dark:border-slate-700/80">
                  <Button
                    size="lg"
                    onClick={handleCheckout}
                    className="w-full h-auto min-h-14 py-3 whitespace-normal bg-slate-900 text-white hover:bg-slate-800 font-bold text-base rounded-2xl shadow-lg transition-all active:scale-[0.98] dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white"
                  >
                    <span>{t("claim_lifetime_access")}</span>
                    <ArrowRight className="ml-2 h-4 w-4" />
                  </Button>
                </div>

                <div className="mt-5 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500 dark:text-slate-400">
                  <span className="inline-flex items-center gap-1.5">
                    <ShieldCheck className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
                    {t("30_day_money_back_guarantee")}
                  </span>
                  <span className="inline-flex items-center gap-1.5">
                    <Infinity className="h-4 w-4 text-amber-600 dark:text-amber-400" />
                    {t("all_future_plus_updates_included")}
                  </span>
                  <span className="inline-flex items-center gap-1.5">
                    <Lock className="h-4 w-4 text-blue-600 dark:text-blue-400" />
                    {t("processed_securely_with_stripe")}
                  </span>
                </div>
              </motion.div>
            </div>
          </Entrance>
        </section>

        {/* App Showcase Carousel */}
        <MobileAppPreviewCarousel
          className="px-6"
          title={t("everything_in_moneko_plus_unlocked_forever")}
          description={t("add_expenses_by_chat_follow_your_spending")}
        />

        {/* Features Section */}
        <section className="px-6 py-20">
          <motion.div
            className="mx-auto max-w-6xl"
            variants={containerVariants}
            initial="hidden"
            whileInView="visible"
            viewport={{ once: true, margin: "-50px" }}
          >
            <div className="text-center mb-16">
              <Badge
                variant="outline"
                className="mb-3 border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300 font-bold uppercase text-xs"
              >
                {t("zero_bloat_pure_utility")}
              </Badge>
              <motion.h2
                className="text-4xl font-bold tracking-tight text-slate-800 sm:text-5xl dark:text-slate-200"
                variants={itemVariants}
              >
                {t("built_for_lifetime_financial_freedom")}
              </motion.h2>
              <motion.p
                className="mt-4 text-base text-slate-600 max-w-2xl mx-auto dark:text-slate-400"
                variants={itemVariants}
              >
                {t("every_feature_in_moneko_plus_is_engineered")}
              </motion.p>
            </div>

            <div className="grid gap-6 md:grid-cols-2 lg:grid-cols-3">
              {lifetimeFeatures.map((feature, index) => {
                const Icon = feature.icon;
                return (
                  <motion.div
                    key={index}
                    className="flex flex-col justify-between rounded-2xl border border-slate-200/50 bg-white p-6 shadow-sm transition-all duration-200 hover:border-slate-300 hover:shadow-md sm:p-8 dark:border-slate-700/50 dark:bg-slate-800 dark:hover:border-slate-600"
                    variants={itemVariants}
                    whileHover={{ y: -2 }}
                  >
                    <div>
                      <div className="mb-6 flex items-start justify-between">
                        <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-slate-100 dark:bg-slate-700">
                          <Icon className="h-5 w-5 text-slate-600 dark:text-slate-300" />
                        </div>
                        <div className="rounded-full bg-slate-800 px-3 py-1 text-[11px] font-semibold tracking-wide text-white uppercase dark:bg-slate-200 dark:text-slate-800">
                          {feature.badge}
                        </div>
                      </div>
                      <h3 className="mb-3 text-xl font-semibold text-slate-800 dark:text-slate-200">
                        {feature.title}
                      </h3>
                      <p className="leading-relaxed text-sm text-slate-600 dark:text-slate-400">
                        {feature.description}
                      </p>
                    </div>
                  </motion.div>
                );
              })}
            </div>
          </motion.div>
        </section>

        {/* User Community Showcase - Real App Store Ratings & Reviews */}
        <section className="py-12">
          <UserCommunityShowcase />
        </section>

        {/* Subscription Math / Comparison Section */}
        <section className="px-6 py-20">
          <motion.div
            className="mx-auto max-w-5xl"
            variants={containerVariants}
            initial="hidden"
            whileInView="visible"
            viewport={{ once: true, margin: "-50px" }}
          >
            <div className="text-center mb-12">
              <span className="text-xs font-bold uppercase tracking-widest text-amber-600 dark:text-amber-400">
                {t("the_math_behind_lifetime")}
              </span>
              <h2 className="mt-2 text-3xl font-extrabold tracking-tight text-slate-800 sm:text-4xl dark:text-slate-200">
                {t("stop_paying_annual_rent_on_your_financial")}
              </h2>
              <p className="mt-3 text-base text-slate-600 max-w-2xl mx-auto dark:text-slate-400">
                {t("mainstream_budgeting_apps_charge_10_to_15")}
              </p>
            </div>

            <div className="rounded-3xl border border-slate-200/80 bg-white/80 p-6 shadow-sm overflow-x-auto dark:border-slate-700/80 dark:bg-slate-800/80">
              <table className="w-full text-left text-sm border-collapse min-w-[500px]">
                <thead>
                  <tr className="border-b border-slate-200 text-xs uppercase tracking-wider text-slate-500 dark:border-slate-700 dark:text-slate-400">
                    <th className="py-3 px-4 font-semibold">{t("time_horizon")}</th>
                    <th className="py-3 px-4 font-semibold">{t("typical_saas_app_12_mo")}</th>
                    <th className="py-3 px-4 font-semibold">{t("ynab_copilot_100_120_yr")}</th>
                    <th className="py-3 px-4 font-bold text-slate-900 bg-slate-100/60 rounded-t-lg dark:text-white dark:bg-slate-700/60">
                      {t("moneko_lifetime")}
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-700/60">
                  <tr>
                    <td className="py-4 px-4 font-medium text-slate-900 dark:text-white">{t("year_1")}</td>
                    <td className="py-4 px-4 text-slate-600 dark:text-slate-400">$144.00</td>
                    <td className="py-4 px-4 text-slate-600 dark:text-slate-400">$109.99</td>
                    <td className="py-4 px-4 font-bold text-slate-900 bg-slate-100/40 dark:text-white dark:bg-slate-700/40">
                      {t.rich("paid_once", [], { lifetime: regionalPrices.lifetime })}
                    </td>
                  </tr>
                  <tr>
                    <td className="py-4 px-4 font-medium text-slate-900 dark:text-white">{t("year_3")}</td>
                    <td className="py-4 px-4 text-slate-600 dark:text-slate-400">$432.00</td>
                    <td className="py-4 px-4 text-slate-600 dark:text-slate-400">$329.97</td>
                    <td className="py-4 px-4 font-bold text-emerald-600 bg-slate-100/40 dark:text-emerald-400 dark:bg-slate-700/40">
                      {t("0_saved_230")}
                    </td>
                  </tr>
                  <tr>
                    <td className="py-4 px-4 font-medium text-slate-900 dark:text-white">{t("year_5")}</td>
                    <td className="py-4 px-4 text-slate-600 dark:text-slate-400">$720.00</td>
                    <td className="py-4 px-4 text-slate-600 dark:text-slate-400">$549.95</td>
                    <td className="py-4 px-4 font-bold text-emerald-600 bg-slate-100/40 dark:text-emerald-400 dark:bg-slate-700/40">
                      {t("0_saved_450")}
                    </td>
                  </tr>
                  <tr className="bg-slate-50/50 dark:bg-slate-900/30 font-medium">
                    <td className="py-4 px-4 text-slate-900 font-semibold dark:text-white">
                      {t("cancel_consequences")}
                    </td>
                    <td className="py-4 px-4 text-rose-600 text-xs dark:text-rose-400">
                      {t("lose_access_history")}
                    </td>
                    <td className="py-4 px-4 text-rose-600 text-xs dark:text-rose-400">
                      {t("locked_out_of_bank_sync")}
                    </td>
                    <td className="py-4 px-4 text-emerald-600 text-xs bg-slate-100/60 font-semibold rounded-b-lg dark:text-emerald-400 dark:bg-slate-700/60">
                      {t("permanent_full_access_forever")}
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>

            <div className="mt-8 flex justify-center">
              <CompareWithChatGptButton
                source="compare-pricings-with-chatgpt"
                topic="pricing"
                label={t("compare_pricings_with_chatgpt")}
                className="border-slate-300/80 bg-white hover:bg-slate-50 text-slate-900 rounded-full shadow-sm dark:border-slate-700 dark:bg-slate-800 dark:hover:bg-slate-700 dark:text-white"
              />
            </div>
          </motion.div>
        </section>

        {/* Feature Entitlement Checklist */}
        <section className="px-6 py-12">
          <motion.div
            className="mx-auto max-w-5xl rounded-3xl border border-slate-200/80 bg-white/60 p-8 sm:p-12 backdrop-blur-md dark:border-slate-700/80 dark:bg-slate-800/60"
            variants={containerVariants}
            initial="hidden"
            whileInView="visible"
            viewport={{ once: true, margin: "-50px" }}
          >
            <div className="mb-8">
              <Badge
                variant="outline"
                className="mb-2 border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 font-bold uppercase text-[11px]"
              >
                {t("complete_access")}
              </Badge>
              <h2 className="text-2xl sm:text-3xl font-extrabold text-slate-900 dark:text-white">
                {t("everything_included_in_your_lifetime_deal")}
              </h2>
              <p className="text-slate-600 text-sm mt-1 dark:text-slate-400">
                {t("full_feature_entitlement_permanently_tied_to")}
              </p>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              {includedChecklist.map((feature, i) => (
                <div key={i} className="flex items-start gap-3">
                  <div className="h-5 w-5 shrink-0 rounded-full bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 flex items-center justify-center mt-0.5">
                    <Check className="h-3.5 w-3.5" />
                  </div>
                  <span className="text-sm font-medium text-slate-800 dark:text-slate-200">
                    {feature}
                  </span>
                </div>
              ))}
            </div>
          </motion.div>
        </section>

        {/* FAQ Section */}
        <div id="faq" className="px-6">
          <FaqSection
            faqData={faqItems}
            title={t("frequently_asked_questions")}
          />
        </div>

        {/* Final High-Impact CTA Section */}
        <section className="px-6 py-20">
          <motion.div
            className="mx-auto max-w-4xl rounded-3xl border-2 border-slate-200/80 bg-white/90 p-8 text-center shadow-xl sm:p-14 backdrop-blur-md dark:border-slate-700/80 dark:bg-slate-800/90"
            variants={containerVariants}
            initial="hidden"
            whileInView="visible"
            viewport={{ once: true, margin: "-50px" }}
          >
            <h2 className="text-3xl sm:text-4xl lg:text-5xl font-extrabold text-slate-900 tracking-tight max-w-2xl mx-auto mb-4 dark:text-white">
              {t("take_back_control_of_your_finances_today")}
            </h2>
            <p className="text-slate-600 text-base max-w-xl mx-auto mb-8 dark:text-slate-400">
              {t.rich("get_lifetime_access_to_moneko_plus_for", [], { lifetime: regionalPrices.lifetime })}
            </p>

            <div className="flex flex-col sm:flex-row items-center justify-center gap-4 max-w-md mx-auto">
              <Button
                size="lg"
                onClick={handleCheckout}
                className="w-full h-auto min-h-14 py-3 whitespace-normal bg-slate-900 text-white hover:bg-slate-800 font-bold text-base rounded-2xl shadow-lg transition-transform active:scale-[0.98] dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white"
              >
                <span>{t("get_lifetime_access_now")}</span>
                <ArrowRight className="ml-2 h-4 w-4" />
              </Button>
            </div>

            <div className="mt-8 flex flex-wrap items-center justify-center gap-6 text-xs text-slate-500 dark:text-slate-400">
              <span className="flex items-center gap-1.5">
                <ShieldCheck className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
                {t("30_day_money_back_guarantee_2")}
              </span>
              <span className="flex items-center gap-1.5">
                <Lock className="h-4 w-4 text-blue-600 dark:text-blue-400" />
                {t("secure_stripe_checkout")}
              </span>
            </div>
          </motion.div>
        </section>
      </main>

      {/* Floating Bottom Compare with ChatGPT Button on Scroll */}
      {!heroInView && (
        <div className="animate-in fade-in slide-in-from-bottom-5 zoom-in-95 fixed right-0 bottom-6 left-0 z-50 mx-auto flex w-full max-w-[90%] justify-center duration-300 sm:bottom-10 sm:max-w-max">
          <CompareWithChatGptButton
            source="compare-pricings-with-chatgpt"
            topic="pricing"
            label={t("compare_pricings_with_chatgpt")}
            labelClassName="truncate"
            className="border-primary/20 bg-background/80 hover:bg-background/95 text-foreground group w-full rounded-full shadow-[0_8px_30px_rgba(var(--primary),0.2)] backdrop-blur-md transition-all duration-300 sm:w-auto"
          />
        </div>
      )}
    </div>
  );
}
