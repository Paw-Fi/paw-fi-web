import React, { useEffect, useState } from "react";
import { useAuth } from "@/contexts/auth-context";
import { useT } from "@/i18n/react";
import { Navigate } from "@tanstack/react-router";

interface ProtectedRouteSubscriptionProps {
  children: React.ReactNode;
}

export function ProtectedRouteSubscription({
  children,
}: ProtectedRouteSubscriptionProps) {
  const { user, isLoading } = useAuth();
  const t = useT("account");
  const [loadingTimeout, setLoadingTimeout] = useState(false);

  // Failsafe: If loading takes more than 7 seconds, show error or proceed
  useEffect(() => {
    if (isLoading) {
      const timeout = setTimeout(() => {
        console.error(
          "⚠️ ProtectedRoute: Auth loading timed out after 7 seconds",
        );
        setLoadingTimeout(true);
      }, 7000);

      return () => clearTimeout(timeout);
    } else {
      setLoadingTimeout(false);
    }
  }, [isLoading, user]);

  // If loading timed out, show error message instead of infinite loading
  if (loadingTimeout && isLoading) {
    return (
      <div className="flex min-h-screen items-center justify-center p-4">
        <div className="max-w-md space-y-4 text-center">
          <div className="text-6xl">⚠️</div>
          <h2 className="text-foreground text-2xl font-bold">
            {t("connection_timeout")}
          </h2>
          <p className="text-muted-foreground">{t("auth_check_failed")}</p>
          <button
            onClick={() => window.location.reload()}
            className="bg-primary text-primary-foreground hover:bg-primary/90 rounded-lg px-6 py-3 transition-colors"
          >
            {t("refresh_page")}
          </button>
        </div>
      </div>
    );
  }

  if (isLoading) {
    return (
      <div role="status" className="bg-moneko-background min-h-screen">
        <span className="sr-only">{t("loading_your_account")}</span>
        <div className="border-border bg-card h-16 border-b" />
        <div className="mx-auto grid w-full max-w-6xl animate-pulse gap-4 px-4 py-10 sm:px-6 lg:grid-cols-12">
          <div className="bg-muted h-24 rounded-2xl lg:col-span-12" />
          <div className="bg-muted h-96 rounded-2xl lg:col-span-7" />
          <div className="bg-muted h-96 rounded-2xl lg:col-span-5" />
        </div>
      </div>
    );
  }

  if (!user) {
    return <Navigate to="/login" search={{ redirect: undefined }} />;
  }

  return <>{children}</>;
}
