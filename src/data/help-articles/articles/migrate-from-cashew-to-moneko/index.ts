import type { HelpArticle } from "../../types";
import { createMigrationArticle } from "../_shared/migrate-template";

export const migrateFromCashewArticle: HelpArticle = createMigrationArticle({
  id: "migrate-from-cashew-to-moneko",
  number: "1.16",
  slug: "migrate-from-cashew-to-moneko",
  appName: "Cashew",
  keywords: [
    "t:help.migrate-from-cashew-to-moneko.keywords.0",
    "t:help.migrate-from-cashew-to-moneko.keywords.1",
    "t:help.migrate-from-cashew-to-moneko.keywords.2",
    "t:help.migrate-from-cashew-to-moneko.keywords.3",
    "t:help.migrate-from-cashew-to-moneko.keywords.4",
    "t:help.migrate-from-cashew-to-moneko.keywords.5"
  ],
});
