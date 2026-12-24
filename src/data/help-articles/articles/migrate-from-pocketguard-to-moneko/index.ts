import type { HelpArticle } from "../../types";
import { createMigrationArticle } from "../_shared/migrate-template";

export const migrateFromPocketguardArticle: HelpArticle = createMigrationArticle({
  id: "migrate-from-pocketguard-to-moneko",
  number: "1.13",
  slug: "migrate-from-pocketguard-to-moneko",
  appName: "PocketGuard",
  keywords: [
    "t:help.migrate-from-pocketguard-to-moneko.keywords.0",
    "t:help.migrate-from-pocketguard-to-moneko.keywords.1",
    "t:help.migrate-from-pocketguard-to-moneko.keywords.2",
    "t:help.migrate-from-pocketguard-to-moneko.keywords.3",
    "t:help.migrate-from-pocketguard-to-moneko.keywords.4"
  ],
});
