import type { ReactNode } from "react";
import {
  Link,
  createFileRoute,
  type SearchSchemaInput,
} from "@tanstack/react-router";
import { ShadcnSignUpForm } from "@/components/auth/shadcn-sign-up-form";
import { seo } from "@/utils/seo";
import { getCanonicalUrl } from "@/utils/canonical";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import authBg from "@/assets/images/auth/auth-bg.webp";
import authBgPng from "@/assets/images/auth/auth-bg.png";
import { MonekoIcon } from "@/components/shared/moneko-icon";
import { StructuredData } from "@/components/seo/structured-data";
import { OptimizedImage } from "@/components/seo/optimized-image";
import { useT } from "@/i18n/react";
import { getT } from "@/i18n/store";

export const Route = createFileRoute("/register/")({
  component: Register,
  validateSearch: (search: RegisterSearchInput & SearchSchemaInput) => {
    return {
      redirect: (search.redirect as string) || undefined,
      code: (search.code as string) || undefined,
      trial: search.trial === true || search.trial === "true",
    };
  },
  head: ({ match }) => {
  const t = getT(match.context.locale, "register");
    const pageUrl = getCanonicalUrl("/register");
    const meta = seo({
      title: t("sign_up_free_moneko_budgeting_app"),
      description:
        t("create_a_free_account_log_expenses"),
      keywords:
        t("sign_up_register_moneko_budgeting_app"),
      url: pageUrl,
    });

    // GEO-Optimized Service Schema for Registration
    const serviceSchema = {
      "@context": "https://schema.org",
      "@type": "Service",
      name: t("moneko_account_registration"),
      description:
        t("create_a_free_account_for_the_app"),
      provider: {
        "@type": "Organization",
        name: "Moneko",
        url: "https://moneko.io",
        logo: "https://moneko.io/logo192.png",
      },
      serviceType: t("budgeting_app"),
      areaServed: t("united_states"),
      availableChannel: {
        "@type": "ServiceChannel",
        serviceUrl: "https://moneko.io/register",
        serviceSmsNumber: null,
        servicePhone: null,
      },
      category: t("personal_finance"),
      audience: {
        "@type": "Audience",
        audienceType: t("individuals_couples_and_families"),
        geographicArea: t("united_states"),
      },
      offers: {
        "@type": "Offer",
        name: t("moneko_free"),
        price: "0",
        priceCurrency: "USD",
        availability: "https://schema.org/InStock",
      },
    };

    return {
      meta: [
        ...meta,
        {
          name: "robots",
          content: "noindex, nofollow",
        },
      ],
      links: [
        {
          rel: "canonical",
          href: pageUrl,
        },
      ],
      scripts: [
        {
          type: "application/ld+json",
          children: JSON.stringify(serviceSchema),
        },
      ],
    };
  },
});

function PolicyLink({
  to,
  children,
}: {
  to: "/terms-of-service" | "/privacy-policy";
  children?: ReactNode;
}) {
  return (
    <Button variant="link" className="h-auto p-0 text-xs underline" asChild>
      <Link to={to}>{children}</Link>
    </Button>
  );
}

