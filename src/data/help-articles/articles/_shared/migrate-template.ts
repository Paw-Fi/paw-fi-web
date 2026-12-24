import { msg } from "../../../../i18n/format";
import type { HelpArticle } from "../../types";

/**
 * Shared template for per-app migration SEO articles.
 * The content is identical across all articles — only the title, slug,
 * description, and keywords change so each app gets its own indexable URL.
 */

const sharedFaqItems = [
  {
    question: "t:help/migration.0.question",
    answer:
      "t:help/migration.0.answer",
  },
  {
    question: "t:help/migration.1.question",
    answer:
      "t:help/migration.1.answer",
  },
  {
    question: "t:help/migration.2.question",
    answer:
      "t:help/migration.2.answer",
  },
  {
    question: "t:help/migration.3.question",
    answer:
      "t:help/migration.3.answer",
  },
  {
    question: "t:help/migration.4.question",
    answer:
      "t:help/migration.4.answer",
  },
];

const sharedHowToSteps = [
  {
    name: "t:help/migration.0.name",
    text: "t:help/migration.0.text",
  },
  {
    name: "t:help/migration.1.name",
    text: "t:help/migration.1.text",
  },
  {
    name: "t:help/migration.2.name",
    text: "t:help/migration.2.text",
  },
];

const sharedContent = "t:help/migration.sharedContent";

export interface MigrationArticleConfig {
  id: string;
  number: string;
  slug: string;
  appName: string;
  keywords: string[];
}

export function createMigrationArticle(
  config: MigrationArticleConfig,
): HelpArticle {
  const title = msg("help.migration_title", { appName: config.appName });
  return {
    id: config.id,
    number: config.number,
    slug: config.slug,
    title,
    seoTitle: title,
    description: msg("help.migration_description", { appName: config.appName }),
    categoryId: "getting-started",
    readTime: 5,
    keywords: config.keywords,
    faqItems: sharedFaqItems,
    howToSteps: sharedHowToSteps,
    content: sharedContent,
  };
}
