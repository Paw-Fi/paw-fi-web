import { AnimatePresence, motion, Variants } from "framer-motion";
import { seo } from "@/utils/seo";
import { AmbientHaloLayout } from "@/layouts/ambient-halo-layout";
import { BudgetingComparisonLinks } from "@/components/geo/budgeting-comparison-links";
import { useEffect, useMemo, useState } from "react";
import { usePrefersReducedMotion } from "@/hooks/use-prefers-reduced-motion";
import { toast } from "react-toastify";
import { useNavigate } from "@tanstack/react-router";
import { supabase } from "@/lib/supabase";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  Check,
  ChevronRight,
  Globe2,
  Loader2,
  Rocket,
  ShieldCheck,
  Sparkles,
  Target,
  Users,
  Zap,
} from "lucide-react";
import { HomeHeader } from "@/components/index/header";
import classNames from "classnames";
import { FaqSection } from "@/components/ui/faq-section";
import { PricingCardsGrid } from "@/components/pricing/pricing-cards-grid";
import { StructuredData } from "@/components/seo/structured-data";
import { UserCommunityShowcase } from "@/components/homepage/user-community-showcase";
import { CompareWithChatGptButton } from "@/components/homepage/compare-with-chatgpt-button";
import { useInView } from "react-intersection-observer";
import { DiscordLogoIcon } from "@radix-ui/react-icons";
import { getPricingTiers } from "@/data/pricing-plans";
import {
  DEFAULT_REGIONAL_PRICING_COUNTRY,
  detectRegionalPricingCountry,
  formatRegionalPrice,
  getRegionalCountryOptions,
  getRegionalPriceLabels,
  saveRegionalPricingCountry,
} from "@/lib/regional-pricing";

// Added new pro-max components
import { BentoCard, BentoGrid } from "@/components/ui/bento-grid";
import { BorderBeam } from "@/components/ui/border-beam";
import { DotPattern } from "@/components/ui/dot-pattern";
import { Entrance } from "@/components/ui/entrance";
import { OrbitingCircles } from "@/components/ui/orbiting-circles";
import { useLocale, useLocalized, useT } from "@/i18n/react";
import { getLocaleInfo } from "@/i18n/locales";

export const DISCORD_URL = "https://discord.gg/M2Dgujvtze";

function BillingToggle({
  isYearly,
  onChange,
  savingsPercent,
}: {
  isYearly: boolean;
  onChange: (yearly: boolean) => void;
  savingsPercent: number;
}) {
  const tr = useT("pricing");
  return (
    <div className="border-border/40 bg-card/50 mx-auto flex w-fit items-center rounded-full border p-1.5 shadow-sm backdrop-blur-md">
      <button
        onClick={() => onChange(false)}
        className={classNames(
          "relative rounded-full px-8 py-2.5 text-sm font-semibold transition-colors duration-300",
          !isYearly
            ? "text-foreground"
            : "text-muted-foreground hover:text-foreground/80",
        )}
      >
        {!isYearly && (
          <motion.div
            layoutId="billing-toggle-bg"
            className="border-border/30 bg-background absolute inset-0 rounded-full border shadow-md"
            transition={{ type: "spring", stiffness: 400, damping: 30 }}
          />
        )}
        <span className="relative z-10">{tr("monthly")}</span>
      </button>
      <button
        onClick={() => onChange(true)}
        className={classNames(
          "relative flex items-center gap-2 rounded-full px-8 py-2.5 text-sm font-semibold transition-colors duration-300",
          isYearly
            ? "text-foreground"
            : "text-muted-foreground hover:text-foreground/80",
        )}
      >
        {isYearly && (
          <motion.div
            layoutId="billing-toggle-bg"
            className="border-border/30 bg-background absolute inset-0 rounded-full border shadow-md"
            transition={{ type: "spring", stiffness: 400, damping: 30 }}
          />
        )}
        <span className="relative z-10">{tr("annual_plan")}</span>
        <span className="bg-primary/10 text-primary relative z-10 rounded-full px-2 py-0.5 text-[10px] font-bold tracking-wider uppercase">
          {tr.rich("save", [], { savingsPercent })}
        </span>
      </button>
    </div>
  );
}

