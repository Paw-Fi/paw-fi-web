/**
 * Reads translations.json into namespaces and works out which languages are
 * translated enough to be advertised to search engines. Shared by the Vite
 * plugin and the sitemap script.
 */

/** Share of a namespace that must be filled before a language counts for it. */
export const PUBLISH_THRESHOLD = 0.95;

// Quotes from real users stay in the language they were written in, so they
// never hold back publishing a language.
const UNCOUNTED_NAMESPACES = new Set(["reviews"]);

export function namespaceOf(key) {
  return key.slice(0, key.indexOf("."));
}

/** @returns {Map<string, [string, Record<string, string>][]>} */
export function groupByNamespace(translations) {
  const groups = new Map();
  for (const entry of Object.entries(translations)) {
    const namespace = namespaceOf(entry[0]);
    if (!groups.has(namespace)) groups.set(namespace, []);
    groups.get(namespace).push(entry);
  }
  return groups;
}

/** @returns {Record<string, string[]>} locale -> translated namespaces */
export function computeCoverage(translations, localeCodes) {
  const groups = groupByNamespace(translations);
  return Object.fromEntries(
    localeCodes
      .filter((locale) => locale !== "en")
      .map((locale) => [
        locale,
        [...groups]
          .filter(([namespace, entries]) => {
            if (UNCOUNTED_NAMESPACES.has(namespace)) return true;
            const filled = entries.filter(([, values]) => values[locale]).length;
            return filled / entries.length >= PUBLISH_THRESHOLD;
          })
          .map(([namespace]) => namespace),
      ]),
  );
}
