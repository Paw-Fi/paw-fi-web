import { useDeferredValue, useState } from "react";
import { createFileRoute, Link } from "@tanstack/react-router";
import { AnimatePresence, motion } from "framer-motion";
import { ChevronRight, Search } from "lucide-react";

import { getCategoryIcon } from "@/components/help/category-icon";
import { Button } from "@/components/ui/button";
import { Entrance, type EntranceProps } from "@/components/ui/entrance";
import { Input } from "@/components/ui/input";
import {
  helpArticleSummaries,
  helpCategories,
  listedHelpArticles,
  totalHelpArticles,
  type HelpArticle,
  type HelpArticleSummary,
} from "@/data/help-articles";
import { useLocalized, useT } from "@/i18n/react";
import { getT } from "@/i18n/store";
import { getCanonicalUrl } from "@/utils/canonical";
import { seo } from "@/utils/seo";

export const Route = createFileRoute("/help/")({
  component: HelpIndexPage,
  head: ({ match }) => {
    const t = getT(match.context.locale, "help");

    const title = t("moneko_help_center_guides_for_budgeting_expenses");
    const description = t("learn_how_to_use_moneko_with_step");
    const pageUrl = getCanonicalUrl("/help");

    return {
      meta: seo({
        title,
        description,
        keywords: t("moneko_help_center_budgeting_app_help_expense"),
        url: pageUrl,
      }),
      links: [{ rel: "canonical", href: pageUrl }],
    };
  },
});

/** The cards of the page appear one after another. */
function HelpEntrance({
  position,
  ...props
}: { position: number } & EntranceProps) {
  return (
    <Entrance
      y={10}
      duration={0.5}
      delay={position * 0.1}
      ease="cubic-bezier(0.22, 1, 0.36, 1)"
      {...props}
    />
  );
}

function HelpIndexPage() {
  const t = useT("help");
  const [searchQuery, setSearchQuery] = useState("");
  const deferredSearchQuery = useDeferredValue(
    searchQuery.trim().toLowerCase(),
  );
  const hasSearchQuery = deferredSearchQuery.length > 0;
  const categories = useLocalized(helpCategories);
  const summaries = useLocalized(helpArticleSummaries);
  // Article bodies are only fetched once the visitor searches them.
  const searchable = useLocalized<HelpArticleSummary[] | HelpArticle[]>(
    hasSearchQuery ? listedHelpArticles : helpArticleSummaries,
  );
  const featuredArticles = summaries
    .filter((article) => article.featured)
    .slice(0, 6);
  const visibleArticles = hasSearchQuery
    ? filterHelpArticles(searchable as HelpArticle[], deferredSearchQuery)
    : summaries;
  const getHelpArticlesByCategory = (categoryId: string) =>
    summaries.filter((article) => article.categoryId === categoryId);

  return (
    <div className="space-y-16">
      {/* Hero & Search */}
      <section className="text-left">
        <Entrance
          as="h1"
          y={10}
          duration={0.5}
          className="font-hepta-slab text-foreground text-4xl font-bold tracking-tight sm:text-5xl"
        >
          {t("how_can_we_help")}
        </Entrance>

        <Entrance
          y={10}
          duration={0.5}
          delay={0.2}
          className="mt-8 w-full max-w-2xl"
        >
          <div className="relative flex items-center">
            <Search className="text-muted-foreground absolute left-5 h-5 w-5" />
            <Input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder={t("search_articles_guides_and_workflows")}
              className="border-border bg-card focus:ring-primary/10 h-14 w-full rounded-2xl pr-6 pl-14 text-base shadow-sm transition-all focus:ring-4 focus:outline-none"
            />
          </div>
        </Entrance>
      </section>

      <AnimatePresence mode="wait">
        {hasSearchQuery ? (
          <motion.div
            key="search-results"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
          >
            <SearchResults articles={visibleArticles} query={searchQuery} />
          </motion.div>
        ) : (
          <Entrance key="main-content" className="space-y-16">
            {/* Category Grid */}
            <section aria-labelledby="categories-heading">
              <h2
                id="categories-heading"
                className="text-foreground mb-8 text-xl font-bold tracking-tight sm:text-2xl"
              >
                {t("browse_by_topic")}
              </h2>

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
                {categories.map((category, index) => (
                  <HelpEntrance
                    key={category.id}
                    position={index}
                    className="group border-border bg-card hover:border-primary/30 relative overflow-hidden rounded-2xl border p-5 transition-all hover:shadow-sm"
                  >
                    <div className="flex items-start gap-4">
                      <div className="bg-primary/5 text-primary flex h-10 w-10 flex-shrink-0 items-center justify-center rounded-xl">
                        {getCategoryIcon(category.iconName, "h-5 w-5")}
                      </div>
                      <div className="flex-1">
                        <h3 className="text-base font-bold tracking-tight">
                          {category.title}
                        </h3>
                        <p className="text-muted-foreground mt-1 line-clamp-2 text-xs leading-relaxed">
                          {category.description}
                        </p>
                        <div className="mt-4">
                          {(() => {
                            const articles = getHelpArticlesByCategory(
                              category.id,
                            );
                            if (articles.length === 0) return null;
                            return (
                              <Link
                                to="/help/$helpId"
                                params={{ helpId: articles[0].slug }}
                                className="text-primary inline-flex items-center text-xs font-semibold hover:underline"
                              >
                                {t("view_guides")}
                                <ChevronRight className="ml-1 h-3 w-3 transition-transform group-hover:translate-x-0.5" />
                              </Link>
                            );
                          })()}
                        </div>
                      </div>
                    </div>
                  </HelpEntrance>
                ))}
              </div>
            </section>

            {/* Featured Articles Section */}
            <section aria-labelledby="featured-heading">
              <div className="mb-8 flex items-end justify-between gap-4">
                <h2
                  id="featured-heading"
                  className="text-foreground text-xl font-bold tracking-tight sm:text-2xl"
                >
                  {t("featured_guides")}
                </h2>
                <Link
                  to="/help"
                  className="text-primary hidden text-xs font-semibold hover:underline sm:block"
                >
                  {t.rich("view_all", [], { totalHelpArticles })}
                </Link>
              </div>

              <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
                {featuredArticles.map((article, index) => (
                  <HelpEntrance
                    key={article.id}
                    position={categories.length + index}
                  >
                    <HelpArticleCard article={article} />
                  </HelpEntrance>
                ))}
              </div>
            </section>

            <section aria-labelledby="all-guides-heading">
              <div className="mb-8 flex items-end justify-between gap-4">
                <div>
                  <h2
                    id="all-guides-heading"
                    className="text-foreground text-xl font-bold tracking-tight sm:text-2xl"
                  >
                    {t("all_guides")}
                  </h2>
                  <p className="text-muted-foreground mt-2 text-sm">
                    {t.rich("browse_all_moneko_help_center_articles", [], {
                      totalHelpArticles,
                    })}
                  </p>
                </div>
              </div>

              <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
                {summaries.map((article, index) => (
                  <HelpEntrance
                    key={article.id}
                    position={
                      categories.length + featuredArticles.length + index
                    }
                  >
                    <HelpArticleCard article={article} />
                  </HelpEntrance>
                ))}
              </div>
            </section>

            {/* Support Footer Area */}
            <section className="border-border bg-card/50 rounded-3xl border p-8 text-center backdrop-blur-sm sm:p-12">
              <HelpEntrance
                position={
                  categories.length + featuredArticles.length + summaries.length
                }
                className="mx-auto max-w-xl"
              >
                <h2 className="text-xl font-bold tracking-tight sm:text-2xl">
                  {t("still_need_a_hand")}
                </h2>
                <p className="text-muted-foreground mt-3 text-sm leading-relaxed">
                  {t("our_support_team_is_ready_to_help")}
                </p>
                <div className="mt-8 flex justify-center">
                  <Button
                    asChild
                    variant="outline"
                    className="border-border hover:bg-primary/5 hover:text-primary h-11 rounded-xl px-8 font-semibold transition-all"
                  >
                    <a href="mailto:hello@moneko.io">{t("contact_support")}</a>
                  </Button>
                </div>
              </HelpEntrance>
            </section>
          </Entrance>
        )}
      </AnimatePresence>
    </div>
  );
}

