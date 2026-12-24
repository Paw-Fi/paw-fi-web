import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useMemo, useState } from "react";
import { useT } from "@/i18n/react";

export const Route = createFileRoute("/verify-whatsapp")({
  component: VerifyWhatsappPage,
  validateSearch: (search: Record<string, unknown>) => {
    return {
      otp: (search.otp as string) || undefined,
    };
  },
});

function VerifyWhatsappPage() {
  const t = useT("verify-whatsapp");
  const { otp } = Route.useSearch();
  const [showFallback, setShowFallback] = useState(false);

  const deepLink = useMemo(() => {
    if (!otp) return "moneko://";
    return `moneko://verify-whatsapp?otp=${encodeURIComponent(otp)}`;
  }, [otp]);

  useEffect(() => {
    if (!otp) {
      setShowFallback(true);
      return;
    }

    // Without the app the redirect does nothing, so stop waiting.
    const timeoutId = window.setTimeout(() => {
      setShowFallback(true);
    }, 1500);

    // Redirect to mobile app with deep link
    window.location.href = deepLink;

    return () => {
      window.clearTimeout(timeoutId);
    };
  }, [otp, deepLink]);

  return (
    <div className="bg-background flex min-h-screen items-center justify-center">
      <div className="flex flex-col items-center gap-4">
        {otp && !showFallback ? (
          <>
            <div className="border-primary h-12 w-12 animate-spin rounded-full border-b-2"></div>
            <p className="text-muted-foreground text-sm">
              {t("opening_mobile_app")}
            </p>
          </>
        ) : (
          <>
            <p className="text-muted-foreground text-center text-sm">
              {otp
                ? t("app_did_not_open")
                : t("missing_verification_code_please_open_the")}
            </p>
            <a
              href={deepLink}
              className="bg-primary text-primary-foreground hover:bg-primary/90 rounded-md px-4 py-2 text-sm font-medium"
            >
              {t("open_the_app")}
            </a>
          </>
        )}
      </div>
    </div>
  );
}
