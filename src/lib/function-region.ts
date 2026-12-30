/**
 * Runs the app's Edge Functions close to the database. A function asks the
 * database many times but answers this device once, so it belongs there and not
 * near the user. The database itself is in us-east-2, which Supabase doesn't
 * offer to calls that name a region (supabase.com/regions); us-east-1 is the
 * nearest one it does. Mirrors Desktop's `function-region.ts`.
 *
 * Supabase doesn't move a call that names its region when that region fails.
 * So after a sign of trouble calls name none for a while, and Supabase chooses
 * the region. A failed call is not sent again here: the page or the visitor
 * tries again as before.
 */
const PAUSE_MS = 10 * 60_000;
/** A region that takes a call but never answers shows no error. */
const ANSWER_LIMIT_MS = 30_000;

let pausedUntil = 0;

export function resetFunctionRegionForTests() {
  pausedUntil = 0;
}

const pause = () => {
  pausedUntil = Date.now() + PAUSE_MS;
};

export async function functionRegionFetch(
  send: typeof fetch,
  input: RequestInfo | URL,
  init?: RequestInit,
) {
  if (input instanceof Request || Date.now() < pausedUntil)
    return send(input, init);
  const url = new URL(input);
  if (!url.pathname.startsWith("/functions/v1/")) return send(input, init);
  // In the address, not in a header: a browser asks each function first
  // whether it may send an unusual header.
  url.searchParams.set("forceFunctionRegion", "us-east-1");
  const unanswered = setTimeout(pause, ANSWER_LIMIT_MS);
  try {
    const response = await send(url.href, init);
    if (response.status >= 502 && response.status <= 504) pause();
    return response;
  } catch (error) {
    // A browser reports Supabase's own error answer as a failed connection.
    if (!init?.signal?.aborted && globalThis.navigator?.onLine !== false)
      pause();
    throw error;
  } finally {
    clearTimeout(unanswered);
  }
}
