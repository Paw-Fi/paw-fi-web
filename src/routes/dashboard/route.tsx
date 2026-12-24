import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";

import { getT } from "@/i18n/store";
import { getCanonicalUrl } from "@/utils/canonical";
import { seo } from "@/utils/seo";

export const Route = createFileRoute("/dashboard")({
  ssr: false,
  component: lazyRouteComponent(
    () => import("@/components/dashboard/account-shell"),
    "AccountShell",
  ),
  head: ({ match }) => {
    const t = getT(match.context.locale, "account");
    const meta = seo({
      title: t("your_account_page_title"),
      description: t("your_account_page_description"),
      url: getCanonicalUrl("/dashboard"),
      image: "https://moneko.io/og-img.png",
    });

    return {
      meta: [...meta, { name: "robots", content: "noindex, nofollow" }],
    };
  },
});
