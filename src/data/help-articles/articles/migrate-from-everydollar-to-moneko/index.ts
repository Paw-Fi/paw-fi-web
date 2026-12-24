import type { HelpArticle } from "../../types";
import { createMigrationArticle } from "../_shared/migrate-template";

export const migrateFromEverydollarArticle: HelpArticle = createMigrationArticle({
  id: "migrate-from-everydollar-to-moneko",
  number: "1.15",
  slug: "migrate-from-everydollar-to-moneko",
  appName: "EveryDollar",
  keywords: [
    "t:help.migrate-from-everydollar-to-moneko.keywords.0",
    "t:help.migrate-from-everydollar-to-moneko.keywords.1",
    "t:help.migrate-from-everydollar-to-moneko.keywords.2",
    "t:help.migrate-from-everydollar-to-moneko.keywords.3",
    "t:help.migrate-from-everydollar-to-moneko.keywords.4",
    "t:help.migrate-from-everydollar-to-moneko.keywords.5"
  ],
});
