import type { Session, SupabaseClient } from "@supabase/supabase-js";

const STORAGE_KEY = "moneko:password-recovery-session";

// Also kept in memory for browsers that block storage.
let recoverySessionId: string | null = null;

/** The ID of a sign-in. It stays the same when its access token is renewed. */
function sessionIdOf(session: Session | null): string | null {
  try {
    const payload = session!.access_token
      .split(".")[1]
      .replaceAll("-", "+")
      .replaceAll("_", "/");
    const { session_id: id } = JSON.parse(atob(payload));
    return typeof id === "string" && id ? id : null;
  } catch {
    return null;
  }
}

function rememberRecoverySession(id: string | null) {
  recoverySessionId = id;
  try {
    if (id) window.sessionStorage.setItem(STORAGE_KEY, id);
    else window.sessionStorage.removeItem(STORAGE_KEY);
  } catch {
    // Kept in memory only.
  }
}

/**
 * Remembers in this tab which session a password reset link opened. It must
 * run right after the client is created: the client announces the link once,
 * and the page it lands on can still have to load the reset page.
 */
export function trackPasswordRecovery(auth: SupabaseClient["auth"]) {
  auth.onAuthStateChange((event, session) => {
    if (event === "PASSWORD_RECOVERY") {
      rememberRecoverySession(sessionIdOf(session));
    }
  });
}

/** Whether a reset link opened this session. Being signed in is not enough. */
export function isPasswordRecoverySession(session: Session | null): boolean {
  let expected = recoverySessionId;
  try {
    expected ??= window.sessionStorage.getItem(STORAGE_KEY);
  } catch {
    // Kept in memory only.
  }
  return expected !== null && expected === sessionIdOf(session);
}

export function finishPasswordRecovery() {
  rememberRecoverySession(null);
}
