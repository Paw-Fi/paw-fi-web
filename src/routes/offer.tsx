/**
 * Special Offer Landing Page
 *
 * Route: /offer
 * Purpose: Provide a high-conversion landing page for promo codes.
 *
 * Flow:
 * 1. User arrives with ?plan=X&promo=Y
 * 2. Show big announcement: "You just received 15% off for lifetime"
 * 3. CTA button "Register to claim the offer" redirects to /register
 * 4. After registration, user is redirected to /checkout with params preserved
 */

import { createFileRoute, useNavigate, useSearch, redirect } from "@tanstack/react-router";
import { HelpCircle, Sparkles, Gift, ArrowRight, CheckCircle, Shield, Zap } from "lucide-react";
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
import { DISCORD_URL } from "@/lib/external-links";
import { faDiscord } from "@fortawesome/free-brands-svg-icons";
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import { HomeHeader } from "@/components/index/header";
import { useLocalized, useT } from "@/i18n/react";
import { getT } from "@/i18n/store";

// Define search params type
type OfferSearchParams = {
  plan?: string;
  promo?: string;
};

export const Route = createFileRoute("/offer")({
  component: OfferPage,
  validateSearch: (search: Record<string, unknown>): OfferSearchParams => ({
    plan: (search.plan as string) || "lifetime",
    promo: (search.promo as string) || undefined,
  }),
  beforeLoad: ({ search }) => {
    if (!search.promo) {
      throw redirect({
        to: "/",
      });
    }
  },
  head: ({ match }) => {
  const t = getT(match.context.locale, "offer");
    const pageUrl = getCanonicalUrl("/offer");
    return {
      meta: seo({
        title: t("claim_your_special_offer_15_off_lifetime"),
        description:
          t("you_just_received_an_exclusive_15_discount"),
        url: pageUrl,
      }),
      links: [{ rel: "canonical", href: pageUrl }],
    };
  },
});

// FAQ data for the 15% off offer
const offerFaqMessages = [
  {
    question: "t:offer.how_do_i_claim_the_15_discount",
    answer:
      "t:offer.simply_click_the_claim_your_offer_button",
  },
  {
    question: "t:offer.is_this_a_one_time_payment",
    answer:
      "t:offer.yes_the_lifetime_plan_is_a_one",
  },
  {
    question: "t:offer.what_features_are_included_in_moneko_plus",
    answer:
      "t:offer.moneko_plus_gives_you_instant_expense_capture",
  },
  {
    question: "t:offer.is_my_payment_secure",
    answer:
      "t:offer.absolutely_we_use_stripe_for_all_payment",
  },
  {
    question: "t:offer.can_i_use_this_offer_if_i",
    answer:
      "t:offer.yes_if_you_are_an_existing_free",
  },
];

