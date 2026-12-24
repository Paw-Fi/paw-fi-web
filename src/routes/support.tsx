import { createFileRoute } from "@tanstack/react-router";
import { HomeHeader } from "@/components/index/header";
import { Footer } from "@/components/homepage/footer";
import AmbientHalo from "@/components/ui/ambient-halo";
import { seo } from "@/utils/seo";
import { getCanonicalUrl } from "@/utils/canonical";
import { Mail } from "lucide-react";
import { useT } from "@/i18n/react";
import { getT } from "@/i18n/store";

export const Route = createFileRoute("/support")({
  component: SupportPage,
  head: ({ match }) => {
  const t = getT(match.context.locale, "support");
    const pageUrl = getCanonicalUrl("/support");
    return {
      meta: seo({
        title: t("support_moneko"),
        description: t("need_help_contact_the_moneko_team_for"),
        url: pageUrl,
      }),
      links: [{ rel: "canonical", href: pageUrl }],
    };
  },
});

function SupportPage() {
  const t = useT("support");
  return (
    <div className="relative flex pt-24 min-h-screen flex-col bg-background font-sans selection:bg-primary/20">
      <AmbientHalo />
      <HomeHeader />

      <main className="z-10 flex flex-1 flex-col items-center justify-center p-6 text-center">
        <div className="mx-auto max-w-2xl space-y-8">
          <div className="space-y-4">
            <h1 className="text-4xl font-bold tracking-tight text-slate-900 dark:text-white md:text-5xl">
              {t("how_can_we_help")}
            </h1>
            <p className="mx-auto max-w-lg text-lg text-slate-600 dark:text-slate-300">
              {t("were_here_to_answer_your_questions_and")}
            </p>
          </div>

          <a
            href="mailto:hello@moneko.io"
            className="inline-flex items-center gap-2 rounded-full bg-primary px-8 py-4 text-lg font-semibold text-white shadow-lg shadow-primary/25 transition-all hover:scale-105 hover:shadow-xl hover:shadow-primary/40 focus:outline-none focus:ring-2 focus:ring-primary focus:ring-offset-2 dark:focus:ring-offset-slate-900"
          >
            <Mail className="h-5 w-5" />
            {t("contact_support")}
          </a>

          <p className="text-sm text-slate-500 dark:text-slate-400">
            {t.rich("or_email_us_directly_at_hello_moneko", [<a 
              href="mailto:hello@moneko.io"
              className="font-medium text-slate-900 hover:text-primary dark:text-slate-200 dark:hover:text-primary transition-colors" />])}
          </p>
        </div>
      </main>

      <Footer />
    </div>
  );
}