function CountryPricingSelector({
  countryCode,
  currencyCode,
  onChange,
}: {
  countryCode: string;
  currencyCode: string;
  onChange: (countryCode: string) => void;
}) {
  const tr = useT("pricing");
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

  return (
    <div className="border-border/40 bg-card/50 mx-auto flex min-h-11 items-center gap-2 rounded-full border px-4 shadow-sm backdrop-blur-md">
      <Globe2 className="text-muted-foreground h-4 w-4 shrink-0" />
      <label htmlFor="pricing-country" className="sr-only">
        {tr("pricing_country_or_region")}
      </label>
      <select
        id="pricing-country"
        value={countryCode}
        onChange={(event) => onChange(event.target.value)}
        className="text-foreground focus-visible:ring-primary min-h-11 cursor-pointer bg-transparent pr-1 text-sm font-semibold outline-none focus-visible:ring-2 focus-visible:ring-offset-2"
      >
        {countryOptions.map((country) => (
          <option key={country.code} value={country.code}>
            {country.name}
          </option>
        ))}
      </select>
      <span
        className="text-muted-foreground border-border border-l pl-2 text-xs font-bold tracking-wide"
        aria-live="polite"
      >
        {currencyCode}
      </span>
    </div>
  );
}

export function PricingRouteComponent() {
  const tr = useT("pricing");
  const prefersReducedMotion = usePrefersReducedMotion();
  const navigate = useNavigate();
  const [isLoading, setIsLoading] = useState(false);
  const [isYearly, setIsYearly] = useState(true);
  const [pricingCountry, setPricingCountry] = useState(
    DEFAULT_REGIONAL_PRICING_COUNTRY,
  );

  const { ref: heroRef, inView: heroInView } = useInView({
    threshold: 0,
    rootMargin: "-100px 0px 0px 0px",
    initialInView: true,
  });

  type PlanType = "free" | "plus_monthly" | "plus_yearly" | "plus_lifetime";

  useEffect(() => {
    setIsLoading(false);
    setPricingCountry(detectRegionalPricingCountry());
  }, []);

  const regionalPrices = getRegionalPriceLabels(pricingCountry);
  const tierData = useMemo(
    () =>
      getPricingTiers({
        monthly: regionalPrices.monthly,
        yearly: regionalPrices.yearly,
        effectiveMonthly: regionalPrices.effectiveMonthly,
        compareAtYearly: regionalPrices.compareAtYearly,
      }),
    [
      regionalPrices.monthly,
      regionalPrices.yearly,
      regionalPrices.effectiveMonthly,
      regionalPrices.compareAtYearly,
    ],
  );
  const [plusMonthlyTier, plusYearlyTier] = useLocalized(tierData);
  const safelyGetTier = (tier: any, fallbackParams: any) =>
    tier || fallbackParams;

  const pmTier = safelyGetTier(plusMonthlyTier, {
    title: tr("plus_monthly"),
    priceMonthly: regionalPrices.monthly,
    features: [
      tr("log_expenses_your_way_text_photo_voice"),
      tr("stay_in_control_with_pockets"),
      tr("track_spending_across_currencies"),
      tr("budget_in_whatsapp"),
    ],
  });
  const pyTier = safelyGetTier(plusYearlyTier, {
    title: tr("plus_yearly"),
    priceMonthly: regionalPrices.yearly,
    effectiveMonthlyPrice: regionalPrices.effectiveMonthly,
    compareAtPriceMonthly: regionalPrices.compareAtYearly,
    features: [
      tr("log_expenses_your_way_text_photo_voice"),
      tr("stay_in_control_with_pockets"),
      tr("track_spending_across_currencies"),
      tr("budget_in_whatsapp"),
    ],
  });
  const faqData = [
    {
      question: tr("can_i_switch_billing_later"),
      answer:
        tr("you_can_switch_between_monthly_billing_and"),
    },
    {
      question: tr("what_payment_methods_do_you_accept"),
      answer:
        tr("we_accept_major_credit_cards_payments_are"),
    },
    {
      question: tr("is_my_financial_data_secure"),
      answer:
        tr("we_use_encrypted_connections_and_follow_least"),
    },
    {
      question: tr("what_is_your_cancellation_and_refund_policy"),
      answer:
        tr("monthly_subscriptions_can_be_canceled_anytime"),
    },
    {
      question: tr("what_happens_when_i_cancel_the_annual"),
      answer:
        tr("the_annual_plan_remains_available_through_the"),
    },
    {
      question: tr("what_does_the_ai_help_with_in"),
      answer:
        tr("moneko_supports_faster_capture_text_receipt"),
    },
    {
      question: tr("do_you_offer_discounts"),
      answer:
        tr("discounts_may_be_offered_during_limited_time"),
    },
  ];

  const handleSubscribe = async (planId: PlanType) => {
    try {
      setIsLoading(true);

      const {
        data: { user },
      } = await supabase.auth.getUser();
      const userId = user?.id;

      if (planId === "free") {
        setIsLoading(false);
        navigate({
          to: "/download-app",
        });
        return;
      }

      if (!userId) {
        setIsLoading(false);
        toast.error(tr("please_sign_in_to_subscribe"));
        navigate({ to: "/login", search: { redirect: "/pricing" } });
        return;
      }

      setIsLoading(false);

      const selectedPlan = planId === "plus_lifetime"
        ? { plan: "lifetime", billing: undefined }
        : planId === "plus_monthly"
        ? { plan: "plus", billing: "monthly" }
        : { plan: "plus", billing: "yearly" };

      navigate({
        to: "/checkout",
        search: selectedPlan.billing
          ? {
            plan: selectedPlan.plan,
            billing: selectedPlan.billing,
          }
          : {
            plan: selectedPlan.plan,
          },
      });
    } catch (err) {
      console.error("Error handling subscription:", err);
      setIsLoading(false);
      toast.error(tr("an_error_occurred_please_try_again"));
    }
  };

  const containerVariants: Variants = {
    hidden: { opacity: 0 },
    visible: {
      opacity: 1,
      transition: {
        staggerChildren: prefersReducedMotion ? 0 : 0.1,
        delayChildren: prefersReducedMotion ? 0 : 0.1,
      },
    },
  };

  const pricesVariants: Variants = {
    hidden: {},
    visible: {
      transition: {
        staggerChildren: prefersReducedMotion ? 0 : 0.1,
        delayChildren: prefersReducedMotion ? 0 : 0.4,
      },
    },
  };

  const itemVariants: Variants = {
    hidden: { opacity: 0, y: prefersReducedMotion ? 0 : 20 },
    visible: {
      opacity: 1,
      y: 0,
      transition: {
        duration: prefersReducedMotion ? 0 : 0.6,
        ease: [0.16, 1, 0.3, 1], // Custom spring-like ease
      },
    },
  };

  // Bento Grid features
  const bentoFeatures = [
    {
      name: tr("proactive_ai_coaching"),
      description: tr("dual_persona_ai_runs_scenario_planning_based"),
      href: "/features/ai-insights",
      cta: tr("meet_your_ai"),
      className: "lg:row-span-2",
      Icon: Sparkles,
      component: (
        <div className="absolute inset-0 flex items-center justify-center overflow-hidden bg-gradient-to-br from-indigo-500/10 to-purple-500/10">
          <BorderBeam duration={8} size={200} />
          <div className="absolute inset-0 z-0">
            <DotPattern />
          </div>
          <div className="bg-card/90 border-border/50 relative z-10 mx-auto w-full max-w-[90%] rounded-2xl border p-5 shadow-2xl backdrop-blur md:max-w-[70%] lg:max-w-[80%]">
            <div className="mb-4 flex items-end justify-end gap-3">
              <div className="bg-primary text-primary-foreground rounded-2xl rounded-tr-sm p-3 text-sm">
                {tr("can_i_afford_a_new_car_next")}
              </div>
            </div>
            <div className="flex gap-3">
              <div className="bg-muted text-foreground rounded-2xl rounded-tl-sm p-3 text-sm">
                {tr("based_on_your_pockets_you_can_afford")}
              </div>
            </div>
          </div>
        </div>
      ),
    },
    {
      name: tr("household_sync"),
      description: tr("manage_pockets_together"),
      href: "/features/household-mode",
      cta: tr("sync_up"),
      className: "lg:col-span-1",
      Icon: Users,
      component: (
        <div className="bg-background absolute inset-0 flex flex-col items-center justify-center overflow-hidden">
          <OrbitingCircles duration={15} radius={50} speed={1}>
            <img
              src="https://api.dicebear.com/7.x/notionists/svg?seed=Felix&backgroundColor=b6e3f4"
              alt={tr("user_1")}
              className="h-10 w-10 rounded-full shadow-md"
            />
          </OrbitingCircles>
          <OrbitingCircles duration={15} radius={50} speed={1} reverse>
            <img
              src="https://api.dicebear.com/7.x/notionists/svg?seed=Aneka&backgroundColor=c0aede"
              alt={tr("user_2")}
              className="h-10 w-10 rounded-full shadow-md"
            />
          </OrbitingCircles>
          <div className="bg-primary/20 border-primary outline-border z-10 flex h-16 w-16 items-center justify-center space-x-1 rounded-full border-2 shadow-lg outline outline-1">
            <Users className="text-primary h-8 w-8" />
          </div>
        </div>
      ),
    },
    {
      name: tr("instant_capture"),
      description: tr("forward_receipts_or_use_whatsapp"),
      href: "/features/whatsapp-assistant",
      cta: tr("try_capture"),
      className: "lg:col-span-1",
      Icon: Zap,
      component: (
        <div className="absolute inset-0 flex items-center justify-center bg-gradient-to-t from-emerald-500/10 to-transparent">
          <div className="group/mock relative">
            <div className="absolute -inset-2 rounded-xl bg-gradient-to-r from-emerald-400 to-green-500 opacity-25 blur transition duration-500 group-hover/mock:opacity-75">
            </div>
            <div className="bg-card relative flex items-center gap-3 rounded-xl border p-4">
              <div className="rounded-full bg-[#25D366] p-2">
                <Check className="h-4 w-4 text-white" />
              </div>
              <div className="flex flex-col">
                <span className="text-sm font-semibold">{tr("coffee_4_50")}</span>
                <span className="text-muted-foreground text-xs">
                  {tr("logged_to_dining_pocket")}
                </span>
              </div>
            </div>
          </div>
        </div>
      ),
    },
  ];

  return (
    <AmbientHaloLayout>
      <StructuredData type="faq" data={faqData} />

      <HomeHeader />

      <div className="min-h-screen pb-20">
        {/* Unified Pricing Hero Section */}
        <section ref={heroRef} className="relative mx-auto max-w-7xl px-4 pt-20 pb-16 md:pt-32 md:pb-24">
          <Entrance className="flex flex-col items-center text-center">
            <Entrance
              y={20}
              duration={0.6}
              delay={0.1}
              ease="cubic-bezier(0.16, 1, 0.3, 1)"
              className="bg-primary/10 text-primary mb-8 inline-flex items-center gap-2 rounded-full px-3 py-1.5"
            >
              <ShieldCheck className="h-4 w-4" />
              <span className="text-sm font-semibold tracking-wide">
                {tr("monthly_annual_and_lifetime_options")}
              </span>
            </Entrance>

            <Entrance
              as="h1"
              y={20}
              duration={0.6}
              delay={0.2}
              ease="cubic-bezier(0.16, 1, 0.3, 1)"
              className="text-foreground mb-6 max-w-4xl text-5xl font-extrabold tracking-tight sm:text-6xl lg:text-7xl"
            >
              {tr.rich("one_simple_app_master_your_money", [<br className="hidden sm:block" />, <span className="from-primary bg-gradient-to-r to-purple-600 bg-clip-text text-transparent" />])}
            </Entrance>

            <Entrance
              as="p"
              y={20}
              duration={0.6}
              delay={0.3}
              ease="cubic-bezier(0.16, 1, 0.3, 1)"
              className="text-muted-foreground mb-12 max-w-2xl text-lg leading-relaxed sm:text-xl"
            >
              {tr("stop_manually_tracking_every_penny_in")}
            </Entrance>

            {/* The server doesn't know the visitor's country: the prices stay
                hidden until the browser has chosen the currency. */}
            <motion.div
              initial="hidden"
              animate="visible"
              variants={pricesVariants}
              className="w-full"
            >
              <motion.div
                variants={itemVariants}
                className="flex w-full flex-col items-center gap-4"
              >
                <BillingToggle
                  isYearly={isYearly}
                  onChange={setIsYearly}
                  savingsPercent={regionalPrices.yearlySavingsPercent}
                />
                {import.meta.env.DEV && (
                  <CountryPricingSelector
                    countryCode={pricingCountry}
                    currencyCode={regionalPrices.market.currencyCode}
                    onChange={(countryCode) => {
                      setPricingCountry(saveRegionalPricingCountry(countryCode));
                    }}
                  />
                )}
                {!import.meta.env.DEV && (
                  <p className="text-muted-foreground text-sm" aria-live="polite">
                    {tr.rich("prices_shown_in", [], { currencyCode: regionalPrices.market.currencyCode })}
                  </p>
                )}
              </motion.div>

              <motion.div
                variants={itemVariants}
                className="mx-auto mt-12 w-full max-w-7xl"
              >
                <h2 className="sr-only">{tr("compare_moneko_plans")}</h2>
                <PricingCardsGrid
                  isYearly={isYearly}
                  pmTier={pmTier}
                  pyTier={pyTier}
                  lifetimePrice={regionalPrices.lifetime}
                  freePrice={formatRegionalPrice(regionalPrices.market, 0)}
                  onSubscribe={handleSubscribe}
                />

                <div className="mt-8 flex justify-center">
                  <CompareWithChatGptButton
                    source="compare-pricings-with-chatgpt"
                    topic="pricing"
                    label={tr("compare_pricings_with_chatgpt")}
                    className="border-primary/20 bg-background/80 hover:bg-background text-foreground rounded-full shadow-sm"
                  />
                </div>
              </motion.div>
            </motion.div>
          </Entrance>
        </section>

        {!heroInView && (
          <div className="animate-in fade-in slide-in-from-bottom-5 zoom-in-95 fixed right-0 bottom-6 left-0 z-50 mx-auto flex w-full max-w-[90%] justify-center duration-300 sm:bottom-10 sm:max-w-max">
            <CompareWithChatGptButton
              source="compare-pricings-with-chatgpt"
              topic="pricing"
              label={tr("compare_pricings_with_chatgpt")}
              labelClassName="truncate"
              className="border-primary/20 bg-background/80 hover:bg-background/95 text-foreground group w-full rounded-full shadow-[0_8px_30px_rgba(var(--primary),0.2)] backdrop-blur-md transition-all duration-300 sm:w-auto"
            />
          </div>
        )}

        {/* Community Showcase (Social Proof) */}
        <motion.div
          initial="hidden"
          whileInView="visible"
          viewport={{ once: true, margin: "-100px" }}
          variants={containerVariants}
        >
          <UserCommunityShowcase />
        </motion.div>

        {/* Bento Grid Showcase Section */}
        <motion.div
          initial="hidden"
          whileInView="visible"
          viewport={{ once: true, margin: "-100px" }}
          variants={containerVariants}
          className="mx-auto mt-8 mb-16 max-w-7xl px-4 md:mb-24"
        >
          <div className="mb-10 w-full text-center lg:text-left">
            <h2 className="mb-3 text-2xl font-bold tracking-tight md:text-3xl">
              {tr("plus_features")}
            </h2>
            <p className="text-muted-foreground mx-auto max-w-xl text-lg lg:mx-0">
              {tr("everything_we_currently_offer_is_included_in")}
            </p>
          </div>
          <div className="bg-card border-border/50 min-h-[800px] overflow-hidden rounded-3xl border shadow-2xl lg:min-h-[500px]">
            <BentoGrid className="h-full lg:grid-rows-2">
              {bentoFeatures.map((feature) => (
                <BentoCard key={feature.name} {...feature} />
              ))}
            </BentoGrid>
          </div>
        </motion.div>

        {/* FAQs */}
        <motion.div
          initial="hidden"
          whileInView="visible"
          viewport={{ once: true, margin: "-100px" }}
          variants={containerVariants}
          className="mt-20 md:mt-32"
        >
          <FaqSection faqData={faqData} title={tr("pricing_billing_faq")} />
        </motion.div>

        {/* Final CTA Strip */}
        <motion.div
          className="mt-24 px-4 md:mt-32"
          initial="hidden"
          whileInView="visible"
          viewport={{ once: true, margin: "-50px" }}
          variants={itemVariants}
        >
          <Card className="mx-auto max-w-2xl border-0 bg-transparent text-center shadow-none">
            <CardHeader className="pb-4">
              <CardTitle className="text-foreground text-3xl font-bold">
                {tr("still_have_questions")}
              </CardTitle>
            </CardHeader>
            <CardContent>
              <CardDescription className="text-muted-foreground mb-8 text-lg">
                {tr("were_here_to_help_you_make_the")}
              </CardDescription>
              <Button
                size="lg"
                variant="outline"
                className="bg-background hover:bg-muted rounded-full border-2 px-8 font-medium"
                asChild
              >
                <a
                  href="mailto:hello@moneko.io"
                  className="inline-flex items-center gap-2"
                >
                  {tr("contact_support_team")}
                </a>
              </Button>
            </CardContent>
          </Card>
        </motion.div>
      </div>

      <BudgetingComparisonLinks />

      {/* Global Loading Overlay */}
      {isLoading && (
        <div className="bg-background/80 fixed inset-0 z-50 flex items-center justify-center backdrop-blur-sm">
          <Card className="border-none p-8 shadow-2xl">
            <CardContent className="flex flex-col items-center gap-6 p-0">
              <div className="relative">
                <div className="border-primary/20 absolute inset-0 animate-pulse rounded-full border-4" />
                <Loader2 className="text-primary relative h-12 w-12 animate-spin" />
              </div>
              <p className="text-foreground animate-pulse text-sm font-medium">
                {tr("processing_your_request")}
              </p>
            </CardContent>
          </Card>
        </div>
      )}
    </AmbientHaloLayout>
  );
}
