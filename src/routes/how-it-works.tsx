import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";
import { getCanonicalUrl } from "@/utils/canonical";
import { seo } from "@/utils/seo";
import { localizeSync } from "@/i18n/store";

const META_TITLE_MESSAGES = "t:how-it-works.how_moneko_works_ai_budgeting_from_chat";
const META_DESCRIPTION_MESSAGES =
  "t:how-it-works.see_how_moneko_turns_whatsapp_messages_receipts";
const META_KEYWORDS_MESSAGES =
  "t:how-it-works.how_moneko_works_ai_budgeting_workflow_whatsapp";

export const Route = createFileRoute("/how-it-works")({
  component: lazyRouteComponent(
    () => import("@/components/performance/how-it-works-route-component"),
    "HowItWorksRouteComponent",
  ),
  head: ({ match }) => {
  const META_TITLE = localizeSync(match.context.locale, META_TITLE_MESSAGES);
  const META_DESCRIPTION = localizeSync(match.context.locale, META_DESCRIPTION_MESSAGES);
  const META_KEYWORDS = localizeSync(match.context.locale, META_KEYWORDS_MESSAGES);
    const pageUrl = getCanonicalUrl("/how-it-works");
    return {
      meta: seo({
        title: META_TITLE,
        description: META_DESCRIPTION,
        keywords: META_KEYWORDS,
        url: pageUrl,
      }),
      links: [{ rel: "canonical", href: pageUrl }],
    };
  },
});
