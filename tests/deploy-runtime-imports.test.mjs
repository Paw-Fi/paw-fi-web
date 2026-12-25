// The deploy tool finds the files of an edge function by text, not by parsing
// (supabase/cli issue 7280): a file loaded with import("...") is uploaded only
// when `)` directly follows its path. One it misses works locally and in every
// other test, and fails at its first use once deployed.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const functionsDir = resolve(dirname(fileURLToPath(import.meta.url)), "../supabase/functions");
// The tool's own pattern (apps/cli/src/shared/functions/deploy.ts).
const DEPLOY_TOOL =
  /(?:import|export)\s+(?:type\s+)?(?:{[^{}]+}|.*?)\s*(?:from)?\s*['"](.*?)['"]|import\(\s*['"](.*?)['"]\)/gi;

const sources = readdirSync(functionsDir, { recursive: true })
  .filter((file) => file.endsWith(".ts") && !file.startsWith("_"))
  .sort();

/** Every import("./file.ts") of a source, with the property it is the value of. */
function runtimeImports(file) {
  const text = readFileSync(join(functionsDir, file), "utf8");
  if (!text.includes("import(")) return { text, found: [] };
  const found = [];
  const visit = (node) => {
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const [path] = node.arguments;
      const loader = node.parent;
      found.push({
        path: path && ts.isStringLiteral(path) ? path.text : null,
        property:
          ts.isArrowFunction(loader) && ts.isPropertyAssignment(loader.parent)
            ? loader.parent.name.text
            : null,
      });
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true));
  return { text, found };
}

test("the deploy tool finds every file a function loads while it runs", () => {
  const seen = [];
  for (const file of sources) {
    const { text, found } = runtimeImports(file);
    const uploaded = new Set([...text.matchAll(DEPLOY_TOOL)].map((match) => match[1] || match[2]));
    for (const { path, property } of found) {
      const place = `${file}: import(${JSON.stringify(path)})`;
      assert.ok(path, `${place} needs a fixed path`);
      if (!path.startsWith(".")) continue;
      assert.ok(uploaded.has(path), `${place}: write \`)\` directly behind the path`);
      const target = relative(functionsDir, resolve(functionsDir, dirname(file), path));
      assert.ok(existsSync(join(functionsDir, target)), `${place}: no such file`);
      // A function that is run directly is listed under its own name.
      if (property && existsSync(join(functionsDir, property, "index.ts")))
        assert.equal(dirname(target), property, place);
      seen.push(target);
    }
  }
  assert.ok(seen.includes("save-wallet-transaction/handler.ts"), "the capture's save is found");
  assert.ok(seen.includes("save-expense/handler.ts"), "the bots' save is found");
});

test("the bots' tools reach every function they call without the network", () => {
  const named = new Set();
  for (const file of sources.filter((name) => name.startsWith("shared/bot/"))) {
    if (file.endsWith("golden_test.ts") || file.endsWith("bot-functions.ts")) continue;
    const visit = (node) => {
      if (
        ts.isStringLiteral(node) &&
        node.text.includes("-") &&
        existsSync(join(functionsDir, node.text, "index.ts"))
      )
        named.add(node.text);
      ts.forEachChild(node, visit);
    };
    visit(ts.createSourceFile(file, readFileSync(join(functionsDir, file), "utf8"), ts.ScriptTarget.Latest, true));
  }
  const direct = runtimeImports("shared/bot/bot-functions.ts").found.map(({ property }) => property);
  assert.deepEqual(direct.sort(), [...named].sort());
});
