import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { runnerImport } from "vite";

import { computeCoverage } from "../src/i18n/coverage.mjs";
import { SENDER_VERIFICATION_COPY } from "../src/server/sender-verification-page.ts";
import { translations } from "./support/i18n.mjs";

const SRC = fileURLToPath(new URL("../src", import.meta.url));
const load = async (path) =>
  (await runnerImport(fileURLToPath(new URL(path, import.meta.url)))).module;

const locales = await load("../src/i18n/locales.ts");
const { resolveLocaleRedirect, matchAcceptLanguage } = await load(
  "../src/i18n/request.ts",
);
const { localizeHeadTags } = await load("../src/i18n/seo-tags.ts");
const { collectRouteNamespaces } = await load("../src/i18n/vite-plugin.ts");
const { addLanguageAlternates } = await load("../scripts/update-sitemap.js");

const CODES = [
  "en",
  "de",
  "es",
  "fr",
  "it",
  "ja",
  "ko",
  "nl",
  "ur",
  "ru",
  "th",
  "uk",
  "zh",
  "zh_TW",
  "vi",
];

const listFiles = (directory) =>
  readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    return entry.isDirectory() ? listFiles(path) : [path];
  });
const sources = listFiles(SRC)
  .filter(
    (file) =>
      /\.([tj]sx?|json)$/.test(file) &&
      !file.startsWith(`${join(SRC, "i18n", "translations")}${sep}`) &&
      !file.endsWith("routeTree.gen.ts"),
  )
  .map((file) => [relative(SRC, file), readFileSync(file, "utf8")]);

test("every message has exactly the 15 language fields and English text", () => {
  assert.deepEqual(
    locales.LOCALES.map((locale) => locale.code),
    CODES,
  );
  const broken = Object.entries(translations).filter(
    ([, values]) =>
      Object.keys(values).join() !== CODES.join() ||
      typeof values.en !== "string" ||
      values.en.length === 0,
  );
  assert.deepEqual(broken.map(([key]) => key).slice(0, 10), []);
});

test("filled translations keep the placeholders and tags of the English text", () => {
  const tokens = (text, pattern) => [...new Set(text.match(pattern))].sort();
  const problems = [];
  for (const [key, values] of Object.entries(translations)) {
    // A plural form may leave the number out ("one day").
    const plural =
      /__(zero|one|two|few|many)$/.test(key) || `${key}__one` in translations;
    for (const code of CODES.slice(1)) {
      if (!values[code]) continue;
      const expected = tokens(values.en, /\{\w+\}/g);
      const actual = tokens(values[code], /\{\w+\}/g);
      const placeholdersMatch = plural
        ? actual.every((token) => expected.includes(token))
        : actual.join() === expected.join();
      const tagsMatch =
        tokens(values[code], /<\/?\d+\s*\/?>/g).join() ===
        tokens(values.en, /<\/?\d+\s*\/?>/g).join();
      if (!placeholdersMatch || !tagsMatch) problems.push(`${code}:${key}`);
    }
  }
  assert.deepEqual(problems.slice(0, 20), []);
});

