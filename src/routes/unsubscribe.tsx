import { useEffect, useMemo, useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { seo } from "@/utils/seo";
import { getCanonicalUrl } from "@/utils/canonical";
import { supabase } from "@/lib/supabase";
import { useT } from "@/i18n/react";
import { getT } from "@/i18n/store";

type UnsubscribeStatus =
  | "idle"
  | "missingEmail"
  | "working"
  | "success"
  | "error";

export const Route = createFileRoute("/unsubscribe")({
  validateSearch: (search: Record<string, unknown>) => ({
    email: typeof search.email === "string" ? search.email.trim() : "",
    // The yearly email: a random token instead of the address.
    token: typeof search.token === "string" ? search.token.trim() : "",
  }),
  component: Unsubscribe,
  head: ({ match }) => {
  const t = getT(match.context.locale, "unsubscribe");
    const pageUrl = getCanonicalUrl("/unsubscribe");
    const title = t("unsubscribe_moneko");
    const description = t("you_have_successfully_unsubscribed_from_monekos");
    const keywords = t("unsubscribe_newsletter_moneko");
    const imageUrl = "https://moneko.io/og-img.png"; // Generic OG image

    return {
      meta: seo({
        title,
        description,
        keywords,
        image: imageUrl,
        url: pageUrl,
      }),
      links: [
        {
          rel: "canonical",
          href: pageUrl,
        },
      ],
    };
  },
});

function Unsubscribe() {
  const t = useT("unsubscribe");
  const { email, token } = Route.useSearch();
  const [status, setStatus] = useState<UnsubscribeStatus>("idle");
  const [errorMessage, setErrorMessage] = useState<string>("");

  const normalizedEmail = useMemo(() => {
    if (!email || typeof email !== "string") return "";
    return email.toLowerCase().trim();
  }, [email]);

  useEffect(() => {
    const run = async () => {
      if (token) {
        setStatus("working");
        const { error } = await supabase.functions.invoke(
          `year-review-unsubscribe?token=${encodeURIComponent(token)}`,
          { method: "POST" },
        );
        setStatus(error ? "error" : "success");
        return;
      }

      if (!normalizedEmail) {
        setStatus("missingEmail");
        return;
      }

      setStatus("working");
      setErrorMessage("");

      // The server never says whether an address exists (no account lookup by email).
      const { error } = await supabase.rpc("unsubscribe_newsletter_v1", {
        p_email: normalizedEmail,
      });

      if (error) {
        setErrorMessage(error.message ?? t("unknown_error"));
        setStatus("error");
        return;
      }

      setStatus("success");
    };

    void run();
  }, [normalizedEmail, token]);

  const titleByStatus: Record<Exclude<UnsubscribeStatus, "idle">, string> = {
    missingEmail: t("missing_email"),
    working: t("unsubscribing"),
    success: t("you_have_been_unsubscribed"),
    error: t("something_went_wrong"),
  };

  const descriptionByStatus: Record<Exclude<UnsubscribeStatus, "idle">, string> = {
    missingEmail: t("please_use_the_unsubscribe_link_from_your"),
    working: t("we_are_processing_your_request"),
    success: t("we_have_marked_your_email_as_opted"),
    error: errorMessage || t("unexpected_error_while_processing_your_request"),
  };

  const renderContent = () => {
    const current = status === "idle" ? "working" : status; // treat idle as working during first render
    const title = titleByStatus[current as Exclude<UnsubscribeStatus, "idle">];
    const description = descriptionByStatus[current as Exclude<UnsubscribeStatus, "idle">];

    return (
      <div className="max-w-xl w-full rounded-2xl border border-neutral-200 bg-white px-8 py-10 shadow-lg">
        <div className="flex items-center gap-3">
          <div className="h-10 w-10 rounded-full bg-purple-100 text-purple-700 flex items-center justify-center text-lg font-semibold">
            {current === "success" ? "✓" : current === "error" ? "!" : "i"}
          </div>
          <div>
            <h1 className="text-2xl font-semibold text-neutral-900">{title}</h1>
            <p className="mt-2 text-sm text-neutral-600">{description}</p>
            {normalizedEmail && (
              <p className="mt-1 text-xs text-neutral-500">{t.rich("email", [], { normalizedEmail })}</p>
            )}
          </div>
        </div>
      </div>
    );
  };

  return (
    <div className="min-h-screen w-screen bg-neutral-50 flex items-center justify-center px-4">
      {renderContent()}
    </div>
  );
}