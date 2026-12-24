export type {
  HelpArticle,
  HelpArticleFaqItem,
  HelpArticleHowToStep,
  HelpCategory,
} from "./help-articles/types";
export { helpArticles } from "./help-articles/articles";
export { helpCategories } from "./help-articles/categories";

import { helpArticles } from "./help-articles/articles";
import { helpCategories } from "./help-articles/categories";
import type { HelpArticle } from "./help-articles/types";

const directLinkOnlyHelpArticleIds = new Set([
  "ai-capture-accuracy",
  "common-discrepancies",
  "exporting-data-without-lock-in",
  "financial-month-date-timezone",
  "importing-history-safely",
  "notifications-reminders",
  "offline-sync-devices",
  "reports-health-explain-number",
  "settlements",
  "transfers-refunds-cash",
  "migrate-from-ynab-to-moneko",
  "migrate-from-monarch-to-moneko",
  "migrate-from-copilot-to-moneko",
  "migrate-from-pocketguard-to-moneko",
  "migrate-from-splitwise-to-moneko",
  "migrate-from-everydollar-to-moneko",
  "migrate-from-cashew-to-moneko",
  "migrate-from-mint-to-moneko",
  "migrate-from-goodbudget-to-moneko",
  "migrate-from-spendee-to-moneko",
]);

export const listedHelpArticles = helpArticles.filter(
  (article) => !directLinkOnlyHelpArticleIds.has(article.id),
);

export const totalHelpArticles = listedHelpArticles.length;

/** What listings need; article bodies are translated only where they are shown. */
export type HelpArticleSummary = Omit<
  HelpArticle,
  "content" | "faqItems" | "howToSteps"
>;

export function summarizeHelpArticle({
  content,
  faqItems,
  howToSteps,
  ...summary
}: HelpArticle): HelpArticleSummary {
  return summary;
}

export const helpArticleSummaries =
  listedHelpArticles.map(summarizeHelpArticle);

export function findHelpArticleBySlug(slug: string) {
  return helpArticles.find((article) => article.slug === slug);
}

export function getHelpCategory(categoryId: string) {
  return helpCategories.find((category) => category.id === categoryId);
}

export function getHelpArticlesByCategory(categoryId: string) {
  return listedHelpArticles.filter(
    (article) => article.categoryId === categoryId,
  );
}

export function getFeaturedHelpArticles() {
  return listedHelpArticles.filter((article) => article.featured);
}

export function getRelatedHelpArticles(article: HelpArticle, limit = 4) {
  return helpArticles
    .filter(
      (candidate) =>
        candidate.categoryId === article.categoryId &&
        candidate.id !== article.id,
    )
    .slice(0, limit);
}
