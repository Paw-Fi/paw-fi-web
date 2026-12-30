/**
 * Sent with every page and file of the website (the route rule in
 * vite.config.ts). They replace a header of the same name that a page sets
 * itself, so only headers belong here that are right for every page:
 * - browsers use HTTPS from the first request on, for this host;
 * - a file is only used as the type it is sent as;
 * - no other site can show Moneko's pages inside its own.
 * A content security policy is not among them: one that misses an address
 * Stripe, the sign-in or the analytics needs would break them.
 */
export const securityHeaders = {
  "Strict-Transport-Security": "max-age=31536000",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "SAMEORIGIN",
};
