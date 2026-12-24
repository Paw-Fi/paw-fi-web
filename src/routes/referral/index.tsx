/**
 * Referral Page
 *
 * Landing page for referral system with three steps:
 * 1. Register (for new users)
 * 2. Your referral code (for existing users)
 * 3. Download the App Store (after someone accepts)
 *
 * Design matches couple-budgeting.tsx style with BackgroundBeamsWithCollision + DotPattern
 */

import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { HelpCircle, ArrowLeft, AlertCircle } from "lucide-react";
import { motion } from "framer-motion";
import { seo } from "@/utils/seo";
import { getCanonicalUrl } from "@/utils/canonical";
import { DotPattern } from "@/components/ui/dot-pattern";
import { BackgroundBeamsWithCollision } from "@/components/ui/background-beams-with-collision";
import { MobileAppPreviewCarousel } from "@/components/shared/mobile-app-preview-carousel";
import {
  Accordion,
  AccordionItem,
  AccordionTrigger,
  AccordionContent,
} from "@/components/ui/accordion";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { useAuth } from "@/contexts/auth-context";
import { useReferralCode } from "@/hooks/use-referral-code";
import { useState } from "react";
import { ReferrerCodeCard } from "@/components/referral/referrer-code-card";
import { ReferralAcceptanceList } from "@/components/referral/referral-acceptance-list";
import { MonekoIcon } from "@/components/shared/moneko-icon";
import { ReferralAuthPrompt } from "@/components/auth/referral-auth-prompt";
import { supabase } from "@/lib/supabase";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { useSubscription } from "@/hooks/use-subscription";
import { faDiscord } from "@fortawesome/free-brands-svg-icons";
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import { APP_STORE_URL, DISCORD_URL } from "@/lib/external-links";
import { HomeHeader } from "@/components/index/header";
import { useLocalized, useT } from "@/i18n/react";
import { getT } from "@/i18n/store";

// Route search params type
type ReferralSearch = {
  status?: "success" | "canceled";
  session_id?: string;
  flow?: "trial" | "referral" | string;
};

export const Route = createFileRoute("/referral/")({
  component: ReferralPage,
  validateSearch: (search: Record<string, unknown>): ReferralSearch => ({
    status: search.status as "success" | "canceled" | undefined,
    session_id: search.session_id as string | undefined,
    flow: search.flow as string | undefined,
  }),
  head: ({ match }) => {
  const t = getT(match.context.locale, "referral");
    const pageUrl = getCanonicalUrl("/referral");
    const title = t("invite_friends_to_moneko_50_off_lifetime");
    const description =
      t("invite_a_friend_to_moneko_and_give");

    const meta = seo({
      title,
      description,
      url: pageUrl,
    });

    return {
      meta,
      links: [{ rel: "canonical", href: pageUrl }],
    };
  },
});

// FAQ data for referral system
const referralFaqMessages = [
  {
    question: "t:referral.how_does_the_moneko_referral_program_work",
    answer:
      "t:referral.share_your_unique_referral_link_with_a",
  },
  {
    question: "t:referral.who_can_use_the_referral_offer",
    answer:
      "t:referral.new_users_who_join_moneko_through_your",
  },
  {
    question: "t:referral.does_my_friend_need_to_pay_or",
    answer:
      "t:referral.yes_the_referral_offer_is_now_a",
  },
  {
    question: "t:referral.how_do_i_find_and_share_my",
    answer:
      "t:referral.sign_in_and_visit_this_page_to",
  },
  {
    question: "t:referral.when_is_the_discount_applied",
    answer:
      "t:referral.the_50_discount_is_applied_automatically_when",
  },
  {
    question: "t:referral.is_there_a_limit_to_how_many",
    answer:
      "t:referral.there_is_no_limit_share_your_link",
  },
  {
    question: "t:referral.what_if_my_friend_forgot_to_use",
    answer:
      "t:referral.ask_them_to_sign_up_again_using",
  },
  {
    question: "t:referral.can_i_track_who_joined_with_my",
    answer:
      "t:referral.yes_this_page_shows_who_accepted_your",
  },
];

