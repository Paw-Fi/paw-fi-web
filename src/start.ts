import { createMiddleware, createStart } from "@tanstack/react-start";

import { resolveLocaleRedirect } from "@/i18n/request";
import { publishedLocales } from "@/i18n/store";

const localeRedirect = createMiddleware().server(({ next, request }) => {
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
  requestMiddleware: [localeRedirect],
}));
