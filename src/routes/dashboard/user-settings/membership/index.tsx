import { createFileRoute } from "@tanstack/react-router";
import { MembershipDashboard } from "@/components/membership/MembershipDashboard";
import { seo } from '@/utils/seo';
import { getCanonicalUrl } from '@/utils/canonical';
import { getT } from "@/i18n/store";

export const Route = createFileRoute("/dashboard/user-settings/membership/")({
  component: MembershipPage,
  head: ({ match }) => {
    const t = getT(match.context.locale, "account");
    const pageUrl = getCanonicalUrl('/dashboard/user-settings/membership');
    const meta = seo({
      title: t("membership_page_title"),
      description: t("membership_page_description"),
      keywords: 'membership, subscription, premium features, Moneko',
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

function MembershipPage() {
  return <MembershipDashboard />;
}
