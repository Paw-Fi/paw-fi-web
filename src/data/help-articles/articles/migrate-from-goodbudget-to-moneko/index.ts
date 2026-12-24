import type { HelpArticle } from "../../types";
import { createMigrationArticle } from "../_shared/migrate-template";

export const migrateFromGoodbudgetArticle: HelpArticle = createMigrationArticle({
  id: "migrate-from-goodbudget-to-moneko",
  number: "1.18",
  slug: "migrate-from-goodbudget-to-moneko",
  appName: "Goodbudget",
  keywords: [
    "t:help.migrate-from-goodbudget-to-moneko.keywords.0",
    "t:help.migrate-from-goodbudget-to-moneko.keywords.1",
    "t:help.migrate-from-goodbudget-to-moneko.keywords.2",
    "t:help.migrate-from-goodbudget-to-moneko.keywords.3",
    "t:help.migrate-from-goodbudget-to-moneko.keywords.4",
    "t:help.migrate-from-goodbudget-to-moneko.keywords.5"
  ],
});