function OfferPage() {
  const t = useT("offer");
  const offerFaq = useLocalized(offerFaqMessages);
  const { plan, promo } = useSearch({ from: "/offer" });
  const { user, isLoading: authLoading } = useAuth();
  const navigate = useNavigate();

  const handleClaimOffer = () => {
    // Construct the redirect path for checkout
    const checkoutSearch = new URLSearchParams();
    if (plan) checkoutSearch.set("plan", plan);
    if (promo) checkoutSearch.set("promo", promo);

    const checkoutPath = `/checkout?${checkoutSearch.toString()}`;

    if (user) {
      // If already logged in, go straight to checkout
      navigate({
        to: "/checkout",
        search: { plan, promo },
      });
    } else {
      // If not logged in, go to register with redirect back to checkout
      navigate({
        to: "/register",
        search: { redirect: checkoutPath },
      });
    }
  };

  return (
    <div className="bg-moneko-background relative min-h-screen overflow-hidden px-4 pt-2">
      {/* Header */}
      <HomeHeader />

      {/* Background Beams with Collision (fixed to viewport) */}
      <BackgroundBeamsWithCollision className="pointer-events-none fixed inset-0 z-0 h-screen" />

      {/* Dotted grid pattern overlay */}
      <DotPattern
        className="pointer-events-none fixed inset-0 z-[1] [mask-image:radial-gradient(1200px_circle_at_center,white,transparent)] opacity-30 dark:opacity-15"
        cr={1}
        cx={20}
        cy={20}
      />

      {/* Content */}
      <div
        className="relative z-10 mx-auto flex flex-col items-center px-0 pb-20 sm:px-8 lg:px-8"
        style={{
          transform: "translate3d(0,0,0)",
          WebkitTransform: "translate3d(0,0,0)",
        }}
      >
        <section className="flex max-w-5xl flex-col items-center pt-20">
          {/* Header */}
          <motion.div
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.6, ease: [0.25, 0.46, 0.45, 0.94] }}
            className="mb-12 text-center"
          >
          
            <h1 className="text-foreground mb-4 text-5xl leading-tight font-bold tracking-tight sm:text-6xl lg:text-7xl">
              {t("exclusive_15_off_moneko_expense_tracker_lifetime")}
            </h1>
            <p className="text-muted-foreground mx-auto mb-8 max-w-2xl text-lg leading-relaxed sm:text-xl">
              {t("congratulations_youve_unlocked_an_exclusive")}
            </p>

            <div className="flex flex-col items-center gap-4">
              <Button
                size="lg"
                onClick={handleClaimOffer}
                className="group relative h-16 rounded-full px-10 text-lg font-medium transition-all hover:scale-105 active:scale-95"
              >
                <Sparkles className="mr-2 h-5 w-5" />
                {user ? t("claim_your_offer") : t("register_to_claim_the_offer")}
                <ArrowRight className="ml-2 h-5 w-5 transition-transform group-hover:translate-x-1" />
              </Button>

              <Button asChild variant="link" className="text-primary">
                <a
                  href="#how-it-works"
                  className="inline-flex items-center gap-2"
                >
                  <HelpCircle className="h-4 w-4" />
                  {t("how_it_works")}
                </a>
              </Button>
            </div>
          </motion.div>
        </section>

        {/* Carousel Section */}
        <MobileAppPreviewCarousel
          className="z-10 px-4 sm:px-8 lg:px-8"
          contentClassName="max-w-none"
          carouselClassName="h-[560px] w-screen md:h-[640px] lg:h-[640px] xl:h-[680px] 2xl:h-[720px]"
          title={t("your_ai_finance_companion")}
          description={t("take_moneko_with_you_track_expenses_get")}
        />

        {/* How It Works Section */}
        <section id="how-it-works" className="mt-16 mb-20">
          <div className="mx-auto max-w-5xl">
            <div className="mb-12 text-center">
              <h2 className="text-foreground mb-3 text-4xl font-bold tracking-tight sm:text-5xl">
                {t("how_to_claim_your_offer")}
              </h2>
              <p className="text-muted-foreground mx-auto max-w-2xl">
                {t("follow_these_simple_steps_to_unlock_your")}
              </p>
            </div>

            <div className="grid grid-cols-1 gap-6 md:grid-cols-2 lg:gap-8">
              {[1, 2, 3].map((num) => (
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
                          {num === 1 && t("register_or_sign_in")}
                          {num === 2 && t("pre_applied_discount")}
                          {num === 3 && t("secure_checkout")}
                        </h3>
                        <p className="text-muted-foreground">
                          {num === 1 &&
                            t("create_your_free_moneko_account_if_you")}
                          {num === 2 &&
                            t("youll_be_redirected_to_our_secure_checkout")}
                          {num === 3 &&
                            t("complete_your_purchase_and_start_enjoying_moneko")}
                        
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
                    <span className="text-primary mt-0.5">•</span>{" "}{t("your_lifetime_plan_can_be_shared_with")}
                  </li>
                  <li className="flex items-start gap-2">
                    <span className="text-primary mt-0.5">•</span>{" "}{t("the_discount_is_applied_to_the_one")}
                  </li>
                  <li className="flex items-start gap-2">
                    <span className="text-primary mt-0.5">•</span>{" "}{t("no_monthly_fees_no_hidden_costs_pay")}
                  </li>
                  <li className="flex items-start gap-2">
                    <span className="text-primary mt-0.5">•</span>{t("this_offer_is_valid_for_the_lifetime")}
                  </li>
                </ul>
              </CardContent>
            </Card>
          </div>
        </section>

        {/* FAQ Section */}
        <section id="faq" className="relative z-10 w-full pb-20">
          <div className="mx-auto max-w-5xl px-0 sm:px-8 lg:px-8">
            <h2 className="text-foreground mb-12 text-center text-4xl font-bold tracking-tight sm:mb-16 sm:text-5xl">
              {t("common_questions")}
            </h2>
            <Accordion
              type="single"
              collapsible
              className="w-full"
              defaultValue="item-0"
            >
              {offerFaq.map((faq, index) => (
                <AccordionItem key={`faq-${index}`} value={`item-${index}`}>
                  <AccordionTrigger className="text-left">
                    {faq.question}
                  </AccordionTrigger>
                  <AccordionContent className="text-balance">
                    <p>{faq.answer}</p>
                  </AccordionContent>
                </AccordionItem>
              ))}
            </Accordion>
          </div>
        </section>
      </div>

      {/* Footer for non-authenticated users */}
      {!user && !authLoading && (
        <motion.div
          initial={{ opacity: 0 }}
          whileInView={{ opacity: 1 }}
          viewport={{ once: true }}
          className="relative z-10 pb-16 text-center"
        >
          <p className="text-muted-foreground text-sm">
            {t("already_have_an_account")}{" "}
            <Button
              variant="link"
              className="p-0 text-sm underline"
              onClick={() =>
                navigate({
                  to: "/login",
                  search: { redirect: `/checkout?plan=${plan}&promo=${promo}` },
                })
              }
            >
              {t("sign_in_here")}
            </Button>
          </p>
        </motion.div>
      )}
    </div>
  );
}
