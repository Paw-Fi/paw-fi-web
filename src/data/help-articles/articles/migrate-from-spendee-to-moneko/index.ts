import type { HelpArticle } from "../../types";
import { createMigrationArticle } from "../_shared/migrate-template";

export const migrateFromSpendeeArticle: HelpArticle = createMigrationArticle({
  id: "migrate-from-spendee-to-moneko",
  number: "1.19",
  slug: "migrate-from-spendee-to-moneko",
  appName: "Spendee",
  keywords: [
    "t:help.migrate-from-spendee-to-moneko.keywords.0",
    "t:help.migrate-from-spendee-to-moneko.keywords.1",
    "t:help.migrate-from-spendee-to-moneko.keywords.2",
    "t:help.migrate-from-spendee-to-moneko.keywords.3",
    "t:help.migrate-from-spendee-to-moneko.keywords.4",
    "t:help.migrate-from-spendee-to-moneko.keywords.5"
  ],
});
