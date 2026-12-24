import { useEffect, useRef } from "react";
import { Link, createFileRoute, useNavigate } from "@tanstack/react-router";
import { toast } from "react-toastify";
import { ShadcnSignInForm } from "@/components/auth/shadcn-sign-in-form";
import { seo } from "@/utils/seo";
import { getCanonicalUrl } from "@/utils/canonical";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogTrigger } from "@/components/ui/dialog";
import authBg from "@/assets/images/auth/auth-bg.webp";
import authBgPng from "@/assets/images/auth/auth-bg.png";
import { MonekoIcon } from "@/components/shared/moneko-icon";
import { StructuredData } from "@/components/seo/structured-data";
import { OptimizedImage } from "@/components/seo/optimized-image";
import { ForgotPasswordForm } from "@/components/auth/forgot-password-form";
import { useT } from "@/i18n/react";
import { getT } from "@/i18n/store";

export const Route = createFileRoute("/login/")({
  component: Login,
  validateSearch: (
    search: Record<string, unknown>,
  ): { redirect?: string; error?: string } => {
    return {
      redirect: (search.redirect as string) || undefined,
      error: (search.error as string) || undefined,
    };
  },
  head: ({ match }) => {
  const t = getT(match.context.locale, "login");
    const pageUrl = getCanonicalUrl("/login");
    const meta = seo({
      title: t("sign_in_access_your_financial_dashboard_moneko"),
      description:
        t("sign_in_to_access_personalized_financial"),
      keywords:
        t("sign_in_login_moneko_financial_education_user"),
      url: pageUrl,
    });

    // GEO-Optimized Organization Schema for Login Context
    const organizationSchema = {
      "@context": "https://schema.org",
      "@type": "Organization",
      name: "Moneko",
      description:
        t("ai_powered_financial_education_platform"),
      url: "https://moneko.io",
      logo: "https://moneko.io/logo192.png",
      sameAs: [
        "https://linkedin.com/company/moneko-ai",
        "https://x.com/moneko_ai",
        "https://facebook.com/moneko-ai",
      ],
      serviceType: t("financial_education_technology"),
      areaServed: t("united_states"),
      knowsAbout: [
        t("personal_finance"),
        t("investment_strategy"),
        t("budgeting"),
        t("financial_planning"),
        t("wealth_building"),
        t("ai_powered_financial_coaching"),
      ],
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
          children: JSON.stringify(organizationSchema),
        },
      ],
    };
  },
});

function Login() {
  const t = useT("login");
  const { redirect, error } = Route.useSearch();
  const navigate = useNavigate();
  const hasShownErrorRef = useRef(false);

  useEffect(() => {
    if (!error || hasShownErrorRef.current) {
      return;
    }

    hasShownErrorRef.current = true;
    toast.error(error);
    navigate({
      to: "/login",
      search: (prev) => ({ ...prev, error: undefined }),
      replace: true,
    });
  }, [error, navigate]);

  return (
    <>
      {/* GEO-Optimized FAQ Schema for Login Process */}
      <StructuredData
        type="faq"
        data={[
          {
            question: t("how_do_i_securely_access_my_moneko"),
            answer:
              t("sign_in_with_your_registered_email_and"),
          },
          {
            question: t("what_features_are_available_after_logging_into"),
            answer:
              t("once_logged_in_youll_access_your_personalized"),
          },
          {
            question: t("is_my_login_information_secure_with_moneko"),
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
              <span>{t("new_to_moneko")}</span>
              <Button asChild size="sm" variant="outline">
                <Link to="/register" search={{ redirect }}>
                  {t("register")}
                </Link>
              </Button>
            </div>
          </div>

          {/* Main content */}
          <div className="flex flex-1 items-center">
            <div className="mx-auto w-full max-w-md px-6 py-8">
              {/* Heading */}
              <div className="mb-8">
                <h1 className="text-moneko-foreground text-3xl font-semibold tracking-tight">
                  {t("login_to_your_account")}
                </h1>
                <p className="text-muted-foreground mt-1">
                  {t("access_your_personalized_financial_education_and")}
                </p>
              </div>

              {/* Form */}
              <ShadcnSignInForm
                variant="plain"
                hideHeader
                redirectUrl={redirect}
                submitLabel={t("login")}
              >
                <Dialog>
                  <div className="flex items-center justify-between">
                    <label
                      htmlFor="remember"
                      className="flex items-center gap-2"
                    >
                      <Checkbox id="remember" />
                      <span className="text-muted-foreground text-sm">
                        {t("remember_me")}
                      </span>
                    </label>
                    <DialogTrigger asChild>
                      <Button
                        variant="link"
                        className="h-auto p-0 text-sm"
                        type="button"
                      >
                        {t("forgot_password")}
                      </Button>
                    </DialogTrigger>
                  </div>

                  <DialogContent>
                    <ForgotPasswordForm />
                  </DialogContent>
                </Dialog>
              </ShadcnSignInForm>
            </div>
          </div>
        </div>

        {/* Right: Image side */}
        <div className="relative m-4 ml-0 hidden overflow-hidden rounded-3xl lg:block">
          <OptimizedImage
            src={authBgPng}
            webpSrc={authBg}
            alt={t("secure_financial_dashboard_access_for")}
            className="absolute inset-0 h-full w-full object-cover dark:brightness-90 dark:contrast-80"
            priority={true}
            loading="eager"
            width={1080}
            height={1080}
          />

          {/* GEO-Enhanced Value Proposition Overlay */}
          <div className="bg-overlay/80 dark:text-moneko-foreground absolute right-6 bottom-6 left-6 rounded-lg p-4 text-white backdrop-blur-sm">
            <h3 className="dark:text-moneko-foreground mb-2 font-semibold text-white">
              {t("sign_in_to_continue")}
            </h3>
            <ul className="dark:text-moneko-foreground space-y-1 text-sm text-white opacity-90">
              <li>{t("ai_powered_personalized_financial_coaching")}</li>
              <li>{t("expert_designed_investment_education_courses")}</li>
              <li>{t("real_time_portfolio_tracking_and_analysis")}</li>
              <li>{t("tools_to_help_you_stay_organized")}</li>
            </ul>
          </div>
        </div>
      </div>
    </>
  );
}

export default Login;