function Register() {
  const t = useT("register");
  const { redirect, code, trial } = Route.useSearch();

  return (
    <>
      {/* GEO-Optimized FAQ Schema for Registration Process */}
      <StructuredData
        type="faq"
        data={[
          {
            question: t("what_do_i_get_with_a_free"),
            answer:
              t("moneko_free_includes"),
          },
          {
            question:
              t("how_quickly_can_i_start_budgeting"),
            answer:
              t("as_soon_as_your_account_is_created"),
          },
          {
            question: t("is_my_personal_information_secure_during"),
            answer:
              t("we_use_encryption_in_transit_and_follow"),
          },
        ]}
      />

      <div className="bg-moneko-background grid min-h-screen grid-cols-1 lg:grid-cols-2">
        {/* Left: Form side */}
        <div className="relative flex flex-col">
          {/* Top bar */}
          <div className="flex items-center justify-between px-6 py-4">
            <MonekoIcon />
            <div className="text-muted-foreground flex items-center gap-2 text-sm">
              <span>{t("already_have_an_account")}</span>
              <Button asChild size="sm" variant="outline">
                <Link to="/login" search={{ redirect }}>
                  {t("sign_in")}
                </Link>
              </Button>
            </div>
          </div>
          <div className="flex flex-1 items-center">
            <div className="mx-auto w-full max-w-md px-6 py-8">
              {/* Referral Code Badge (if present) */}
              {code && (
                <div className="mb-6 rounded-xl border border-purple-200 bg-gradient-to-r from-purple-50 to-pink-50 p-4 dark:border-purple-700 dark:from-purple-900/20 dark:to-pink-900/20">
                  <div className="mb-1 flex items-center gap-2">
                    <Badge
                      variant="secondary"
                      className="bg-gradient-to-r from-purple-600 to-pink-600 text-white"
                    >
                      {t("referral_invitation")}
                    </Badge>
                  </div>
                  <p className="text-sm text-slate-700 dark:text-slate-300">
                    {t("youve_been_invited_complete_registration_to")}
                  </p>
                  <p className="mt-2 font-mono text-xs text-slate-600 dark:text-slate-400">
                    {t.rich("code", [], { code })}
                  </p>
                </div>
              )}

              {/* Header */}
              <div className="mb-8">
                <h1 className="text-moneko-foreground text-3xl font-semibold tracking-tight">
                  {code
                    ? t("accept_your_invitation")
                    : t("start_your_financial_journey")}
                </h1>
                <p className="text-muted-foreground mt-1">
                  {code
                    ? t("create_your_account_to_accept_this_referral")
                    : t("create_your_free_account_to_track_spending")}
                </p>
              </div>
              {/* Sign Up Form */}
              <ShadcnSignUpForm
                redirectUrl={code ? `/referral/${code}` : redirect}
                hideBottomLink
                variant="plain"
                hideHeader
                trial={trial}
              />

              {/* Additional Information */}
              <div className="mx-auto mt-8 max-w-md space-y-4 text-center">
                <p className="text-muted-foreground text-xs">
                  {t.rich("agree_to_terms_and_privacy", [
                    <PolicyLink to="/terms-of-service" />,
                    <PolicyLink to="/privacy-policy" />,
                  ])}
                </p>

                {/* Links moved to top bar */}
              </div>
            </div>
          </div>
        </div>

        {/* Right: Image side */}
        <div className="relative m-4 ml-0 hidden overflow-hidden rounded-3xl lg:block">
          <OptimizedImage
            src={authBgPng}
            webpSrc={authBg}
            alt={t("moneko_budgeting_app_sign_up")}
            className="absolute inset-0 h-full w-full object-cover dark:brightness-90 dark:contrast-80"
            priority={true}
            loading="eager"
            width={1080}
            height={1080}
          />

          {/* GEO-Enhanced Success Stories & Benefits */}
          <div className="bg-overlay/80 dark:text-moneko-foreground absolute right-6 bottom-6 left-6 rounded-lg p-4 text-white backdrop-blur-sm">
            <h3 className="dark:text-moneko-foreground mb-3 font-semibold text-white">
              {t("what_you_get_for_free")}
            </h3>
            <div className="grid grid-cols-2 gap-3 text-sm">
              <div>
                <p className="dark:text-moneko-foreground font-medium text-white">
                  {t("ai_expense_capture")}
                </p>
                <p className="dark:text-moneko-foreground text-xs text-white opacity-90">
                  {t("text_voice_or_receipt_photo")}
                </p>
              </div>
              <div>
                <p className="dark:text-moneko-foreground font-medium text-white">
                  {t("pockets")}
                </p>
                <p className="dark:text-moneko-foreground text-xs text-white opacity-90">
                  {t("monthly_budgets_by_category")}
                </p>
              </div>
              <div>
                <p className="dark:text-moneko-foreground font-medium text-white">
                  {t("wallets_and_recurring")}
                </p>
                <p className="dark:text-moneko-foreground text-xs text-white opacity-90">
                  {t("balances_bills_and_income")}
                </p>
              </div>
              <div>
                <p className="dark:text-moneko-foreground font-medium text-white">
                  {t("shared_spaces")}
                </p>
                <p className="dark:text-moneko-foreground text-xs text-white opacity-90">
                  {t("with_a_partner_or_family")}
                </p>
              </div>
            </div>
            <p className="dark:text-moneko-foreground mt-3 text-xs text-white opacity-75">
              {t("plus_adds_bank_sync_and_more")}
            </p>
          </div>
        </div>
      </div>
    </>
  );
}

export default Register;

// Search params callers may pass when navigating to /register. The URL can still
// carry arbitrary values, so validateSearch keeps normalizing them at runtime.
interface RegisterSearchInput {
  redirect?: string;
  code?: string;
  trial?: boolean | string;
}
