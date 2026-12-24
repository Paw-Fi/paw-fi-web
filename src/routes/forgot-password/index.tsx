import { Link, createFileRoute } from "@tanstack/react-router";
import { seo } from "@/utils/seo";
import { getCanonicalUrl } from "@/utils/canonical";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import authBg from "@/assets/images/auth/auth-bg.webp";
import authBgPng from "@/assets/images/auth/auth-bg.png";
import { MonekoIcon } from "@/components/shared/moneko-icon";
import { StructuredData } from "@/components/seo/structured-data";
import { OptimizedImage } from "@/components/seo/optimized-image";
import { ForgotPasswordForm } from "@/components/auth/forgot-password-form";
import { useT } from "@/i18n/react";
import { getT } from "@/i18n/store";

export const Route = createFileRoute("/forgot-password/")({
  component: ForgotPassword,
  validateSearch: (search: Record<string, unknown>) => {
    return {
      email: (search.email as string) || undefined,
    };
  },
  head: ({ match }) => {
  const t = getT(match.context.locale, "forgot-password");
    const pageUrl = getCanonicalUrl("/forgot-password");
    const meta = seo({
      title: t("forgot_password_reset_your_moneko_account"),
      description:
        t("request_a_password_reset_link_to_regain"),
      keywords: t("forgot_password_reset_password_account_recovery"),
      url: pageUrl,
    });

    return {
      meta,
      links: [
        {
          rel: "canonical",
          href: pageUrl,
        },
      ],
    };
  },
});

function ForgotPassword() {
  const t = useT("forgot-password");
  const { email } = Route.useSearch();
  return (
    <>
      <StructuredData
        type="faq"
        data={[
          {
            question: t("how_do_i_reset_my_moneko_password"),
            answer:
              t("enter_your_email_address_and_we_will"),
          },
          {
            question: t("how_long_does_the_reset_link_take"),
            answer:
              t("reset_emails_typically_arrive_within_a_few"),
          },
          {
            question: t("is_the_password_reset_process_secure"),
            answer:
              t("yes_moneko_uses_secure_time_limited_reset"),
          },
        ]}
      />

      <div className="bg-moneko-background h-screen flex w-screen flex-col px-6 lg:py-4">
            <MonekoIcon />

          <div className="flex flex-1 items-center justify-center">
            <div className="mx-auto w-full lg:max-w-md">
              <div className="space-y-4">
                <Card>
                  <CardContent className="pt-6">
                    <ForgotPasswordForm initialEmail={email} />
                  </CardContent>
                </Card>
            </div>
          </div>
        </div>

      
      </div>
    </>
  );
}
