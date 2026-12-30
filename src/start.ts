import { createMiddleware, createStart } from "@tanstack/react-start";

import { resolveLocaleRedirect } from "@/i18n/request";
import { publishedLocales } from "@/i18n/store";

/**
 * The server sends the files of this version before it gets here, so this one
 * belongs to another version. Nobody may remember the answer: while a new
 * version goes live, the file can exist a moment later.
 */
const missingBuildFile = createMiddleware().server(({ next, request }) =>
  new URL(request.url).pathname.startsWith("/assets/")
    ? new Response("Not found", {
        status: 404,
        headers: { "cache-control": "no-store", "content-type": "text/plain" },
      })
    : next(),
);

const pageRedirects = createMiddleware().server(({ next, request }) => {
  // Give the dashboard alias a stable destination. The target still negotiates language.
  if (request.method === "GET" || request.method === "HEAD") {
    const url = new URL(request.url);
    if (url.pathname === "/dashboard/" && !url.search) {
      return new Response(null, {
        status: 308,
        headers: {
          location: "/dashboard",
          "cache-control": "private, no-store",
        },
      });
    }
  }

  const location = resolveLocaleRedirect(request, publishedLocales());
  if (location) {
    return new Response(null, {
      status: 302,
      headers: {
        location,
        vary: "Accept-Language, Cookie",
        "cache-control": "private, no-store",
      },
    });
  }

  return next();
});

export const startInstance = createStart(() => ({
  requestMiddleware: [missingBuildFile, pageRedirects],
}));
