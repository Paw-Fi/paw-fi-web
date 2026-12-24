/**
 * useAcceptReferral Hook
 *
 * Handles referral acceptance process including Stripe checkout redirect.
 * Manages acceptance state and error handling.
 */

import type { FunctionsError } from "@supabase/supabase-js";
import { supabase } from "@/lib/supabase";
import {
  UseAcceptReferralState,
  AcceptReferralResponse,
} from "@/types/referral.types";
import { useState, useCallback } from "react";
import { useT } from "@/i18n/react";

/**
 * Hook to accept referral invitations
 *
 * @returns {UseAcceptReferralState} Acceptance state and functions
 */
export function useAcceptReferral(): UseAcceptReferralState {
  const t = useT("app");
  const [isAccepting, setIsAccepting] = useState(false);
  const [error, setError] = useState<Error | null>(null);

  const accept = useCallback(
    async (code: string): Promise<AcceptReferralResponse> => {
      setIsAccepting(true);
      setError(null);

      console.log("[useAcceptReferral] Accepting referral for code:", code);

      try {
        const {
          data: { session },
        } = await supabase.auth.getSession();

        if (!session) {
          throw new Error(t("you_must_be_logged_in_to_accept"));
        }

        const { data, error: invokeError }: AcceptReferralInvokeResult =
          await supabase.functions.invoke(
            "accept-referral",
            {
              headers: {
                Authorization: `Bearer ${session.access_token}`,
              },
              body: { code },
            },
          );

        if (invokeError) {
          console.error(
            "[useAcceptReferral] Edge function error:",
            invokeError,
          );

          let errorMessage = invokeError.message || t("failed_to_accept_referral");

          const errorContext = (invokeError as { context?: Response }).context;
          if (errorContext instanceof Response) {
            if (errorContext.status >= 500) {
              errorMessage =
                t("failed_to_continue_to_checkout_please_try");
            } else {
              try {
                const errorPayload = (await errorContext.clone().json()) as {
                  error?: string;
                  details?: string;
                };

                if (errorPayload.details) {
                  errorMessage = errorPayload.details;
                } else if (errorPayload.error) {
                  errorMessage = errorPayload.error;
                }
              } catch {
                // Ignore JSON parsing errors and keep fallback message.
              }
            }
          }

          throw new Error(errorMessage);
        }

        if (!data) {
          throw new Error(t("failed_to_accept_referral"));
        }

        console.log("[useAcceptReferral] Accept result:", data);

        // Redirect to Stripe checkout if successful
        if (data.success && data.checkoutUrl) {
          console.log(
            "[useAcceptReferral] Redirecting to checkout:",
            data.checkoutUrl,
          );
          window.location.href = data.checkoutUrl;
        }

        return data;
      } catch (err: any) {
        console.error("[useAcceptReferral] Error accepting referral:", err);
        const errorObj = err instanceof Error ? err : new Error(String(err));
        setError(errorObj);
        throw errorObj;
      } finally {
        setIsAccepting(false);
      }
    },
    [],
  );

  const reset = useCallback(() => {
    setError(null);
  }, []);

  return {
    isLoading: isAccepting,
    error,
    accept,
    reset,
  };
}

interface AcceptReferralInvokeResult {
  data: AcceptReferralResponse | null;
  error: FunctionsError | null;
}
