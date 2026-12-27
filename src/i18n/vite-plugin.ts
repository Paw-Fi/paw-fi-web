/**
 * Builds one lazy chunk per language and
 * namespace, so a visitor only downloads the strings of the page they open.
 *
 * virtual:i18n/index               loaders, coverage and route -> namespaces
 * virtual:i18n/locale/<locale>     namespace -> loader for one language
 * virtual:i18n/ns/<locale>/<ns>    messages of one namespace
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import ts from "typescript";
import type { Plugin } from "vite";

import { computeCoverage, groupByNamespace } from "./coverage.mjs";
import { loadTranslationCatalog } from "./catalog.mjs";
import { LOCALES } from "./locales";

const PUBLIC_ID = "virtual:i18n/";
const RESOLVED_ID = `\0${PUBLIC_ID}`;
const SOURCE_EXTENSIONS = [
  "",
  ".tsx",
  ".ts",
  ".jsx",
  ".js",
  "/index.tsx",
  "/index.ts",
];
// Names are limited to word characters and "-", so that a template literal such
// as `t:${key}` is never recorded as a namespace nobody can translate.
const NAMESPACE_PATTERNS = [
  /\buseT\(\s*["']([\w-]+)["']/g,
  /\bgetT\([^;]*?,\s*["']([\w-]+)["']\s*\)/g,
  /["'`]t:([\w-]+)\./g,
  /\btranslateClient\(\s*["']([\w-]+)\./g,
];

type Translations = Record<string, Record<string, string>>;

export function i18nPlugin(): Plugin {
  let root = process.cwd();
  let cache: {
    translations: Translations;
    groups: ReturnType<typeof groupByNamespace>;
    coverage: Record<string, string[]>;
    routes: Record<string, string[]>;
  } | null = null;

  const translationsPath = () => resolve(root, "src/i18n/translations");

  const load = () => {
    if (cache) return cache;
    const translations = loadTranslationCatalog(
      translationsPath(),
      LOCALES.map(({ code }) => code),
    ) as Translations;
    cache = {
      translations,
      groups: groupByNamespace(translations),
      coverage: computeCoverage(
        translations,
        LOCALES.map((locale) => locale.code),
      ),
      routes: collectRouteNamespaces(resolve(root, "src")),
    };
    return cache;
  };

  return {
    name: "moneko-i18n",
    configResolved(config) {
      root = config.root;
    },
    buildStart() {
      cache = null;
      for (const { code } of LOCALES) {
        this.addWatchFile(join(translationsPath(), `${code}.json`));
      }
    },
    resolveId(id) {
      if (id.startsWith(PUBLIC_ID)) return `\0${id}`;
    },
    load(id) {
      if (!id.startsWith(RESOLVED_ID)) return;
      const [kind, locale, ...rest] = id.slice(RESOLVED_ID.length).split("/");
      const { groups, coverage, routes } = load();

      if (kind === "index") {
        const loaders = LOCALES.map(
          ({ code }) =>
            `${JSON.stringify(code)}: () => import("${PUBLIC_ID}locale/${code}")`,
        );
        return [
          `export const loaders = {${loaders.join(",")}};`,
          `export const coverage = ${JSON.stringify(coverage)};`,
          `export const routeNamespaces = ${JSON.stringify(routes)};`,
        ].join("\n");
      }

      if (kind === "locale") {
        const loaders = [...groups].map(([namespace, entries]) => {
          // Untranslated namespaces share the English chunk.
          const source = entries.some(([, values]) => values[locale])
            ? locale
            : "en";
          return `${JSON.stringify(namespace)}: () => import(${JSON.stringify(`${PUBLIC_ID}ns/${source}/${namespace}`)})`;
        });
        return `export default {${loaders.join(",")}};`;
      }

      const namespace = rest.join("/");
      const messages = Object.fromEntries(
        (groups.get(namespace) ?? []).map(([key, values]) => [
          key,
          values[locale] || values.en,
        ]),
      );
      return `export default JSON.parse(${JSON.stringify(JSON.stringify(messages))});`;
    },
    handleHotUpdate({ file, server }) {
      const isSource = file.startsWith(resolve(root, "src"));
      if (!isSource) return;
      cache = null;
      if (dirname(file) !== translationsPath()) return;
      for (const module of server.moduleGraph.idToModuleMap.values()) {
        if (module.id?.startsWith(RESOLVED_ID)) {
          server.moduleGraph.invalidateModule(module);
        }
      }
      server.ws.send({ type: "full-reload" });
    },
  };
}

function listFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    return entry.isDirectory() ? listFiles(path) : [path];
  });
}

/**
 * Maps every route to the namespaces reachable from its imports so they can be
 * loaded before the route renders. Per-item content namespaces (containing "/")
 * are loaded by the route loader that knows the item.
 */
export function collectRouteNamespaces(src: string): Record<string, string[]> {
  const modules = new Map<
    string,
    { imports: string[]; namespaces: string[] }
  >();

  const resolveImport = (from: string, specifier: string) => {
    const path = specifier.split("?")[0];
    const base = path.startsWith(".")
      ? resolve(dirname(from), path)
      : path.startsWith("@/")
        ? resolve(src, path.slice(2))
        : /^@(components|utils|contexts|data)\//.test(path)
          ? resolve(src, path.slice(1))
          : null;
    if (!base) return null;
    for (const extension of SOURCE_EXTENSIONS) {
      const candidate = `${base}${extension}`;
      if (statSync(candidate, { throwIfNoEntry: false })?.isFile()) {
        return candidate;
      }
    }
    return null;
  };

  const read = (file: string) => {
    const known = modules.get(file);
    if (known) return known;
    const info = { imports: [] as string[], namespaces: [] as string[] };
    modules.set(file, info);
    if (!/\.([tj]sx?|json)$/.test(file) || file.endsWith("translations.json")) {
      return info;
    }
    const text = readFileSync(file, "utf8");
    for (const pattern of NAMESPACE_PATTERNS) {
      for (const match of text.matchAll(pattern))
        info.namespaces.push(match[1]);
    }
    if (!file.endsWith(".json")) {
      for (const { fileName } of ts.preProcessFile(text, true, true)
        .importedFiles) {
        const imported = resolveImport(file, fileName);
        if (imported && !imported.endsWith("routeTree.gen.ts")) {
          info.imports.push(imported);
        }
      }
    }
    return info;
  };

  const routes: Record<string, string[]> = {};
  for (const file of listFiles(resolve(src, "routes"))) {
    if (!/\.tsx?$/.test(file)) continue;
    const text = readFileSync(file, "utf8");
    const id = /createRootRoute/.test(text)
      ? "__root__"
      : /createFileRoute\(\s*["']([^"']+)["']/.exec(text)?.[1];
    if (!id) continue;
    const seen = new Set<string>();
    const namespaces = new Set<string>(["common"]);
    const stack = [file];
    while (stack.length > 0) {
      const next = stack.pop()!;
      if (seen.has(next)) continue;
      seen.add(next);
      const info = read(next);
      info.namespaces.forEach((namespace) => namespaces.add(namespace));
      stack.push(...info.imports);
    }
    routes[id] = [...namespaces].sort();
  }
  return routes;
}