test("every message the source refers to exists", () => {
  const missing = [];
  for (const [file, text] of sources) {
    for (const [, key] of text.matchAll(
      /["'`]t:([^"'`?\s]+\.[^"'`?\s]+?)(?=["'`?])/g,
    )) {
      if (!(key in translations)) missing.push(`${file}: ${key}`);
    }
    if (file.endsWith(".json")) continue;
    for (const [, key] of text.matchAll(
      /\b(?:msg|translateClient)\(\s*["']([^"']+\.[^"']+)["']/g,
    )) {
      if (!(key in translations)) missing.push(`${file}: ${key}`);
    }

    const sourceFile = ts.createSourceFile(
      file,
      text,
      ts.ScriptTarget.Latest,
      true,
    );
    const translators = new Map();
    (function collect(node) {
      if (
        ts.isVariableDeclaration(node) &&
        node.initializer &&
        ts.isCallExpression(node.initializer) &&
        ["useT", "getT"].includes(node.initializer.expression.getText())
      ) {
        const namespace = node.initializer.arguments.at(-1);
        if (ts.isStringLiteral(namespace)) {
          const name = node.name.getText();
          translators.set(name, [
            ...(translators.get(name) ?? []),
            namespace.text,
          ]);
        }
      }
      ts.forEachChild(node, collect);
    })(sourceFile);

    (function check(node) {
      if (ts.isCallExpression(node) && node.arguments[0]) {
        let callee = node.expression;
        if (
          ts.isPropertyAccessExpression(callee) &&
          callee.name.text === "rich"
        ) {
          callee = callee.expression;
        }
        const namespaces = translators.get(callee.getText());
        const literals = (expression) =>
          ts.isStringLiteralLike(expression)
            ? [expression.text]
            : ts.isConditionalExpression(expression)
              ? [
                  ...literals(expression.whenTrue),
                  ...literals(expression.whenFalse),
                ]
              : [];
        for (const key of namespaces ? literals(node.arguments[0]) : []) {
          if (!namespaces.some((ns) => `${ns}.${key}` in translations)) {
            missing.push(`${file}: ${namespaces.join("|")}.${key}`);
          }
        }
      }
      ts.forEachChild(node, check);
    })(sourceFile);
  }
  assert.deepEqual(missing, []);
});

test("no message reference is written where nothing resolves it", () => {
  const leaks = [];
  for (const [file, text] of sources) {
    if (!/\.[tj]sx$/.test(file)) continue;
    const sourceFile = ts.createSourceFile(
      file,
      text,
      ts.ScriptTarget.Latest,
      true,
    );
    (function visit(node) {
      if (ts.isStringLiteralLike(node) && /^t:[\w/-]+\./.test(node.text)) {
        // Markup shows the reference itself, and a schema object is opaque to
        // the resolvers, which only walk plain objects and arrays.
        const inMarkup =
          ts.isJsxExpression(node.parent) || ts.isJsxAttribute(node.parent);
        const inSchema =
          ts.isCallExpression(node.parent) &&
          /^z\s*\./.test(node.parent.expression.getText());
        if (inMarkup || inSchema) leaks.push(`${file}: ${node.text}`);
      }
      ts.forEachChild(node, visit);
    })(sourceFile);
  }
  assert.deepEqual(leaks, []);
});

test("the sender verification page's English copy matches the translations", () => {
  for (const [key, value] of Object.entries(SENDER_VERIFICATION_COPY)) {
    assert.equal(translations[`sender-verification.${key}`]?.en, value, key);
  }
});

test("language URLs add and remove only the language prefix", () => {
  const { localizePath, stripLocale } = locales;
  assert.equal(localizePath("/pricing?x=1#a", "zh_TW"), "/zh-tw/pricing?x=1#a");
  assert.equal(localizePath("/de/pricing", "en"), "/pricing");
  assert.equal(localizePath("/", "de"), "/de");
  assert.equal(stripLocale("/de"), "/");
  assert.equal(
    localizePath("/dashboard/user-settings", "de"),
    "/de/dashboard/user-settings",
  );
  for (const path of [
    "/creator",
    "/avatar-customizer",
    "/plaid/oauth",
    "/robots.txt",
    "https://example.com/pricing",
    "//example.com/pricing",
  ]) {
    assert.equal(localizePath(path, "de"), path);
  }
});

test("browser languages map to site languages", () => {
  assert.equal(matchAcceptLanguage("de-AT,de;q=0.9,en;q=0.8"), "de");
  assert.equal(matchAcceptLanguage("en;q=0.5,fr;q=0.9"), "fr");
  assert.equal(matchAcceptLanguage("zh-HK"), "zh_TW");
  assert.equal(matchAcceptLanguage("zh-CN"), "zh");
  assert.equal(matchAcceptLanguage("sv-SE"), null);
});

