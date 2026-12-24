/**
 * useValidateReferral Hook
 *
 * Validates referral codes and retrieves referrer information.
 * Provides state management for validation flow.
 */

import type { FunctionsError } from "@supabase/supabase-js";
import { supabase } from "@/lib/supabase";
import {
  UseValidateReferralState,
  ReferrerInfo,
  ValidateReferralCodeResponse,
} from "@/types/referral.types";
import { useState, useCallback } from "react";
import { useT } from "@/i18n/react";

/**
 * Hook to validate referral codes
 *
 * @returns {UseValidateReferralState} Validation state and functions
 */
export function useValidateReferral(): UseValidateReferralState {
  const t = useT("app");
  const [isValid, setIsValid] = useState<boolean | null>(null);
  const [referrer, setReferrer] = useState<ReferrerInfo | null>(null);
  const [isValidating, setIsValidating] = useState(false);
  const [error, setError] = useState<Error | null>(null);

  const validate = useCallback(
    async (code: string): Promise<ValidateReferralCodeResponse> => {
      setIsValidating(true);
      setError(null);

      console.log("[useValidateReferral] Starting validation for code:", code);

      try {
        const timeoutPromise = new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("Request timeout")), 30000),
        );

        const invokePromise: Promise<ValidateReferralCodeInvokeResult> =
          supabase.functions.invoke(
            "validate-referral-code",
            {
              body: { code },
            },
          );

        const { data, error: invokeError } = await Promise.race([
          invokePromise,
          timeoutPromise,
        ]);

        if (invokeError) {
          console.error(
            "[useValidateReferral] Edge function error:",
            invokeError,
          );
          throw new Error(
            invokeError.message || t("failed_to_validate_referral_code"),
          );
        }

        if (!data) {
          throw new Error(t("failed_to_validate_referral_code"));
        }

        console.log("[useValidateReferral] Validation result:", data);

        setIsValid(data.valid);
        setReferrer(data.referrer ?? null);

        return data;
      } catch (err: any) {
        console.error(
          "[useValidateReferral] Error validating referral code:",
          err,
        );

        // Provide more specific error messages
        let errorMessage =
          t("failed_to_validate_referral_code_please_try");

        if (err.message === "Request timeout") {
          errorMessage =
            t("request_timed_out_please_check_your_network");
        } else if (
          err.message?.includes("Failed to fetch") ||
          err.message?.includes("NetworkError")
        ) {
          errorMessage =
            t("cannot_connect_to_the_server_please_check");
        } else if (err.message) {
          errorMessage = err.message;
        }

        const errorObj = new Error(errorMessage);
        setError(errorObj);
        setIsValid(false);
        setReferrer(null);
        throw errorObj;
      } finally {
        setIsValidating(false);
      }
    },
    [],
  );

  const reset = useCallback(() => {
    setIsValid(null);
    setReferrer(null);
    setError(null);
  }, []);

  return {
    isValid,
    referrerInfo: referrer,
    isLoading: isValidating,
    error,
    validate,
    reset,
  };
}

interface ValidateReferralCodeInvokeResult {
  data: ValidateReferralCodeResponse | null;
  error: FunctionsError | null;
}