function ReferralPage() {
  const t = useT("referral");
  const referralFaq = useLocalized(referralFaqMessages);
  const { user, isLoading: userLoading } = useAuth();
  const navigate = useNavigate();

  // State for trial starter
  const [startingTrial, setStartingTrial] = useState(false);

  // Fetch referral code for authenticated users
  const {
    code: referralCode,
    acceptanceCount,
    completedCount,
    acceptedBy,
    isLoading: referralLoading,
    error: referralError,
    trialEnd,
    isTrialing,
  } = useReferralCode({ enabled: !!user });

  // Use subscription as source-of-truth for trial state/eligibility
  const { subscription, isLoading: subscriptionLoading } = useSubscription(
    user?.id,
  );
  const subIsTrialing = Boolean(
    subscription && subscription.status === "trialing",
  );
  const subTrialEnd = subIsTrialing
    ? (subscription?.current_period_end ?? null)
    : null;
  const subTrialEligible = !subscription || subscription.plan === "free";

  const openAppStore = () => {
    window.open(APP_STORE_URL, "_blank");
  };

  // Determine which view to show
  // Referrer: logged in user who can share their code
  const isReferrer = !!user;
  // Visitor: not logged in, needs to see auth prompt
  const isVisitor = !user && !userLoading;

  // Note: No full-page loading. We will render skeletons for sections below.

  return (
    <div className="bg-moneko-background relative min-h-screen overflow-hidden px-4 pt-2">
      {/* Header - same as couple-budgeting */}
      <HomeHeader />

      {/* Background Beams with Collision - match couple-budgeting (fixed to viewport) */}
      <BackgroundBeamsWithCollision className="pointer-events-none fixed inset-0 z-0 h-screen" />

      {/* Dotted grid pattern overlay - same style as couple-budgeting */}
      <DotPattern
        className="pointer-events-none fixed inset-0 z-[1] [mask-image:radial-gradient(1200px_circle_at_center,white,transparent)] opacity-30 dark:opacity-15"
        cr={1}
        cx={20}
        cy={20}
      />

      {/* Content */}
      <div
        className="relative z-10 mx-auto flex flex-col items-center px-0 py-20 sm:px-8 lg:px-8"
        style={{
          transform: "translate3d(0,0,0)",
          WebkitTransform: "translate3d(0,0,0)",
        }}
      >
        <section className="flex max-w-5xl flex-col items-center">
          {/* Header */}
          <motion.div className="mb-12 text-center">
            <h1 className="text-foreground mb-4 text-5xl leading-tight font-bold tracking-tight sm:text-6xl lg:text-7xl">
              {t.rich("share_moneko_give_50_off_lifetime", [<br />])}
            </h1>
            <p className="text-muted-foreground mx-auto mb-6 max-w-2xl text-lg leading-relaxed">
              {t("share_your_referral_link_so_friends_can")}
            </p>
            <Button asChild variant="link" className="text-primary">
              <a
                href="#how-it-works"
                className="inline-flex items-center gap-2"
              >
                <HelpCircle className="h-4 w-4" />
                {t("how_it_works")}
              </a>
            </Button>
          </motion.div>

          {/* Loading skeleton - show immediately while checking auth */}
          {userLoading && (
            <div className="w-full space-y-6">
              <div className="bg-card border-subtle-border animate-pulse rounded-3xl border p-8 shadow-sm">
                <div className="bg-subtle-background mb-6 h-6 w-1/3 rounded" />
                <div className="bg-subtle-background mb-6 h-16 w-full rounded" />
                <div className="bg-subtle-background mb-4 h-10 w-full rounded" />
                <div className="mt-6 grid grid-cols-2 gap-4">
                  <div className="bg-subtle-background h-10 rounded" />
                  <div className="bg-subtle-background h-10 rounded" />
                </div>
              </div>
            </div>
          )}

          {/* Visitor Flow - unauthenticated user without invite code */}
          {isVisitor && (
            <div className="space-y-6">
              <ReferralAuthPrompt
                redirectTo="/referral"
                title={t("create_your_account_to_get_your_referral")}
                description={t("sign_up_to_generate_your_unique_referral")}
              />
            </div>
          )}

          {/* Referrer Flow */}
          {isReferrer && (
            <div className="w-full space-y-6">
              {referralError && (
                <motion.div
                  initial={{ opacity: 0, y: 20 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ duration: 0.6, ease: [0.25, 0.46, 0.45, 0.94] }}
                  className="rounded-3xl border border-red-200 bg-red-50 p-8 shadow-sm dark:border-red-800 dark:bg-red-900/20"
                >
                  <div className="flex items-start gap-4">
                    <AlertCircle className="h-6 w-6 shrink-0 text-red-600 dark:text-red-400" />
                    <div>
                      <h3 className="mb-2 text-xl font-medium text-red-900 dark:text-red-100">
                        {t("we_couldnt_load_your_referral_code")}
                      </h3>
                      <p className="text-red-700 dark:text-red-300">
                        {referralError instanceof Error
                          ? referralError.message
                          : t("please_refresh_and_try_again")}
                      </p>
                    </div>
                  </div>
                </motion.div>
              )}

              {/* Show loading skeleton while data loads */}
              {referralLoading && (
                <div className="bg-card border-subtle-border max-w-5xl animate-pulse rounded-3xl border p-8 shadow-sm">
                  <div className="bg-subtle-background mb-6 h-6 w-1/3 rounded" />
                  <div className="bg-subtle-background mb-6 h-16 w-full rounded" />
                  <div className="bg-subtle-background mb-4 h-10 w-full rounded" />
                  <div className="mt-6 grid grid-cols-2 gap-4">
                    <div className="bg-subtle-background h-10 rounded" />
                    <div className="bg-subtle-background h-10 rounded" />
                  </div>
                </div>
              )}

              {/* Show card with data when loaded */}
              {referralCode && !referralLoading && (
                <div>
                  <ReferrerCodeCard
                    code={referralCode}
                    acceptanceCount={acceptanceCount}
                    completedCount={completedCount}
                    trialEnd={subTrialEnd ?? trialEnd}
                    isTrialing={subIsTrialing || isTrialing}
                    trialEligible={subTrialEligible}
                    onStartTrial={openAppStore}
                  />
                  <ReferralAcceptanceList acceptances={acceptedBy} />
                </div>
              )}
            </div>
          )}
        </section>
        <MobileAppPreviewCarousel
          className="z-10 px-4 sm:px-8 lg:px-8"
          contentClassName="max-w-none"
          carouselClassName="h-[560px] w-screen md:h-[640px] lg:h-[640px] xl:h-[680px] 2xl:h-[720px]"
          title={t("try_the_moneko_app_today")}
          description={t("explore_moneko_while_your_friend_joins_they")}
          footerSlot={
            <motion.a
              href={DISCORD_URL}
              target="_blank"
              rel="noopener noreferrer"
              whileHover={{ scale: 1.02 }}
              whileTap={{ scale: 0.98 }}
              aria-label={t("connect_on_discord")}
              className="text-dark-foreground inline-flex items-center justify-center gap-1.5 sm:gap-2"
            >
              <FontAwesomeIcon
                icon={faDiscord}
                className="h-3 w-3 sm:h-4 sm:w-4"
              />
              {t("join_discord_for_instant_support")}
            </motion.a>
          }
        />

        {/* How It Works Section (moved from modal) */}
        {
          <section id="how-it-works" className="mt-16 mb-20">
            <div className="mx-auto max-w-5xl">
              <div className="mb-12 text-center">
                <h2 className="text-foreground mb-3 text-4xl font-bold tracking-tight sm:text-5xl">
                  {t("how_the_referral_works")}
                </h2>
                <p className="text-muted-foreground mx-auto max-w-2xl">
                  {t("share_your_link_invite_a_friend_and")}
                </p>
              </div>

              <div className="grid grid-cols-1 gap-6 md:grid-cols-2 lg:gap-8">
                {[1, 2, 3, 4].map((num) => (
                  <Card key={num} className="border-subtle-border rounded-3xl">
                    <CardContent className="p-6">
                      <div className="flex gap-4">
                        <div className="bg-subtle-background text-foreground flex h-8 w-8 shrink-0 items-center justify-center rounded-full">
                          <span className="text-sm font-medium">{num}</span>
                        </div>
                        <div className="flex-1">
                          <span className="text-muted-foreground text-xs font-medium">
                            {t.rich("step", [], { num })}
                          </span>
                          <h3 className="text-foreground mt-1 mb-1 text-lg font-medium">
                            {num === 1 && t("share_your_referral_link")}
                            {num === 2 && t("friend_creates_an_account")}
                            {num === 3 && t("discount_applies_at_checkout")}
                            {num === 4 && t("they_pay_and_unlock_lifetime")}
                          </h3>
                          <p className="text-muted-foreground">
                            {num === 1 &&
                              t("copy_your_referral_link_and_share_it")}
                            {num === 2 &&
                              t("your_friend_signs_up_with_your_link")}
                            {num === 3 &&
                              t("we_send_them_straight_to_checkout_with")}
                            {num === 4 &&
                              t("they_enter_card_details_complete_payment_and")}
                          </p>
                        </div>
                      </div>
                    </CardContent>
                  </Card>
                ))}
              </div>

              {/* Notes */}
              <Card className="border-subtle-border mt-8 rounded-3xl">
                <CardContent className="p-6">
                  <h4 className="text-foreground mb-3 font-medium">
                    {t("good_to_know")}
                  </h4>
                  <ul className="text-muted-foreground space-y-2 text-sm">
                    <li className="flex items-start gap-2">
                      <span className="text-primary mt-0.5">•</span>{" "}{t("the_referral_discount_is_for_the_lifetime")}
                    </li>
                    <li className="flex items-start gap-2">
                      <span className="text-primary mt-0.5">•</span>{" "}{t("your_link_is_unique_and_you_can")}
                    </li>
                    <li className="flex items-start gap-2">
                      <span className="text-primary mt-0.5">•</span>{" "}{t("the_50_discount_is_applied_automatically_in")}
                    </li>
                    <li className="flex items-start gap-2">
                      <span className="text-primary mt-0.5">•</span>{" "}{t("card_details_are_required_because_this_is")}
                    </li>
                    <li className="flex items-start gap-2">
                      <span className="text-primary mt-0.5">•</span>{" "}{t("track_invite_accepts_and_completed_checkouts_on")}
                    </li>
                  </ul>
                </CardContent>
              </Card>
            </div>
          </section>
        }

        {/* Mobile App Preview moved outside container for wider layout */}

        {/* FAQ will render after the wider carousel to keep order: 1-card, 2-how it works, 3-carousel, 4-FAQ */}
        {false && (
          <section id="faq" className="pb-20">
            <div className="mx-auto max-w-5xl">
              <h2 className="text-foreground mb-12 text-center text-4xl font-bold tracking-tight sm:mb-16 sm:text-5xl">
                {t("referral_faqs")}
              </h2>
              <Accordion
                type="single"
                collapsible
                className="w-full"
                defaultValue={referralFaq.length > 0 ? "item-0" : undefined}
              >
                {referralFaq.map((faq, index) => (
                  <AccordionItem key={`faq-${index}`} value={`item-${index}`}>
                    <AccordionTrigger>{faq.question}</AccordionTrigger>
                    <AccordionContent className="text-balance">
                      <p>{faq.answer}</p>
                    </AccordionContent>
                  </AccordionItem>
                ))}
              </Accordion>
            </div>
          </section>
        )}
      </div>

      {/* FAQ Section */}
      {
        <section id="faq" className="relative z-10 pb-20">
          <div className="mx-auto max-w-5xl px-0 sm:px-8 lg:px-8">
            <h2 className="text-foreground mb-12 text-center text-4xl font-bold tracking-tight sm:mb-16 sm:text-5xl">
              {t("referral_faqs")}
            </h2>
            <Accordion
              type="single"
              collapsible
              className="w-full"
              defaultValue={referralFaq.length > 0 ? "item-0" : undefined}
            >
              {referralFaq.map((faq, index) => (
                <AccordionItem key={`faq-${index}`} value={`item-${index}`}>
                  <AccordionTrigger>{faq.question}</AccordionTrigger>
                  <AccordionContent className="text-balance">
                    <p>{faq.answer}</p>
                  </AccordionContent>
                </AccordionItem>
              ))}
            </Accordion>
          </div>
        </section>
      }

      {/* Global overlay while preparing referral checkout */}
      {startingTrial && (
        <div className="fixed inset-0 z-[70] flex flex-col items-center justify-center gap-4 bg-black/50 backdrop-blur-sm">
          <LoadingSpinner size="lg" />
          <p className="text-sm font-medium text-white/90">
            {t("preparing_your_referral_checkout")}
          </p>
        </div>
      )}

      {/* How It Works Modal removed; content now inline section */}
    </div>
  );
}
