import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

// A sleeping function first loads every module its entry point reaches through
// static imports, while someone waits. These tests keep out what made that
// slow: a second copy of a library, and the texts of every language.

const root = fileURLToPath(new URL("../supabase/functions/", import.meta.url));
const functions = readdirSync(root, { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && existsSync(join(root, entry.name, "index.ts")))
  .map((entry) => entry.name);

const parsed = new Map();
function importsOf(file) {
  if (parsed.has(file)) return parsed.get(file);
  const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
  const found = { atStart: [], later: [], text: source.text };
  const visit = (node) => {
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause;
      const names = clause?.namedBindings && ts.isNamedImports(clause.namedBindings) ? clause.namedBindings.elements : null;
      const onlyTypes = clause?.isTypeOnly || (names?.length > 0 && !clause.name && names.every((name) => name.isTypeOnly));
      if (!onlyTypes) found.atStart.push(node.moduleSpecifier.text);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && !node.isTypeOnly) {
      found.atStart.push(node.moduleSpecifier.text);
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      found.later.push({ specifier: ts.isStringLiteral(node.arguments[0]) ? node.arguments[0].text : null, code: node.getText() });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  parsed.set(file, found);
  return found;
}

/** Every module loaded at start: local files (relative to the functions folder) and URLs. */
function loadedAtStart(name) {
  const seen = new Set();
  const todo = [join(root, name, "index.ts")];
  while (todo.length) {
    const file = todo.pop();
    const label = file.startsWith("/") ? relative(root, file) : file;
    if (seen.has(label)) continue;
    seen.add(label);
    if (!file.startsWith("/") || !file.endsWith(".ts")) continue;
    for (const specifier of importsOf(file).atStart) {
      todo.push(specifier.startsWith(".") ? join(dirname(file), specifier) : specifier);
    }
  }
  return [...seen];
}

test("a function starts with one version of the Supabase client and of Stripe", () => {
  assert.ok(functions.length > 100, `${functions.length} functions`);
  for (const name of functions) {
    const modules = loadedAtStart(name);
    for (const library of ["@supabase/supabase-js", "stripe"]) {
      const versions = modules.filter((module) => module.startsWith(`https://esm.sh/${library}@`));
      assert.ok(versions.length <= 1, `${name} loads ${versions.join(" and ")}`);
    }
  }
});

test("no function loads Apple's library: Moneko needs only a few of its values", () => {
  for (const name of functions) {
    assert.deepEqual(loadedAtStart(name).filter((module) => module.includes("app-store-server-library")), [], name);
  }
});

test("saving, invitations and settings start without the texts of every language", () => {
  for (const name of [
    "save-expense", "save-income", "save-transactions-batch", "save-wallet-transaction", "update-expense", "delete-expense",
    "confirm-recurring-occurrence", "create-wallet-transfer", "recurring-read", "get-subscription",
    "households-create-invite", "households-accept-invite", "households-summary", "email-import-settings",
    "email-import-sender-verify", "categories", "currency-rates", "create-checkout-session", "verify-payment",
    "verify-iap-purchase",
  ]) {
    assert.deepEqual(loadedAtStart(name).filter((module) => module.endsWith(".json")), [], name);
  }
});

test("the subscription check of every app start doesn't load Stripe", () => {
  assert.deepEqual(loadedAtStart("get-subscription").filter((module) => module.includes("/stripe@")), []);
});

test("the fetch replacement of the Supabase client stays away", () => {
  const { imports } = JSON.parse(readFileSync(join(root, "import_map.json"), "utf8"));
  const replaced = Object.entries(imports).filter(([from]) => from.startsWith("https://esm.sh/@supabase/node-fetch@"));
  assert.equal(replaced.length, 2);
  for (const [from, to] of replaced) assert.equal(to, "./shared/native-fetch.ts", from);
});

test("the deploy tool uploads every file a function needs", () => {
  // It finds them by text, starting at the entry point (importPathPattern and
  // WalkImportPaths in the Supabase CLI): a later import only when `)` directly
  // follows its path, and nothing that only import_map.json or a remote module
  // names. A file it misses makes the deployment fail, or the function later on.
  const importPath =
    /(?:import|export)\s+(?:type\s+)?(?:{[^{}]+}|.*?)\s*(?:from)?\s*['"](.*?)['"]|import\(\s*['"](.*?)['"]\)/gi;
  const { imports } = JSON.parse(readFileSync(join(root, "import_map.json"), "utf8"));
  const mapped = (specifier, file) => {
    const target = Object.entries(imports).find(([from]) => specifier.startsWith(from));
    if (target) specifier = target[1] + specifier.slice(target[0].length);
    if (!specifier.startsWith(".")) return null;
    return target ? join(root, specifier) : join(dirname(file), specifier);
  };
  const walk = (name, filesOf) => {
    const seen = new Set();
    const todo = [join(root, name, "index.ts")];
    while (todo.length) {
      const file = todo.pop();
      if (seen.has(file)) continue;
      seen.add(file);
      if (file.endsWith(".ts")) todo.push(...filesOf(file));
    }
    return seen;
  };
  const remembered = (filesOf, known = new Map()) => (file) => {
    if (!known.has(file)) known.set(file, filesOf(file));
    return known.get(file);
  };
  const foundByText = remembered((file) =>
    [...readFileSync(file, "utf8").matchAll(importPath)]
      .map((match) => mapped((match[1] || match[2] || "").trim(), file))
      .filter((path) => path && existsSync(path)));
  let laterImports = 0;
  const needed = remembered((file) => {
    const { atStart, later } = importsOf(file);
    for (const { specifier, code } of later) assert.ok(specifier, `${relative(root, file)}: ${code} has no fixed path`);
    const specifiers = [...atStart, ...later.map(({ specifier }) => specifier)];
    laterImports += later.filter(({ specifier }) => specifier.startsWith(".")).length;
    // The client itself names the package import_map.json replaces with a file.
    if (specifiers.some((specifier) => specifier.startsWith("https://esm.sh/@supabase/supabase-js@")))
      specifiers.push(Object.keys(imports).find((from) => from.startsWith("https://esm.sh/@supabase/node-fetch@")));
    return specifiers.map((specifier) => mapped(specifier, file)).filter(Boolean);
  });
  const missing = {};
  for (const name of functions) {
    const uploaded = walk(name, foundByText);
    for (const file of walk(name, needed))
      if (!uploaded.has(file)) (missing[relative(root, file)] ??= []).push(name);
  }
  assert.deepEqual(missing, {});
  assert.ok(laterImports >= 5, `${laterImports} later imports`);
});
