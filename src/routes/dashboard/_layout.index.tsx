import { createFileRoute, Link } from "@tanstack/react-router";
import { PlatformCards } from "@/components/shared/platform-cards";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { UserAvatar } from "@/components/ui/user-avatar";
import { useAuth } from "@/contexts/auth-context";
import { useSubscription } from "@/hooks/use-subscription";
import { useT } from "@/i18n/react";
import { getT } from "@/i18n/store";
import { getCanonicalUrl } from "@/utils/canonical";
import { seo } from "@/utils/seo";
import {
  isSystemGrantedFreeTrialUser,
  isSystemGrantedPlusTrial,
} from "@/utils/subscription";

export const Route = createFileRoute("/dashboard/_layout/")({
  component: GetMonekoPage,
  head: ({ match }) => {
    const t = getT(match.context.locale, "account");
    const pageUrl = getCanonicalUrl("/dashboard");

    return {
      meta: seo({
        title: t("get_moneko_page_title"),
        description: t("get_moneko_page_description"),
        url: pageUrl,
        image: "https://moneko.io/og-img.png",
      }),
      links: [{ rel: "canonical", href: pageUrl }],
    };
  },
});

function GetMonekoPage() {
  const t = useT("account");

  return (
    <div className="motion-safe:animate-in motion-safe:fade-in motion-safe:slide-in-from-bottom-3 mx-auto flex w-full max-w-6xl flex-col gap-4 px-4 py-8 motion-safe:duration-500 sm:px-6 lg:py-10">
      <div className="mb-2 max-w-2xl">
        <h1 className="text-3xl font-bold tracking-tight text-balance sm:text-4xl">
          {t("dashboard_has_moved")}
        </h1>
        <p className="text-muted-foreground mt-3 text-base leading-relaxed">
          {t("use_in_browser_or_phone")}
        </p>
      </div>

      <PlatformCards />

      <AccountCard />
    </div>
  );
}

function AccountCard() {
  const { user } = useAuth();
  const t = useT("account");
  if (!user) return null;

  return (
    <Card className="flex flex-col gap-4 rounded-2xl p-5 sm:p-6 lg:flex-row lg:items-center">
      <div className="flex min-w-0 flex-1 items-center gap-3">
        <AccountAvatar userId={user.id} />
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <p className="truncate text-base font-semibold">
              {user.user_metadata?.full_name || t("your_account")}
            </p>
            <PlanBadge userId={user.id} />
          </div>
          <p className="text-muted-foreground text-sm [overflow-wrap:anywhere]">
            {t("signed_in_as", { email: user.email })}
          </p>
        </div>
      </div>
      <div className="flex flex-col gap-2 sm:flex-row">
        <Button asChild variant="outline" className="h-11 rounded-xl">
          <Link to="/dashboard/user-settings">{t("manage_account")}</Link>
        </Button>
        <Button asChild variant="outline" className="h-11 rounded-xl">
          <Link to="/dashboard/user-settings/membership">
            {t("manage_membership")}
          </Link>
        </Button>
      </div>
    </Card>
  );
}

function AccountAvatar({ userId }: AccountProps) {
  const { subscription } = useSubscription(userId);

  return (
    <UserAvatar
      size="lg"
      showPremiumBorder
      showPremiumCrown={!isSystemGrantedFreeTrialUser(subscription)}
    />
  );
}

/** Shows a plan only once it is known; a failed lookup is not "Free". */
function PlanBadge({ userId }: AccountProps) {
  const { subscription, isActive, isLoading, isSuccess } =
    useSubscription(userId);
  const t = useT("account");

  if (isLoading) {
    return (
      <span className="bg-muted h-5 w-20 animate-pulse rounded-full">
        <span className="sr-only">{t("checking_your_plan")}</span>
      </span>
    );
  }
  // A failed refresh keeps the plan already shown.
  if (!isSuccess && !subscription) return null;

  if (isSystemGrantedPlusTrial(subscription)) {
    return <Badge variant="secondary">{t("plus_trial")}</Badge>;
  }
  return isActive ? (
    <Badge className="dark:text-white">Moneko Plus</Badge>
  ) : (
    <Badge variant="secondary">{t("free_plan")}</Badge>
  );
}

interface AccountProps {
  userId: string;
}
