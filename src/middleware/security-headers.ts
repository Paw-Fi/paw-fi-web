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

/**
 * Cache headers middleware for static assets
 */
export function cacheHeadersMiddleware(request: Request): Response | null {
  const url = new URL(request.url);
  const pathname = url.pathname;

  // Define cache strategies for different asset types
  const cacheStrategies = {
    // Long-term cache for versioned assets
    longTerm: {
      pattern: /\.(js|css|woff2?|png|jpg|jpeg|webp|svg|ico)$/,
      maxAge: 31536000, // 1 year
      immutable: true,
    },
    // Medium-term cache for images
    mediumTerm: {
      pattern: /\.(png|jpg|jpeg|webp|svg|ico)$/,
      maxAge: 86400, // 1 day
      immutable: false,
    },
    // Short-term cache for HTML
    shortTerm: {
      pattern: /\.(html?)$/,
      maxAge: 3600, // 1 hour
      immutable: false,
    },
  };

  for (const [strategy, config] of Object.entries(cacheStrategies)) {
    if (config.pattern.test(pathname)) {
      const headers = new Headers();

      const cacheDirectives = [`max-age=${config.maxAge}`, "public"];

      if (config.immutable) {
        cacheDirectives.push("immutable");
      }

      headers.set("Cache-Control", cacheDirectives.join(", "));
      headers.set("ETag", generateETag(pathname));

      return new Response(null, {
        status: 200,
        headers,
      });
    }
  }

  return null;
}

function generateETag(pathname: string): string {
  // Simple ETag generation based on pathname and timestamp
  const hash = pathname.split("").reduce((a, b) => {
    a = (a << 5) - a + b.charCodeAt(0);
    return a & a;
  }, 0);

  return `"${Math.abs(hash).toString(36)}"`;
}
