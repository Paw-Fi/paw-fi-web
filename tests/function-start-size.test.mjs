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
    "save-expense", "save-income", "save-transactions-batch", "update-expense", "delete-expense",
    "confirm-recurring-occurrence", "create-wallet-transfer", "recurring-read", "get-subscription",
    "households-create-invite", "households-accept-invite", "households-summary", "email-import-settings",
    "email-import-sender-verify", "categories", "currency-rates", "create-checkout-session", "verify-payment",
    "verify-iap-purchase",
  ]) {
    assert.deepEqual(loadedAtStart(name).filter((module) => module.endsWith(".json")), [], name);
  }
});

test("the fetch replacement of the Supabase client stays away", () => {
  const { imports } = JSON.parse(readFileSync(join(root, "import_map.json"), "utf8"));
  const replaced = Object.entries(imports).filter(([from]) => from.startsWith("https://esm.sh/@supabase/node-fetch@"));
  assert.equal(replaced.length, 2);
  for (const [from, to] of replaced) assert.equal(to, "./shared/native-fetch.ts", from);
});

test("every import that waits until it is needed is part of the deployed function", () => {
  // How `supabase functions deploy` finds the files to upload (importPathPattern
  // in the CLI): it only sees a path written directly between the parentheses.
  const deployed = /import\(\s*['"](.*?)['"]\)/;
  let count = 0;
  for (const name of functions) loadedAtStart(name);
  for (const [file, { later }] of parsed) {
    for (const { specifier, code } of later) {
      const place = `${relative(root, file)}: ${code}`;
      assert.ok(specifier, `${place} has no fixed path`);
      if (!specifier.startsWith(".")) continue;
      count += 1;
      assert.equal(code.match(deployed)?.[1], specifier, place);
      assert.ok(existsSync(join(dirname(file), specifier)), place);
      if (specifier.endsWith(".ts")) importsOf(join(dirname(file), specifier));
    }
  }
  assert.ok(count >= 5, `${count} later imports`);
});
