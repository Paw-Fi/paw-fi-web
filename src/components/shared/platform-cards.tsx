import webScreenshotDark from "@assets/images/app/web-app-dark.webp";
import webScreenshotLight from "@assets/images/app/web-app-light.webp";
import { ArrowUpRight, Lock } from "lucide-react";
import { AppPhone } from "@/components/shared/app-phone";
import { AndroidDownloadButton } from "@/components/ui/android-download-button";
import { AppleDownloadButton } from "@/components/ui/apple-download-button";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { ThemedScreenshot } from "@/components/ui/themed-screenshot";
import { useT } from "@/i18n/react";
import { WEB_APP_URL } from "@/lib/external-links";
import { cn } from "@/lib/utils";

interface PlatformCardsProps {
  className?: string;
  /** Lists the phone card first when the two are stacked. */
  phoneFirst?: boolean;
}

/** "In your browser" and "On your phone", side by side on wide screens. */
export function PlatformCards({ className, phoneFirst }: PlatformCardsProps) {
  return (
    <div className={cn("grid gap-4 lg:grid-cols-12", className)}>
      <WebAppCard />
      <MobileAppCard className={cn(phoneFirst && "max-lg:order-first")} />
    </div>
  );
}

function WebAppCard() {
  const t = useT("platforms");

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
          {/* The macOS close, minimise and zoom colours. */}
          <span className="h-2.5 w-2.5 rounded-full bg-[#ff5f57]" />
          <span className="h-2.5 w-2.5 rounded-full bg-[#febc2e]" />
          <span className="h-2.5 w-2.5 rounded-full bg-[#28c840]" />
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

function MobileAppCard({ className }: { className?: string }) {
  const t = useT("platforms");

  return (
    <Card
      className={cn(
        "group flex flex-col gap-0 overflow-hidden rounded-2xl p-0 transition-transform duration-200 hover:-translate-y-0.5 lg:col-span-5",
        className,
      )}
    >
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
