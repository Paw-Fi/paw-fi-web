import type { HelpArticle } from "../../types";
import { createMigrationArticle } from "../_shared/migrate-template";

export const migrateFromYnabArticle: HelpArticle = createMigrationArticle({
  id: "migrate-from-ynab-to-moneko",
  number: "1.10",
  slug: "migrate-from-ynab-to-moneko",
  appName: "YNAB",
  keywords: [
    "t:help.migrate-from-ynab-to-moneko.keywords.0",
    "t:help.migrate-from-ynab-to-moneko.keywords.1",
    "t:help.migrate-from-ynab-to-moneko.keywords.2",
    "t:help.migrate-from-ynab-to-moneko.keywords.3",
    "t:help.migrate-from-ynab-to-moneko.keywords.4",
    "t:help.migrate-from-ynab-to-moneko.keywords.5"
  ],
});
