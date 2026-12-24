"use client";

import { useState, useEffect } from "react";
import { useAuth } from "@/contexts/auth-context";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { supabase } from "@/lib/supabase";
import { seo } from "@/utils/seo";
import { getCanonicalUrl } from "@/utils/canonical";
import { useT } from "@/i18n/react";
import { getT } from "@/i18n/store";

export const Route = createFileRoute("/reset-password/")({
  component: ResetPassword,
  head: ({ match }) => {
  const t = getT(match.context.locale, "reset-password");
    const pageUrl = getCanonicalUrl("/reset-password");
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
          rel: "canonical",
          href: pageUrl,
        },
      ],
    };
  },
});

function ResetPassword() {
  const t = useT("reset-password");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [isValidSession, setIsValidSession] = useState<boolean | null>(null);
  const { user } = useAuth();
  const navigate = useNavigate();

  useEffect(() => {
    const initializeRecoverySession = async () => {
      try {
        const url = new URL(window.location.href);

        // 1) Let Supabase JS handle any tokens in the URL first.
        //    With detectSessionInUrl enabled, getSession will parse the URL
        //    for password recovery tokens / PKCE codes and establish a session.
        const {
          data: { session: initialSession },
        } = await supabase.auth.getSession();

        if (initialSession?.user) {
          // Clean up common auth-related query params once we have a session
          ["code", "token", "token_hash", "type"].forEach((param) => {
            url.searchParams.delete(param);
          });
          const cleanedSearch = url.searchParams.toString();
          const newUrl = cleanedSearch
            ? `${url.pathname}?${cleanedSearch}${url.hash}`
            : url.pathname + url.hash;
          window.history.replaceState({}, document.title, newUrl);
          setIsValidSession(true);
          return;
        }

        // 2) If no session yet but we have a PKCE code, try manual exchange
        const code = url.searchParams.get("code");
        if (code) {
          const { data, error } =
            await supabase.auth.exchangeCodeForSession(code);

          if (error || !data?.session?.user) {
            console.error("Error exchanging code for session:", error);

            // As a fallback, re-check session in case Supabase already processed the URL
            const {
              data: { session: retrySession },
            } = await supabase.auth.getSession();

            if (retrySession?.user) {
              ["code", "token", "token_hash", "type"].forEach((param) => {
                url.searchParams.delete(param);
              });
              const cleanedSearch = url.searchParams.toString();
              const newUrl = cleanedSearch
                ? `${url.pathname}?${cleanedSearch}${url.hash}`
                : url.pathname + url.hash;
              window.history.replaceState({}, document.title, newUrl);
              setIsValidSession(true);
              return;
            }

            setIsValidSession(false);
            return;
          }

          ["code", "token", "token_hash", "type"].forEach((param) => {
            url.searchParams.delete(param);
          });
          const cleanedSearch = url.searchParams.toString();
          const newUrl = cleanedSearch
            ? `${url.pathname}?${cleanedSearch}${url.hash}`
            : url.pathname + url.hash;
          window.history.replaceState({}, document.title, newUrl);
          setIsValidSession(true);
          return;
        }

        // 3) Fallback for email OTP-style recovery links using token/token_hash
        const tokenHash =
          url.searchParams.get("token_hash") ?? url.searchParams.get("token");
        const type = url.searchParams.get("type");

        if (tokenHash && type === "recovery") {
          const { error } = await supabase.auth.verifyOtp({
            token_hash: tokenHash,
            type: "recovery",
          });

          if (error) {
            console.error("Error verifying recovery OTP:", error);
            setIsValidSession(false);
            return;
          }

          const {
            data: { session: otpSession },
          } = await supabase.auth.getSession();

          if (otpSession?.user) {
            ["code", "token", "token_hash", "type"].forEach((param) => {
              url.searchParams.delete(param);
            });
            const cleanedSearch = url.searchParams.toString();
            const newUrl = cleanedSearch
              ? `${url.pathname}?${cleanedSearch}${url.hash}`
              : url.pathname + url.hash;
            window.history.replaceState({}, document.title, newUrl);
            setIsValidSession(true);
            return;
          }

          setIsValidSession(false);
          return;
        }

        // 4) No session, no usable recovery parameters
        console.warn(
          "[ResetPassword] No session and no usable recovery parameters, marking link invalid",
        );
        setIsValidSession(false);
      } catch (err) {
        console.error(
          "[ResetPassword] Error initializing recovery session:",
          err,
        );
        setIsValidSession(false);
      }
    };

    initializeRecoverySession();
  }, []);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    if (password !== confirmPassword) {
      setError(t("passwords_do_not_match"));
      return;
    }

    if (password.length < 8) {
      setError(t("password_must_be_at_least_8_characters"));
      return;
    }

    setIsLoading(true);

    try {
      const { error } = await supabase.auth.updateUser({
        password: password,
      });

      if (error) throw error;

      setSuccess(true);

      // Redirect to dashboard after successful password update
      setTimeout(() => {
        navigate({ to: "/dashboard" });
      }, 2000);
    } catch (err: any) {
      setError(err.message || t("an_error_occurred_while_updating_your_password"));
    } finally {
      setIsLoading(false);
    }
  };

  // Show loading while checking session
  if (isValidSession === null) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-gray-50">
        <div className="border-primary h-12 w-12 animate-spin rounded-full border-t-2 border-b-2"></div>
      </div>
    );
  }

  // Show error if no valid recovery session
  if (isValidSession === false) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-gray-50">
        <div className="mx-auto w-full max-w-md rounded-lg bg-white p-6 text-center shadow-md">
          <h2 className="mb-4 text-2xl font-bold text-red-600">
            {t("invalid_reset_link")}
          </h2>
          <p className="mb-6 text-gray-600">
            {t("this_password_reset_link_is_invalid_or")}
          </p>
          <Button
            onClick={() =>
              navigate({ to: "/login", search: { redirect: undefined } })
            }
            className="w-full"
          >
            {t("back_to_login")}
          </Button>
        </div>
      </div>
    );
  }

  // Show success message
  if (success) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-gray-50">
        <div className="mx-auto w-full max-w-md rounded-lg bg-white p-6 text-center shadow-md">
          <div className="mb-4 flex justify-center">
            <svg
              xmlns="http://www.w3.org/2000/svg"
              className="h-16 w-16 text-green-500"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M5 13l4 4L19 7"
              />
            </svg>
          </div>
          <h2 className="mb-4 text-2xl font-bold text-green-600">
            {t("password_updated")}
          </h2>
          <p className="mb-6 text-gray-600">
            {t("your_password_has_been_successfully_updated_you")}
          </p>
        </div>
      </div>
    );
  }

  // Show password reset form
  return (
    <div className="flex min-h-screen items-center justify-center bg-gray-50">
      <div className="mx-auto w-full max-w-md rounded-lg bg-white p-6 shadow-md">
        <h2 className="mb-6 text-center text-2xl font-bold">
          {t("reset_your_password")}
        </h2>

        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label
              htmlFor="password"
              className="mb-1 block text-sm font-medium"
            >
              {t("new_password")}
            </label>
            <Input
              id="password"
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
              minLength={8}
              className="w-full"
              placeholder={t("enter_your_new_password")}
            />
          </div>

          <div>
            <label
              htmlFor="confirmPassword"
              className="mb-1 block text-sm font-medium"
            >
              {t("confirm_new_password")}
            </label>
            <Input
              id="confirmPassword"
              type="password"
              value={confirmPassword}
              onChange={(e) => setConfirmPassword(e.target.value)}
              required
              minLength={8}
              className="w-full"
              placeholder={t("confirm_your_new_password")}
            />
          </div>

          {error && (
            <div className="rounded bg-red-50 p-2 text-sm text-red-500">
              {error}
            </div>
          )}

          <Button
            type="submit"
            disabled={isLoading}
            className="bg-primary hover:bg-primary/90 w-full"
          >
            {isLoading ? t("updating_password") : t("update_password")}
          </Button>
        </form>
      </div>
    </div>
  );
}

export default ResetPassword;
