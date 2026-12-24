import webScreenshotDark from "@assets/images/app/web-app-dark.webp";
import webScreenshotLight from "@assets/images/app/web-app-light.webp";
import { createFileRoute, Link } from "@tanstack/react-router";
import { ArrowUpRight, Lock } from "lucide-react";
import { AndroidDownloadButton } from "@/components/ui/android-download-button";
import { AppleDownloadButton } from "@/components/ui/apple-download-button";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { ThemedScreenshot } from "@/components/ui/themed-screenshot";
import { UserAvatar } from "@/components/ui/user-avatar";
import { useAuth } from "@/contexts/auth-context";
import { useSubscription } from "@/hooks/use-subscription";
import { AppPhone } from "@/components/shared/app-phone";
import { useT } from "@/i18n/react";
import { getT } from "@/i18n/store";
import { WEB_APP_URL } from "@/lib/external-links";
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

      <div className="grid gap-4 lg:grid-cols-12">
        <WebAppCard />
        <MobileAppCard />
      </div>

      <AccountCard />
    </div>
  );
}

function WebAppCard() {
  const t = useT("account");

  return (
    <Card className="group flex flex-col gap-0 overflow-hidden rounded-2xl p-0 transition-transform duration-200 hover:-translate-y-0.5 lg:col-span-7">
      <div className="flex flex-col items-start gap-4 p-5 sm:p-6">
        <div>
          <h2 className="text-xl font-semibold tracking-tight">
            {t("in_your_browser")}
          </h2>
          <p className="text-muted-foreground mt-1 text-base">
            {t("browser_features")}
          </p>
        </div>
        <Button
          asChild
          size="lg"
          className="h-14 w-full rounded-xl px-6 text-base transition-transform active:scale-[0.98] sm:w-auto dark:text-white"
        >
          <a href={WEB_APP_URL}>
            {t("open_web_app")}
            <ArrowUpRight aria-hidden className="h-5 w-5 rtl:-scale-x-100" />
          </a>
        </Button>
      </div>

      <a
        href={WEB_APP_URL}
        tabIndex={-1}
        aria-hidden
        className="border-border bg-muted ms-5 mt-auto block overflow-hidden rounded-ss-xl border-s border-t sm:ms-6"
      >
        <div className="flex h-9 items-center gap-1.5 px-3">
          <span className="bg-border h-2.5 w-2.5 rounded-full" />
          <span className="bg-border h-2.5 w-2.5 rounded-full" />
          <span className="bg-border h-2.5 w-2.5 rounded-full" />
          <span className="bg-card text-muted-foreground mx-auto flex h-6 items-center gap-1.5 rounded-md px-3 text-xs">
            <Lock className="h-3 w-3" />
            dashboard.moneko.io
          </span>
        </div>
        <div className="h-48 overflow-hidden sm:h-72">
          <ThemedScreenshot
            light={webScreenshotLight}
            dark={webScreenshotDark}
            alt=""
            width={1440}
            height={900}
            className="h-full w-full object-cover object-left-top transition-transform duration-300 group-hover:scale-[1.02]"
          />
        </div>
      </a>
    </Card>
  );
}

function MobileAppCard() {
  const t = useT("account");

  return (
    <Card className="group flex flex-col gap-0 overflow-hidden rounded-2xl p-0 transition-transform duration-200 hover:-translate-y-0.5 lg:col-span-5">
      <div className="flex flex-col items-start gap-4 p-5 sm:p-6">
        <div>
          <h2 className="text-xl font-semibold tracking-tight">
            {t("on_your_phone")}
          </h2>
          <p className="text-muted-foreground mt-1 text-base">
            {t("phone_features")}
          </p>
        </div>
        <div className="grid w-full gap-2 min-[30rem]:grid-cols-2">
          <AppleDownloadButton className="w-full !min-w-0 rounded-xl !px-3" />
          <AndroidDownloadButton className="w-full !min-w-0 !rounded-xl !px-3" />
        </div>
      </div>

      <div className="mt-auto h-72 overflow-hidden px-6 sm:h-[20.25rem]">
        <AppPhone
          alt={t("mobile_app_screenshot_alt")}
          className="mx-auto block w-56 transition-transform duration-300 group-hover:scale-[1.02] sm:w-60"
        />
      </div>
    </Card>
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
