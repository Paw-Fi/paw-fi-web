import { useEffect } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { trackAttributionPageView } from "@/lib/download-attribution";
import { useT } from "@/i18n/react";

const ATTRIBUTION_TIMEOUT_MS = 800;

export const Route = createFileRoute("/compare-with-chatgpt")({
  validateSearch: (search: Record<string, unknown>) => {
    return {
      source: (search.source as string) || "compare-with-chatgpt",
      topic: (search.topic as string) || undefined,
      prompt: (search.prompt as string) || undefined,
    };
  },
  component: CompareWithChatGptPage,
});

function CompareWithChatGptPage() {
  const { topic, prompt } = Route.useSearch();
  // The visitor sends this to ChatGPT as their own question, in their language.
  const t = useT("compare-with-chatgpt");

  useEffect(() => {
    let cancelled = false;
    window.opener = null;

    let selectedPrompt = t("prompt_overview");
    if (prompt) {
      selectedPrompt = prompt;
    } else if (
      topic === "pricing" ||
      topic === "lifetime" ||
      topic === "lifetime-deal"
    ) {
      selectedPrompt = t("prompt_pricing");
    }

    const chatGptUrl = `https://chatgpt.com/?q=${encodeURIComponent(selectedPrompt)}`;

    const attributionTimeout = new Promise<void>((resolve) => {
      window.setTimeout(resolve, ATTRIBUTION_TIMEOUT_MS);
    });

    void Promise.race([
      trackAttributionPageView({ immediate: true }),
      attributionTimeout,
    ]).finally(() => {
      if (cancelled) return;

      window.location.replace(chatGptUrl);
    });

    return () => {
      cancelled = true;
    };
  }, [topic, prompt, t]);

  return null;
}
