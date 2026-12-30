// Every page loads the main file first. A third of it (uncompressed) was data of
// single pages: every help article, landing page, solution and question, because
// the code that prepares a page (loader, head) is part of the main file and
// imported them.
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

import { solutionLinks } from "../src/data/solution-links.ts";
import { solutionCategories } from "../src/data/solutions.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const src = join(root, "src");
const LARGEST_DATA = 10_000;

const filesOf = (directory) =>
  readdirSync(directory, { recursive: true })
    .map((name) => join(directory, name))
    .filter((file) => /\.tsx?$/.test(file) && !file.endsWith(".d.ts"));

const parse = (file) =>
  ts.createSourceFile(
    file,
    readFileSync(file, "utf8"),
    ts.ScriptTarget.Latest,
    true,
  );

function resolveImport(from, name) {
  const base = name.startsWith(".")
    ? resolve(dirname(from), name)
    : name.startsWith("@/")
      ? join(src, name.slice(2))
      : null;
  if (!base) return null;
  return (
    ["", ".ts", ".tsx", "/index.ts", "/index.tsx"]
      .map((ending) => base + ending)
      .find((file) => existsSync(file) && statSync(file).isFile()) ?? null
  );
}

/** What a file imports for more than its types: local name -> file. */
function importsOf(source) {
  const found = new Map();
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement)) continue;
    const clause = statement.importClause;
    const file = resolveImport(source.fileName, statement.moduleSpecifier.text);
    if (!file || !clause || clause.isTypeOnly) continue;
    const bindings = clause.namedBindings;
    const names = [
      clause.name,
      ...(bindings && ts.isNamedImports(bindings)
        ? bindings.elements.filter((e) => !e.isTypeOnly).map((e) => e.name)
        : bindings
          ? [bindings.name]
          : []),
    ];
    for (const name of names) if (name) found.set(name.text, file);
  }
  return found;
}

/** Bytes of all data files a file needs in turn. */
function dataBytes(file, seen = new Set()) {
  if (seen.has(file)) return 0;
  seen.add(file);
  const own = file.startsWith(join(src, "data")) ? statSync(file).size : 0;
  if (!/\.tsx?$/.test(file)) return own;
  return [...new Set(importsOf(parse(file)).values())].reduce(
    (sum, next) => sum + dataBytes(next, seen),
    own,
  );
}

function namesIn(node, found = new Set()) {
  if (ts.isIdentifier(node)) found.add(node.text);
  ts.forEachChild(node, (child) => void namesIn(child, found));
  return found;
}

/** Imported files the code outside of the page component uses. */
function usedByRoute(source) {
  const imports = importsOf(source);
  const declared = new Map();
  let options;
  for (const statement of source.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name)
      declared.set(statement.name.text, statement);
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      declared.set(declaration.name.getText(), declaration);
      if (declaration.name.getText() === "Route")
        options = declaration.initializer.arguments[0];
    }
  }
  const names = new Set();
  const visit = (node) => {
    for (const name of namesIn(node)) {
      if (names.has(name)) continue;
      names.add(name);
      if (name !== "Route" && declared.has(name)) visit(declared.get(name));
    }
  };
  for (const property of options.properties)
    if (!/^(component|\w+Component)$/.test(property.name.getText()))
      visit(property);
  return [...imports]
    .filter(([name]) => names.has(name))
    .map(([, file]) => file);
}

test("no route puts the data of its page into the main file", () => {
  const routes = filesOf(join(src, "routes"));
  assert.ok(routes.length > 50);
  for (const route of routes) {
    const source = parse(route);
    if (!/createFileRoute/.test(source.text)) continue;
    for (const file of new Set(usedByRoute(source))) {
      const bytes = dataBytes(file);
      assert.ok(
        bytes <= LARGEST_DATA,
        `${route.slice(src.length)}: load ${file.slice(src.length)} (${bytes} bytes of data) inside the loader with import()`,
      );
    }
  }
});

test("the menu names the same solutions as the solution pages", () => {
  assert.deepEqual(
    solutionLinks,
    solutionCategories.map(({ slug, title, description }) => ({
      slug,
      title,
      description,
    })),
  );
});

test("the menu of every page brings no page's data along", () => {
  const menu = join(src, "components/index/header.tsx");
  assert.ok(dataBytes(menu) <= LARGEST_DATA, String(dataBytes(menu)));
});

test("only pages that use them load the toasts and Helmet", () => {
  const users = (library) =>
    filesOf(src)
      .filter((file) =>
        parse(file).statements.some(
          (statement) =>
            ts.isImportDeclaration(statement) &&
            statement.moduleSpecifier.text === library,
        ),
      )
      .map((file) => file.slice(src.length + 1));
  // Without lib/toast.ts the place where toasts appear would never load.
  assert.deepEqual(users("react-toastify"), ["lib/toast.ts"]);
  assert.deepEqual(users("@dr.pogodin/react-helmet"), [
    "components/seo/helmet.tsx",
  ]);
  const frame = parse(join(src, "routes/__root.tsx"));
  for (const file of importsOf(frame).values())
    assert.doesNotMatch(file, /lib\/toast\.ts$|seo\/helmet\.tsx$/);
});
