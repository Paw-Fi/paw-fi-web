import type { HelpArticle } from "../../types";
import { createMigrationArticle } from "../_shared/migrate-template";

export const migrateFromMonarchArticle: HelpArticle = createMigrationArticle({
  id: "migrate-from-monarch-to-moneko",
  number: "1.11",
  slug: "migrate-from-monarch-to-moneko",
  appName: "Monarch",
  keywords: [
    "t:help.migrate-from-monarch-to-moneko.keywords.0",
    "t:help.migrate-from-monarch-to-moneko.keywords.1",
    "t:help.migrate-from-monarch-to-moneko.keywords.2",
    "t:help.migrate-from-monarch-to-moneko.keywords.3",
    "t:help.migrate-from-monarch-to-moneko.keywords.4",
    "t:help.migrate-from-monarch-to-moneko.keywords.5"
  ],
});
