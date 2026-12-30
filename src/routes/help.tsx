"use client";

import {
  createFileRoute,
  Link,
  Outlet,
  useRouterState,
} from "@tanstack/react-router";
import { getCategoryIcon } from "@/components/help/category-icon";
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from "@/components/ui/accordion";
import { Entrance } from "@/components/ui/entrance";
import { StructuredData } from "@/components/seo/structured-data";
import { helpArticleSummaries, helpCategories } from "@/data/help-articles";
import { cn } from "@/lib/utils";
import { getCanonicalUrl } from "@/utils/canonical";
import { HomeHeader } from "@/components/index/header";
import { useLocalized, useT } from "@/i18n/react";

export const Route = createFileRoute("/help")({
  component: HelpCenterPage,
});

function HelpCenterPage() {
  const t = useT("help");
  const pathname = useRouterState({
    select: (state) => state.location.pathname,
  });
  const categories = useLocalized(helpCategories);
  const summaries = useLocalized(helpArticleSummaries);
  const getHelpArticlesByCategory = (categoryId: string) =>
    summaries.filter((article) => article.categoryId === categoryId);

  const isIndex = useRouterState({
    select: (state) => state.matches.at(-1)?.routeId === "/help/",
  });

  return (
    <div className="bg-moneko-background font-poppins selection:bg-primary/20 min-h-screen">
      <HomeHeader />
      <div className="pt-16 md:pt-20">
        <StructuredData
          type="breadcrumb"
          data={[{ name: t("help_center"), url: getCanonicalUrl("/help") }]}
        />

        <div className="mx-auto flex max-w-[1440px] px-4 sm:px-6 lg:px-8">
          {/* Sidebar */}
          <aside className="hidden w-72 flex-shrink-0 pb-12 lg:block">
            <div className="sticky top-24 max-h-[calc(100vh-8rem)] overflow-y-auto">
              <h2 className="text-muted-foreground mb-6 text-sm font-bold tracking-wider uppercase">
                {t("guides_resources")}
              </h2>
              <Accordion type="multiple" className="w-full border-none">
                {categories.map((category) => (
                  <AccordionItem
                    key={category.id}
                    value={category.id}
                    className="border-none"
                  >
                    <AccordionTrigger className="hover:text-primary [&[data-state=open]]:text-primary py-2 text-sm font-semibold transition-colors hover:no-underline">
                      <div className="flex items-center gap-3">
                        <span className="opacity-70">
                          {getCategoryIcon(category.iconName, "h-4 w-4")}
                        </span>
                        {category.title}
                      </div>
                    </AccordionTrigger>
                    <AccordionContent className="pb-2 pl-7">
                      <ul className="space-y-1">
                        {getHelpArticlesByCategory(category.id).map(
                          (article) => (
                            <li key={article.id}>
                              <Link
                                to="/help/$helpId"
                                params={{ helpId: article.slug }}
                                className={cn(
                                  "hover:bg-card hover:text-primary block rounded-lg px-3 py-2 text-xs font-medium transition-colors",
                                  pathname.includes(article.slug)
                                    ? "bg-card text-primary"
                                    : "text-muted-foreground",
                                )}
                              >
                                {article.title}
                              </Link>
                            </li>
                          ),
                        )}
                      </ul>
                    </AccordionContent>
                  </AccordionItem>
                ))}
              </Accordion>
            </div>
          </aside>

          {/* Content Area */}
          <main className="min-w-0 flex-1 pt-3 pb-12 lg:pl-12">
            {isIndex ? (
              <Outlet />
            ) : (
              <Entrance x={10} duration={0.3}>
                <Outlet />
              </Entrance>
            )}
          </main>
        </div>
      </div>
    </div>
  );
}
