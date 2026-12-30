// What an edge function loads before it can answer. A function that sleeps
// loads all of it for its first request, so libraries for one kind of file are
// loaded when such a file arrives (`await import(...)`).
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const functionsDir = resolve(dirname(fileURLToPath(import.meta.url)), "../supabase/functions");
const FILE_LIBRARIES = ["pdfjs-dist@", "pdf-lib@", "xlsx@", "franc@"];

const importsOf = new Map();
function staticImports(file) {
  if (!importsOf.has(file)) {
    const ast = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
    importsOf.set(
      file,
      ast.statements
        .filter(
          (node) =>
            (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly) ||
            (ts.isExportDeclaration(node) && node.moduleSpecifier && !node.isTypeOnly),
        )
        .map((node) => node.moduleSpecifier.text),
    );
  }
  return importsOf.get(file);
}

/** The libraries a function starts with, each with the chain of files to it. */
function librariesAtStart(name) {
  const entry = join(functionsDir, name, "index.ts");
  const cameFrom = new Map([[entry, null]]);
  const found = [];
  for (const file of cameFrom.keys()) {
    if (!file.endsWith(".ts")) continue;
    for (const specifier of staticImports(file)) {
      if (specifier.startsWith(".")) {
        const target = resolve(dirname(file), specifier);
        if (!cameFrom.has(target)) cameFrom.set(target, file);
      } else if (FILE_LIBRARIES.some((library) => specifier.includes(library))) {
        const chain = [specifier];
        for (let at = file; at; at = cameFrom.get(at)) chain.push(relative(functionsDir, at));
        found.push(chain.join(" <- "));
      }
    }
  }
  return found;
}

for (const name of [
  "analyze-expense",
  "classify-notification-capture",
  "email-import-review-submit",
  "resend-inbound-webhook",
  "save-wallet-transaction",
  "siri-assistant",
  "telegram-ai-bot",
  "twilio-whatsapp-ai-bot",
]) {
  test(`${name} starts without the PDF and spreadsheet libraries`, () => {
    assert.ok(existsSync(join(functionsDir, name, "index.ts")));
    assert.deepEqual(librariesAtStart(name), []);
  });
}