test("first visits redirect to a translated browser language, never crawlers", () => {
  const redirect = (path, headers = {}, published = ["en", "de"]) =>
    resolveLocaleRedirect(
      new Request(`https://moneko.io${path}`, {
        headers: { accept: "text/html", ...headers },
      }),
      published,
    );
  const german = { "accept-language": "de-DE,de;q=0.9" };

  assert.equal(redirect("/pricing?a=1", german), "/de/pricing?a=1");
  assert.equal(redirect("/pricing", german, ["en"]), null);
  assert.equal(
    redirect("/pricing", { ...german, "user-agent": "Googlebot/2.1" }),
    null,
  );
  assert.equal(
    redirect("/pricing", { ...german, cookie: "moneko_lang=en" }),
    null,
  );
  assert.equal(
    redirect("/pricing", { cookie: "moneko_lang=fr" }),
    "/fr/pricing",
  );
  // Payment emails and the apps link without a language; the query is kept.
  assert.equal(
    redirect("/dashboard/user-settings/membership?tab=payment", german),
    "/de/dashboard/user-settings/membership?tab=payment",
  );
  assert.equal(redirect("/de/dashboard", german), null);
  assert.equal(redirect("/de/creator", german), "/creator");
  assert.equal(redirect("/fr/pricing", german), null);
});

test("no address can redirect a visitor to another site", () => {
  const origin = "https://moneko.io";
  for (const path of [
    "/de//evil.example.com",
    "/de///evil.example",
    "/de/\\evil.example.com",
    "//evil.example",
    "/\\evil.example/page",
  ]) {
    const target = resolveLocaleRedirect(
      new Request(`${origin}${path}`, {
        headers: { accept: "text/html", cookie: "moneko_lang=de" },
      }),
      ["en", "de"],
    );
    assert.equal(
      new URL(target ?? "/", origin).origin,
      origin,
      `${path} -> ${target}`,
    );
  }
});

test("request headers are never translated", () => {
  const translated = [];
  for (const [file, text] of sources) {
    if (!/\.[tj]sx?$/.test(file)) continue;
    const sourceFile = ts.createSourceFile(
      file,
      text,
      ts.ScriptTarget.Latest,
      true,
    );
    (function visit(node, inHeaders) {
      if (
        inHeaders &&
        ts.isCallExpression(node) &&
        /^(t|tr|translateClient|msg)$/.test(node.expression.getText())
      ) {
        translated.push(`${file}: ${node.getText()}`);
      }
      const headers =
        inHeaders ||
        (ts.isPropertyAssignment(node) && node.name.getText() === "headers");
      ts.forEachChild(node, (child) => visit(child, headers));
    })(sourceFile, false);
  }
  assert.deepEqual(translated, []);
});

test("search engines only see languages that are translated", () => {
  const tags = [
    {
      tag: "link",
      attrs: { rel: "canonical", href: "https://moneko.io/pricing" },
    },
    {
      tag: "meta",
      attrs: { property: "og:url", content: "https://moneko.io/pricing" },
    },
  ];
  const head = (locale, published, pathname = "/pricing", input = tags) =>
    localizeHeadTags({ tags: input, locale, pathname, published });
  const canonical = (result) =>
    result.find((tag) => tag.attrs?.rel === "canonical")?.attrs.href;
  const alternates = (result) =>
    result
      .filter((tag) => tag.attrs?.rel === "alternate")
      .map((tag) => [tag.attrs.hrefLang, tag.attrs.href]);

  assert.deepEqual(alternates(head("en", ["en"])), []);
  assert.equal(canonical(head("de", ["en"])), "https://moneko.io/pricing");

  const german = head("de", ["en", "de"]);
  assert.equal(canonical(german), "https://moneko.io/de/pricing");
  assert.deepEqual(alternates(german), [
    ["en", "https://moneko.io/pricing"],
    ["de", "https://moneko.io/de/pricing"],
    ["x-default", "https://moneko.io/pricing"],
  ]);

  // Blog posts stay English, so they never claim another language.
  assert.deepEqual(alternates(head("de", ["en", "de"], "/blogs/a-post")), []);
  const account = head("de", ["en", "de"], "/login");
  assert.ok(
    account.some(
      (tag) =>
        tag.attrs?.name === "robots" && /noindex/.test(tag.attrs.content),
    ),
  );
  const dashboard = head("de", ["en", "de"], "/dashboard/user-settings");
  assert.ok(
    dashboard.some(
      (tag) =>
        tag.attrs?.name === "robots" && /noindex/.test(tag.attrs.content),
    ),
  );
  assert.equal(head("de", ["en", "de"], "/creator"), tags);

  // A page's own English alternate survives while there is nothing to add.
  const own = [
    ...tags,
    {
      tag: "link",
      attrs: {
        rel: "alternate",
        hrefLang: "en",
        href: "https://moneko.io/pricing",
      },
    },
  ];
  assert.deepEqual(alternates(head("en", ["en"], "/pricing", own)), [
    ["en", "https://moneko.io/pricing"],
  ]);
});

