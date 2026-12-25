import { createClient } from "@supabase/supabase-js";
import { functionRegionFetch } from "@/lib/function-region";
import { trackPasswordRecovery } from "@/lib/password-recovery";
import type { Database } from "@/types/database.types";
import { translateClient } from "@/i18n/client";
import { stripLocale } from "@/i18n/locales";

// Add type declaration for window.__ENV__
declare global {
  interface Window {
    __ENV__?: Record<string, string>;
  }
}

function captureImportReviewSecret(): void {
  if (typeof window === "undefined") return;
  const match = stripLocale(window.location.pathname).match(
    /^\/import-review\/([0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/i,
  );
  const secret = window.location.hash.slice(1);
  if (!match || !/^[A-Za-z0-9_-]{43}$/.test(secret)) return;
  try {
    window.sessionStorage.setItem(`moneko:import-review:${match[1]}`, secret);
    window.history.replaceState(null, "", window.location.pathname);
  } catch {
    // The route can still consume the fragment when browser storage is disabled.
  }
}

captureImportReviewSecret();

/**
 * The pages that sign-in, confirmation and reset links open; mails sent from
 * the Supabase dashboard open the home page. No other page takes a session from
 * its address: the link would put the visitor into the account of its maker.
 */
function isSignInReturnPage(): boolean {
  const path = stripLocale(window.location.pathname);
  return (
    path === "/" ||
    path.startsWith("/auth/") ||
    path.startsWith("/reset-password")
  );
}

// Get environment variables with fallbacks for different environments
const getEnvVariable = (key: string): string => {
  // For client-side in Vite
  if (typeof window !== "undefined") {
    // In browser environment
    if (typeof import.meta !== "undefined" && import.meta.env) {
      const value = import.meta.env[key];
      if (value && typeof value === "string" && !value.includes("${")) {
        return value;
      }
    }

    // Try window.__ENV__ if it exists (sometimes used for runtime injection)
    if (window.__ENV__ && window.__ENV__[key]) {
      return window.__ENV__[key];
    }
  } else {
    // Server-side environment
    if (typeof process !== "undefined" && process.env) {
      // Try both the original key and alternatives
      const value =
        process.env[key] ||
        (key === "VITE_SUPABASE_URL" ? process.env.SUPABASE_URL : "") ||
        (key === "VITE_SUPABASE_ANON_KEY" ? process.env.SUPABASE_ANON_KEY : "");

      if (value && typeof value === "string" && !value.includes("${")) {
        return value;
      }
    }
  }

  // No fallback: the project's address and public key come from the build
  // (VITE_SUPABASE_ANON_KEY holds the publishable key).
  return "";
};

// Get Supabase credentials
export const supabaseUrl = getEnvVariable("VITE_SUPABASE_URL");
const supabaseAnonKey = getEnvVariable("VITE_SUPABASE_ANON_KEY");

// Validate that we have the required environment variables
if (
  !supabaseUrl ||
  supabaseUrl.includes("${") ||
  !supabaseAnonKey ||
  supabaseAnonKey.includes("${")
) {
  console.error("Missing or invalid Supabase environment variables");
}

// Global singleton to prevent multiple GoTrueClient instances
let supabaseInstance: ReturnType<typeof createClient<Database>> | null = null;

// Create a safe version of createClient that validates inputs first and ensures singleton
const createSafeClient = () => {
  // Return existing instance if it exists
  if (supabaseInstance) {
    return supabaseInstance;
  }

  try {
    // Validate URL format before creating client
    if (
      !supabaseUrl ||
      !supabaseAnonKey ||
      supabaseUrl.includes("${") ||
      supabaseAnonKey.includes("${")
    ) {
      console.error(
        "Invalid Supabase credentials. Check environment variables.",
      );
      // Return a dummy client that won't crash but will log errors
      const dummyClient = {
        auth: {
          onAuthStateChange: () => ({
            data: null,
            error: new Error(translateClient("app.invalid_credentials")),
          }),
        },
        from: () => ({
          select: () =>
            Promise.resolve({
              data: null,
              error: new Error(translateClient("app.invalid_credentials")),
            }),
        }),
      } as any;
      supabaseInstance = dummyClient;
      return dummyClient;
    }

    // Only create the client if we have valid credentials
    supabaseInstance = createClient<Database>(supabaseUrl, supabaseAnonKey, {
      auth: {
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl:
          typeof window === "undefined" || isSignInReturnPage(),
        // Add storage key to prevent conflicts between multiple apps
        storageKey: "moneko-supabase-auth-token",
      },
      // Removed global Content-Type header to allow proper MIME types for file uploads
      global: {
        fetch: (input, init) => functionRegionFetch(fetch, input, init),
      },
    });
    if (typeof window !== "undefined") {
      trackPasswordRecovery(supabaseInstance.auth);
    }

    return supabaseInstance;
  } catch (error) {
    console.error("Error creating Supabase client:", error);
    // Return a dummy client that won't crash but will log errors
    const errorClient = {
      auth: { onAuthStateChange: () => ({ data: null, error }) },
      from: () => ({ select: () => Promise.resolve({ data: null, error }) }),
    } as any;
    supabaseInstance = errorClient;
    return errorClient;
  }
};

export const supabase = createSafeClient();