function HelpArticleCard({ article }: { article: HelpArticleSummary }) {
  const t = useT("help");
  const category = useLocalized(helpCategories).find(
    (c) => c.id === article.categoryId,
  );

  return (
    <Link
      to="/help/$helpId"
      params={{ helpId: article.slug }}
      className="group border-border bg-card hover:border-primary/50 focus:ring-primary/20 relative flex h-full flex-col overflow-hidden rounded-2xl border p-5 transition-all hover:shadow-sm focus:ring-2 focus:outline-none"
    >
      <div className="mb-3">
        {category && (
          <span className="text-muted-foreground text-[10px] font-bold tracking-wider uppercase">
            {category.title}
          </span>
        )}
      </div>

      <h3 className="group-hover:text-primary mb-2 text-base leading-tight font-bold transition-colors">
        {article.title}
      </h3>

      <p className="text-muted-foreground line-clamp-2 text-xs leading-relaxed">
        {article.description}
      </p>

      <div className="text-primary mt-4 flex items-center pt-2 text-[10px] font-bold tracking-wider uppercase">
        <span>{t("read_guide")}</span>
        <ChevronRight className="ml-1 h-3 w-3 transition-transform group-hover:translate-x-0.5" />
      </div>
    </Link>
  );
}

function SearchResults({
  articles,
  query,
}: {
  articles: HelpArticleSummary[];
  query: string;
}) {
  const t = useT("help");
  return (
    <div className="space-y-12">
      <div className="flex flex-col items-start text-left">
        <h2 className="text-xl font-bold tracking-tight sm:text-2xl">
          {t.rich("results_for", [<span className="text-primary" />], {
            count: articles.length,
            query,
          })}
        </h2>
      </div>

      {articles.length > 0 ? (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {articles.map((article) => (
            <motion.div
              key={article.id}
              initial={{ opacity: 0, scale: 0.98 }}
              animate={{ opacity: 1, scale: 1 }}
              transition={{ duration: 0.3 }}
            >
              <HelpArticleCard article={article} />
            </motion.div>
          ))}
        </div>
      ) : (
        <div className="border-border mx-auto w-full rounded-2xl border border-dashed py-16 text-center">
          <div className="bg-muted mx-auto mb-6 flex h-16 w-16 items-center justify-center rounded-full">
            <Search className="text-muted-foreground h-6 w-6" />
          </div>
          <h3 className="text-lg font-bold">{t("no_results_found")}</h3>
          <p className="text-muted-foreground mt-2 px-6 text-sm">
            {t("try_searching_for_general_terms_like_budget")}
          </p>
        </div>
      )}
    </div>
  );
}

function filterHelpArticles(
  articles: HelpArticle[],
  query: string,
): HelpArticle[] {
  return articles.filter((article) => {
    const searchableText = [
      article.title,
      article.description,
      article.number,
      ...article.keywords,
      ...(article.faqItems?.flatMap((item) => [item.question, item.answer]) ??
        []),
      ...(article.howToSteps?.flatMap((step) => [step.name, step.text]) ?? []),
      article.content,
    ]
      .join(" ")
      .toLowerCase();

    return searchableText.includes(query);
  });
}
