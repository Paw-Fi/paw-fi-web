import { useEffect } from "react";
import { toast } from "react-toastify";
import { translateClient } from "@/i18n/client";
import { supabase } from "@/lib/supabase";
import { useCookie } from "@/utils/use-cookie";

const GUEST_PROFILES_COOKIE = "moneko-guest-profiles";

/**
 * Attaches the financial profiles filled in while signed out (the public money
 * quiz stores their ids in a cookie) to the account that just signed in.
 */
export function useClaimGuestProfiles(userId: string | undefined) {
  const { getCookie } = useCookie();

  useEffect(() => {
    if (!userId) return;

    const claim = async () => {
      const stored = getCookie(GUEST_PROFILES_COOKIE);
      const profileIds: string[] = stored ? JSON.parse(stored) : [];
      if (profileIds.length === 0) return;

      let claimed = 0;
      for (const profileId of profileIds) {
        const { error } = await supabase
          .from("financial_health_profiles")
          .update({ user_id: userId })
          .eq("id", profileId)
          .is("user_id", null)
          .select("id")
          .single();

        if (error) {
          console.error(`Failed to claim guest profile ${profileId}:`, error);
        } else {
          claimed++;
        }
      }

      document.cookie = `${GUEST_PROFILES_COOKIE}=; expires=Thu, 01 Jan 1970 00:00:00 UTC; path=/;`;

      if (claimed > 0) {
        toast.success(
          translateClient("account.financial_profiles_moved", {
            count: claimed,
          }),
        );
      }
    };

    claim().catch((error) =>
      console.error("Failed to claim guest profiles:", error),
    );
    // getCookie is recreated on every render; the account is what matters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userId]);
}
