 'use client';
import { createFileRoute } from '@tanstack/react-router';
import { seo } from '@/utils/seo';
import { getCanonicalUrl } from '@/utils/canonical';
import { Route as ResetPasswordRoute } from '..';
import { getT } from "@/i18n/store";

export const Route = createFileRoute('/reset-password/reset-password/')({
  component: SameResetPasswordPage,
  head: ({ match }) => {
  const t = getT(match.context.locale, "reset-password_reset-password");
    const pageUrl = getCanonicalUrl('/reset-password');
    const meta = seo({
      title: t("reset_password_moneko"),
      description: t("reset_your_moneko_account_password"),
      keywords: t("reset_password_account_recovery_moneko"),
      url: pageUrl,
    });
    
    return {
      meta,
      links: [
        {
          rel: 'canonical',
          href: pageUrl
        }
      ]
    };
  },
});

function SameResetPasswordPage() {
  const ResetPassword = ResetPasswordRoute.options.component!;
  return <ResetPassword />;
}
