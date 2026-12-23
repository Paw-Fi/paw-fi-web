"use client";

import { useState, useEffect } from "react";
import { useAuth } from "@/contexts/auth-context";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { supabase } from "@/lib/supabase";
import {
  finishPasswordRecovery,
  isPasswordRecoverySession,
} from "@/lib/password-recovery";
import { seo } from "@/utils/seo";
import { getCanonicalUrl } from "@/utils/canonical";

export const Route = createFileRoute("/reset-password/")({
  component: ResetPassword,
  head: () => {
    const pageUrl = getCanonicalUrl("/reset-password");
    const meta = seo({
      title: "Reset Password | Moneko",
      description: "Reset your Moneko account password",
      keywords: "reset password, account recovery, Moneko",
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
        // The client reads the credentials of a reset link from the address
        // and announces a recovery in the task after that.
        await supabase.auth.initialize();
        await new Promise((resolve) => setTimeout(resolve, 0));

        const url = new URL(window.location.href);
        const tokenHash =
          url.searchParams.get("token_hash") ?? url.searchParams.get("token");

        if (tokenHash && url.searchParams.get("type") === "recovery") {
          const { error } = await supabase.auth.verifyOtp({
            token_hash: tokenHash,
            type: "recovery",
          });
          if (error) console.error("Error verifying recovery OTP:", error);
        }

        // Without a link that worked, the current session is an ordinary
        // sign-in, whose password this page must not change.
        const {
          data: { session },
        } = await supabase.auth.getSession();
        const isRecovery = isPasswordRecoverySession(session);
        if (isRecovery) {
          ["code", "token", "token_hash", "type"].forEach((param) => {
            url.searchParams.delete(param);
          });
          window.history.replaceState(
            {},
            document.title,
            url.pathname + url.search + url.hash,
          );
        }
        setIsValidSession(isRecovery);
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
      setError("Passwords do not match");
      return;
    }

    if (password.length < 8) {
      setError("Password must be at least 8 characters long");
      return;
    }

    setIsLoading(true);

    try {
      // Another account may have signed in since, for example in another tab.
      const {
        data: { session },
      } = await supabase.auth.getSession();
      if (!isPasswordRecoverySession(session)) {
        setIsValidSession(false);
        return;
      }

      const { error } = await supabase.auth.updateUser({
        password: password,
      });

      if (error) throw error;

      finishPasswordRecovery();
      setSuccess(true);

      // Redirect to dashboard after successful password update
      setTimeout(() => {
        navigate({ to: "/dashboard" });
      }, 2000);
    } catch (err: any) {
      setError(err.message || "An error occurred while updating your password");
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
            This reset link has expired
          </h2>
          <p className="mb-6 text-gray-600">
            A reset link works once and only for a short time. Request a new one
            to change your password.
          </p>
          <Button
            onClick={() =>
              navigate({ to: "/forgot-password", search: { email: undefined } })
            }
            className="w-full"
          >
            Request a new link
          </Button>
          <Button
            variant="outline"
            onClick={() =>
              navigate({ to: "/login", search: { redirect: undefined } })
            }
            className="mt-3 w-full"
          >
            Back to Login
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
            Password Updated!
          </h2>
          <p className="mb-6 text-gray-600">
            Your password has been successfully updated. You will be redirected
            to your dashboard shortly.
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
          Reset Your Password
        </h2>

        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label
              htmlFor="password"
              className="mb-1 block text-sm font-medium"
            >
              New Password
            </label>
            <Input
              id="password"
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
              minLength={8}
              className="w-full"
              placeholder="Enter your new password"
            />
          </div>

          <div>
            <label
              htmlFor="confirmPassword"
              className="mb-1 block text-sm font-medium"
            >
              Confirm New Password
            </label>
            <Input
              id="confirmPassword"
              type="password"
              value={confirmPassword}
              onChange={(e) => setConfirmPassword(e.target.value)}
              required
              minLength={8}
              className="w-full"
              placeholder="Confirm your new password"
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
            {isLoading ? "Updating Password..." : "Update Password"}
          </Button>
        </form>
      </div>
    </div>
  );
}

export default ResetPassword;
