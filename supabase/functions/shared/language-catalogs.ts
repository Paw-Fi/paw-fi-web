/**
 * One catalog of translated texts per language, each built when it is first
 * read. A message or mail needs one language, and building all of them at start
 * took longer than loading the rest of the function.
 */
export function languageCatalogs(
  languages: Iterable<string>,
  localeOf: (language: string) => string,
  build: (language: string) => Record<string, string>,
): Record<string, Record<string, string>> {
  const catalogs: Record<string, Record<string, string>> = {};
  for (const language of languages) {
    let catalog: Record<string, string> | undefined;
    Object.defineProperty(catalogs, localeOf(language), {
      enumerable: true,
      get: () => (catalog ??= build(language)),
      set: (value) => {
        catalog = value;
      },
    });
  }
  return catalogs;
}