test("a language counts as published once its namespaces are almost complete", () => {
  const entry = (de) => ({ en: "x", de });
  const messages = Object.fromEntries(
    Array.from({ length: 20 }, (_, i) => [`common.k${i}`, entry("y")]),
  );
  messages["common.k0"] = entry("");
  messages["reviews.a"] = entry("");
  assert.deepEqual(computeCoverage(messages, ["en", "de"]).de.sort(), [
    "common",
    "reviews",
  ]);
  messages["common.k1"] = entry("");
  assert.deepEqual(computeCoverage(messages, ["en", "de"]).de, ["reviews"]);
});

test("the sitemap lists every published language of a translatable page", () => {
  const xml = [
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    "<url>\n    <loc>https://moneko.io/pricing</loc>\n  </url>",
    "<url>\n    <loc>https://moneko.io/blogs/a-post</loc>\n  </url>",
    "</urlset>",
  ].join("\n");
  const result = addLanguageAlternates(xml, {
    locales: locales.LOCALES.filter(({ code }) => ["en", "de"].includes(code)),
    localizePath: locales.localizePath,
    isUnlocalizedPath: locales.isUnlocalizedPath,
  });

  assert.deepEqual(
    [...result.matchAll(/<loc>(.*?)<\/loc>/g)].map(([, url]) => url),
    [
      "https://moneko.io/pricing",
      "https://moneko.io/de/pricing",
      "https://moneko.io/blogs/a-post",
    ],
  );
  assert.equal((result.match(/<xhtml:link /g) ?? []).length, 6);
});

test("the email link secret is removed from the address bar in every language", () => {
  const source = readFileSync(
    new URL("../src/lib/supabase.ts", import.meta.url),
    "utf8",
  ).replaceAll("import.meta", "({ env: {} })");
  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;
  const id = "1c9a7a52-6f0e-4b8d-9a43-0d6f2c1b7e11";
  const secret = "s".repeat(43);

  for (const pathname of [
    `/import-review/${id}`,
    `/zh-tw/import-review/${id}`,
  ]) {
    const stored = [];
    const replaced = [];
    const modules = {
      "@supabase/supabase-js": { createClient: () => ({}) },
      "@/i18n/client": { translateClient: (key) => key },
      "@/i18n/locales": locales,
      "@/lib/password-recovery": { trackPasswordRecovery() {} },
    };
    runInNewContext(compiled, {
      exports: {},
      require: (name) => modules[name],
      process: { env: {} },
      console: { log() {}, warn() {}, error() {} },
      window: {
        location: { pathname, hash: `#${secret}` },
        sessionStorage: {
          setItem: (key, value) => stored.push([key, value]),
        },
        history: { replaceState: (_, __, path) => replaced.push(path) },
      },
    });
    assert.deepEqual(stored, [[`moneko:import-review:${id}`, secret]]);
    assert.deepEqual(replaced, [pathname]);
  }
});

// A language is advertised for a page only when all of its namespaces are
// translated, so one that does not exist would block every language.
test("every namespace a route needs can be translated", () => {
  const known = new Set(
    Object.keys(translations).map((key) => key.slice(0, key.indexOf("."))),
  );
  const routes = collectRouteNamespaces(SRC);
  const missing = Object.entries(routes).flatMap(([route, namespaces]) =>
    namespaces
      .filter((namespace) => !known.has(namespace))
      .map((namespace) => `${route}: ${namespace}`),
  );
  assert.ok(Object.keys(routes).length > 50);
  assert.deepEqual(missing.slice(0, 10), []);
});
