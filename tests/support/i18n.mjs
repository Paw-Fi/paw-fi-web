/**
 * English reading of localized sources for tests. Strings moved into
 * language catalogs, so assertions about wording resolve them from there.
 */
import { fileURLToPath } from "node:url";

import { interpolate, parseRich } from "../../src/i18n/format.ts";
import { loadTranslationCatalog } from "../../src/i18n/catalog.mjs";
import { LOCALES } from "../../src/i18n/locales.ts";

export const translations = loadTranslationCatalog(
  fileURLToPath(new URL("../../src/i18n/translations/", import.meta.url)),
  LOCALES.map(({ code }) => code),
);

export function english(key) {
  const message = translations[key]?.en;
  if (!message) throw new Error(`Missing English message: ${key}`);
  return message;
}

/** Source or data file text with `"t:…"` refs and literal t() keys in English. */
export function inEnglish(source) {
  const namespaces = [
    ...source.matchAll(/\b(?:useT|getT)\([^)]*?["']([^"'./]+)["']\s*\)/g),
  ].map(([, namespace]) => namespace);
  const lookup = (key) => {
    const namespace = namespaces.find((ns) => `${ns}.${key}` in translations);
    return namespace && english(`${namespace}.${key}`);
  };

  return source
    .replace(/"t:([^"?\s]+\.[^"?\s]+)"/g, (_, key) =>
      JSON.stringify(english(key)),
    )
    .replace(/\{t\("([^"]+)"\)\}/g, (call, key) => lookup(key) ?? call)
    .replace(/\b(t(?:\.rich)?\()"([^"]+)"/g, (call, opening, key) => {
      const message = lookup(key);
      return message ? `${opening}${JSON.stringify(message)}` : call;
    });
}

const translators = new Map();

/** Stands in for `useT` in tests that execute a component with stubbed modules. */
export function translator(namespace) {
  if (!translators.has(namespace)) {
    const t = (key, vars) =>
      interpolate(english(`${namespace}.${key}`), vars);
    t.rich = (key, elements, vars) => {
      const render = (parts) =>
        parts.map((part) => {
          if (typeof part === "string") return interpolate(part, vars);
          const element = elements[part.tag];
          // Like the app renderer, a self-closing tag keeps its own children.
          if (part.children.length === 0) return element;
          return {
            ...element,
            props: { ...element.props, children: render(part.children) },
          };
        });
      return render(parseRich(english(`${namespace}.${key}`)));
    };
    translators.set(namespace, t);
  }
  return translators.get(namespace);
}
