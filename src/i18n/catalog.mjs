import { readFileSync } from "node:fs";
import { join } from "node:path";

/** Reassemble the existing key → language → text contract for build-time users. */
export function loadTranslationCatalog(directory, languages) {
  const catalog = Object.create(null);
  for (const language of languages) {
    const messages = JSON.parse(
      readFileSync(join(directory, `${language}.json`), "utf8"),
    );
    for (const [key, text] of Object.entries(messages)) {
      if (!Object.hasOwn(catalog, key)) catalog[key] = {};
      catalog[key][language] = text;
    }
  }
  return catalog;
}
