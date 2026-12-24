import { createFileRoute } from "@tanstack/react-router";
import type {} from "@tanstack/react-start";
import { getLocaleInfo } from "@/i18n/locales";
import { preferredLocale } from "@/i18n/request";
import { getT, loadNamespaces, publishedLocales } from "@/i18n/store";
import { supabaseUrl } from "@/lib/supabase";
import {
  SENDER_VERIFICATION_COPY,
  senderVerificationPage,
} from "@/server/sender-verification-page";

export const Route = createFileRoute("/verify-email-sender")({
  server: {
    handlers: {
      // No language URL here: the email link stays stable.
      GET: async ({ request }) => {
        const locale = preferredLocale(
          request,
          publishedLocales(["sender-verification"]),
        );
        await loadNamespaces(locale, ["sender-verification"]);
        const t = getT(locale, "sender-verification");
        const { htmlLang, dir } = getLocaleInfo(locale);
        return senderVerificationPage(supabaseUrl, {
          lang: htmlLang,
          dir,
          copy: Object.fromEntries(
            Object.keys(SENDER_VERIFICATION_COPY).map((key) => [key, t(key)]),
          ) as typeof SENDER_VERIFICATION_COPY,
        });
      },
    },
  },
});
